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
$('pet').addEventListener('pointerdown', e => { dragging = { id: e.pointerId, x: e.screenX, y: e.screenY }; $('pet').setPointerCapture(e.pointerId); });
$('pet').addEventListener('pointermove', e => { if (!dragging || dragging.id !== e.pointerId) return; const dx = e.screenX - dragging.x, dy = e.screenY - dragging.y; if (dx || dy) { dragging.x = e.screenX; dragging.y = e.screenY; copilot.move(dragging.x - 52, dragging.y - 104); } });
$('pet').addEventListener('pointerup', e => { if (dragging?.id === e.pointerId) dragging = null; });
