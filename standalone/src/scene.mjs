// 场景识别：只用「进程名 + 窗口标题」两个本地信息，判断主人此刻大概在干什么。
//
// 目的不是精确分类，而是给模型一句人话上下文——模型看到「她正在看视频」
// 就不会把 B 站画面上的人当成游戏角色去讲攻略。
// 判断全部在本地做完，标题只截断后随请求发出，不落盘。

const GAME_EXE = [
  'factorygame', 'satisfactory', 'league of legends', 'slay the spire', 'sts2',
  'genshinimpact', 'starrail', 'yuanshen', 'cs2', 'valorant', 'dota2', 'overwatch',
  'pubg', 'minecraft', 'terraria', 'palworld', 'eldenring', 'dark souls',
  'stellaris', 'factorio', 'dyson sphere', 'anno', 'civilization',
];

const VIDEO_HINT = ['哔哩哔哩', 'bilibili', 'b站', 'youtube', '腾讯视频', '爱奇艺', '优酷', 'netflix',
  '芒果tv', 'netflix', '抖音', 'douyin', 'twitch', '西瓜视频', '网易云音乐', 'qq音乐', 'spotify'];

const MEETING_EXE = ['teams', 'zoom', 'wemeet', 'dingtalk', 'feishu', 'lark', 'wechat', 'weixin', 'qq'];
const CODE_EXE = ['code', 'cursor', 'devenv', 'pycharm', 'idea', 'webstorm', 'sublime', 'notepad++',
  'windowsterminal', 'powershell', 'cmd', 'wt', 'vim', 'emacs', 'rider', 'goland', 'clion'];
const DOC_EXE = ['winword', 'excel', 'powerpnt', 'wps', 'et', 'wpp', 'acrobat', 'acrord32',
  'notepad', 'onenote', 'typora', 'obsidian', 'siyuan'];
const BROWSER_EXE = ['chrome', 'msedge', 'firefox', 'brave', 'opera', 'arc', '360se', 'qqbrowser', 'sogouexplorer'];

const has = (hay, words) => words.some(w => hay.includes(w));

/**
 * @param {string} processName 前台进程名，可能带 .exe
 * @param {string} title 前台窗口标题
 * @returns {{key:string,label:string}} 场景键与中文描述
 */
export function sceneOf(processName = '', title = '') {
  const proc = String(processName || '').toLowerCase().replace(/\.exe$/, '');
  const text = String(title || '').toLowerCase();
  const all = `${proc} ${text}`;

  if (has(proc, GAME_EXE)) return { key: 'game', label: '在打游戏' };
  // 视频优先于浏览器：B 站/奈飞都在浏览器里，但「在看视频」比「在上网」有用得多。
  if (has(text, VIDEO_HINT)) return { key: 'video', label: '在看视频或听音频' };
  if (has(proc, MEETING_EXE) && !has(text, VIDEO_HINT)) return { key: 'meeting', label: '在聊天或开会' };
  if (has(proc, CODE_EXE)) return { key: 'code', label: '在写代码或敲命令' };
  if (has(proc, DOC_EXE)) return { key: 'doc', label: '在写文档或看资料' };
  if (has(proc, BROWSER_EXE)) return { key: 'web', label: '在上网浏览' };
  if (!proc) return { key: 'other', label: '在用电脑' };
  return { key: 'other', label: '在用电脑' };
}

/** 窗口标题里常有「文件名 - 程序名」这类尾巴，截断后只留最有信息量的前段。 */
export function trimTitle(title = '', max = 60) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}
