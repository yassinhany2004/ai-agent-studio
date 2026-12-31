/**
 * The agent must be able to see the machine it is driving.
 *
 * A screenshot used to come back as a link in the tool's text, which the model
 * cannot open: it could click, but it could not aim. These tests pin the fix in
 * place - a tool that returns an image has that image arrive at the provider as
 * an image part on the very next message, and only on that message.
 */
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import type { AgentTool } from '../server/tools/types';
import type { LiveEvent } from '../shared/types';
import {
  makeTmpDir,
  openAiTextStream,
  openAiToolCallStream,
  rmrf,
  startMock,
  waitFor,
  type MockServer,
  type RecordedRequest,
} from './helpers';
import type http from 'node:http';
import { describeStep, parsePilotSteps, MAX_PILOT_STEPS } from '../server/tools/devicePilotTool';

// A 1x1 transparent PNG: small, valid, and obviously not a real screenshot.
const PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PIXEL_DATA_URL = `data:image/png;base64,${PIXEL_PNG}`;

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

async function setupCtx(): Promise<{ app: AppServices; workspace: string; client: ReturnType<typeof request.agent> }> {
  const dir = makeTmpDir('aias-vision-');
  dirs.push(dir);
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const app = await createApp({ dataDir: path.join(dir, 'data'), masterKey: 'd'.repeat(64), distDir: path.join(dir, 'dist') });
  closers.push(() => app.db.close());
  // Everything under /api belongs to an account now, so each test signs in as
  // the deployment's first (owner) account and keeps the cookie.
  const client = request.agent(app.app);
  await client
    .post('/api/auth/signup')
    .send({ email: `vision-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`, password: 'test-password-123', name: 'Test' })
    .expect(201);
  return { app, workspace, client };
}

/** A tool that does what device_screenshot now does: returns a picture. */
function shotTool(counter: { calls: number }): AgentTool {
  return {
    name: 'fake_shot',
    description: 'Take a screenshot of the test machine.',
    parameters: { type: 'object', properties: { n: { type: 'number' } } },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Screenshot', summary: 'Capture the screen', kind: 'read' as const }),
    execute: async () => {
      counter.calls += 1;
      return {
        output: `Screenshot ${Math.round(PIXEL_PNG.length / 1024)} KB: /api/device/shots/test-${counter.calls}.png`,
        data: { url: `/api/device/shots/test-${counter.calls}.png` },
        image: {
          dataUrl: PIXEL_DATA_URL,
          alt: `test screen ${counter.calls}`,
          url: `/api/device/shots/test-${counter.calls}.png`,
        },
      };
    },
  };
}

async function startScripted(handlers: Array<(req: RecordedRequest, res: http.ServerResponse) => void>): Promise<MockServer> {
  let index = 0;
  const srv = await startMock((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    const handler = handlers[Math.min(index, handlers.length - 1)];
    index += 1;
    handler(req, res);
  });
  servers.push(srv);
  return srv;
}

async function registerMock(app: AppServices, client: ReturnType<typeof request.agent>, baseUrl: string) {
  const p = await client
    .post('/api/providers')
    .send({ name: 'Mock Provider', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-mock-secret-12345678' })
    .expect(201);
  const m = await client.post('/api/models').send({ providerId: p.body.id, modelId: 'mock-model', displayName: 'Mock Model' }).expect(201);
  return { providerId: p.body.id as string, modelId: m.body.modelId as string };
}

async function createSession(client: ReturnType<typeof request.agent>, workspace: string, providerId: string, modelId: string) {
  const res = await client
    .post('/api/sessions')
    .send({ mode: 'build', providerId, modelId, workspaceDir: workspace })
    .expect(201);
  return res.body as { id: string };
}

async function eventsOf(client: ReturnType<typeof request.agent>, sid: string) {
  const res = await client.get(`/api/sessions/${sid}/events?after=0`).expect(200);
  return res.body as { events: LiveEvent[]; lastSeq: number };
}

async function waitForRunFinished(client: ReturnType<typeof request.agent>, sid: string) {
  return waitFor(
    async () => {
      const r = await eventsOf(client, sid);
      const fin = r.events.find((e) => e.type === 'run_finished');
      return fin ? { fin, events: r.events } : null;
    },
    { timeout: 10_000, label: `run_finished in ${sid}` },
  );
}

/** The image parts a provider request actually carried. */
function imageParts(body: any): Array<{ url: string }> {
  const out: Array<{ url: string }> = [];
  for (const msg of body?.messages || []) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'image_url' && part.image_url?.url) out.push({ url: part.image_url.url });
    }
  }
  return out;
}

describe('Tool images reach the model', () => {
  it('sends the screenshot as an image part on the next message, and stores where the user can open it', async () => {
    const { app, workspace, client } = await setupCtx();
    const counter = { calls: 0 };
    app.tools.all.push(shotTool(counter));
    app.tools.byName.set('fake_shot', app.tools.all[app.tools.all.length - 1]);

    const srv = await startScripted([
      (_req, res) => openAiToolCallStream(res, { id: 'call_shot_1', name: 'fake_shot', arguments: { n: 1 } }),
      (_req, res) => openAiTextStream(res, 'The screen shows the desktop.'),
    ]);
    const { providerId, modelId } = await registerMock(app, client, srv.url);
    const session = await createSession(client, workspace, providerId, modelId);

    await client.post(`/api/sessions/${session.id}/messages`).send({ content: 'What is on the screen?' }).expect(202);
    await waitForRunFinished(client, session.id);

    // Two provider calls: the tool call, then the turn that follows it.
    expect(srv.requests).toHaveLength(2);
    // The first turn had no picture to show.
    expect(imageParts(srv.requests[0].json)).toHaveLength(0);

    const second = srv.requests[1].json;
    const shots = imageParts(second);
    expect(shots).toHaveLength(1);
    expect(shots[0].url).toBe(PIXEL_DATA_URL);

    // It rides on a user turn that comes after the tool result, so the model
    // reads the output first and then looks at the picture.
    const roles = second.messages.map((m: any) => m.role);
    const toolIdx = roles.lastIndexOf('tool');
    const imageIdx = second.messages.findIndex((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p?.type === 'image_url'));
    expect(toolIdx).toBeGreaterThanOrEqual(0);
    expect(imageIdx).toBeGreaterThan(toolIdx);
    expect(second.messages[imageIdx].content[0].text).toContain('fake_shot');

    // The user can open it after a reload, and the live event carried it too.
    const msgs = await client.get(`/api/sessions/${session.id}/messages`).expect(200);
    const rows = msgs.body.messages ?? msgs.body;
    const toolRow = rows.find((m: any) => m.role === 'tool' && m.toolCallId === 'call_shot_1');
    expect(toolRow).toBeTruthy();
    expect(toolRow.meta.imageUrl).toBe('/api/device/shots/test-1.png');

    const { events } = await eventsOf(client, session.id);
    const resultEvent = events.find((e) => e.type === 'tool_result' && e.data.callId === 'call_shot_1');
    expect(resultEvent?.data.imageUrl).toBe('/api/device/shots/test-1.png');
  });

  it('shows the picture once, not on every later turn', async () => {
    const { app, workspace, client } = await setupCtx();
    const counter = { calls: 0 };
    app.tools.all.push(shotTool(counter));
    app.tools.byName.set('fake_shot', app.tools.all[app.tools.all.length - 1]);

    // Two different calls so the loop guard does not stop the turn, then text.
    const srv = await startScripted([
      (_req, res) => openAiToolCallStream(res, { id: 'call_shot_a', name: 'fake_shot', arguments: { n: 1 } }),
      (_req, res) => openAiToolCallStream(res, { id: 'call_shot_b', name: 'fake_shot', arguments: { n: 2 } }),
      (_req, res) => openAiTextStream(res, 'Both screenshots are in.'),
    ]);
    const { providerId, modelId } = await registerMock(app, client, srv.url);
    const session = await createSession(client, workspace, providerId, modelId);

    await client.post(`/api/sessions/${session.id}/messages`).send({ content: 'Look twice.' }).expect(202);
    await waitForRunFinished(client, session.id);

    expect(srv.requests).toHaveLength(3);
    // Second turn: the first screenshot.
    expect(imageParts(srv.requests[1].json)).toHaveLength(1);
    // Third turn: only the second one. The first is not re-sent.
    const third = imageParts(srv.requests[2].json);
    expect(third).toHaveLength(1);
    expect(third[0].url).toBe(PIXEL_DATA_URL);
    const thirdText = srv.requests[2].json.messages
      .flatMap((m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text) : []))
      .join('\n');
    expect(thirdText).toContain('Picture 1');
    expect(thirdText).not.toContain('Picture 2');
  });

  it('leaves an image out instead of failing the call when it is too large', async () => {
    const { app, workspace, client } = await setupCtx();
    const huge = `data:image/png;base64,${'A'.repeat(3_600_000)}`;
    const tool: AgentTool = {
      name: 'fake_huge',
      description: 'Return an enormous picture.',
      parameters: { type: 'object', properties: {} },
      kind: 'read',
      modes: ['plan', 'build'],
      preview: async () => ({ title: 'Huge', summary: 'huge picture', kind: 'read' as const }),
      execute: async () => ({ output: 'took a huge shot', image: { dataUrl: huge, alt: 'huge screen' } }),
    };
    app.tools.all.push(tool);
    app.tools.byName.set('fake_huge', tool);

    const srv = await startScripted([
      (_req, res) => openAiToolCallStream(res, { id: 'call_huge', name: 'fake_huge', arguments: {} }),
      (_req, res) => openAiTextStream(res, 'No picture arrived, so I worked from the text.'),
    ]);
    const { providerId, modelId } = await registerMock(app, client, srv.url);
    const session = await createSession(client, workspace, providerId, modelId);

    await client.post(`/api/sessions/${session.id}/messages`).send({ content: 'Take a shot.' }).expect(202);
    const { fin } = await waitForRunFinished(client, session.id);
    expect(fin.data.status).toBe('done');

    expect(imageParts(srv.requests[1].json)).toHaveLength(0);
    const text = JSON.stringify(srv.requests[1].json.messages);
    expect(text).toContain('too large');
  });
});

describe('device_pilot planning', () => {
  it('keeps only steps it can run, and stops at the cap', () => {
    const raw = [
      { action: 'click', x: 10, y: 20, expect: 'menu opens' },
      { action: 'nonsense', x: 1, y: 1 },
      { action: 'type', text: 'hello' },
      { action: 'keys', combo: 'ctrl+s' },
      { action: 'wait', waitMs: 500 },
      { action: 'focus', window: 'Notepad' },
      { action: 'drag', x: 1, y: 2, toX: 3, toY: 4 },
      { action: 'scroll', amount: -3 },
      { action: 'double', x: 5, y: 6 },
      { action: 'right', x: 7, y: 8 },
    ];
    const steps = parsePilotSteps(raw);
    expect(steps).toHaveLength(9); // the nonsense action is dropped
    expect(steps.map((s) => s.action)).not.toContain('nonsense' as any);
    expect(steps[0]).toMatchObject({ action: 'click', x: 10, y: 20, expect: 'menu opens' });
    // The tool itself caps at MAX_PILOT_STEPS when it runs.
    expect(MAX_PILOT_STEPS).toBe(8);
    expect(parsePilotSteps('not an array')).toEqual([]);
  });

  it('describes each step in one line a person can approve', () => {
    expect(describeStep({ action: 'click', x: 480, y: 320 })).toBe('click at 480,320');
    expect(describeStep({ action: 'drag', x: 1, y: 2, toX: 30, toY: 40 })).toBe('drag 1,2 → 30,40');
    expect(describeStep({ action: 'type', text: 'hello world' })).toBe('type "hello world"');
    expect(describeStep({ action: 'keys', combo: 'ctrl+s' })).toBe('press ctrl+s');
    expect(describeStep({ action: 'wait', waitMs: 800 })).toBe('wait 800ms');
  });
});
