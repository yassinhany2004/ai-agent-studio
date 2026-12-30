/**
 * The browser side of a pairing: the web companion.
 *
 * These routes live under /p, not /api, for one reason: they are authorised by
 * the pairing code itself, so they must be registered before the account wall
 * that covers /api. Nothing here reads the account cookie, and nothing here is
 * reachable without a live code.
 *
 * The page is a plain HTML file, not the SPA bundle: a phone on a weak
 * connection should get a screen and a list of steps, not 350 KB of app.
 *
 * What the companion does, all in the browser and with no install:
 *   - the conversation: the chat's messages, a message typed or spoken on the
 *     phone, and the reply streaming in as it is written;
 *   - the agent's screen, with the same adaptive stream the desktop panel uses;
 *   - the activity log: what the agent is doing, in order, plus the terminal;
 *   - voice: speak a message (browser recogniser, or a recording sent to the
 *     server) and have the reply read back;
 *   - installability: its own manifest and a scoped service worker, so the page
 *     can sit on the home screen next to the other apps with no APK and no
 *     signing.
 */
import type { Express, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { PairGrant, PairService } from './service';
import type { ScreenHub } from '../screen/hub';
import type { EventBus } from '../events';
import type { BrowserService } from '../browser/service';
import type { LiveEvent, PendingApproval } from '../../shared/types';
import { cspWithInlineScripts, inlineScriptHashes } from '../privacy';
import { readClip, speak, transcribePcm, type VoiceOptions } from '../voice';

/** One message as the phone may see it: no sealed ciphertext, no tool plumbing. */
export interface PairMessageView {
  id: number;
  role: string;
  content: string;
  at: number;
  name?: string;
}

export interface PairHistory {
  ok: boolean;
  error?: string;
  /** True when the account is locked, so the conversation cannot leave the computer. */
  locked?: boolean;
  messages: PairMessageView[];
}

export interface PairSayResult {
  ok: boolean;
  error?: string;
  messageId?: number;
  runId?: string;
}

export interface PairDeps {
  pair: PairService;
  hub: ScreenHub;
  bus: EventBus;
  browser: BrowserService;
  /** screenKey(sessionId) from the browser service. */
  keyFor: (sessionId: string) => string;
  /** Session title plus whether the agent is running right now. */
  sessionInfo: (sessionId: string) => Promise<{ id: string; title: string; active: boolean } | null>;
  distDir: string;
  /**
   * The conversation, the stop button, approvals and voice. Optional on
   * purpose: a host that wires only the screen still serves a working viewer,
   * and the companion answers "not available" for the parts it did not wire
   * instead of failing to build.
   */
  /**
   * Trade a proven code for an ordinary session on that account. The bridge
   * page uses it; it grants nothing the account could not already do, and the
   * code is spent by it.
   */
  signInDevice?: (userId: string, res: Response) => Promise<{ ok: boolean; sessionHash?: string }>;
  /** The chat's messages, or a "locked" answer instead of ciphertext. */
  history?: (sessionId: string, ownerId: string) => Promise<PairHistory>;
  /** A message typed or spoken on the phone, sent into the chat as the user. */
  say?: (sessionId: string, ownerId: string, content: string) => Promise<PairSayResult>;
  stop?: (sessionId: string) => boolean;
  approvals?: (sessionId: string) => Promise<PendingApproval[]>;
  decide?: (sessionId: string, approvalId: string, approve: boolean) => boolean;
  voice?: VoiceOptions;
}

/**
 * A short name for the phone that opened the link, from its own user agent.
 * Enough for a person to recognise the device in front of them, nothing more.
 */
function deviceLabel(req: Request): string {
  const ua = String(req.headers['user-agent'] || '');
  const os = /iPhone|iPad|iPod/i.test(ua)
    ? 'iPhone'
    : /Android/i.test(ua)
      ? 'Android'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Macintosh|Mac OS X/i.test(ua)
          ? 'Mac'
          : '';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /CriOS|Chrome\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : '';
  if (os && browser) return browser + ' · ' + os;
  return os || browser || 'هاتف';
}

function clientKey(req: Request): string {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
}

function sseHead(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  noStore(res);
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
}

/** Arabic for every way a message from the phone can be refused. */
const SAY_ERRORS: Record<string, string> = {
  run_active: 'الوكيل لسه شغال. استنى يخلص أو دوس «وقف».',
  locked: 'الحساب مقفول: المحادثة دي بتتكتب وتتقرا من الكمبيوتر بس.',
  no_model: 'مفيش موديل متظبط للجلسة دي. اختاره من الإعدادات على الكمبيوتر.',
  empty: 'اكتب حاجة الأول.',
  too_long: 'الرسالة طويلة أوي.',
  session_gone: 'الجلسة دي مابقتش موجودة.',
};

/**
 * The companion's own service worker. Served from /p/sw.js with a scope of /p/,
 * so it covers every pairing link and never touches the studio's own app shell.
 * It caches the page and its icons for an offline open; streams, state and the
 * voice endpoints are never cached, because they must be live.
 */
const SW_JS = `/* AI Agent Studio companion: shell cache only. */
var CACHE = 'aias-companion-v1';
var LIVE = /\\/(state|messages|say|stop|live|stream|input|voice|approvals)(\\/|$)/;
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});
self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/p') !== 0) return;
  if (LIVE.test(url.pathname)) return;
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {});
        return res;
      }).catch(function () {
        return caches.match(req).then(function (hit) { return hit || caches.match('/p') || new Response('offline', { status: 503 }); });
      })
    );
    return;
  }
  event.respondWith(
    caches.match(req).then(function (hit) {
      return hit || fetch(req).then(function (res) {
        if (res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copy); }).catch(function () {}); }
        return res;
      }).catch(function () { return hit; });
    })
  );
});
`;

export function mountPairRoutes(app: Express, deps: PairDeps): void {
  const { pair, hub, bus, browser } = deps;

  const resolve = (req: Request): PairGrant | null => {
    if (pair.blocked(clientKey(req))) return null;
    const grant = pair.lookup(req.params.code, clientKey(req), deviceLabel(req));
    // A spent code signed a device in once; it is not a key to anything else.
    return grant && !grant.consumedAt ? grant : null;
  };

  // ---------------------------------------------------------------------------
  // The page itself: /p asks for a code, /p/<code> is the companion.
  // ---------------------------------------------------------------------------
  const page = (_req: Request, res: Response) => {
    noStore(res);
    const file = path.join(deps.distDir, 'pair.html');
    if (fs.existsSync(file)) {
      // The whole companion is one inline script, and the deployment-wide CSP
      // refuses inline scripts. Serve this page with the same policy plus the
      // hashes of exactly the scripts it carries, so the phone runs it and a
      // stray inline script still cannot.
      const html = fs.readFileSync(file, 'utf8');
      res.setHeader('Content-Security-Policy', cspWithInlineScripts(inlineScriptHashes(html)));
      res.type('html').send(html);
      return;
    }
    res.status(503).type('html').send(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="font:16px system-ui;padding:24px;background:#0b0f14;color:#e8eef6">' +
        '<h1 style="font-size:18px">Companion page is missing from this build.</h1></body>',
    );
  };

  app.get('/p', page);
  app.get('/p/', page);

  // Registered before /p/:code, so a file name is never read as a code.
  app.get('/p/sw.js', (_req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    // The worker sits at /p/sw.js; the header is what lets it own /p/ instead of /p/sw.js/.
    res.setHeader('Service-Worker-Allowed', '/p/');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.send(SW_JS);
  });

  app.get('/p/:code', page);

  // ---------------------------------------------------------------------------
  // Installable: one manifest per pairing, scoped to /p/.
  // ---------------------------------------------------------------------------
  app.get('/p/:code/manifest.webmanifest', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    noStore(res);
    res.type('application/manifest+json').json({
      name: 'مساعد AI Agent Studio',
      short_name: 'المساعد',
      description: 'محادثة الوكيل وشاشته وسجل شغله من المتصفح، من غير تطبيق.',
      id: `/p/${code}`,
      start_url: `/p/${code}`,
      scope: '/p/',
      display: 'standalone',
      display_override: ['standalone', 'minimal-ui'],
      orientation: 'portrait',
      background_color: '#0a0a0b',
      theme_color: '#0a0a0b',
      lang: 'ar',
      dir: 'rtl',
      categories: ['productivity', 'utilities'],
      prefer_related_applications: false,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    });
  });

  // ---------------------------------------------------------------------------
  // Session state, screen stream and live events (unchanged contract).
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // The bridge: a proven code becomes a normal session on that account, and the
  // phone is sent to the app itself. One code, one sign-in.
  // ---------------------------------------------------------------------------
  app.post('/p/:code/session', async (req, res) => {
    noStore(res);
    if (pair.blocked(clientKey(req))) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    const grant = pair.lookup(req.params.code, clientKey(req), deviceLabel(req));
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (grant.consumedAt) {
      res.status(409).json({ error: 'code_used' });
      return;
    }
    if (!deps.signInDevice) {
      res.status(501).json({ error: 'sign_in_unavailable' });
      return;
    }
    const signed = await deps.signInDevice(grant.ownerId, res);
    if (!signed.ok) {
      res.status(404).json({ error: 'account_gone' });
      return;
    }
    pair.consume(grant.code, signed.sessionHash);
    res.json({ ok: true, redirect: '/' });
  });

  app.get('/p/:code/state', async (req, res) => {
    noStore(res);
    if (pair.blocked(clientKey(req))) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    const info = await deps.sessionInfo(grant.sessionId).catch(() => null);
    if (!info) {
      res.status(404).json({ error: 'session_gone' });
      return;
    }
    const screen = browser.info(grant.sessionId);
    res.json({
      ok: true,
      session: { id: info.id, title: info.title, active: info.active },
      screen: { open: screen.open, title: screen.title, url: screen.url, viewers: hub.viewerCount(deps.keyFor(grant.sessionId)) },
      control: grant.control,
      expiresAt: grant.expiresAt,
    });
  });

  app.get('/p/:code/stream', async (req, res) => {
    if (pair.blocked(clientKey(req))) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    const cdp = browser.client(grant.sessionId);
    if (!cdp) {
      sseHead(res);
      res.write(`event: closed\ndata: ${JSON.stringify({ reason: 'no_browser' })}\n\n`);
      res.end();
      return;
    }
    const info = browser.info(grant.sessionId);
    sseHead(res);
    res.write(`event: ready\ndata: ${JSON.stringify({ title: info.title, url: info.url, session: grant.sessionId })}\n\n`);
    const detach = hub.attach(deps.keyFor(grant.sessionId), cdp, res, typeof req.query.profile === 'string' ? req.query.profile : 'low');
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* the socket is gone */
      }
    }, 15_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      detach();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  app.get('/p/:code/live', async (req, res) => {
    if (pair.blocked(clientKey(req))) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    sseHead(res);
    const rawAfter = (typeof req.query.after === 'string' ? req.query.after : req.header('last-event-id')) || '0';
    const after = Math.max(0, Number(rawAfter) || 0);
    let closed = false;
    const send = (event: LiveEvent) => {
      if (closed || res.writableEnded) return;
      try {
        const idLine = !event.ephemeral && event.seq > 0 ? `id: ${event.seq}\n` : '';
        res.write(`${idLine}data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* client went away */
      }
    };
    const unsubscribe = await bus.subscribe(grant.sessionId, after, send);
    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15_000);
    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.post('/p/:code/input', async (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!grant.control) {
      res.status(403).json({ error: 'view_only' });
      return;
    }
    const cdp = browser.client(grant.sessionId);
    if (!cdp) {
      res.status(409).json({ error: 'no_browser' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const kind = String(body.type || '');
    try {
      if (kind === 'click') await cdp.mouse('mousePressed', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'release') await cdp.mouse('mouseReleased', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'move') await cdp.mouse('mouseMoved', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'text') await cdp.key(String(body.text ?? ''));
      else if (kind === 'key') await cdp.keyDown(String(body.key || 'Enter'), String(body.code || 'Enter'), Number(body.vk) || 13);
      else {
        res.status(400).json({ error: 'bad_input' });
        return;
      }
    } catch (err) {
      res.status(502).json({ error: 'input_failed', message: (err as Error).message });
      return;
    }
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // The conversation.
  // ---------------------------------------------------------------------------
  app.get('/p/:code/messages', async (req, res) => {
    noStore(res);
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!deps.history) {
      res.status(501).json({ error: 'conversation_unavailable' });
      return;
    }
    const history = await deps.history(grant.sessionId, grant.ownerId).catch(() => null);
    if (!history) {
      res.status(404).json({ error: 'session_gone' });
      return;
    }
    if (!history.ok) {
      res.status(404).json({ error: history.error || 'session_gone' });
      return;
    }
    res.json({
      ok: true,
      locked: !!history.locked,
      control: grant.control,
      messages: history.messages,
      session: await deps.sessionInfo(grant.sessionId).catch(() => null),
    });
  });

  app.post('/p/:code/say', async (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!deps.say) {
      res.status(501).json({ error: 'conversation_unavailable', messageAr: 'الكمبيوتر ده مش موصّل بالمحادثة.' });
      return;
    }
    const content = typeof req.body?.content === 'string' ? String(req.body.content) : '';
    const result = await deps.say(grant.sessionId, grant.ownerId, content);
    if (!result.ok) {
      const code = result.error || 'failed';
      res.status(code === 'run_active' ? 409 : code === 'locked' ? 423 : 400).json({ error: code, messageAr: SAY_ERRORS[code] || 'مقدرتش أبعت الرسالة.' });
      return;
    }
    res.status(202).json({ ok: true, messageId: result.messageId, runId: result.runId });
  });

  app.post('/p/:code/stop', (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    res.json({ ok: true, stopped: deps.stop ? deps.stop(grant.sessionId) : false });
  });

  // Approvals are a control action: a phone that may only watch never decides.
  app.get('/p/:code/approvals', async (req, res) => {
    noStore(res);
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!grant.control || !deps.approvals) {
      res.json({ ok: true, control: false, approvals: [] });
      return;
    }
    res.json({ ok: true, control: true, approvals: await deps.approvals(grant.sessionId).catch(() => []) });
  });

  app.post('/p/:code/approvals/:approvalId', (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!grant.control) {
      res.status(403).json({ error: 'view_only' });
      return;
    }
    const approve = req.body?.decision === 'approve';
    if (!approve && req.body?.decision !== 'deny') {
      res.status(400).json({ error: 'bad_decision' });
      return;
    }
    if (!deps.decide) {
      res.status(501).json({ error: 'conversation_unavailable' });
      return;
    }
    const resolved = deps.decide(grant.sessionId, String(req.params.approvalId || ''), approve);
    if (!resolved) {
      res.status(404).json({ error: 'approval_gone' });
      return;
    }
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Voice: the same engines the chat's voice mode uses, authorised by the code.
  // ---------------------------------------------------------------------------
  app.post('/p/:code/voice/transcribe', async (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!deps.voice) {
      res.status(501).json({ ok: false, error: 'voice_unavailable' });
      return;
    }
    try {
      const raw = typeof req.body?.audio === 'string' ? String(req.body.audio) : '';
      const b64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
      if (!b64) {
        res.status(400).json({ ok: false, error: 'empty_audio' });
        return;
      }
      const lang = typeof req.body?.lang === 'string' ? String(req.body.lang) : undefined;
      const result = await transcribePcm(Buffer.from(b64, 'base64'), lang, deps.voice as VoiceOptions);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(502).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/p/:code/voice/tts', async (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!deps.voice) {
      res.status(501).json({ ok: false, error: 'voice_unavailable' });
      return;
    }
    const text = typeof req.body?.text === 'string' ? String(req.body.text) : '';
    if (!text.trim()) {
      res.status(400).json({ ok: false, error: 'empty_text' });
      return;
    }
    try {
      const lang = typeof req.body?.lang === 'string' ? String(req.body.lang) : undefined;
      const clip = await speak(text, lang, deps.voice);
      const code = String(req.params.code || '');
      res.json({ ok: true, url: `/p/${encodeURIComponent(code)}/voice/clips/${clip.file}`, bytes: clip.bytes, engine: clip.engine, ms: clip.ms });
    } catch (err) {
      res.status(502).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/p/:code/voice/clips/:name', (req, res) => {
    const grant = resolve(req);
    if (!grant) {
      res.status(404).json({ error: 'expired_or_unknown' });
      return;
    }
    if (!deps.voice) {
      res.status(404).json({ error: 'clip_not_found' });
      return;
    }
    const buffer = readClip(String(req.params.name || ''), deps.voice);
    if (!buffer) {
      res.status(404).json({ error: 'clip_not_found' });
      return;
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.end(buffer);
  });
}
