import type { SqlDialect } from '../sql';

/**
 * Tables owned by the admin surface.
 *
 * They are created by the admin service itself rather than by the studio
 * schema, so the panel can be added to an existing deployment without a
 * migration step: the first boot creates what is missing and leaves every
 * other table untouched.
 */
export function adminSchema(dialect: SqlDialect): string {
  const id = dialect === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return `
  CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    last_seen BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions(user_id);

  CREATE TABLE IF NOT EXISTS user_limits (
    user_id TEXT PRIMARY KEY,
    cpu_ms_per_day BIGINT NOT NULL DEFAULT 0,
    memory_mb INTEGER NOT NULL DEFAULT 0,
    disk_mb INTEGER NOT NULL DEFAULT 0,
    requests_per_day INTEGER NOT NULL DEFAULT 0,
    terminal_allowed INTEGER NOT NULL DEFAULT 1,
    tokens_per_day BIGINT,
    cost_per_day_usd REAL,
    updated_at BIGINT NOT NULL,
    updated_by TEXT
  );

  CREATE TABLE IF NOT EXISTS admin_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by TEXT
  );

  CREATE TABLE IF NOT EXISTS daily_counters (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  CREATE TABLE IF NOT EXISTS system_log (
    id ${id},
    kind TEXT NOT NULL,
    user_id TEXT,
    actor_id TEXT,
    detail TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_system_log_created ON system_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_system_log_user ON system_log(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_system_log_kind ON system_log(kind, created_at);
  `;
}
