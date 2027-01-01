import type { LiveEvent, LiveEventType } from '../shared/types';
import type { StudioDB } from './db';

type Listener = (event: LiveEvent) => void;

/**
 * Per-session live event bus. Persisted events are stored in SQLite and
 * broadcast in real time; ephemeral events (e.g. token deltas) are broadcast
 * only and are never persisted. Subscribers can resume from a sequence number
 * and always receive recorded events before live ones.
 */
export class EventBus {
  private readonly db: StudioDB;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly anyListeners = new Set<Listener>();
  /** Per-session write chain: sequence numbers are allocated then written in order. */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(db: StudioDB) {
    this.db = db;
  }

  async emit(
    sessionId: string,
    type: LiveEventType,
    data: Record<string, any>,
    opts: { ephemeral?: boolean; ts?: number } = {},
  ): Promise<LiveEvent> {
    if (opts.ephemeral) {
      const event: LiveEvent = { sessionId, seq: 0, type, data, ts: opts.ts ?? Date.now(), ephemeral: true };
      this.broadcast(sessionId, event);
      return event;
    }
    // Persisted events go through a per-session queue so two concurrent emits
    // cannot allocate the same sequence number.
    const event = await this.enqueue(sessionId, async () => {
      const stored = await this.db.addEvent(sessionId, type, data, opts.ts);
      this.broadcast(sessionId, stored);
      return stored;
    });
    return event;
  }

  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chains.set(
      sessionId,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * Watches every event of every session, for work that is not a viewer of one
   * chat: notifications, audit. Listeners must not throw and must not block.
   */
  onAny(listener: Listener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  private broadcast(sessionId: string, event: LiveEvent): void {
    for (const listener of [...this.anyListeners]) {
      try {
        listener(event);
      } catch {
        /* a global listener must never break a run */
      }
    }
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        /* subscriber failures must never break the agent */
      }
    }
  }

  async subscribe(sessionId: string, afterSeq: number, listener: Listener): Promise<() => void> {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    let lastDelivered = afterSeq;
    // Live events that arrive while the backlog is being read are queued so a
    // subscriber still sees recorded events first, then live ones in order.
    let replaying = true;
    const queued: LiveEvent[] = [];
    const deliver = (event: LiveEvent) => {
      if (!event.ephemeral) {
        if (event.seq <= lastDelivered) return;
        lastDelivered = event.seq;
      }
      try {
        listener(event);
      } catch {
        /* subscriber failures must never break the agent */
      }
    };
    const wrapped: Listener = (event) => {
      if (replaying) {
        queued.push(event);
        return;
      }
      deliver(event);
    };
    set.add(wrapped);
    try {
      const backlog = await this.db.getEvents(sessionId, afterSeq, 10_000);
      for (const ev of backlog) {
        lastDelivered = Math.max(lastDelivered, ev.seq);
        try {
          listener(ev);
        } catch {
          /* ignore */
        }
      }
    } finally {
      replaying = false;
    }
    for (const ev of queued) deliver(ev);
    queued.length = 0;
    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(wrapped);
      if (current.size === 0) this.listeners.delete(sessionId);
    };
  }

  subscriberCount(sessionId?: string): number {
    if (sessionId) return this.listeners.get(sessionId)?.size || 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}
