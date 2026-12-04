// 真机端到端验收：整屏模式（captureScope='screen'）能否把屏幕发给模型。
//
// 老大 12-04 反馈：勾选看图后，两个窗口同时存在时模型只看到前台的命令行。
// 根因是设计只抓「前台单个窗口」。老大选了「抓整个屏幕」，
// 于是加 api.captureScope 开关（默认 screen），本脚本验证新链路。
//
// 判据：日志出现 capture/captured_screen 且 llm/request_ok 的 imageBytes > 0。
// 用真实 Electron + 真实模型端点；测试期间临时改配置，结束还原。
//
// 用法：node scripts/verify-screen-capture.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 9363);
const APPDATA = process.env.APPDATA;
const LOG = path.join(APPDATA, 'GamePetCopilot', 'logs', 'app.log');
const CONFIG = path.join(APPDATA, 'GamePetCopilot', 'config.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const verdict = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} —— ${detail}`);
};

function tailLog(since) {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(o => o && o.ts && o.ts > since);
}

async function main() {
  const original = fs.readFileSync(CONFIG, 'utf8');
  const cfg = JSON.parse(original);
  const oldWasEnabled = cfg.auto?.enabled;
  const oldScope = cfg.api?.captureScope;
  // 关掉自动发言免得干扰判读；强制设为整屏模式。
  cfg.auto = { ...(cfg.auto || {}), enabled: false };
  cfg.api = { ...(cfg.api || {}), captureScope: 'screen', vision: true };
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));

  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
  });
  let appOut = '';
  child.stdout.on('data', d => { appOut += d.toString(); });
  child.stderr.on('data', d => { appOut += d.toString(); });

  try {
    const mark = new Date().toISOString();
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        const ov = targets.find(t => String(t.url || '').includes('overlay'));
        if (ov?.webSocketDebuggerUrl) { wsUrl = ov.webSocketDebuggerUrl; break; }
      } catch { /* 还没起来 */ }
    }
    if (!wsUrl) throw new Error('连不上 overlay 的调试端口');
    const ws = new WebSocket(wsUrl);
    await new Promise(r => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    const evaluate = (expr, timeout = 20000) => new Promise(res => {
      const myId = ++id;
      const timer = setTimeout(() => { pending.delete(myId); res({ __timeout: true }); }, timeout);
      pending.set(myId, m => { clearTimeout(timer); res(m.result?.result?.value ?? m.result?.exceptionDetails?.text ?? null); });
      ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate',
        params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    });

    // 打字问答：overlay preload 的 submit 会走 ask.mjs 的截图分支。
    // 整屏模式下 ask.mjs 直接调 capture.screenShot()，不查前台、不挑窗口。
    const answer = await evaluate('window.copilot.submit("描述你看到的屏幕内容", true, "type")');
    await sleep(12000);
    const log = tailLog(mark);
    const screenEvents = log.filter(o => o.module === 'capture' && o.event === 'captured_screen');
    const reqs = log.filter(o => o.module === 'llm' && o.event === 'request_ok');
    const last = reqs.at(-1);

    console.log(`\n  submit 返回: ${String(answer).slice(0, 120)}`);
    console.log(`  captured_screen 事件: ${screenEvents.length}`);
    screenEvents.forEach(e => console.log(`    ${e.ts} ${JSON.stringify({ width: e.width, height: e.height, bytes: e.bytes })}`));
    console.log(`  最后一次模型请求: ${last ? `imageBytes=${last.imageBytes} streamed=${last.streamed}` : '无'}`);

    verdict('整屏截图事件出现', screenEvents.length > 0,
      screenEvents.length ? `${screenEvents[0].width}×${screenEvents[0].height}` : '日志里没有 captured_screen');
    verdict('整屏尺寸覆盖全屏（宽 > 1000）', screenEvents.length > 0 && screenEvents[0].width > 1000,
      screenEvents.length ? `width=${screenEvents[0].width}` : '无');
    verdict('模型收到图片（imageBytes > 0）', !!last && Number(last.imageBytes) > 0,
      last ? `imageBytes=${last.imageBytes}` : '没有模型请求');
    verdict('整屏图确实发给模型（字节数吻合）',
      !!last && screenEvents.length > 0 && Number(last.imageBytes) === Number(screenEvents.at(-1).bytes),
      last && screenEvents.length ? `请求=${last.imageBytes} 截图=${screenEvents.at(-1).bytes}` : '无法比对');

    const pass = results.filter(r => r.ok).length, fail = results.length - pass;
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    if (fail) console.log('\n应用输出（末尾）：\n' + appOut.slice(-2000));
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { child.kill(); } catch {}
    await sleep(400);
    // 还原配置：自动发言和 captureScope 都恢复原值。
    try {
      const cur = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
      if (oldWasEnabled !== undefined) cur.auto = { ...(cur.auto || {}), enabled: oldWasEnabled };
      if (oldScope === undefined) delete cur.api.captureScope;
      else cur.api.captureScope = oldScope;
      fs.writeFileSync(CONFIG, JSON.stringify(cur, null, 2));
    } catch (e) { console.error('还原配置失败：' + e.message); }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
