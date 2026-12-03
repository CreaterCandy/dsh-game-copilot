const $ = id => document.getElementById(id);
const ANIMATIONS = {
  idle: '待机呼吸休闲',
  think: '工作状态-思考冒泡',
  answer: '工作状态-雀跃庆祝',
  surprise: '被吓一跳',
};
let state = {}, dragging = null, inputOpen = false, inputTimer = null, currentAnimation = '';

function animationFor(s) {
  if (s.askStatus === 'thinking') return ANIMATIONS.think;
  if (s.bubbleKind === 'error') return ANIMATIONS.surprise;
  if (s.bubbleKind === 'answer' || s.voiceStatus === 'speaking') return ANIMATIONS.answer;
  return ANIMATIONS.idle;
}function loadAnimation(name) {
  if (!name || name === currentAnimation) return;
  currentAnimation = name;
  const video = $('video');
  video.src = `animations/${encodeURIComponent(name)}.webm`;
  video.style.display = '';
  video.play?.().catch(() => {});
}
$('video').addEventListener('error', () => {
  if (currentAnimation === ANIMATIONS.idle) $('video').style.display = 'none';
  else loadAnimation(ANIMATIONS.idle);
});
function render(s) {
  state = { ...state, ...s };
  // 气泡要从合并后的 state 读：主进程每次状态更新都会带上 bubble，
  // 若这里只看本次 patch 的 s.bubble，缺字段时就会把气泡清掉，
  // 表现为「语音还在念，文字却先消失了」。
  const bubble = state.bubble || '';
  if (bubble) { $('bubble').textContent = bubble; $('bubble').className = state.bubbleKind === 'error' ? 'show error' : 'show'; }
  else $('bubble').className = '';
  const status = state.askStatus === 'thinking' ? '思考中' : state.voiceStatus === 'recording' ? '正在听' : state.voiceStatus === 'transcribing' ? '识别中' : state.voiceStatus === 'speaking' ? '正在说' : state.autoPaused ? '自动发言已暂停' : state.helperError ? '辅助进程异常' : '';
  $('status').textContent = status; $('status').className = status ? 'show' : '';
  loadAnimation(animationFor(state));
  reportHitRects();
}
function rectOf(node) {
  if (!node || getComputedStyle(node).display === 'none') return null;
  const r = node.getBoundingClientRect();
  return r.width && r.height ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null;
}
let lastHitJson = '';
function reportHitRects() {
  const next = { pet: rectOf($('pet')), askbar: rectOf($('askbar')) };
  const json = JSON.stringify(next);
  if (json === lastHitJson) return;
  lastHitJson = json;
  copilot.setHitRects(next).catch(() => {});
}
if (window.ResizeObserver) {
  const observer = new ResizeObserver(reportHitRects);
  for (const node of [$('root'), $('bubble'), $('askbar'), $('pet')]) observer.observe(node);
}
setInterval(reportHitRects, 400);

async function closeInput() {
  if (!inputOpen) return;
  inputOpen = false;
  clearTimeout(inputTimer); inputTimer = null;
  $('askbar').className = '';
  $('root').classList.remove('input-open');
  try { await copilot.endType(); } catch {}
  reportHitRects();
}
function openInput() {
  if (inputOpen) { $('text').focus(); return; }
  inputOpen = true;
  $('text').value = '';
  $('askbar').className = 'show';
  $('root').classList.add('input-open');
  requestAnimationFrame(() => { $('text').focus(); $('text').select(); });
  inputTimer = setTimeout(() => closeInput(), 45000);
  reportHitRects();
}
copilot.onCommand(cmd => { if (cmd.type === 'show-type') openInput(); });
$('text').addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('askbar').requestSubmit(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeInput(); }
});
$('askbar').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  await closeInput();
  try { await copilot.submit(text); } catch {}
});
window.addEventListener('blur', () => { if (inputOpen) closeInput(); });

$('pet').addEventListener('pointerdown', async e => {
  if (e.button !== 0 || inputOpen) return;
  const pressId = e.pointerId;
  $('pet').setPointerCapture(pressId);
  copilot.setDragging(true).catch(() => {});
  $('pet').classList.add('dragging');
  const bounds = await copilot.getBounds();
  if (!$('pet').hasPointerCapture(pressId)) return;
  dragging = { id: pressId, cursorX: e.screenX, cursorY: e.screenY, windowX: bounds.x, windowY: bounds.y };
  e.preventDefault();
});
$('pet').addEventListener('pointermove', e => {
  if (!dragging || dragging.id !== e.pointerId) return;
  copilot.move(dragging.windowX + (e.screenX - dragging.cursorX), dragging.windowY + (e.screenY - dragging.cursorY));
});
async function endDrag(e) {
  if (!dragging || (e.pointerId != null && dragging.id !== e.pointerId)) return;
  if (e.type === 'pointerup' && Number.isFinite(e.screenX) && Number.isFinite(e.screenY)) {
    copilot.move(dragging.windowX + (e.screenX - dragging.cursorX), dragging.windowY + (e.screenY - dragging.cursorY));
  }
  dragging = null;
  $('pet').classList.remove('dragging');
  if (e.pointerId != null) { try { $('pet').releasePointerCapture(e.pointerId); } catch {} }
  copilot.setDragging(false).catch(() => {});
}
for (const type of ['pointerup', 'pointercancel']) {
  $('pet').addEventListener(type, endDrag);
  window.addEventListener(type, endDrag);
}
copilot.onState(render); copilot.getState().then(render);
loadAnimation(ANIMATIONS.idle); reportHitRects();
