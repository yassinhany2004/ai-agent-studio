/**
 * Harness credentials, kept in Postgres.
 *
 * The free instance has no persistent disk, so a CLI's own token file
 * (~/.codex/auth.json and friends) would vanish on the next deploy or spin-down
 * and force a fresh device-code login. This stores those files encrypted per
 * account and writes them back before a shell starts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { StudioDB } from '../db';
import type { Vault } from '../crypto';

/** Where each harness keeps the files worth keeping. */
const HARNESS_FILES: Record<string, string[]> = {
  codex: ['.codex/auth.json', '.codex/config.toml'],
  opencode: ['.local/share/opencode/auth.json', '.config/opencode/auth.json'],
};

const MAX_FILE_BYTES = 256 * 1024;

export class TerminalCredentials {
  private readonly db: StudioDB;
  private readonly vault: Vault;

  constructor(db: StudioDB, vault: Vault) {
    this.db = db;
    this.vault = vault;
  }

  private async readFiles(home: string, files: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const rel of files) {
      const full = path.join(home, rel);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
        out[rel] = fs.readFileSync(full, 'utf8');
      } catch {
        /* not there yet: the harness has not been signed in */
      }
    }
    return out;
  }

  /** Snapshot every harness's token files for this account into Neon. */
  async save(ownerId: string | null, home: string): Promise<{ saved: string[] }> {
    if (!ownerId) return { saved: [] };
    const saved: string[] = [];
    for (const [harness, files] of Object.entries(HARNESS_FILES)) {
      const contents = await this.readFiles(home, files);
      if (!Object.keys(contents).length) continue;
      const blob = this.vault.encrypt(JSON.stringify(contents));
      await this.db.sql
        .prepare(
          `INSERT INTO terminal_credentials (owner_id, harness, blob, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(owner_id, harness) DO UPDATE SET blob = excluded.blob, updated_at = excluded.updated_at`,
        )
        .run(ownerId, harness, blob, Date.now());
      saved.push(harness);
    }
    return { saved };
  }

  /** Put the stored token files back before a shell starts. */
  async restore(ownerId: string | null, home: string): Promise<{ restored: string[] }> {
    if (!ownerId) return { restored: [] };
    const rows = (await this.db.sql
      .prepare('SELECT harness, blob FROM terminal_credentials WHERE owner_id = ?')
      .all(ownerId)) as unknown as Array<{ harness: string; blob: string }>;
    const restored: string[] = [];
    for (const row of rows) {
      let contents: Record<string, string>;
      try {
        contents = JSON.parse(this.vault.decrypt(row.blob));
      } catch {
        continue;
      }
      for (const [rel, value] of Object.entries(contents)) {
        const full = path.join(home, rel);
        try {
          fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
          fs.writeFileSync(full, value, { mode: 0o600 });
        } catch {
          /* a read-only home is not fatal: the login simply happens again */
        }
      }
      restored.push(row.harness);
    }
    return { restored };
  }

  async clear(ownerId: string | null): Promise<void> {
    if (!ownerId) return;
    await this.db.sql.prepare('DELETE FROM terminal_credentials WHERE owner_id = ?').run(ownerId);
  }
}
