import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, validateConfig, deepMerge, overlaySizeForWidth, OVERLAY_BASE, OVERLAY_MIN_WIDTH, OVERLAY_MAX_WIDTH } from '../src/config.mjs';
import { ConfigStore } from '../src/config-store.mjs';
import { StateStore } from '../src/state.mjs';
import { SecretStore } from '../src/secrets.mjs';
import { redact } from '../src/log.mjs';
import { LlmClient, LlmError, SseTextReader } from '../src/llm.mjs';
import { AutoSpeaker } from '../src/auto.mjs';
import { AskService, SentenceSplitter } from '../src/ask.mjs';
import { sceneOf, trimTitle } from '../src/scene.mjs';
import { BubbleState } from '../src/bubble.mjs';
import { CaptureService } from '../src/capture.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpc-test-'));
test('配置深合并与校验', () => {
  assert.equal(validateConfig(DEFAULTS).ok, true);
  const c = deepMerge(DEFAULTS, { api: { model: 'x' }, auto: { games: ['a.exe'] } });
  assert.equal(c.api.model, 'x'); assert.equal(c.api.timeoutSec, 60);
  assert.equal(validateConfig({ auto: { intervalSec: 1 } }).ok, false);
  assert.equal(validateConfig({ voice: { rate: 1.3 } }).ok, false);
  assert.equal(DEFAULTS.api.captureScope, 'screen', '默认应抓整屏（老大 12-04 选的范围）');
  assert.equal(validateConfig({ api: { captureScope: 'window' } }).ok, true, '窗口模式仍可选');
  assert.equal(validateConfig({ api: { captureScope: 'bogus' } }).ok, false, '非法范围须拦截');
});
test('配置原子保存、备份和损坏恢复', () => {
  const dir=tmp(), file=path.join(dir,'config.json');
  const store=new ConfigStore(file); let c=structuredClone(DEFAULTS); c.api.model='one'; store.save(c); c.api.model='two'; store.save(c);
  assert.equal(JSON.parse(fs.readFileSync(file)).api.model,'two');
  assert.equal(JSON.parse(fs.readFileSync(file+'.bak')).api.model,'one');
  fs.writeFileSync(file,'{broken'); fs.writeFileSync(file+'.bak','also broken');
  const recovered=new ConfigStore(file).load(); assert.equal(recovered.config.api.model,DEFAULTS.api.model); assert.ok(recovered.warnings.length>=2);
});
test('自动额度落盘且重启后不重置', () => {
  const file=path.join(tmp(),'state.json'); let s=new StateStore(file); s.load();
  assert.equal(s.reserveAutoQuota(1).ok,true); assert.equal(s.reserveAutoQuota(1).ok,false);
  s=new StateStore(file); s.load(); assert.equal(s.reserveAutoQuota(1).ok,false);
  s.state.lastClockWall=Date.now()+60000; s.checkClock(); assert.equal(s.state.clockRollback,true); assert.equal(s.reserveAutoQuota(10).ok,false);
});
test('密钥加解密与日志脱敏', () => {
  const store=new SecretStore({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().replace(/^enc:/,'')});
  store.init(store.safeStorage); const enc=store.encrypt('secret'); assert.equal(store.decrypt(enc),'secret'); assert.ok(!enc.includes('secret'));
  assert.ok(!JSON.stringify(redact({apiKey:'secret',Authorization:'Bearer x',message:'ok'})).includes('secret'));
});
test('模型请求格式、重试与空响应错误', async () => {
  let calls=0, body;
  globalThis.fetch=async(_url,opt)=>{calls++;body=JSON.parse(opt.body);return new Response(JSON.stringify({choices:[{message:{content:'你好'}}]}),{status:200});};
  const llm=new LlmClient({getConfig:()=>DEFAULTS,getApiKey:()=> 'k'});
  const r=await llm.chat({messages:[{role:'user',content:'hi'}],image:{dataUrl:'data:image/jpeg;base64,x',bytes:10}});
  assert.equal(r.text,'你好'); assert.equal(calls,1); assert.equal(body.messages.at(-1).content[1].type,'image_url');
  globalThis.fetch=async()=>new Response(JSON.stringify({choices:[]}),{status:200});
  await assert.rejects(()=>llm.chat({messages:[]}),e=>e instanceof LlmError&&e.code==='invalid_response');
});
test('文字问答不截屏且错误气泡不被收尾清空', async () => {
  const cfg = structuredClone(DEFAULTS);
  let captureCalls = 0;
  const capture = { meta: async () => { captureCalls++; throw new Error('type 模式不应截屏'); } };
  const success = new AskService({ llm: { chat: async () => ({ text: '回答', usage: {} }) }, capture,
    getConfig: () => cfg, getText: async () => '', logger: null });
  const states = []; success.on('state', s => states.push(s));
  const result = await success.submit({ mode: 'type', text: '你好' });
  assert.equal(result.text, '回答'); assert.equal(captureCalls, 0);
  assert.equal(states.at(-1).bubble, '回答'); assert.equal(states.at(-1).bubbleKind, 'answer');

  const failure = new AskService({ llm: { chat: async () => { throw new Error('模型离线'); } }, capture,
    getConfig: () => cfg, getText: async () => '', logger: null });
  const failedStates = []; failure.on('state', s => failedStates.push(s));
  await assert.rejects(() => failure.submit({ mode: 'type', text: '你好' }), /模型离线/);
  assert.equal(failedStates.at(-1).askStatus, 'idle');
  assert.equal(failedStates.at(-1).bubbleKind, 'error');
  assert.match(failedStates.at(-1).bubble, /模型离线/);
});
test('打字问答直接使用主进程预取的截图，不再临时截屏', async () => {
  const cfg = structuredClone(DEFAULTS);
  let captureCalls = 0, received = null;
  const capture = { meta: async () => { captureCalls++; throw new Error('不应再截屏'); } };
  const service = new AskService({ llm: { chat: async ({ image }) => { received = image; return { text: '看图回答', usage: {} }; } }, capture,
    getConfig: () => cfg, getText: async () => '', logger: null });
  const shot = { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 3, width: 10, height: 10 };
  const result = await service.submit({ mode: 'type', text: '这是什么', image: shot });
  assert.equal(result.text, '看图回答');
  assert.equal(received, shot); assert.equal(captureCalls, 0);
});
test('气泡状态不会被缺少 bubble 的状态更新清空', () => {
  const bubble = new BubbleState({ autoHideMs: 0 });
  bubble.patch({ bubble: '这是一段很长的回答', bubbleKind: 'answer' });
  assert.equal(bubble.snapshot().bubble, '这是一段很长的回答');
  // 语音播放期间会连续推送 voiceStatus，这些补丁都不带 bubble。
  bubble.patch({ voiceStatus: 'speaking' });
  bubble.patch({ askStatus: 'idle' });
  assert.equal(bubble.snapshot().bubble, '这是一段很长的回答');
  assert.equal(bubble.snapshot().bubbleKind, 'answer');
  // 新的提问才覆盖旧气泡。
  bubble.patch({ bubble: '正在思考…', bubbleKind: 'info' });
  assert.equal(bubble.snapshot().bubble, '正在思考…');
  bubble.patch({ bubble: '' });
  assert.equal(bubble.snapshot().bubble, '');
});
test('自动发言隐私门禁', async () => {
  const cfg=structuredClone(DEFAULTS); cfg.auto.consent=true; cfg.auto.games=['game.exe'];
  const state={state:{autoPausedUntil:0,clockRollback:false},patch(){}};
  const capture={meta:async()=>({processName:'game.exe',idleMs:10000,inputLikely:false,inputDetectionAvailable:true,isOwnProcess:false,minimized:false})};
  const auto=new AutoSpeaker({getConfig:()=>cfg,getState:()=>state,capture,ask:{current:null,submit:async()=>{}},apiReady:()=>true});
  const meta=await capture.meta(); assert.equal(auto.canRun(meta),null);
  cfg.auto.consent=false; assert.match(auto.canRun(meta),/隐私/);
  cfg.auto.consent=true;
  // 默认就是全场景陪伴：不填白名单、也不勾「任何窗口」，等于没范围 → 拦住是合理的
  cfg.auto.anyWindow=false; cfg.auto.games=[]; assert.match(auto.canRun(meta),/为空/);
  // 陪伴缺省：任何窗口都算
  cfg.auto.anyWindow=true; assert.equal(auto.canRun(meta),null);
  // 填了白名单就以白名单为准，哪怕「任何窗口」勾着
  cfg.auto.games=['other.exe']; assert.match(auto.canRun(meta),/不在允许列表/);
});
test('自动发言 tick 不被自身 running 标志锁死', async () => {
  // 回归：tick() 在调 canRun() 之前已经把 running=true；旧版 canRun 又检查
  // this.running，等于自己把自己判成「已有问答或语音任务进行中」，永远不发言。
  const cfg=structuredClone(DEFAULTS); cfg.auto.consent=true; cfg.auto.games=['game.exe'];
  const state={state:{autoPausedUntil:0,clockRollback:false},patch(){},reserveAutoQuota:()=>({ok:true})};
  const meta={processName:'game.exe',idleMs:10000,inputLikely:false,inputDetectionAvailable:true,isOwnProcess:false,minimized:false};
  let screenShots=0, windowShots=0;
  const capture={meta:async()=>meta,
    screenShot:async()=>{screenShots++;return {hash:'new-frame',bytes:100,dataUrl:'data:image/jpeg;base64,x'};},
    allowedCapture:async()=>{windowShots++;return {hash:'new-frame',bytes:100,dataUrl:'data:image/jpeg;base64,x'};}};
  let submitted=0;
  const auto=new AutoSpeaker({getConfig:()=>cfg,getState:()=>state,capture,ask:{current:null,submit:async()=>{submitted++;}},apiReady:()=>true});
  auto.running=true;
  assert.equal(auto.canRun(meta), null, 'running=true 是 tick 自己的状态，不应被当成已有问答');
  auto.running=false;
  await auto.tick();
  assert.equal(submitted, 1, '条件满足时 tick 必须真的提交自动发言');
  assert.equal(screenShots, 1, '整屏模式应走 screenShot（能看到多个窗口，且无前台断言）');
  assert.equal(windowShots, 0, '整屏模式不应再走带严格前台断言的窗口截图');
  // 真正有问答在跑时仍须拦截
  auto.ask.current={}; auto.lastRunAt=0;
  await auto.tick();
  assert.equal(submitted, 1, 'ask.current 非空时必须跳过');
});
test('小窗宽高比固定：高度由宽度推导并夹在合法范围', () => {
  const base = overlaySizeForWidth(OVERLAY_BASE.width);
  assert.deepEqual(base, { width: 340, height: 360 });
  // 宽度变化时高度按基准比例 340:360 推导，不允许独立乱填
  const big = overlaySizeForWidth(680);
  assert.deepEqual(big, { width: 680, height: 720 });
  // 越界夹紧
  assert.equal(overlaySizeForWidth(10).width, OVERLAY_MIN_WIDTH);
  assert.equal(overlaySizeForWidth(99999).width, OVERLAY_MAX_WIDTH);
  // 非法输入回落到基准宽度，不抛异常
  assert.equal(overlaySizeForWidth(NaN).width, OVERLAY_BASE.width);
  assert.equal(overlaySizeForWidth(undefined).width, OVERLAY_BASE.width);
  // 高度同样受最小宽度对应的比例约束
  assert.equal(overlaySizeForWidth(OVERLAY_MIN_WIDTH).height,
    Math.round(OVERLAY_MIN_WIDTH * OVERLAY_BASE.height / OVERLAY_BASE.width));
});
test('旧存档里任意宽高比会被归一化，不判配置损坏', () => {
  const c = deepMerge(DEFAULTS, { overlay: { width: 500, height: 500 } });
  const result = validateConfig(c);
  assert.equal(result.ok, true);
  assert.equal(result.config.overlay.width, 500);
  assert.equal(result.config.overlay.height, Math.round(500 * OVERLAY_BASE.height / OVERLAY_BASE.width));
  // 宽度缺失/非法时回落到基准尺寸
  const bad = validateConfig(deepMerge(DEFAULTS, { overlay: { width: 0, height: 0 } }));
  assert.equal(bad.ok, true);
  assert.equal(bad.config.overlay.width, OVERLAY_BASE.width);
  assert.equal(bad.config.overlay.height, OVERLAY_BASE.height);
});

test('流式切句：一句一成型就派发，尾巴也不能丢', () => {
  const pieces = [];
  const splitter = new SentenceSplitter(s => pieces.push(s));
  splitter.push('先来一句。');
  assert.deepEqual(pieces, ['先来一句。']);
  splitter.push('第二句还没完');
  assert.deepEqual(pieces, ['先来一句。']);
  splitter.push('，现在完了。');
  assert.deepEqual(pieces, ['先来一句。', '第二句还没完，现在完了。']);
  splitter.push('结尾没有标点');
  splitter.flush();
  assert.deepEqual(pieces, ['先来一句。', '第二句还没完，现在完了。', '结尾没有标点']);
});

test('SSE 解析只取正文，不把思考过程混进气泡和语音', () => {
  const deltas = [];
  const reader = new SseTextReader(d => deltas.push(d));
  const enc = new TextEncoder();
  reader.push(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"我在想"}}]}\n\n'));
  reader.push(enc.encode('data: {"choices":[{"delta":{"content":"答"}}]}\n\n'));
  reader.push(enc.encode('data: {"choices":[{"delta":{"content":"案"}}]}\n\n'));
  reader.push(enc.encode('data: [DONE]\n\n'));
  assert.deepEqual(deltas, ['答', '案']);
  assert.equal(reader.text, '答案');
});

test('助手设定（persona）必须真的发给模型', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.persona = '你是主人桌上的猫，说话简短。';
  let sent = null;
  const llm = { chat: async ({ messages }) => { sent = messages; return { text: '好', usage: {} }; } };
  const capture = { meta: async () => ({ isOwnProcess: false, hwnd: 1, rect: null }) };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  await service.submit({ mode: 'type', text: '问题' });
  assert.equal(sent[0].role, 'system');
  // 用户写的人设必须原样在最前面
  assert.ok(sent[0].content.startsWith(cfg.persona), '用户设定必须原样发送');
  // 「她看得见屏幕、别说你发的截图」是产品口吻规则，用户设定覆盖不掉
  assert.match(sent[0].content, /你看得见屏幕/);
  assert.equal(sent.at(-1).role, 'user');
  assert.equal(sent.at(-1).content, '问题');
});

test('用户没写人设时用陪伴型默认人设，不再是幸福工厂游戏助手', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.persona = '';
  let sent = null;
  const llm = { chat: async ({ messages }) => { sent = messages; return { text: '嗯', usage: {} }; } };
  const service = new AskService({ llm, capture: { meta: async () => ({}) }, getConfig: () => cfg, getText: async () => '', logger: null });
  await service.submit({ mode: 'type', text: '在吗' });
  assert.match(sent[0].content, /陪伴/);
  assert.doesNotMatch(sent[0].content, /幸福工厂/);
});

test('看图附言不写「你发的截图」「当前画面」，改用自己看到的屏幕', () => {
  const cfg = structuredClone(DEFAULTS);
  const llm = new LlmClient({ getConfig: () => cfg, getApiKey: () => 'k', logger: null });
  const built = llm.buildMessages([{ role: 'user', content: '这是什么' }], { dataUrl: 'data:image/jpeg;base64,AAA' });
  const text = built.at(-1).content.find(p => p.type === 'text').text;
  assert.match(text, /你自己看到的屏幕/);
  assert.doesNotMatch(text, /你发的|当前前台画面|截图/);
});

test('语音提问也要带截图，否则模型只会说看不到屏幕', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.api.vision = true;
  cfg.api.captureScope = 'window';  // 本例测窗口模式；整屏模式另有专门用例
  let received = null, opts = null;
  const llm = { chat: async ({ image }) => { received = image; return { text: '看到了', usage: {} }; } };
  const capture = {
    fgMeta: async () => ({ isOwnProcess: false, hwnd: 42, rect: null }),
    prefetchForeground: async (_meta, o) => { opts = o; return { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 3 }; },
  };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  await service.submit({ mode: 'voice', text: '我现在在干嘛' });
  assert.ok(received, '语音提问必须带图');
  assert.equal(received.bytes, 3);
  // 不做「前台是否还是它」的断言：按键到截图之间会冒出提示气泡，
  // 断言一失败就是「明明有画面却一个字都没发给模型」。
  assert.equal(opts.requireForeground, false);
});

test('整屏模式：不查前台、不挑窗口，直接抓整屏（能看到多个窗口）', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.api.vision = true;
  cfg.api.captureScope = 'screen';
  let received = null, fgCalls = 0, screenCalls = 0;
  const llm = { chat: async ({ image }) => { received = image; return { text: '看到了', usage: {} }; } };
  const capture = {
    fgMeta: async () => { fgCalls++; return { isOwnProcess: false, hwnd: 42, rect: null }; },
    screenShot: async () => { screenCalls++; return { dataUrl: 'data:image/jpeg;base64,SCREEN', bytes: 77 }; },
  };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  await service.submit({ mode: 'voice', text: '屏幕上都有什么' });
  assert.ok(received, '整屏模式必须带图');
  assert.equal(received.bytes, 77);
  assert.equal(screenCalls, 1, '应抓一次整屏');
  assert.equal(fgCalls, 0, '整屏模式不该再去查前台窗口');
});

test('语音提问：主进程已经抓好画面时，直接用，不再现查前台', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.api.vision = true;
  let fgCalls = 0, received = null;
  const llm = { chat: async ({ image }) => { received = image; return { text: '看到了', usage: {} }; } };
  const capture = {
    fgMeta: async () => { fgCalls++; return { isOwnProcess: false, hwnd: 1, rect: null }; },
    lastForeignMeta: () => null,
  };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  const shot = { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 7 };
  await service.submit({ mode: 'voice', text: '看看屏幕', image: shot });
  assert.equal(received, shot);
  assert.equal(fgCalls, 0, '已经有画面就不该再查一次前台');
});

test('语音提问：前台是助理自己时，退到最近使用的外部窗口补拍', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.api.vision = true;
  cfg.api.captureScope = 'window';  // 本例测窗口模式的兜底；整屏模式根本不查前台
  let received = null, prefetchArgs = null;
  const llm = { chat: async ({ image }) => { received = image; return { text: '看到了', usage: {} }; } };
  const fallback = { hwnd: 99, pid: 1234, rect: { x: 0, y: 0, width: 800, height: 600 }, isOwnProcess: false };
  const capture = {
    fgMeta: async () => ({ isOwnProcess: true, hwnd: 5, pid: 7, rect: { x: 0, y: 0, width: 100, height: 100 } }),
    lastForeignMeta: () => fallback,
    prefetchForeground: async (meta, opts) => { prefetchArgs = { meta, opts }; return { dataUrl: 'data:image/jpeg;base64,BBB', bytes: 9 }; },
  };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  const notices = [];
  service.on('notice', m => notices.push(m));
  await service.submit({ mode: 'voice', text: '看看屏幕' });
  assert.ok(received, '前台是助理自己也必须带图');
  assert.equal(received.bytes, 9);
  assert.equal(prefetchArgs.meta, fallback);
  // 目标已经退到后台，不能再断言「它还在前台」，否则必然失败拿不到画面
  assert.equal(prefetchArgs.opts.requireForeground, false);
  assert.ok(notices.some(m => m.includes('刚才那个窗口') || m.includes('改用')));
});

test('语音提问：既没有预取图也没有外部窗口时，明确提示降级为纯文字', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.api.vision = true;
  let received = 'unset';
  const llm = { chat: async ({ image }) => { received = image; return { text: '好的', usage: {} }; } };
  const capture = {
    fgMeta: async () => ({ isOwnProcess: true, hwnd: 5, pid: 7, rect: { x: 0, y: 0, width: 100, height: 100 } }),
    lastForeignMeta: () => null,
  };
  const service = new AskService({ llm, capture, getConfig: () => cfg, getText: async () => '', logger: null });
  const notices = [];
  service.on('notice', m => notices.push(m));
  await service.submit({ mode: 'voice', text: '看看屏幕' });
  assert.equal(received, null, '没有画面时不能编一张图出来');
  assert.ok(notices.some(m => m.includes('文字')), '降级必须有提示，否则用户只看到模型说看不到屏幕');
});

test('前台窗口记录：助理自己的窗口不算外部窗口，但 Z 序里的最近外部窗口要记住', () => {
  const cap = new CaptureService({ ownPid: 100 });
  cap._normalizeFg({ hwnd: 1, pid: 100, rect: { x: 0, y: 0, width: 300, height: 300 }, title: '设置' });
  assert.equal(cap.lastForeignMeta(), null, '前台是自己时不该把外部窗口清掉');
  cap._normalizeFg({ hwnd: 2, pid: 200, rect: { x: 0, y: 0, width: 800, height: 600 }, title: '游戏' });
  assert.equal(cap.lastForeignMeta().hwnd, 2);
  // 前台被助理自己占了，但 Z 序里还留着外部窗口：要记住它
  cap._normalizeFg({
    hwnd: 3, pid: 100, rect: { x: 0, y: 0, width: 300, height: 300 }, title: '设置',
    recent: { hwnd: 4, pid: 200, rect: { x: 10, y: 20, width: 1024, height: 768 }, title: '游戏' },
  });
  assert.equal(cap.lastForeignMeta().hwnd, 4);
  assert.equal(cap.lastForeignMeta().pid, 200);
  assert.equal(cap.lastForeignMeta().rect.width, 1024);
});

test('端点不支持流式时退回一次性解析，并仍然产出语音', async () => {
  const cfg = structuredClone(DEFAULTS);
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '一次性回答。' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const llm = new LlmClient({ getConfig: () => cfg, getApiKey: () => 'k' });
  const deltas = [];
  const r = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => deltas.push(d) });
  assert.equal(r.text, '一次性回答。');
  assert.deepEqual(deltas, ['一次性回答。']);
});

test('非流式端点也走一次性解析并回调增量', async () => {
  const cfg = structuredClone(DEFAULTS);
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '普通回答' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  const llm = new LlmClient({ getConfig: () => cfg, getApiKey: () => 'k' });
  const deltas = [];
  const r = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => deltas.push(d) });
  assert.equal(r.text, '普通回答');
  assert.deepEqual(deltas, ['普通回答']);
});

test('回答气泡会按时收起，且语音念完前不会被提前清掉', () => {
  const bubble = new BubbleState({ autoHideMs: 50 });
  bubble.patch({ bubble: '这是一段回答', bubbleKind: 'answer' });
  // 语音在念：主进程还没调 hide，气泡必须留着。
  assert.equal(bubble.snapshot().bubble, '这是一段回答');
  bubble.hide();
  assert.equal(bubble.snapshot().bubble, '');
  assert.equal(bubble.snapshot().bubbleKind, 'info');
});

test('回答气泡按阅读时长自动收起', async () => {
  const bubble = new BubbleState({ autoHideMs: 0 });
  bubble.patch({ bubble: '回答', bubbleKind: 'answer' });
  bubble.scheduleHide(30);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bubble.snapshot().bubble, '');
});

test('错误气泡仍然按 autoHideMs 自动收起', async () => {
  const bubble = new BubbleState({ autoHideMs: 20 });
  bubble.patch({ bubble: '出错了', bubbleKind: 'error' });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bubble.snapshot().bubble, '');
});

test('场景识别：把前台进程与标题翻成「她在干什么」', () => {
  assert.equal(sceneOf('chrome.exe', '纸牌屋 第一季 - 哔哩哔哩').key, 'video');
  assert.equal(sceneOf('FactoryGameSteam-Win64-Shipping.exe', 'Satisfactory').key, 'game');
  assert.equal(sceneOf('WINWORD.EXE', '美丽乡村报告.docx - Word').key, 'doc');
  assert.equal(sceneOf('Code.exe', 'main.mjs - Visual Studio Code').key, 'code');
  assert.equal(sceneOf('', '').key, 'other');
  // 标题过长要截断，避免把整条网页标题塞进请求
  assert.equal(trimTitle('a'.repeat(80), 60).length, 61);
});

test('自动发言遇到 [[PASS]] 时彻底静音：不播报、不进历史', async () => {
  const cfg = structuredClone(DEFAULTS);
  let sent = null;
  const llm = { chat: async ({ messages }) => { sent = messages; return { text: '[[PASS]]', usage: {} }; } };
  const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });
  const speech = [], answers = [];
  service.on('speech', s => speech.push(s));
  service.on('answer', a => answers.push(a));
  const res = await service.submit({
    mode: 'auto',
    image: { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 3 },
    context: { app: 'chrome.exe', title: '纸牌屋 第一季 - 哔哩哔哩' },
  });
  assert.equal(res.silent, true);
  assert.equal(speech.length, 0, '静默时一个字都不该念');
  assert.equal(answers.length, 0, '静默时不该产生一次「回答」');
  assert.equal(service.history.length, 0, '静默不该写进对话历史');
  assert.equal(service.status, 'idle');
  // 场景标签要随请求发出去，模型才知道主人此刻在看视频而不是在打游戏
  const user = sent.at(-1).content;
  assert.match(user, /在看视频/);
  assert.match(user, /哔哩哔哩/);
});

test('自动发言真的要说时照常播报，且不再限定《幸福工厂》', async () => {
  const cfg = structuredClone(DEFAULTS);
  let sent = null;
  const llm = { chat: async ({ messages }) => { sent = messages; return { text: '这段是纸牌屋的经典开场，别急着快进。', usage: {} }; } };
  const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });
  const speech = [];
  service.on('speech', s => speech.push(s.sentence));
  const res = await service.submit({
    mode: 'auto',
    image: { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 3 },
    context: { app: 'chrome.exe', title: '纸牌屋 第一季 - 哔哩哔哩' },
  });
  assert.equal(res.silent, undefined);
  assert.ok(speech.length >= 1, '该说话时必须真的念出来');
  assert.doesNotMatch(sent.at(-1).content, /幸福工厂/);
});

test('静默暗号容忍模型的小修饰（代码块/句号/单层方括号）', async () => {
  const { isPass } = await import('../src/ask.mjs');
  for (const t of ['[[PASS]]', ' [[PASS]] ', '[[PASS]]。', '```\n[[PASS]]\n```', '[PASS]', '[[pass]]']) {
    assert.equal(isPass(t), true, `应识别为静默：${JSON.stringify(t)}`);
  }
  for (const t of ['', '[[PASS]] 因为没什么可说的', '我看到你在看纸牌屋']) {
    assert.equal(isPass(t), false, `不该误判为静默：${JSON.stringify(t)}`);
  }
});

test('整屏截图对常驻小窗只设透明，绝不 hide/show（否则任务栏图标会闪）', async () => {
  // 复现的老问题：每次自动发言截屏都把桌宠 hide() 再 show()，
  // Windows 把这次可见性变化当成「应用有动静」，任务栏图标闪一下。
  // 自动发言每轮都截屏，于是闪得有节奏，看起来像有新消息。
  const calls = [];
  const mkWin = (kind, visible) => ({
    __kind: kind, isDestroyed: () => false, isVisible: () => visible,
    setOpacity: v => calls.push(`${kind}:opacity=${v}`),
    hide: () => calls.push(`${kind}:hide`),
    show: () => calls.push(`${kind}:show`),
  });
  const overlay = mkWin('overlay', true);
  const settings = mkWin('settings', true);
  const bitmap = { getSize: () => ({ width: 10, height: 10 }), toJPEG: () => Buffer.from('jpeg'), resize: () => bitmap };
  const electron = {
    BrowserWindow: { getAllWindows: () => [overlay, settings] },
    screen: { getPrimaryDisplay: () => ({ id: 1, bounds: { width: 10, height: 10 }, scaleFactor: 1 }) },
    desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail: { toPNG: () => Buffer.from('png') } }] },
    nativeImage: { createFromBuffer: () => bitmap },
  };
  const cap = new CaptureService({ ownPid: 1, root: '.', electron, logger: null });
  const shot = await cap.screenShot();
  assert.ok(shot.bytes.length > 0, '截图本身必须成功');
  assert.ok(!calls.includes('overlay:hide'), '常驻小窗不能被 hide');
  assert.ok(calls.includes('overlay:opacity=0'), '常驻小窗应该用透明藏起来');
  assert.ok(calls.includes('overlay:opacity=1'), '截完必须恢复不透明');
  // 设置窗口也不再 hide/show：可见性一变，任务栏图标就会闪。
  assert.ok(!calls.includes('settings:hide'), '设置窗口也不该被 hide');
  assert.ok(calls.includes('settings:opacity=0'), '设置窗口应该用透明藏起来');
  assert.ok(calls.includes('settings:opacity=1'), '截完必须恢复');
});

test('已由系统排除捕获的窗口一律不动（连透明都不设）', async () => {
  const calls = [];
  const win = {
    __kind: 'overlay', __protected: true,
    isDestroyed: () => false, isVisible: () => true,
    setOpacity: v => calls.push(`opacity=${v}`),
    hide: () => calls.push('hide'),
    show: () => calls.push('show'),
  };
  const bitmap = { getSize: () => ({ width: 10, height: 10 }), toJPEG: () => Buffer.from('jpeg'), resize: () => bitmap };
  const electron = {
    BrowserWindow: { getAllWindows: () => [win] },
    screen: { getPrimaryDisplay: () => ({ id: 1, bounds: { width: 10, height: 10 }, scaleFactor: 1 }) },
    desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail: { toPNG: () => Buffer.from('png') } }] },
    nativeImage: { createFromBuffer: () => bitmap },
  };
  const cap = new CaptureService({ ownPid: 1, root: '.', electron, logger: null });
  const shot = await cap.screenShot();
  assert.ok(shot.bytes.length > 0);
  assert.deepEqual(calls, [], '系统已排除的窗口不该有任何可见性/透明度改动');
});

test('气泡收起计时可被重复调用推迟（念完后多留几秒给用户看）', async () => {
  const bubble = new BubbleState({ autoHideMs: 20 });
  bubble.set('这句还没看完', 'answer');
  bubble.scheduleHide(80);
  await new Promise(r => setTimeout(r, 50));
  bubble.scheduleHide(80);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(bubble.snapshot().bubble, '这句还没看完', '第二次计时应重置，不能被第一次的定时器收走');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(bubble.snapshot().bubble, '', '最后一次计时到点应正常收起');
});

test('自动发言改成缓冲首句：不是暗号就边生成边合成，不再等整段', async () => {
  const cfg = structuredClone(DEFAULTS);
  const speech = [];
  let checkedBeforeReturn = false;
  const llm = {
    chat: async ({ onDelta }) => {
      onDelta('我看到你在看纸牌屋。');
      // 关键断言：模型还没返回，第一句就应该已经送去合成了
      checkedBeforeReturn = speech.length === 1;
      onDelta('这一集节奏不错。');
      return { text: '我看到你在看纸牌屋。这一集节奏不错。', usage: {} };
    },
  };
  const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });
  service.on('speech', s => speech.push(s.sentence));
  await service.submit({
    mode: 'auto',
    image: { dataUrl: 'data:image/jpeg;base64,AAA', bytes: 3 },
    context: { app: 'chrome.exe', title: '纸牌屋 - 哔哩哔哩' },
  });
  assert.equal(checkedBeforeReturn, true, '第一句必须在整段生成完之前就送去合成');
  assert.equal(speech.length, 2, '两句都应该播出');
});

test('暗号在流式里也不会被念出来（首字符是 [ 就压住）', async () => {
  const cfg = structuredClone(DEFAULTS);
  const speech = [];
  const llm = {
    chat: async ({ onDelta }) => {
      onDelta('[[PA');
      onDelta('SS]]');
      return { text: '[[PASS]]', usage: {} };
    },
  };
  const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });
  service.on('speech', s => speech.push(s.sentence));
  const res = await service.submit({ mode: 'auto', image: { dataUrl: 'x', bytes: 1 }, context: {} });
  assert.equal(res.silent, true);
  assert.equal(speech.length, 0, '暗号一个字都不该念');
});

test('以 [ 开头但不是暗号的内容不能被吞掉', async () => {
  const cfg = structuredClone(DEFAULTS);
  const speech = [];
  const llm = {
    chat: async ({ onDelta }) => {
      onDelta('[注] 这一集先别快进。');
      return { text: '[注] 这一集先别快进。', usage: {} };
    },
  };
  const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });
  service.on('speech', s => speech.push(s.sentence));
  const res = await service.submit({ mode: 'auto', image: { dataUrl: 'x', bytes: 1 }, context: {} });
  assert.equal(res.silent, undefined);
  assert.equal(speech.length, 1, '被压住的内容最后必须整体放出去');
});
