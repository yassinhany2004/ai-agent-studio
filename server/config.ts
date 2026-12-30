import path from 'node:path';

export interface AppConfig {
  dataDir: string;
  distDir: string;
  port: number;
  host: string;
  nodeEnv: string;
  masterKey?: string;
  appVersion: string;
  /** Postgres connection string. When set, all data lives there instead of SQLite. */
  databaseUrl?: string;
  /** Postgres schema for the tables (defaults to the connection's search_path). */
  databaseSchema?: string;
  /** Optional shared access code that gates every /api/* route on hosted deployments. */
  accessCode: string;
  /** Redirect plain HTTP to HTTPS and send HSTS. On by default in production. */
  forceHttps: boolean;
  /**
   * Who may open the admin panel. Comma-separated addresses; the first one is
   * the deployment's owner. Everyone else is a plain user, whatever the
   * database says about ownership.
   */
  adminEmails: string[];
  /** Public developer/brand name shown in the UI and /api/about. */
  developerName: string;
  developerUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = path.resolve(env.AI_AGENT_STUDIO_DATA_DIR || path.join(process.cwd(), 'data'));
  const nodeEnv = env.NODE_ENV || 'development';
  return {
    dataDir,
    distDir: path.resolve(process.cwd(), 'dist'),
    port: Number(env.PORT || 8787),
    // Hosted platforms talk to the process from the network, so production
    // defaults to all interfaces while local development stays loopback-only.
    host: env.HOST || (nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1'),
    nodeEnv,
    masterKey: env.AI_AGENT_STUDIO_MASTER_KEY,
    databaseUrl: String(env.DATABASE_URL || '').trim() || undefined,
    databaseSchema: String(env.AI_AGENT_STUDIO_DB_SCHEMA || '').trim() || undefined,
    appVersion: '1.0.0',
    accessCode: String(env.AI_AGENT_STUDIO_ACCESS_CODE || '').trim(),
    forceHttps:
      String(env.AI_AGENT_STUDIO_FORCE_HTTPS || '').trim() === '1'
        ? true
        : String(env.AI_AGENT_STUDIO_FORCE_HTTPS || '').trim() === '0'
          ? false
          : nodeEnv === 'production',
    adminEmails: String(env.AI_AGENT_STUDIO_ADMIN_EMAILS || 'yisne555@gmail.com')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 3 && value.includes('@')),
    developerName: String(env.AI_AGENT_STUDIO_DEVELOPER || 'Yassin Hany').trim().slice(0, 60) || 'Yassin Hany',
    developerUrl: String(env.AI_AGENT_STUDIO_DEVELOPER_URL || '').trim().slice(0, 300),
    ...overrides,
  };
}

export const DEFAULT_TOKEN_BUDGET = 250_000;
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_MAX_TOKENS = 4096;
export const MODEL_OUTPUT_CAP = 64_000;
