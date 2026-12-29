import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { AuthStatus } from '../shared/types';

/**
 * Optional shared access-code gate for hosted deployments.
 *
 * When AI_AGENT_STUDIO_ACCESS_CODE is unset the app behaves exactly like the
 * local single-user studio (no login). When it is set, every /api route except
 * health/about/auth requires a signed HttpOnly cookie issued by /api/auth/login.
 * Each browser/device gets its own cookie, so every device signs in separately
 * while sharing the same hosted workspace if desired.
 */

const COOKIE_NAME = 'aias_auth';
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

export const AUTH_PUBLIC_API = new Set([
  '/api/health',
  '/api/about',
  '/api/auth/status',
  '/api/auth/login',
  '/api/auth/logout',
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

function sign(code: string, expiresAt: number): string {
  const sig = crypto.createHmac('sha256', digest(code)).update(`aias-auth:v1:${expiresAt}`).digest('base64url');
  return `${expiresAt}.${sig}`;
}

function verifyToken(code: string, token: string | undefined): boolean {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  if (!Number.isFinite(exp) || exp <= Date.now() || exp > Date.now() + TOKEN_TTL_MS + 60_000) return false;
  const expected = sign(code, exp);
  return safeEqual(token, expected);
}

function clientKey(req: Request): string {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

export interface AccessGate {
  required: boolean;
  status(req: Request): AuthStatus;
  middleware(req: Request, res: Response, next: NextFunction): void;
  login(req: Request, res: Response): void;
  logout(req: Request, res: Response): void;
}

export function createAccessGate(accessCode: string): AccessGate {
  const code = String(accessCode || '').trim();
  const required = code.length > 0;
  const failures = new Map<string, { count: number; resetAt: number }>();

  const isAuthenticated = (req: Request): boolean => {
    if (!required) return true;
    return verifyToken(code, parseCookies(req.headers.cookie)[COOKIE_NAME]);
  };

  return {
    required,
    status(req) {
      const authenticated = isAuthenticated(req);
      const payload: AuthStatus & { gate?: string } = { required, authenticated };
      if (required) payload.gate = 'access_code';
      return payload;
    },
    middleware(req, res, next) {
      if (!required || AUTH_PUBLIC_API.has(req.path)) {
        next();
        return;
      }
      if (isAuthenticated(req)) {
        next();
        return;
      }
      res.status(401).json({
        error: {
          code: 'AUTH_REQUIRED',
          message: 'Access code required. Sign in to continue.',
          messageAr: 'رمز الدخول مطلوب. سجّل الدخول للمتابعة.',
        },
      });
    },
    login(req, res) {
      if (!required) {
        res.json({ ok: true, status: { required: false, authenticated: true } });
        return;
      }
      const ip = clientKey(req);
      const now = Date.now();
      const bucket = failures.get(ip);
      if (bucket && bucket.resetAt > now && bucket.count >= MAX_FAILURES) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          error: {
            code: 'TOO_MANY_ATTEMPTS',
            message: `Too many wrong codes. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
            messageAr: `محاولات خاطئة كثيرة. حاول مجدداً بعد ${Math.ceil(retryAfter / 60)} دقيقة.`,
          },
        });
        return;
      }
      const submitted = typeof req.body?.code === 'string' ? req.body.code.slice(0, 300) : '';
      if (!submitted || !safeEqual(submitted, code)) {
        const current = bucket && bucket.resetAt > now ? bucket : { count: 0, resetAt: now + FAILURE_WINDOW_MS };
        current.count += 1;
        failures.set(ip, current);
        res.status(401).json({
          error: {
            code: 'INVALID_ACCESS_CODE',
            message: 'Incorrect access code.',
            messageAr: 'رمز الدخول غير صحيح.',
          },
        });
        return;
      }
      failures.delete(ip);
      const expiresAt = Date.now() + TOKEN_TTL_MS;
      const token = sign(code, expiresAt);
      // Behind the TLS proxy req.secure depends on the forwarded headers; a
      // request that arrives over https, or a deployment that terminates TLS in
      // front of the process, always gets the Secure attribute.
      const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}${secure}`,
      );
      res.json({ ok: true, status: { required: true, authenticated: true } });
    },
    logout(_req, res) {
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      res.json({ ok: true, status: { required, authenticated: !required } });
    },
  };
}
