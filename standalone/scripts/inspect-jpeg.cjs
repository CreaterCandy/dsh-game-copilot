// 用 Electron 主进程的 nativeImage 解码一张 JPEG，统计「洋红色」像素占比。
// 单独用 electron 跑（node 里没有 nativeImage）：
//   electron scripts/inspect-jpeg.cjs <图片路径>
// 输出一行 JSON：{ width, height, magenta, total, ratio }
//
// 用途：验证 setContentProtection 是否真的把桌宠挡在截图之外——
// 我们先把小窗涂成纯洋红（#FF00FF），桌面几乎不可能自然出现这种颜色，
// 截图里若还剩洋红，说明保护没生效。
const { app, nativeImage } = require('electron');

const file = process.argv[process.argv.length - 1];
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) throw new Error('图片解码为空');
    const { width, height } = img.getSize();
    const buf = img.toBitmap(); // BGRA
    let magenta = 0;
    for (let i = 0; i + 3 < buf.length; i += 4) {
      const b = buf[i], g = buf[i + 1], r = buf[i + 2];
      // JPEG 有压缩噪声，阈值放宽：红蓝高、绿低
      if (r > 180 && b > 180 && g < 100) magenta++;
    }
    console.log(JSON.stringify({ width, height, magenta, total: width * height, ratio: +(magenta / (width * height)).toFixed(5) }));
  } catch (e) {
    console.log(JSON.stringify({ error: e.message }));
  } finally {
    app.quit();
  }
});
