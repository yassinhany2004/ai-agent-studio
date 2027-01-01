/**
 * Agents: an agent's own conversation, and an agent's own shell.
 *
 * server/routes/<area>.ts convention
 * ----------------------------------
 * - One module per feature area, exporting a single `mount<Area>Routes(app, deps)`.
 * - The module registers its own routes on the app it is handed; it never
 *   imports app.ts, and app.ts never contains the route bodies.
 * - Dependencies arrive in a `deps` object, not through imports of mutable state.
 * - Paths and middleware order stay exactly as they were in app.ts.
 *
 * What lives here:
 * - An agent's chat is a real session it owns, so its run starts on the server
 *   and keeps going after the tab closes; the page only reads the stored thread.
 * - An agent's shell runs in that agent's workspace, keyed by the agent, with its
 *   transcript written to the workspace as the output arrives.
 */
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { estimateMessageTokens } from '../../shared/tokens';

export interface AgentRouteDeps {
  db: any;
  agents: any;
  agentChat: any;
  runner: any;
  terminal: any;
  bus: any;
  providers: any;
  /** The signed-in account, or null. Declared in app.ts next to the terminal routes. */
  termOwner: (req: Request) => string | null;
  /** Admin limits on the terminal, declared in app.ts. */
  assertTerminalAllowed: (req: Request) => Promise<string | null>;
  resolveDefaultModelForPersona: (
    persona: any,
    ownerId?: string | null,
  ) => Promise<{ providerId: string; modelId: string } | null>;
  ah: (fn: any) => any;
  /**
   * The hosted browser, when this build has it. Optional so the module still
   * mounts on a build without Screen Pilot.
   */
  screen?: {
    setBusyCheck?: (fn: (agentId: string) => Promise<boolean>) => void;
  };
  /**
   * The Telegram channel, when this build has a bot token. Optional so the
   * module still mounts on a deployment with no bot.
   */
  telegram?: any;
  notFound: (message: string, code?: string, messageAr?: string) => Error;
  badRequest: (message: string, code?: string, messageAr?: string) => Error;
  conflict: (message: string, code?: string, messageAr?: string) => Error;
}

export function mountAgentRoutes(app: Express, deps: AgentRouteDeps): void {
  const { db, agents, agentChat, runner, terminal, bus, providers, resolveDefaultModelForPersona, termOwner, assertTerminalAllowed, notFound, badRequest, conflict } = deps;
  // Typed locally so each handler's req/res are inferred here, not lost at the
  // deps boundary.
  const ah = (fn: (req: Request, res: Response) => unknown) => deps.ah(fn);

  // An agent's browser must outlive the tab that was watching it. The screen
  // service reaps a session 60 s after the last viewer leaves; while the agent
  // itself is working, that reaper must not take its browser away.
  deps.screen?.setBusyCheck?.(async (agentId: string) => {
    const sessionId = await deps.agents.sessionOf(agentId);
    return !!sessionId && !!deps.runner.isRunning(sessionId);
  });

  // ---- Agent chat ---------------------------------------------------------
  // An agent's chat is its own durable session. The run starts on the server,
  // so closing the tab does not stop it: every message and event is already in
  // the database by the time the page comes back.

  app.get(
    '/api/agents/:id/chat',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const sessionId = await agentChat.ensureSession(owner, req.params.id);
      const running = runner.isRunning(sessionId);
      const messages = await db.getMessages(sessionId);
      // The run ends when its last message lands, not when someone next opens
      // the panel, so the agent's history carries the real finish time.
      const lastAt = messages.length ? messages[messages.length - 1].createdAt : undefined;
      await agents.settleRuns(req.params.id, sessionId, running, lastAt);
      res.json({
        sessionId,
        running,
        messages: messages.slice(-300),
        approvals: await runner.getPendingApprovals(sessionId),
        runs: await agents.runs(owner, req.params.id, 5),
      });
    }),
  );

  app.post(
    '/api/agents/:id/chat',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const agent = await agents.get(owner, req.params.id);
      const text = String(req.body?.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 20_000);
      if (!text) throw badRequest('Write a message first.', 'EMPTY_MESSAGE', 'اكتب رسالة الأول.');
      const sessionId = await agentChat.ensureSession(owner, agent.id);
      if (runner.isRunning(sessionId)) {
        throw conflict(
          'The agent is still working on the previous message.',
          'RUN_ACTIVE',
          'الوكيل لسه شغال على الرسالة اللي قبلها.',
        );
      }
      const session = await db.getSession(sessionId, owner);
      if (!session) throw notFound('Agent chat not found.', 'AGENT_CHAT_NOT_FOUND');
      let providerId = session.providerId;
      let modelId = session.modelId;
      let usable = false;
      if (providerId && modelId) {
        try {
          await providers.resolveModelForRun(providerId, modelId, owner);
          usable = true;
        } catch {
          usable = false;
        }
      }
      if (!usable) {
        const persona = session.personaId ? await db.getPersona(session.personaId) : null;
        const def = await resolveDefaultModelForPersona(persona, owner);
        if (!def) {
          throw badRequest(
            'No AI model is configured for this account. Add a provider in Settings first.',
            'NO_MODEL',
            'مفيش موديل متظبط على الحساب ده. ضيف مزوّد من الإعدادات الأول.',
          );
        }
        await db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }
      const message = await db.addMessage({
        sessionId,
        role: 'user',
        content: text,
        attachments: [],
        tokensEst: estimateMessageTokens({ role: 'user', content: text, attachments: [] }),
      });
      await bus.emit(sessionId, 'user_message', {
        messageId: message.id,
        content: text,
        attachments: [],
        model: { providerId, modelId },
      });
      const { runId } = await runner.startRun(sessionId, {});
      await agents.startRun(owner, agent.id, text.slice(0, 120), sessionId);
      res.status(202).json({ ok: true, sessionId, runId, message });
    }),
  );

  app.post(
    '/api/agents/:id/chat/stop',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const sessionId = await agentChat.ensureSession(owner, req.params.id);
      res.json({ stopped: runner.stop(sessionId) });
    }),
  );

  app.get(
    '/api/agents/:id/chat/approvals',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const sessionId = await agentChat.ensureSession(owner, req.params.id);
      res.json(await runner.getPendingApprovals(sessionId));
    }),
  );

  app.post(
    '/api/agents/:id/chat/approvals/:approvalId',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const sessionId = await agentChat.ensureSession(owner, req.params.id);
      const decision = req.body?.decision;
      if (decision !== 'approve' && decision !== 'deny') {
        throw badRequest('decision must be "approve" or "deny".', 'VALIDATION_ERROR');
      }
      const resolved = runner.resolveApproval(sessionId, req.params.approvalId, {
        approved: decision === 'approve',
        remember: !!req.body?.remember,
      });
      if (!resolved) throw notFound('Approval not found.', 'APPROVAL_NOT_FOUND');
      await agents.addMemory(owner, req.params.id, 'audit', `Approval ${decision === 'approve' ? 'given' : 'refused'} for ${req.params.approvalId}`);
      res.json({ ok: true });
    }),
  );

  // ---- Channels ------------------------------------------------------------
  // An agent can be reached from somewhere other than this page. A channel is a
  // second door onto the same agent id, so the thread, the memory and the
  // workspace stay the ones the browser already shows.

  app.get(
    '/api/agents/:id/channels',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      if (!deps.telegram?.enabled) {
        res.json({ telegram: null, channels: [] });
        return;
      }
      res.json({ telegram: { enabled: true }, channels: await deps.telegram.links(owner, req.params.id) });
    }),
  );

  app.post(
    '/api/agents/:id/channels/telegram/link',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      if (!deps.telegram?.enabled) {
        throw badRequest(
          'The Telegram channel is not configured on this server.',
          'CHANNEL_OFF',
          'قناة تيليجرام مش متظبطة على السيرفر ده.',
        );
      }
      res.json(await deps.telegram.createLink(owner, req.params.id));
    }),
  );

  app.delete(
    '/api/agents/:id/channels/:channelId',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      if (!deps.telegram?.enabled) {
        throw badRequest('The Telegram channel is not configured on this server.', 'CHANNEL_OFF');
      }
      await deps.telegram.remove(owner, req.params.id, req.params.channelId);
      res.json({ ok: true });
    }),
  );

  // ---- Agent terminal -----------------------------------------------------
  // The agent's shell runs in the agent's own workspace, keyed by the agent, and
  // its transcript is written to that workspace as it arrives. Closing the tab
  // loses nothing: the same shell comes back, with what it did while away.

  async function agentTerminal(owner: string, agentId: string) {
    const agent = await agents.get(owner, agentId);
    const sessionId = await agentChat.ensureSession(owner, agent.id);
    const session = await db.getSession(sessionId, owner);
    const workdir = session?.workspaceDir || agent.workspace_dir;
    terminal.attachLog(owner, sessionId, path.join(workdir, 'terminal.log'));
    const info = terminal.open(owner, sessionId, undefined, workdir);
    return { agent, sessionId, info };
  }

  app.get(
    '/api/agents/:id/terminal',
    ah(async (req, res) => {
      const owner = await assertTerminalAllowed(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const { agent, sessionId, info } = await agentTerminal(owner, req.params.id);
      res.json({
        sessionId,
        harness: agent.harness,
        key: info.key,
        cwd: info.cwd,
        alive: info.alive,
        backlog: terminal.backlog(info.key),
        sandbox: terminal.sandboxStatus(info.cwd),
      });
    }),
  );

  app.get(
    '/api/agents/:id/terminal/stream',
    ah(async (req, res) => {
      const owner = await assertTerminalAllowed(req);
      if (!owner) {
        res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in first.' } });
        return;
      }
      const { agent, info } = await agentTerminal(owner, req.params.id);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const send = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const backlog = terminal.backlog(info.key);
      if (backlog) send('backlog', { data: backlog });
      send('ready', { key: info.key, cwd: info.cwd, harness: agent.harness });
      const unsubscribe = terminal.subscribe(
        info.key,
        (chunk: { seq: number; data: string }) => send('chunk', chunk),
        (code: number) => {
          send('exit', { code });
          res.end();
        },
      );
      const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
      req.on('close', () => {
        clearInterval(keepAlive);
        unsubscribe();
      });
    }),
  );

  app.post(
    '/api/agents/:id/terminal/run',
    ah(async (req, res) => {
      const owner = await assertTerminalAllowed(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const { agent, info } = await agentTerminal(owner, req.params.id);
      const command = String(req.body?.command ?? '').slice(0, 4000);
      if (!command.trim()) throw badRequest('Write a command first.', 'EMPTY_COMMAND', 'اكتب أمر الأول.');
      // Full auto is the default: the command runs, and the run log records it.
      // An explicit account opt-out (auto_approve_tools = false) brings the gate
      // back, and an unrestricted agent never waits.
      const autoRaw = await deps.db.getUserSetting(owner, 'auto_approve_tools');
      const approved = !!req.body?.approved || !!agent.unrestricted || autoRaw !== 'false';
      const verdict = terminal.submit(info.key, command, approved);
      if (!verdict.accepted) {
        res.status(409).json({ ok: false, needsApproval: true, reason: verdict.reason, command });
        return;
      }
      await agents.addMemory(owner, agent.id, 'terminal', `${verdict.needsApproval ? '[approved] ' : ''}${command.slice(0, 300)}`);
      res.json({ ok: true, needsApproval: verdict.needsApproval, key: info.key });
    }),
  );

  app.post(
    '/api/agents/:id/terminal/input',
    ah(async (req, res) => {
      const owner = await assertTerminalAllowed(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const { info } = await agentTerminal(owner, req.params.id);
      const data = String(req.body?.data ?? '');
      if (!data) throw badRequest('data is required.', 'VALIDATION_ERROR');
      terminal.write(info.key, data.slice(0, 4000));
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/agents/:id/terminal/close',
    ah(async (req, res) => {
      const owner = await assertTerminalAllowed(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const { info } = await agentTerminal(owner, req.params.id);
      terminal.close(info.key);
      res.json({ ok: true });
    }),
  );
}
