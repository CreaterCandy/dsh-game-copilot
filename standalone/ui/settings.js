const $ = id => document.getElementById(id);
let cfg;
const fields = { baseURL:'api.baseURL', model:'api.model', vision:'api.vision', captureScope:'api.captureScope', persona:'persona', clipboardAsk:'hotkeys.clipboardAsk', typeAsk:'hotkeys.typeAsk', toggleOverlay:'hotkeys.toggleOverlay', voiceEnabled:'voice.enabled', voiceBackend:'voice.backend', voiceVoice:'voice.voice', voiceRate:'voice.rate', voiceInputDevice:'voice.inputDevice', autoEnabled:'auto.enabled', autoConsent:'auto.consent', autoInterval:'auto.intervalSec', autoIdle:'auto.idleSec', autoMax:'auto.maxPerHour', autoAny:'auto.anyWindow', showOnStart:'ui.showSettingsOnStart' };
const get = p => p.split('.').reduce((o,k)=>o[k],cfg);
const set = (p,v) => { const keys=p.split('.'); let o=cfg; for(const k of keys.slice(0,-1)) o=o[k]; o[keys.at(-1)]=v; };
function fill(c) {
  cfg = structuredClone(c); delete cfg.api.keyEncrypted; delete cfg.apiKeySet;
  for (const [id,p] of Object.entries(fields)) { const el=$(id); if(!el) continue; const v=get(p); if(el.type==='checkbox') el.checked=v; else el.value=v; }
  $('autoGames').value = c.auto.games.join(', ');
  $('apiKey').value = '';
  $('keyHint').textContent = c.apiKeySet ? 'API Key 已加密保存；输入新值可替换。' : '尚未保存 API Key。';
}
function collect() {
  for (const [id,p] of Object.entries(fields)) { const el=$(id); if(!el) continue; let v=el.type==='checkbox'?el.checked:el.value; if(['autoInterval','autoIdle','autoMax'].includes(id)) v=Number(v); if(id==='voiceRate') v=Number(v); set(p,v); }
  cfg.auto.games = $('autoGames').value.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
  // 小窗尺寸由滑条统一管理（宽高比固定），这里直接取当前滑条值
  const width = widthForScale(Number($('overlayScale').value));
  cfg.overlay.width = width;
  cfg.overlay.height = Math.round(width * OVERLAY_BASE.height / OVERLAY_BASE.width);
  if ($('apiKey').value) cfg.apiKey = $('apiKey').value.trim();
  return cfg;
}async function refresh() { const c=await copilot.getConfig(); fill(c); const s=await copilot.getState(); renderState(s); await syncSizeUi(); }

// —— 桌宠大小滑条 ——
// 宽高比固定（高度由宽度推导），拖动时立刻改小窗，保存后持久化。
//
// DPI 量化：Windows 缩放不是 100% 时，setBounds 的请求值会被量化到物理像素，
// 实际 bounds 可能比请求值大 1~2px（306 → 307）。这个量化是「请求值 → 实际值」
// 的稳定映射，把实际值回灌会累积漂移。所以分工是：
//   存配置 = 请求值（可复现，重启后尺寸不变）；
//   显示给用户 = 实际值（屏幕上真实是多少就显示多少）。
const OVERLAY_BASE = { width: 340, height: 360 };
// 滑条范围与 config.mjs 的 OVERLAY_MIN/MAX_WIDTH 对齐：
// 240/340 = 70.6% → 71%，1100/340 = 323.5% → 323%
const MIN_SCALE = 71, MAX_SCALE = 323;
let actualSize = { width: OVERLAY_BASE.width, height: OVERLAY_BASE.height };
function widthForScale(scale) { return Math.round(OVERLAY_BASE.width * scale / 100); }
function scaleForWidth(width) { return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(width * 100 / OVERLAY_BASE.width))); }
// 桌宠人物在窗口里的实测占比（由 scripts/shoot-overlay.mjs 实测得出）：
//   PET_W_RATIO = 裁剪区宽占视频渲染宽的比例 × 视频渲染宽占窗口宽的比例
//     = (0.7625-0.1906) × 0.88×0.66 / (0.7625-0.1906) ≈ 0.580
//   PET_H_RATIO = 角色高度占窗口高的比例 ≈ 0.50（人物从头顶到脚底）
//   PET_BOTTOM  = 人物底部距窗口底部的距离占窗口高的比例 ≈ 0.02
// 之前示意图里写的是 0.377，与实际不符，虚线框画得又小又偏。
const PET_W_RATIO = 0.580, PET_H_RATIO = 0.50, PET_BOTTOM = 0.02;
function sizeLabel(width, height) {
  const h = height != null ? height : Math.round(width * OVERLAY_BASE.height / OVERLAY_BASE.width);
  return `${width} × ${h}`;
}
async function syncSizeUi() {
  const slider = $('overlayScale');
  const width = Number(cfg?.overlay?.width) || OVERLAY_BASE.width;
  slider.value = String(scaleForWidth(width));
  // 先问主进程要一次真实尺寸，免得标签和实际渲染差 1px
  try {
    const info = await copilot.previewInfo();
    if (info?.overlay) actualSize = { width: info.overlay.width, height: info.overlay.height };
  } catch {}
  $('overlaySize').textContent = sizeLabel(actualSize.width, actualSize.height);
  $('overlayPetSize').textContent = `桌宠人物约 ${Math.round(actualSize.width * PET_W_RATIO)} 像素宽`;
  await drawSizePreview();
}
async function drawSizePreview() {
  const canvas = $('sizeCanvas');
  if (!canvas) return;
  let info;
  try { info = await copilot.previewInfo(); } catch { return; }
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  // 缩放要同时容下「屏幕」和「小窗」：小窗可能挂在屏幕边缘外半截，
  // 只按屏幕算缩放会把小窗画到画布外，看不出它到底多大。
  const sw = info.screen.width, sh = info.screen.height;
  const ow = actualSize.width, oh = actualSize.height;
  const spanX = Math.min(info.overlay.x + ow, sw) - Math.max(info.overlay.x, 0);
  const spanY = Math.min(info.overlay.y + oh, sh) - Math.max(info.overlay.y, 0);
  const s = Math.min(W / Math.max(sw, spanX || sw), H / Math.max(sh, spanY || sh)) * 0.9;
  const ox = (W - sw * s) / 2 - info.screen.x * s;
  const oy = (H - sh * s) / 2 - info.screen.y * s;
  // 屏幕
  ctx.fillStyle = '#eef3fb';
  ctx.fillRect(ox, oy, sw * s, sh * s);
  ctx.strokeStyle = '#cdd6e2';
  ctx.strokeRect(ox, oy, sw * s, sh * s);
  // 小窗（含超出屏幕的部分，超出部分画成斜纹警示）
  const bx = ox + info.overlay.x * s, by = oy + info.overlay.y * s;
  ctx.save();
  ctx.beginPath(); ctx.rect(bx, by, ow * s, oh * s); ctx.clip();
  ctx.fillStyle = 'rgba(40,105,216,.14)';
  ctx.fillRect(bx, by, ow * s, oh * s);
  ctx.restore();
  ctx.strokeStyle = '#2869d8';
  ctx.strokeRect(bx, by, ow * s, oh * s);
  // 超出屏幕的部分：红色斜纹
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(ox, oy, sw * s, sh * s);
  ctx.clip('evenodd');
  ctx.strokeStyle = 'rgba(180,35,24,.75)';
  ctx.lineWidth = 1;
  for (let d = -oh * s; d < ow * s; d += 7) {
    ctx.beginPath(); ctx.moveTo(bx + d, by); ctx.lineTo(bx + d + oh * s, by + oh * s); ctx.stroke();
  }
  ctx.restore();
  // 桌宠人物：按动画实测比例画虚线框
  const petW = ow * PET_W_RATIO * s, petH = oh * PET_H_RATIO * s;
  const px = bx + (ow * s - petW) / 2;
  const py = by + oh * s - petH - oh * PET_BOTTOM * s;
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = '#b42318';
  ctx.strokeRect(px, py, petW, petH);
  ctx.setLineDash([]);
  ctx.fillStyle = '#7b8798';
  ctx.font = '11px sans-serif';
  ctx.fillText(`屏幕 ${sw}×${sh}`, ox + 4, oy + 13);
  ctx.fillText(`小窗 ${sizeLabel(actualSize.width, actualSize.height)}`, ox + 4, oy + 28);
  const off = info.overlay.x + ow > sw || info.overlay.y + oh > sh || info.overlay.x < 0 || info.overlay.y < 0;
  if (off) {
    ctx.fillStyle = '#b42318';
    ctx.fillText('小窗有部分超出屏幕（斜纹处）', ox + 4, oy + 43);
  }
}
$('overlayScale').oninput = async e => {
  const width = widthForScale(Number(e.target.value));
  try {
    const now = await copilot.setOverlaySize(width);
    if (now?.width) actualSize = { width: now.width, height: now.height };
  } catch {}
  $('overlaySize').textContent = sizeLabel(actualSize.width, actualSize.height);
  $('overlayPetSize').textContent = `桌宠人物约 ${Math.round(actualSize.width * PET_W_RATIO)} 像素宽`;
  await drawSizePreview();
};
$('overlayScale').onchange = async e => {
  const width = widthForScale(Number(e.target.value));
  try {
    const now = await copilot.setOverlaySize(width);
    if (now?.width) actualSize = { width: now.width, height: now.height };
  } catch {}
  await drawSizePreview();
};
async function renderState(s) {
  $('healthBadge').textContent = s.helperError ? '辅助进程异常' : s.voiceUnavailable ? '语音不可用' : '运行中';
  $('autoStatus').textContent = `${s.autoPaused?'已暂停':'自动发言开启'} · ${s.lastSkipReason||''} · 本次会话 ${s.sessionAutoRequests||0} 次`;
  const voiceEnv = !s.pythonAvailable ? '未安装（不影响文字/看图，运行 tools\\setup.ps1 可启用语音）' : !s.asrModelReady ? 'Python 已就绪，ASR 模型未安装（运行 tools\\fetch-model.ps1）' : '已就绪';
  $('voiceHealth').textContent = `语音环境：${voiceEnv} · system_helper：${s.helpers?.system||'未启用'} · voice_worker：${s.helpers?.voice||'未启动'}`;
  const answer = (s.lastAnswer || '').trim();
  $('lastAnswer').textContent = answer || '还没有回答记录。小窗气泡只显示开头，长回答的全文在这里可以完整阅读。';
}
function status(msg, error=false) { $('status').textContent=msg; $('status').style.color=error?'#b42318':'#187344'; }
$('save').onclick=async()=>{ status('保存中…'); try { fill(await copilot.setConfig(collect())); await syncSizeUi(); status('已保存'); } catch(e) { status(e.message,true); } };
$('testApi').onclick=async()=>{ $('apiResult').textContent='测试中…'; try { const r=await copilot.testApi(); $('apiResult').textContent=`连接成功 · ${r.model} · ${r.sample}`; } catch(e) { $('apiResult').textContent=e.message; } };
// 恢复推荐人设：只填进输入框，不自动保存。
// 直接覆盖用户写好的性格太粗暴了，让他先看一眼再决定要不要存。
$('resetPersona').onclick=async()=>{ try { const d=await copilot.getDefaults(); $('persona').value=d.persona; $('personaHint').textContent='已填入推荐人设，点「保存设置」生效'; } catch(e) { $('personaHint').textContent=e.message; } };
$('previewTts').onclick=async()=>{ try { await copilot.previewTts(); status('试听已播放'); } catch(e) { status(e.message,true); } };
// 麦克风电平包络柱状图：说话时能直接看到某格跳起来，
// 这样「没声音」就能立刻区分成「设备坏了」还是「我没说话」。
function drawLevels(levels) {
  const box = $('micLevels');
  if (!box) return;
  box.classList.toggle('empty', !levels || !levels.length);
  box.innerHTML = '';
  const arr = levels || [];
  const top = Math.max(0.02, ...arr);
  for (const v of arr) {
    const bar = document.createElement('i');
    const h = Math.max(2, Math.round((v / top) * 40));
    bar.style.height = h + 'px';
    // 峰值低于底噪阈值（0.5%）的一律标灰：那条只是设备底噪，不是人声
    if (v < 0.005) bar.classList.add('idle');
    box.appendChild(bar);
  }
}
$('micTest').onclick=async()=>{
  $('micLevels').classList.add('empty'); $('micLevels').innerHTML='';
  $('micHint').innerHTML='<b>正在录音 5 秒，请对着麦克风说话…</b>';
  try {
    const r = await copilot.micTest(5);
    drawLevels(r.levels);
    const rate = r.sampleRate ? ` · 采样率 ${r.sampleRate}Hz` : '';
    $('micHint').textContent = (r.message || ('峰值 ' + (r.peak*100).toFixed(2) + '%')) + rate;
  } catch(e) { $('micHint').textContent='自检失败：'+e.message; }
};
$('micScan').onclick=async()=>{
  $('micHint').textContent='正在逐个测试输入设备（约 5 秒）…';
  try {
    const r = await copilot.micDevices();
    const list = (r.devices||[]).map(d=>{
      const p = d.peak==null ? '不可用' : (d.peak*100).toFixed(3)+'%';
      const mark = d.isDefault ? ' ★系统默认' : '';
      const err = d.error ? '（'+d.error+'）' : '';
      const rate = d.rate ? ' @'+d.rate+'Hz' : '';
      return '['+d.index+'] '+d.name+mark+' → '+p+rate+err;
    });
    $('micHint').textContent = list.length
      ? ('共 '+list.length+' 个输入设备：\n'+list.join('\n')+'\n★ 是 Windows 当前默认输入设备；峰值高于 0.5% 才算真正收到人声。')
      : '没有找到任何输入设备';
  } catch(e) { $('micHint').textContent='扫描失败：'+e.message; }
};

$('pauseAuto').onclick=async()=>{ await copilot.setAutoPaused(15); renderState(await copilot.getState()); };
$('resumeAuto').onclick=async()=>{ await copilot.setAutoPaused(0); renderState(await copilot.getState()); };
$('getLogs').onclick=async()=>{ $('logs').textContent=(await copilot.getLogs(200)).join('\n'); };
$('quit').onclick=()=>copilot.quit();
copilot.onState(renderState); copilot.onStatus(s=>status(s.message,s.error)); refresh().catch(e=>status(e.message,true));
