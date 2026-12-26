import fs from 'fs';
import path from 'path';
import axios from 'axios';

interface CacheEntry {
  text: string | null;
  buf: Buffer | null;
  fetchedAt: number;
}

/**
 * LiveDataCache fetches hot data files (FPLForm CSVs, Native CSVs, EO snapshots,
 * locked career history JSONs) directly from GitHub Raw with a 10-minute TTL
 * and automatic fallback to bundled local files on disk.
 *
 * This lets both fpl-admin and fpl-planner serve identical, live-updated data
 * within minutes of every scraper run while keeping `[skip ci]` on automated
 * data commits so Vercel Hobby build quotas are never wasted.
 */
export class LiveDataCache {
  private static readonly BASE_URL = (
    process.env.FPL_LIVE_DATA_BASE_URL ||
    'https://raw.githubusercontent.com/QuisTech/fpl-admin/main'
  ).replace(/\/+$/, '');

  private static readonly TTL_MS = 10 * 60 * 1000; // 10 minutes
  private static readonly FETCH_TIMEOUT_MS = 4500;

  private static cache = new Map<string, CacheEntry>();
  private static inFlight = new Map<string, Promise<void>>();
  private static version = 0;

  public static isEnabled(): boolean {
    if (process.env.FPL_DISABLE_LIVE_DATA_CACHE === '1') return false;
    if (process.env.VITEST || process.env.NODE_ENV === 'test') return false;
    return true;
  }

  public static getVersion(): number {
    return this.version;
  }

  public static normalizeRelPath(filePath: string): string | null {
    if (!filePath) return null;
    const normalized = filePath.replace(/\\/g, '/');
    const cwdNorm = process.cwd().replace(/\\/g, '/').replace(/\/+$/, '');

    let rel = normalized;
    if (rel.startsWith(cwdNorm + '/')) {
      rel = rel.slice(cwdNorm.length + 1);
    } else if (rel.startsWith('./')) {
      rel = rel.slice(2);
    } else {
      const dataIdx = rel.indexOf('/data/');
      if (dataIdx !== -1) {
        rel = rel.slice(dataIdx + 1);
      }
    }

    if (!rel.startsWith('data/')) return null;
    return rel;
  }

  private static decodeBuffer(buf: Buffer): string {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      return buf.toString('utf16le');
    }
    return buf.toString('utf8').replace(/^\uFEFF/, '');
  }

  private static async fetchOne(relPath: string): Promise<void> {
    const existing = this.cache.get(relPath);
    if (existing && Date.now() - existing.fetchedAt < this.TTL_MS) {
      return;
    }

    const pending = this.inFlight.get(relPath);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const url = `${this.BASE_URL}/${relPath}`;
        const res = await axios.get<ArrayBuffer>(url, {
          responseType: 'arraybuffer',
          timeout: this.FETCH_TIMEOUT_MS,
          headers: {
            'User-Agent': 'fpl-live-data-cache/1.0',
            'Cache-Control': 'no-cache'
          },
          validateStatus: (status) => status === 200 || status === 404
        });

        if (res.status === 200 && res.data) {
          const buf = Buffer.from(res.data);
          const text = this.decodeBuffer(buf);
          if (!existing || existing.text !== text) {
            this.version++;
          }
          this.cache.set(relPath, { text, buf, fetchedAt: Date.now() });
        } else if (res.status === 404) {
          // Cache miss for TTL so we don't spam 404s for future GW snapshots
          this.cache.set(relPath, {
            text: existing?.text ?? null,
            buf: existing?.buf ?? null,
            fetchedAt: Date.now()
          });
        }
      } catch {
        // Network timeout or transient error: keep existing cached value or fall back to local disk
        if (existing) {
          existing.fetchedAt = Date.now() - (this.TTL_MS - 60_000); // retry in 1 min
        }
      } finally {
        this.inFlight.delete(relPath);
      }
    })();

    this.inFlight.set(relPath, promise);
    return promise;
  }

  /**
   * Warm all live-changing data files in parallel from GitHub Raw.
   * No-op (0ms) when entries are already warm within TTL_MS.
   */
  public static async warmLiveData(currentGw: number = 1, nextGw?: number): Promise<void> {
    if (!this.isEnabled()) return;

    const gws = new Set<number>();
    const addGw = (g?: number) => {
      if (typeof g === 'number' && !isNaN(g) && g >= 1 && g <= 38) gws.add(g);
    };
    addGw(currentGw - 1);
    addGw(currentGw);
    addGw(nextGw ?? currentGw + 1);

    const targets: string[] = [
      'data/fplform.csv',
      'data/fpl_native.csv',
      'data/top_1000_eo.json',
      'data/fixtures-2026-27.json',
      'data/snapshots/synced_career_history.json',
      'data/snapshots/autonomous_career_history.json',
      'data/snapshots/chip_deductions_cache.json',
      'data/fpl_tracker_snapshot.json'
    ];

    for (const gw of gws) {
      targets.push(
        `data/snapshots/gw_${gw}/fplform.csv`,
        `data/snapshots/gw_${gw}/fpl_native.csv`,
        `data/snapshots/gw_${gw}/top_1000_eo.json`,
        `data/snapshots/gw_${gw}/player_stats.json`,
        `data/snapshots/gw_${gw}/player_points.json`,
        `data/snapshots/gw_${gw}/manager_decisions.json`
      );
    }

    const now = Date.now();
    const stale = targets.filter((rel) => {
      const entry = this.cache.get(rel);
      return !entry || now - entry.fetchedAt >= this.TTL_MS;
    });

    if (stale.length === 0) return;

    await Promise.allSettled(stale.map((rel) => this.fetchOne(rel)));
  }

  public static getLiveTextIfCached(filePath: string): string | null {
    if (!this.isEnabled()) return null;
    const rel = this.normalizeRelPath(filePath);
    if (!rel) return null;
    const entry = this.cache.get(rel);
    return entry?.text ?? null;
  }

  public static existsSync(filePath: string): boolean {
    if (this.isEnabled()) {
      const rel = this.normalizeRelPath(filePath);
      if (rel) {
        const entry = this.cache.get(rel);
        if (entry && entry.text !== null) return true;
      }
    }
    const fullPath = path.resolve(process.cwd(), filePath);
    return fs.existsSync(fullPath);
  }

  public static readTextSync(filePath: string): string | null {
    const live = this.getLiveTextIfCached(filePath);
    if (live !== null) return live;
    try {
      const fullPath = path.resolve(process.cwd(), filePath);
      if (!fs.existsSync(fullPath)) return null;
      return this.decodeBuffer(fs.readFileSync(fullPath));
    } catch {
      return null;
    }
  }

  public static readBufferSync(filePath: string): Buffer | null {
    if (this.isEnabled()) {
      const rel = this.normalizeRelPath(filePath);
      if (rel) {
        const entry = this.cache.get(rel);
        if (entry && entry.buf !== null) return entry.buf;
      }
    }
    try {
      const fullPath = path.resolve(process.cwd(), filePath);
      if (!fs.existsSync(fullPath)) return null;
      return fs.readFileSync(fullPath);
    } catch {
      return null;
    }
  }
}
