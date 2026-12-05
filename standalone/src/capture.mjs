import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
export class CaptureError extends Error { constructor(code, message) { super(message); this.code = code; } }

export class CaptureService {
  constructor({ root = path.resolve(here, '..'), ownPid = process.pid, logger, electron = null, python = null } = {}) {
    this.root = root; this.ownPid = ownPid; this.log = logger; this.electron = electron; this.python = python;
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
  /**
   * 轻量前台查询：只要句柄 / 进程 / 位置 / 标题。
   * win-meta.ps1 要 1.4 秒以上（UIAutomation + CIM 祖先遍历），
   * 抢焦点这种关键路径上等不起，这里走 Python ctypes（约 200ms），
   * 没有 Python 时退回同样跳过重活的 win-fg.ps1（约 700ms）。
   *
   * 会把自己的进程 id 传给 fg_query.py，让它顺带报一个
   * 「Z 序里最近的外部窗口」：助理自己的窗口抢到焦点之后，
   * 只有它能救回「用户真正在看的那一个窗口」。
   */
  async fgMeta() {
    if (this.python) {
      try {
        const args = [path.join(this.root, 'runtime', 'fg_query.py')];
        if (this.ownPid) args.push(String(this.ownPid));
        const { stdout } = await run(this.python, args, { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 });
        const m = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
        if (m && m.ok !== false && Number.isSafeInteger(Number(m.hwnd))) return this._normalizeFg(m);
      } catch (e) { this.log?.warn('capture', 'fg_query_failed', { error: e.message }); }
    }
    const m = await this.ps('win-fg.ps1');
    if (!m || !Number.isSafeInteger(Number(m.hwnd))) throw new CaptureError('capture-unavailable', '无法获取前台窗口');
    return this._normalizeFg(m);
  }
  /**
   * 这个前台窗口是不是助理自己的？
   *
   * 实测（Electron 33）：BrowserWindow 的原生 HWND 归属【主进程】，
   * 渲染进程只是把合成好的帧发给主进程。所以 pid === 主进程 pid 就够了，
   * 但这里再叠一层原生句柄比对，防止个别版本把窗口挂到别的进程上。
   */
  _isOwnWindow(m) {
    if (Number(m.pid) === Number(this.ownPid)) return true;
    const BrowserWindow = this.electron?.BrowserWindow;
    if (!BrowserWindow) return false;
    try {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w || w.isDestroyed()) continue;
        try {
          const handle = w.getNativeWindowHandle?.();
          if (handle && handle.length) {
            const hwnd = Number(handle.length >= 8 ? handle.readBigUInt64LE(0) : handle.readUInt32LE(0));
            if (hwnd && hwnd === Number(m.hwnd)) return true;
          }
          const osPid = w.webContents?.getOSProcessId?.();
          if (osPid && Number(osPid) === Number(m.pid)) return true;
        } catch { /* 单个窗口取不到就跳过 */ }
      }
    } catch { /* ignore */ }
    return false;
  }
  _normalizeFg(m) {
    m.hwnd = Number(m.hwnd); m.pid = Number(m.pid);
    m.rect = { x: Number(m.rect?.x || 0), y: Number(m.rect?.y || 0), width: Number(m.rect?.width || 0), height: Number(m.rect?.height || 0) };
    m.minimized = !!m.minimized;
    m.isOwnProcess = this._isOwnWindow(m);
    // 记住最近一次「不是自己」的前台窗口：小窗抢焦点之后，
    // 还能退回到这个窗口去补拍画面。
    if (!m.isOwnProcess) this._lastForeignMeta = { ...m };
    // 前台被助理自己占了也不丢线索：fg_query 会顺带报一个
    // 「Z 序里最近的外部窗口」，那才是用户真正在看的那个。
    if (m.recent && Number.isSafeInteger(Number(m.recent.hwnd))) {
      const r = m.recent;
      this._lastForeignMeta = {
        hwnd: Number(r.hwnd), pid: Number(r.pid), title: String(r.title || ''),
        rect: { x: Number(r.rect?.x || 0), y: Number(r.rect?.y || 0), width: Number(r.rect?.width || 0), height: Number(r.rect?.height || 0) },
        minimized: !!r.minimized, isOwnProcess: false,
      };
    }
    return m;
  }
  lastForeignMeta() { return this._lastForeignMeta || null; }
  async capture(hwnd) {
    const result = await this.ps('win-capture.ps1', ['-Hwnd', String(hwnd)], 30000);
    if (!result?.ok || !result.base64 || !result.width || !result.height) throw new CaptureError('capture-unavailable', result?.error || '窗口捕获返回空数据');
    const bytes = Buffer.from(result.base64, 'base64');
    if (bytes.length < 100 || bytes.length > 12 * 1024 * 1024) throw new CaptureError('capture-unavailable', '截图大小非法');
    return { bytes, width: result.width, height: result.height, dataUrl: `data:${result.mime || 'image/jpeg'};base64,${result.base64}`, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
  }
  /** PrintWindow 对 DirectX/Vulkan 游戏经常只返回黑屏，这里识别出来好退回桌面裁剪。 */
  looksBlank(bytes) {
    try {
      const { nativeImage } = this.electron || {};
      if (!nativeImage) return false;
      const image = nativeImage.createFromBuffer(bytes);
      const size = image.getSize();
      if (!size.width || !size.height) return true;
      const bitmap = image.toBitmap();
      if (!bitmap || !bitmap.length) return true;
      const step = Math.max(4, Math.floor((size.width * size.height) / 3000) * 4);
      let total = 0, count = 0;
      for (let i = 0; i + 2 < bitmap.length; i += step) { total += bitmap[i] + bitmap[i + 1] + bitmap[i + 2]; count += 3; }
      return count > 0 && (total / count) < 10;
    } catch { return false; }
  }
  async assertForeground(hwnd, rect) {
    const now = await this.fgMeta();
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
    if (this.looksBlank(image.bytes) && this.electron) image = await this.fallback(hwnd, rect);
    await this.assertForeground(hwnd, rect);
    this.log?.info('capture', 'captured', { width: image.width, height: image.height, bytes: image.bytes.length, hash: image.hash });
    return image;
  }
  /**
   * 抢焦点之前先把目标窗口画面抓下来。
   * 小窗一旦拿到焦点，前台窗口就变成它自己，事后再查就只剩自己。
   *
   * requireForeground=false 时不校验「目标是否还在前台」：
   * 补救路径上目标可能是已经退到后台的那个窗口，这时候再用
   * assertForeground 断言必然失败（前台已经是助理自己了），
   * 于是永远拿不到画面——这正是「语音问答看不到屏幕」的第二层原因。
   */
  async prefetchForeground(meta = null, { requireForeground = true } = {}) {
    const m = meta || await this.fgMeta();
    if (!m || m.isOwnProcess || m.minimized) return null;
    if (!m.rect?.width || !m.rect?.height) return null;
    if (requireForeground) await this.assertForeground(m.hwnd, m.rect);
    let image;
    try { image = await this.capture(m.hwnd); }
    catch (primaryError) {
      if (!this.electron) throw primaryError;
      image = await this.fallback(m.hwnd, m.rect, { keepFocus: true });
    }
    if (this.looksBlank(image.bytes) && this.electron) image = await this.fallback(m.hwnd, m.rect, { keepFocus: true });
    this.log?.info('capture', 'prefetched', { width: image.width, height: image.height, bytes: image.bytes.length, hash: image.hash });
    return image;
  }
  /**
   * 抓主显示器整屏（老大 12-04 选的范围）。
   *
   * 和「抓前台单个窗口」的本质区别：整屏不挑窗口、不查前台，
   * 屏幕上同时开着几个窗口就都能看到（命令行 + 设置页 + 游戏）。
   * 助理自己的窗口要临时藏掉，否则截图里全是设置页/小窗自己。
   * 打字提问时小窗输入框正在收键盘，用「临时全透明」代替 hide() 保住焦点。
   */
  async screenShot({ keepFocus = false } = {}) {
    const { desktopCapturer, screen, nativeImage, BrowserWindow } = this.electron || {};
    if (!desktopCapturer || !screen || !nativeImage) throw new CaptureError('capture-unavailable', '整屏捕获需要 Electron 桌面环境');
    const ownWindows = BrowserWindow ? BrowserWindow.getAllWindows().filter(w => !w.isDestroyed()) : [];
    const visibility = ownWindows.map(w => w.isVisible());
    // 藏窗口这件事本身就带副作用，分两种做法：
    //
    //  · 常驻小窗（桌宠）必须用「全透明」。它一直显示在桌面上，一旦 hide()
    //    再 show()，Windows 会把这次可见性变化当成「应用有动静」——
    //    任务栏图标闪一下，用户看到的就是「过一会儿闪一下，像有新消息」。
    //    这是自动发言每轮截屏时都会发生的事，所以闪得有节奏。
    //    setOpacity 不改变可见性、不碰焦点，DWM 也不会报火灾。
    //
    //  · 设置窗口是用户偶尔打开的，hide() 一下无所谓；它没有常驻的视觉存在，
    //    也不会因为隐藏而让人以为出了什么事。
    const dimByOpacity = w => {
      try { w.setOpacity(0); return true; } catch { return false; }
    };
    const dims = [];
    const dim = w => {
      // 已经由系统排除在捕获之外（SetWindowDisplayAffinity）的窗口一律不动：
      // 它本来就不会出现在截图里，再设透明只会让用户看见「闪一下」。
      if (w.__protected) { dims.push('protected'); return; }
      // 默认**不动任何窗口**。老大的原话是「小宠有眼睛，应该看到整个屏幕」——
      // 屏幕上有设置页，那就是真实画面的一部分。以前为了「别让模型看到设置页」
      // 去 hide() 所有窗口，反而让用户看到界面闪一下，代价大于收益。
      // 只有明确标记 __dimForCapture 的窗口才会被藏（留给以后确实需要的场景）。
      if (!w.__dimForCapture) return;
      if (dimByOpacity(w)) { dims.push('opacity'); return; }
      try { w.hide(); w.__dimmedByHide = true; dims.push('hide'); } catch { /* ignore */ }
    };
    const restore = (w, i) => {
      // 没动过的窗口别去碰它：设一次 opacity=1 也是可见性变化，会闪。
      if (w.isDestroyed() || w.__protected || !w.__dimForCapture) return;
      try { w.setOpacity(1); } catch { /* ignore */ }
      if (w.__dimmedByHide) {
        delete w.__dimmedByHide;
        if (visibility[i]) w.show();
      }
    };
    ownWindows.forEach(dim);
    try {
      // 透明是逐帧合成的，给 DWM 多留一点时间；80ms 在某些机器上会截到半透明残影。
      await new Promise(r => setTimeout(r, keepFocus ? 140 : 100));
      const d = screen.getPrimaryDisplay();
      const scale = d.scaleFactor || 1;
      const physical = { width: Math.round(d.bounds.width * scale), height: Math.round(d.bounds.height * scale) };
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: physical, fetchWindowIcons: false });
      const source = sources.find(s => s.display_id === String(d.id)) || sources[0];
      if (!source?.thumbnail?.toPNG) throw new CaptureError('capture-unavailable', '屏幕捕获不可用');
      const full = nativeImage.createFromBuffer(source.thumbnail.toPNG());
      if (Math.abs(full.getSize().width - physical.width) > 1 || Math.abs(full.getSize().height - physical.height) > 1) throw new CaptureError('capture-unavailable', '截图物理分辨率不匹配，拒绝猜测裁剪');
      const shot = full.resize({ width: Math.min(1280, physical.width), quality: 'good' });
      const bytes = shot.toJPEG(80);
      if (!bytes.length) throw new CaptureError('capture-unavailable', '整屏截图为空');
      const image = { bytes, width: shot.getSize().width, height: shot.getSize().height, dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`, hash: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
      this.log?.info('capture', 'captured_screen', { width: image.width, height: image.height, bytes: image.bytes.length, hash: image.hash, dim: dims.join(',') || 'none' });
      return image;
    } finally { ownWindows.forEach((w, i) => restore(w, i)); }
  }
  async fallback(hwnd, rect, { keepFocus = false } = {}) {
    const { desktopCapturer, screen, nativeImage, BrowserWindow } = this.electron;
    const ownWindows = BrowserWindow ? BrowserWindow.getAllWindows().filter(w => !w.isDestroyed()) : [];
    const visibility = ownWindows.map(w => w.isVisible());
    // 打字提问时用户正在小窗输入框里打字：hide() 会把键盘焦点让给别的窗口，
    // 所以 keepFocus 模式改成「临时全透明」——窗口保持聚焦，却不出现在屏幕捕获里。
    const dim = keepFocus
      ? (w) => { try { w.setOpacity(0); } catch { /* 不支持就当没隐藏 */ } }
      : (w) => { try { w.hide(); } catch { /* ignore */ } };
    const restore = keepFocus
      ? (w, i) => { if (visibility[i] && !w.isDestroyed()) { try { w.setOpacity(1); } catch { /* ignore */ } } }
      : (w, i) => { if (visibility[i] && !w.isDestroyed()) w.show(); };
    ownWindows.forEach(dim);
    try {
      await new Promise(r => setTimeout(r, keepFocus ? 140 : 80));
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
    } finally { ownWindows.forEach((w, i) => restore(w, i)); }
  }
}
