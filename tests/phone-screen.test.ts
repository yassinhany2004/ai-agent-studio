/**
 * The phone's live screen, end to end through the real routes.
 *
 * This is the handshake the Android app performs, replayed with HTTP only: the
 * site generates a six-digit code, the phone redeems it for a device token, the
 * phone posts the frames MediaProjection captured, and a signed-in panel watches
 * them arrive. No adb, no port, no second credential.
 *
 * What a test like this can prove is exactly the part that lives on the server:
 * the code, the token, the frame path, the fan-out and the ownership checks. The
 * capture itself runs on the phone and is not simulated here.
 */
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import { makeTmpDir, rmrf } from './helpers';

const dirs: string[] = [];
const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!();
    } catch {
      /* ignore */
    }
  }
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup(): Promise<AppServices> {
  const dir = makeTmpDir('aias-phone-screen-');
  dirs.push(dir);
  const app = await createApp({
    dataDir: path.join(dir, 'data'),
    masterKey: 'd'.repeat(64),
    distDir: path.join(dir, 'dist'),
  });
  closers.push(() => app.db.close());
  return app;
}

/** A real 16×16 JPEG, so the payload is a frame and not a placeholder string. */
const FRAME_JPEG =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDPooopnmn/2Q==';

function countOf(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/**
 * Read an SSE response until `until` has appeared `minCount` times, then abort.
 *
 * The count matters: a panel that attaches after the phone started is sent the
 * last frame straight away, so the first "event: frame" on the wire is that
 * replay, not a frame the phone sent while anyone was watching.
 */
async function readStreamUntil(
  url: string,
  cookie: string,
  until: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; minCount?: number } = {},
): Promise<string> {
  const minCount = opts.minCount ?? 1;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 6000);
  try {
    const res = await fetch(url, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (countOf(text, until) >= minCount) {
        controller.abort();
        break;
      }
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function cookieFrom(setCookie: string[] | undefined): string {
  const raw = (setCookie || []).map((c) => c.split(';')[0]).join('; ');
  expect(raw.length).toBeGreaterThan(0);
  return raw;
}

describe('phone live screen', () => {
  it('pairs with the six-digit code the site made, then sends frames to a watching panel', async () => {
    const app = await setup();
    const agent = request.agent(app.app);
    const signup = await agent
      .post('/api/auth/signup')
      .send({ email: 'screen-test@example.com', password: 'correct-horse-9', name: 'Screen test' })
      .expect(201);
    const cookie = cookieFrom(signup.headers['set-cookie'] as unknown as string[]);

    // 1. The site's own pairing code, the one a person reads off Settings → Devices.
    const codeRes = await agent.post('/api/devices/pairing-code').expect(200);
    const code = String(codeRes.body.code || '');
    expect(code).toMatch(/^\d{6}$/);

    // 2. The phone redeems it, exactly as the app does: no session, no account.
    const paired = await request(app.app)
      .post('/api/device/pair')
      .send({ code, name: 'My phone', platform: 'android' })
      .expect(200);
    const deviceId = String(paired.body.deviceId || '');
    const token = String(paired.body.token || '');
    expect(deviceId).toBeTruthy();
    expect(token.length).toBeGreaterThan(20);

    // A phone, not a computer: the pair route classifies it from the platform.
    const list = await agent.get('/api/devices').expect(200);
    const row = (list.body.devices as Array<{ id: string; kind: string }>).find((d) => d.id === deviceId);
    expect(row?.kind).toBe('phone');

    // 3. A frame arrives before anyone is watching: accepted, nobody to send it to.
    const first = await request(app.app)
      .post('/api/device/frames')
      .set('Authorization', `Bearer ${token}`)
      .send({ d: FRAME_JPEG, w: 480, h: 1040 })
      .expect(200);
    expect(first.body).toMatchObject({ ok: true, viewers: 0 });

    const status = await agent.get(`/api/devices/${deviceId}/screen`).expect(200);
    expect(status.body).toMatchObject({ sharing: true, frames: 1, width: 480, height: 1040 });
    expect(status.body.viewers).toBe(0);

    // 4. The panel opens the stream, and the next frame reaches it.
    const server = app.app.listen(0);
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    const stream = readStreamUntil(`http://127.0.0.1:${port}/api/devices/${deviceId}/screen/stream`, cookie, 'event: frame', { minCount: 2 });

    // Wait for the panel to actually be attached: the frame the phone sends next
    // is the one that has to reach it.
    let attached = 0;
    for (let i = 0; i < 40; i += 1) {
      const probe = await agent.get(`/api/devices/${deviceId}/screen`).expect(200);
      attached = Number(probe.body.viewers || 0);
      if (attached > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(attached).toBe(1);
    // The hub refuses a phone that floods it (more than 12 frames a second), so
    // leave a real gap between the two frames, as a phone would.
    await new Promise((r) => setTimeout(r, 200));
    const second = await request(app.app)
      .post('/api/device/frames')
      .set('Authorization', `Bearer ${token}`)
      .send({ d: FRAME_JPEG, w: 480, h: 1040 })
      .expect(200);
    expect(second.body.viewers).toBe(1);

    const text = await stream;
    expect(text).toContain('event: ready');
    // One replayed on attach, one sent while the panel was watching.
    expect(countOf(text, 'event: frame')).toBe(2);
    expect(countOf(text, FRAME_JPEG)).toBe(2);
  });

  it('refuses frames without a device token, and keeps one account out of another phone', async () => {
    const app = await setup();

    await request(app.app).post('/api/device/frames').send({ d: FRAME_JPEG }).expect(401);

    const owner = request.agent(app.app);
    await owner
      .post('/api/auth/signup')
      .send({ email: 'owner@example.com', password: 'correct-horse-9', name: 'Owner' })
      .expect(201);
    const code = String((await owner.post('/api/devices/pairing-code').expect(200)).body.code);
    const paired = await request(app.app)
      .post('/api/device/pair')
      .send({ code, name: 'My phone', platform: 'android' })
      .expect(200);
    const deviceId = String(paired.body.deviceId);
    const token = String(paired.body.token);

    const stranger = request.agent(app.app);
    await stranger
      .post('/api/auth/signup')
      .send({ email: 'stranger@example.com', password: 'correct-horse-9', name: 'Stranger' })
      .expect(201);
    await stranger.get(`/api/devices/${deviceId}/screen`).expect(404);
    await stranger.get(`/api/devices/${deviceId}/screen/stream`).expect(404);

    // A token that was revoked stops working on the frame route too.
    await owner.delete(`/api/devices/${deviceId}`).expect(200);
    await request(app.app)
      .post('/api/device/frames')
      .set('Authorization', `Bearer ${token}`)
      .send({ d: FRAME_JPEG })
      .expect(401);
  });
});
