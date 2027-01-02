/**
 * The action trail.
 *
 * NOCA's most useful idea is not the sandbox: it is that a computer-use agent
 * leaves a record you can inspect afterwards - what it proposed, what was
 * approved, what it actually did, and how it ended. The Studio already gates
 * dangerous tools behind an approval and already streams the same events to the
 * Live Screen, but the screen is a live view, not a record: close the tab and
 * the trail is gone.
 *
 * So this is the durable half. One row per tool call, written when the decision
 * is made and updated when the call finishes, so a run can be audited after the
 * fact without replaying a transcript. Arguments are kept as a short digest, not
 * as the payload: the point is to see that a command ran, what it touched and
 * who approved it, not to keep a copy of every file it read.
 */
import crypto from 'node:crypto';

export type ActionStatus = 'denied' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'skipped';

export interface ActionRecord {
  sessionId: string;
  runId?: string;
  callId: string;
  tool: string;
  kind: string;
  /** A short digest of the arguments: the first useful fields, never secrets. */
  argsDigest: string;
  status: ActionStatus;
  approvedBy?: 'policy' | 'user' | 'full_auto' | 'denied';
}

export interface ActionRow extends ActionRecord {
  id: string;
  outputDigest: string;
  durationMs: number;
  createdAt: number;
  updatedAt: number;
}

const SECRET_KEY = /(key|token|secret|password|passwd|authorization|cookie)/i;
const MAX_DIGEST = 240;

/** What a call was about, small enough to keep and safe to show. */
export function digestArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) {
      parts.push(`${key}=<redacted>`);
      continue;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (text === undefined) continue;
    const short = text.length > 60 ? `${text.slice(0, 57)}...` : text;
    parts.push(`${key}=${short}`);
    if (parts.join(' ').length > MAX_DIGEST) break;
  }
  return parts.join(' ').slice(0, MAX_DIGEST);
}

export class ActionLog {
  private readonly db: any;
  private ready: Promise<void> | null = null;
  /**
   * One chain per call id.
   *
   * The runner does not await the trail - a record must never slow a run - so a
   * fast tool can finish before its own INSERT has landed, and the UPDATE would
   * then hit nothing and leave the call looking like it is still running. The
   * chain keeps each call's writes in the order they happened, without making
   * the runner wait.
   */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(db: any) {
    this.db = db;
  }

  private queue<T>(callId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(callId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      callId,
      next.catch(() => undefined),
    );
    // The chain exists only until the call is closed, so a long-lived server does
    // not keep one promise per tool call it ever made.
    void next.finally(() => {
      if (this.chains.get(callId) === next) this.chains.delete(callId);
    }).catch(() => undefined);
    return next;
  }

  /** Created on first use, so an existing database gains the table without a migration step. */
  private async ensure(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        await this.db.sql
          .prepare(
            `CREATE TABLE IF NOT EXISTS agent_actions (
               id TEXT PRIMARY KEY,
               session_id TEXT NOT NULL,
               run_id TEXT NOT NULL DEFAULT '',
               call_id TEXT NOT NULL,
               tool TEXT NOT NULL,
               kind TEXT NOT NULL DEFAULT 'read',
               args_digest TEXT NOT NULL DEFAULT '',
               status TEXT NOT NULL DEFAULT 'running',
               approved_by TEXT NOT NULL DEFAULT '',
               output_digest TEXT NOT NULL DEFAULT '',
               duration_ms INTEGER NOT NULL DEFAULT 0,
               created_at BIGINT NOT NULL,
               updated_at BIGINT NOT NULL
             )`,
          )
          .run();
        await this.db.sql
          .prepare('CREATE INDEX IF NOT EXISTS agent_actions_session ON agent_actions (session_id, created_at DESC)')
          .run();
      })().catch(() => undefined);
    }
    return this.ready;
  }

  /** The decision: denied by policy, waiting for a human, or about to run. */
  async record(entry: ActionRecord): Promise<void> {
    await this.ensure();
    return this.queue(entry.callId, async () => {
    const now = Date.now();
    try {
      await this.db.sql
        .prepare(
          `INSERT INTO agent_actions (id, session_id, run_id, call_id, tool, kind, args_digest, status, approved_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `act_${crypto.randomBytes(8).toString('hex')}`,
          entry.sessionId,
          entry.runId || '',
          entry.callId,
          entry.tool,
          entry.kind,
          entry.argsDigest,
          entry.status,
          entry.approvedBy || '',
          now,
          now,
        );
    } catch {
      /* the trail must never break a run */
    }
    });
  }

  /**
   * Who let it through, once a person has answered.
   *
   * The row is written when the call is decided, which is before anybody has
   * answered the prompt. Without this the trail could say a call ran but not
   * that the user allowed it, which is the one thing it exists to show.
   */
  async noteApproval(callId: string, approvedBy: 'user' | 'denied'): Promise<void> {
    await this.ensure();
    return this.queue(callId, async () => {
      try {
        await this.db.sql
          .prepare('UPDATE agent_actions SET approved_by = ?, updated_at = ? WHERE call_id = ?')
          .run(approvedBy, Date.now(), callId);
      } catch {
        /* the trail must never break a run */
      }
    });
  }

  /** The outcome, on the row that already exists for this call. */
  async finish(callId: string, status: ActionStatus, output: string, durationMs: number): Promise<void> {
    await this.ensure();
    return this.queue(callId, async () => {
      try {
        await this.db.sql
          .prepare('UPDATE agent_actions SET status = ?, output_digest = ?, duration_ms = ?, updated_at = ? WHERE call_id = ?')
          .run(status, String(output || '').slice(0, MAX_DIGEST), Math.round(durationMs || 0), Date.now(), callId);
      } catch {
        /* ignore */
      }
    });
  }

  /** The trail for one conversation, newest first. */
  async list(sessionId: string, limit = 200): Promise<ActionRow[]> {
    await this.ensure();
    try {
      const rows = (await this.db.sql
        .prepare('SELECT * FROM agent_actions WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(sessionId, Math.min(1000, Math.max(1, limit)))) as any[];
      return rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        runId: row.run_id,
        callId: row.call_id,
        tool: row.tool,
        kind: row.kind,
        argsDigest: row.args_digest,
        status: row.status,
        approvedBy: row.approved_by || undefined,
        outputDigest: row.output_digest,
        durationMs: Number(row.duration_ms || 0),
        createdAt: Number(row.created_at || 0),
        updatedAt: Number(row.updated_at || 0),
      }));
    } catch {
      return [];
    }
  }
}
