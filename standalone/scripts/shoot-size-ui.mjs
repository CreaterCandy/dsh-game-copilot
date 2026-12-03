/**
 * 截设置页的「桌宠大小」区域（开发用）。
 * 用法：先起带调试端口的应用，再 node scripts/shoot-size-ui.mjs
 */
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9224);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find(t => t.url.endsWith('/ui/settings.html'));
if (!page) throw new Error('settings page not found');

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};

// 滚到「桌宠大小」那一节，并把该节的包围盒裁出来
await evaluate(`(()=>{
  const card = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('桌宠大小'));
  if (card) card.scrollIntoView({block:'start'});
  return !!card;
})()`);
await new Promise(r => setTimeout(r, 600));
const box = await evaluate(`(()=>{
  const card = [...document.querySelectorAll('.card')].find(c => c.textContent.includes('桌宠大小'));
  const r = card.getBoundingClientRect();
  // clip 要的是页面绝对坐标=getBoundingClientRect + 滚动偏移
  return JSON.stringify({
    x: Math.max(0, r.x + window.scrollX - 8),
    y: Math.max(0, r.y + window.scrollY - 8),
    width: Math.min(document.documentElement.scrollWidth, r.width + 16),
    height: r.height + 16,
  });
})()`);
const clip = JSON.parse(box);
const shot = await call('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } });
fs.mkdirSync('D:/AI-Copilot/_standalone_smoke', { recursive: true });
fs.writeFileSync('D:/AI-Copilot/_standalone_smoke/size-ui.png', Buffer.from(shot.result.data, 'base64'));
console.log('SCREENSHOT_OK', JSON.stringify(clip));
ws.close();
