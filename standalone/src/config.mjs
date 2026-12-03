export const DEFAULTS = {
  schemaVersion: 1,
  api: { baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', vision: true, maxTokens: 512, timeoutSec: 60, imageFormat: 'image_url', keyEncrypted: '' },
  persona: '你是《幸福工厂》的游戏助手。回答简短、直接、用中文。',
  hotkeys: { clipboardAsk: 'alt+v', typeAsk: 'alt+x', toggleOverlay: 'ctrl+alt+h' },
  voice: { enabled: true, backend: 'auto', voice: 'Xiaoxiao', rate: 1.0, asrModel: 'small', maxRecordSec: 60, inputDevice: '' },
  auto: { enabled: true, consent: false, intervalSec: 60, idleSec: 5, anyWindow: false, games: [], maxPerHour: 60 },
  overlay: { width: 340, height: 360 },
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

export function validateConfig(input) {
  const errors = [];
  const c = normalizeVoice(deepMerge(DEFAULTS, input));
  if (c.schemaVersion !== 1) errors.push('schemaVersion 必须为 1');
  if (!str(c.api.baseURL, 2048) || !/^https?:\/\//i.test(c.api.baseURL)) errors.push('API baseURL 无效');
  if (!str(c.api.model, 200) || !c.api.model.trim()) errors.push('模型名不能为空');
  if (!Number.isInteger(c.api.maxTokens) || !finite(c.api.maxTokens, 1, 32768)) errors.push('maxTokens 越界');
  if (!finite(c.api.timeoutSec, 5, 300)) errors.push('timeoutSec 越界');
  if (!['image_url', 'image'].includes(c.api.imageFormat)) errors.push('imageFormat 无效');
  if (typeof c.api.vision !== 'boolean') errors.push('vision 必须为布尔值');
  if (!str(c.api.keyEncrypted, 100000)) errors.push('keyEncrypted 无效');
  if (!str(c.persona, 10000)) errors.push('persona 过长');
  for (const k of ['clipboardAsk', 'typeAsk', 'toggleOverlay']) if (!str(c.hotkeys[k], 100)) errors.push(`热键 ${k} 无效`);
  if (typeof c.voice.enabled !== 'boolean') errors.push('voice.enabled 必须为布尔值');
  if (!['auto', 'sapi', 'edge'].includes(c.voice.backend)) errors.push('语音后端无效');
  if (!str(c.voice.voice, 100) || !c.voice.voice.trim()) errors.push('音色无效');
  if (![0.5, 0.8, 1.0, 1.2, 1.5, 2.0].includes(c.voice.rate)) errors.push('语速无效');
  if (!Number.isInteger(c.voice.maxRecordSec) || !finite(c.voice.maxRecordSec, 5, 300)) errors.push('录音时长越界');
  if (!str(c.voice.inputDevice, 100)) errors.push('麦克风设备标识无效');
  if (typeof c.auto.enabled !== 'boolean' || typeof c.auto.consent !== 'boolean' || typeof c.auto.anyWindow !== 'boolean') errors.push('自动发言开关类型错误');
  if (!Number.isInteger(c.auto.intervalSec) || !finite(c.auto.intervalSec, 15, 3600)) errors.push('自动发言间隔越界');
  if (!finite(c.auto.idleSec, 0, 300)) errors.push('空闲阈值越界');
  if (!Number.isInteger(c.auto.maxPerHour) || !finite(c.auto.maxPerHour, 1, 1000)) errors.push('每小时上限越界');
  if (!Array.isArray(c.auto.games) || c.auto.games.length > 100 || c.auto.games.some(x => !str(x, 200))) errors.push('窗口白名单无效');
  if (!Number.isInteger(c.overlay.width) || !finite(c.overlay.width, 240, 1200)) errors.push('小窗宽度越界');
  if (!Number.isInteger(c.overlay.height) || !finite(c.overlay.height, 180, 1200)) errors.push('小窗高度越界');
  if (!Number.isInteger(c.memory.limit) || !finite(c.memory.limit, 0, 20)) errors.push('记忆轮数越界');
  return { ok: errors.length === 0, errors, config: c };
}
