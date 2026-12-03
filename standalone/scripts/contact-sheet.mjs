/**
 * 动画接触印相（开发用）。
 *
 * 用法：electron scripts/contact-sheet.mjs [输出文件]
 * 把每段动画按时间点铺成一张大图，并在「整体包围盒顶」和「实心头顶」两条线上打标记，
 * 用来肉眼确认头顶判定是否合理（差别大说明上面有呆毛/音符/抬手等细高元素）。
 */
import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const animDir = path.join(here, '..', 'ui', 'overlay', 'animations');
const output = process.argv[2] || path.join(here, '..', 'tmp', 'contact-sheet.png');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1200, height: 900, show: false, webPreferences: { offscreen: true } });
  await win.loadFile(path.join(here, '_contact-sheet.html'));
  try {
    const base = pathToFileURL(animDir + path.sep).href;
    const files = fs.readdirSync(animDir).filter(f => f.toLowerCase().endsWith('.webm')).sort();
    const png = await win.webContents.executeJavaScript(
      `buildSheet(${JSON.stringify(files)}, ${JSON.stringify(base)})`, true);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, Buffer.from(png.split(',')[1], 'base64'));
    console.log('接触印相已保存：' + output);
  } catch (e) {
    console.error('生成失败：', e.message);
    process.exitCode = 1;
  }
  app.quit();
});
