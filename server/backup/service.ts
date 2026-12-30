/**
 * Backups and per-account export.
 *
 * The store is either a local SQLite file or a hosted Postgres, so a "dump" has
 * to be logical rather than a file copy: read the tables, write them as one
 * gzipped JSON document, and keep the last few. That file is enough to rebuild
 * an instance with `npm run restore -- <file>`, and it survives a restart
 * because it lives under the data directory, not in memory.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { StudioDB } from '../db';

/** Tables a restore rebuilds, in dependency order. Caches are left out on purpose. */
export const BACKUP_TABLES = [
  'users',
  'projects',
  'sessions',
  'messages',
  'providers',
  'models',
  'personas',
  'skills',
  'settings',
  'user_settings',
  'usage_log',
  'invites',
  'free_tier_usage',
] as const;

const KEEP = 7;
const EVERY_MS = 6 * 60 * 60_000;
const STALE_MS = 20 * 60 * 60_000;

export interface BackupInfo {
  file: string;
  bytes: number;
  at: number;
  rows: number;
}

export class BackupService {
  private readonly dir: string;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly db: StudioDB, dataDir: string) {
    this.dir = path.join(dataDir, 'backups');
  }

  /** Write one backup now and return what it wrote. */
  async snapshot(): Promise<BackupInfo> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const at = Date.now();
    const tables: Record<string, unknown[]> = {};
    let rows = 0;
    for (const table of BACKUP_TABLES) {
      const list = await this.db.dumpTable(table);
      tables[table] = list;
      rows += list.length;
    }
    const body = zlib.gzipSync(Buffer.from(JSON.stringify({ version: 1, at, tables }), 'utf8'));
    const file = path.join(this.dir, `backup-${new Date(at).toISOString().replace(/[:.]/g, '-')}.json.gz`);
    // 0600: a backup holds password hashes and sealed provider keys.
    fs.writeFileSync(file, body, { mode: 0o600 });
    this.prune();
    return { file, bytes: body.length, at, rows };
  }

  /** Existing backups, newest first. */
  list(): BackupInfo[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((name) => name.endsWith('.json.gz'))
      .map((name) => {
        const full = path.join(this.dir, name);
        const stat = fs.statSync(full);
        return { file: full, bytes: stat.size, at: stat.mtimeMs, rows: 0 };
      })
      .sort((a, b) => b.at - a.at);
  }

  /** Take one now if the newest is more than a day old, then keep checking. */
  start(): void {
    const tick = async () => {
      try {
        const newest = this.list()[0];
        if (!newest || Date.now() - newest.at > STALE_MS) {
          const info = await this.snapshot();
          // eslint-disable-next-line no-console
          console.log(`[backup] wrote ${info.file} (${info.rows} rows, ${info.bytes} bytes)`);
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('[backup] failed:', err instanceof Error ? err.message : err);
      }
    };
    // Not on the boot path: a first snapshot competes with the requests that
    // arrive the moment the instance answers, and nobody needs it that second.
    setTimeout(() => void tick(), 90_000).unref?.();
    this.timer = setInterval(() => void tick(), EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Rebuild the store from one backup file. Destructive by design; the caller asks. */
  async restore(file: string): Promise<{ tables: number; rows: number }> {
    const raw = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
    const parsed = JSON.parse(raw) as { tables?: Record<string, Record<string, unknown>[]> };
    const tables = parsed.tables || {};
    let rows = 0;
    for (const table of BACKUP_TABLES) {
      const list = tables[table];
      if (!Array.isArray(list)) continue;
      await this.db.replaceTable(table, list);
      rows += list.length;
    }
    return { tables: Object.keys(tables).length, rows };
  }

  private prune(): void {
    const all = this.list();
    for (const old of all.slice(KEEP)) {
      try {
        fs.unlinkSync(old.file);
      } catch {
        /* ignore */
      }
    }
  }
}
