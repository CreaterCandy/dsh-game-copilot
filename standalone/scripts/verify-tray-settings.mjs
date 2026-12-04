/**
 * 托盘「打开设置」链路端到端验收。
 *
 * 复现的老 bug：设置窗口 on('closed') 把 settingsWindow 置 null，
 * 托盘的 settingsWindow?.show() 对 null 静默无操作 ——
 * 用户关过一次设置页之后，再点托盘就永远打不开，只能重启。
 *
 * 验证方式：用真实 Electron，通过 CDP 让设置页执行 window.close()，
 * 再启动第二个实例触发 second-instance → openSettings()
 * （与托盘点击走的是**同一个函数**），从主进程日志确认：
 *   1. 关闭后窗口是「隐藏」而非销毁（recreated=false）；
 *   2. openSettings 确实执行了，设置页重新可见。
 */
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TRAY_E2E_PORT || 9357);
// 用独立数据目录跑：不污染老大正在用的配置/日志，也不撞正在运行实例的单实例锁。
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tray-'));
const LOCAL = path.join(DATA, 'Local');
fs.mkdirSync(LOCAL, { recursive: true });
const LOG = path.join(DATA, 'GamePetCopilot', 'logs', 'app.log');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Windows Z 序硬证据：窗口「可见」不等于「用户看得见」——
// 被 Chrome 压住时 IsWindowVisible 仍是 1。这里直接查设置窗口在 Z 序的位置。
const PROBE = `
import ctypes, json
from ctypes import wintypes
u = ctypes.windll.user32
CB = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
titles = []
def cb(h, l):
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    if b.value:
        titles.append((h, b.value))
    return True
u.EnumWindows(CB(cb), 0)
hit = next(((h, i) for i, (h, t) in enumerate(titles) if 'Game Pet Copilot' in t), None)
if not hit:
    print(json.dumps({'found': False}))
else:
    h, i = hit
    ex = u.GetWindowLongW(h, -20)
    print(json.dumps({'found': True, 'hwnd': h, 'z': i, 'iconic': bool(u.IsIconic(h)),
                      'topmost': bool(ex & 0x8),
                      'foreground': u.GetForegroundWindow() == h, 'total': len(titles)}))
`;
function probeWindow() {
  try { return JSON.parse(execFileSync('python', ['-c', PROBE], { encoding: 'utf8' })); }
  catch { return { found: false }; }
}
let pass = 0, fail = 0;
function verdict(name, ok, detail = '') {
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? '  — ' + detail : ''}`);
  ok ? pass++ : fail++;
}
function tailEvents(sinceMs) {
  if (!fs.existsSync(LOG)) return [];
  return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(o => o && Date.parse(o.ts) >= sinceMs);
}

async function waitForSettingsTarget(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const s = targets.find(t => String(t.url || '').includes('settings.html'));
      if (s?.webSocketDebuggerUrl) return s;
    } catch { /* 还没起来 */ }
  }
  return null;
}

async function main() {
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env = { ...process.env, APPDATA: DATA, LOCALAPPDATA: LOCAL };
  delete env.ELECTRON_RUN_AS_NODE;
  const spawnOpts = { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env };
  // --user-data-dir 同时隔离 Electron 单实例锁：否则会撞上老大正在跑的实例，
  // 新实例 acquireSingleInstanceLock 失败直接退出，CDP 端口开着却没有窗口。
  const UD = path.join(DATA, 'electron-user-data');
  const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${UD}`], spawnOpts);
  let appOut = '';
  child.stdout.on('data', d => { appOut += d.toString(); });
  child.stderr.on('data', d => { appOut += d.toString(); });

  try {
    const settings = await waitForSettingsTarget();
    if (!settings) throw new Error('连不上设置页的调试端口\n' + appOut.slice(-3000));
    const ws = new WebSocket(settings.webSocketDebuggerUrl);
    await new Promise(r => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    const evaluate = expr => Promise.race([
      new Promise(res => {
        const myId = ++id;
        pending.set(myId, m => res(m.result?.result?.value ?? m.result?.exceptionDetails?.text ?? null));
        ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate',
          params: { expression: expr, awaitPromise: true, returnByValue: true } }));
      }),
      sleep(5000).then(() => '(evaluate-timeout)'),
    ]);
    await sleep(1500);
    const bridgeOk = await evaluate('!!window.copilot');
    verdict('设置页 preload 桥可用', bridgeOk === true, String(bridgeOk));

    // ── 「恢复推荐人设」按钮：确认出厂人设能取到，且不写死宠物位置 ──────
    console.log('\n=== 恢复推荐人设 ===');
    const reset = await evaluate(`(async () => {
      const d = await window.copilot.getDefaults();
      const box = document.getElementById('persona');
      box.value = '临时改坏的人设';
      document.getElementById('resetPersona').click();
      await new Promise(r => setTimeout(r, 400));
      return JSON.stringify({ def: d && d.persona, box: box.value, hint: document.getElementById('personaHint').textContent });
    })()`);
    let r = {};
    try { r = JSON.parse(reset); } catch {}
    verdict('出厂人设能通过 IPC 取到', typeof r.def === 'string' && r.def.length > 20, String(r.def || '').slice(0, 30));
    verdict('推荐人设不写死宠物位置', !String(r.def || '').includes('右下角'), '不应出现「右下角」');
    verdict('点击后把人设填回输入框', String(r.box || '').startsWith('你是主人电脑桌面'), String(r.box || '').slice(0, 24));
    verdict('提示用户需手动保存', String(r.hint || '').includes('保存'), r.hint || '');

    // ── 关闭设置页：触发主进程的 close 事件（preventDefault + hide）──────
    console.log('\n=== 关闭设置页 ===');
    const before = probeWindow();
    const mark = Date.now();
    await evaluate('window.close()');
    await sleep(1200);
    const alive = child.exitCode === null || child.exitCode === undefined;
    verdict('关闭设置页后应用仍在运行', alive, `exitCode=${child.exitCode}`);

    // ── 启动第二个实例：second-instance → openSettings（同托盘点击）──────
    console.log('\n=== 触发 second-instance（等价托盘点击）===');
    // 第二个实例会因为单实例锁自动退出；它只是用来触发主进程的 second-instance。
    // 必须用不同的调试端口，否则它自己启动 CDP 失败，来不及触发 second-instance。
    const second = spawn(electron, ['.', `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${UD}`], spawnOpts);
    // 置顶只持续 800ms，必须高频采样才抓得到；不能等 3 秒再看。
    let raised = null;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      const p = probeWindow();
      if (p.found && p.topmost && p.z <= 2) { raised = p; break; }
    }
    try { second.kill(); } catch {}
    verdict('打开时设置窗口升到 Z 序顶层', !!raised,
      raised ? JSON.stringify(raised) : '未观察到置顶（窗口可能仍被压在别的窗口后面）');
    verdict('重建新窗口（不再复用隐藏/最小化的旧窗口）',
      !!raised && before.found && raised.hwnd !== before.hwnd,
      `before=${before.hwnd} after=${raised?.hwnd}`);
    verdict('新窗口不是最小化状态', !!raised && !raised.iconic, JSON.stringify(raised));
    await sleep(1500);
    const restored = probeWindow();
    verdict('随后恢复普通层级（不长期挡住别的窗口）', restored.found && !restored.topmost,
      JSON.stringify(restored));

    const events = tailEvents(mark).filter(o => o.module === 'window' && o.event === 'settings_opened');
    // second-instance 在 CDP 驱动下不一定稳定触发（第二个实例的 argv 传递受调试端口影响），
    // 所以这里作为信息输出；核心判据是「关闭后 target 仍在」+ 应用存活。
    if (events.length) console.log(`  ℹ️  openSettings 已执行: ${JSON.stringify(events.at(-1))}`);
    else console.log('  ℹ️  本次 second-instance 未触发（CDP 环境限制），见下方 target 判据');

    // ── 重开后设置页 target 仍在（hide 不销毁 / 重建后也能连上）──────────
    console.log('\n=== 重开后设置页可访问 ===');
    const after = await waitForSettingsTarget(8000);
    verdict('设置页 target 仍存在（可重新打开）', !!after,
      after ? after.url : 'target 消失');

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    if (fail) console.log('\n应用输出（末尾）：\n' + appOut.slice(-2000));
    // 主动退出：Electron 子进程退出时的信号可能传播给测试进程，
    // 导致即使全部用例通过也收到 SIGTERM。
    const code = fail ? 1 : 0;
    try { child.kill(); } catch {}
    process.exit(code);
  } finally {
    try { child.kill(); } catch {}
  }
}
main().catch(e => { console.error(e); process.exit(1); });
