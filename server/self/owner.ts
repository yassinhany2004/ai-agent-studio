/**
 * Who may change the product's own source.
 *
 * The first version of this gate asked "does this session have no ownerId?",
 * on the assumption that the deployment owner's sessions carry none. They do
 * not: a session stores the id of the account that created it, owner included,
 * so the owner was refused by his own product - a permission rule that read as
 * deliberate and was a bug.
 *
 * The rule is now the real one: the owner is the account flagged as the
 * deployment owner, or one whose email is in the configured admin list. No
 * accounts at all (a local, single-user deployment) counts as the owner. An id
 * nobody can resolve is refused, because the safe answer to "I cannot tell" is
 * no.
 *
 * Kept pure so both halves can be asserted: the owner gets through, and a
 * session that is not the owner does not.
 */

export interface OwnerRecord {
  isOwner: boolean;
  email?: string | null;
}

/** How the caller resolves an account id. Returns null when the id is unknown. */
export type OwnerLookup = (ownerId: string) => Promise<OwnerRecord | null>;

export interface OwnerGate {
  /** The session's account id, or null/empty for a deployment with no accounts. */
  ownerId?: string | null;
  lookup?: OwnerLookup;
  /** Configured owner addresses, the same list the admin surfaces use. */
  adminEmails?: string[];
}

export async function isDeploymentOwner(gate: OwnerGate): Promise<boolean> {
  const id = String(gate.ownerId ?? '').trim();
  // No accounts: nothing to compare against, and the deployment is one person.
  if (!id) return true;
  // An id we cannot resolve is not an owner. Refusing here is the safe failure.
  if (!gate.lookup) return false;
  let record: OwnerRecord | null = null;
  try {
    record = await gate.lookup(id);
  } catch {
    return false;
  }
  if (!record) return false;
  if (record.isOwner) return true;
  const email = String(record.email || '').trim().toLowerCase();
  if (!email) return false;
  return (gate.adminEmails || []).some((candidate) => String(candidate || '').trim().toLowerCase() === email);
}
