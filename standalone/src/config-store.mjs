import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULTS, deepMerge, validateConfig } from './config.mjs';

export function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class ConfigStore {
  constructor(file, { backupFile = `${file}.bak`, onWarning = () => {} } = {}) {
    this.file = file; this.backupFile = backupFile; this.onWarning = onWarning;
    this.warnings = [];
  }
  load() {
    let raw;
    for (const candidate of [this.file, this.backupFile]) {
      try { raw = fs.readFileSync(candidate, 'utf8'); this._source = candidate; break; }
      catch (e) { if (e.code !== 'ENOENT') this.warnings.push(`无法读取配置：${e.code}`); }
    }
    if (raw === undefined) return { config: structuredClone(DEFAULTS), warnings: [...this.warnings] };
    try {
      const result = validateConfig(JSON.parse(raw.replace(/^\uFEFF/, '')));
      if (!result.ok) throw new Error(result.errors.join('；'));
      return { config: result.config, warnings: [...this.warnings] };
    } catch (e) {
      this.warnings.push(`配置损坏，已尝试备份恢复：${e.message}`);
      this.onWarning(this.warnings.at(-1));
      if (this._source === this.file) {
        try {
          const backup = validateConfig(JSON.parse(fs.readFileSync(this.backupFile, 'utf8')));
          if (!backup.ok) throw new Error(backup.errors.join('；'));
          return { config: backup.config, warnings: [...this.warnings] };
        } catch { /* fall through to defaults */ }
      }
      this.warnings.push('备份不可用，已恢复默认配置；密钥可能丢失');
      return { config: structuredClone(DEFAULTS), warnings: [...this.warnings] };
    }
  }
  save(config) {
    const result = validateConfig(config);
    if (!result.ok) throw new Error(result.errors.join('；'));
    const next = deepMerge(result.config, {});
    try { fs.copyFileSync(this.file, this.backupFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    atomicWrite(this.file, JSON.stringify(next, null, 2));
    const verified = validateConfig(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    if (!verified.ok) throw new Error(`写后校验失败：${verified.errors.join('；')}`);
    return verified.config;
  }
}
