import fs from 'node:fs';
import path from 'node:path';

const REDACT = /(api[_-]?key|authorization|token|keyEncrypted)(["'\s:=]+)([^"'\s,}]+)/gi;
export function redact(value) {
  if (typeof value === 'string') return value.replace(REDACT, '$1$2<redacted>');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /key|token|authorization/i.test(k) ? '<redacted>' : redact(v)]));
  return value;
}
export class Logger {
  constructor(file, { maxBytes = 5 * 1024 * 1024, backups = 3 } = {}) { this.file = file; this.maxBytes = maxBytes; this.backups = backups; }
  write(level, module, event, fields = {}) {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, module, event, ...redact(fields) }) + '\n';
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      if (fs.existsSync(this.file) && fs.statSync(this.file).size + Buffer.byteLength(line) > this.maxBytes) {
        for (let i = this.backups - 1; i >= 0; i--) {
          const src = i ? `${this.file}.${i}` : this.file; const dst = `${this.file}.${i + 1}`;
          if (fs.existsSync(src)) fs.renameSync(src, dst);
        }
      }
      fs.appendFileSync(this.file, line, 'utf8');
    } catch { /* logging must not crash app */ }
  }
  info(module, event, fields) { this.write('info', module, event, fields); }
  warn(module, event, fields) { this.write('warn', module, event, fields); }
  error(module, event, fields) { this.write('error', module, event, fields); }
}
