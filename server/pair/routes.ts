/**
 * The phone side of a pairing.
 *
 * These routes live under /p, not /api, for one reason: they are authorised by
 * the pairing code itself, so they must be registered before the account wall
 * that covers /api. Nothing here reads the account cookie, and nothing here is
 * reachable without a live code.
 *
 * The page is a plain HTML file, not the SPA bundle: a phone on a weak
 * connection should get a screen and a list of steps, not 350 KB of app.
 */
import type { Express, Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { PairService } from './service';
import type { ScreenHub } from '../screen/hub';
import type { EventBus } from '../events';
import type { BrowserService } from '../browser/service';
import type { LiveEvent } from '../../shared/types';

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

export function mountPairRoutes(app: Express, deps: PairDeps): void {
  const { pair, hub, bus, browser } = deps;

  const resolve = (req: Request): ReturnType<PairService['lookup']> => {
    if (pair.blocked(clientKey(req))) return null;
    return pair.lookup(req.params.code, clientKey(req));
  };

  app.get('/p/:code', (req, res) => {
    noStore(res);
    const file = path.join(deps.distDir, 'pair.html');
    if (fs.existsSync(file)) {
      res.sendFile(file);
      return;
    }
    res.status(503).type('html').send(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<body style="font:16px system-ui;padding:24px;background:#0b0f14;color:#e8eef6">' +
        '<h1 style="font-size:18px">Pairing page is missing from this build.</h1></body>',
    );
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
}
