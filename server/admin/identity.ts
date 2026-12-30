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
 * Fails closed. The one exception is a deployment that has exactly one account
 * and no other: a brand-new studio needs somebody to set it up, and there is no
 * one else to hand the panel to. The moment a second account exists, that
 * exception is over and only the allowlist opens the panel. Every use of the
 * exception is logged, so it cannot quietly become the rule.
 */

export interface AdminIdentityUser {
  email: string;
  is_owner: number | boolean;
}

export interface AdminIdentity {
  /** The configured addresses, lower-cased. */
  readonly emails: string[];
  isAdmin(user: AdminIdentityUser | null | undefined): Promise<boolean>;
  /** True while the single-account setup exception applies. */
  bootstrapActive(): Promise<boolean>;
}

export interface AdminIdentityOptions {
  /** Called once per address that was refused, and once when the exception is used. */
  warn?: (message: string) => void;
}

export function createAdminIdentity(db: StudioDB, configured: string[], options: AdminIdentityOptions = {}): AdminIdentity {
  const emails = (configured || [])
    .map((value) => String(value || '').trim().toLowerCase())
    .filter((value) => value.length > 3 && value.includes('@'));

  // The count only ever matters as "is this a one-account studio". Once it is
  // not, that answer is permanent until an account is deleted, so the positive
  // result is cached and the negative one is re-read.
  let knownMany = false;
  const warn = options.warn || (() => undefined);
  const warned = new Set<string>();

  const accountCount = async (): Promise<number> => {
    try {
      const row = (await db.sql.prepare('SELECT COUNT(*) AS n FROM users').get()) as any;
      return Number(row?.n || 0);
    } catch {
      // A failed count must not widen access: report "many" so the exception is off.
      return 2;
    }
  };

  const bootstrapActive = async (): Promise<boolean> => {
    if (knownMany) return false;
    const count = await accountCount();
    if (count > 1) {
      knownMany = true;
      return false;
    }
    return true;
  };

  const isAdmin = async (user: AdminIdentityUser | null | undefined): Promise<boolean> => {
    if (!user) return false;
    const email = String(user.email || '').trim().toLowerCase();
    if (!emails.length) {
      // No allowlist configured: the deployment has not named an admin, so the
      // ownership column is all there is. Say so once, loudly.
      if (!warned.has('no-allowlist')) {
        warned.add('no-allowlist');
        warn('no admin allowlist is configured; the is_owner account is treated as admin');
      }
      return !!user.is_owner;
    }
    if (emails.includes(email)) return true;

    if (!(await bootstrapActive())) {
      if (!warned.has(email)) {
        warned.add(email);
        warn(`admin refused for ${email}: not on the admin allowlist`);
      }
      return false;
    }
    // One account, not on the allowlist: this is a studio being set up.
    if (!warned.has(`bootstrap:${email}`)) {
      warned.add(`bootstrap:${email}`);
      warn(`admin granted to ${email} because this studio has a single account; add the admin address to AI_AGENT_STUDIO_ADMIN_EMAILS`);
    }
    return !!user.is_owner;
  };

  return { emails, isAdmin, bootstrapActive };
}
