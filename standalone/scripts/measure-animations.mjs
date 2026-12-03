/**
 * 测量每段桌宠动画里「真正有像素」的角色包围盒。
 *
 * 用法：electron scripts/measure-animations.mjs
 * 输出 JSON 到 stdout（可直接粘回 ui/overlay/overlay.js 的 PET_BOX 表）。
 *
 * 为什么要量：WebM 四周有大量透明留白，按整帧排布气泡/状态标签会离人物很远。
 */
import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const animDir = path.join(here, '..', 'ui', 'overlay', 'animations');

app.whenReady().then(async () => {
  const files = fs.readdirSync(animDir).filter(f => f.toLowerCase().endsWith('.webm')).sort();
  const win = new BrowserWindow({ width: 900, height: 700, show: false, webPreferences: { offscreen: true } });
  await win.loadFile(path.join(here, '_measure-animations.html'));
  try {
    const base = pathToFileURL(animDir + path.sep).href;
    const results = await win.webContents.executeJavaScript(
      `measureAnimations(${JSON.stringify(files)}, ${JSON.stringify(base)})`, true);
    console.log(JSON.stringify(results, null, 2));
  } catch (e) {
    console.error('测量失败：', e.message);
    process.exitCode = 1;
  }
  app.quit();
});
