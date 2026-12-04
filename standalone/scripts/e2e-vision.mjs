// 真机端到端验收：语音问答 / 打字问答到底有没有把画面发给模型。
//
// 背景（12-03 晚间老大实测反馈）：
//   · 语音问答和打字问答，模型都「看不到屏幕」；
//   · 剪贴板问答（Alt+V）是好的。
// 三条路径在 ask.mjs 里走的是同一段代码，唯一差别是：
//   语音/打字在「识别/输入结束」才查前台，那时助理自己的窗口可能已经抢了焦点，
//   于是 isOwnProcess=true → 直接跳过截图 → 模型只收到纯文字。
//
// 这个脚本跑真实 Electron + 真实 DeepSeek，从 CDP 驱动三条路径，
// 然后到应用日志里核对 llm/request_ok 的 imageBytes。
//
// 用法：node scripts/e2e-vision.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 9357);
const APPDATA = process.env.APPDATA;
const LOG = path.join(APPDATA, 'GamePetCopilot', 'logs', 'app.log');
const CONFIG = path.join(APPDATA, 'GamePetCopilot', 'config.json');
const PY = path.join(process.env.LOCALAPPDATA, 'GamePetCopilot', 'runtime', 'venv', 'Scripts', 'pythonw.exe');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = [];
function verdict(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} —— ${detail}`);
}

function tailLog(since) {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, 'utf8').split('\n')
    .filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(o => o && o.ts && o.ts > since);
}

function requests(log) {
  return log.filter(o => o.module === 'llm' && o.event === 'request_ok');
}

async function main() {
  // 自动发言会往日志里塞自己的请求，干扰判读；测试期间先关掉，结束再还原。
  const original = fs.readFileSync(CONFIG, 'utf8');
  const cfg = JSON.parse(original);
  const autoWasEnabled = cfg.auto?.enabled;
  if (autoWasEnabled) { cfg.auto.enabled = false; fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2)); }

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
    let wsUrl = null;
    let targets = [];
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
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
    const evaluate = expr => new Promise(res => {
      const myId = ++id;
      pending.set(myId, m => res(m.result?.result?.value ?? m.result?.exceptionDetails?.text ?? null));
      ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate',
        params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    });
    /** 把某个页面（设置页/小窗）真正拉到前台，用来复现「前台是助理自己的窗口」。 */
    const bringToFront = async (urlPart) => {
      const target = targets.find(t => String(t.url || '').includes(urlPart));
      if (!target?.webSocketDebuggerUrl) return false;
      const page = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise(r => page.addEventListener('open', r));
      page.send(JSON.stringify({ id: 1, method: 'Page.bringToFront' }));
      await sleep(800);
      page.close();
      return true;
    };

    // 等应用真正就绪（语音进程预热完成）
    await sleep(3000);

    const fgInfo = JSON.parse(execFileSync(PY, [path.join(ROOT, 'runtime', 'fg_query.py')], { encoding: 'utf8' }).trim());
    console.log(`\n当前前台窗口: ${fgInfo.title || '(无标题)'} pid=${fgInfo.pid}`);
    console.log(`最近外部窗口: ${fgInfo.recent?.title || '(无)'} hwnd=${fgInfo.recent?.hwnd ?? '-'}`);

    // ── 用例 1：打字问答 ────────────────────────────────────────────────
    console.log('\n=== 用例 1：打字问答（Alt+X 路径）===');
    let mark = new Date().toISOString();
    await evaluate('window.copilot.beginType()');
    await sleep(1200);
    await evaluate('window.copilot.submit("请看一下我屏幕上现在是什么")');
    await sleep(9000);
    let log = tailLog(mark);
    let reqs = requests(log);
    let typeReq = reqs.at(-1);
    verdict('打字问答带图', !!typeReq && typeReq.imageBytes > 0,
      typeReq ? `imageBytes=${typeReq.imageBytes} ms=${typeReq.ms}` : '没有产生模型请求');
    const prefetchFailed = log.filter(o => o.event === 'type_prefetch_failed');
    verdict('打字路径不再必然预取失败', prefetchFailed.length === 0,
      prefetchFailed.length ? `仍有 ${prefetchFailed.length} 次 type_prefetch_failed：${prefetchFailed[0].error}` : '无 type_prefetch_failed');

    // ── 用例 2：语音问答（前台是外部窗口）──────────────────────────────
    console.log('\n=== 用例 2：语音问答（前台是外部窗口）===');
    mark = new Date().toISOString();
    await evaluate('window.copilot.submit("请看一下我屏幕上现在是什么", true, "voice")');
    await sleep(9000);
    log = tailLog(mark);
    reqs = requests(log);
    let voiceReq = reqs.at(-1);
    verdict('语音问答带图', !!voiceReq && voiceReq.imageBytes > 0,
      voiceReq ? `imageBytes=${voiceReq.imageBytes} ms=${voiceReq.ms}` : '没有产生模型请求');

    // ── 用例 3：语音问答（前台是助理自己的窗口）────────────────────────
    console.log('\n=== 用例 3：语音问答（前台是助理自己的窗口）===');
    mark = new Date().toISOString();
    const brought = await bringToFront('overlay.html');
    await sleep(800);
    const fg2 = JSON.parse(execFileSync(PY, [path.join(ROOT, 'runtime', 'fg_query.py')], { encoding: 'utf8' }).trim());
    const foregroundIsOurs = fg2.pid === child.pid;
    console.log(`  把设置页拉到前台: ${brought ? '成功' : '失败'}`);
    console.log(`  此刻前台: ${fg2.title || '(无标题)'} pid=${fg2.pid} 属于助理主进程(${child.pid})? ${foregroundIsOurs}`);
    await evaluate('window.copilot.submit("请看一下我屏幕上现在是什么", true, "voice")');
    await sleep(9000);
    log = tailLog(mark);
    reqs = requests(log);
    let ownReq = reqs.at(-1);
    verdict('前台是助理窗口时仍能带图', !!ownReq && ownReq.imageBytes > 0,
      ownReq ? `imageBytes=${ownReq.imageBytes} ms=${ownReq.ms}` : '没有产生模型请求');
    verdict('前台确实是助理自己的窗口（本用例前提）', foregroundIsOurs,
      `前台 pid=${fg2.pid}，主进程 pid=${child.pid}`);

    console.log('\n=== 日志里的截图与降级记录 ===');
    const last = tailLog(new Date(Date.now() - 120000).toISOString());
    for (const o of last) {
      if (['captured', 'prefetched', 'ask_capture_failed', 'ask_fg_failed', 'type_prefetch_failed',
        'voice_prefetch_failed', 'voice_fg_failed', 'captured_window'].includes(o.event)) {
        console.log(`  ${o.ts} ${o.module}/${o.event} ${JSON.stringify({ ...o, ts: undefined, module: undefined, event: undefined })}`);
      }
    }

    ws.close();
  } finally {
    child.kill();
    await sleep(600);
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已经退了 */ }
    if (autoWasEnabled) {
      try { fs.writeFileSync(CONFIG, original); } catch { /* 还原失败要手动处理 */ }
    }
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
  if (appOut.trim()) console.log('\n--- 应用 stdout/stderr ---\n' + appOut.slice(-2000));
  process.exit(failed.length ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
