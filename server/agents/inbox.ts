/**
 * The inbox: a message sent while the agent is working is queued, not refused.
 *
 * An agent has two doors now (the web chat and Telegram), so two messages
 * arriving close together is normal, not an error. Before this, the second one
 * was answered with a 409 in the browser and dropped on Telegram: the user's
 * words were lost because the timing was unlucky.
 *
 * The rule here:
 * - A message that cannot start now is stored, in order, in session_inbox.
 * - When the run for that session finishes, the oldest queued message starts.
 * - A queued message is not in the transcript yet, so a run that is already
 *   going never sees it and never answers it twice. It enters the conversation
 *   at the moment it starts, exactly like a message typed at that moment.
 * - The queue lives in the database, so a restart does not lose what someone
 *   already sent; a message whose run never started stays queued and is picked
 *   up by the next finished run on that session.
 */
import type { StudioDB } from '../db';
import type { EventBus } from '../events';

export interface QueuedMessage {
  id: string;
  sessionId: string;
  ownerId: string;
  content: string;
  createdAt: number;
}

export interface InboxDeps {
  db: StudioDB;
  bus: EventBus;
  /** Starts a message as a normal run. The same path a typed message takes. */
  start: (item: { sessionId: string; ownerId: string; content: string }) => Promise<void>;
  /** True while a run holds the session. */
  isRunning: (sessionId: string) => boolean;
}

const MAX_QUEUED_PER_SESSION = 20;

export class SessionInbox {
  private readonly deps: InboxDeps;
  private started = false;
  private readonly draining = new Set<string>();

  constructor(deps: InboxDeps) {
    this.deps = deps;
  }

  /** Watches finished runs; that is the only moment a queue can move. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.deps.bus.onAny((event: any) => {
      if (event?.type !== 'run_finished' || !event?.sessionId) return;
      void this.drain(event.sessionId).catch(() => undefined);
    });
  }

  async enqueue(sessionId: string, ownerId: string, content: string): Promise<QueuedMessage | null> {
    const text = String(content || '').trim().slice(0, 20_000);
    if (!text) return null;
    const rows = (await this.deps.db.sql
      .prepare("SELECT COUNT(*) AS n FROM session_inbox WHERE session_id = ? AND status = 'queued'")
      .get(sessionId)) as { n?: number } | undefined;
    if (Number(rows?.n || 0) >= MAX_QUEUED_PER_SESSION) return null;
    const id = `inq_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = Date.now();
    await this.deps.db.sql
      .prepare("INSERT INTO session_inbox (id, session_id, owner_id, content, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)")
      .run(id, sessionId, ownerId, text, createdAt);
    return { id, sessionId, ownerId, content: text, createdAt };
  }

  /** Everything still waiting, oldest first, for a chat that wants to show it. */
  async list(sessionId: string): Promise<QueuedMessage[]> {
    const rows = (await this.deps.db.sql
      .prepare("SELECT id, session_id, owner_id, content, created_at FROM session_inbox WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC")
      .all(sessionId)) as unknown as Array<{
      id: string;
      session_id: string;
      owner_id: string;
      content: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      ownerId: row.owner_id,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  async remove(sessionId: string, id: string): Promise<boolean> {
    const res = (await this.deps.db.sql
      .prepare("DELETE FROM session_inbox WHERE id = ? AND session_id = ? AND status = 'queued'")
      .run(id, sessionId)) as { changes?: number } | undefined;
    return Number(res?.changes || 0) > 0;
  }

  /**
   * Starts the next queued message, if the session is free. Runs one at a time:
   * the guard below is what keeps two finished runs from starting the same item.
   */
  async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) return;
    if (this.deps.isRunning(sessionId)) return;
    this.draining.add(sessionId);
    try {
      const next = (await this.deps.db.sql
        .prepare("SELECT id, session_id, owner_id, content FROM session_inbox WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1")
        .get(sessionId)) as
        | { id: string; session_id: string; owner_id: string; content: string }
        | undefined;
      if (!next) return;
      // Claim it before starting: a second drain must never pick the same row.
      const claimed = (await this.deps.db.sql
        .prepare("UPDATE session_inbox SET status = 'starting' WHERE id = ? AND status = 'queued'")
        .run(next.id)) as { changes?: number } | undefined;
      if (!Number(claimed?.changes || 0)) return;
      try {
        await this.deps.start({ sessionId, ownerId: next.owner_id, content: next.content });
        await this.deps.db.sql.prepare('DELETE FROM session_inbox WHERE id = ?').run(next.id);
      } catch {
        // The run could not start (no model, a stopped session). Leave the
        // message queued and let the next finished run try again.
        await this.deps.db.sql.prepare("UPDATE session_inbox SET status = 'queued' WHERE id = ?").run(next.id);
      }
    } finally {
      this.draining.delete(sessionId);
    }
  }
}
