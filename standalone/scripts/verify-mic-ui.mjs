// 在真实 Electron 里点「麦克风自检」，验证电平柱状图确实画出来了。
//
// 跑法：
//   1) 先启动应用：electron --remote-debugging-port=9224 .
//   2) node scripts/verify-mic-ui.mjs
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9224);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find(t => t.url.endsWith('/ui/settings.html'));
if (!page) throw new Error('settings page not found');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const pending = new Map();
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};

await evaluate(`(()=>{
  const card = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('麦克风自检'));
  if (card) card.scrollIntoView({block:'center'});
  return !!card;
})()`);
await new Promise(r => setTimeout(r, 500));

console.log('点击「录 5 秒测试」…（请对着麦克风说话）');
await evaluate(`document.getElementById('micTest').click(); true`);
await new Promise(r => setTimeout(r, 7000));

const raw = await evaluate(`(()=>{
  const box = document.getElementById('micLevels');
  const bars = [...box.querySelectorAll('i')];
  return JSON.stringify({
    hint: document.getElementById('micHint').textContent.trim(),
    barCount: bars.length,
    heights: bars.map(b => b.style.height || b.getBoundingClientRect().height),
    idleCount: bars.filter(b => b.classList.contains('idle')).length,
    empty: box.classList.contains('empty'),
  });
})()`);
const st = JSON.parse(raw);
console.log('自检结果:', JSON.stringify(st, null, 2));

// 有没有人说话这轮无法保证，所以两种结果都算通过：
//   ① 有人说话 → 至少一格明显高于底噪；
//   ② 没人说话 → 全部都是底噪，且话术明确说「没收到声音」而不是谎报故障。
const hasSpeech = st.heights.some(h => parseFloat(h) > 12);
const allIdle = st.heights.every(h => parseFloat(h) <= 6);
const saysNoSound = /没收到声音|声音偏小|麦克风正常/.test(st.hint);

const checks = [
  ['柱状图已渲染', st.barCount > 0],
  ['柱子都拿到了高度', st.heights.every(h => /px$/.test(String(h)) && parseFloat(h) >= 2)],
  ['底噪格被标灰', st.idleCount > 0],
  ['提示语有内容', st.hint.length > 0],
  ['不是「没有采集到数据」', !/没有采集到任何音频数据/.test(st.hint)],
  ['不是「全是 0」', !/全是 0/.test(st.hint)],
  ['话术给出了可执行结论', saysNoSound],
  [hasSpeech ? '检测到人声电平' : '全底噪时如实提示（无人说话）', hasSpeech || allIdle],
];
let ok = true;
for (const [name, pass] of checks) {
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) ok = false;
}

const boxRaw = await evaluate(`(()=>{
  const card = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('麦克风自检'));
  const r = card.getBoundingClientRect();
  return JSON.stringify({
    x: Math.max(0, r.x + window.scrollX - 8),
    y: Math.max(0, r.y + window.scrollY - 8),
    width: Math.min(document.documentElement.scrollWidth, r.width + 16),
    height: r.height + 16,
  });
})()`);
const clip = JSON.parse(boxRaw);
const shot = await call('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } });
fs.mkdirSync('D:/AI-Copilot/_standalone_smoke', { recursive: true });
fs.writeFileSync('D:/AI-Copilot/_standalone_smoke/mic-ui.png', Buffer.from(shot.result.data, 'base64'));
console.log('截图已保存: D:/AI-Copilot/_standalone_smoke/mic-ui.png');

ws.close();
console.log(ok ? 'RESULT=PASS' : 'RESULT=FAIL');
process.exit(ok ? 0 : 1);
