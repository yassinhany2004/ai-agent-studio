import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import type { StudioDB, UserRow } from '../db';
import { verifyPassword } from '../accounts';
import { redactForLog } from '../privacy';
import { adminSchema } from './schema';
import { createAdminIdentity, type AdminIdentity } from './identity';
import { DEFAULT_USAGE_CAP, USAGE_CAP_SETTINGS } from '../usage/caps';

/**
 * The admin surface.
 *
 * A separate door into the same studio: its own cookie (`aias_admin`), its own
 * page, and its own routes under /api/admin. A normal account session buys
 * nothing here - every admin request resolves an admin cookie, then re-checks
 * that the account is still the owner in the database. Nothing is "hidden in
 * the UI": a non-admin gets 403 from the server.
 *
 * The panel is read-mostly. The only writes are the ones an operator needs to
 * run the deployment: per-account limits, killing a terminal or an agent run,
 * revoking an account's sessions, and the audit rows those actions produce.
 */

export const ADMIN_COOKIE = 'aias_admin';
const APP_COOKIE = 'aias_session';
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const LIMIT_CACHE_MS = 20_000;
const MAX_WALK_ENTRIES = 20_000;

export interface AdminLimits {
  cpuMsPerDay: number;
  memoryMb: number;
  diskMb: number;
  requestsPerDay: number;
  terminalAllowed: boolean;
  /** Daily token cap. null = follow the global default, 0 = no cap. */
  tokensPerDay: number | null;
  /** Daily cost cap in dollars. null = follow the global default, 0 = no cap. */
  costPerDayUsd: number | null;
  updatedAt: number | null;
}

/** 0 means "no limit" for every numeric field. */
export const DEFAULT_LIMITS: AdminLimits = {
  cpuMsPerDay: 0,
  memoryMb: 0,
  diskMb: 0,
  requestsPerDay: 0,
  terminalAllowed: true,
  tokensPerDay: null,
  costPerDayUsd: null,
  updatedAt: null,
};

export type LogKind = 'signin' | 'signin_failed' | 'terminal' | 'error' | 'admin' | 'limit' | 'owner_recovery';

export interface LogEntry {
  userId?: string | null;
  actorId?: string | null;
  detail: string;
  meta?: Record<string, unknown>;
}

export interface UserStat {
  id: string;
  email: string;
  name: string;
  isOwner: boolean;
  createdAt: number;
  lastSeen: number | null;
  signIns: number;
  chats: number;
  messages: number;
  tokens: number;
  cost: number;
  tokensToday: number;
  costToday: number;
  requestsToday: number;
  bytes: number;
  limits: AdminLimits;
}

interface LimitsRow {
  user_id: string;
  cpu_ms_per_day: number | bigint;
  memory_mb: number | bigint;
  disk_mb: number | bigint;
  requests_per_day: number | bigint;
  terminal_allowed: number | bigint;
  tokens_per_day: number | bigint | null;
  cost_per_day_usd: number | bigint | null;
  updated_at: number | bigint;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseCookies(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function dayKey(ts: number = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export class AdminService {
  private readonly db: StudioDB;
  private readonly dataDir: string;
  /** The one place that answers "is this account the admin". */
  private readonly identity: AdminIdentity;
  private readonly limitCache = new Map<string, { limits: AdminLimits; at: number }>();
  private readonly counters = new Map<string, { day: string; count: number }>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(db: StudioDB, dataDir: string, adminEmails: string[] = []) {
    this.db = db;
    this.dataDir = dataDir;
    this.identity = createAdminIdentity(db, adminEmails, {
      warn: (message) => {
        // Loud in the process log and in the panel's own log, so a fallback can
        // never be something that quietly happened.
        // eslint-disable-next-line no-console
        console.warn(`[admin] ${message}`);
        this.log('admin', { detail: message, meta: { allowlist: adminEmails } });
      },
    });
  }

  /** The admin allowlist, as configured. */
  get adminEmails(): string[] {
    return this.identity.emails;
  }

  /** Used by the routes that accept an ordinary app session as admin proof. */
  async isAdminUser(user: UserRow | null | undefined): Promise<boolean> {
    return this.identity.isAdmin(user);
  }

  async migrate(): Promise<void> {
    await this.db.sql.exec(adminSchema(this.db.dialect));
    // A deployment that had the panel before the usage caps keeps its table: add
    // the two cap columns in place instead of asking for a migration step.
    for (const statement of [
      'ALTER TABLE user_limits ADD COLUMN tokens_per_day BIGINT',
      'ALTER TABLE user_limits ADD COLUMN cost_per_day_usd REAL',
    ]) {
      try {
        await this.db.sql.exec(
          this.db.dialect === 'postgres' ? statement.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS') : statement,
        );
      } catch {
        /* column already present */
      }
    }
    await this.db.sql
      .prepare('DELETE FROM admin_sessions WHERE expires_at <= ?')
      .run(Date.now())
      .catch(() => undefined);
    // Rehydrate today's request counters so a redeploy does not reset a limit.
    try {
      const rows = (await this.db.sql
        .prepare('SELECT user_id, requests FROM daily_counters WHERE day = ?')
        .all(dayKey())) as any[];
      for (const row of rows) this.counters.set(String(row.user_id), { day: dayKey(), count: num(row.requests) });
    } catch {
      /* a fresh table has nothing to restore */
    }
    this.flushTimer = setInterval(() => {
      void this.flushCounters();
    }, 60_000);
    this.flushTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Admin sign-in
  // -------------------------------------------------------------------------

  private cookie(token: string, maxAgeSeconds: number, secure: boolean): string {
    return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure = true): string {
    return `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
  }

  /** Secure only when the request arrived over TLS, so a local run can sign in. */
  setCookie(res: { setHeader(name: string, value: string): void }, token: string, secure: boolean): void {
    res.setHeader('Set-Cookie', this.cookie(token, Math.floor(ADMIN_TTL_MS / 1000), secure));
  }

  /** Sign in with the owner's own account. Anyone else is refused here. */
  async login(emailRaw: string, password: string): Promise<{ token: string; user: UserRow } | { error: 'bad_credentials' | 'not_admin' }> {
    const email = String(emailRaw || '').trim().toLowerCase().slice(0, 200);
    const user = email ? await this.db.getUserByEmail(email) : null;
    if (!user || !verifyPassword(String(password || ''), user.password_hash)) return { error: 'bad_credentials' };
    if (!(await this.identity.isAdmin(user))) return { error: 'not_admin' };
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    await this.db.sql
      .prepare('INSERT INTO admin_sessions (token_hash, user_id, created_at, expires_at, last_seen) VALUES (?, ?, ?, ?, ?)')
      .run(tokenHash, user.id, now, now + ADMIN_TTL_MS, now);
    return { token, user };
  }

  private adminToken(req: Request): string {
    return parseCookies(req.headers.cookie)[ADMIN_COOKIE] || '';
  }

  /** The owner behind a live admin cookie, or null. Ownership is re-checked every time. */
  async resolve(req: Request): Promise<UserRow | null> {
    const token = this.adminToken(req);
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const row = (await this.db.sql
      .prepare('SELECT user_id, expires_at FROM admin_sessions WHERE token_hash = ?')
      .get(hash)) as any;
    if (!row || num(row.expires_at) <= Date.now()) return null;
    const user = await this.db.getUserById(String(row.user_id));
    if (!user || !(await this.identity.isAdmin(user))) return null;
    void this.db.sql
      .prepare('UPDATE admin_sessions SET last_seen = ? WHERE token_hash = ?')
      .run(Date.now(), hash)
      .catch(() => undefined);
    return user;
  }

  async logout(req: Request): Promise<void> {
    const token = this.adminToken(req);
    if (!token) return;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await this.db.sql.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hash);
  }

  /** The signed-in app account on this request, admin or not. Used only to refuse clearly. */
  async appAccount(req: Request): Promise<UserRow | null> {
    const token = parseCookies(req.headers.cookie)[APP_COOKIE];
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const row = (await this.db.sql
      .prepare('SELECT user_id, expires_at FROM auth_sessions WHERE token_hash = ?')
      .get(hash)) as any;
    if (!row || num(row.expires_at) <= Date.now()) return null;
    return this.db.getUserById(String(row.user_id));
  }

  // -------------------------------------------------------------------------
  // Limits
  // -------------------------------------------------------------------------

  async limitsFor(userId: string): Promise<AdminLimits> {
    if (!userId) return { ...DEFAULT_LIMITS };
    const cached = this.limitCache.get(userId);
    if (cached && Date.now() - cached.at < LIMIT_CACHE_MS) return cached.limits;
    const row = (await this.db.sql
      .prepare('SELECT * FROM user_limits WHERE user_id = ?')
      .get(userId)) as LimitsRow | null;
    const limits: AdminLimits = row
      ? {
          cpuMsPerDay: num(row.cpu_ms_per_day),
          memoryMb: num(row.memory_mb),
          diskMb: num(row.disk_mb),
          requestsPerDay: num(row.requests_per_day),
          terminalAllowed: num(row.terminal_allowed) !== 0,
          tokensPerDay: row.tokens_per_day === null || row.tokens_per_day === undefined ? null : Math.max(0, Math.round(num(row.tokens_per_day))),
          costPerDayUsd:
            row.cost_per_day_usd === null || row.cost_per_day_usd === undefined ? null : Math.max(0, num(row.cost_per_day_usd)),
          updatedAt: num(row.updated_at) || null,
        }
      : { ...DEFAULT_LIMITS };
    this.limitCache.set(userId, { limits, at: Date.now() });
    return limits;
  }

  async setLimits(userId: string, patch: Partial<AdminLimits>, actorId: string): Promise<AdminLimits> {
    const current = await this.limitsFor(userId);
    // A cap is either a number of tokens/dollars, null (follow the global
    // default) or 0 (no cap). Anything else is not a cap.
    const capNumber = (value: unknown, fallback: number | null, round: boolean): number | null => {
      if (value === null) return null;
      if (value === undefined) return fallback;
      const n = Number(value);
      if (!Number.isFinite(n)) return fallback;
      const clamped = Math.max(0, n);
      return round ? Math.round(clamped) : Math.round(clamped * 100) / 100;
    };
    const next: AdminLimits = {
      cpuMsPerDay: Math.max(0, Math.round(num(patch.cpuMsPerDay ?? current.cpuMsPerDay))),
      memoryMb: Math.max(0, Math.round(num(patch.memoryMb ?? current.memoryMb))),
      diskMb: Math.max(0, Math.round(num(patch.diskMb ?? current.diskMb))),
      requestsPerDay: Math.max(0, Math.round(num(patch.requestsPerDay ?? current.requestsPerDay))),
      terminalAllowed: patch.terminalAllowed === undefined ? current.terminalAllowed : !!patch.terminalAllowed,
      tokensPerDay: capNumber(patch.tokensPerDay, current.tokensPerDay, true),
      costPerDayUsd: capNumber(patch.costPerDayUsd, current.costPerDayUsd, false),
      updatedAt: Date.now(),
    };
    const params = [
      next.cpuMsPerDay,
      next.memoryMb,
      next.diskMb,
      next.requestsPerDay,
      next.terminalAllowed ? 1 : 0,
      next.tokensPerDay,
      next.costPerDayUsd,
      next.updatedAt,
      actorId,
    ];
    const updated = await this.db.sql
      .prepare(
        `UPDATE user_limits SET cpu_ms_per_day = ?, memory_mb = ?, disk_mb = ?, requests_per_day = ?, terminal_allowed = ?, tokens_per_day = ?, cost_per_day_usd = ?, updated_at = ?, updated_by = ? WHERE user_id = ?`,
      )
      .run(...params, userId);
    if (!updated.changes) {
      await this.db.sql
        .prepare(
          `INSERT INTO user_limits (cpu_ms_per_day, memory_mb, disk_mb, requests_per_day, terminal_allowed, tokens_per_day, cost_per_day_usd, updated_at, updated_by, user_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...params, userId);
    }
    this.limitCache.delete(userId);
    this.log('limit', {
      userId,
      actorId,
      detail: `limits set: cpu ${next.cpuMsPerDay}ms/day, memory ${next.memoryMb}MB, disk ${next.diskMb}MB, requests ${next.requestsPerDay}/day, terminal ${next.terminalAllowed ? 'on' : 'off'}, tokens ${next.tokensPerDay === null ? 'default' : next.tokensPerDay}/day, cost ${next.costPerDayUsd === null ? 'default' : '$' + next.costPerDayUsd}/day`,
    });
    return next;
  }

  // -------------------------------------------------------------------------
  // Usage caps: the deployment-wide default every account follows
  // -------------------------------------------------------------------------

  async usageCapDefaults(): Promise<{ tokensPerDay: number; costPerDayUsd: number; updatedAt: number | null }> {
    const rows = (await this.db.sql
      .prepare('SELECT key, value, updated_at FROM admin_settings WHERE key IN (?, ?)')
      .all(USAGE_CAP_SETTINGS.tokens, USAGE_CAP_SETTINGS.cost)) as any[];
    const map = new Map<string, { value: string; updatedAt: number }>();
    for (const row of rows || []) map.set(String(row.key), { value: String(row.value), updatedAt: num(row.updated_at) });
    const tokens = map.get(USAGE_CAP_SETTINGS.tokens);
    const cost = map.get(USAGE_CAP_SETTINGS.cost);
    return {
      tokensPerDay: tokens ? Math.max(0, Math.round(num(tokens.value))) : DEFAULT_USAGE_CAP.tokensPerDay,
      costPerDayUsd: cost ? Math.max(0, num(cost.value)) : DEFAULT_USAGE_CAP.costPerDayUsd,
      updatedAt: Math.max(tokens?.updatedAt || 0, cost?.updatedAt || 0) || null,
    };
  }

  async setUsageCapDefaults(
    patch: { tokensPerDay?: unknown; costPerDayUsd?: unknown },
    actorId: string,
  ): Promise<{ tokensPerDay: number; costPerDayUsd: number; updatedAt: number | null }> {
    const current = await this.usageCapDefaults();
    const next = {
      tokensPerDay:
        patch.tokensPerDay === undefined ? current.tokensPerDay : Math.max(0, Math.round(num(patch.tokensPerDay))),
      costPerDayUsd:
        patch.costPerDayUsd === undefined ? current.costPerDayUsd : Math.max(0, Math.round(num(patch.costPerDayUsd) * 100) / 100),
    };
    const now = Date.now();
    for (const [key, value] of [
      [USAGE_CAP_SETTINGS.tokens, next.tokensPerDay],
      [USAGE_CAP_SETTINGS.cost, next.costPerDayUsd],
    ] as const) {
      const updated = await this.db.sql
        .prepare('UPDATE admin_settings SET value = ?, updated_at = ?, updated_by = ? WHERE key = ?')
        .run(String(value), now, actorId, key);
      if (!updated.changes) {
        await this.db.sql
          .prepare('INSERT INTO admin_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)')
          .run(key, String(value), now, actorId);
      }
    }
    this.log('limit', {
      actorId,
      detail: `usage cap default set: ${next.tokensPerDay} tokens/day, $${next.costPerDayUsd}/day`,
    });
    return { ...next, updatedAt: now };
  }

  // -------------------------------------------------------------------------
  // Per-day request counting (enforced on every /api call)
  // -------------------------------------------------------------------------

  noteRequest(userId: string): number {
    const day = dayKey();
    const bucket = this.counters.get(userId);
    if (!bucket || bucket.day !== day) {
      this.counters.set(userId, { day, count: 1 });
      return 1;
    }
    bucket.count += 1;
    return bucket.count;
  }

  requestsToday(userId: string): number {
    const bucket = this.counters.get(userId);
    if (!bucket || bucket.day !== dayKey()) return 0;
    return bucket.count;
  }

  private async flushCounters(): Promise<void> {
    for (const [userId, bucket] of this.counters) {
      try {
        const updated = await this.db.sql
          .prepare('UPDATE daily_counters SET requests = ? WHERE user_id = ? AND day = ?')
          .run(bucket.count, userId, bucket.day);
        if (!updated.changes) {
          await this.db.sql
            .prepare('INSERT INTO daily_counters (user_id, day, requests) VALUES (?, ?, ?)')
            .run(userId, bucket.day, bucket.count);
        }
      } catch {
        /* counters are advisory; a failed flush must not break a request */
      }
    }
  }

  /** Bytes under one directory, bounded so a runaway workspace cannot hang the panel. */
  private dirBytes(dir: string): number {
    const root = path.resolve(this.dataDir);
    const target = path.resolve(dir);
    if (!target.startsWith(root)) return 0;
    let total = 0;
    let seen = 0;
    const walk = (current: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (seen++ > MAX_WALK_ENTRIES) return;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            total += fs.statSync(full).size;
          } catch {
            /* a file that vanished mid-walk is not worth failing over */
          }
        }
      }
    };
    walk(target);
    return total;
  }

  /**
   * Disk the account actually holds. Chats keep their workspace at
   * data/workspaces/<sessionId>, while terminal shells live under
   * data/workspaces/<ownerId>/<sessionId>, so both are counted.
   */
  async workspaceBytes(ownerId: string): Promise<number> {
    const safeOwner = String(ownerId || '').replace(/[^A-Za-z0-9_-]/g, '');
    if (!safeOwner) return 0;
    let total = this.dirBytes(path.join(this.dataDir, 'workspaces', safeOwner));
    try {
      const rows = (await this.db.sql.prepare('SELECT workspace_dir FROM sessions WHERE owner_id = ?').all(ownerId)) as any[];
      for (const row of rows) {
        if (row?.workspace_dir) total += this.dirBytes(String(row.workspace_dir));
      }
    } catch {
      /* a storage figure that cannot be read is not worth failing the page over */
    }
    return total;
  }

  // -------------------------------------------------------------------------
  // Audit log
  // -------------------------------------------------------------------------

  log(kind: LogKind, entry: LogEntry): void {
    const detail = redactForLog(entry.detail, 600);
    let meta = '';
    if (entry.meta) {
      try {
        meta = JSON.stringify(entry.meta).slice(0, 600);
      } catch {
        meta = '';
      }
    }
    void this.db.sql
      .prepare('INSERT INTO system_log (kind, user_id, actor_id, detail, meta, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(kind, entry.userId ?? null, entry.actorId ?? null, detail, meta, Date.now())
      .catch(() => undefined);
  }

  async logs(filter: { kind?: string; userId?: string; q?: string; limit?: number }): Promise<any[]> {
    const where: string[] = [];
    const params: any[] = [];
    if (filter.kind) {
      where.push('l.kind = ?');
      params.push(filter.kind);
    }
    if (filter.userId) {
      where.push('l.user_id = ?');
      params.push(filter.userId);
    }
    if (filter.q) {
      where.push('l.detail LIKE ?');
      params.push(`%${filter.q.slice(0, 120)}%`);
    }
    const limit = Math.min(500, Math.max(1, Math.round(num(filter.limit) || 200)));
    const rows = (await this.db.sql
      .prepare(
        `SELECT l.id, l.kind, l.user_id, l.actor_id, l.detail, l.created_at, u.email
         FROM system_log l LEFT JOIN users u ON u.id = l.user_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY l.id DESC LIMIT ${limit}`,
      )
      .all(...params)) as any[];
    return rows.map((r) => ({
      id: num(r.id),
      kind: String(r.kind || ''),
      userId: r.user_id ? String(r.user_id) : null,
      email: r.email ? String(r.email) : null,
      actorId: r.actor_id ? String(r.actor_id) : null,
      detail: String(r.detail || ''),
      createdAt: num(r.created_at),
    }));
  }

  async logKinds(): Promise<{ kind: string; count: number }[]> {
    const rows = (await this.db.sql
      .prepare('SELECT kind, COUNT(*) AS n FROM system_log GROUP BY kind ORDER BY n DESC')
      .all()) as any[];
    return rows.map((r) => ({ kind: String(r.kind || ''), count: num(r.n) }));
  }

  // -------------------------------------------------------------------------
  // Usage and cost
  // -------------------------------------------------------------------------

  async usage(days: number): Promise<{
    days: { date: string; requests: number; tokens: number; cost: number }[];
    users: { id: string; email: string; requests: number; tokens: number; cost: number }[];
    providers: { id: string; name: string; requests: number; tokens: number; cost: number }[];
    models: { providerId: string; modelId: string; requests: number; tokens: number; cost: number }[];
    purposes: { purpose: string; requests: number; tokens: number; cost: number }[];
  }> {
    const window = Math.min(90, Math.max(1, Math.round(days || 14)));
    const since = Date.now() - window * DAY_MS;
    const rows = (await this.db.sql
      .prepare(
        `SELECT l.created_at, l.provider_id, l.model_id, l.purpose, l.total_tokens, l.cost, c.owner_id
         FROM usage_log l LEFT JOIN sessions c ON c.id = l.session_id
         WHERE l.created_at >= ?`,
      )
      .all(since)) as any[];

    const dayMap = new Map<string, { date: string; requests: number; tokens: number; cost: number }>();
    for (let i = window - 1; i >= 0; i--) {
      const date = dayKey(Date.now() - i * DAY_MS);
      dayMap.set(date, { date, requests: 0, tokens: 0, cost: 0 });
    }
    const userMap = new Map<string, { id: string; email: string; requests: number; tokens: number; cost: number }>();
    const providerMap = new Map<string, { id: string; name: string; requests: number; tokens: number; cost: number }>();
    const modelMap = new Map<string, { providerId: string; modelId: string; requests: number; tokens: number; cost: number }>();
    const purposeMap = new Map<string, { purpose: string; requests: number; tokens: number; cost: number }>();

    const emails = new Map<string, string>();
    for (const u of await this.db.listUsers()) emails.set(u.id, u.email);

    for (const row of rows) {
      const tokens = num(row.total_tokens);
      const cost = num(row.cost);
      const day = dayMap.get(dayKey(num(row.created_at)));
      if (day) {
        day.requests += 1;
        day.tokens += tokens;
        day.cost += cost;
      }
      const ownerId = row.owner_id ? String(row.owner_id) : '';
      const userKey = ownerId || '__unattributed__';
      const user = userMap.get(userKey) || {
        id: ownerId,
        email: ownerId ? emails.get(ownerId) || ownerId : 'غير منسوب',
        requests: 0,
        tokens: 0,
        cost: 0,
      };
      user.requests += 1;
      user.tokens += tokens;
      user.cost += cost;
      userMap.set(userKey, user);

      const providerId = String(row.provider_id || 'unknown');
      const provider = providerMap.get(providerId) || { id: providerId, name: providerId, requests: 0, tokens: 0, cost: 0 };
      provider.requests += 1;
      provider.tokens += tokens;
      provider.cost += cost;
      providerMap.set(providerId, provider);

      const modelKey = `${providerId}::${String(row.model_id || 'unknown')}`;
      const model = modelMap.get(modelKey) || {
        providerId,
        modelId: String(row.model_id || 'unknown'),
        requests: 0,
        tokens: 0,
        cost: 0,
      };
      model.requests += 1;
      model.tokens += tokens;
      model.cost += cost;
      modelMap.set(modelKey, model);

      const purpose = String(row.purpose || 'chat');
      const bucket = purposeMap.get(purpose) || { purpose, requests: 0, tokens: 0, cost: 0 };
      bucket.requests += 1;
      bucket.tokens += tokens;
      bucket.cost += cost;
      purposeMap.set(purpose, bucket);
    }

    const providerNames = new Map<string, string>();
    for (const p of await this.db.listProviderRows()) providerNames.set(p.id, p.name);
    for (const provider of providerMap.values()) provider.name = providerNames.get(provider.id) || provider.name;

    const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
    return {
      days: [...dayMap.values()].map((d) => ({ ...d, cost: round(d.cost) })),
      users: [...userMap.values()].sort((a, b) => b.cost - a.cost).map((u) => ({ ...u, cost: round(u.cost) })),
      providers: [...providerMap.values()].sort((a, b) => b.cost - a.cost).map((p) => ({ ...p, cost: round(p.cost) })),
      models: [...modelMap.values()].sort((a, b) => b.cost - a.cost).slice(0, 20).map((m) => ({ ...m, cost: round(m.cost) })),
      purposes: [...purposeMap.values()].sort((a, b) => b.cost - a.cost).map((p) => ({ ...p, cost: round(p.cost) })),
    };
  }

  async userStats(): Promise<UserStat[]> {
    const users = await this.db.listUsers();
    // "Today" is the UTC day, the same day the usage caps count and the same day
    // the usage chart buckets, so the panel and the cap never disagree.
    const todayStart = Math.floor(Date.now() / DAY_MS) * DAY_MS;

    const chatsByUser = new Map<string, number>();
    for (const row of (await this.db.sql
      .prepare('SELECT owner_id, COUNT(*) AS n FROM sessions GROUP BY owner_id')
      .all()) as any[]) {
      chatsByUser.set(String(row.owner_id || ''), num(row.n));
    }
    const messagesByUser = new Map<string, number>();
    for (const row of (await this.db.sql
      .prepare('SELECT c.owner_id AS uid, COUNT(*) AS n FROM messages m JOIN sessions c ON c.id = m.session_id GROUP BY c.owner_id')
      .all()) as any[]) {
      messagesByUser.set(String(row.uid || ''), num(row.n));
    }
    const usageByUser = new Map<string, { tokens: number; cost: number }>();
    for (const row of (await this.db.sql
      .prepare(
        `SELECT c.owner_id AS uid, COALESCE(SUM(l.total_tokens),0) AS tokens, COALESCE(SUM(l.cost),0) AS cost
         FROM usage_log l LEFT JOIN sessions c ON c.id = l.session_id GROUP BY c.owner_id`,
      )
      .all()) as any[]) {
      usageByUser.set(String(row.uid || ''), { tokens: num(row.tokens), cost: num(row.cost) });
    }
    const todayByUser = new Map<string, { tokens: number; cost: number }>();
    for (const row of (await this.db.sql
      .prepare(
        `SELECT c.owner_id AS uid, COALESCE(SUM(l.total_tokens),0) AS tokens, COALESCE(SUM(l.cost),0) AS cost
         FROM usage_log l LEFT JOIN sessions c ON c.id = l.session_id WHERE l.created_at >= ? GROUP BY c.owner_id`,
      )
      .all(todayStart)) as any[]) {
      todayByUser.set(String(row.uid || ''), { tokens: num(row.tokens), cost: num(row.cost) });
    }
    const sessionsByUser = new Map<string, { lastSeen: number | null; signIns: number }>();
    for (const row of (await this.db.sql
      .prepare('SELECT user_id, MAX(last_seen) AS last_seen, COUNT(*) AS n FROM auth_sessions GROUP BY user_id')
      .all()) as any[]) {
      sessionsByUser.set(String(row.user_id || ''), { lastSeen: num(row.last_seen) || null, signIns: num(row.n) });
    }

    const out: UserStat[] = [];
    for (const user of users) {
      const usage = usageByUser.get(user.id) || { tokens: 0, cost: 0 };
      const today = todayByUser.get(user.id) || { tokens: 0, cost: 0 };
      const sessions = sessionsByUser.get(user.id) || { lastSeen: null, signIns: 0 };
      out.push({
        id: user.id,
        email: user.email,
        name: user.name,
        isOwner: await this.identity.isAdmin(user),
        createdAt: user.created_at,
        lastSeen: sessions.lastSeen,
        signIns: sessions.signIns,
        chats: chatsByUser.get(user.id) || 0,
        messages: messagesByUser.get(user.id) || 0,
        tokens: usage.tokens,
        cost: Math.round(usage.cost * 1_000_000) / 1_000_000,
        tokensToday: today.tokens,
        costToday: Math.round(today.cost * 1_000_000) / 1_000_000,
        requestsToday: this.requestsToday(user.id),
        bytes: await this.workspaceBytes(user.id),
        limits: await this.limitsFor(user.id),
      });
    }
    return out;
  }

  async revokeSessions(userId: string): Promise<number> {
    const result = await this.db.sql.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId);
    await this.db.sql.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(userId);
    return result.changes;
  }
}
