const $ = id => document.getElementById(id);
let cfg;
const fields = { baseURL:'api.baseURL', model:'api.model', vision:'api.vision', persona:'persona', clipboardAsk:'hotkeys.clipboardAsk', typeAsk:'hotkeys.typeAsk', toggleOverlay:'hotkeys.toggleOverlay', voiceEnabled:'voice.enabled', voiceBackend:'voice.backend', voiceVoice:'voice.voice', voiceRate:'voice.rate', voiceInputDevice:'voice.inputDevice', autoEnabled:'auto.enabled', autoConsent:'auto.consent', autoInterval:'auto.intervalSec', autoIdle:'auto.idleSec', autoMax:'auto.maxPerHour', autoAny:'auto.anyWindow', overlayWidth:'overlay.width', overlayHeight:'overlay.height' };
const get = p => p.split('.').reduce((o,k)=>o[k],cfg);
const set = (p,v) => { const keys=p.split('.'); let o=cfg; for(const k of keys.slice(0,-1)) o=o[k]; o[keys.at(-1)]=v; };
function fill(c) {
  cfg = structuredClone(c); delete cfg.api.keyEncrypted; delete cfg.apiKeySet;
  for (const [id,p] of Object.entries(fields)) { const el=$(id), v=get(p); if(el.type==='checkbox') el.checked=v; else el.value=v; }
  $('autoGames').value = c.auto.games.join(', ');
  $('apiKey').value = '';
  $('keyHint').textContent = c.apiKeySet ? 'API Key 已加密保存；输入新值可替换。' : '尚未保存 API Key。';
}
function collect() {
  for (const [id,p] of Object.entries(fields)) { const el=$(id); let v=el.type==='checkbox'?el.checked:el.value; if(['autoInterval','autoIdle','autoMax','overlayWidth','overlayHeight'].includes(id)) v=Number(v); if(id==='voiceRate') v=Number(v); set(p,v); }
  cfg.auto.games = $('autoGames').value.split(/[,，\n]/).map(s=>s.trim()).filter(Boolean);
  if ($('apiKey').value) cfg.apiKey = $('apiKey').value.trim();
  return cfg;
}
async function refresh() { const c=await copilot.getConfig(); fill(c); const s=await copilot.getState(); renderState(s); }
async function renderState(s) {
  $('healthBadge').textContent = s.helperError ? '辅助进程异常' : s.voiceUnavailable ? '语音不可用' : '运行中';
  $('autoStatus').textContent = `${s.autoPaused?'已暂停':'自动发言开启'} · ${s.lastSkipReason||''} · 本次会话 ${s.sessionAutoRequests||0} 次`;
  const voiceEnv = !s.pythonAvailable ? '未安装（不影响文字/看图，运行 tools\\setup.ps1 可启用语音）' : !s.asrModelReady ? 'Python 已就绪，ASR 模型未安装（运行 tools\\fetch-model.ps1）' : '已就绪';
  $('voiceHealth').textContent = `语音环境：${voiceEnv} · system_helper：${s.helpers?.system||'未启用'} · voice_worker：${s.helpers?.voice||'未启动'}`;
  const answer = (s.lastAnswer || '').trim();
  $('lastAnswer').textContent = answer || '还没有回答记录。小窗气泡只显示开头，长回答的全文在这里可以完整阅读。';
}
function status(msg, error=false) { $('status').textContent=msg; $('status').style.color=error?'#b42318':'#187344'; }
$('save').onclick=async()=>{ status('保存中…'); try { fill(await copilot.setConfig(collect())); status('已保存'); } catch(e) { status(e.message,true); } };
$('testApi').onclick=async()=>{ $('apiResult').textContent='测试中…'; try { const r=await copilot.testApi(); $('apiResult').textContent=`连接成功 · ${r.model} · ${r.sample}`; } catch(e) { $('apiResult').textContent=e.message; } };
$('previewTts').onclick=async()=>{ try { await copilot.previewTts(); status('试听已播放'); } catch(e) { status(e.message,true); } };
$('micTest').onclick=async()=>{ $('micHint').textContent='正在录音 2 秒，请对着麦克风说话…'; try { const r=await copilot.micTest(2); $('micHint').textContent=r.message||('峰值 '+(r.peak*100).toFixed(2)+'%'); } catch(e) { $('micHint').textContent='自检失败：'+e.message; } };
$('micScan').onclick=async()=>{ $('micHint').textContent='正在逐个测试输入设备（约 3 秒）…'; try { const r=await copilot.micDevices(); const list=(r.devices||[]).map(d=>{ const p=d.peak==null?'不可用':(d.peak*100).toFixed(3)+'%'; return '['+d.index+'] '+d.name+' → '+p+(d.error?'（'+d.error+'）':''); }); $('micHint').textContent=list.length?('共 '+list.length+' 个输入设备：\n'+list.join('\n')+'\n峰值高于 0.5% 的设备才可能是可用的麦克风。'):'没有找到任何输入设备'; } catch(e) { $('micHint').textContent='扫描失败：'+e.message; } };
$('pauseAuto').onclick=async()=>{ await copilot.setAutoPaused(15); renderState(await copilot.getState()); };
$('resumeAuto').onclick=async()=>{ await copilot.setAutoPaused(0); renderState(await copilot.getState()); };
$('getLogs').onclick=async()=>{ $('logs').textContent=(await copilot.getLogs(200)).join('\n'); };
$('quit').onclick=()=>copilot.quit();
copilot.onState(renderState); copilot.onStatus(s=>status(s.message,s.error)); refresh().catch(e=>status(e.message,true));
