// config-store.mjs —— 用户改过的配置落盘，重启后还记得。
//
// 为什么不用"直接改 cordis.patch.yml"：那是插件行配置（属于代码/组合层，改了要重启；
// 而且用户手写的注释会被覆盖）。设置页的改动进这里，启动时读回来叠在行配置之上：
//   patch 行 config（基础） ← config.json（用户覆盖）
// 这样"设置页改的"和"手写 patch 改的"各归各位，互不破坏。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const HOME = process.env.DSH_HOME || path.join(homedir(), '.dsh');
const CONFIG_FILE = path.join(HOME, 'dsh-game-copilot.json');
// 兼容早期版本：改名前的配置在旧文件里，新文件不存在时继续读它，不丢用户设置。
const LEGACY_CONFIG_FILE = path.join(HOME, 'dsh-game-pet.json');

function readJsonFile(file) {
  try {
    // 去掉 BOM：用户可能用记事本/PowerShell 编辑过这个文件，
    // 带 BOM 的 JSON.parse 会直接抛（踩过：PowerShell 的 utf8 编码会加 BOM）。
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 读用户覆盖（没有/坏了都返回空对象，绝不抛）。 */
export function readUserConfig() {
  if (existsSync(CONFIG_FILE)) return readJsonFile(CONFIG_FILE);
  return existsSync(LEGACY_CONFIG_FILE) ? readJsonFile(LEGACY_CONFIG_FILE) : {};
}

/** 写用户覆盖（整包写入；始终写新文件；失败只返回 false，不抛）。 */
export function writeUserConfig(patch) {
  try {
    mkdirSync(HOME, { recursive: true });
    const merged = { ...readUserConfig(), ...(patch && typeof patch === 'object' ? patch : {}) };
    // 只要这次写的 patch 里带了 enabled，就说明用户自己表过态（设置页开关）。
    // 记一笔 autoOptIn，默认值迁移以后就不再动他——不能把"用户要开"又给关回去。
    if (Object.prototype.hasOwnProperty.call(patch ?? {}, 'enabled')) merged.autoOptIn = true;
    // 同理：这次写带了 tts，说明用户在设置页动过语音（含倍速），
    // 旧版"1.2 倍速"的出厂默认以后不再纠正他。
    if (Object.prototype.hasOwnProperty.call(patch ?? {}, 'tts')) merged.autoRateOptIn = true;
    // 设置页每次保存都会带 hotkeys（含 5 个启用勾选），
    // 所以有这个标记就说明热键是用户自己定过的，默认键位迁移不许翻回去。
    if (Object.prototype.hasOwnProperty.call(patch ?? {}, 'hotkeys')) merged.hotkeyOptIn = true;
    writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 一次性迁移：把旧版"默认开着"的自动开口改成默认关闭。
 *
 * 旧版（含上游 dsh-game-pet 和 v1.0.1）DEFAULTS.enabled = true，而设置页那张卡
 * 一直标着"默认关"、示例配置也照样写 enabled:true——结果用户从没点过开关，
 * 一装好就每 45 秒自动截屏调模型说话。这里只纠正一次：
 *   存盘配置里 enabled 为 true、且没有 autoOptIn 标记 = 从没表过态，按新默认关掉；
 *   有 autoOptIn 标记（用户在设置页点过）= 他的选择，一律不动。
 * 返回 true 表示这次真改了，调用方据此写一行日志让用户知道为什么变了。
 */
export function migrateAutoSpeakOff() {
  const stored = readUserConfig();
  if (stored.autoOptIn) return false;
  if (stored.enabled !== true) return false;
  return writeUserConfig({ enabled: false });
}

/**
 * 一次性迁移：旧版出厂语速是 1.2 倍（SAPI speed=1 / Edge rate=+20%）。
 *
 * 设置页却把它叫"档位"，用户看到 1 以为是 1 倍速，实测念得偏快。新版改成
 * 倍速语义、默认 1.0 倍（speed=0 / edgeRate=+0%）。这里只纠正"从没表过态"的旧默认：
 *   存盘 tts.speed 正好是 1、且没有 autoRateOptIn 标记 → 改成 0；
 *   用户自己调过（有标记，或值不是 1）→ 一律不动，别把他选的 1.2 倍给改回去。
 * 返回 true 表示这次真改了，调用方据此写一行日志。
 */
export function migrateTtsSpeedDefault() {
  const stored = readUserConfig();
  const tts = stored.tts;
  if (!tts || typeof tts !== 'object') return false;
  if (stored.autoRateOptIn) return false;
  if (tts.speed !== 1) return false;
  return writeUserConfig({
    tts: { ...tts, speed: 0, edgeRate: tts.edgeRate ?? '+0%' },
  });
}

/**
 * 一次性迁移：旧默认热键 ctrl+alt+w/t 撞微信隐藏窗口、QQ 闪传，
 * 新默认改成 alt+v（剪贴板问答）/ alt+y（打字提问）/ ctrl+alt+shift+x（退出）。
 *
 * 只纠正"仍等于旧默认值、且用户从没在设置页保存过热键"的项：
 *   - 有 hotkeyOptIn 标记（设置页保存过）→ 一律不动，哪怕值正好是旧默认；
 *   - 用户自己录成别的值 → 不动；
 *   - 问画面 / 显隐小窗没变 → 不动。
 * 返回 true 表示这次真改了，调用方据此写一行日志。
 */
export function migrateHotkeyDefaults() {
  const stored = readUserConfig();
  if (stored.hotkeyOptIn) return false;
  const hk = stored.hotkeys;
  if (!hk || typeof hk !== 'object') return false;

  const changes = {
    speakClipboard: ['ctrl+alt+w', 'alt+v'],
    typeQuestion: ['ctrl+alt+t', 'alt+y'],
    exit: ['ctrl+alt+shift+q', 'ctrl+alt+shift+x'],
  };
  const compact = (s) => typeof s === 'string' ? s.replace(/\s/g, '').toLowerCase() : '';
  const extra = hk.extra && typeof hk.extra === 'object' ? hk.extra : null;
  let next = null;

  if (extra) {
    // 配置样例与新版设置页都是嵌套写法：{ name: { enabled, key } }
    for (const [name, [oldKey, newKey]] of Object.entries(changes)) {
      const item = extra[name];
      if (!item || typeof item !== 'object') continue;
      if (compact(item.key) !== oldKey) continue;
      next = next || { ...hk, extra: { ...extra } };
      next.extra[name] = { ...item, key: newKey };
    }
  } else {
    // 极早期扁平写法：{ name: 'ctrl+alt+w' }，逐项改字符串即可
    for (const [name, [oldKey, newKey]] of Object.entries(changes)) {
      if (compact(hk[name]) !== oldKey) continue;
      next = next || { ...hk };
      next[name] = newKey;
    }
  }
  if (!next) return false;
  // 必须包一层 hotkeys 写盘：writeUserConfig 是把 patch 合到用户配置顶层，
  // 直接传 next 会把 ptt/extra 摊到顶层。带 hotkeys 还会打上 hotkeyOptIn，
  // 保证迁移只跑一次。
  return writeUserConfig({ hotkeys: next });
}

export { CONFIG_FILE };
