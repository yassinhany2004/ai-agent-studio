/**
 * Pairing a phone to one running chat.
 *
 * The phone gets a short code, not an account session: opening
 * https://<host>/p/<code> links that phone to exactly one chat, with the code
 * expiring on its own. The code lives in memory, so a deploy or a restart drops
 * every open pairing - which is the behaviour we want for a credential that is
 * shown on a screen and typed on a phone.
 *
 * The grant carries two scopes: view (screen + activity) always, control (send
 * taps and keys) only when the desktop asked for it.
 */
import crypto from 'node:crypto';

export interface PairGrant {
  code: string;
  sessionId: string;
  ownerId: string;
  control: boolean;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  /** When the phone first opened the link. Null until a phone has, in fact, opened it. */
  phoneSeenAt: number | null;
  /** A short label for that phone, from its own user agent. Never a fingerprint. */
  device: string;
  /** When the code was traded for a session. A code is good for exactly one. */
  consumedAt: number | null;
  /** The phone's own session, so the desktop can still see it after it leaves /p. */
  deviceSessionHash: string | null;
}

/**
 * Six digits, no letters. The code is read off a screen and typed on a phone,
 * so it has to sit under a number pad - and it is the same shape as the app's
 * own pairing code, which is what people expect to type. Digits are a small
 * space, so a new code is checked against the live grants before it is handed
 * out; the TTL and the per-chat reuse rule keep the live set tiny.
 */
const CODE_LEN = 6;
const DEFAULT_TTL_MS = 3 * 60 * 60_000;

/**
 * A code is typed by hand, often with a space or a dash in the middle of it.
 * Strip anything that is not a letter or a digit and ignore case, so a code
 * already on someone's screen keeps working - including the older ones that
 * carried letters.
 */
function normalizeCode(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function makeCode(taken: Set<string>): string {
  for (let attempt = 0; attempt < 64; attempt++) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(CODE_LEN, '0');
    if (!taken.has(code)) return code;
  }
  // A million codes and a handful of live grants: this is unreachable, but a
  // duplicate is worse than a thrown error.
  throw new Error('pair_code_space_exhausted');
}

export class PairService {
  private grants = new Map<string, PairGrant>();
  /** Failed lookups per client address, so a code cannot be guessed by brute force. */
  private misses = new Map<string, { count: number; first: number }>();

  constructor(private ttlMs: number = DEFAULT_TTL_MS) {}

  create(sessionId: string, ownerId: string, control: boolean): PairGrant {
    this.sweep();
    const now = Date.now();
    // One live code per chat. Asking again while the code is still live keeps
    // that same code and only updates its scope: the pair dialog asks again
    // whenever the control box is ticked, and that must never invalidate a
    // code that is already on a phone.
    for (const grant of this.grants.values()) {
      if (grant.sessionId !== sessionId) continue;
      // A code that has already signed a phone in is spent: handing it back
      // would show a dead code next to a phone that is already connected.
      if (grant.consumedAt) continue;
      grant.control = control;
      grant.lastSeenAt = now;
      return grant;
    }
    const taken = new Set<string>();
    for (const [code, live] of this.grants) if (live.expiresAt > now) taken.add(code);
    const grant: PairGrant = {
      code: makeCode(taken),
      sessionId,
      ownerId,
      control,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      lastSeenAt: now,
      phoneSeenAt: null,
      device: '',
      consumedAt: null,
      deviceSessionHash: null,
    };
    this.grants.set(grant.code, grant);
    return grant;
  }

  /** Spend the code: it signed one device in, and it will not sign another. */
  consume(code: string, deviceSessionHash?: string): void {
    const grant = this.grants.get(normalizeCode(code));
    if (!grant) return;
    grant.consumedAt = Date.now();
    grant.lastSeenAt = grant.consumedAt;
    if (deviceSessionHash) grant.deviceSessionHash = deviceSessionHash;
  }

  /** The phone is using the app with the session the code gave it. */
  touchDevice(sessionHash: string): void {
    if (!sessionHash) return;
    const now = Date.now();
    for (const grant of this.grants.values()) {
      if (grant.deviceSessionHash && grant.deviceSessionHash === sessionHash) grant.lastSeenAt = now;
    }
  }

  /** The live code for one chat, for the page that is showing it. */
  forSession(sessionId: string): PairGrant | null {
    for (const grant of this.grants.values()) {
      if (grant.sessionId !== sessionId) continue;
      if (grant.consumedAt) continue;
      return grant;
    }
    return null;
  }

  /** Resolve a code, or null. Records misses per client for the rate limit. */
  lookup(rawCode: string, clientKey: string, device?: string): PairGrant | null {
    this.sweep();
    const code = normalizeCode(rawCode);
    const grant = this.grants.get(code);
    if (grant) {
      grant.lastSeenAt = Date.now();
      // The only caller of lookup is the /p surface, so this is the phone: it is
      // the moment the code on the screen becomes a real link, and the page that
      // showed the code can say so without the person telling it.
      if (!grant.phoneSeenAt) grant.phoneSeenAt = grant.lastSeenAt;
      if (device && !grant.device) grant.device = String(device).slice(0, 60);
      this.misses.delete(clientKey);
      return grant;
    }
    const now = Date.now();
    const entry = this.misses.get(clientKey);
    if (!entry || now - entry.first > 10 * 60_000) this.misses.set(clientKey, { count: 1, first: now });
    else entry.count += 1;
    return null;
  }

  blocked(clientKey: string): boolean {
    const entry = this.misses.get(clientKey);
    return !!entry && entry.count >= 20 && Date.now() - entry.first <= 10 * 60_000;
  }

  revoke(code: string): void {
    this.grants.delete(normalizeCode(code));
  }

  revokeSession(sessionId: string): void {
    for (const [code, grant] of this.grants) if (grant.sessionId === sessionId) this.grants.delete(code);
  }

  listForSession(sessionId: string): PairGrant[] {
    this.sweep();
    return [...this.grants.values()].filter((g) => g.sessionId === sessionId);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [code, grant] of this.grants) if (now >= grant.expiresAt) this.grants.delete(code);
    for (const [key, entry] of this.misses) if (now - entry.first > 10 * 60_000) this.misses.delete(key);
  }
}
