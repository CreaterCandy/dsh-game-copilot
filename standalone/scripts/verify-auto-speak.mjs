/**
 * 自动发言端到端验证（隔离环境 + mock 模型端点，不花真 token）。
 *
 * 回归的两个 bug：
 *   1. win-meta.ps1 的 Add-Type 用 -PassThru 得到类型数组，调用
 *      $type::GetLastInputInfo 抛异常被 catch 吞掉，idleMs 被写成 0，
 *      「空闲 5 秒」门禁永远过不去；
 *   2. auto.tick() 先把 running=true，canRun() 又检查 this.running，
 *      自己把自己判成「已有问答或语音任务进行中」，永远不发言。
 *
 * 判据：mock 端点必须收到带图片的自动发言请求，且 state.json 的
 * sessionAutoRequests > 0。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.AUTO_E2E_PORT || 9361);
const CDP = PORT + 1;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-'));
const LOCAL = path.join(DATA, 'Local');
fs.mkdirSync(LOCAL, { recursive: true });
const UD = path.join(DATA, 'electron-user-data');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 用老大真实配置里的加密 Key（同用户 DPAPI 可解），只改端点和自动发言参数。
const realConfig = path.join(os.homedir(), 'AppData', 'Roaming', 'GamePetCopilot', 'config.json');
const cfg = JSON.parse(fs.readFileSync(realConfig, 'utf8'));
cfg.api.baseURL = `http://127.0.0.1:${PORT}/v1`;
cfg.api.model = 'mock-model';
cfg.api.vision = true;
cfg.auto.enabled = true;
cfg.auto.consent = true;
cfg.auto.anyWindow = true;
cfg.auto.intervalSec = 15;
cfg.auto.idleSec = 0;
cfg.auto.maxPerHour = 60;
cfg.voice.enabled = false; // 隔离环境没有语音 venv，避免 speech 分支报错
fs.mkdirSync(path.join(DATA, 'GamePetCopilot'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'GamePetCopilot', 'config.json'), JSON.stringify(cfg));

let hits = 0, lastBody = '';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    hits++; lastBody = body;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '自动发言端到端验证通过。' } }] }));
  });
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env, APPDATA: DATA, LOCALAPPDATA: LOCAL };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ['.', `--remote-debugging-port=${CDP}`, `--user-data-dir=${UD}`],
  { cwd: ROOT, windowsHide: true, stdio: 'ignore', env });

// 复制来的 keyEncrypted 在隔离 user-data-dir 下解不开（Chromium OSCrypt 绑定目录），
// 通过设置页自己的 IPC 在隔离实例里现设一个测试 Key，让 apiReady() 变 true。
async function setTestKey() {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      const s = targets.find(t => String(t.url || '').includes('settings.html'));
      if (s?.webSocketDebuggerUrl) {
        const ws = new WebSocket(s.webSocketDebuggerUrl);
        await new Promise(r => ws.addEventListener('open', r));
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
          expression: "window.copilot.setConfig({apiKey:'e2e-test-key'})", awaitPromise: true, returnByValue: true,
        } }));
        await sleep(1200);
        try { ws.close(); } catch {}
        return true;
      }
    } catch { /* 还没起来 */ }
    await sleep(500);
  }
  return false;
}

try {
  const keySet = await setTestKey();
  console.log(`隔离实例测试 Key 写入: ${keySet ? '成功' : '失败'}`);
  await sleep(30000);
} finally {
  try { child.kill(); } catch {}
  server.close();
}

const statePath = path.join(DATA, 'GamePetCopilot', 'state.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
const hasImage = /image_url/.test(lastBody);
const pass = hits > 0 && hasImage && (state.sessionAutoRequests || 0) > 0;
console.log(`mock 请求数: ${hits}`);
console.log(`请求体含图片: ${hasImage}`);
console.log(`sessionAutoRequests: ${state.sessionAutoRequests}`);
console.log(`lastSkipReason: ${state.lastSkipReason}`);
console.log(pass ? '✅ 自动发言端到端通过' : '❌ 自动发言未触发');
process.exit(pass ? 0 : 1);
