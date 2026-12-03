const $ = id => document.getElementById(id);
let state = {}, dragging = null;
function render(s) {
  state = s;
  if (s.bubble) { $('bubble').textContent = s.bubble; $('bubble').className = s.bubbleKind === 'error' ? 'show error' : 'show'; }
  else $('bubble').className = '';
  const status = s.askStatus === 'thinking' ? '思考中' : s.voiceStatus === 'recording' ? '正在听' : s.voiceStatus === 'transcribing' ? '识别中' : s.voiceStatus === 'speaking' ? '正在说' : s.autoPaused ? '自动发言已暂停' : s.helperError ? '辅助进程异常' : '';
  $('status').textContent = status; $('status').className = status ? 'show' : '';
}
copilot.onState(render); copilot.getState().then(render);
copilot.onCommand(cmd => { if (cmd.type === 'show-type') { $('askbar').className = 'show'; setTimeout(() => $('text').focus(), 30); } });
$('askbar').addEventListener('submit', async e => { e.preventDefault(); const text = $('text').value.trim(); if (!text) return; $('text').value = ''; $('askbar').className = ''; copilot.endType(); try { await copilot.submit(text); } catch {} });
$('pet').addEventListener('pointerdown', async e => {
  const pressId = e.pointerId;
  $('pet').setPointerCapture(pressId);
  const bounds = await copilot.getBounds();
  if (!$('pet').hasPointerCapture(pressId)) return;
  dragging = { id: pressId, cursorX: e.screenX, cursorY: e.screenY, windowX: bounds.x, windowY: bounds.y };
});
$('pet').addEventListener('pointermove', e => {
  if (!dragging || dragging.id !== e.pointerId) return;
  const x = dragging.windowX + (e.screenX - dragging.cursorX);
  const y = dragging.windowY + (e.screenY - dragging.cursorY);
  copilot.move(x, y);
});
$('pet').addEventListener('pointerup', e => { if (dragging?.id === e.pointerId) dragging = null; });
$('pet').addEventListener('pointercancel', e => { if (dragging?.id === e.pointerId) dragging = null; });
