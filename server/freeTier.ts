import type { StudioDB } from './db';

/**
 * Guard for the shared free endpoint.
 *
 * The free tier is one anonymous endpoint shared by the whole server: about a
 * hundred replies a day for everybody using it. Registration is open, so
 * without a counter the first account to arrive could spend the whole day's
 * allowance before anyone else gets a turn. Free replies are therefore counted
 * per account and per UTC day, which is when the endpoint resets, and the
 * server keeps a ceiling of its own just under the endpoint's.
 */

/** What the free endpoint allows for the whole server, per UTC day. */
export const FREE_TIER_SHARED_DAILY = 100;
/** How many of those replies one account may use in a day. */
export const FREE_TIER_PER_ACCOUNT_DAILY = 10;
/** The server stops handing out free replies here, leaving headroom for retries. */
export const FREE_TIER_SERVER_CEILING = 90;

export function isFreeTierProvider(provider: { baseUrl?: string | null; name?: string | null } | null | undefined): boolean {
  const url = String(provider?.baseUrl || '').toLowerCase();
  const name = String(provider?.name || '').toLowerCase();
  return url.includes('pollinations.ai') || name.includes('(free)') || name.includes('free tier');
}

/** The counting day: UTC, matching the endpoint's own reset at 00:00 UTC. */
export function freeTierDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface FreeTierDecision {
  allowed: boolean;
  /** Why a reply was refused: this account's cap, or the server's ceiling. */
  reason: 'account' | 'server' | null;
  used: number;
  limit: number;
}

/**
 * Counts one free reply against the account and the day, or refuses it.
 *
 * The owner's account and single-user installs (no account on the session) are
 * not capped per account: they still count towards the server ceiling.
 */
export async function consumeFreeTierReply(db: StudioDB, userId: string | null, now = Date.now()): Promise<FreeTierDecision> {
  const day = freeTierDay(now);
  const accountId = userId || 'local';
  const used = await db.getFreeTierUsed(accountId, day);
  const user = userId ? await db.getUserById(userId) : null;
  const cappedPerAccount = !!user && !user.is_owner;

  if (cappedPerAccount && used >= FREE_TIER_PER_ACCOUNT_DAILY) {
    return { allowed: false, reason: 'account', used, limit: FREE_TIER_PER_ACCOUNT_DAILY };
  }
  const dayTotal = await db.getFreeTierDayTotal(day);
  if (dayTotal >= FREE_TIER_SERVER_CEILING) {
    return { allowed: false, reason: 'server', used, limit: FREE_TIER_SERVER_CEILING };
  }
  await db.addFreeTierReply(accountId, day);
  return { allowed: true, reason: null, used: used + 1, limit: FREE_TIER_PER_ACCOUNT_DAILY };
}
