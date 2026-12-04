const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('copilot', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  getDefaults: () => ipcRenderer.invoke('config:defaults'),
  setConfig: patch => ipcRenderer.invoke('config:set', patch),
  testApi: () => ipcRenderer.invoke('config:test-api'),
  getState: () => ipcRenderer.invoke('state:get'),
  setAutoPaused: minutes => ipcRenderer.invoke('auto:set-paused', { minutes }),
  previewTts: () => ipcRenderer.invoke('tts:preview'),
  micTest: seconds => ipcRenderer.invoke('mic:test', { seconds }),
  micDevices: () => ipcRenderer.invoke('mic:devices'),
  getLogs: tail => ipcRenderer.invoke('logs:get', { tail }),
  setOverlaySize: width => ipcRenderer.invoke('overlay:set-size', { width }),
  previewInfo: () => ipcRenderer.invoke('overlay:preview-info'),
  quit: () => ipcRenderer.invoke('app:quit'),
  onState: cb => { const fn = (_e, s) => cb(s); ipcRenderer.on('state:changed', fn); return () => ipcRenderer.removeListener('state:changed', fn); },
  onStatus: cb => { const fn = (_e, s) => cb(s); ipcRenderer.on('settings:status', fn); return () => ipcRenderer.removeListener('settings:status', fn); },
});
