/**
 * Agent schedules: a wake the agent sets for itself.
 *
 * Rows live in Postgres, so a schedule survives a deploy or a sleeping instance.
 * A ticker (owned by the app, not by a request) fires due rows by injecting a
 * user message into the session and starting a normal run, which means the
 * result lands in the conversation exactly like a message the user sent.
 */
import crypto from 'node:crypto';

export const SCHEDULES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS agent_schedules (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     owner_id TEXT NOT NULL DEFAULT '',
     prompt TEXT NOT NULL,
     kind TEXT NOT NULL DEFAULT 'once',
     next_fire_at BIGINT NOT NULL,
     interval_minutes INTEGER NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'active',
     created_at BIGINT NOT NULL,
     last_fired_at BIGINT,
     fires INTEGER NOT NULL DEFAULT 0
   )`,
];

export interface ScheduleRow {
  id: string;
  session_id: string;
  owner_id: string;
  prompt: string;
  kind: 'once' | 'cadence';
  next_fire_at: number;
  interval_minutes: number;
  status: 'active' | 'done' | 'cancelled';
  created_at: number;
  last_fired_at: number | null;
  fires: number;
}

export interface SchedulePublic {
  id: string;
  sessionId: string;
  prompt: string;
  kind: 'once' | 'cadence';
  nextFireAt: number;
  intervalMinutes: number;
  status: string;
  fires: number;
}

const MIN_INTERVAL = 5;

function toPublic(row: ScheduleRow): SchedulePublic {
  return {
    id: row.id,
    sessionId: row.session_id,
    prompt: row.prompt,
    kind: row.kind,
    nextFireAt: row.next_fire_at,
    intervalMinutes: row.interval_minutes,
    status: row.status,
    fires: row.fires,
  };
}

export class ScheduleService {
  constructor(private db: { sql: any }) {}

  async migrate(): Promise<void> {
    for (const statement of SCHEDULES_SCHEMA) await this.db.sql.prepare(statement).run();
  }

  async create(input: {
    sessionId: string;
    ownerId: string | null;
    prompt: string;
    inMinutes?: number;
    at?: number;
    intervalMinutes?: number;
  }): Promise<SchedulePublic> {
    const prompt = String(input.prompt || '').trim().slice(0, 2000);
    if (!prompt) throw new Error('A schedule needs a prompt: what should the agent do when it wakes?');
    const interval = Math.max(0, Math.round(Number(input.intervalMinutes) || 0));
    if (interval > 0 && interval < MIN_INTERVAL) throw new Error(`A repeating schedule cannot be shorter than ${MIN_INTERVAL} minutes.`);
    const inMinutes = Number(input.inMinutes);
    const at = Number(input.at);
    let nextFireAt: number;
    if (Number.isFinite(at) && at > 0) nextFireAt = at;
    else if (Number.isFinite(inMinutes) && inMinutes > 0) nextFireAt = Date.now() + Math.round(inMinutes * 60_000);
    else nextFireAt = Date.now() + (interval > 0 ? interval : 10) * 60_000;
    const id = `sch_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const kind: 'once' | 'cadence' = interval > 0 ? 'cadence' : 'once';
    await this.db.sql
      .prepare(
        'INSERT INTO agent_schedules (id, session_id, owner_id, prompt, kind, next_fire_at, interval_minutes, status, created_at, fires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      )
      .run(id, input.sessionId, input.ownerId || '', prompt, kind, nextFireAt, interval, 'active', Date.now());
    return toPublic((await this.db.sql.prepare('SELECT * FROM agent_schedules WHERE id = ?').get(id)) as ScheduleRow);
  }

  async list(sessionId: string, includeDone = false): Promise<SchedulePublic[]> {
    const rows = (await this.db.sql
      .prepare(
        includeDone
          ? 'SELECT * FROM agent_schedules WHERE session_id = ? ORDER BY next_fire_at ASC LIMIT 100'
          : "SELECT * FROM agent_schedules WHERE session_id = ? AND status = 'active' ORDER BY next_fire_at ASC LIMIT 100",
      )
      .all(sessionId)) as ScheduleRow[];
    return rows.map(toPublic);
  }

  async cancel(sessionId: string, id: string): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM agent_schedules WHERE id = ? AND session_id = ?').get(id, sessionId)) as ScheduleRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare("UPDATE agent_schedules SET status = 'cancelled' WHERE id = ?").run(id);
    return true;
  }

  async due(now = Date.now()): Promise<ScheduleRow[]> {
    return (await this.db.sql
      .prepare("SELECT * FROM agent_schedules WHERE status = 'active' AND next_fire_at <= ? ORDER BY next_fire_at ASC LIMIT 10")
      .all(now)) as ScheduleRow[];
  }

  /** Claim a due row before firing it, so two ticks can never fire the same schedule. */
  async claim(row: ScheduleRow): Promise<boolean> {
    const nextFire = row.kind === 'cadence' ? row.next_fire_at + Math.max(MIN_INTERVAL, row.interval_minutes) * 60_000 : row.next_fire_at;
    const status = row.kind === 'cadence' ? 'active' : 'done';
    const result = await this.db.sql
      .prepare("UPDATE agent_schedules SET next_fire_at = ?, status = ?, last_fired_at = ?, fires = fires + 1 WHERE id = ? AND status = 'active' AND next_fire_at = ?")
      .run(nextFire, status, Date.now(), row.id, row.next_fire_at);
    return Number(result?.changes ?? result?.rowCount ?? 0) > 0;
  }

  /** A one-shot that could not run (session busy) goes back to active shortly. */
  async defer(id: string, inMinutes = 2): Promise<void> {
    await this.db.sql
      .prepare("UPDATE agent_schedules SET status = 'active', next_fire_at = ? WHERE id = ?")
      .run(Date.now() + Math.max(1, inMinutes) * 60_000, id);
  }
}

/** Runs due schedules on a timer. Injected fire() so this stays testable. */
export class ScheduleTicker {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private schedules: ScheduleService,
    private fire: (row: ScheduleRow) => Promise<void>,
    private intervalMs = 20_000,
  ) {}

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
    let rows: ScheduleRow[];
    try {
      rows = await this.schedules.due();
    } catch {
      return;
    }
    for (const row of rows) {
      const claimed = await this.schedules.claim(row).catch(() => false);
      if (!claimed) continue;
      try {
        await this.fire(row);
      } catch (err) {
        // A busy session is the common case: try again in a couple of minutes.
        const message = (err as Error)?.message || '';
        if (/RUN_ACTIVE|already active/i.test(message)) await this.schedules.defer(row.id, 2).catch(() => undefined);
      }
    }
  }
}
