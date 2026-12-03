const $ = id => document.getElementById(id);
const ANIMATIONS = {
  idle: '待机呼吸休闲',
  think: '工作状态-思考冒泡',
  answer: '工作状态-雀跃庆祝',
  surprise: '被吓一跳',
};
// 动画素材是 640×360 的 WebM，四周有大片透明留白。
// 下面两组数据由 scripts/measure-animations.mjs 实测得出（逐帧取 alpha 包围盒的并集）：
//   PET_FRAME —— 全部动画的并集，用来裁剪，保证任何一段动画都不会被切掉；
//   PET_BOX   —— 每段动画里角色头顶的实际位置，用来把状态标签贴在头顶正上方。
// 用实测值而不是写死像素，素材换了也不用改代码。
const PET_FRAME = { left: 0.1906, top: 0.0222, right: 0.7625, bottom: 0.9222 };
// 每段动画的角色包围盒与「真实头顶」。
// top 用 headTop（实心连续宽度 ≥ 帧宽 10% 的第一行），而不是含描边的包围盒顶——
// 后者会落在呆毛/思考泡泡/特效这类细高元素上，标签就会浮在人物上方一大截。
const PET_BOX = {
  '东张西望': { left: 0.3250, top: 0.2389, right: 0.6750, cx: 0.4984 },
  '工作状态-原地踱步张望': { left: 0.2906, top: 0.2333, right: 0.6813, cx: 0.4938 },
  '工作状态-思考冒泡': { left: 0.2875, top: 0.2444, right: 0.6813, cx: 0.4938 },
  '工作状态-雀跃庆祝': { left: 0.3219, top: 0.1889, right: 0.6906, cx: 0.4406 },
  '待机呼吸休闲': { left: 0.3063, top: 0.2333, right: 0.6781, cx: 0.4906 },
  '悠闲哼歌': { left: 0.2406, top: 0.2444, right: 0.7625, cx: 0.4938 },
  '点击回应-害羞惊讶': { left: 0.3281, top: 0.2389, right: 0.6781, cx: 0.4938 },
  '点击回应-开心跃动': { left: 0.2969, top: 0.1556, right: 0.7031, cx: 0.5016 },
  '被吓一跳': { left: 0.3281, top: 0.2278, right: 0.6750, cx: 0.4969 },
  '鲸鱼吐泡泡特效': { left: 0.1906, top: 0.2389, right: 0.6750, cx: 0.4969 },
};
const PET_BOX_FALLBACK = { left: 0.30, top: 0.2333, right: 0.68, cx: 0.49 };
let state = {}, dragging = null, inputOpen = false, inputTimer = null, currentAnimation = '';
const BADGE_HEIGHT = 22;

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
  layoutPet();
}
$('video').addEventListener('loadeddata', () => { layoutPet(); layoutOverlays(); });
$('video').addEventListener('error', () => {
  if (currentAnimation === ANIMATIONS.idle) $('video').style.display = 'none';
  else loadAnimation(ANIMATIONS.idle);
});
/**
 * 按实测的角色边界裁剪视频：把透明留白切掉，让角色填满宠物框。
 * 这样小窗放大时角色才会跟着变大（原来宠物宽度写死 220px，窗口变大它也不变）。
 */
function layoutPet() {
  const pet = $('pet'), video = $('video');
  const vw = video.videoWidth || 640, vh = video.videoHeight || 360;
  const boxW = pet.clientWidth;
  if (!boxW) return;
  const cropW = (PET_FRAME.right - PET_FRAME.left) * vw;
  const cropH = (PET_FRAME.bottom - PET_FRAME.top) * vh;
  if (!cropW || !cropH) return;
  // 留 12% 余量给投影，否则 overflow:hidden 会把角色的投影切掉。
  const scale = (boxW * 0.88) / cropW;
  const cropPixelW = cropW * scale, cropPixelH = cropH * scale;
  video.style.width = Math.round(vw * scale) + 'px';
  video.style.height = Math.round(vh * scale) + 'px';
  video.style.left = Math.round((boxW - cropPixelW) / 2 - PET_FRAME.left * vw * scale) + 'px';
  video.style.top = Math.round(cropPixelH * 0.08 - PET_FRAME.top * vh * scale) + 'px';
  const height = Math.round(cropPixelH * 1.08);
  if (pet.style.height !== height + 'px') pet.style.height = height + 'px';
}
/**
 * 角色在窗口里的实际位置（头顶那条线），用来把气泡和状态标签贴在人物身边。
 * 直接量 video 元素的位置换算，避免和 layoutPet() 里的裁剪公式重复推导而算偏。
 */
function petAnchor() {
  const video = $('video');
  const vw = video.videoWidth || 640, vh = video.videoHeight || 360;
  const rect = video.getBoundingClientRect();
  if (!rect.width) return null;
  const scale = rect.width / vw;
  const box = PET_BOX[currentAnimation] || PET_BOX_FALLBACK;
  return {
    top: rect.top + box.top * vh * scale,
    center: rect.left + (box.cx != null ? box.cx : (box.left + box.right) / 2) * vw * scale,
  };
}
/**
 * 气泡与状态标签一律贴着角色排布：
 * 状态标签紧贴头顶上方，气泡再往上一格。
 * 之前状态标签钉在窗口右上角、宠物宽度写死，窗口一放大标签就离人物很远。
 */
function layoutOverlays() {
  const anchor = petAnchor();
  if (!anchor) return;
  const winH = window.innerHeight;
  const gap = 6;
  const badge = $('status'), bubble = $('bubble');
  badge.style.top = 'auto';
  badge.style.right = 'auto';
  badge.style.bottom = Math.round(winH - anchor.top + gap) + 'px';
  badge.style.left = Math.round(anchor.center) + 'px';
  const bubbleBottom = winH - anchor.top + gap + BADGE_HEIGHT + gap;
  bubble.style.bottom = Math.round(bubbleBottom) + 'px';
  // 气泡向上生长，但不能超出窗口顶部。
  const roomAbove = winH - bubbleBottom - 6;
  bubble.style.maxHeight = Math.max(40, Math.min(bubbleBottom - 10, roomAbove)) + 'px';
  // 输入条跟着气泡走，避免压到人物身上。
  $('askbar').style.bottom = Math.round(bubbleBottom) + 'px';
}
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
  layoutOverlays();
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
  const observer = new ResizeObserver(() => { layoutPet(); layoutOverlays(); reportHitRects(); });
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
