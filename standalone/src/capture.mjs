import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export class CaptureError extends Error { constructor(code, message) { super(message); this.code = code; } }

export class CaptureService {
  constructor({ root = path.resolve(here, '..'), ownPid = process.pid, logger, electron = null } = {}) {
    this.root = root; this.ownPid = ownPid; this.log = logger; this.electron = electron;
  }
  async ps(script, args = [], timeout = 15000) {
    try {
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.root, 'scripts', script), ...args], { windowsHide: true, timeout, maxBuffer: 20 * 1024 * 1024 });
      return JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
    } catch (e) { throw new CaptureError('capture-unavailable', `窗口脚本失败：${e.stderr?.toString().trim() || e.message}`); }
  }
  async meta() {
    const m = await this.ps('win-meta.ps1');
    if (!m || !Number.isSafeInteger(m.hwnd)) throw new CaptureError('capture-unavailable', '无法获取前台窗口');
    m.isOwnProcess = Number(m.pid) === this.ownPid;
    return m;
  }
  async capture(hwnd) {
    const result = await this.ps('win-capture.ps1', ['-Hwnd', String(hwnd)], 30000);
    if (!result?.ok || !result.base64 || !result.width || !result.height) throw new CaptureError('capture-unavailable', result?.error || '窗口捕获返回空数据');
    const bytes = Buffer.from(result.base64, 'base64');
    if (bytes.length < 100 || bytes.length > 12 * 1024 * 1024) throw new CaptureError('capture-unavailable', '截图大小非法');
    return { bytes, width: result.width, height: result.height, dataUrl: `data:${result.mime || 'image/jpeg'};base64,${result.base64}`, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
  }
  async assertForeground(hwnd, rect) {
    const now = await this.meta();
    const changed = Number(now.hwnd) !== Number(hwnd) || now.minimized || now.isOwnProcess || (rect && (now.rect.x !== rect.x || now.rect.y !== rect.y || now.rect.width !== rect.width || now.rect.height !== rect.height));
    if (changed) throw new CaptureError('foreground-changed', '捕获期间前台窗口已变化，已丢弃本轮画面');
    return now;
  }
  async allowedCapture({ hwnd, rect }) {
    await this.assertForeground(hwnd, rect);
    let image;
    try { image = await this.capture(hwnd); }
    catch (primaryError) {
      if (!this.electron) throw primaryError;
      image = await this.fallback(hwnd, rect);
    }
    await this.assertForeground(hwnd, rect);
    this.log?.info('capture', 'captured', { width: image.width, height: image.height, bytes: image.bytes.length, hash: image.hash });
    return image;
  }
  async fallback(hwnd, rect) {
    const { desktopCapturer, screen, nativeImage, BrowserWindow } = this.electron;
    const ownWindows = BrowserWindow ? BrowserWindow.getAllWindows().filter(w => !w.isDestroyed()) : [];
    const visibility = ownWindows.map(w => w.isVisible());
    ownWindows.forEach(w => w.hide());
    try {
      await new Promise(r => setTimeout(r, 80));
      const displays = screen.getAllDisplays();
      let best = null, area = 0;
      for (const d of displays) {
        const x = Math.max(rect.x, d.bounds.x), y = Math.max(rect.y, d.bounds.y);
        const r = Math.min(rect.x + rect.width, d.bounds.x + d.bounds.width), b = Math.min(rect.y + rect.height, d.bounds.y + d.bounds.height);
        const a = Math.max(0, r - x) * Math.max(0, b - y);
        if (a > area) { area = a; best = { d, x, y, r, b }; }
      }
      if (!best || !area) throw new CaptureError('capture-unavailable', '前台窗口不在任何显示器内');
      const scale = best.d.scaleFactor || 1;
      const physical = { width: Math.round(best.d.bounds.width * scale), height: Math.round(best.d.bounds.height * scale) };
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: physical, fetchWindowIcons: false });
      const source = sources.find(s => s.display_id === String(best.d.id)) || sources[0];
      if (!source?.thumbnail?.toPNG) throw new CaptureError('capture-unavailable', '屏幕捕获不可用');
      const full = nativeImage.createFromBuffer(source.thumbnail.toPNG());
      if (Math.abs(full.getSize().width - physical.width) > 1 || Math.abs(full.getSize().height - physical.height) > 1) throw new CaptureError('capture-unavailable', '截图物理分辨率不匹配，拒绝猜测裁剪');
      const crop = { x: Math.round((best.x - best.d.bounds.x) * scale), y: Math.round((best.y - best.d.bounds.y) * scale), width: Math.round((best.r - best.x) * scale), height: Math.round((best.b - best.y) * scale) };
      const cropped = full.crop(crop).resize({ width: Math.min(1280, crop.width), quality: 'good' });
      const bytes = cropped.toJPEG(80);
      if (!bytes.length) throw new CaptureError('capture-unavailable', '屏幕裁剪为空');
      return { bytes, width: cropped.getSize().width, height: cropped.getSize().height, dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
    } finally { ownWindows.forEach((w, i) => { if (visibility[i] && !w.isDestroyed()) w.show(); }); }
  }
}
