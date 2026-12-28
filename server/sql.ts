import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

// `node:sqlite` is still flagged experimental in Node 22 and is missing from
// Vite's hard-coded builtin list, which makes Vitest try to resolve it as an
// npm package. Loading it through createRequire keeps every consumer (tsx,
// Vitest, esbuild bundle) working on the same native builtin.
const nodeRequire = createRequire(import.meta.url);
const sqlite = nodeRequire('node:sqlite') as typeof import('node:sqlite');

export type SqlDialect = 'sqlite' | 'postgres';

/**
 * A prepared statement. Every terminal method is asynchronous so the same call
 * sites work against the local SQLite file and against a hosted Postgres.
 */
export interface SqlStatement {
  all<T = any>(...params: any[]): Promise<T[]>;
  get<T = any>(...params: any[]): Promise<T | null>;
  run(...params: any[]): Promise<{ changes: number }>;
}

export interface SqlDriver {
  readonly dialect: SqlDialect;
  /** Human readable target, for logs (never contains credentials). */
  readonly label: string;
  prepare(sql: string): SqlStatement;
  /** Runs one or more statements without parameters. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// SQLite (local-first default)
// ---------------------------------------------------------------------------

class SqliteStatement implements SqlStatement {
  constructor(private readonly db: DatabaseSyncType, private readonly sql: string) {}

  async all<T = any>(...params: any[]): Promise<T[]> {
    return this.db.prepare(this.sql).all(...(params as any[])) as unknown as T[];
  }

  async get<T = any>(...params: any[]): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(params as any[]));
    return (row as unknown as T) ?? null;
  }

  async run(...params: any[]): Promise<{ changes: number }> {
    const result = this.db.prepare(this.sql).run(...(params as any[]));
    return { changes: Number(result.changes || 0) };
  }
}

export class SqliteDriver implements SqlDriver {
  readonly dialect: SqlDialect = 'sqlite';
  readonly label: string;
  private readonly db: DatabaseSyncType;

  constructor(file: string) {
    this.db = new sqlite.DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.label = `sqlite:${file}`;
  }

  prepare(sql: string): SqlStatement {
    return new SqliteStatement(this.db, sql);
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async close(): Promise<void> {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Postgres (hosted)
// ---------------------------------------------------------------------------

/**
 * Rewrites `?` placeholders to Postgres `$n`, leaving quoted strings and line
 * comments untouched. The storage layer is written once with `?` so both
 * dialects share the same SQL text.
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let index = 0;
  let paramIndex = 0;
  let inString = false;
  while (index < sql.length) {
    const ch = sql[index];
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[index + 1] === "'") {
          out += "'";
          index += 2;
          continue;
        }
        inString = false;
      }
      index += 1;
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }
    if (ch === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index);
      const end = newline === -1 ? sql.length : newline;
      out += sql.slice(index, end);
      index = end;
      continue;
    }
    if (ch === '?') {
      paramIndex += 1;
      out += `$${paramIndex}`;
      index += 1;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

interface PgPool {
  query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount: number | null }>;
  end(): Promise<void>;
}

export interface PgOptions {
  /** Schema to hold the tables. Defaults to the connection's `search_path`. */
  schema?: string;
  /** Drop the schema when the driver closes. Only for isolated test schemas. */
  dropSchema?: boolean;
  maxConnections?: number;
}

export class PgDriver implements SqlDriver {
  readonly dialect: SqlDialect = 'postgres';
  readonly label: string;
  private readonly pool: PgPool;
  private readonly schema?: string;
  private readonly dropSchema: boolean;

  constructor(connectionString: string, options: PgOptions = {}) {
    const require = createRequire(import.meta.url);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pg = require('pg') as any;
    // Milliseconds timestamps are stored as BIGINT; read them back as numbers.
    pg.types.setTypeParser(20, (value: string) => Number(value));
    pg.types.setTypeParser(1700, (value: string) => Number(value));
    this.schema = options.schema;
    this.dropSchema = !!options.dropSchema;
    const pool = new pg.Pool({
      connectionString: sanitizeConnectionString(connectionString),
      // The schema is part of the startup packet so it is already in force on
      // the very first query of every pooled connection.
      ...(this.schema ? { options: `-c search_path=${this.schema}` } : {}),
      max: options.maxConnections ?? 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
      allowExitOnIdle: false,
    });
    pool.on('error', () => {
      /* an idle client dropped; the pool reconnects on demand */
    });
    this.pool = pool as PgPool;
    const host = safeHost(connectionString);
    this.label = `postgres:${host}${this.schema ? `/${this.schema}` : ''}`;
  }

  async init(): Promise<void> {
    if (this.schema) {
      await this.pool.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema.replace(/"/g, '""')}"`);
      await this.pool.query(`SET search_path TO "${this.schema.replace(/"/g, '""')}"`);
    }
  }

  prepare(sql: string): SqlStatement {
    const text = toPgPlaceholders(sql);
    const pool = this.pool;
    return {
      all: async <T = any>(...params: any[]): Promise<T[]> => {
        try {
          const result = await pool.query(text, params);
          return result.rows as T[];
        } catch (err) {
          console.error('[sql] failed:', text.replace(/\s+/g, ' ').slice(0, 200));
          throw err;
        }
      },
      get: async <T = any>(...params: any[]): Promise<T | null> => {
        try {
          const result = await pool.query(text, params);
          return (result.rows[0] as T) ?? null;
        } catch (err) {
          console.error('[sql] failed(get):', text.replace(/\s+/g, ' ').slice(0, 200));
          throw err;
        }
      },
      run: async (...params: any[]): Promise<{ changes: number }> => {
        try {
          const result = await pool.query(text, params);
          return { changes: Number(result.rowCount || 0) };
        } catch (err) {
          console.error('[sql] failed:', text.replace(/\s+/g, ' ').slice(0, 200));
          throw err;
        }
      },
    };
  }

  async exec(sql: string): Promise<void> {
    try {
      await this.pool.query(sql);
    } catch (err) {
      console.error('[sql] failed(exec):', sql.replace(/\s+/g, ' ').slice(0, 200));
      throw err;
    }
  }

  async close(): Promise<void> {
    try {
      if (this.dropSchema && this.schema) {
        await this.pool.query(`DROP SCHEMA IF EXISTS "${this.schema.replace(/"/g, '""')}" CASCADE`);
      }
    } catch {
      /* ignore */
    }
    try {
      await this.pool.end();
    } catch {
      /* ignore */
    }
  }
}

/** Drops libpq-only parameters that node-postgres does not understand. */
function sanitizeConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    url.searchParams.delete('channel_binding');
    // node-postgres reads `sslmode` itself; keep it, but drop unsupported ones.
    for (const key of ['options', 'application_name']) {
      if (url.searchParams.has(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return connectionString;
  }
}

function safeHost(connectionString: string): string {
  try {
    return new URL(connectionString).host;
  } catch {
    return 'unknown';
  }
}

export function isPostgresUrl(value?: string | null): boolean {
  if (!value) return false;
  return /^postgres(ql)?:\/\//i.test(value.trim());
}

export interface OpenDriverOptions {
  /** Directory that holds the SQLite file when no database URL is configured. */
  dataDir: string;
  /** Postgres connection string. When absent, SQLite is used. */
  databaseUrl?: string;
  schema?: string;
  dropSchema?: boolean;
}

export async function openSqlDriver(options: OpenDriverOptions): Promise<SqlDriver> {
  if (isPostgresUrl(options.databaseUrl)) {
    const driver = new PgDriver(options.databaseUrl!.trim(), {
      schema: options.schema,
      dropSchema: options.dropSchema,
    });
    await driver.init();
    return driver;
  }
  return new SqliteDriver(requirePath(options.dataDir));
}

function requirePath(dir: string): string {
  // Imported lazily so this module stays usable from the browser-side bundles.
  const path = nodeRequire('node:path') as typeof import('node:path');
  return path.join(dir, 'studio.db');
}
