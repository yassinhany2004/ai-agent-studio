import path from 'node:path';
import type { Protocol } from '../shared/types';

/**
 * The studio's own zero-key option.
 *
 * A visitor with no provider key can still try the app: the server calls one
 * provider with a key it holds itself. The key comes from the environment on
 * every use and is never written to the database, returned by an endpoint, or
 * logged - only the fact that one is configured is public.
 */
export interface FreeProviderConfig {
  /** The shared key the studio spends. Empty means the option does not exist. */
  key: string;
  /** Where the key is spent. */
  baseUrl: string;
  protocol: Protocol;
  /** Model ids the free option offers, the first being its default. */
  models: string[];
  /** Replies one account may spend per UTC day. */
  perAccountDaily: number;
  /** Replies the whole server may spend per UTC day, across all accounts. */
  serverDaily: number;
  /** What the picker calls it. */
  name: string;
}

export interface TelegramConfig {
  /** Bot token from BotFather. Empty means the channel does not exist. */
  token: string;
  /**
   * The value Telegram echoes in the webhook path. It is the only credential the
   * webhook has, so it must be long and random and never equal the bot token.
   */
  webhookSecret: string;
}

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
  /** The studio's shared free option. Its key never leaves the server. */
  freeProvider: FreeProviderConfig;
  /**
   * The Telegram channel: a second door onto the same agents. An empty token
   * leaves it off, and nothing else in the app has to know it exists.
   */
  telegram: TelegramConfig;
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
    freeProvider: loadFreeProvider(env),
    telegram: {
      token: String(env.TELEGRAM_BOT_TOKEN || '').trim(),
      webhookSecret: String(env.TELEGRAM_WEBHOOK_SECRET || '').trim(),
    },
    ...overrides,
  };
}

const FREE_PROTOCOLS: Protocol[] = ['openai', 'openai-responses', 'anthropic', 'gemini'];

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Math.round(Number(String(raw || '').trim()));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Reads the studio free option from the environment.
 *
 * `AI_AGENT_STUDIO_FREE_PROVIDER_KEY` is the only value an operator must supply
 * for a mainstream OpenAI-compatible provider; the base URL, protocol and model
 * default to OpenAI's and can be pointed elsewhere without touching the code.
 * A key with no base URL still means "OpenAI", never "guess from the key".
 */
export function loadFreeProvider(env: NodeJS.ProcessEnv = process.env): FreeProviderConfig {
  const key = String(env.AI_AGENT_STUDIO_FREE_PROVIDER_KEY || '').trim();
  const rawProtocol = String(env.AI_AGENT_STUDIO_FREE_PROVIDER_PROTOCOL || '').trim() as Protocol;
  const models = String(env.AI_AGENT_STUDIO_FREE_PROVIDER_MODELS || '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value.length <= 200)
    .slice(0, 8);
  return {
    key,
    baseUrl: String(env.AI_AGENT_STUDIO_FREE_PROVIDER_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, ''),
    protocol: FREE_PROTOCOLS.includes(rawProtocol) ? rawProtocol : 'openai',
    models: models.length ? models : ['gpt-4o-mini'],
    perAccountDaily: positiveInt(env.AI_AGENT_STUDIO_FREE_PROVIDER_PER_ACCOUNT_DAILY, 20),
    serverDaily: positiveInt(env.AI_AGENT_STUDIO_FREE_PROVIDER_SERVER_DAILY, 200),
    name: String(env.AI_AGENT_STUDIO_FREE_PROVIDER_NAME || 'Free (studio key)').trim().slice(0, 60) || 'Free (studio key)',
  };
}

export const DEFAULT_TOKEN_BUDGET = 250_000;
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_MAX_TOKENS = 4096;
export const MODEL_OUTPUT_CAP = 64_000;
