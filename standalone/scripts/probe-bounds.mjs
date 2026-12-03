/**
 * 探测小窗尺寸的幂等性（开发用）。
 * 用法：electron scripts/probe-bounds.mjs
 *
 * 关键问题：DPI 缩放下 setBounds(width) 得到的实际尺寸可能比请求值大 1px。
 * 如果「设成实际值 → 实际值又变了」，那保存配置就会每次重启漂移 1px，必须按请求值存。
 */
import { app, BrowserWindow } from 'electron';

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 340, height: 360, transparent: true, frame: false, resizable: false, show: false });
  const probe = (w, h) => {
    win.setBounds({ x: 50, y: 50, width: w, height: h });
    const b = win.getBounds();
    return { req: [w, h], actual: [b.width, b.height], delta: [b.width - w, b.height - h] };
  };
  console.log('--- 一次设定 ---');
  for (const [w, h] of [[306, 324], [510, 540], [240, 254], [680, 720], [1000, 1059]]) {
    console.log(JSON.stringify(probe(w, h)));
  }
  console.log('--- 设定成上一步的实际值，看是否漂移（幂等性）---');
  for (const [w, h] of [[307, 325], [511, 541], [241, 255], [681, 721], [1001, 1060]]) {
    console.log(JSON.stringify(probe(w, h)));
  }
  console.log('--- 再设回原始请求值，看能否回到同一实际值（稳定性）---');
  for (const [w, h] of [[306, 324], [510, 540], [240, 254], [680, 720], [1000, 1059]]) {
    console.log(JSON.stringify(probe(w, h)));
  }
  console.log('--- 渲染层实际视口 ---');
  win.setBounds({ x: 50, y: 50, width: 510, height: 540 });
  const b = win.getBounds(), c = win.getContentBounds();
  console.log(JSON.stringify({ bounds: [b.width, b.height], content: [c.width, c.height] }));
  app.quit();
});
