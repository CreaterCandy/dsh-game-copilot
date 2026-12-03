import { pathToFileURL } from 'node:url';
import path from 'node:path';

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max = 12000) => typeof v === 'string' && v.length <= max;
const validators = {
  'config:set': p => isObj(p) && (!('apiKey' in p) || text(p.apiKey, 10000)),
  'ask:submit': p => isObj(p) && ['type', 'voice', 'auto'].includes(p.mode) && text(p.text || '', 12000),
  'overlay:set-position': p => isObj(p) && Number.isFinite(p.x) && Number.isFinite(p.y),
  'overlay:set-hit-rects': p => isObj(p) && ['pet', 'askbar'].every(k => p[k] === null || (isObj(p[k]) && ['x','y','w','h'].every(n => Number.isFinite(p[k][n])))),
  'overlay:set-dragging': p => isObj(p) && typeof p.active === 'boolean',
  'auto:set-paused': p => isObj(p) && (p.minutes === 0 || (Number.isInteger(p.minutes) && p.minutes > 0 && p.minutes <= 1440)),
  'overlay:set-size': p => isObj(p) && Number.isFinite(p.width) && p.width >= 240 && p.width <= 1100,
  'tts:preview': p => p === undefined || isObj(p),
  'logs:get': p => p === undefined || (isObj(p) && Number.isInteger(p.tail) && p.tail > 0 && p.tail <= 1000),
};

export function registerIpc({ ipcMain, settingsWindow, overlayWindow, settingsFile, overlayFile, handlers, logger }) {
  const expected = new Map([[settingsWindow.webContents, pathToFileURL(settingsFile).href], [overlayWindow.webContents, pathToFileURL(overlayFile).href]]);
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, params) => {
      const expectedUrl = expected.get(event.sender);
      const frame = event.senderFrame;
      if (!expectedUrl || !frame || frame.url !== expectedUrl) { logger.warn('ipc', 'rejected_sender', { channel }); throw new Error('非法 IPC 来源'); }
      if (channel === 'app:quit' && event.sender !== settingsWindow.webContents) throw new Error('仅配置窗口可以退出');
      if (validators[channel] && !validators[channel](params)) throw new Error('IPC 参数无效');
      try { return await handler(params, event); }
      catch (e) { logger.warn('ipc', 'handler_error', { channel, error: e.message }); throw e; }
    });
  }
  for (const win of [settingsWindow, overlayWindow]) {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => { if (url !== expected.get(win.webContents)) event.preventDefault(); });
    win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  }
}
