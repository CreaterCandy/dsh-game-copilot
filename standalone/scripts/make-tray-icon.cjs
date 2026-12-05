// 生成托盘图标：暖橙圆角底 + 两只眼睛（呼应「她看得见屏幕」）。
// 用 Electron 的离屏窗口渲染 canvas，再 capturePage 导出 PNG，避免引入图像库。
//
//   electron scripts/make-tray-icon.cjs
//
// 产物：assets/tray.png（64）、assets/tray-32.png、assets/tray-16.png
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const html = `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;background:transparent;overflow:hidden}canvas{display:block}</style>
<canvas id="c" width="64" height="64"></canvas>
<script>
const c = document.getElementById('c').getContext('2d');
const x = 3, y = 3, w = 58, h = 58, r = 18;
c.beginPath();
c.moveTo(x + r, y);
c.arcTo(x + w, y, x + w, y + h, r);
c.arcTo(x + w, y + h, x, y + h, r);
c.arcTo(x, y + h, x, y, r);
c.arcTo(x, y, x + w, y, r);
c.closePath();
c.fillStyle = '#E8734A';
c.fill();
// 两只眼睛：白色椭圆 + 深色瞳孔，小尺寸下靠「两个亮点」保持辨识度
c.fillStyle = '#FFFFFF';
c.beginPath(); c.ellipse(22, 27, 7.5, 8.5, 0, 0, Math.PI * 2); c.fill();
c.beginPath(); c.ellipse(42, 27, 7.5, 8.5, 0, 0, Math.PI * 2); c.fill();
c.fillStyle = '#3A2A22';
c.beginPath(); c.arc(23, 28, 3.6, 0, Math.PI * 2); c.fill();
c.beginPath(); c.arc(41, 28, 3.6, 0, Math.PI * 2); c.fill();
</script>`;

app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tray-icon-'));
  const win = new BrowserWindow({
    width: 64, height: 64, show: false, transparent: true, frame: false,
    webPreferences: { offscreen: true },
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(r => setTimeout(r, 400));
  const img = await win.webContents.capturePage();
  const out = path.join(process.cwd(), 'assets');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'tray.png'), img.toPNG());
  for (const size of [32, 16]) {
    const small = nativeImage.createFromBuffer(img.toPNG()).resize({ width: size, height: size, quality: 'best' });
    fs.writeFileSync(path.join(out, `tray-${size}.png`), small.toPNG());
  }
  console.log('已生成:', fs.readdirSync(out).join(', '));
  win.destroy();
  app.quit();
});
