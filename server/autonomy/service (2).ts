/**
 * Autonomous mode: the agent keeps working toward a goal on its own.
 *
 * A run is a row in the database plus a ticker owned by the app, never by a
 * request. That is what makes it survive the tab closing, and what lets it pick
 * itself up again after a deploy: the ticker re-reads the active runs on every
 * pass. Each step is one ordinary agent run on the existing runner and event
 * stream: the loop writes the next instruction into the run's own chat as a
 * user message, starts the run, waits for it to finish, records what it did and
 * its cost, then decides whether to continue.
 *
 * Guardrails are re-checked on every pass and the run stops itself when one is
 * reached: wall-clock minutes, number of steps, and cost in dollars. The wall
 * clock does not count time spent waiting for an approval. Anything destructive,
 * anything that spends money and anything that sends something to another person
 * still pauses for the user, even when the account has auto-approve switched on;
 * that gate lives in the runner, not here, so it cannot be skipped.
 */
import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import type { StudioDB } from '../db';
import type { EventBus } from '../events';
import type { AgentRunner } from '../agent/runner';
import { badRequest, conflict } from '../errors';
import { estimateMessageTokens } from '../../shared/tokens';
import type { UsageCapService } from '../usage/caps';
import {
  AUTONOMY_BLOCKED,
  AUTONOMY_DEFAULTS,
  AUTONOMY_GOAL_MET,
  AUTONOMY_LIMITS,
  type AutonomyRunView,
  type AutonomySettings,
  type AutonomyState,
  type AutonomyStatus,
  type AutonomyStepStatus,
  type AutonomyStepView,
} from '../../shared/autonomy';

export const AUTONOMY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS autonomy_runs (
     id TEXT PRIMARY KEY,
     owner_id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     goal TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'running',
     stop_reason TEXT,
     max_minutes INTEGER NOT NULL DEFAULT 20,
     max_steps INTEGER NOT NULL DEFAULT 8,
     max_cost REAL NOT NULL DEFAULT 0.5,
     steps_done INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0,
     paused_ms BIGINT NOT NULL DEFAULT 0,
     started_at BIGINT NOT NULL,
     ended_at BIGINT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_autonomy_runs_status ON autonomy_runs (owner_id, status)`,
  `CREATE TABLE IF NOT EXISTS autonomy_steps (
     id TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     idx INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'running',
     summary TEXT NOT NULL DEFAULT '',
     tool_calls INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0,
     started_at BIGINT NOT NULL,
     ended_at BIGINT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_autonomy_steps_run ON autonomy_steps (run_id, idx)`,
];

const KEYS = {
  enabled: 'autonomy_enabled',
  goal: 'autonomy_goal',
  maxMinutes: 'autonomy_max_minutes',
  maxSteps: 'autonomy_max_steps',
  maxCost: 'autonomy_max_cost_usd',
  pauseForRisky: 'autonomy_pause_for_risky',
} as const;

interface RunRow {
  id: string;
  owner_id: string;
  session_id: string;
  goal: string;
  status: AutonomyStatus;
  stop_reason: string | null;
  max_minutes: number;
  max_steps: number;
  max_cost: number;
  steps_done: number;
  cost_usd: number;
  paused_ms: number;
  started_at: number;
  ended_at: number | null;
}

interface StepRow {
  id: string;
  run_id: string;
  idx: number;
  status: AutonomyStepStatus;
  summary: string;
  tool_calls: number;
  cost_usd: number;
  started_at: number;
  ended_at: number | null;
}

const ACTIVE: AutonomyStatus[] = ['running', 'waiting_approval'];

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampCost(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(AUTONOMY_LIMITS.costUsd.max, Math.max(0, n)) * 100) / 100;
}

function firstStepPrompt(goal: string): string {
  return [
    '[Autonomous run] Nobody is watching this chat. Work toward the goal on your own, step by step.',
    '',
    `Goal: ${goal}`,
    '',
    'For each step: decide the next action, do it with your tools, look at the result, then say in one or two sentences what you did and what is left.',
    'Use as many tool calls in a step as the work needs. Do not ask me questions; if something is genuinely blocked, say exactly what is missing.',
    'Anything destructive, anything that spends money, or anything that sends a message to another person waits for my approval. Everything else you may do on your own.',
    `When the goal is fully met, end your reply with ${AUTONOMY_GOAL_MET} on its own line.`,
    `If you cannot continue, end your reply with ${AUTONOMY_BLOCKED} and say what you need.`,
  ].join('\n');
}

function nextStepPrompt(goal: string, index: number, previous: string): string {
  return [
    `[Autonomous run · step ${index}] Keep going toward the goal.`,
    '',
    `Goal: ${goal}`,
    previous ? `\nWhat you did last step:\n${previous.slice(-1200)}\n` : '',
    'Take the next step now. Same rules as before: no questions, the same guardrails,',
    `${AUTONOMY_GOAL_MET} on its own line once the goal is fully met, ${AUTONOMY_BLOCKED} if you are stuck.`,
  ].join('\n');
}

export class AutonomyService {
  private readonly db: StudioDB;
  private readonly runner: AgentRunner;
  private readonly bus: EventBus;
  /** Runs currently being advanced, so the ticker and a fresh start cannot double-step. */
  private readonly busy = new Set<string>();
  /** How long one tick represents, used to freeze the clock while an approval is pending. */
  readonly tickMs: number;
  /** Per-account daily caps, when the host wired them. */
  private readonly caps: UsageCapService | null;

  constructor(db: StudioDB, runner: AgentRunner, bus: EventBus, tickMs = 5_000, caps?: UsageCapService) {
    this.db = db;
    this.runner = runner;
    this.bus = bus;
    this.tickMs = tickMs;
    this.caps = caps ?? null;
  }

  async migrate(): Promise<void> {
    for (const statement of AUTONOMY_SCHEMA) await this.db.sql.prepare(statement).run();
  }

  // ---- settings ----------------------------------------------------------

  async settings(ownerId: string): Promise<AutonomySettings> {
    const read = async (key: string): Promise<string | null> => this.db.getUserSetting(ownerId, key);
    const [enabled, goal, minutes, steps, cost, risky] = await Promise.all([
      read(KEYS.enabled),
      read(KEYS.goal),
      read(KEYS.maxMinutes),
      read(KEYS.maxSteps),
      read(KEYS.maxCost),
      read(KEYS.pauseForRisky),
    ]);
    return {
      enabled: enabled === 'true',
      goal: goal || '',
      maxMinutes: clampInt(minutes, AUTONOMY_LIMITS.minutes.min, AUTONOMY_LIMITS.minutes.max, AUTONOMY_DEFAULTS.maxMinutes),
      maxSteps: clampInt(steps, AUTONOMY_LIMITS.steps.min, AUTONOMY_LIMITS.steps.max, AUTONOMY_DEFAULTS.maxSteps),
      maxCostUsd: clampCost(cost, AUTONOMY_DEFAULTS.maxCostUsd),
      pauseForRisky: risky === null ? AUTONOMY_DEFAULTS.pauseForRisky : risky === 'true',
    };
  }

  async saveSettings(ownerId: string, patch: Partial<AutonomySettings>): Promise<AutonomySettings> {
    const write = async (key: string, value: string): Promise<void> => this.db.setUserSetting(ownerId, key, value);
    if (patch.goal !== undefined) await write(KEYS.goal, String(patch.goal).slice(0, AUTONOMY_LIMITS.goalChars));
    if (patch.enabled !== undefined) await write(KEYS.enabled, patch.enabled ? 'true' : 'false');
    if (patch.maxMinutes !== undefined) {
      await write(KEYS.maxMinutes, String(clampInt(patch.maxMinutes, AUTONOMY_LIMITS.minutes.min, AUTONOMY_LIMITS.minutes.max, AUTONOMY_DEFAULTS.maxMinutes)));
    }
    if (patch.maxSteps !== undefined) {
      await write(KEYS.maxSteps, String(clampInt(patch.maxSteps, AUTONOMY_LIMITS.steps.min, AUTONOMY_LIMITS.steps.max, AUTONOMY_DEFAULTS.maxSteps)));
    }
    if (patch.maxCostUsd !== undefined) await write(KEYS.maxCost, String(clampCost(patch.maxCostUsd, AUTONOMY_DEFAULTS.maxCostUsd)));
    if (patch.pauseForRisky !== undefined) await write(KEYS.pauseForRisky, patch.pauseForRisky ? 'true' : 'false');
    return this.settings(ownerId);
  }

  // ---- state -------------------------------------------------------------

  async state(ownerId: string): Promise<AutonomyState> {
    const [settings, run, autoApproveTools] = await Promise.all([
      this.settings(ownerId),
      this.latestRun(ownerId),
      this.db.getUserSetting(ownerId, 'auto_approve_tools'),
    ]);
    const steps = run ? await this.stepsFor(run.id) : [];
    return {
      settings,
      run: run ? this.toView(run, steps) : null,
      autoApproveTools: autoApproveTools === 'true',
    };
  }

  async start(ownerId: string, input: { goal?: string } = {}): Promise<AutonomyRunView> {
    const settings = await this.settings(ownerId);
    const goal = String(input.goal ?? settings.goal ?? '').trim();
    if (!goal) {
      throw badRequest(
        'Autonomous mode needs a goal: what should the agent get done on its own?',
        'AUTONOMY_GOAL_REQUIRED',
        'الوضع المستقل محتاج هدف: الوكيل يعمل إيه لوحده؟',
      );
    }
    if (goal.length > AUTONOMY_LIMITS.goalChars) {
      throw badRequest('That goal is too long. Keep it under 4000 characters.', 'AUTONOMY_GOAL_TOO_LONG', 'الهدف طويل جداً. خليه أقل من ٤٠٠٠ حرف.');
    }
    const active = await this.activeRun(ownerId);
    if (active) {
      throw conflict(
        'An autonomous run is already active. Stop it before starting another one.',
        'AUTONOMY_ACTIVE',
        'فيه تشغيل مستقل شغال بالفعل. أوقفه الأول قبل ما تبدأ واحد تاني.',
      );
    }
    await this.db.setUserSetting(ownerId, KEYS.goal, goal);
    // Its own chat, so the loop never fights the conversation the user is typing in.
    const session = await this.db.createSession({ ownerId, title: `⏱ ${goal.replace(/\s+/g, ' ').slice(0, 60)}` });
    // Everything the loop needs to work unattended. Destructive actions stay gated
    // in the runner, and risky tools are gated there too while a run is autonomous.
    await this.db.updateSessionRow(session.id, {
      permissionsOverride: { read: 'allow', write: 'allow', shell: 'allow', network: 'allow' },
    });
    const id = `aut_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = Date.now();
    await this.db.sql
      .prepare(
        `INSERT INTO autonomy_runs (id, owner_id, session_id, goal, status, stop_reason, max_minutes, max_steps, max_cost, steps_done, cost_usd, paused_ms, started_at, ended_at)
         VALUES (?, ?, ?, ?, 'running', NULL, ?, ?, ?, 0, 0, 0, ?, NULL)`,
      )
      .run(id, ownerId, session.id, goal, settings.maxMinutes, settings.maxSteps, settings.maxCostUsd, now);
    const run = await this.getRun(id);
    if (!run) throw new Error('The autonomous run could not be created.');
    await this.notice(run, `Autonomous run started: ${goal.slice(0, 120)}`);
    // Start the first step now instead of waiting for the next tick.
    void this.guarded(run).catch(() => undefined);
    return this.toView(run, []);
  }

  async stop(ownerId: string, runId?: string): Promise<boolean> {
    const run = runId ? await this.getRunForOwner(ownerId, runId) : await this.activeRun(ownerId);
    if (!run) return false;
    await this.finish(run, 'stopped', 'user');
    return true;
  }

  // ---- the loop ----------------------------------------------------------

  async tick(): Promise<void> {
    const runs = await this.db.sql
      .prepare("SELECT * FROM autonomy_runs WHERE status IN ('running', 'waiting_approval') ORDER BY started_at ASC LIMIT 20")
      .all<RunRow>();
    for (const run of runs) {
      try {
        await this.guarded(run);
      } catch (err) {
        // A single bad pass must never leave the loop dead.
        console.error('[autonomy] tick failed:', (err as Error)?.message || err);
      }
    }
  }

  /** One advance at a time per run. */
  private async guarded(run: RunRow): Promise<void> {
    if (this.busy.has(run.id)) return;
    this.busy.add(run.id);
    try {
      await this.advance(run);
    } finally {
      this.busy.delete(run.id);
    }
  }

  private async advance(run: RunRow): Promise<void> {
    const now = Date.now();
    if (this.runner.isRunning(run.session_id)) {
      const pending = await this.runner.getPendingApprovals(run.session_id);
      if (pending.length > 0) {
        // Paused on an approval: the wall clock stops while the user decides.
        await this.db.sql
          .prepare("UPDATE autonomy_runs SET status = 'waiting_approval', paused_ms = paused_ms + ? WHERE id = ?")
          .run(this.tickMs, run.id);
        return;
      }
      if (run.status === 'waiting_approval') {
        await this.db.sql.prepare("UPDATE autonomy_runs SET status = 'running' WHERE id = ?").run(run.id);
      }
      const cost = await this.sessionCost(run.session_id);
      if (cost > run.cost_usd) {
        await this.db.sql.prepare('UPDATE autonomy_runs SET cost_usd = ? WHERE id = ?').run(cost, run.id);
        run.cost_usd = cost;
      }
      // The two limits that can stop a run that is still going.
      if (run.max_cost > 0 && cost >= run.max_cost) {
        await this.finish(run, 'limit', 'cost');
        return;
      }
      if (now - run.started_at - run.paused_ms >= run.max_minutes * 60_000) {
        await this.finish(run, 'limit', 'wall_clock');
        return;
      }
      return;
    }

    // Between steps: close the step that just finished, then decide.
    const open = await this.openStep(run.id);
    let lastText = '';
    if (open) {
      lastText = await this.lastAssistantText(run.session_id, open.started_at);
      const cost = await this.sessionCost(run.session_id);
      const delta = Math.max(0, cost - run.cost_usd);
      const toolCalls = await this.countToolCalls(run.session_id, open.started_at);
      if (!lastText.trim()) {
        // No answer at all: the step failed (a refused provider, a crash). Say so
        // in the log and stop the run instead of burning the remaining steps.
        const failure = await this.lastErrorText(run.session_id, open.started_at);
        await this.db.sql
          .prepare('UPDATE autonomy_steps SET status = ?, summary = ?, tool_calls = ?, cost_usd = ?, ended_at = ? WHERE id = ?')
          .run('error', failure || 'The step ended without an answer.', toolCalls, delta, now, open.id);
        await this.db.sql.prepare('UPDATE autonomy_runs SET cost_usd = ? WHERE id = ?').run(cost, run.id);
        await this.finish(run, 'error', 'error');
        return;
      }
      const blocked = lastText.includes(AUTONOMY_BLOCKED);
      const stepStatus: AutonomyStepStatus = blocked ? 'blocked' : 'done';
      await this.db.sql
        .prepare('UPDATE autonomy_steps SET status = ?, summary = ?, tool_calls = ?, cost_usd = ?, ended_at = ? WHERE id = ?')
        .run(stepStatus, lastText.slice(-1500), toolCalls, delta, now, open.id);
      await this.db.sql.prepare('UPDATE autonomy_runs SET cost_usd = ? WHERE id = ?').run(cost, run.id);
      run.cost_usd = cost;
      if (lastText.includes(AUTONOMY_GOAL_MET)) {
        await this.finish(run, 'done', 'goal_met');
        return;
      }
      if (blocked) {
        await this.finish(run, 'stopped', 'blocked');
        return;
      }
    }

    const elapsed = now - run.started_at - run.paused_ms;
    if (elapsed >= run.max_minutes * 60_000) {
      await this.finish(run, 'limit', 'wall_clock');
      return;
    }
    if (run.steps_done >= run.max_steps) {
      await this.finish(run, 'limit', 'steps');
      return;
    }
    if (run.max_cost > 0 && run.cost_usd >= run.max_cost) {
      await this.finish(run, 'limit', 'cost');
      return;
    }
    // The account's daily cap stops the loop too: the next step would be refused
    // by the runner anyway, so end the run with the reason instead of spinning.
    if (this.caps) {
      const session = await this.db.getSession(run.session_id);
      const cap = await this.caps.check(session?.ownerId ?? null);
      if (cap.capped) {
        await this.finish(run, 'limit', 'usage_cap');
        return;
      }
    }
    await this.startStep(run, lastText);
  }

  private async startStep(run: RunRow, previous: string): Promise<void> {
    const session = await this.db.getSession(run.session_id);
    if (!session) {
      await this.finish(run, 'error', 'session_missing');
      return;
    }
    const index = run.steps_done + 1;
    const stepId = `ast_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = Date.now();
    await this.db.sql
      .prepare(
        `INSERT INTO autonomy_steps (id, run_id, idx, status, summary, tool_calls, cost_usd, started_at, ended_at)
         VALUES (?, ?, ?, 'running', '', 0, 0, ?, NULL)`,
      )
      .run(stepId, run.id, index, now);
    await this.db.sql.prepare('UPDATE autonomy_runs SET steps_done = ? WHERE id = ?').run(index, run.id);
    const content = index === 1 ? firstStepPrompt(run.goal) : nextStepPrompt(run.goal, index, previous);
    const message = await this.db.addMessage({
      sessionId: run.session_id,
      role: 'user',
      content,
      attachments: [],
      tokensEst: estimateMessageTokens({ role: 'user', content, attachments: [] }),
    });
    await this.bus.emit(run.session_id, 'user_message', {
      messageId: message.id,
      content,
      attachments: [],
      model: { providerId: session.providerId, modelId: session.modelId },
      autonomous: true,
    });
    try {
      await this.runner.startRun(run.session_id, { autonomy: true });
    } catch {
      // The session was busy: hand the step back and retry on the next pass
      // rather than burning one of the user's steps.
      await this.db.sql.prepare('DELETE FROM autonomy_steps WHERE id = ?').run(stepId);
      await this.db.sql.prepare('UPDATE autonomy_runs SET steps_done = ? WHERE id = ?').run(run.steps_done, run.id);
    }
  }

  private async finish(run: RunRow, status: AutonomyStatus, reason: string): Promise<void> {
    const current = await this.getRun(run.id);
    if (!current || current.ended_at) return;
    const now = Date.now();
    const cost = await this.sessionCost(run.session_id);
    await this.db.sql
      .prepare('UPDATE autonomy_runs SET status = ?, stop_reason = ?, cost_usd = ?, ended_at = ? WHERE id = ?')
      .run(status, reason, cost, now, run.id);
    const open = await this.openStep(run.id);
    if (open) {
      const text = await this.lastAssistantText(run.session_id);
      const stepStatus: AutonomyStepStatus = status === 'done' ? 'done' : status === 'error' ? 'error' : 'stopped';
      await this.db.sql
        .prepare('UPDATE autonomy_steps SET status = ?, summary = ?, ended_at = ? WHERE id = ?')
        .run(stepStatus, text.slice(-1500), now, open.id);
    }
    if (this.runner.isRunning(run.session_id)) this.runner.stop(run.session_id);
    await this.notice(run, `Autonomous run ${status} (${reason})`);
  }

  // ---- helpers -----------------------------------------------------------

  private async notice(run: RunRow, message: string): Promise<void> {
    try {
      await this.bus.emit(run.session_id, 'notice', { autonomy: true, runId: run.id, message });
    } catch {
      /* an event that cannot be stored must not stop the run */
    }
  }

  /** The last error the runner emitted during this step, for the step log. */
  private async lastErrorText(sessionId: string, since: number): Promise<string> {
    try {
      const row = await this.db.sql
        .prepare("SELECT data FROM events WHERE session_id = ? AND type = 'error' AND ts >= ? ORDER BY id DESC LIMIT 1")
        .get<{ data: string }>(sessionId, since);
      if (!row?.data) return '';
      const parsed = JSON.parse(row.data) as { message?: string; code?: string };
      return `Run failed: ${parsed.message || parsed.code || 'unknown error'}`.slice(0, 600);
    } catch {
      return '';
    }
  }

  /** The last answer the agent wrote during this step (not an earlier one). */
  private async lastAssistantText(sessionId: string, since = 0): Promise<string> {
    const messages = await this.db.getMessages(sessionId);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.role !== 'assistant') continue;
      if (since && Number(message.createdAt) < since) return '';
      if (String(message.content || '').trim()) return String(message.content);
    }
    return '';
  }

  private async sessionCost(sessionId: string): Promise<number> {
    try {
      const usage = await this.db.getSessionUsage(sessionId, 0);
      return Number(usage.cost) || 0;
    } catch {
      return 0;
    }
  }

  private async countToolCalls(sessionId: string, since: number): Promise<number> {
    try {
      const row = await this.db.sql
        .prepare("SELECT COUNT(*) AS c FROM events WHERE session_id = ? AND type = 'tool_call' AND ts >= ?")
        .get<{ c: number | string }>(sessionId, since);
      return Number(row?.c || 0);
    } catch {
      return 0;
    }
  }

  private async getRun(id: string): Promise<RunRow | null> {
    return this.db.sql.prepare('SELECT * FROM autonomy_runs WHERE id = ?').get<RunRow>(id);
  }

  private async getRunForOwner(ownerId: string, id: string): Promise<RunRow | null> {
    return this.db.sql.prepare('SELECT * FROM autonomy_runs WHERE id = ? AND owner_id = ?').get<RunRow>(id, ownerId);
  }

  private async activeRun(ownerId: string): Promise<RunRow | null> {
    return this.db.sql
      .prepare("SELECT * FROM autonomy_runs WHERE owner_id = ? AND status IN ('running', 'waiting_approval') ORDER BY started_at DESC LIMIT 1")
      .get<RunRow>(ownerId);
  }

  private async latestRun(ownerId: string): Promise<RunRow | null> {
    return this.db.sql
      .prepare('SELECT * FROM autonomy_runs WHERE owner_id = ? ORDER BY started_at DESC LIMIT 1')
      .get<RunRow>(ownerId);
  }

  private async stepsFor(runId: string): Promise<StepRow[]> {
    return this.db.sql.prepare('SELECT * FROM autonomy_steps WHERE run_id = ? ORDER BY idx ASC').all<StepRow>(runId);
  }

  private async openStep(runId: string): Promise<StepRow | null> {
    return this.db.sql
      .prepare("SELECT * FROM autonomy_steps WHERE run_id = ? AND status = 'running' ORDER BY idx DESC LIMIT 1")
      .get<StepRow>(runId);
  }

  private toView(run: RunRow, steps: StepRow[]): AutonomyRunView {
    const elapsedMs = Math.max(0, (run.ended_at ?? Date.now()) - run.started_at - (Number(run.paused_ms) || 0));
    return {
      id: run.id,
      sessionId: run.session_id,
      goal: run.goal,
      status: run.status,
      stopReason: (run.stop_reason as AutonomyRunView['stopReason']) ?? null,
      stepsDone: Number(run.steps_done) || 0,
      maxSteps: Number(run.max_steps) || AUTONOMY_DEFAULTS.maxSteps,
      maxMinutes: Number(run.max_minutes) || AUTONOMY_DEFAULTS.maxMinutes,
      maxCostUsd: Number(run.max_cost) || 0,
      costUsd: Number(run.cost_usd) || 0,
      startedAt: Number(run.started_at),
      endedAt: run.ended_at ? Number(run.ended_at) : null,
      elapsedMs,
      steps: steps.map((step) => this.toStepView(step)),
    };
  }

  private toStepView(step: StepRow): AutonomyStepView {
    return {
      id: step.id,
      index: Number(step.idx),
      status: step.status,
      summary: step.summary || '',
      toolCalls: Number(step.tool_calls) || 0,
      costUsd: Number(step.cost_usd) || 0,
      startedAt: Number(step.started_at),
      endedAt: step.ended_at ? Number(step.ended_at) : null,
    };
  }
}

/** Runs the loop on a timer. The app owns it, not any request. */
export class AutonomyLoop {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly service: AutonomyService, private readonly intervalMs = 5_000) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    try {
      await this.service.tick();
    } catch (err) {
      console.error('[autonomy] loop error:', (err as Error)?.message || err);
    }
  }
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

function ah(fn: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/** The autonomous-mode API. Mounted inside createApp, below the account wall. */
export function mountAutonomyRoutes(app: Express, service: AutonomyService): void {
  const ownerId = (req: Request): string => req.auth?.userId || req.auth?.user?.id || '';

  app.get('/api/autonomy', ah(async (req, res) => {
    res.json(await service.state(ownerId(req)));
  }));

  app.put('/api/autonomy/settings', ah(async (req, res) => {
    const body = (req.body || {}) as Partial<AutonomySettings>;
    res.json({ settings: await service.saveSettings(ownerId(req), body) });
  }));

  app.post('/api/autonomy/start', ah(async (req, res) => {
    const body = (req.body || {}) as { goal?: string };
    res.json({ run: await service.start(ownerId(req), body) });
  }));

  app.post('/api/autonomy/stop', ah(async (req, res) => {
    const body = (req.body || {}) as { runId?: string };
    res.json({ ok: await service.stop(ownerId(req), body.runId) });
  }));
}
