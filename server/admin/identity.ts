import type { StudioDB } from '../db';

/**
 * Who counts as the admin.
 *
 * The studio used to answer that with the `is_owner` column alone: the first
 * account on a fresh deployment owned everything. That is a property of the
 * database, not a decision - any row that ends up with the flag gets the panel.
 *
 * So the admin is an email allowlist. `AI_AGENT_STUDIO_ADMIN_EMAILS` holds it
 * (comma-separated, case-insensitive); the deployment's default is the owner's
 * own address. Everything else - the panel API, the panel page, and the
 * `isOwner` flag the studio UI renders from - is answered by this one predicate,
 * so a second account can never be shown an admin surface.
 *
 * Bootstrap: while no account with an allowlisted address exists yet (a fresh
 * database, or the owner signing up for the first time), the oldest `is_owner`
 * account is admitted, so the deployment can still be set up. As soon as the
 * allowlisted account exists, that fallback stops applying.
 */

export interface AdminIdentityUser {
  email: string;
  is_owner: number | boolean;
}

export interface AdminIdentity {
  /** The configured addresses, lower-cased. */
  readonly emails: string[];
  isAdmin(user: AdminIdentityUser | null | undefined): Promise<boolean>;
  /** True when an allowlisted account exists, so the fallback is off. */
  bound(): Promise<boolean>;
}

export function createAdminIdentity(db: StudioDB, configured: string[]): AdminIdentity {
  const emails = (configured || [])
    .map((value) => String(value || '').trim().toLowerCase())
    .filter((value) => value.length > 3 && value.includes('@'));
  let cached: { bound: boolean; at: number } | null = null;

  const bound = async (): Promise<boolean> => {
    if (!emails.length) return false;
    // Only the positive answer is cached: "no allowlisted account yet" is a
    // bootstrap state that ends the moment that account signs up, and caching it
    // would leave the previous owner holding the panel for the rest of the TTL.
    if (cached && cached.bound) return true;
    let found = false;
    try {
      const row = (await db.sql
        .prepare(`SELECT COUNT(*) AS n FROM users WHERE LOWER(email) IN (${emails.map(() => '?').join(', ')})`)
        .get(...emails)) as any;
      found = Number(row?.n || 0) > 0;
    } catch {
      // A failed lookup must not widen access: treat it as "bound" so the
      // fallback stays off.
      found = true;
    }
    cached = { bound: found, at: Date.now() };
    return found;
  };

  const isAdmin = async (user: AdminIdentityUser | null | undefined): Promise<boolean> => {
    if (!user) return false;
    const email = String(user.email || '').trim().toLowerCase();
    if (!emails.length) return !!user.is_owner;
    if (emails.includes(email)) return true;
    if (await bound()) return false;
    return !!user.is_owner;
  };

  return { emails, isAdmin, bound };
}
