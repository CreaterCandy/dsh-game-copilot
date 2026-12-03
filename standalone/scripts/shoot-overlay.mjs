/**
 * 小窗渲染核对（开发用）。
 *
 * 用法：electron scripts/shoot-overlay.mjs [宽度] [高度] [输出文件]
 * 加载真实小窗页面，依次切换各段动画，注入假状态（气泡 + 状态标签），
 * 打印几何数据并截图，用来核对气泡/状态标签与角色的相对位置。
 */
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const width = Number(process.argv[2]) || 340;
const height = Number(process.argv[3]) || 360;
const output = process.argv[4] || path.join(root, 'tmp', 'overlay-shot.png');
const only = process.argv[5] || '';

const ANIMS = [
  '待机呼吸休闲', '工作状态-思考冒泡', '工作状态-雀跃庆祝', '被吓一跳',
  '东张西望', '悠闲哼歌', '点击回应-开心跃动', '工作状态-原地踱步张望',
];

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width, height, show: false, transparent: true, frame: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
      preload: path.join(root, 'ui', 'overlay', 'preload.cjs') },
  });
  ipcMain.handle('state:get', () => ({ askStatus: 'idle', voiceStatus: 'speaking', bubble: '这是一段用于核对布局的回答文字', bubbleKind: 'answer' }));
  ipcMain.handle('overlay:get-bounds', () => ({ x: 0, y: 0, width, height }));
  ipcMain.handle('overlay:set-hit-rects', () => ({}));
  await win.loadFile(path.join(root, 'ui', 'overlay', 'overlay.html'));
  // 给透明窗口垫一层底色，截图里才看得清气泡与人物的关系
  await win.webContents.executeJavaScript("document.documentElement.style.background='#8aa2b8';document.body.style.background='#8aa2b8';");
  await new Promise(r => setTimeout(r, 1200));

  const list = only ? [only] : ANIMS;
  for (const anim of list) {
    await win.webContents.executeJavaScript(`loadAnimation(${JSON.stringify(anim)})`);
    await new Promise(r => setTimeout(r, 900));
    await win.webContents.executeJavaScript('layoutPet(); layoutOverlays();');
    const geo = await win.webContents.executeJavaScript(`(() => {
      const badge = document.getElementById('status').getBoundingClientRect();
      const bubble = document.getElementById('bubble').getBoundingClientRect();
      const pet = document.getElementById('pet').getBoundingClientRect();
      const video = document.getElementById('video');
      const vr = video.getBoundingClientRect();
      const a = petAnchor();
      return JSON.stringify({
        anim: currentAnimation,
        anchorTop: a ? Math.round(a.top) : null,
        anchorCenter: a ? Math.round(a.center) : null,
        badgeBottom: Math.round(badge.bottom),
        badgeTop: Math.round(badge.top),
        badgeLeft: Math.round(badge.left),
        badgeW: Math.round(badge.width),
        bubbleTop: Math.round(bubble.top),
        gap: a ? Math.round(badge.top - a.top) : null,
        winW: window.innerWidth, winH: window.innerHeight,
        petBoxW: Math.round(pet.width),
        videoW: Math.round(vr.width),
        // 角色实际渲染宽度 = 裁剪区宽度（PET_FRAME 比例）× 视频渲染宽度
        petRenderW: Math.round((0.7625 - 0.1906) * vr.width),
        petRatio: +((0.7625 - 0.1906) * vr.width / window.innerWidth).toFixed(4),
        label: document.getElementById('status').textContent,
      });
    })()`);
    console.log(geo);
  }
  const image = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image.toPNG());
  console.log('截图已保存：' + output + ` (${width}x${height})`);
  app.quit();
});
