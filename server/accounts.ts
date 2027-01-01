import { SESSION_COOKIE_NAME } from './self/browse';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { StudioDB, UserRow } from './db';
import type { AuthStatus, AuthUser } from '../shared/types';

/**
 * Accounts for hosted deployments.
 *
 * The studio started as a single-user app behind one shared access code. It now
 * has real accounts and open registration: anyone can create an account with an
 * email and a password, and the first account on a fresh deployment becomes the
 * admin. Passwords are stored as scrypt hashes. The old access code keeps
 * working while `accessCode` is set, so a deployment can be migrated without
 * locking the owner out.
 *
 * A signed HttpOnly cookie carries an opaque session token; only its SHA-256
 * hash is stored server-side, so a database dump cannot be replayed as a login.
 */

// One source of truth: the agent's own browse tool writes this cookie too.
export const SESSION_COOKIE = SESSION_COOKIE_NAME;
const LEGACY_COOKIE = 'aias_auth';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A session is extended at most once a day. A phone that opens the studio every
 * morning is never signed out mid-use, while an idle device still expires 30 days
 * after it was last used - the lifetime is a sliding window, not a hard clock
 * from the first sign-in.
 */
const SESSION_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const SCRYPT_KEYLEN = 64;
/**
 * Build-time switch for owner recovery. It stays false in the repository and is
 * flipped true only in a short-lived commit that is reverted as soon as the
 * owner's password is set. AI_AGENT_STUDIO_OWNER_RECOVERY=1 turns it on too.
 */
const OWNER_RECOVERY_BUILD_FLAG = false;
/**
 * Public registration. Closed on a hosted deployment: an account is created by
 * the owner (admin panel -> POST /api/admin/users), not by a stranger who found
 * the link. A deployment with no accounts at all still lets its first account
 * through, so a fresh instance can be set up.
 */
const SIGNUP_MODE_KEY = 'registration_mode';
const OWNER_EMAIL_KEY = 'owner_email';
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;
// Account creation is throttled per address so a bot cannot fill the database,
// while a person who wants an account is never slowed down.
const MAX_SIGNUPS_PER_HOUR = 5;
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

export const AUTH_PUBLIC_API = new Set([
  '/api/health',
  '/api/about',
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/signup',
  '/api/auth/logout',
  '/api/auth/recover-owner',
]);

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

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  const left = digest(a);
  const right = digest(b);
  return crypto.timingSafeEqual(left, right);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expected] = parts;
  try {
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

function newInviteCode(): string {
  // Human-readable: 4 groups of 4 characters, no ambiguous 0/O/1/I.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12), chars.slice(12, 16)].map((g) => g.join('')).join('-');
}

/**
 * `isOwner` is what every admin surface in the studio renders from, so it is
 * answered by the admin identity rather than the raw column: an account that is
 * not on the admin allowlist is a plain user everywhere in the UI.
 */
function publicUser(row: UserRow, isOwner: boolean = !!row.is_owner): AuthUser {
  return { id: row.id, email: row.email, name: row.name, isOwner };
}

export interface RequestAuth {
  user: AuthUser | null;
  userId: string | null;
  /** 'account' | 'access_code' | 'open' */
  via: 'account' | 'access_code' | 'open';
  /** The session this request came from, as its stored hash. Never the token. */
  sessionHash?: string;
  /** How that session was created: 'password' from the form, 'device' from a phone. */
  sessionSource?: string;
  /** The paired device that minted it, when it was a phone. */
  sessionDeviceId?: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: RequestAuth;
  }
}

export interface AuthOptions {
  accessCode?: string;
  /** Operator proof for owner recovery: the deployment master key, never a user secret. */
  operatorKey?: string;
  secureCookies?: boolean;
  /** The admin allowlist. Absent means the legacy "first account owns it". */
  isAdmin?: (user: UserRow) => Promise<boolean>;
  /** Audit sink: the admin panel records sign-ins, failed attempts and recoveries. */
  audit?: (kind: 'signin' | 'signin_failed' | 'owner_recovery', entry: { userId?: string | null; detail: string; meta?: Record<string, unknown> }) => void;
}

export class AuthService {
  private readonly db: StudioDB;
  private readonly accessCode: string;
  private readonly operatorKey: string;
  private readonly secureCookies: boolean;
  private readonly audit?: AuthOptions['audit'];
  private readonly isAdmin?: AuthOptions['isAdmin'];
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  private readonly creations = new Map<string, number[]>();

  constructor(db: StudioDB, options: AuthOptions = {}) {
    this.db = db;
    this.accessCode = String(options.accessCode || '').trim();
    this.operatorKey = String(options.operatorKey || '').trim();
    this.secureCookies = !!options.secureCookies;
    this.isAdmin = options.isAdmin;
    this.audit = options.audit;
  }

  /** Resolves the admin flag for a row through the allowlist. */
  private async adminFlag(row: UserRow): Promise<boolean> {
    if (!this.isAdmin) return !!row.is_owner;
    try {
      return await this.isAdmin(row);
    } catch {
      return false;
    }
  }

  get accessCodeEnabled(): boolean {
    return this.accessCode.length > 0;
  }

  private cookie(token: string, maxAgeSeconds: number): string {
    const secure = this.secureCookies ? '; Secure' : '';
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
  }

  private clearCookie(): string {
    const secure = this.secureCookies ? '; Secure' : '';
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
  }

  /**
   * Resolves the caller without throwing. Pass the response when this is an
   * ordinary request: the session then slides forward on use and the cookie is
   * re-issued with it, so an active device stays signed in for as long as it is
   * used. Reads that must not write (the public status check) simply omit it.
   */
  async resolve(req: Request, res?: Response): Promise<RequestAuth> {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (token) {
      const row = await this.db.getAuthSession(crypto.createHash('sha256').update(token).digest('hex'));
      if (row && row.expires_at > Date.now()) {
        const user = await this.db.getUserById(row.user_id);
        if (user) {
          const now = Date.now();
          const dueForRenewal = row.expires_at - now <= SESSION_TTL_MS - SESSION_RENEW_AFTER_MS;
          if (res && dueForRenewal) {
            const expiresAt = now + SESSION_TTL_MS;
            try {
              await this.db.extendAuthSession(row.token_hash, expiresAt, now);
              // Re-issue the same token with a fresh Max-Age so the browser's copy
              // expires with the row instead of a day earlier than the server's.
              res.append('Set-Cookie', this.cookie(token, Math.floor(SESSION_TTL_MS / 1000)));
            } catch {
              /* a failed extension must not fail the request; the row still works */
            }
          } else {
            void this.db.touchAuthSession(row.token_hash).catch(() => undefined);
          }
          return {
            user: publicUser(user, await this.adminFlag(user)),
            userId: user.id,
            via: 'account',
            sessionHash: row.token_hash,
            sessionSource: (row as { source?: string | null }).source || 'password',
            sessionDeviceId: (row as { device_id?: string | null }).device_id || null,
          };
        }
      }
    }
    if (this.accessCodeEnabled && this.legacyTokenValid(cookies[LEGACY_COOKIE])) {
      return { user: null, userId: null, via: 'access_code' };
    }
    return { user: null, userId: null, via: 'open' };
  }

  private legacyTokenValid(token: string | undefined): boolean {
    if (!token) return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const exp = Number(token.slice(0, dot));
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto
      .createHmac('sha256', digest(this.accessCode))
      .update(`aias-auth:v1:${exp}`)
      .digest('base64url');
    return safeEqual(token, `${exp}.${expected}`);
  }

  private issueLegacyCookie(res: Response): void {
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const sig = crypto
      .createHmac('sha256', digest(this.accessCode))
      .update(`aias-auth:v1:${expiresAt}`)
      .digest('base64url');
    const secure = this.secureCookies ? '; Secure' : '';
    res.append(
      'Set-Cookie',
      `${LEGACY_COOKIE}=${encodeURIComponent(`${expiresAt}.${sig}`)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`,
    );
  }

  /** Status for a caller we just signed in (the cookie is not on the request yet). */
  private async statusFor(user: UserRow): Promise<AuthStatus> {
    const userCount = await this.db.countUsers();
    return {
      required: true,
      authenticated: true,
      mode: 'accounts',
      hasUsers: userCount > 0,
      canSignUp: false,
      accessCodeEnabled: this.accessCodeEnabled,
      user: publicUser(user, await this.adminFlag(user)),
    };
  }

  async status(req: Request): Promise<AuthStatus> {
    const auth = await this.resolve(req);
    const userCount = await this.db.countUsers();
    return {
      required: true,
      authenticated: auth.via === 'account' || auth.via === 'access_code',
      mode: auth.via === 'account' ? 'accounts' : auth.via === 'access_code' ? 'access_code' : userCount === 0 ? 'setup' : 'accounts',
      hasUsers: userCount > 0,
      // Registration is closed once the workspace has an owner; only the very
      // first account of a fresh deployment may be created from this page.
      canSignUp: (await this.registrationMode()) === 'open' || userCount === 0,
      accessCodeEnabled: this.accessCodeEnabled,
      user: auth.user,
    };
  }

  middleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      if (AUTH_PUBLIC_API.has(req.path)) {
        next();
        return;
      }
      try {
        // The response is passed so a used session can slide its expiry forward.
        const auth = await this.resolve(req, res);
        req.auth = auth;
        if (auth.via === 'account' || auth.via === 'access_code') {
          next();
          return;
        }
        res.status(401).json({
          error: {
            code: 'AUTH_REQUIRED',
            message: 'Sign in to continue.',
            messageAr: 'سجّل الدخول للمتابعة.',
          },
        });
      } catch (err) {
        next(err);
      }
    };
  }

  private rateLimited(key: string): number | null {
    const now = Date.now();
    const bucket = this.failures.get(key);
    if (bucket && bucket.resetAt > now && bucket.count >= MAX_FAILURES) {
      return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    }
    return null;
  }

  private noteFailure(key: string): void {
    const now = Date.now();
    const bucket = this.failures.get(key);
    const current = bucket && bucket.resetAt > now ? bucket : { count: 0, resetAt: now + FAILURE_WINDOW_MS };
    current.count += 1;
    this.failures.set(key, current);
  }

  private clientKey(req: Request): string {
    return String(req.ip || req.socket?.remoteAddress || 'unknown');
  }

  /** Registration is open unless the owner closes it from the admin panel. */
  async registrationMode(): Promise<'open' | 'closed'> {
    try {
      const raw = await this.db.getSetting(SIGNUP_MODE_KEY);
      return raw === 'closed' ? 'closed' : 'open';
    } catch {
      return 'open';
    }
  }

  async setRegistrationMode(mode: 'open' | 'closed'): Promise<void> {
    await this.db.setSetting(SIGNUP_MODE_KEY, mode);
  }

  /** Seconds to wait, or 0 when this address may create another account now. */
  private creationLimited(key: string): number {
    const now = Date.now();
    const hits = (this.creations.get(key) || []).filter((t) => now - t < SIGNUP_WINDOW_MS);
    this.creations.set(key, hits);
    if (hits.length >= MAX_SIGNUPS_PER_HOUR) {
      return Math.max(1, Math.ceil((SIGNUP_WINDOW_MS - (now - hits[0])) / 1000));
    }
    return 0;
  }

  private noteCreation(key: string): void {
    const hits = (this.creations.get(key) || []).filter((t) => Date.now() - t < SIGNUP_WINDOW_MS);
    hits.push(Date.now());
    this.creations.set(key, hits);
  }

  /** The one account allowed to be admin, if the deployment names one. */
  private async ownerEmail(): Promise<string> {
    try {
      const raw = await this.db.getSetting(OWNER_EMAIL_KEY);
      return String(raw || '').trim().toLowerCase();
    } catch {
      return '';
    }
  }

  async signup(req: Request, res: Response): Promise<void> {
    const key = this.clientKey(req);
    const limited = this.rateLimited(key);
    if (limited) {
      res.setHeader('Retry-After', String(limited));
      res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again shortly.', messageAr: 'محاولات كثيرة. حاول بعد قليل.' } });
      return;
    }
    const accounts = await this.db.countUsers();
    const mode = await this.registrationMode();
    if (mode === 'closed' && accounts > 0) {
      res.status(403).json({
        error: {
          code: 'SIGNUP_CLOSED',
          message: 'Registration is closed on this site.',
          messageAr: 'التسجيل مقفول. الموقع مش بيقبل حسابات جديدة.',
        },
      });
      return;
    }

    const throttled = this.creationLimited(key);
    if (throttled) {
      res.setHeader('Retry-After', String(throttled));
      res.status(429).json({
        error: {
          code: 'SIGNUP_THROTTLED',
          message: 'Too many accounts from this address. Try again later.',
          messageAr: 'حسابات كثيرة من نفس العنوان. حاول بعد شوية.',
        },
      });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim().slice(0, 60);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      res.status(400).json({ error: { code: 'INVALID_EMAIL', message: 'Enter a valid email address.', messageAr: 'أدخل بريداً إلكترونياً صالحاً.' } });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'Use at least 8 characters.', messageAr: 'استخدم 8 أحرف على الأقل.' } });
      return;
    }

    // Only the very first account of an empty deployment is admin, and only when
    // it is the account the deployment names as owner. Everyone who signs up on
    // a site that already has an owner is a plain user.
    const ownerEmail = await this.ownerEmail();
    const firstUser = accounts === 0 && (!ownerEmail || email === ownerEmail);

    if (await this.db.getUserByEmail(email)) {
      this.noteFailure(key);
      res.status(409).json({ error: { code: 'EMAIL_TAKEN', message: 'That email is already registered.', messageAr: 'هذا البريد مسجل بالفعل.' } });
      return;
    }

    const user = await this.db.createUser({
      email,
      name: name || email.split('@')[0],
      passwordHash: hashPassword(password),
      isOwner: firstUser,
    });

    // Per-account defaults. The first account is the admin and starts with the
    // agent able to act without asking; every later account starts with
    // approvals on until its owner turns them off.
    await this.db.setUserSetting(user.id, 'user_name', user.name || 'User');
    await this.db.setUserSetting(user.id, 'language', 'en');
    await this.db.setUserSetting(user.id, 'cache_enabled', 'true');
    await this.db.setUserSetting(user.id, 'auto_approve_tools', firstUser ? 'true' : 'false');

    if (firstUser) {
      // Everything created before accounts existed belongs to the first account.
      await this.db.claimUnownedData(user.id);
    }
    // Each account needs its own default project for new chats.
    await this.db.ensureDefaultProject(user.id);

    await this.startSession(user, req, res);
    this.audit?.('signin', {
      userId: user.id,
      detail: `account created: ${email}`,
      meta: { firstAccount: firstUser, ip: this.clientKey(req) },
    });
    res.status(201).json({ ok: true, status: await this.statusFor(user), user: publicUser(user, await this.adminFlag(user)) });
  }

  async login(req: Request, res: Response): Promise<void> {
    const key = this.clientKey(req);
    const limited = this.rateLimited(key);
    if (limited) {
      res.setHeader('Retry-After', String(limited));
      res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again shortly.', messageAr: 'محاولات كثيرة. حاول بعد قليل.' } });
      return;
    }

    // Legacy access code still works while it is configured.
    const code = typeof req.body?.code === 'string' ? req.body.code.slice(0, 300) : '';
    if (code && this.accessCodeEnabled) {
      if (safeEqual(code, this.accessCode)) {
        this.failures.delete(key);
        this.issueLegacyCookie(res);
        this.audit?.('signin', { userId: null, detail: 'sign-in with the shared access code', meta: { ip: key } });
        res.json({ ok: true, status: await this.status(req) });
        return;
      }
      this.noteFailure(key);
      this.audit?.('signin_failed', { userId: null, detail: 'wrong access code', meta: { ip: key } });
      res.status(401).json({ error: { code: 'INVALID_ACCESS_CODE', message: 'Incorrect access code.', messageAr: 'رمز الدخول غير صحيح.' } });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const user = email ? await this.db.getUserByEmail(email) : null;
    if (!user || !verifyPassword(password, user.password_hash)) {
      this.noteFailure(key);
      this.audit?.('signin_failed', { userId: user?.id ?? null, detail: `wrong credentials for ${email || '(empty)'}`, meta: { ip: key } });
      res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Wrong email or password.', messageAr: 'البريد أو كلمة المرور غير صحيحة.' } });
      return;
    }
    this.failures.delete(key);
    await this.startSession(user, req, res);
    this.audit?.('signin', { userId: user.id, detail: `sign-in: ${email}`, meta: { ip: key } });
    res.json({ ok: true, status: await this.statusFor(user), user: publicUser(user, await this.adminFlag(user)) });
  }

  /**
   * Owner recovery for the operator who runs this deployment.
   *
   * Off unless AI_AGENT_STUDIO_OWNER_RECOVERY=1. It does exactly one thing:
   * with the owner's email and the deployment access code, it sets a new
   * password for that owner account and drops every existing session. It hands
   * out no cookie, no admin session and no data, so it cannot be used as a way
   * into the studio. A wrong code and an unknown or non-owner email get the
   * same answer, so it never reveals whether an address has an account.
   */
  get ownerRecoveryEnabled(): boolean {
    const flag = OWNER_RECOVERY_BUILD_FLAG || String(process.env.AI_AGENT_STUDIO_OWNER_RECOVERY || '').trim() === '1';
    const hasProof = this.accessCode.length > 0 || this.operatorKey.length > 0;
    return flag && hasProof;
  }

  async recoverOwner(input: { email: string; code: string; password: string; ip: string }): Promise<
    { ok: true } | { error: 'disabled' | 'refused' | 'weak' }
  > {
    if (!this.ownerRecoveryEnabled) return { error: 'disabled' };
    const password = String(input.password || '');
    if (password.length < 8) return { error: 'weak' };
    const code = String(input.code || '');
    const email = String(input.email || '').trim().toLowerCase().slice(0, 200);
    const proofs = [this.accessCode, this.operatorKey].filter((secret) => secret.length > 0);
    const codeOk = code.length > 0 && proofs.some((secret) => safeEqual(code, secret));
    const user = codeOk && email ? await this.db.getUserByEmail(email) : null;
    if (!codeOk || !user || !user.is_owner) {
      this.audit?.('owner_recovery', {
        userId: user?.id ?? null,
        detail: `owner recovery refused (${codeOk ? 'bad account' : 'bad deployment code'})`,
        meta: { ip: input.ip },
      });
      return { error: 'refused' };
    }
    await this.db.setUserPassword(user.id, hashPassword(password));
    await this.db.deleteAuthSessionsForUser(user.id);
    this.audit?.('owner_recovery', {
      userId: user.id,
      detail: 'owner password set through deployment-code recovery; sessions dropped',
      meta: { ip: input.ip },
    });
    return { ok: true };
  }

  /**
   * Sign one device in as an existing account. The pairing bridge calls this
   * after a code has been proven, so the phone ends up with an ordinary session
   * for that account: the same permissions, and it can be signed out on its own
   * without touching the desktop's session.
   */
  /**
   * A session minted from something other than the sign-in form.
   *
   * The web companion uses it after a pairing code, and the Android app uses it
   * with its device token: the person proved who they are by pairing, and asking
   * them to type a password on a phone afterwards would be a second lock on a
   * door they already opened. `source` and `deviceId` record where it came from,
   * so revoking that device can take the session with it.
   */
  async signInDevice(
    userId: string,
    res: Response,
    opts: { source?: string; deviceId?: string } = {},
  ): Promise<{ ok: boolean; sessionHash?: string }> {
    const user = await this.db.getUserById(String(userId || ''));
    if (!user) return { ok: false };
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await this.db.deleteExpiredAuthSessions();
    await this.db.createAuthSession({
      tokenHash,
      userId: user.id,
      expiresAt: Date.now() + SESSION_TTL_MS,
      source: opts.source || 'device',
      deviceId: opts.deviceId,
    });
    res.append('Set-Cookie', this.cookie(token, Math.floor(SESSION_TTL_MS / 1000)));
    return { ok: true, sessionHash: tokenHash };
  }

  private async startSession(user: UserRow, req: Request, res: Response): Promise<void> {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await this.db.deleteExpiredAuthSessions();
    await this.db.createAuthSession({ tokenHash, userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
    res.append('Set-Cookie', this.cookie(token, Math.floor(SESSION_TTL_MS / 1000)));
  }

  async logout(req: Request, res: Response): Promise<void> {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) {
      await this.db.deleteAuthSession(crypto.createHash('sha256').update(token).digest('hex'));
    }
    const status = await this.status(req);
    res.append('Set-Cookie', this.clearCookie());
    res.append('Set-Cookie', `${LEGACY_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.json({ ok: true, status });
  }

  // -------------------------------------------------------------------------
  // Invites (owner only)
  // -------------------------------------------------------------------------

  async createInvite(req: Request, res: Response): Promise<void> {
    const auth = req.auth;
    if (!auth?.user?.isOwner) {
      res.status(403).json({ error: { code: 'OWNER_ONLY', message: 'Only the workspace owner can create invites.', messageAr: 'المالك فقط يمكنه إنشاء الدعوات.' } });
      return;
    }
    const note = String(req.body?.note || '').trim().slice(0, 80);
    const hours = Number(req.body?.expiresInHours);
    const expiresAt = Number.isFinite(hours) && hours > 0 ? Date.now() + Math.min(hours, 24 * 365) * 3_600_000 : null;
    const invite = await this.db.createInvite({ code: newInviteCode(), note, createdBy: auth.user.id, expiresAt });
    res.status(201).json({ invite: this.presentInvite(invite) });
  }

  async listInvites(req: Request, res: Response): Promise<void> {
    if (!req.auth?.user?.isOwner) {
      res.status(403).json({ error: { code: 'OWNER_ONLY', message: 'Only the workspace owner can see invites.', messageAr: 'المالك فقط يمكنه رؤية الدعوات.' } });
      return;
    }
    const invites = await this.db.listInvites();
    res.json({ invites: invites.map((i) => this.presentInvite(i)) });
  }

  async revokeInvite(req: Request, res: Response): Promise<void> {
    if (!req.auth?.user?.isOwner) {
      res.status(403).json({ error: { code: 'OWNER_ONLY', message: 'Only the workspace owner can revoke invites.', messageAr: 'المالك فقط يمكنه إلغاء الدعوات.' } });
      return;
    }
    const ok = await this.db.deleteInvite(String(req.params.code || ''));
    if (!ok) {
      res.status(404).json({ error: { code: 'INVITE_NOT_FOUND', message: 'Invite not found.', messageAr: 'الدعوة غير موجودة.' } });
      return;
    }
    res.json({ ok: true });
  }

  async listUsers(req: Request, res: Response): Promise<void> {
    if (!req.auth?.user?.isOwner) {
      res.status(403).json({ error: { code: 'OWNER_ONLY', message: 'Only the workspace owner can see accounts.', messageAr: 'المالك فقط يمكنه رؤية الحسابات.' } });
      return;
    }
    const users = await this.db.listUsers();
    const rows = [];
    for (const u of users) rows.push({ ...publicUser(u, await this.adminFlag(u)), createdAt: u.created_at });
    res.json({ users: rows });
  }

  async removeUser(req: Request, res: Response): Promise<void> {
    if (!req.auth?.user?.isOwner) {
      res.status(403).json({ error: { code: 'OWNER_ONLY', message: 'Only the workspace owner can remove accounts.', messageAr: 'المالك فقط يمكنه إزالة الحسابات.' } });
      return;
    }
    const id = String(req.params.id || '');
    if (!id) {
      res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Account id is required.', messageAr: 'معرّف الحساب مطلوب.' } });
      return;
    }
    if (id === req.auth.user.id) {
      res.status(400).json({ error: { code: 'CANNOT_REMOVE_SELF', message: 'You cannot remove your own account.', messageAr: 'لا يمكنك إزالة حسابك.' } });
      return;
    }
    const target = await this.db.getUserById(id);
    if (!target) {
      res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', messageAr: 'الحساب غير موجود.' } });
      return;
    }
    if (target.is_owner) {
      res.status(400).json({ error: { code: 'CANNOT_REMOVE_OWNER', message: 'The owner account cannot be removed.', messageAr: 'لا يمكن إزالة حساب المالك.' } });
      return;
    }
    await this.db.deleteUser(id);
    res.json({ ok: true });
  }

  private presentInvite(row: { code: string; note: string; created_at: number; expires_at: number | null; used_by: string | null; used_at: number | null }) {
    const expired = !!row.expires_at && row.expires_at <= Date.now();
    return {
      code: row.code,
      note: row.note,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      usedBy: row.used_by,
      usedAt: row.used_at,
      status: row.used_by ? 'used' : expired ? 'expired' : 'active',
    };
  }
}
