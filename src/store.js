// previous_response_id -> CodeArts session 的映射，以及响应回放
import { config } from './config.js';
import { log } from './util.js';

const MIN_SWEEP_MS = 1000;
const MAX_SWEEP_MS = 5 * 60 * 1000;

class ResponseStore {
  constructor({ ttlMs, maxEntries }) {
    // 允许 ttlMs=0（历史立即过期）；但绝不能让定时器间隔变成 1ms 空转
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 12 * 60 * 60 * 1000;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : 2000;
    this.map = new Map();
    const sweepMs = Math.min(Math.max(this.ttlMs, MIN_SWEEP_MS), MAX_SWEEP_MS);
    this.timer = setInterval(() => this.sweep(), sweepMs);
    this.timer.unref?.();
  }

  set(id, record) {
    this.map.set(id, { ...record, createdAt: Date.now() });

    // 超量时淘汰最旧的一条
    if (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }

  get(id) {
    const rec = this.map.get(id);
    if (!rec) return null;
    if (Date.now() - rec.createdAt > this.ttlMs) {
      this.map.delete(id);
      return null;
    }
    return rec;
  }

  delete(id) {
    return this.map.delete(id);
  }

  sweep() {
    const deadline = Date.now() - this.ttlMs;
    let removed = 0;
    for (const [id, rec] of this.map) {
      if (rec.createdAt < deadline) {
        this.map.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) log.debug(`store sweep removed ${removed}`);
  }

  get size() {
    return this.map.size;
  }
}

export const store = new ResponseStore({
  ttlMs: config.sessionTtlMs,
  maxEntries: config.maxStoreEntries,
});
