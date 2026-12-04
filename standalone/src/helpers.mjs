import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { paths } from './paths.mjs';

const DELAYS = [1000, 2000, 4000, 8000, 15000];
export class JsonlProcess extends EventEmitter {
  constructor(name, { command, args, logger, onEvent, env = {} }) {
    super(); this.name = name; this.command = command; this.args = args; this.log = logger; this.onEvent = onEvent; this.env = env;
    // 每次 request() 都会临时挂一个 message 监听器。语音播放时
    // 「停上一段 + 合成下一段 + 录音」会同时有好几个请求在飞，
    // 默认上限 10 个会刷 MaxListenersExceededWarning，淹掉真正的报错。
    this.setMaxListeners(64);
    this.child = null; this.buffer = ''; this.restartTimes = []; this.stopped = false; this.lastHeartbeat = 0; this.timer = null; this.health = 'stopped';
  }
  start() {
    if (this.stopped || this.child) return;
    this.health = 'starting'; this.emit('health', this.health);
    let child;
    try { child = spawn(this.command, this.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1', ...this.env } }); }
    catch (e) { this.health = 'unavailable'; this.emit('health', this.health, e.message); return; }
    this.child = child; this.lastHeartbeat = Date.now();
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => this._line(chunk));
    child.stderr.on('data', chunk => this.log?.warn(this.name, 'stderr', { text: chunk.toString().slice(-2000) }));
    child.on('error', e => this.log?.error(this.name, 'spawn_error', { error: e.message }));
    child.on('exit', (code, signal) => this._exit(code, signal));
    this._heartbeat();
  }
  _line(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > 8 * 1024 * 1024) { this.buffer = ''; this.log?.error(this.name, 'oversize_message'); return; }
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim(); this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'heartbeat' || msg.method === 'heartbeat') { this.lastHeartbeat = Date.now(); continue; }
        this.emit('message', msg); this.onEvent?.(msg);
      } catch { this.log?.warn(this.name, 'bad_protocol', { length: line.length, prefix: line.slice(0, 200) }); }
    }
  }
  request(method, params = {}, timeout = 10000) {
    // 子进程刚拉起时 stdin 可能还没连上。这里先等它就绪，
    // 否则「启动后第一次按键」的请求会直接被判成「未运行」而丢掉。
    return this._waitWritable(Math.min(timeout, 8000)).then(() => new Promise((resolve, reject) => {
      if (!this.child?.stdin?.writable) return reject(new Error(`${this.name} 未运行`));
      const id = `${this.name}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const timer = setTimeout(() => { this.off('message', listener); reject(new Error(`${method} 超时`)); }, timeout);
      const listener = msg => {
        if (msg.id !== id || msg.method) return;
        clearTimeout(timer); this.off('message', listener);
        if (msg.ok) resolve(msg.result || {}); else reject(new Error(msg.error?.message || `${method} 失败`));
      };
      this.on('message', listener);
      this.child.stdin.write(JSON.stringify({ id, method, params, ts: Date.now() }) + '\n', e => { if (e) { clearTimeout(timer); this.off('message', listener); reject(e); } });
    }));
  }
  _waitWritable(budget) {
    const deadline = Date.now() + budget;
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (this.child?.stdin?.writable) return resolve();
        if (this.stopped) return reject(new Error(`${this.name} 已停止`));
        if (Date.now() >= deadline) return reject(new Error(`${this.name} 启动超时`));
        setTimeout(tick, 40);
      };
      tick();
    });
  }
  _heartbeat() {
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.child || this.stopped) return;
      if (Date.now() - this.lastHeartbeat > 6000) { this.log?.warn(this.name, 'heartbeat_timeout'); this.child.kill(); }
    }, 2000);
  }
  _exit(code, signal) {
    clearInterval(this.timer); this.child = null; this.health = 'stopped'; this.emit('health', this.health);
    this.log?.warn(this.name, 'exited', { code, signal });
    if (this.stopped) return;
    const now = Date.now(); this.restartTimes = this.restartTimes.filter(t => now - t < 60000); this.restartTimes.push(now);
    if (this.restartTimes.length > 5) { this.health = 'unavailable'; this.emit('unstable'); this.emit('health', this.health); return; }
    const delay = DELAYS[Math.min(this.restartTimes.length - 1, DELAYS.length - 1)];
    this.health = 'restarting'; this.emit('health', this.health);
    setTimeout(() => { if (!this.stopped) this.start(); }, delay);
  }
  stop() {
    this.stopped = true; clearInterval(this.timer); clearTimeout(this.timer);
    const child = this.child; this.child = null;
    return new Promise(resolve => {
      if (!child) return resolve();
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { child.stdin.write(JSON.stringify({ id: 'shutdown', method: 'shutdown', params: {}, ts: Date.now() }) + '\n'); } catch { child.kill(); }
    });
  }
}

export function resolvePython() {
  try { const cfg = JSON.parse(fs.readFileSync(paths.runtimePath, 'utf8')); if (cfg.python && fs.existsSync(cfg.python)) return cfg.python; } catch { /* use default */ }
  return fs.existsSync(paths.venvPython) ? paths.venvPython : null;
}
export function createHelpers({ root, logger, onEvent, onUnstable }) {
  const python = resolvePython();
  if (!python) return { available: false, python: null, system: null, voice: null };
  const common = { command: python, logger };
  const system = new JsonlProcess('system_helper', { ...common, args: [path.join(root, 'runtime', 'system_helper.py')], onEvent });
  const voice = new JsonlProcess('voice_worker', { ...common, args: [path.join(root, 'runtime', 'voice_worker.py')], onEvent });
  system.on('unstable', onUnstable); voice.on('unstable', onUnstable);
  return { available: true, python, system, voice };
}
