const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('copilot', {
  getState: () => ipcRenderer.invoke('state:get'),
  getBounds: () => ipcRenderer.invoke('overlay:get-bounds'),
  submit: (text, withImage = true, mode = 'type') => ipcRenderer.invoke('ask:submit', { mode, text, withImage }),
  beginType: () => ipcRenderer.invoke('type-ask:begin'),
  endType: () => ipcRenderer.invoke('type-ask:end'),
  move: (x, y) => ipcRenderer.invoke('overlay:set-position', { x, y }),
  setHitRects: rects => ipcRenderer.invoke('overlay:set-hit-rects', rects),
  setDragging: active => ipcRenderer.invoke('overlay:set-dragging', { active }),
  onState: cb => { const fn = (_e, s) => cb(s); ipcRenderer.on('state:changed', fn); return () => ipcRenderer.removeListener('state:changed', fn); },
  onCommand: cb => { const fn = (_e, s) => cb(s); ipcRenderer.on('overlay:command', fn); return () => ipcRenderer.removeListener('overlay:command', fn); },
});
