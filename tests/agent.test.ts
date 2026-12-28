import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import type { LiveEvent, StoredMessage } from '../shared/types';
import {
  makeTmpDir,
  openAiTextStream,
  openAiToolCallStream,
  readSse,
  rmrf,
  startMock,
  waitFor,
  type MockServer,
  type RecordedRequest,
} from './helpers';
import type http from 'node:http';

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
  dir: string;
  workspace: string;
}

async function setupCtx(): Promise<Ctx> {
  const dir = makeTmpDir('aias-agent-');
  dirs.push(dir);
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const databaseSchema = process.env.DATABASE_URL ? `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` : undefined;
  const app = await createApp({ dataDir: path.join(dir, 'data'), masterKey: 'c'.repeat(64), distDir: path.join(dir, 'dist'), databaseSchema });
  closers.push(() => app.db.close());
  return { app, dir, workspace };
}

async function registerMock(ctx: Ctx, baseUrl: string, modelId = 'mock-model') {
  const p = await request(ctx.app.app)
    .post('/api/providers')
    .send({ name: 'Mock Provider', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'sk-mock-secret-12345678' })
    .expect(201);
  const m = await request(ctx.app.app).post('/api/models').send({ providerId: p.body.id, modelId, displayName: 'Mock Model' }).expect(201);
  return { providerId: p.body.id as string, modelId: m.body.modelId as string, modelRowId: m.body.id as string };
}

async function createSession(
  ctx: Ctx,
  opts: { mode?: 'chat' | 'plan' | 'build'; providerId?: string; modelId?: string; personaId?: string; tokenBudget?: number; withWorkspace?: boolean } = {},
) {
  const res = await request(ctx.app.app)
    .post('/api/sessions')
    .send({
      mode: opts.mode || 'build',
      personaId: opts.personaId,
      providerId: opts.providerId,
      modelId: opts.modelId,
      tokenBudget: opts.tokenBudget,
      workspaceDir: opts.withWorkspace === false ? undefined : ctx.workspace,
    })
    .expect(201);
  return res.body as { id: string; title: string; mode: string; personaId: string; permissionsOverride: Record<string, string> };
}

async function eventsOf(ctx: Ctx, sid: string, after = 0): Promise<{ events: LiveEvent[]; lastSeq: number; active: boolean }> {
  const res = await request(ctx.app.app).get(`/api/sessions/${sid}/events?after=${after}`).expect(200);
  return res.body;
}

async function waitForRunFinished(ctx: Ctx, sid: string, afterSeq: number, timeout = 8000) {
  return waitFor(
    async () => {
      const r = await eventsOf(ctx, sid, afterSeq);
      const fin = r.events.find((e) => e.type === 'run_finished');
      return fin ? { fin, events: r.events, lastSeq: r.lastSeq } : null;
    },
    { timeout, label: `run_finished in ${sid}` },
  );
}

async function messagesOf(ctx: Ctx, sid: string): Promise<StoredMessage[]> {
  const res = await request(ctx.app.app).get(`/api/sessions/${sid}/messages`).expect(200);
  return res.body.messages ?? res.body;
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
    index++;
    handler(req, res);
  });
  servers.push(srv);
  return srv;
}

describe('Agent end-to-end (mocked OpenAI-compatible provider)', () => {
  it('streams a reply, persists events/messages, logs usage and sets a fallback title', async () => {
    const ctx = await setupCtx();
    const srv = await startScripted([(req, res) => openAiTextStream(res, 'Hello from the mock model!', { prompt_tokens: 30, completion_tokens: 12 })]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'build' });

    const posted = await request(ctx.app.app)
      .post(`/api/sessions/${session.id}/messages`)
      .send({ content: 'Explain how photosynthesis works in one short sentence.' })
      .expect(202);
    expect(posted.body.ok).toBe(true);
    expect(typeof posted.body.runId).toBe('string');

    const { fin, events, lastSeq } = await waitForRunFinished(ctx, session.id, 0);
    expect(fin!.data.status).toBe('done');
    expect(fin!.data.usage.totalTokens).toBe(42);

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('user_message');
    expect(types).toContain('run_started');
    expect(types).toContain('assistant_message');
    expect(types).toContain('usage');
    expect(types).toContain('status');
    // Persisted events have strictly increasing sequence numbers.
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(events.every((e) => e.seq > 0)).toBe(true);
    // Ephemeral assistant_delta frames are never persisted.
    expect(types).not.toContain('assistant_delta');

    const msgs = await messagesOf(ctx, session.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(msgs[1].content).toBe('Hello from the mock model!');
    expect(msgs[1].usage?.totalTokens).toBe(42);

    const detail = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(detail.body.title.length).toBeGreaterThan(0);
    expect(detail.body.title.toLowerCase()).toContain('photosynthesis');

    const dash = await request(ctx.app.app).get('/api/usage/dashboard?tzOffset=0').expect(200);
    expect(dash.body.today.totalTokens).toBe(42);
    expect(dash.body.byProvider.some((p: any) => p.key === providerId && p.totalTokens === 42)).toBe(true);
    expect(dash.body.byModel.some((m: any) => m.key === `${providerId}::${modelId}` && m.totalTokens === 42)).toBe(true);
    expect(dash.body.byPurpose.some((p: any) => p.key === 'chat')).toBe(true);

    expect(srv.requests).toHaveLength(1);
    const body = srv.requests[0].json;
    expect(body.model).toBe('mock-model');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages.at(-1)).toMatchObject({ role: 'user', content: 'Explain how photosynthesis works in one short sentence.' });
    expect(body.tools.map((t: any) => t.function.name)).toContain('write_file');

    // Replay from a sequence number returns only newer events.
    const replay = await eventsOf(ctx, session.id, lastSeq - 1);
    expect(replay.events).toHaveLength(1);
    expect(replay.events[0].type).toBe('run_finished');
  });

  it('replays persisted events over the SSE live endpoint and orders them by seq', async () => {
    const ctx = await setupCtx();
    const srv = await startScripted([(req, res) => openAiTextStream(res, 'SSE replay works.')]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'chat' });
    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Ping' }).expect(202);
    const { events } = await waitForRunFinished(ctx, session.id, 0);

    const server = ctx.app.app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address() as any;
    const controller = new AbortController();
    closers.push(() => controller.abort());
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/sessions/${session.id}/live?after=0`, {
      headers: { Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const liveBacklog = await readSse(res, { until: (ev) => ev.type === 'run_finished', timeoutMs: 5000 });
    controller.abort();
    expect(liveBacklog.map((e) => e.seq)).toEqual(events.map((e) => e.seq));
    expect(liveBacklog.map((e) => e.type)).toEqual(events.map((e) => e.type));
  });

  it('asks for approval before writing a file, remembers the decision, and never executes before approval', async () => {
    const ctx = await setupCtx();
    await fs.promises.writeFile(path.join(ctx.workspace, 'existing.txt'), 'existing content');
    const srv = await startScripted([
      (req, res) => openAiToolCallStream(res, { id: 'call_write_1', name: 'write_file', arguments: { path: 'hello.txt', content: 'Hello world\n' } }),
      (req, res) => openAiTextStream(res, 'Done — hello.txt was written.'),
      (req, res) => openAiToolCallStream(res, { id: 'call_write_2', name: 'write_file', arguments: { path: 'second.txt', content: 'Second file\n' } }),
      (req, res) => openAiTextStream(res, 'Second file written.'),
    ]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'build' });

    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Create hello.txt with the text Hello world' }).expect(202);

    const approvals = await waitFor(
      async () => {
        const r = await request(ctx.app.app).get(`/api/sessions/${session.id}/approvals`).expect(200);
        return r.body.length ? r.body : null;
      },
      { timeout: 8000, label: 'approval request' },
    );
    expect(approvals).toHaveLength(1);
    const approval = approvals[0];
    expect(approval).toMatchObject({ tool: 'write_file', kind: 'write', alwaysAsk: false, canRemember: true });
    expect(approval.title + ' ' + approval.summary).toMatch(/hello\.txt/);
    expect(approval.details || approval.diff).toBeTruthy();
    // Approval gate: nothing may be written before the user approves.
    expect(fs.existsSync(path.join(ctx.workspace, 'hello.txt'))).toBe(false);
    // The session is marked active/busy while waiting.
    const mid = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(mid.body.active).toBe(true);
    expect(mid.body.pendingApprovals).toHaveLength(1);
    // A second message while a run is active is rejected.
    const busy = await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'another' }).expect(409);
    expect(busy.body.error.code).toBe('RUN_ACTIVE');

    await request(ctx.app.app).post(`/api/sessions/${session.id}/approvals/${approval.approvalId}`).send({ decision: 'approve', remember: true }).expect(200);
    const run1 = await waitForRunFinished(ctx, session.id, 0);
    expect(run1.fin.data.status).toBe('done');
    expect(fs.readFileSync(path.join(ctx.workspace, 'hello.txt'), 'utf8')).toBe('Hello world\n');

    const types1 = run1.events.map((e) => e.type);
    expect(types1).toContain('tool_call');
    expect(types1).toContain('approval_request');
    expect(types1).toContain('approval_resolved');
    expect(types1).toContain('tool_result');
    expect(types1).toContain('file_diff');
    const toolCallEv = run1.events.find((e) => e.type === 'tool_call')!;
    expect(toolCallEv.data).toMatchObject({ name: 'write_file', kind: 'write', status: 'pending_approval', requiresApproval: true });
    expect(toolCallEv.data.args).toMatchObject({ path: 'hello.txt' });
    const resolved = run1.events.find((e) => e.type === 'approval_resolved')!;
    expect(resolved.data).toMatchObject({ approved: true, remember: true, stopped: false });
    const statuses = run1.events.filter((e) => e.type === 'status').map((e) => e.data.state);
    expect(statuses).toContain('waiting_approval');
    expect(statuses.at(-1)).toBe('done');
    const toolResult = run1.events.find((e) => e.type === 'tool_result')!;
    expect(toolResult.data.isError).toBe(false);
    expect(toolResult.data.output).toContain('hello.txt');

    // The model received the tool output in the second request.
    expect(srv.requests).toHaveLength(2);
    const second = srv.requests[1].json;
    const toolMsgs = second.messages.filter((m: any) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0].tool_call_id).toBe('call_write_1');
    expect(toolMsgs[0].content).toContain('hello.txt');
    const assistantWithCall = second.messages.find((m: any) => m.role === 'assistant' && m.tool_calls?.length);
    expect(assistantWithCall.tool_calls[0].function.name).toBe('write_file');

    // "Remember" stored a session override so the next write is not gated.
    const after1 = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(after1.body.permissionsOverride.write).toBe('allow');
    expect(after1.body.active).toBe(false);
    expect(after1.body.title.length).toBeGreaterThan(0);

    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Now create second.txt' }).expect(202);
    const run2 = await waitForRunFinished(ctx, session.id, run1.lastSeq);
    expect(run2.fin.data.status).toBe('done');
    expect(run2.events.some((e) => e.type === 'approval_request')).toBe(false);
    expect(run2.events.some((e) => e.type === 'tool_call' && e.data.status === 'running')).toBe(true);
    expect(fs.readFileSync(path.join(ctx.workspace, 'second.txt'), 'utf8')).toBe('Second file\n');
    expect(srv.requests).toHaveLength(4);
    // Second turn carries full history: both user turns, tool call, tool results and both assistants.
    const fourth = srv.requests[3].json;
    expect(fourth.messages.filter((m: any) => m.role === 'user')).toHaveLength(2);
    // assistant(tool call) + assistant(final) from turn 1, assistant(tool call) from turn 2
    expect(fourth.messages.filter((m: any) => m.role === 'assistant')).toHaveLength(3);
    expect(fourth.messages.filter((m: any) => m.role === 'tool')).toHaveLength(2);
  });

  it('denies a destructive action, keeps the file, and reports the denial back to the model', async () => {
    const ctx = await setupCtx();
    const keep = path.join(ctx.workspace, 'keep.txt');
    await fs.promises.writeFile(keep, 'precious');
    const srv = await startScripted([
      (req, res) => openAiToolCallStream(res, { id: 'call_del_1', name: 'delete_path', arguments: { path: 'keep.txt' } }),
      (req, res) => openAiTextStream(res, 'Understood, I will not delete the file.'),
    ]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'build' });
    // Even an explicit session override cannot auto-allow destructive actions.
    await request(ctx.app.app).patch(`/api/sessions/${session.id}`).send({ permissionsOverride: { destructive: 'allow' } }).expect(200);

    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Delete keep.txt' }).expect(202);
    const approvals = await waitFor(
      async () => {
        const r = await request(ctx.app.app).get(`/api/sessions/${session.id}/approvals`).expect(200);
        return r.body.length ? r.body : null;
      },
      { timeout: 8000, label: 'destructive approval request' },
    );
    expect(approvals[0]).toMatchObject({ tool: 'delete_path', kind: 'destructive', alwaysAsk: true, canRemember: false });
    expect(fs.existsSync(keep)).toBe(true);

    // Try to remember anyway: alwaysAsk actions must refuse it.
    await request(ctx.app.app).post(`/api/sessions/${session.id}/approvals/${approvals[0].approvalId}`).send({ decision: 'deny', remember: true }).expect(200);
    const run = await waitForRunFinished(ctx, session.id, 0);
    expect(run.fin.data.status).toBe('done');
    expect(fs.existsSync(keep)).toBe(true);
    expect(fs.readFileSync(keep, 'utf8')).toBe('precious');
    const resolved = run.events.find((e) => e.type === 'approval_resolved')!;
    expect(resolved.data).toMatchObject({ approved: false, remember: false });
    const toolResult = run.events.find((e) => e.type === 'tool_result')!;
    expect(toolResult.data.isError).toBe(true);
    expect(toolResult.data.output.toLowerCase()).toContain('denied');
    const sessionAfter = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(sessionAfter.body.permissionsOverride.destructive).toBeUndefined();
    expect(sessionAfter.body.permissionsOverride.write).toBeUndefined();
    // The model's second request contains the denial as an observation.
    expect(srv.requests).toHaveLength(2);
    const toolMsg = srv.requests[1].json.messages.find((m: any) => m.role === 'tool');
    expect(toolMsg.content.toLowerCase()).toContain('denied');
  });

  it('enforces the mode policy: Plan mode sends only read-only tools, Chat mode sends none', async () => {
    const ctx = await setupCtx();
    await fs.promises.writeFile(path.join(ctx.workspace, 'alpha.txt'), 'alpha');
    await fs.promises.writeFile(path.join(ctx.workspace, 'beta.txt'), 'beta');
    const srv = await startScripted([
      (req, res) => openAiToolCallStream(res, { id: 'call_list_1', name: 'list_files', arguments: { path: '.' } }),
      (req, res) => openAiTextStream(res, 'Plan: read alpha.txt and beta.txt, then summarize.'),
      (req, res) => openAiTextStream(res, 'Chat mode answer without tools.'),
    ]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);

    const planSession = await createSession(ctx, { providerId, modelId, mode: 'plan' });
    await request(ctx.app.app).post(`/api/sessions/${planSession.id}/messages`).send({ content: 'Plan how to inspect the workspace' }).expect(202);
    const planRun = await waitForRunFinished(ctx, planSession.id, 0);
    expect(planRun.fin.data.status).toBe('done');
    const planTools: string[] = srv.requests[0].json.tools.map((t: any) => t.function.name);
    expect(planTools).toContain('list_files');
    expect(planTools).toContain('read_file');
    expect(planTools).toContain('search_files');
    expect(planTools).toContain('re_inspect_app');
    for (const forbidden of ['write_file', 'edit_file', 'delete_path', 'run_command', 're_scan_app', 're_decompile_app']) {
      expect(planTools).not.toContain(forbidden);
    }
    expect(srv.requests[0].json.messages[0].content).toMatch(/PLAN mode/i);
    // list_files ran without asking for approval and returned real workspace files.
    expect(planRun.events.some((e) => e.type === 'approval_request')).toBe(false);
    const listResult = planRun.events.find((e) => e.type === 'tool_result')!;
    expect(listResult.data.isError).toBe(false);
    expect(listResult.data.output).toContain('alpha.txt');
    expect(listResult.data.output).toContain('beta.txt');

    const chatSession = await createSession(ctx, { providerId, modelId, mode: 'chat' });
    await request(ctx.app.app).post(`/api/sessions/${chatSession.id}/messages`).send({ content: 'Just chat with me' }).expect(202);
    const chatRun = await waitForRunFinished(ctx, chatSession.id, 0);
    expect(chatRun.fin.data.status).toBe('done');
    expect(srv.requests[2].json.tools).toBeUndefined();
    expect(srv.requests[2].json.messages[0].content).toMatch(/CHAT mode/i);
    const chatMsgs = await messagesOf(ctx, chatSession.id);
    expect(chatMsgs.at(-1)!.content).toBe('Chat mode answer without tools.');
  });

  it('switches persona mid-session without losing history and resolves template variables', async () => {
    const ctx = await setupCtx();
    const srv = await startScripted([(req, res) => openAiTextStream(res, 'First answer.'), (req, res) => openAiTextStream(res, 'Second answer.')]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    await request(ctx.app.app).patch('/api/settings').send({ userName: 'Sam', language: 'en' }).expect(200);
    const session = await createSession(ctx, { providerId, modelId, personaId: 'builtin-general-en', mode: 'chat' });
    expect(session.personaId).toBe('builtin-general-en');

    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Hi, my name is Sam.' }).expect(202);
    const run1 = await waitForRunFinished(ctx, session.id, 0);
    expect(run1.fin.data.status).toBe('done');
    const sys1: string = srv.requests[0].json.messages[0].content;
    expect(sys1).not.toContain('{{user_name}}');
    expect(sys1).not.toContain('{{date}}');
    expect(sys1).toContain('Sam');
    expect(sys1.toLowerCase()).toContain('general assistant');

    await request(ctx.app.app).patch(`/api/sessions/${session.id}`).send({ personaId: 'builtin-teacher-en' }).expect(200);
    const switched = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(switched.body.personaId).toBe('builtin-teacher-en');

    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Explain gravity briefly.' }).expect(202);
    const run2 = await waitForRunFinished(ctx, session.id, run1.lastSeq);
    expect(run2.fin.data.status).toBe('done');
    const req2 = srv.requests[1].json;
    const sys2: string = req2.messages[0].content;
    expect(sys2).not.toContain('{{user_name}}');
    expect(sys2).toContain('Sam');
    expect(sys2.toLowerCase()).toContain('patient teacher');
    // History is preserved across the persona switch.
    expect(req2.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(req2.messages[1].content).toBe('Hi, my name is Sam.');
    expect(req2.messages[2].content).toBe('First answer.');
    expect(req2.messages[3].content).toBe('Explain gravity briefly.');
    const msgs = await messagesOf(ctx, session.id);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('stops an in-flight run when /stop is called and records a stopped status', async () => {
    const ctx = await setupCtx();
    const pending: Array<http.ServerResponse> = [];
    const srv = await startMock((req, res) => {
      // Send headers plus one chunk, then keep the stream open until stopped.
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Working...' }, finish_reason: null }] })}\n\n`);
      pending.push(res);
    });
    servers.push(srv);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'chat' });
    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Take your time' }).expect(202);
    await waitFor(() => pending.length > 0, { timeout: 5000, label: 'provider request' });
    await new Promise((r) => setTimeout(r, 80));

    const stop = await request(ctx.app.app).post(`/api/sessions/${session.id}/stop`).expect(200);
    expect(stop.body).toEqual({ ok: true, stopped: true });
    const run = await waitForRunFinished(ctx, session.id, 0, 8000);
    expect(run.fin.data.status).toBe('stopped');
    const after = await request(ctx.app.app).get(`/api/sessions/${session.id}`).expect(200);
    expect(after.body.active).toBe(false);
    const again = await request(ctx.app.app).post(`/api/sessions/${session.id}/stop`).expect(200);
    expect(again.body.stopped).toBe(false);
  });

  it('emits budget warnings, stops tools when the token budget is exceeded, and reports provider errors', async () => {
    const ctx = await setupCtx();
    const srv = await startScripted([
      (req, res) => openAiTextStream(res, 'A very expensive answer.', { prompt_tokens: 900, completion_tokens: 300 }),
      (req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream exploded' } }));
      },
    ]);
    const { providerId, modelId } = await registerMock(ctx, srv.url);
    const session = await createSession(ctx, { providerId, modelId, mode: 'chat', tokenBudget: 1000 });
    await request(ctx.app.app).post(`/api/sessions/${session.id}/messages`).send({ content: 'Hi' }).expect(202);
    const run = await waitForRunFinished(ctx, session.id, 0);
    expect(run.fin.data.status).toBe('budget');
    const warnings = run.events.filter((e) => e.type === 'budget_warning');
    expect(warnings.map((w) => w.data.threshold)).toEqual(expect.arrayContaining([0.9, 1]));
    expect(warnings.some((w) => w.data.level === 'exceeded')).toBe(true);
    const assistant = await messagesOf(ctx, session.id);
    expect(assistant.at(-1)!.role).toBe('assistant');

    // A different session hitting a provider 500 ends with an error event and status.
    const errSession = await createSession(ctx, { providerId, modelId, mode: 'chat', tokenBudget: 50_000 });
    await request(ctx.app.app).post(`/api/sessions/${errSession.id}/messages`).send({ content: 'Trigger error' }).expect(202);
    const errRun = await waitForRunFinished(ctx, errSession.id, 0);
    expect(errRun.fin.data.status).toBe('error');
    const errEvent = errRun.events.find((e) => e.type === 'error');
    expect(errEvent).toBeTruthy();
    expect(errEvent!.data.code).toBe('SERVER');
    // The session API key must never leak into error events.
    expect(JSON.stringify(errRun.events)).not.toContain('sk-mock-secret');
  });
});
