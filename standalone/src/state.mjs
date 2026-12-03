import fs from 'node:fs';
import { atomicWrite } from './config-store.mjs';

export const DEFAULT_STATE = {
  overlay: { visible: true, x: null, y: null },
  autoPausedUntil: 0,
  autoRequestTimes: [],
  lastForegroundProcess: '',
  lastClockWall: 0,
  clockRollback: false,
  lastSkipReason: '尚未开始',
  sessionAutoRequests: 0,
};

export class StateStore {
  constructor(file) { this.file = file; this.state = structuredClone(DEFAULT_STATE); this.timer = null; }
  load() {
    try { this.state = { ...structuredClone(DEFAULT_STATE), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; }
    catch (e) { if (e.code !== 'ENOENT') this.state.loadWarning = '状态文件损坏，已使用默认值'; }
    this.checkClock();
    return this.state;
  }
  checkClock() {
    const wall = Date.now();
    if (this.state.lastClockWall && wall + 5000 < this.state.lastClockWall) this.state.clockRollback = true;
    if (this.state.clockRollback) {
      if (wall >= this.state.lastClockWall) { this.state.clockRollback = false; this.state.lastClockWall = wall; }
    } else this.state.lastClockWall = wall;
  }
  patch(patch, { immediate = false } = {}) {
    this.state = { ...this.state, ...patch, overlay: { ...this.state.overlay, ...(patch.overlay || {}) } };
    this.checkClock();
    clearTimeout(this.timer);
    const write = () => { try { atomicWrite(this.file, JSON.stringify(this.state, null, 2)); } catch { /* logged by caller */ } };
    if (immediate) write(); else this.timer = setTimeout(write, 400);
    return this.state;
  }
  flush() { clearTimeout(this.timer); atomicWrite(this.file, JSON.stringify(this.state, null, 2)); }
  reserveAutoQuota(maxPerHour) {
    this.checkClock();
    if (this.state.clockRollback) return { ok: false, reason: '系统时钟回拨，自动发言保持暂停' };
    const cutoff = Date.now() - 3600000;
    const times = (this.state.autoRequestTimes || []).filter(t => Number.isFinite(t) && t >= cutoff);
    if (times.length >= maxPerHour) return { ok: false, reason: '已达到每小时自动请求上限' };
    times.push(Date.now());
    this.patch({ autoRequestTimes: times, sessionAutoRequests: (this.state.sessionAutoRequests || 0) + 1 }, { immediate: true });
    return { ok: true };
  }
}
