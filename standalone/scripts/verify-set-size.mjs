// 复现/验收：设置页「桌宠大小」滑条调到过窄时，IPC 参数无效的根因。
//
// 根因：HTML 滑条 min=70，JS widthForScale(70)=Math.round(340*70/100)=238，
// 而 ipc.mjs 的 overlay:set-size 校验器要求 width>=240 → 238 被判「IPC 参数无效」，
// 渲染层 catch{} 静默吞掉 → 拖到最左端那一格时窗口尺寸不变、标签不更新。
//
// 修法：把 HTML min 与 JS 的 MIN_SCALE 对齐到 71（=241px，>=240）。
// 本脚本用真实 Electron + CDP 直接调用 copilot.setOverlaySize 验证边界值。
//
// 用法：node scripts/verify-set-size.mjs
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 9361);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const verdict = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} —— ${detail}`);
};

async function main() {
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
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      try {
        const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        const set = targets.find(t => String(t.url || '').includes('settings'));
        if (set?.webSocketDebuggerUrl) { wsUrl = set.webSocketDebuggerUrl; break; }
      } catch { /* 还没起来 */ }
    }
    if (!wsUrl) throw new Error('连不上设置页的调试端口');

    const ws = new WebSocket(wsUrl);
    await new Promise(r => ws.addEventListener('open', r));
    let id = 0; const pending = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    const evaluate = (expr, timeout = 8000) => new Promise(res => {
      const myId = ++id;
      const timer = setTimeout(() => { pending.delete(myId); res({ __timeout: true }); }, timeout);
      pending.set(myId, m => { clearTimeout(timer); res(m.result?.result?.value ?? m.result?.exceptionDetails?.text ?? null); });
      ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate',
        params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    });

    // 直接走 preload 暴露的 copilot.setOverlaySize（和滑条 oninput 同一条 IPC）。
    // 返回值里带 width = 主进程真的改了窗口；抛错则被包成字符串返回。
    const call = async (w) => evaluate(
      `(async()=>{try{const r=await window.copilot.setOverlaySize(${w});return 'OK:'+r.width;}catch(e){return 'ERR:'+e.message;}})()`);

    console.log('\n=== 边界值验证 ===');
    const at70 = await call(238);   // HTML min=70 时算出的值
    const at71 = await call(241);   // 修正后最小值
    const mid = await call(680);    // 中间值
    const max = await call(1098);   // 滑条 max=323 时算出值

    console.log(`  width=238 (旧 min=70): ${at70}`);
    console.log(`  width=241 (新 min=71): ${at71}`);
    console.log(`  width=680 (中间值):    ${mid}`);
    console.log(`  width=1098 (max=323):  ${max}`);

    verdict('旧最小值 238 被校验器拒绝（复现根因）', String(at70).includes('ERR'),
      String(at70));
    verdict('新最小值 241 可用', String(at71).includes('OK'), String(at71));
    verdict('中间值 680 可用', String(mid).includes('OK'), String(mid));
    verdict('最大值 1098 可用', String(max).includes('OK'), String(max));

    // 读 HTML 里滑条的 min，确认已改成 71。
    const sliderMin = await evaluate(`document.getElementById('overlayScale').min`);
    verdict('HTML 滑条 min=71（与校验器对齐）', String(sliderMin) === '71', `min=${sliderMin}`);

    const pass = results.filter(r => r.ok).length, fail = results.length - pass;
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    if (fail) console.log('\n应用输出（末尾）：\n' + appOut.slice(-1500));
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { child.kill(); } catch {}
    await sleep(300);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
