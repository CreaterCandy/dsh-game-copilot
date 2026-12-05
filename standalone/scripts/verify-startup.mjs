/**
 * 验证「设置页只在第一次启动时弹出」。
 *
 * 两个场景各起一次隔离实例：
 *   A. 空数据目录（还没有 config.json）→ 设置页必须弹出来，否则用户不知道要填 Key；
 *   B. 已有 config.json 且 ui.showSettingsOnStart=false → 只留小窗和托盘，不弹设置页。
 *
 * 判定靠窗口标题是否可见（Python ctypes 枚举），不依赖渲染层。
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

const PROBE = `
import ctypes, json, sys
from ctypes import wintypes
u = ctypes.windll.user32
target = int(sys.argv[1])
CB = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
found = []
def cb(h, l):
    pid = wintypes.DWORD()
    u.GetWindowThreadProcessId(h, ctypes.byref(pid))
    if pid.value != target: return True
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    if b.value and ('Game Pet' in b.value or 'electron' in b.value.lower()):
        found.append({'title': b.value, 'visible': bool(u.IsWindowVisible(h)), 'pid': pid.value})
    return True
u.EnumWindows(CB(cb), 0)
print(json.dumps(found))
`;
function windows(pid) {
  try { return JSON.parse(execFileSync('python', ['-c', PROBE, String(pid)], { encoding: 'utf8' })); }
  catch { return []; }
}
function settingsVisible(list) {
  return list.some(w => w.title.includes('Game Pet Copilot 设置') && w.visible);
}

let pass = 0, fail = 0;
const verdict = (name, ok, detail = '') => {
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? '  — ' + detail : ''}`);
  ok ? pass++ : fail++;
};

async function runCase(label, prepare, port) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-start-${label}-`));
  const local = path.join(data, 'Local');
  fs.mkdirSync(local, { recursive: true });
  const cfgDir = path.join(data, 'GamePetCopilot');
  fs.mkdirSync(cfgDir, { recursive: true });
  prepare(cfgDir);

  const env = { ...process.env, APPDATA: data, LOCALAPPDATA: local };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, ['.', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(data, 'ud')}`],
    { cwd: ROOT, windowsHide: true, stdio: 'ignore', env });
  await sleep(9000);
  const list = windows(child.pid);
  if (process.env.DEBUG_START) console.log(`  [debug] 主进程 pid=${child.pid}，可见窗口：`, JSON.stringify(list));
  const visible = settingsVisible(list);
  try { child.kill(); } catch {}
  await sleep(1200);
  return visible;
}

const realCfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), 'AppData', 'Roaming', 'GamePetCopilot', 'config.json'), 'utf8'));
const readyCfg = structuredClone(realCfg);
readyCfg.ui = { showSettingsOnStart: false };
// 自动发言关掉，免得测试期间真的截屏/请求
readyCfg.auto = { ...readyCfg.auto, enabled: false };

const firstRun = await runCase('fresh', () => {}, 9371);
verdict('第一次启动（无配置）弹出设置页', firstRun === true, `visible=${firstRun}`);

const notFirst = await runCase('ready', dir => {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(readyCfg, null, 2));
}, 9373);
verdict('已有配置且未勾选时不弹设置页', notFirst === false, `visible=${notFirst}`);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
