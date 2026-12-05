// 小窗宽高比固定：高度由宽度推导。
// 之前宽高各自独立，用户填 500×500 时气泡被压扁、人物大小又写死不跟随，
// 于是「调了不生效」和「标签离人物很远」两个问题叠在一起。
export const OVERLAY_BASE = { width: 340, height: 360 };
export const OVERLAY_MIN_WIDTH = 240;
export const OVERLAY_MAX_WIDTH = 1100;

export function overlaySizeForWidth(width) {
  const w = Math.min(OVERLAY_MAX_WIDTH, Math.max(OVERLAY_MIN_WIDTH, Math.round(Number(width) || OVERLAY_BASE.width)));
  return { width: w, height: Math.round(w * OVERLAY_BASE.height / OVERLAY_BASE.width) };
}

// 默认人设：陪伴型，不绑定任何一款游戏。
// 旧默认是「你是《幸福工厂》的游戏助手」，结果模型看见 B 站视频会判定
// 「不是目标游戏，不归我管」，主动陪伴直接变成主动拒绝。
export const DEFAULT_PERSONA = '你是主人电脑桌面上的一只陪伴小宠，有自己的小性子，不是工具。'
  + '主人的游戏、工作、追剧、写代码你都能搭上话，懂一点生活常识和网络梗。'
  + '说话短、口语化，像坐在旁边随口聊两句：不列条目、不加标题、不念说明书，也不用敬语。';

export const DEFAULTS = {
  schemaVersion: 1,
  api: { baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', vision: true, captureScope: 'screen', maxTokens: 512, timeoutSec: 60, imageFormat: 'image_url', keyEncrypted: '' },
  persona: DEFAULT_PERSONA,
  hotkeys: { clipboardAsk: 'alt+v', typeAsk: 'alt+x', toggleOverlay: 'ctrl+alt+h' },
  voice: { enabled: true, backend: 'auto', voice: 'Xiaoxiao', rate: 1.0, asrModel: 'small', maxRecordSec: 60, inputDevice: '' },
  // anyWindow 默认为 true：陪伴是全天候的，不是只陪某一款游戏。
  // 真在意隐私的人可以关掉它、只填几个进程名，那时白名单才生效。
  auto: { enabled: true, consent: false, intervalSec: 60, idleSec: 5, anyWindow: true, games: [], maxPerHour: 60 },
  // 启动时是否弹出设置页。默认不弹：配好之后它应该安静地待在托盘里，
  // 只有第一次启动（还没有配置文件）才强制弹一次，否则用户不知道怎么填 Key。
  ui: { showSettingsOnStart: false },
  overlay: { width: OVERLAY_BASE.width, height: OVERLAY_BASE.height },
  memory: { limit: 3 },
};

const finite = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
const str = (v, max = 1000) => typeof v === 'string' && v.length <= max;

export function deepMerge(base, patch) {
  const out = structuredClone(base);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

// 旧版本没有音色选项，存档里 voice.voice 是空串。空值回落到默认音色，
// 不能当成非法配置——否则整个配置被判损坏，用户的 API Key 会一起丢。
function normalizeVoice(config) {
  if (typeof config.voice?.voice !== 'string' || !config.voice.voice.trim()) {
    config.voice.voice = DEFAULTS.voice.voice;
  }
  return config;
}

// 宽高比固定：只认宽度，高度一律按基准比例推导。
// 旧存档里可能是 500×500 这类任意比例，这里统一收敛，不当成非法配置。
function normalizeOverlay(config) {
  const size = overlaySizeForWidth(config.overlay?.width);
  config.overlay.width = size.width;
  config.overlay.height = size.height;
  return config;
}

export function validateConfig(input) {
  const errors = [];
  const c = normalizeOverlay(normalizeVoice(deepMerge(DEFAULTS, input)));
  if (c.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (!str(c.api.baseURL, 2048) || !/^https?:\/\//i.test(c.api.baseURL)) errors.push('API baseURL 无效');
  if (!str(c.api.model, 200) || !c.api.model.trim()) errors.push('模型名不能为空');
  if (!Number.isInteger(c.api.maxTokens) || !finite(c.api.maxTokens, 1, 32768)) errors.push('maxTokens 越界');
  if (!finite(c.api.timeoutSec, 5, 300)) errors.push('timeoutSec 越界');
  if (!['image_url', 'image'].includes(c.api.imageFormat)) errors.push('imageFormat 无效');
  if (typeof c.api.vision !== 'boolean') errors.push('vision 必须为布尔值');
  if (!['screen', 'window'].includes(c.api.captureScope)) errors.push('captureScope 无效');
  if (!str(c.api.keyEncrypted, 100000)) errors.push('keyEncrypted 无效');
  if (!str(c.persona, 10000)) errors.push('persona 过长');
  for (const k of ['clipboardAsk', 'typeAsk', 'toggleOverlay']) if (!str(c.hotkeys[k], 100)) errors.push(`热键 ${k} 无效`);
  if (typeof c.voice.enabled !== 'boolean') errors.push('voice.enabled 必须为布尔值');
  if (!['auto', 'sapi', 'edge'].includes(c.voice.backend)) errors.push('语音后端无效');
  if (!str(c.voice.voice, 100) || !c.voice.voice.trim()) errors.push('音色无效');
  if (![0.5, 0.8, 1.0, 1.2, 1.5, 2.0].includes(c.voice.rate)) errors.push('语速无效');
  if (!Number.isInteger(c.voice.maxRecordSec) || !finite(c.voice.maxRecordSec, 5, 300)) errors.push('录音时长越界');
  if (!str(c.voice.inputDevice, 100)) errors.push('麦克风设备标识无效');
  if (typeof c.ui?.showSettingsOnStart !== 'boolean') errors.push('ui.showSettingsOnStart 必须为布尔值');
  if (typeof c.auto.enabled !== 'boolean' || typeof c.auto.consent !== 'boolean' || typeof c.auto.anyWindow !== 'boolean') errors.push('自动发言开关类型错误');
  if (!Number.isInteger(c.auto.intervalSec) || !finite(c.auto.intervalSec, 15, 3600)) errors.push('自动发言间隔越界');
  if (!finite(c.auto.idleSec, 0, 300)) errors.push('空闲阈值越界');
  if (!Number.isInteger(c.auto.maxPerHour) || !finite(c.auto.maxPerHour, 1, 1000)) errors.push('每小时上限越界');
  if (!Array.isArray(c.auto.games) || c.auto.games.length > 100 || c.auto.games.some(x => !str(x, 200))) errors.push('窗口白名单无效');
  if (!Number.isInteger(c.overlay.width) || !finite(c.overlay.width, OVERLAY_MIN_WIDTH, OVERLAY_MAX_WIDTH)) errors.push('小窗宽度越界');
  if (!Number.isInteger(c.overlay.height) || !finite(c.overlay.height, 180, 1200)) errors.push('小窗高度越界');
  if (!Number.isInteger(c.memory.limit) || !finite(c.memory.limit, 0, 20)) errors.push('记忆轮数越界');
  return { ok: errors.length === 0, errors, config: c };
}
