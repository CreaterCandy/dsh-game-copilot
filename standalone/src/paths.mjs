import os from 'node:os';
import path from 'node:path';

export const APP_ID = 'GamePetCopilot';
export const paths = {
  data: process.env.APPDATA ? path.join(process.env.APPDATA, APP_ID) : path.join(os.homedir(), 'AppData', 'Roaming', APP_ID),
  local: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, APP_ID) : path.join(os.homedir(), 'AppData', 'Local', APP_ID),
  models: process.env.APPDATA ? path.join(process.env.APPDATA, APP_ID, 'models') : path.join(os.homedir(), 'AppData', 'Roaming', APP_ID, 'models'),
  tmp: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, APP_ID, 'tmp') : path.join(os.homedir(), 'AppData', 'Local', APP_ID, 'tmp'),
  get config() { return path.join(this.data, 'config.json'); },
  get configBackup() { return path.join(this.data, 'config.json.bak'); },
  get state() { return path.join(this.data, 'state.json'); },
  get runtimePath() { return path.join(this.data, 'runtime-path.json'); },
  get logDir() { return path.join(this.data, 'logs'); },
  get log() { return path.join(this.data, 'logs', 'app.log'); },
  get venvPython() { return path.join(this.local, 'runtime', 'venv', 'Scripts', 'pythonw.exe'); },
};
