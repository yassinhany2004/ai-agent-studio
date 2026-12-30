/**
 * Put a backup back.
 *
 *   npm run restore -- data/backups/backup-2026-12-30T....json.gz
 *
 * It replaces the rows of every table the backup carries, on whatever store the
 * environment points at (DATABASE_URL for Postgres, otherwise the data dir's
 * SQLite file). Take a fresh backup first if the current contents matter.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../server/config';
import { StudioDB } from '../server/db';
import { BackupService } from '../server/backup/service';

async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: npm run restore -- <backup.json.gz>');
    process.exit(1);
  }
  const config = loadConfig(process.env);
  // A restore usually targets a fresh instance: make its data directory first,
  // otherwise the SQLite driver has nowhere to create the file.
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = await StudioDB.open(config.dataDir, {
    databaseUrl: config.databaseUrl,
    schema: config.databaseSchema,
  });
  try {
    const backup = new BackupService(db, config.dataDir);
    const result = await backup.restore(path.resolve(file));
    console.log(`restored ${result.rows} rows across ${result.tables} tables from ${file}`);
  } finally {
    await db.close();
  }
}

void main().catch((err) => {
  console.error('restore failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
