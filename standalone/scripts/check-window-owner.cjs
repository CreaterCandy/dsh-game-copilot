// 诊断工具：Electron BrowserWindow 的原生 HWND 到底归谁？
//
// 这不是好奇心，是硬需求：capture.mjs 用「前台窗口 pid === Electron 主进程 pid」
// 来判断「焦点是不是在助理自己身上」。如果 HWND 归渲染进程，这个判定就永远失效，
// 语音问答就会在「焦点其实在游戏里」的情况下误判成「焦点在助理自己」→ 拒绝截图 →
// 模型回答「我看不到你的屏幕」。
//
// 实测结论（Electron 33 / Windows 11）：HWND 归【主进程】。
//
// 用法：npx electron scripts/check-window-owner.cjs
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PY = path.join(process.env.LOCALAPPDATA || '', 'GamePetCopilot', 'runtime', 'venv', 'Scripts', 'pythonw.exe');
const FG = path.join(ROOT, 'runtime', 'fg_query.py');

function fg() {
  try {
    return JSON.parse(String(execFileSync(PY, [FG], { encoding: 'utf8' })).trim());
  } catch (e) {
    return { error: e.message };
  }
}

app.whenReady().then(async () => {
  console.log('主进程 pid =', process.pid);
  const win = new BrowserWindow({ width: 320, height: 220, show: false });
  await win.loadURL('data:text/html,<h1>probe</h1>');
  win.show();
  win.focus();
  await new Promise(r => setTimeout(r, 1200));

  const handle = win.getNativeWindowHandle();
  const hwnd = handle && handle.length
    ? Number(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0))
    : 0;
  const rendererPid = win.webContents.getOSProcessId();
  const m = fg();

  console.log('BrowserWindow native handle  hwnd =', hwnd);
  console.log('渲染进程 pid                   =', rendererPid);
  console.log('前台窗口                       =', JSON.stringify(m));
  console.log('');
  console.log('前台 pid === 主进程 pid ?      ', m.pid === process.pid);
  console.log('前台 hwnd === 窗口 native ?     ', Number(m.hwnd) === hwnd);
  console.log('');
  console.log(m.pid === process.pid
    ? '结论：HWND 归主进程 → 「pid === 主进程 pid」这个判定是可靠的。'
    : '结论：HWND 归渲染进程 → 必须改用 native handle 比对，pid 判定不可靠！');

  win.destroy();
  app.quit();
});
