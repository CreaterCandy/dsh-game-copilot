import { app, BrowserWindow, Tray, Menu, nativeImage, clipboard, globalShortcut, screen, desktopCapturer, ipcMain, safeStorage } from 'electron';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { paths } from './paths.mjs';
import { ConfigStore } from './config-store.mjs';
import { overlaySizeForWidth, DEFAULT_PERSONA } from './config.mjs';
import { StateStore } from './state.mjs';
import { SecretStore } from './secrets.mjs';
import { Logger } from './log.mjs';
import { LlmClient } from './llm.mjs';
import { CaptureService } from './capture.mjs';
import { AskService } from './ask.mjs';
import { AutoSpeaker } from './auto.mjs';
import { createHelpers } from './helpers.mjs';
import { BubbleState } from './bubble.mjs';
import { registerIpc } from './ipc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const assetRoot = app.isPackaged ? process.resourcesPath : root;
const logger = new Logger(paths.log);
for (const dir of [paths.data, paths.local, paths.tmp, paths.models]) fs.mkdirSync(dir, { recursive: true });
let config, state, secrets, llm, capture, ask, auto, helpers, tray, settingsWindow, overlayWindow;
let apiKey = '', shuttingDown = false, reopeningSettings = false;
let overlayHitRects = { pet: null, askbar: null }, overlayDragging = false, overlayInputOpen = false, modelManifest = null;
// 气泡文案必须由主进程持有：只跟着单次事件传递的话，
// 后续任何一次不带 bubble 的状态更新都会把气泡清掉，
// 表现就是「语音还在念，文字却先消失了」。
const bubbleState = new BubbleState({ autoHideMs: 12000, onChange: () => emitState({}) });
let lastAnswer = '';
let typeShotSeq = 0, typeShotTask = null, typeShotImage = null;
// 回答气泡的收起时机靠这几个标记：
//   answerStreaming —— 模型还在生成，后面可能还有句子没送到 TTS；
//   speechSent      —— 已经送去合成的句子数；
//   speechPlayed    —— 已经播完的音频段数；speechFailed 是合成失败的段数。
// 只有「模型不生成了」且「送出去的句子都播完/失败了」才收起气泡：
// 太早收起会出现「话还没说完，文字先没了」；
// 用 audioIdle 判断是错的——句子刚送出去、还在合成时，播放器本来就是空的。
let answerStreaming = false, speechSent = 0, speechPlayed = 0, speechFailed = 0, audioIdle = true;

function publicConfig() { const c=structuredClone(config); delete c.api.keyEncrypted; c.apiKeySet=!!apiKey; return c; }
function asrModelReady() {
  try {
    if (!modelManifest) modelManifest = JSON.parse(fs.readFileSync(path.join(assetRoot, 'runtime', 'model-manifest.json'), 'utf8'));
    const entry = modelManifest[config.voice.asrModel];
    if (!entry) return false;
    return Object.entries(entry.files).every(([name, f]) => {
      try { return fs.statSync(path.join(paths.models, config.voice.asrModel, name)).size === Number(f.size); }
      catch { return false; }
    });
  } catch { return false; }
}
function emitState(patch = {}) {
  bubbleState.patch(patch);
  if (typeof patch.lastAnswer === 'string' && patch.lastAnswer) lastAnswer = patch.lastAnswer;
  const s = { ...state.state, ...patch, ...bubbleState.snapshot(), lastAnswer, configReady: true, pythonAvailable: !!helpers?.available, asrModelReady: asrModelReady(), helpers: { system: helpers?.system?.health || 'disabled', voice: helpers?.voice?.health || 'stopped' } };
  for (const win of [settingsWindow, overlayWindow]) win?.webContents.send('state:changed', s);
}
function sendStatus(message, error=false) { settingsWindow?.webContents.send('settings:status', { message, error }); }
// 语音播报的兜底收起时间：万一 TTS 进程挂掉、气泡会一直挂着，
// 90 秒后无论如何收掉，不能让回答永远赖在小窗上。
const ANSWER_MAX_HIDE_MS = 90000;
// 回答气泡在最后一句念完之后，再多留一会儿。
// 以前是「播完立刻 hide()」，用户的原话是「发言的时候气泡突然没有了」：
// 短回答（一两句）语音只要两三秒，文字跟着语音一起消失，
// 眼睛还没扫完就没了。留 4 秒让他能把话看完。
const ANSWER_LINGER_MS = 4000;
function speechEnabled() { return !!(config.voice.enabled && helpers?.available); }
// 中文阅读速度按每秒 5 字估算，再留一点余量。
function estimateReadMs(text) {
  const n = String(text || '').length;
  return Math.max(2500, Math.round(n / 5) * 1000 + 1200);
}
// 回答气泡什么时候可以收起：模型不生成了，且送出去的句子都播完（或失败）了。
function maybeHideAnswer() {
  if (!speechEnabled()) return;   // 没开语音：按阅读时长定时收起，不走这里
  if (bubbleState.bubbleKind !== 'answer' || !bubbleState.bubble) return;
  if (answerStreaming) return;
  if (speechPlayed + speechFailed < speechSent) return;
  // 念完不是立刻抹掉，先留 4 秒。重复调用只是把计时往后推，无害。
  bubbleState.scheduleHide(ANSWER_LINGER_MS);
}
function registerHotkeys() {
  globalShortcut.unregisterAll();
  for (const [name, key] of Object.entries(config.hotkeys)) {
    if (!key) continue;
    try {
      const ok = globalShortcut.register(key, async () => {
        if (name === 'clipboardAsk') { try { await ask.submit({ mode:'clipboard' }); } catch {} }
        if (name === 'typeAsk') openTypeAsk();
        if (name === 'toggleOverlay') toggleOverlay();
      });
      if (!ok) { logger.error('hotkeys','register_failed',{name,key}); sendStatus(`热键 ${key} 注册失败，可能被其他软件占用`,true); }
    } catch (e) { logger.error('hotkeys','register_error',{name,key,error:e.message}); sendStatus(`热键 ${key} 无效：${e.message}`,true); }
  }
}
function toggleOverlay() {
  if (!overlayWindow) return;
  if (overlayWindow.isVisible()) overlayWindow.hide(); else { clampOverlay(); overlayWindow.show(); }
  state.patch({ overlay: { visible: overlayWindow.isVisible() } }); emitState();
}
function setOverlayMousePassthrough(enabled) {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  overlayWindow.setIgnoreMouseEvents(enabled);
}
function syncOverlayMouse() {
  if (!overlayWindow || overlayWindow.isDestroyed() || !overlayWindow.isVisible()) return;
  const interactive = overlayDragging || overlayInputOpen;
  if (!interactive) {
    const b = overlayWindow.getBounds(), p = screen.getCursorScreenPoint();
    const inside = r => r && r.w > 0 && r.h > 0 && p.x >= b.x + r.x && p.x < b.x + r.x + r.w && p.y >= b.y + r.y && p.y < b.y + r.y + r.h;
    const hit = inside(overlayHitRects.pet) || inside(overlayHitRects.askbar);
    overlayWindow.setIgnoreMouseEvents(!hit);
    return;
  }
  overlayWindow.setIgnoreMouseEvents(false);
}
async function openTypeAsk() {
  if (!overlayWindow) return;
  // 先记住当前前台窗口再让小窗抢焦点：小窗一旦聚焦，前台就变成它自己，
  // 事后无论怎么查都只能看到自己，截图功能就废了。
  //
  // 顺序有讲究：fgMeta 必须在 focus() 之前跑完，否则查到的就是小窗自己；
  // 但画面抓取可以放到后面并行——它按句柄直接抓那个窗口，不依赖谁是前台。
  // 以前是 focus() 在前、预取在后，而预取第一步就是 assertForeground()
  // （重新查一次前台），这时前台已经是小窗，断言必然抛「捕获期间前台窗口已变化」
  // ——100% 必然失败，跟用户操作无关。日志里两次 type_prefetch_failed 就是这么来的。
  const meta = await capture.fgMeta().catch(e => { logger.warn('capture', 'fg_failed', { error: e.message }); return null; });
  const target = (meta && !meta.isOwnProcess) ? meta : capture.lastForeignMeta();
  if (target) startTypeShot(target);
  overlayInputOpen = true;
  setOverlayMousePassthrough(false);
  overlayWindow.setFocusable(true);
  if (!overlayWindow.isVisible()) overlayWindow.show();
  overlayWindow.focus();
  overlayWindow.webContents.send('overlay:command', { type:'show-type' });
}
function startTypeShot(meta) {
  const seq = ++typeShotSeq;
  // 整屏模式：不挑窗口、不查前台，屏幕上有几个窗口就都能看到。
  // 窗口模式：按句柄预取目标窗口。requireForeground:false 是因为小窗刚抢过焦点，
  // 再断言「它还在前台」必然失败，画面就永远拿不到。
  const task = config.api.captureScope === 'screen'
    ? capture.screenShot({ keepFocus: true })
    : capture.prefetchForeground(meta, { requireForeground: false });
  typeShotTask = task
    .then(img => { if (seq === typeShotSeq) typeShotImage = img; return img; })
    .catch(e => { logger.warn('capture', 'type_prefetch_failed', { error: e.message }); if (seq === typeShotSeq) typeShotImage = null; return null; });
}
async function takeTypeShot() {
  const task = typeShotTask;
  if (task) { try { await task; } catch { /* 预取失败就退回纯文字回答 */ } }
  const image = typeShotImage;
  typeShotImage = null; typeShotTask = null;
  return image;
}

/**
 * 语音提问的画面必须在「按下 CapsLock 的那一刻」就抓好。
 *
 * 等识别完再查前台已经晚了：那会儿助理自己的小窗/设置页可能已经抢走焦点，
 * 查到的永远是它自己 → 模型收到纯文字 → 回答「我看不到你的屏幕」。
 * 这里的画面是按下瞬间的，比识别结束时新一点点，但比完全没有强得多。
 */
let voiceShotTask = null, voiceShotImage = null, voiceShotSeq = 0;
function startVoiceShot() {
  const seq = ++voiceShotSeq;
  voiceShotTask = (async () => {
    if (config.api.captureScope === 'screen') return capture.screenShot({ keepFocus: true });
    const meta = await capture.fgMeta().catch(e => { logger.warn('capture', 'voice_fg_failed', { error: e.message }); return null; });
    if (!meta) return null;
    const target = (!meta.isOwnProcess) ? meta : capture.lastForeignMeta();
    if (!target) return null;
    return capture.prefetchForeground(target, { requireForeground: false });
  })().then(img => { if (seq === voiceShotSeq) voiceShotImage = img; return img; })
    .catch(e => { logger.warn('capture', 'voice_prefetch_failed', { error: e.message }); if (seq === voiceShotSeq) voiceShotImage = null; return null; });
}
async function takeVoiceShot() {
  const task = voiceShotTask;
  if (task) { try { await task; } catch { /* 预取失败就退回纯文字回答 */ } }
  const image = voiceShotImage;
  voiceShotImage = null; voiceShotTask = null;
  return image;
}
function clampOverlay() {
  if (!overlayWindow) return;
  const b=overlayWindow.getBounds(), displays=screen.getAllDisplays();
  const visible=displays.some(d=>b.x<d.bounds.x+d.bounds.width&&b.x+b.width>d.bounds.x&&b.y<d.bounds.y+d.bounds.height&&b.y+b.height>d.bounds.y);
  if(!visible) overlayWindow.setBounds({x:80,y:80,width:b.width,height:b.height});
}
/**
 * 按配置里的尺寸重设小窗。
 * 以前设置页改了宽高只写进配置，窗口本身没动，必须重启才生效。
 * 必须走 setBounds（含 x/y）：透明无边框窗只调 setPosition 会让宽高偷偷漂移。
 *
 * DPI 量化提醒：setBounds 的请求值会被量化，实际 bounds 可能差 1~2px。
 * 配置里存的永远是请求值（可复现），实际值只用于显示。
 */
function applyOverlaySize() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return null;
  const b = overlayWindow.getBounds();
  const w = config.overlay.width, h = config.overlay.height;
  if (b.width === w && b.height === h) return b;
  overlayWindow.setBounds({ x: b.x, y: b.y, width: w, height: h });
  clampOverlay();
  const now = overlayWindow.getBounds();
  state.patch({ overlay: { x: now.x, y: now.y } });
  return now;
}
function saveConfig(patch={}) {
  const next=structuredClone(config);
  for(const [k,v] of Object.entries(patch)) {
    if(k==='apiKey') { apiKey = v ? String(v).trim() : ''; next.api.keyEncrypted = apiKey ? secrets.encrypt(apiKey) : ''; }
    else if(v&&typeof v==='object'&&!Array.isArray(v)) Object.assign(next[k],v);
    else next[k]=v;
  }
  config=new ConfigStore(paths.config).save(next);
  if(!apiKey&&config.api.keyEncrypted) { try { apiKey=secrets.decrypt(config.api.keyEncrypted); } catch(e) { logger.error('secrets','decrypt_failed',{error:e.message}); } }
  registerHotkeys(); syncVoiceRuntime(); applyOverlaySize(); emitState(); return publicConfig();
}
let ipcGuard=null;
function createSettingsWindow({ show = true } = {}) {
  const common={ contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true };
  // show 由调用方决定，并在**构造时**就定下来。
  // 实测在 Electron 33 上「构造 show:false + ready-to-show 里 show()」会失效：
  // 窗口 isVisible() 一直是 false（却拿着焦点），必须再 show 一次才出来。
  // 构造时就给 true，绕开这个竞态；backgroundColor 保证不会白闪。
  settingsWindow=new BrowserWindow({width:820,height:900,minWidth:640,minHeight:600,show:!!show,title:'Game Pet Copilot 设置',backgroundColor:'#f3f6fa',webPreferences:{...common,preload:path.join(root,'ui','settings-preload.cjs')}});
  settingsWindow.__kind='settings';
  settingsWindow.setMenuBarVisibility(false);
  const win=settingsWindow;
  // 启动时不弹设置页是默认行为：配好之后它应该安静待在托盘里。
  // 只有「第一次启动」或用户明确勾了「启动时显示设置」才弹。
  win.once('ready-to-show',()=>{
    // 兜底：构造时 show 的那一帧还没内容，这里再 show 一次保证拿到前台焦点。
    if(show && !win.isDestroyed()){
      try { win.show(); } catch(e){ logger.error('window','settings_show_failed',{ error:e.message }); }
    }
    logger.info('window','settings_ready',{ show:!!show, visible:!win.isDestroyed()&&win.isVisible() });
  });
  win.loadFile(path.join(root,'ui','settings.html'));
  // 点 X 时「隐藏」而不是「销毁」。两个原因：
  //   ① 以前这里只有 closed→settingsWindow=null，托盘的 settingsWindow?.show()
  //      对 null 静默无操作 —— 用户关过一次设置页后，托盘就再也打不开了；
  //   ② ipc.mjs 用窗口的 webContents 做 IPC 来源白名单，重建窗口要同步重绑保护。
  // 真正退出时（quit() 里 shuttingDown=true）才放行关闭。
  win.on('close',(e)=>{ if(!shuttingDown && !reopeningSettings){ e.preventDefault(); win.hide(); } });
  // 只有「当前那个窗口」关闭时才清引用：兜底重建过的情况下，
  // 旧窗口的 closed 事件迟到时不能把新窗口的引用抹掉。
  win.on('closed',()=>{ if(settingsWindow===win) settingsWindow=null; });
  win.webContents.on('render-process-gone',()=>{ if(!win.isDestroyed()) win.webContents.reload(); });
  ipcGuard?.attach();
}
function configureWindows(firstRun) {
  const common={ contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true };
  createSettingsWindow({ show: !!firstRun || !!config.ui?.showSettingsOnStart });
  const saved=state.state.overlay;
  overlayWindow=new BrowserWindow({width:config.overlay.width,height:config.overlay.height,x:Number.isFinite(saved.x)?saved.x:undefined,y:Number.isFinite(saved.y)?saved.y:undefined,transparent:true,frame:false,resizable:false,alwaysOnTop:true,skipTaskbar:true,show:saved.visible!==false,webPreferences:{...common,preload:path.join(root,'ui','overlay','preload.cjs')}});
  // 截图时要区分「常驻小窗」和「设置窗口」：小窗只能设透明，不能 hide()
  // （hide/show 会让任务栏图标闪一下，自动发言每轮都要截屏，于是闪得有节奏）。
  overlayWindow.__kind='overlay';
  // 让 Windows 自己把这个窗口从捕获里排除（SetWindowDisplayAffinity /
  // WDA_EXCLUDEFROMCAPTURE）。生效时截图里根本看不到桌宠，
  // 连「变透明那一下」都不需要——这是唯一能让它彻底不闪的做法。
  // 用 __protected 标记告诉 capture.mjs「这个窗口别动它」；
  // 万一某些显卡/系统版本上不生效（截图里仍能看到桌宠），把这个标记去掉即可回退。
  //
  // SELF_CAP_NO_PROTECT=1 是对照实验用的：仍然告诉 capture 别动它，但不真的开保护。
  // 这样如果截图里出现了桌宠，就证明「不进截图」确实是这层系统保护带来的，
  // 而不是碰巧被别的机制挡掉了。
  if (process.env.SELF_CAP_NO_PROTECT === '1') {
    overlayWindow.__protected = true;
    logger.info('window','content_protection_skipped',{ reason:'contrast-test' });
  } else {
    try {
      overlayWindow.setContentProtection(true);
      overlayWindow.__protected = true;
    } catch (e) { logger.warn('window','content_protection_failed',{ error:e.message }); }
  }
  overlayWindow.setVisibleOnAllWorkspaces(true,{visibleOnFullScreen:true});
  overlayWindow.setFocusable(false);
  setOverlayMousePassthrough(true);
  overlayWindow.loadFile(path.join(root,'ui','overlay','overlay.html'));
  overlayWindow.on('closed',()=>{overlayWindow=null;});
  overlayWindow.webContents.on('render-process-gone',()=>{ if(!overlayWindow?.isDestroyed()) overlayWindow?.webContents.reload(); });
}
/** 托盘 / 二次启动统一走这里：窗口关过（现在是隐藏）或最小化也能正常打开。 */
let settingsRaiseTimer = null;
function openSettings() {
  // 旧窗口可能停在 hidden + minimized 的组合状态（实测 iconic=1、rect=-25600，
  // restore()/show() 都救不回来），也可能留在旧的虚拟桌面或屏幕外。
  // 托盘打开一律重建：新窗口必定建在当前桌面、正常层级、屏幕可见区域。
  const previous = settingsWindow;
  if (previous && !previous.isDestroyed()) {
    reopeningSettings = true;
    previous.close();
    reopeningSettings = false;
  }
  settingsWindow = null;
  createSettingsWindow({ show: false });
  // 短暂置顶再恢复，绕开 Windows 前台锁定导致的「开了但被压在后面」。
  settingsWindow.setAlwaysOnTop(true);
  settingsWindow.show();
  settingsWindow.focus();
  clearTimeout(settingsRaiseTimer);
  settingsRaiseTimer = setTimeout(() => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.setAlwaysOnTop(false);
      settingsWindow.focus();
    }
    settingsRaiseTimer = null;
  }, 800);
  logger.info('window','settings_opened',{ via:'tray-or-second-instance', recreated:true, raised:true });
}
function makeTray() {
  // 以前这里是一个 1×1 的透明像素，托盘里等于看不见，只能靠位置去猜。
  // 现在用 assets/tray.png（暖橙圆角底 + 两只眼睛，见 scripts/make-tray-icon.cjs）。
  // 读不到时仍然回退到透明占位，绝不能因为图标文件缺失就让托盘起不来。
  let icon=nativeImage.createFromPath(path.join(assetRoot,'assets','tray.png'));
  if(icon.isEmpty()){
    logger.warn('window','tray_icon_missing',{ path:path.join(assetRoot,'assets','tray.png') });
    icon=nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=');
  }
  tray=new Tray(icon); tray.setToolTip('Game Pet Copilot');
  tray.on('click',openSettings);
  const menu=()=>[
    {label:'打开设置',click:openSettings},
    {label:overlayWindow?.isVisible()?'隐藏小窗':'显示小窗',click:toggleOverlay},
    {label:state.state.autoPausedUntil>Date.now()?'恢复自动发言':'暂停自动发言 15 分钟',click:()=>{state.patch({autoPausedUntil:state.state.autoPausedUntil>Date.now()?0:Date.now()+900000});emitState();}},
    {type:'separator'},{label:'退出',click:quit},
  ];
  tray.setContextMenu(Menu.buildFromTemplate(menu())); tray.on('right-click',()=>tray.popUpContextMenu(Menu.buildFromTemplate(menu())));
  setInterval(()=>tray?.setContextMenu(Menu.buildFromTemplate(menu())),10000);
}
function setupVoice() {
  if(!helpers?.available){emitState({voiceUnavailable:true});return;}
  helpers.system.on('message',msg=>{
    if(msg.type==='ptt.down'&&!msg.payload?.suppressed){
      const id=msg.payload?.eventId; if(voiceDownId===id)return; voiceDownId=id;
      voicePending=true; emitState({voiceStatus:'starting',voiceUnavailable:false});
      // 按下的瞬间就抓好画面：这一刻前台一定是用户正在看的那个窗口。
      startVoiceShot();
      helpers.voice?.start();
      helpers.voice?.request('record.start',{maxRecordSec:config.voice.maxRecordSec},15000).catch(e=>{voicePending=false;voiceActive=false;emitState({voiceStatus:'idle',bubble:'录音启动失败：'+e.message,bubbleKind:'error'});});
    } else if(msg.type==='ptt.up'){
      const wasPending=voicePending; voicePending=false;
      helpers.voice?.request('record.stop').catch(()=>{});
      if(!voiceActive&&!wasPending){emitState({voiceStatus:'idle'});return;}
      voiceActive=false; emitState({voiceStatus:'transcribing'});
    }
  });
  helpers.system.on('message',msg=>{if(msg.type==='ptt.unavailable'){emitState({voiceUnavailable:true,bubble:'Caps Lock 按住说话不可用：'+(msg.payload?.message||'钩子安装失败'),bubbleKind:'error'});}});
  helpers.voice.on('message',msg=>{
    if(msg.type==='voice.recording'){voiceActive=true;voicePending=false;emitState({voiceStatus:'recording'});}
    if(msg.type==='voice.transcript'){
      const text=msg.payload?.text||'';
      // 带上按下 CapsLock 时抓好的画面；抓不到就在 ask 里走补救路径。
      if(text) takeVoiceShot().then(image=>ask.submit({mode:'voice',text,image})).catch(()=>{});
      else emitState({voiceStatus:'idle',bubble:'没有识别到语音内容',bubbleKind:'info'});
    }
    if(msg.type==='voice.error'){
      voiceActive=false;voicePending=false;
      // 「没听到声音」和「识别不出内容」是两种完全不同的问题，
      // 混成一句「没有识别到有效语音」会让用户没法排查。
      const code=msg.payload?.code||'';
      const hint = code==='no_speech_signal'
        ? '没听到声音：录音期间没检测到人声。请对着麦克风说话，并检查 Windows 输入设备是否静音、输入音量是否太低。'
        : (code==='empty_transcript'
          ? '识别不出内容：收到了声音但没认出文字，请说得清楚一点再试一次。'
          : (msg.payload?.message||'语音错误'));
      emitState({voiceStatus:'idle',bubble:hint,bubbleKind:'error'});
    }
    // 按下后很快松手、或录音线程还没起来就松手，都会走这条取消分支。
    // 主进程必须接住它，否则界面会永远停在「识别中」。
    if(msg.type==='voice.cancelled'){voiceActive=false;voicePending=false;emitState({voiceStatus:'idle'});}
    if(msg.type==='tts.queued'){audioIdle=false;emitState({voiceStatus:'speaking'});}
    if(msg.type==='tts.error'){speechFailed+=1;emitState({voiceStatus:'idle'});maybeHideAnswer();}
    if(msg.type==='audio.finished'&&msg.payload?.kind==='tts'){speechPlayed+=1;maybeHideAnswer();}
    // 声音播完了：这时才把「正在说」的状态收回 idle。
    // 不能逐段就收，多段朗读时会闪。
    if(msg.type==='audio.idle'){
      audioIdle=true;
      const pending=(speechPlayed+speechFailed)<speechSent;
      emitState({voiceStatus:pending?'speaking':'idle'});
    }
  });
  const unstable=()=>{emitState({helperError:true,voiceStatus:'idle',bubble:'语音辅助进程异常，文字问答仍可使用',bubbleKind:'error'});state.patch({autoPausedUntil:Date.now()+900000});};
  for(const h of [helpers.system,helpers.voice]) h.on('health',()=>emitState());
  syncVoiceRuntime();
}
let voiceRuntimeTask=Promise.resolve();
let voiceWarmed=false;
function syncVoiceRuntime() {
  if (!helpers?.available) return;
  voiceRuntimeTask = voiceRuntimeTask.then(async () => {
    if (config.voice.enabled) {
      helpers.system.start();
      // 预热语音进程：Python 冷启动加 portaudio 导入要 1~2 秒，
      // 不预热的话第一次按 CapsLock 既没有提示音，请求也会在进程起来前丢掉。
      helpers.voice.start();
      if (!voiceWarmed) {
        // 把当前语音配置一起带过去（顶层字段，和 tts.speak 同一套口径）：
        // 预热要用用户实际选的后端，选了本机 SAPI 就不该去联网握手。
        helpers.voice.request('warmup', { backend: config.voice.backend, voice: config.voice.voice, rate: config.voice.rate }, 20000).then(() => { voiceWarmed = true; }).catch(() => {});
      }
    }
    else {
      voiceDownId=null; voicePending=false; voiceActive=false; voiceWarmed=false;
      await Promise.allSettled([helpers.system.stop(), helpers.voice.stop()]);
      for (const h of [helpers.system, helpers.voice]) { h.stopped=false; h.health='stopped'; }
      emitState({ voiceStatus:'idle', voiceUnavailable:false });
    }
  });
}
let voiceDownId=null,voicePending=false,voiceActive=false;
async function quit() {
  if(shuttingDown)return; shuttingDown=true; auto?.stop(); ask?.cancel('软件正在退出');
  if(helpers?.voice)try{await helpers.voice.request('shutdown').catch(()=>{});}catch{}
  await Promise.allSettled([helpers?.system?.stop(),helpers?.voice?.stop()]);
  for (const h of [helpers?.system, helpers?.voice]) if (h?.stopped) { h.stopped=false; h.health='stopped'; }
  try{state.flush();}catch{}
  globalShortcut.unregisterAll(); app.quit();
}

const gotLock=app.requestSingleInstanceLock();
if(!gotLock) app.quit();
else {
  app.on('second-instance',openSettings);
  app.whenReady().then(()=>{
    // 第一次启动 = 还没有配置文件。这时必须把设置页弹出来，
    // 否则用户不知道该填 API Key，会以为软件坏了。
    const firstRun=!fs.existsSync(paths.config);
    const loaded=new ConfigStore(paths.config,{onWarning:w=>logger.warn('config','load_warning',{message:w})}).load();
    config=loaded.config; state=new StateStore(paths.state);state.load();
    secrets=new SecretStore();const encrypted=secrets.init(safeStorage);
    if(config.api.keyEncrypted){try{apiKey=secrets.decrypt(config.api.keyEncrypted);}catch(e){logger.error('secrets','decrypt_failed',{error:e.message});}}
    llm=new LlmClient({getConfig:()=>config,getApiKey:()=>apiKey,logger});
    capture=new CaptureService({root:assetRoot,logger,electron:{desktopCapturer,screen,nativeImage,BrowserWindow}});
    ask=new AskService({llm,capture,getConfig:()=>config,getText:async()=>clipboard.readText(),logger});
    // 语音播报：模型边生成边逐句送来，这里逐句送 TTS。
    // worker 端并发合成、按原顺序播放，所以「文字一上屏就开始出声」。
    ask.on('speech',({sentence})=>{
      if(!speechEnabled()||!sentence)return;
      // 上一轮的句子都播完了 → 这是新一轮的第一句，三个计数从零开始。
      // 不归零会永久偏移：上一轮只要有一句失败（speechFailed+1），
      // 新一轮第一句还没开始播就被判「已经播完」，气泡刚出现就被收走。
      // 手动问答靠 askStatus=thinking 重置，但自动发言刻意不走 thinking
      // （它不该打断界面），所以必须在这里补上。
      if(speechPlayed+speechFailed>=speechSent){speechSent=0;speechPlayed=0;speechFailed=0;}
      speechSent += 1;
      helpers.voice.start();
      helpers.voice.request('tts.speak',{text:sentence,rate:config.voice.rate,backend:config.voice.backend,voice:config.voice.voice})
        .catch(()=>{ speechFailed += 1; maybeHideAnswer(); });
    });
    ask.on('state',patch=>{
      emitState(patch);
      if(patch.bubble===''){answerStreaming=false;}
      if(patch.askStatus==='thinking'){
        // 新一轮提问：丢掉上一轮没播完的语音，重新开始计时。
        answerStreaming=true; speechSent=0; speechPlayed=0; speechFailed=0; audioIdle=true;
        bubbleState.cancelHide();
        if(speechEnabled())helpers.voice.request('audio.stop').catch(()=>{});
      }
      if(patch.bubbleKind==='answer'){
        // 开语音时等念完再收（由播完计数触发）；没开语音就按阅读时长收。
        bubbleState.scheduleHide(speechEnabled()?ANSWER_MAX_HIDE_MS:estimateReadMs(patch.bubble));
      }
    });
    ask.on('answer',()=>{ answerStreaming=false; maybeHideAnswer(); });
    // 降级提示以前没有任何监听者，用户只看到模型说「我看不到你的屏幕」，
    // 完全不知道是助理没截到图。把提示接到气泡上，至少让人知道发生了什么。
    ask.on('notice',message=>{ emitState({ bubble: String(message||''), bubbleKind:'info' }); });
    helpers=createHelpers({root:assetRoot,logger,onEvent:()=>{},onUnstable:()=>{emitState({helperError:true,voiceStatus:'idle'});state.patch({autoPausedUntil:Date.now()+900000});sendStatus('系统辅助进程反复异常，已临时暂停自动发言',true);}});
    // 轻量前台查询优先走 Python（ctypes，约 200ms），没有 Python 才退回 PowerShell。
    capture.python = helpers.python;
    auto=new AutoSpeaker({getConfig:()=>config,getState:()=>state,capture,ask,apiReady:()=>!!apiKey,logger});
    configureWindows(firstRun);makeTray();registerHotkeys();setupVoice();auto.start();emitState();
    for(const w of loaded.warnings)sendStatus(w,true);
    if(!encrypted)sendStatus('系统密钥加密不可用；保存 Key 将被拒绝',true);
    if(!helpers.available)sendStatus('未检测到 Python 语音环境，文字和看图功能可正常使用');
    else if(!asrModelReady())sendStatus('Python 已就绪，但 ASR 模型未安装；请运行 tools\\fetch-model.ps1，文字和看图不受影响',true);
    logger.info('app','started',{version:app.getVersion(),python:helpers.available});
    ipcGuard=registerIpc({ipcMain,getSettingsWindow:()=>settingsWindow,getOverlayWindow:()=>overlayWindow,settingsFile:path.join(root,'ui','settings.html'),overlayFile:path.join(root,'ui','overlay','overlay.html'),logger,handlers:{
      'config:get':()=>publicConfig(),'config:set':p=>saveConfig(p),'config:test-api':()=>llm.test(),
      // 出厂人设单独取：设置页要能一键恢复推荐值。
      // 以前它只存在于 config.mjs 里，老用户改了人设之后，代码里再怎么改默认值
      // 都推不到他们身上——相当于这段文案对他们永久冻结。
      'config:defaults':()=>({ persona: DEFAULT_PERSONA }),'state:get':()=>({...state.state,...publicConfig(),...bubbleState.snapshot(),lastAnswer,autoPaused:state.state.autoPausedUntil>Date.now(),lastSkipReason:auto.lastReason,sessionAutoRequests:state.state.sessionAutoRequests,pythonAvailable:helpers.available,asrModelReady:asrModelReady(),helpers:{system:helpers.system?.health||'disabled',voice:helpers.voice?.health||'stopped'}}),
      'ask:submit':async p=>{
        if(p.mode==='type'&&p.withImage!==false){
          // 打字提问的画面是抢焦点之前抓的：小窗一旦聚焦，前台就只剩它自己。
          const image=await takeTypeShot();
          return ask.submit({mode:'type',text:p.text,image});
        }
        return ask.submit({mode:p.mode,text:p.text});
      },'ask:cancel':()=>ask.cancel(),
      'overlay:get-bounds':()=>overlayWindow.getBounds(),
      'overlay:set-size':p=>{
        // 设置页滑条的实时预览：立刻改窗口尺寸，用户马上能看到效果。
        //
        // 注意 DPI 量化：Windows 缩放不是 100% 时，setBounds 的请求值会被
        // 量化到物理像素，实际 bounds 可能比请求值大 1~2px。这个量化是
        // 「按请求值 → 实际值」的稳定映射（同样的请求值永远得到同样的实际值），
        // 反过来把实际值再喂回去会累积漂移。所以：
        //   requested = 用户要的尺寸（存配置、可复现）；
        //   actual    = 屏幕上真实的尺寸（给 UI 显示）。
        const size=overlaySizeForWidth(p?.width);
        if(!overlayWindow) return {...size,requested:{...size},actual:{...size}};
        const b=overlayWindow.getBounds();
        overlayWindow.setBounds({x:b.x,y:b.y,width:size.width,height:size.height});
        clampOverlay();
        const now=overlayWindow.getBounds();
        state.patch({overlay:{x:now.x,y:now.y}});
        return {width:now.width,height:now.height,x:now.x,y:now.y,requested:{...size},actual:{width:now.width,height:now.height}};
      },
      'overlay:preview-info':()=>{
        // 供设置页画「桌宠相对屏幕大小」的示意图
        const d=screen.getPrimaryDisplay();
        const b=overlayWindow?overlayWindow.getBounds():{x:d.bounds.x,y:d.bounds.y,width:config.overlay.width,height:config.overlay.height};
        return {screen:{x:d.bounds.x,y:d.bounds.y,width:d.bounds.width,height:d.bounds.height},overlay:b,
          requested:{width:config.overlay.width,height:config.overlay.height}};
      },
      'overlay:set-position':p=>{const x=Math.round(p.x),y=Math.round(p.y);overlayWindow.setBounds({x,y,width:config.overlay.width,height:config.overlay.height});state.patch({overlay:{x,y}});},
      'overlay:set-visible':p=>{p?.visible===false?overlayWindow.hide():overlayWindow.show();state.patch({overlay:{visible:p?.visible!==false}});},
      'overlay:set-hit-rects':p=>{if(!p||typeof p!=='object')throw new Error('命中区域无效');overlayHitRects={pet:p.pet||null,askbar:p.askbar||null};syncOverlayMouse();},
      'overlay:set-dragging':p=>{if(typeof p?.active!=='boolean')throw new Error('拖动状态无效');overlayDragging=p.active;syncOverlayMouse();},
      'type-ask:begin':openTypeAsk,'type-ask:end':()=>{overlayInputOpen=false;overlayDragging=false;overlayWindow.blur();overlayWindow.setFocusable(false);setOverlayMousePassthrough(true);},
      'tts:preview':async()=>{if(!helpers.available)throw new Error('未安装 Python 语音环境，请先运行 tools\\setup.ps1；不影响文字和看图');helpers.voice.start();return helpers.voice.request('tts.preview',{text:'语音试听，你好。',rate:config.voice.rate,backend:config.voice.backend,voice:config.voice.voice});},
      'mic:test':async p=>{if(!helpers.available)throw new Error('未安装 Python 语音环境，无法自检麦克风');helpers.voice.start();return helpers.voice.request('mic.test',{seconds:Math.min(5,Math.max(1,Number(p?.seconds)||2))},30000);},
      'mic:devices':async()=>{if(!helpers.available)throw new Error('未安装 Python 语音环境，无法枚举麦克风');helpers.voice.start();return helpers.voice.request('mic.devices',{},60000);},
      'auto:set-paused':p=>{state.patch({autoPausedUntil:p.minutes?Date.now()+p.minutes*60000:0});emitState();},'logs:get':p=>fs.existsSync(paths.log)?fs.readFileSync(paths.log,'utf8').trim().split('\n').slice(-(p?.tail||200)).map(line=>{try{const o=JSON.parse(line);return `${o.ts} [${o.level}] ${o.module}/${o.event} ${JSON.stringify(o)}`;}catch{return line;}}):[],'app:quit':()=>quit(),
    }});
    screen.on('display-metrics-changed',()=>{clampOverlay();emitState();});
    setInterval(syncOverlayMouse,100);
  });
  app.on('window-all-closed',e=>e.preventDefault());
  app.on('before-quit',e=>{if(!shuttingDown){e.preventDefault();quit();}});
  process.on('uncaughtException',e=>logger.error('app','uncaught',{error:e.stack||e.message}));
  process.on('unhandledRejection',e=>logger.error('app','unhandled',{error:e?.stack||String(e)}));
}
