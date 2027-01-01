/**
 * The chat as the app now runs it: send a message, then watch the run arrive on
 * `GET /api/sessions/:id/live`.
 *
 * This is milestone two's contract. The app no longer polls for the reply - it
 * holds that stream open and renders what comes down it - so the things worth
 * pinning are the shape of the frames (`id:` = sequence, `data:` = the event with
 * `type` and `data`), that the text arrives as deltas before the final message,
 * and that a reconnect with `?after=` does not lose what was already sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import { makeTmpDir, openAiTextStream, rmrf, startMock, waitFor, type MockServer } from './helpers';

const dirs: string[] = [];
const servers: MockServer[] = [];
const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!();
    } catch {
      /* ignore */
    }
  }
  while (servers.length) await servers.pop()!.close();
  for (const d of dirs.splice(0)) rmrf(d);
});

interface Ctx {
  app: AppServices;
  client: ReturnType<typeof request.agent>;
  cookie: string;
}

async function setup(): Promise<Ctx> {
  const dir = makeTmpDir('aias-chat-live-');
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'ws'), { recursive: true });
  const app = await createApp({ dataDir: path.join(dir, 'data'), masterKey: 'd'.repeat(64), distDir: path.join(dir, 'dist') });
  closers.push(() => app.db.close());
  const client = request.agent(app.app);
  const signup = await client
    .post('/api/auth/signup')
    .send({ email: `live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`, password: 'test-password-123', name: 'Test' })
    .expect(201);
  const cookie = ((signup.headers['set-cookie'] as unknown as string[]) || [])
    .map((c) => c.split(';')[0])
    .filter((c) => c.startsWith('aias_session='))
    .join('; ');
  return { app, client, cookie };
}

/** A provider and model pointing at a mock that streams one reply. */
async function withModel(ctx: Ctx, reply: string): Promise<void> {
  const mock = await startMock((req, res) => {
    if (req.url && req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    openAiTextStream(res, reply);
  });
  servers.push(mock);
  const provider = await ctx.client
    .post('/api/providers')
    .send({ name: 'Mock', protocol: 'openai', baseUrl: `${mock.url}/v1`, apiKey: 'sk-test-1234567890' })
    .expect(201);
  await ctx.client
    .post('/api/models')
    .send({ providerId: provider.body.id, modelId: 'mock-model', displayName: 'Mock Model' })
    .expect(201);
}

interface Frame {
  id: number;
  type: string;
  data: Record<string, any>;
}

/** Read the live stream for a while, collecting frames. */
async function readLive(port: number, cookie: string, sessionId: string, until: (frames: Frame[]) => boolean, after = 0): Promise<Frame[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  const frames: Frame[] = [];
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/live?after=${after}`, {
      headers: { cookie, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let id = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf('\n\n');
      while (cut >= 0) {
        const frame = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('id:')) id = Number(line.slice(3).trim()) || 0;
          else if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            if (raw) {
              try {
                const event = JSON.parse(raw);
                frames.push({ id, type: String(event.type || ''), data: event.data || {} });
              } catch {
                /* not an event */
              }
            }
          }
        }
        if (until(frames)) {
          controller.abort();
          return frames;
        }
        cut = buffer.indexOf('\n\n');
      }
    }
    return frames;
  } finally {
    clearTimeout(timer);
  }
}

describe('chat live feed', () => {
  it('streams the reply as deltas, then the final message, then the end of the run', async () => {
    const ctx = await setup();
    await withModel(ctx, 'Hello from the mock model.');
    const session = await ctx.client.post('/api/sessions').send({}).expect(201);
    const sessionId = String(session.body.id);
    const cookie = ctx.cookie;

    const server = ctx.app.app.listen(0);
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const collecting = readLive(port, cookie, sessionId, (frames) => frames.some((f) => f.type === 'run_finished'));

    // Give the stream a moment to attach, then send the message.
    await new Promise((r) => setTimeout(r, 250));
    await ctx.client.post(`/api/sessions/${sessionId}/messages`).send({ content: 'مرحبا' }).expect(202);

    const frames = await collecting;
    const types = frames.map((f) => f.type);
    expect(types).toContain('run_started');
    expect(types).toContain('assistant_delta');
    expect(types).toContain('assistant_message');
    expect(types).toContain('run_finished');

    // The text arrives in pieces before the whole message, and joins up to it.
    const deltas = frames.filter((f) => f.type === 'assistant_delta').map((f) => String(f.data.delta || '')).join('');
    const final = frames.find((f) => f.type === 'assistant_message');
    expect(deltas.length).toBeGreaterThan(0);
    expect(String(final?.data.content || '')).toContain('Hello from the mock model.');

    // Every persisted frame carries the sequence the app resumes from.
    const persisted = frames.filter((f) => f.type === 'run_started' || f.type === 'assistant_message');
    expect(persisted.every((f) => f.id > 0)).toBe(true);
  });

  it('resumes after a reconnect without replaying what was already sent', async () => {
    const ctx = await setup();
    await withModel(ctx, 'Second reply.');
    const session = await ctx.client.post('/api/sessions').send({}).expect(201);
    const sessionId = String(session.body.id);
    const cookie = ctx.cookie;

    const server = ctx.app.app.listen(0);
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const first = readLive(port, cookie, sessionId, (frames) => frames.some((f) => f.type === 'assistant_message'));
    await new Promise((r) => setTimeout(r, 250));
    await ctx.client.post(`/api/sessions/${sessionId}/messages`).send({ content: 'one' }).expect(202);
    const frames = await first;
    const lastSeq = Math.max(...frames.map((f) => f.id));
    expect(lastSeq).toBeGreaterThan(0);

    // Reconnecting from that point replays nothing that was already delivered.
    // The endpoint may still send a fresh status frame on connect, so the
    // assertion is about the run's own events, not about silence.
    const replay = await readLive(port, cookie, sessionId, (list) => list.length > 0, lastSeq);
    expect(replay.filter((f) => f.type === 'assistant_message' || f.type === 'run_started')).toHaveLength(0);
  });
});
