/**
 * The agent's own eyes on its own product.
 *
 * The in-product browser starts on a blank profile, so every signed-in screen
 * of the product looked like a login page to the agent that was supposed to be
 * reviewing it. Handing it the owner's password would be one way to fix that,
 * and the wrong one: a password in the app is a password in every backup, every
 * log and every prompt.
 *
 * What it gets instead is a session the app mints for itself: a short-lived
 * auth session for the agent's own account, written straight into the browser's
 * cookie jar over CDP. Two properties matter and both are tested:
 *
 *   - The token never reaches the model. It is created here, hashed in the
 *     database like any other session, and typed into the browser by the
 *     server. The agent sees a page, never a credential.
 *   - It cannot be lifted out and used elsewhere. The cookie is HttpOnly (page
 *     JavaScript cannot read it), Secure, SameSite=Strict, bound to the
 *     deployment's own host, and it expires in minutes. `source: 'agent'` marks
 *     it, so the sessions list can show it and revoke it like any other.
 */
import crypto from 'node:crypto';

/** The session cookie's name, shared with the auth service so the two cannot drift. */
export const SESSION_COOKIE_NAME = 'aias_session';

/** How long an agent session lives. Short on purpose: it is minted per use. */
export const AGENT_SESSION_TTL_MS = 15 * 60_000;
export const AGENT_SESSION_MAX_TTL_MS = 30 * 60_000;

export interface MintedAgentSession {
  token: string;
  expiresAt: number;
}

export interface SessionStore {
  createAuthSession(input: { tokenHash: string; userId: string; expiresAt: number; source?: string }): Promise<void>;
}

export async function mintAgentSession(
  store: SessionStore,
  userId: string,
  ttlMs: number = AGENT_SESSION_TTL_MS,
): Promise<MintedAgentSession> {
  const id = String(userId || '').trim();
  if (!id) throw new Error('An agent session needs the account it acts for.');
  const ttl = Math.max(60_000, Math.min(Math.round(ttlMs), AGENT_SESSION_MAX_TTL_MS));
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = Date.now() + ttl;
  await store.createAuthSession({ tokenHash, userId: id, expiresAt, source: 'agent' });
  return { token, expiresAt };
}

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
  /** Seconds since the epoch, as CDP wants it. */
  expires: number;
}

/**
 * The cookie that carries that session, scoped to one host. A public URL that
 * is not https gets no Secure flag, because a Secure cookie on http is simply
 * never sent - and a session that silently does not work is worse than a plain
 * one on a local deployment.
 */
export function agentCookie(publicUrl: string, cookieName: string, session: MintedAgentSession): BrowserCookie {
  const url = new URL(publicUrl);
  return {
    name: cookieName,
    value: session.token,
    domain: url.hostname,
    path: '/',
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Strict',
    expires: Math.floor(session.expiresAt / 1000),
  };
}

/** What /api/auth/status says, read in the page, for the proof that it worked. */
export function describeSignedIn(status: unknown): string {
  const body = (status || {}) as { user?: { email?: string; name?: string; isOwner?: boolean }; authenticated?: boolean };
  const user = body.user;
  if (!user || !user.email) return 'not signed in';
  return `signed in as ${user.email}${user.isOwner ? ' (the owner)' : ''}`;
}
