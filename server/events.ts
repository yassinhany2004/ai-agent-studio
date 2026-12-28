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

  constructor(db: StudioDB) {
    this.db = db;
  }

  emit(sessionId: string, type: LiveEventType, data: Record<string, any>, opts: { ephemeral?: boolean; ts?: number } = {}): LiveEvent {
    if (opts.ephemeral) {
      const event: LiveEvent = { sessionId, seq: 0, type, data, ts: opts.ts ?? Date.now(), ephemeral: true };
      this.broadcast(sessionId, event);
      return event;
    }
    const event = this.db.addEvent(sessionId, type, data, opts.ts);
    this.broadcast(sessionId, event);
    return event;
  }

  private broadcast(sessionId: string, event: LiveEvent): void {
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

  subscribe(sessionId: string, afterSeq: number, listener: Listener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    let lastDelivered = afterSeq;
    const wrapped: Listener = (event) => {
      if (!event.ephemeral) {
        if (event.seq <= lastDelivered) return;
        lastDelivered = event.seq;
      }
      listener(event);
    };
    // Replay persisted events that the client has not seen, then attach live.
    const backlog = this.db.getEvents(sessionId, afterSeq, 10_000);
    for (const ev of backlog) {
      lastDelivered = Math.max(lastDelivered, ev.seq);
      try {
        listener(ev);
      } catch {
        /* ignore */
      }
    }
    set.add(wrapped);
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
