import type { StudioDB } from '../db';

/**
 * Per-account daily usage caps.
 *
 * The admin panel has always shown what each account spends (tokens and dollars,
 * per day) but nothing acted on it: an account could run all day. These caps make
 * the number real - a daily token cap and a daily cost cap, stored per account
 * with a global default for accounts that have no cap of their own.
 *
 * Two rules keep it predictable:
 * - The counting day is the UTC day, the same day the panel charts and the same
 *   day the free tier counts, so "today" means one thing everywhere. The cap
 *   resets at 00:00 UTC, and every message says when.
 * - 0 means "no cap". A missing value means "follow the global default". The
 *   owner's account follows the default only when he sets one, so a fresh
 *   deployment never locks the person who runs it out of his own studio.
 *
 * Spending is read from the usage ledger (usage_log joined to the session's
 * owner), which is the same source the panel reads: there is one number, and it
 * is the one that stops the run.
 */

export const USAGE_CAP_SETTINGS = {
  tokens: 'usage_cap_tokens_per_day',
  cost: 'usage_cap_cost_per_day_usd',
} as const;

/** The default for any account that has no cap of its own: 200k tokens and $1 a day. */
export const DEFAULT_USAGE_CAP = { tokensPerDay: 200_000, costPerDayUsd: 1 };

const DAY_MS = 86_400_000;

/** Start of the counting day (00:00 UTC) for an instant. */
export function usageCapDayStart(now: number = Date.now()): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

/** The moment the current day's allowance comes back: the next 00:00 UTC. */
export function usageCapResetAt(now: number = Date.now()): number {
  return usageCapDayStart(now) + DAY_MS;
}

export interface UsageCapLimits {
  /** 0 = no cap. */
  tokensPerDay: number;
  /** 0 = no cap. */
  costPerDayUsd: number;
  /** Where the numbers came from, for the panel. */
  source: 'account' | 'default' | 'none';
}

export interface UsageCapStatus {
  capped: boolean;
  /** Which cap was reached first, if any. */
  reason: 'tokens' | 'cost' | null;
  tokensUsed: number;
  tokensLimit: number;
  costUsed: number;
  costLimit: number;
  /** The counting day, YYYY-MM-DD (UTC). */
  day: string;
  /** When the allowance comes back (epoch ms). */
  resetAt: number;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function thousands(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function money(value: number): string {
  return `$${(Math.round(value * 100) / 100).toFixed(2)}`;
}

function resetStamp(resetAt: number): string {
  return `${new Date(resetAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * The one sentence the user reads when a cap stops them: what they used, what
 * the cap is, and when it comes back. Arabic first for this app's default
 * language, English for the same state in the other.
 */
export function usageCapMessage(status: UsageCapStatus, lang: 'ar' | 'en'): string {
  const parts: string[] = [];
  if (status.tokensLimit > 0) {
    parts.push(
      lang === 'ar'
        ? `${thousands(status.tokensUsed)} من ${thousands(status.tokensLimit)} توكن`
        : `${thousands(status.tokensUsed)} of ${thousands(status.tokensLimit)} tokens`,
    );
  }
  if (status.costLimit > 0) {
    parts.push(
      lang === 'ar'
        ? `${money(status.costUsed)} من ${money(status.costLimit)}`
        : `${money(status.costUsed)} of ${money(status.costLimit)}`,
    );
  }
  const used = parts.join(lang === 'ar' ? ' و' : ' and ');
  if (lang === 'ar') {
    return `وصلت لحد الاستخدام اليومي لحسابك: استخدمت ${used} النهاردة. الحد بيتجدد ${resetStamp(status.resetAt)} (12 بالليل UTC). كلّم الأدمن لو محتاج حد أعلى.`;
  }
  return `This account reached today's usage limit: ${used} used today. The limit resets at ${resetStamp(status.resetAt)} (00:00 UTC). Ask the admin for a higher limit.`;
}

export class UsageCapService {
  constructor(private readonly db: StudioDB) {}

  /** The global default, from the admin settings table (falls back to the built-in one). */
  async defaults(): Promise<{ tokensPerDay: number; costPerDayUsd: number }> {
    try {
      const rows = (await this.db.sql
        .prepare('SELECT key, value FROM admin_settings WHERE key IN (?, ?)')
        .all(USAGE_CAP_SETTINGS.tokens, USAGE_CAP_SETTINGS.cost)) as any[];
      const map = new Map<string, string>();
      for (const row of rows || []) map.set(String(row.key), String(row.value));
      const tokens = map.get(USAGE_CAP_SETTINGS.tokens);
      const cost = map.get(USAGE_CAP_SETTINGS.cost);
      return {
        tokensPerDay: tokens === undefined ? DEFAULT_USAGE_CAP.tokensPerDay : Math.max(0, num(tokens)),
        costPerDayUsd: cost === undefined ? DEFAULT_USAGE_CAP.costPerDayUsd : Math.max(0, num(cost)),
      };
    } catch {
      return { ...DEFAULT_USAGE_CAP };
    }
  }

  /**
   * The caps that apply to one account: its own numbers when it has any, the
   * global default when it does not, and no cap at all for the owner unless he
   * set one.
   */
  async limitsFor(userId: string | null): Promise<UsageCapLimits> {
    const defaults = await this.defaults();
    if (!userId) return { ...defaults, source: 'default' };
    let own: { tokens: number | null; cost: number | null } | null = null;
    let isOwner = false;
    try {
      const row = (await this.db.sql
        .prepare('SELECT tokens_per_day, cost_per_day_usd FROM user_limits WHERE user_id = ?')
        .get(userId)) as any;
      if (row) {
        own = {
          tokens: row.tokens_per_day === null || row.tokens_per_day === undefined ? null : Math.max(0, num(row.tokens_per_day)),
          cost: row.cost_per_day_usd === null || row.cost_per_day_usd === undefined ? null : Math.max(0, num(row.cost_per_day_usd)),
        };
      }
    } catch {
      /* a deployment without the admin tables yet: no per-account row */
    }
    try {
      const user = await this.db.getUserById(userId);
      isOwner = !!user?.is_owner;
    } catch {
      isOwner = false;
    }
    if (own && (own.tokens !== null || own.cost !== null)) {
      const tokens = own.tokens ?? (isOwner ? 0 : defaults.tokensPerDay);
      const cost = own.cost ?? (isOwner ? 0 : defaults.costPerDayUsd);
      return { tokensPerDay: tokens, costPerDayUsd: cost, source: 'account' };
    }
    // Nothing set for this account: the owner stays uncapped, everyone else
    // follows the deployment's default.
    if (isOwner) return { tokensPerDay: 0, costPerDayUsd: 0, source: 'none' };
    return { ...defaults, source: 'default' };
  }

  /** What the account has spent today, from the usage ledger. */
  async usedToday(userId: string | null, now: number = Date.now()): Promise<{ tokens: number; cost: number }> {
    if (!userId) return { tokens: 0, cost: 0 };
    try {
      const row = (await this.db.sql
        .prepare(
          `SELECT COALESCE(SUM(l.total_tokens), 0) AS tokens, COALESCE(SUM(l.cost), 0) AS cost
           FROM usage_log l JOIN sessions c ON c.id = l.session_id
           WHERE c.owner_id = ? AND l.created_at >= ?`,
        )
        .get(userId, usageCapDayStart(now))) as any;
      return { tokens: num(row?.tokens), cost: roundCost(num(row?.cost)) };
    } catch {
      return { tokens: 0, cost: 0 };
    }
  }

  /** The full picture for one account: its caps, its spend today, and whether it is stopped. */
  async check(userId: string | null, now: number = Date.now()): Promise<UsageCapStatus> {
    const limits = await this.limitsFor(userId);
    const used = await this.usedToday(userId, now);
    const overTokens = limits.tokensPerDay > 0 && used.tokens >= limits.tokensPerDay;
    const overCost = limits.costPerDayUsd > 0 && used.cost >= limits.costPerDayUsd;
    return {
      capped: overTokens || overCost,
      // Tokens are the usual wall; when both are reached the token cap is the
      // one a person can act on ("you used your tokens").
      reason: overTokens ? 'tokens' : overCost ? 'cost' : null,
      tokensUsed: used.tokens,
      tokensLimit: limits.tokensPerDay,
      costUsed: used.cost,
      costLimit: limits.costPerDayUsd,
      day: new Date(usageCapDayStart(now)).toISOString().slice(0, 10),
      resetAt: usageCapResetAt(now),
    };
  }
}
