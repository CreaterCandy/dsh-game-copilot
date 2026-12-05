/**
 * 验证「截图时桌宠完全不参与」——也就是「发言前闪一下」是否被彻底消除。
 *
 * 做法：
 *   1. 隔离实例 + mock 模型端点（不花 token、不碰真实配置/单实例锁）；
 *   2. 通过 CDP 把桌宠小窗涂成纯洋红 #FF00FF（桌面几乎不可能自然出现）；
 *   3. 等自动发言真正截一次屏，从 mock 收到的请求体里取回那张图；
 *   4. 用 electron 的 nativeImage 统计洋红像素。
 *
 * 判据：洋红像素为 0 → 系统级内容保护生效，截图里没有桌宠，自然也不会闪。
 *      洋红像素明显 > 0 → 保护没生效（该显卡/系统不支持），需要回退到「设透明」。
 */
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SELF_CAP_PORT || 9367);
const CDP = PORT + 1;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-selfcap-'));
const LOCAL = path.join(DATA, 'Local');
fs.mkdirSync(LOCAL, { recursive: true });
const UD = path.join(DATA, 'electron-user-data');
const SHOT = path.join(DATA, 'shot.jpg');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const realConfig = path.join(os.homedir(), 'AppData', 'Roaming', 'GamePetCopilot', 'config.json');
const cfg = JSON.parse(fs.readFileSync(realConfig, 'utf8'));
cfg.api.baseURL = `http://127.0.0.1:${PORT}/v1`;
cfg.api.model = 'mock-model';
cfg.api.vision = true;
cfg.api.captureScope = 'screen';
cfg.auto.enabled = true;
cfg.auto.consent = true;
cfg.auto.anyWindow = true;
cfg.auto.intervalSec = 15;  // 校验下限就是 15，写小了整份配置会被判损坏
cfg.auto.idleSec = 0;
cfg.auto.maxPerHour = 60;
cfg.voice.enabled = false;
fs.mkdirSync(path.join(DATA, 'GamePetCopilot'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'GamePetCopilot', 'config.json'), JSON.stringify(cfg));

let shots = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    const m = body.match(/"url":"data:image\/jpeg;base64,([^"]+)"/);
    if (m) { fs.writeFileSync(SHOT, Buffer.from(m[1], 'base64')); shots++; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '好' } }] }));
  });
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env, APPDATA: DATA, LOCALAPPDATA: LOCAL };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ['.', `--remote-debugging-port=${CDP}`, `--user-data-dir=${UD}`],
  { cwd: ROOT, windowsHide: true, stdio: 'ignore', env });

async function cdpTarget(substr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
      const t = list.find(x => String(x.url || '').includes(substr));
      if (t?.webSocketDebuggerUrl) return t;
    } catch { /* not up yet */ }
    await sleep(400);
  }
  return null;
}

async function evaluate(ws, expr) {
  const id = Math.floor(Math.random() * 1e6);
  return new Promise(res => {
    const onMsg = ev => {
      const m = JSON.parse(ev.data);
      if (m.id === id) { ws.removeEventListener('message', onMsg); res(m.result?.result?.value ?? null); }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    setTimeout(() => res(null), 4000);
  });
}

let painted = false;
try {
  // 1) 先设测试 Key，让自动发言有资格跑
  const st = await cdpTarget('settings.html');
  if (st) {
    const wss = new WebSocket(st.webSocketDebuggerUrl);
    await new Promise(r => wss.addEventListener('open', r));
    await evaluate(wss, "window.copilot.setConfig({apiKey:'e2e-test-key'})");
    try { wss.close(); } catch {}
  }

  // 2) 把桌宠涂成洋红
  const ov = await cdpTarget('overlay.html');
  if (ov) {
    const wso = new WebSocket(ov.webSocketDebuggerUrl);
    await new Promise(r => wso.addEventListener('open', r));
    painted = await evaluate(wso, `(() => {
      const d = document.createElement('div');
      d.id = '__magenta_probe';
      d.style.cssText = 'position:fixed;inset:0;background:#FF00FF;z-index:2147483647;pointer-events:none';
      document.body.appendChild(d);
      return true;
    })()`) === true;
    try { wso.close(); } catch {}
  }

  // 3) 等自动发言至少截一次（intervalSec=6，留足余量）
  const before = shots;
  await sleep(42000);
  console.log(`洋红注入: ${painted ? '成功' : '失败'}`);
  console.log(`截到图片: ${shots} 张（注入后新增 ${shots - before}）`);
} finally {
  try { child.kill(); } catch {}
  server.close();
}

if (!fs.existsSync(SHOT)) {
  console.log('❌ 没有拿到截图，无法判定');
  process.exit(1);
}

const out = execFileSync(electron, ['scripts/inspect-jpeg.cjs', SHOT], {
  cwd: ROOT, encoding: 'utf8', timeout: 30000,
  env: (() => { const e = { ...process.env }; delete e.ELECTRON_RUN_AS_NODE; return e; })(),
});
let stat = {};
try { stat = JSON.parse(String(out).trim().split('\n').filter(Boolean).pop()); } catch {}
console.log('像素统计:', JSON.stringify(stat));
const ok = typeof stat.magenta === 'number' && stat.magenta === 0;
console.log(ok
  ? '✅ 截图里没有桌宠（内容保护生效，发言前不会再有那一下闪）'
  : `❌ 截图里仍有洋红像素 ${stat.magenta} 个——内容保护没生效，需要回退到「设透明」方案`);
process.exit(ok ? 0 : 1);
