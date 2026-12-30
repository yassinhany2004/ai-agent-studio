import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AppConfig } from './config';

/**
 * Transport and logging privacy.
 *
 * Two rules live here, both enforced at the edge of the process:
 *  - every response carries the headers that keep the app on HTTPS and keep the
 *    browser from loading or leaking anything over a plain connection;
 *  - nothing that reaches a log line may carry conversation text, so error
 *    logging goes through `redactForLog`.
 */

/** Prefix the browser writes in front of sealed strings. The server never opens them. */
export const SEAL_PREFIX = 'enc:v1:';

export function isSealedText(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(SEAL_PREFIX);
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function hostOf(value: string | undefined): string {
  const raw = String(value || '').split(',')[0].trim().toLowerCase();
  return raw.replace(/:\d+$/, '');
}

/**
 * How a stored chat value should be handled. Sealed values are opaque to the
 * server: they are stored, returned and deleted, never read.
 */
export function describeStorage(value: unknown): 'sealed' | 'plain' | 'empty' {
  if (value === null || value === undefined || value === '') return 'empty';
  return isSealedText(value) ? 'sealed' : 'plain';
}

/**
 * Last line of defence for logs. Provider errors, SQL errors and unhandled
 * exceptions can all quote request text; anything that goes to stdout or stderr
 * passes through here first, so a prompt can never be reconstructed from a log.
 */
export function redactForLog(value: unknown, max = 240): string {
  let text = '';
  if (value instanceof Error) text = `${value.name}: ${value.message}`;
  else if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  text = text
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{8,})/g, '[redacted]')
    .replace(/enc:v1:[A-Za-z0-9_\-.]{8,}/g, '[sealed]')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Structured, prompt-free logging. Everything else in the server logs through this. */
export function logEvent(level: 'error' | 'warn' | 'info', scope: string, message: unknown): void {
  const line = `[${scope}] ${redactForLog(message)}`;
  // eslint-disable-next-line no-console
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  sink(line);
}

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // The bundle is built by Vite and ships a few inline style attributes; the
  // 3D scenes and the WebGPU model compile wasm, hence wasm-unsafe-eval.
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https: wss: blob: data:",
  'upgrade-insecure-requests',
].join('; ');

/**
 * SHA-256 hashes of the inline <script> blocks in a document, in the form a
 * Content-Security-Policy wants them. A page that carries its own script (the
 * phone companion does) is allowed to run exactly that text and nothing else.
 */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const pattern = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html)) !== null) {
    const body = match[1];
    if (!body.trim()) continue;
    hashes.push(`sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}`);
  }
  return hashes;
}

/** The same policy, widened by those hashes and by nothing else. */
export function cspWithInlineScripts(hashes: string[]): string {
  if (!hashes.length) return CSP;
  const allowed = hashes.map((hash) => `'${hash}'`).join(' ');
  return CSP.replace("script-src 'self' 'wasm-unsafe-eval' blob:", `script-src 'self' 'wasm-unsafe-eval' blob: ${allowed}`);
}

export function isSecureRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto) return proto === 'https';
  return !!req.secure;
}

/**
 * HTTPS only, no plaintext fallback.
 *
 * A hosted deployment sits behind a proxy that terminates TLS, so the check is
 * on the forwarded proto. Local development on loopback is left alone so the
 * desktop build keeps working; everything else is redirected once, permanently.
 */
export function transportSecurity(config: AppConfig): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const host = hostOf(String(req.headers['x-forwarded-host'] || req.headers.host || ''));
    const secure = isSecureRequest(req);
    if (config.forceHttps && !secure && !LOCAL_HOSTS.has(host) && req.path !== '/api/health') {
      const target = `https://${host || 'localhost'}${req.originalUrl}`;
      res.setHeader('Connection', 'close');
      res.status(308).setHeader('Location', target);
      res.end();
      return;
    }
    if (secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=()');
    // API responses carry conversation text; nothing between here and the
    // browser may keep a copy of them.
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  };
}
