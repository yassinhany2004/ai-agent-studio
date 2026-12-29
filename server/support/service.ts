/**
 * Support page data: the thank-you wall.
 *
 * Names only, opt-in, newest first. No totals, no counts and no invented rows:
 * every entry here was added by the owner through the admin path.
 */
import crypto from 'node:crypto';

export const SUPPORTERS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS supporters (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     hidden INTEGER NOT NULL DEFAULT 0,
     note TEXT NOT NULL DEFAULT '',
     created_at BIGINT NOT NULL
   )`,
];

export interface SupporterPublic {
  id: string;
  name: string;
  createdAt: number;
}

interface SupporterRow {
  id: string;
  name: string;
  hidden: number;
  note: string;
  created_at: number;
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export class SupportService {
  constructor(private db: { sql: any }) {}

  async migrate(): Promise<void> {
    for (const statement of SUPPORTERS_SCHEMA) await this.db.sql.prepare(statement).run();
  }

  async list(includeHidden = false): Promise<SupporterPublic[]> {
    const rows = (await this.db.sql
      .prepare(
        includeHidden
          ? 'SELECT * FROM supporters ORDER BY created_at DESC LIMIT 200'
          : 'SELECT * FROM supporters WHERE hidden = 0 ORDER BY created_at DESC LIMIT 200',
      )
      .all()) as SupporterRow[];
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }));
  }

  async add(name: string, note = ''): Promise<SupporterPublic> {
    const clean = name.trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!clean) throw new Error('EMPTY_NAME');
    const id = uid('sup');
    const createdAt = Date.now();
    await this.db.sql
      .prepare('INSERT INTO supporters (id, name, hidden, note, created_at) VALUES (?, ?, 0, ?, ?)')
      .run(id, clean, note.slice(0, 200), createdAt);
    return { id, name: clean, createdAt };
  }

  async setHidden(id: string, hidden: boolean): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM supporters WHERE id = ?').get(id)) as SupporterRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare('UPDATE supporters SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, id);
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM supporters WHERE id = ?').get(id)) as SupporterRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare('DELETE FROM supporters WHERE id = ?').run(id);
    return true;
  }
}
