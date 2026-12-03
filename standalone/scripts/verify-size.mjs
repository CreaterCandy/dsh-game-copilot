/**
 * 桌宠大小：滑条实时预览 + 保存即生效 + 相对屏幕示意图（端到端验证）。
 *
 * 用法：
 *   1) 先用带调试端口启动应用： electron --remote-debugging-port=9224 .
 *   2) node scripts/verify-size.mjs
 *
 * 验证点：
 *   A. 拖动滑条 → 小窗尺寸立刻变化（不重启），且宽高比始终固定 340:360；
 *   B. 点保存 → 配置落盘的是「请求值」，小窗立即变成对应尺寸（无需重启）；
 *   C. 设置页示意图 canvas 真的画出了东西（屏幕框 + 小窗框 + 人物虚线框）；
 *   D. 重启后尺寸不漂移（请求值 → 实际值的映射是稳定的）。
 *
 * 关于 DPI 量化：Windows 缩放不是 100% 时，setBounds 的请求值会被量化到物理像素，
 * 实际 bounds 可能差 1~2px。所以断言按「请求值 vs 实际值」分开核对，
 * 而不是要求两者严格相等。
 */
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9224);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find(t => t.url.endsWith('/ui/settings.html'));
if (!page) throw new Error('settings page not found: ' + targets.map(t => t.url).join(', '));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0; const pending = new Map();
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const call = (method, params = {}) => new Promise(resolve => {
  const id = ++seq; pending.set(id, resolve);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression => {
  const r = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) {
    throw new Error('页面脚本异常: ' + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
  }
  return r.result?.result?.value;
};

const fail = [];
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  → ' + detail : ''}`);
  if (!ok) fail.push(label);
};
const BASE_W = 340, BASE_H = 360;
const expectH = w => Math.round(w * BASE_H / BASE_W);

const before = await evaluate(`(async()=>{
  const c = await copilot.getConfig();
  return { overlay: { ...c.overlay } };
})()`);
console.log('初始配置尺寸:', JSON.stringify(before.overlay));

// —— A. 拖动滑条：实时预览 + 宽高比固定 ——
const dragged = await evaluate(`(async()=>{
  const slider = document.getElementById('overlayScale');
  const out = [];
  for (const scale of [90, 130, 170]) {
    slider.value = String(scale);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 350));
    const label = document.getElementById('overlaySize').textContent;
    const info = await copilot.previewInfo();
    out.push({ scale, label, actual: { width: info.overlay.width, height: info.overlay.height } });
  }
  return out;
})()`);
console.log('滑条拖动结果:', JSON.stringify(dragged));

for (const row of dragged) {
  const reqW = Math.round(BASE_W * row.scale / 100);
  // 实际尺寸 = 请求值经 DPI 量化，允许 ±3px
  check(Math.abs(row.actual.width - reqW) <= 3,
    `拖到 ${row.scale}% 时宽度符合请求值`, `请求 ${reqW}，实际 ${row.actual.width}`);
  check(Math.abs(row.actual.height - expectH(reqW)) <= 3,
    `拖到 ${row.scale}% 时宽高比固定`, `请求 ${reqW}×${expectH(reqW)}，实际 ${row.actual.width}×${row.actual.height}`);
  // 标签必须显示实际值（屏幕上真实尺寸）
  check(row.label.includes(String(row.actual.width)) && row.label.includes(String(row.actual.height)),
    `拖到 ${row.scale}% 时尺寸标签显示实际值`, `标签=${row.label}，实际=${row.actual.width}×${row.actual.height}`);
}
const widths = new Set(dragged.map(d => d.actual.width));
check(widths.size === dragged.length, '滑条拖动确实改变了小窗尺寸', `得到的宽度: ${[...widths].join(', ')}`);

// —— B. 保存即持久化（不需要重启） ——
const saved = await evaluate(`(async()=>{
  const slider = document.getElementById('overlayScale');
  slider.value = '150';
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 250));
  document.getElementById('save').click();
  await new Promise(r => setTimeout(r, 800));
  const c = await copilot.getConfig();
  const info = await copilot.previewInfo();
  return {
    status: document.getElementById('status').textContent,
    config: { width: c.overlay.width, height: c.overlay.height },
    live: { width: info.overlay.width, height: info.overlay.height },
  };
})()`);
console.log('保存后:', JSON.stringify(saved));
const reqSaved = Math.round(BASE_W * 1.5);
check(saved.config.width === reqSaved && saved.config.height === expectH(reqSaved),
  '保存后配置里写入请求值（可复现）', `config=${saved.config.width}×${saved.config.height}，期望 ${reqSaved}×${expectH(reqSaved)}`);
check(Math.abs(saved.live.width - reqSaved) <= 3 && Math.abs(saved.live.height - expectH(reqSaved)) <= 3,
  '保存后小窗立即变成新尺寸（无需重启）', `live=${saved.live.width}×${saved.live.height}`);
check(/已保存/.test(saved.status), '设置页提示已保存', saved.status);

// —— C. 示意图真的画了东西 ——
const preview = await evaluate(`(()=>{
  const c = document.getElementById('sizeCanvas');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let painted = 0; const colors = new Set();
  for (let i = 0; i < d.length; i += 4) {
    if (d[i+3] > 0) { painted++; colors.add(d[i]+','+d[i+1]+','+d[i+2]); }
  }
  return { painted, colors: colors.size, w: c.width, h: c.height };
})()`);
console.log('示意图画布:', JSON.stringify(preview));
check(preview.painted > 500, '示意图画布确实绘制了内容', `非空像素 ${preview.painted}`);
check(preview.colors >= 3, '示意图包含多种元素（屏幕框/小窗框/人物框）', `颜色数 ${preview.colors}`);

// 截图存档
const shot = await call('Page.captureScreenshot', { format: 'png' });
fs.mkdirSync('D:/AI-Copilot/_standalone_smoke', { recursive: true });
fs.writeFileSync('D:/AI-Copilot/_standalone_smoke/settings-size.png', Buffer.from(shot.result.data, 'base64'));
console.log('SCREENSHOT_OK');

// —— D. 幂等性：同一请求值反复设置，实际值必须一致（否则重启会漂移）——
const idem = await evaluate(`(async()=>{
  const out = [];
  for (const w of [306, 510, 680]) {
    const a = await copilot.setOverlaySize(w);
    await new Promise(r => setTimeout(r, 200));
    const b = await copilot.setOverlaySize(w);
    await new Promise(r => setTimeout(r, 200));
    out.push({ w, a: [a.width, a.height], b: [b.width, b.height] });
  }
  return out;
})()`);
for (const row of idem) {
  check(row.a[0] === row.b[0] && row.a[1] === row.b[1],
    `请求 ${row.w}px 时实际尺寸稳定（重启不漂移）`, `第一次 ${row.a.join('×')}，第二次 ${row.b.join('×')}`);
}

// —— 还原尺寸，避免污染用户配置 ——
const restored = await evaluate(`(async()=>{
  const w = ${before.overlay.width};
  const slider = document.getElementById('overlayScale');
  slider.value = String(Math.round(w * 100 / ${BASE_W}));
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 200));
  document.getElementById('save').click();
  await new Promise(r => setTimeout(r, 700));
  const c = await copilot.getConfig();
  return { overlay: c.overlay, status: document.getElementById('status').textContent };
})()`);
console.log('已还原尺寸:', JSON.stringify(restored.overlay));
check(Math.abs(restored.overlay.width - before.overlay.width) <= 2,
  '原尺寸已还原', `原 ${before.overlay.width}，还 ${restored.overlay.width}`);

ws.close();
console.log(fail.length ? `\n结果：${fail.length} 项失败 → ${fail.join(' / ')}` : '\n结果：全部通过');
process.exit(fail.length ? 1 : 0);
