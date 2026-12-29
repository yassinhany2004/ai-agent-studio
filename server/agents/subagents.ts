/**
 * SubAgents: one main agent that splits a task across parallel workers.
 *
 * The main agent decides. It calls the `spawn_subagents` tool with a list of
 * scoped slices; this module runs each slice as a real run of the existing
 * agent runner - its own session, its own context, its own tool set - all at
 * the same time, and hands the structured results back as one tool result for
 * the main agent to merge.
 *
 * Deliberate choices:
 * - No second runner. Each worker is `AgentRunner.startRun` on a child session,
 *   so tools, permissions, compaction, provider routing, usage accounting and
 *   the event stream are the same code the normal chat uses.
 * - Child sessions are marked `sub_agent = 1`, so they stay in the usage ledger
 *   (the money is real) but never appear as chats in the sidebar.
 * - A worker cannot hang the batch: a per-worker timeout stops it, and a failed
 *   or timed-out worker reports that and leaves the others running.
 * - A worker cannot wait on a human: an approval request inside a sub-agent is
 *   denied immediately with a reason, so the fan-out never parks on a dialog
 *   nobody is looking at.
 */
import crypto from 'node:crypto';
import type { AppConfig } from '../config';
import type { StudioDB } from '../db';
import type { EventBus } from '../events';
import type { AgentRunner } from '../agent/runner';
import type { SessionPublic, SubAgentBatchView, SubAgentState, SubAgentView, TokenUsage } from '../../shared/types';

export const SUBAGENT_MAX_TASKS = 6;
export const SUBAGENT_DEFAULT_CONCURRENCY = 3;
export const SUBAGENT_MAX_CONCURRENCY = 6;
export const SUBAGENT_DEFAULT_TIMEOUT_MS = 120_000;
export const SUBAGENT_MAX_TIMEOUT_MS = 600_000;
/** Ceiling across every fan-out on the instance, so two batches cannot pile up. */
export const SUBAGENT_GLOBAL_MAX = 8;

export interface SubAgentTaskInput {
  task: string;
  label?: string;
  /** Tool names this worker may use. Empty means the whole set for its mode. */
  tools?: string[];
}

export interface SubAgentBatchInput {
  parentSessionId: string;
  parentRunId?: string;
  tasks: SubAgentTaskInput[];
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SubAgentBatchDeps {
  db: StudioDB;
  bus: EventBus;
  runner: AgentRunner;
  config: AppConfig;
}

interface BatchState extends SubAgentBatchView {
  /** The session whose live stream shows this fan-out. */
  parentSessionId: string;
}

interface Slot {
  release: () => void;
}

const ZERO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, estimated: false };

function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage {
  const left = a || ZERO_USAGE;
  const right = b || ZERO_USAGE;
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: left.cost + right.cost,
    estimated: left.estimated || right.estimated,
  };
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function trimResult(text: string, max = 4000): string {
  const clean = String(text || '').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** A tiny counting semaphore: no dependency, no fairness surprises. */
class Gate {
  private readonly limit: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  async enter(): Promise<Slot> {
    if (this.active < this.limit) {
      this.active += 1;
      return { release: () => this.leave() };
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
    return { release: () => this.leave() };
  }

  private leave(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiting.shift();
    if (next) next();
  }
}

export class SubAgentOrchestrator {
  private readonly deps: SubAgentBatchDeps;
  private readonly gate = new Gate(SUBAGENT_GLOBAL_MAX);

  constructor(deps: SubAgentBatchDeps) {
    this.deps = deps;
  }

  async runBatch(input: SubAgentBatchInput): Promise<SubAgentBatchView> {
    const { db } = this.deps;
    const parent = await db.getSession(input.parentSessionId);
    if (!parent) throw new Error('The session this fan-out belongs to no longer exists.');

    const tasks = (input.tasks || [])
      .map((t) => ({ task: String(t?.task || '').trim(), label: String(t?.label || '').trim(), tools: (t?.tools || []).map((n) => String(n)).filter(Boolean) }))
      .filter((t) => t.task.length > 0)
      .slice(0, SUBAGENT_MAX_TASKS);
    if (!tasks.length) throw new Error('A fan-out needs at least one task with a description.');

    const concurrency = clamp(input.concurrency, 1, Math.min(SUBAGENT_MAX_CONCURRENCY, tasks.length), Math.min(SUBAGENT_DEFAULT_CONCURRENCY, tasks.length));
    const timeoutMs = clamp(input.timeoutMs, 5_000, SUBAGENT_MAX_TIMEOUT_MS, SUBAGENT_DEFAULT_TIMEOUT_MS);
    const batchId = `sub_${crypto.randomBytes(6).toString('hex')}`;
    const items: SubAgentView[] = tasks.map((t, index) => ({
      batchId,
      index,
      label: t.label || `#${index + 1}`,
      task: t.task,
      state: 'queued' as SubAgentState,
      tools: t.tools.length ? t.tools : undefined,
    }));
    const batch: BatchState = {
      batchId,
      parentSessionId: parent.id,
      runId: input.parentRunId,
      items,
      concurrency,
      startedAt: Date.now(),
      status: 'running',
      usage: ZERO_USAGE,
    };

    // One event announces the split before any worker starts, so the UI can show
    // the plan (and its cost ceiling) rather than appearing once work is done.
    for (const item of items) await this.emit(batch, item);

    const queue = items.map((i) => i.index);
    const workers: Promise<void>[] = [];
    const runNext = async (): Promise<void> => {
      for (;;) {
        const next = queue.shift();
        if (next === undefined) return;
        await this.runOne(batch, items[next], parent, timeoutMs, input.signal);
      }
    };
    for (let i = 0; i < concurrency; i += 1) workers.push(runNext());
    await Promise.all(workers);

    batch.endedAt = Date.now();
    batch.wallMs = batch.endedAt - batch.startedAt;
    batch.sequentialMs = items.reduce((sum, item) => sum + (item.durationMs || 0), 0);
    batch.status = 'done';
    batch.usage = items.reduce<TokenUsage>((sum, item) => addUsage(sum, item.usage), ZERO_USAGE);
    // The last event carries the finished batch so the panel and the log agree.
    await this.emit(batch, null);
    return batch;
  }

  private async runOne(
    batch: BatchState,
    item: SubAgentView,
    parent: SessionPublic,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const { db, runner } = this.deps;
    const slot = await this.gate.enter();
    // Held in an object so TypeScript does not narrow it to null: the real
    // unsubscribe lands asynchronously, after the backlog replay resolves.
    const stream = { unsubscribe: null as (() => void) | null };
    let childId: string | null = null;
    let timer: NodeJS.Timeout | null = null;
    let graceTimer: NodeJS.Timeout | null = null;
    try {
      if (signal?.aborted) {
        item.state = 'stopped';
        item.endedAt = Date.now();
        await this.emit(batch, item);
        return;
      }
      const child = await db.createSession({
        ownerId: parent.ownerId ?? null,
        projectId: parent.projectId,
        title: `↳ ${item.label}`,
        mode: parent.mode === 'plan' ? 'plan' : 'build',
        personaId: parent.personaId,
        providerId: parent.providerId,
        modelId: parent.modelId,
        workspaceDir: parent.workspaceDir,
        tokenBudget: parent.tokenBudget,
      });
      childId = child.id;
      item.sessionId = child.id;
      // Marked, not deleted: the spend it makes is real and must stay in the
      // usage ledger, while the chat list stays the user's own chats.
      try {
        await db.sql.prepare('UPDATE sessions SET sub_agent = 1, parent_session_id = ? WHERE id = ?').run(parent.id, child.id);
      } catch {
        /* older database without the column: the run still works */
      }
      // The worker inherits the parent's per-session permissions, so a slice
      // never gets a wider reach than the chat that asked for it.
      const override = parent.permissionsOverride;
      if (override && Object.keys(override).length) {
        await db.updateSessionRow(child.id, { permissionsOverride: override as Record<string, string> });
      }
      await db.addMessage({
        sessionId: child.id,
        role: 'user',
        content: item.task,
        attachments: [],
        tokensEst: Math.ceil(item.task.length / 4),
      });

      item.state = 'running';
      item.startedAt = Date.now();
      await this.emit(batch, item);

      const settled = new Promise<'finished' | 'timeout' | 'aborted'>((resolve) => {
        let done = false;
        const finish = (reason: 'finished' | 'timeout' | 'aborted') => {
          if (done) return;
          done = true;
          resolve(reason);
        };
        timer = setTimeout(() => finish('timeout'), timeoutMs);
        timer.unref?.();
        if (signal) {
          const onAbort = () => finish('aborted');
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        void this.deps.bus
          .subscribe(child.id, 0, (event) => {
            if (event.type === 'tool_call') {
              const status = String(event.data?.status || '');
              if (status === 'running') {
                item.steps = (item.steps || 0) + 1;
                item.lastStep = String(event.data?.title || event.data?.name || '');
                void this.emit(batch, item);
              }
            } else if (event.type === 'usage') {
              const usage = event.data?.usage as TokenUsage | undefined;
              if (usage && !event.data?.cached) {
                item.usage = addUsage(item.usage, usage);
                void this.emit(batch, item);
              }
            } else if (event.type === 'approval_request') {
              // Nobody is watching a sub-agent's dialog. Deny it with a reason so
              // the worker adapts instead of parking the whole fan-out.
              const approvalId = String(event.data?.approvalId || '');
              if (approvalId) runner.resolveApproval(child.id, approvalId, { approved: false });
            } else if (event.type === 'run_finished') {
              finish('finished');
            }
          })
          .then((unsub) => {
            stream.unsubscribe = unsub;
            if (done) unsub();
          });
      });

      const { runId } = await runner.startRun(child.id, {
        subAgent: {
          batchId: batch.batchId,
          index: item.index,
          total: batch.items.length,
          label: item.label,
          task: item.task,
          allowTools: item.tools,
        },
      });
      void runId;

      const outcome = await settled;
      if (timer) clearTimeout(timer);
      if (outcome !== 'finished') {
        runner.stop(child.id);
        // Give the runner a moment to record the stop and its usage before the
        // result is read; the stop watchdog guarantees this terminates.
        await new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, 4_000);
          graceTimer.unref?.();
          const poll = setInterval(() => {
            if (!runner.isRunning(child.id!)) {
              clearInterval(poll);
              if (graceTimer) clearTimeout(graceTimer);
              resolve();
            }
          }, 150);
          poll.unref?.();
        });
      }

      const messages = await db.getMessages(child.id);
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim());
      item.result = lastAssistant ? trimResult(String(lastAssistant.content)) : '';
      if (outcome === 'timeout') {
        item.state = 'timeout';
        item.error = `Timed out after ${Math.round(timeoutMs / 1000)}s and was stopped.`;
      } else if (outcome === 'aborted') {
        item.state = 'stopped';
        item.error = 'Stopped because the main run was stopped.';
      } else if (item.result) {
        item.state = 'done';
      } else {
        item.state = 'failed';
        item.error = 'The worker finished without producing a result.';
      }
    } catch (err) {
      item.state = 'failed';
      item.error = (err as Error)?.message || 'Sub-agent failed.';
    } finally {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (stream.unsubscribe) {
        try {
          stream.unsubscribe();
        } catch {
          /* ignore */
        }
      }
      if (childId) {
        // A worker that is somehow still running must not outlive its slice.
        try {
          if (this.deps.runner.isRunning(childId)) this.deps.runner.stop(childId);
        } catch {
          /* ignore */
        }
      }
      item.endedAt = Date.now();
      if (item.startedAt) item.durationMs = item.endedAt - item.startedAt;
      await this.emit(batch, item);
      slot.release();
    }
  }

  /** One `subagent` event per change; the UI merges them by batch and index. */
  private async emit(batch: BatchState, item: SubAgentView | null): Promise<void> {
    try {
      await this.deps.bus.emit(batch.parentSessionId, 'subagent', {
        batchId: batch.batchId,
        runId: batch.runId,
        concurrency: batch.concurrency,
        startedAt: batch.startedAt,
        endedAt: batch.endedAt,
        wallMs: batch.wallMs,
        sequentialMs: batch.sequentialMs,
        status: batch.status || 'running',
        usage: batch.usage,
        item,
      });
    } catch {
      /* the session may be gone; results still return through the tool result */
    }
  }
}
