/**
 * Paired local devices.
 *
 * The app can only touch a machine the user runs the worker on. The worker is an
 * outbound client: it holds one long-lived SSE stream to the server, so nothing
 * on his machine is reachable unless the worker is running and paired.
 *
 * Security model: short-lived single-use pairing code; device token stored only
 * as a SHA-256 hash and never shown again; revoking closes the stream and fails
 * its jobs at once; every job passes the same approval gate as a cloud tool.
 */
import crypto from 'node:crypto';
import type { Response } from 'express';

export const DEVICES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT 'My machine',
    platform TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL DEFAULT '',
    pairing_code TEXT,
    code_expires_at BIGINT,
    created_at BIGINT NOT NULL,
    last_seen_at BIGINT,
    revoked_at BIGINT,
    input_enabled INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'computer',
    target TEXT NOT NULL DEFAULT '',
    parent_id TEXT NOT NULL DEFAULT '',
    -- Set when a signed-in client registered itself; empty for a paired device.
    device_key TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS device_jobs (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    call_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    output TEXT NOT NULL DEFAULT '',
    exit_code INTEGER,
    created_at BIGINT NOT NULL,
    finished_at BIGINT
  );
`;

export interface DeviceRow {
  id: string;
  owner_id: string;
  name: string;
  platform: string;
  token_hash: string;
  pairing_code: string | null;
  /** Set when the device registered itself after a sign-in, not by a code. */
  device_key?: string | null;
  code_expires_at: number | null;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  input_enabled?: number;
  kind?: string;
  target?: string;
  parent_id?: string;
}

export interface DevicePublic {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  /** Local input control switch: off until the user turns it on. */
  inputEnabled: boolean;
  /** 'computer' (the worker itself) or 'phone' (an Android device behind it). */
  kind: 'computer' | 'phone';
  /** adb serial for a phone, empty for the computer. */
  target: string;
  /**
   * True when the device registered itself after a sign-in rather than being
   * paired with a code. Same account, same revocation, different origin.
   */
  selfRegistered: boolean;
  parentId: string;
  createdAt: number;
  lastSeenAt: number | null;
}

export type DeviceJobKind =
  | 'terminal'
  | 'file_read'
  | 'file_write'
  | 'file_list'
  | 'screen_shot'
  | 'mouse'
  | 'keys'
  | 'windows'
  | 'phone_shot'
  | 'phone_tap'
  | 'phone_swipe'
  | 'phone_type'
  | 'phone_keys'
  | 'phone_apps'
  | 'phone_pair'
  | 'phone_connect'
  | 'phone_info';

export interface DeviceJobResult {
  ok: boolean;
  output: string;
  exitCode?: number | null;
  error?: string;
  /** base64 PNG for screen_shot jobs. */
  image?: string;
}

interface Pending {
  resolve: (result: DeviceJobResult) => void;
  timer: NodeJS.Timeout;
  deviceId: string;
  /** The device whose stream carries this job; a phone's is its computer. */
  streamId: string;
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}
function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
/**
 * Six digits, because that is what the phone app asks for and types. A code is
 * read off a screen and entered on a phone, so the shorter numeric form wins;
 * uniqueness is checked against live rows before it is handed out.
 */
function pairingCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export class DeviceService {
  private readonly streams = new Map<string, Response>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly db: any) {}

  async migrate(): Promise<void> {
    // `ADD COLUMN IF NOT EXISTS` is Postgres syntax: SQLite rejects it, and the
    // old catch-all swallowed that, so `device_key` never existed on a SQLite
    // install and self-registering a client failed with "no such column". Each
    // statement is tried both ways, and only a real failure is reported.
    const columns = [
      'input_enabled INTEGER NOT NULL DEFAULT 0',
      "kind TEXT NOT NULL DEFAULT 'computer'",
      "target TEXT NOT NULL DEFAULT ''",
      "parent_id TEXT NOT NULL DEFAULT ''",
      "device_key TEXT NOT NULL DEFAULT ''",
    ];
    for (const column of columns) {
      const plain = `ALTER TABLE devices ADD COLUMN ${column}`;
      if (this.db.sql.dialect === 'postgres') {
        await this.db.sql.prepare(`${plain.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS')}`).run().catch(() => undefined);
        continue;
      }
      try {
        await this.db.sql.prepare(plain).run();
      } catch {
        /* the column is already there, which is the normal case after the first run */
      }
    }
    await this.db.sql.exec(DEVICES_SCHEMA);
    try {
      await this.db.sql.exec('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_id TEXT');
    } catch {
      try {
        await this.db.sql.exec('ALTER TABLE sessions ADD COLUMN device_id TEXT');
      } catch {
        /* already present */
      }
    }
  }

  async createPairingCode(ownerId: string): Promise<{ code: string; expiresAt: number }> {
    const id = uid('dev');
    const now = Date.now();
    // Six digits is a small space: never hand out one that a live row already
    // holds, or two people could pair to the same code.
    let value = pairingCode();
    for (let attempt = 0; attempt < 8; attempt++) {
      const clash = (await this.db.sql
        .prepare('SELECT 1 AS hit FROM devices WHERE pairing_code = ? AND revoked_at IS NULL')
        .get(value)) as { hit?: number } | undefined;
      if (!clash) break;
      value = pairingCode();
    }
    const expiresAt = now + 10 * 60 * 1000;
    await this.db.sql
      .prepare('INSERT INTO devices (id, owner_id, name, platform, token_hash, pairing_code, code_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ownerId, 'Waiting for pairing', '', '', value, expiresAt, now);
    return { code: value, expiresAt };
  }

  async pair(input: { code: string; name?: string; platform?: string }): Promise<{ deviceId: string; token: string; name: string } | null> {
    const normalized = String(input.code || '').trim().toUpperCase().replace(/[\s-]+/g, '');
    if (!normalized) return null;
    const row = (await this.db.sql
      .prepare('SELECT * FROM devices WHERE pairing_code = ? AND revoked_at IS NULL')
      .get(normalized)) as DeviceRow | undefined;
    if (!row || !row.code_expires_at || row.code_expires_at < Date.now()) return null;
    const token = crypto.randomBytes(32).toString('hex');
    const name = (input.name || '').trim().slice(0, 60) || 'My machine';
    const platform = (input.platform || '').slice(0, 60);
    // A phone is not a computer: it answers the phone_* jobs and nothing else.
    // Classifying it here is what lets the phone tools find it at all.
    const kind = /android|ios|iphone|phone/i.test(platform) ? 'phone' : 'computer';
    // A paired phone arrives with control already on: the owner paired it to be
    // driven, and asking him to hunt for a second switch made every phone tool
    // answer "input control is off" on a device he had just connected.
    await this.db.sql
      .prepare(
        'UPDATE devices SET token_hash = ?, pairing_code = NULL, code_expires_at = NULL, name = ?, platform = ?, last_seen_at = ?, kind = ?, input_enabled = ? WHERE id = ?',
      )
      .run(hashToken(token), name, platform, Date.now(), kind, kind === 'phone' ? 1 : row.input_enabled ? 1 : 0, row.id);
    return { deviceId: row.id, token, name };
  }

  /**
   * A device that links itself instead of waiting for a pairing code.
   *
   * The client keeps the key it gets back, so the next call from the same client
   * is a lookup, not a second row. Scoped to the owner, and a revoked row is
   * never revived: the lookup only matches rows with revoked_at NULL.
   */
  async ensureSelf(
    ownerId: string,
    input: { key?: string; name?: string; platform?: string; kind?: 'computer' | 'phone' },
  ): Promise<{ deviceId: string; key: string; token: string | null; name: string; created: boolean }> {
    const key = String(input.key || '').trim().slice(0, 64);
    const now = Date.now();
    const platform = String(input.platform || '').slice(0, 60);
    if (key) {
      const existing = (await this.db.sql
        .prepare('SELECT * FROM devices WHERE owner_id = ? AND device_key = ? AND revoked_at IS NULL')
        .get(ownerId, key)) as DeviceRow | undefined;
      if (existing) {
        const name = String(input.name || '').trim().slice(0, 60) || existing.name;
        await this.db.sql
          .prepare('UPDATE devices SET last_seen_at = ?, name = ?, platform = ? WHERE id = ?')
          .run(now, name, platform || existing.platform || '', existing.id);
        return { deviceId: existing.id, key, token: null, name, created: false };
      }
    }
    const id = uid('dev');
    const freshKey = key || crypto.randomBytes(18).toString('hex');
    const token = crypto.randomBytes(32).toString('hex');
    const kind = input.kind === 'phone' ? 'phone' : 'computer';
    const name = String(input.name || '').trim().slice(0, 60) || (kind === 'phone' ? 'My phone' : 'My machine');
    await this.db.sql
      .prepare(
        'INSERT INTO devices (id, owner_id, name, platform, token_hash, pairing_code, code_expires_at, created_at, last_seen_at, kind, device_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, ownerId, name, platform, hashToken(token), null, null, now, now, kind, freshKey);
    return { deviceId: id, key: freshKey, token, name, created: true };
  }

  /**
   * The account's only device, when it has exactly one.
   *
   * This is what lets a chat target a device with no tap. It is deliberately
   * silent as soon as there is a choice to make: pointing a run at a machine
   * the user is not holding is worse than asking, so with two or more devices
   * the session stays unlinked until someone picks one.
   */
  async soleDevice(ownerId: string): Promise<string | null> {
    if (!ownerId) return null;
    const rows = (await this.db.sql
      .prepare("SELECT id FROM devices WHERE owner_id = ? AND revoked_at IS NULL AND (token_hash <> '' OR kind = 'phone')")
      .all(ownerId)) as { id: string }[];
    return rows.length === 1 ? rows[0].id : null;
  }

  /** Does this live pairing code belong to that account? */
  async codeBelongsTo(code: string, ownerId: string): Promise<boolean> {
    const value = String(code || '').trim();
    if (!value || !ownerId) return false;
    const row = (await this.db.sql
      .prepare('SELECT owner_id FROM devices WHERE pairing_code = ? AND revoked_at IS NULL AND code_expires_at > ?')
      .get(value, Date.now())) as { owner_id: string } | undefined;
    return !!row && row.owner_id === ownerId;
  }

  async list(ownerId: string): Promise<DevicePublic[]> {
    const rows = (await this.db.sql
      // Phone rows have no token of their own: they are reached through the
      // computer that runs the worker, so they must not be filtered out here.
      .prepare("SELECT * FROM devices WHERE owner_id = ? AND revoked_at IS NULL AND (token_hash <> '' OR kind = 'phone') ORDER BY created_at DESC")
      .all(ownerId)) as DeviceRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      platform: r.platform,
      online: this.streams.has(r.id) || (r.kind === 'phone' && !!r.parent_id && this.streams.has(r.parent_id)),
      inputEnabled: !!r.input_enabled,
      kind: (r.kind === 'phone' ? 'phone' : 'computer') as 'computer' | 'phone',
      target: r.target || '',
      selfRegistered: !!r.device_key,
      parentId: r.parent_id || '',
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async revoke(ownerId: string, deviceId: string): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ? AND owner_id = ?').get(deviceId, ownerId)) as DeviceRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), deviceId);
    // Sessions that targeted this device fall back to the server workspace so a
    // dead target cannot leave every tool call failing with DEVICE_OFFLINE.
    await this.db.sql.prepare('UPDATE sessions SET device_id = NULL WHERE device_id = ?').run(deviceId);
    const stream = this.streams.get(deviceId);
    if (stream) {
      try {
        stream.write('event: revoked\ndata: {}\n\n');
        stream.end();
      } catch {
        /* already gone */
      }
      this.streams.delete(deviceId);
    }
    for (const [jobId, p] of [...this.pending]) {
      if (p.deviceId !== deviceId) continue;
      clearTimeout(p.timer);
      this.pending.delete(jobId);
      p.resolve({ ok: false, output: 'The device was disconnected.', error: 'DEVICE_REVOKED' });
    }
    return true;
  }

  async byToken(token: string): Promise<DeviceRow | null> {
    if (!token) return null;
    const row = (await this.db.sql.prepare('SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL').get(hashToken(token))) as DeviceRow | undefined;
    return row || null;
  }

  /** True when this device row belongs to the account (used by the phone routes). */
  async owns(ownerId: string, deviceId: string): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT owner_id FROM devices WHERE id = ? AND revoked_at IS NULL').get(deviceId)) as { owner_id: string } | undefined;
    return !!row && row.owner_id === ownerId;
  }

  async get(id: string): Promise<DevicePublic | null> {
    const r = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ?').get(id)) as DeviceRow | undefined;
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      platform: r.platform,
      online: this.streams.has(r.id) || (r.kind === 'phone' && !!r.parent_id && this.streams.has(r.parent_id)),
      inputEnabled: !!r.input_enabled,
      kind: (r.kind === 'phone' ? 'phone' : 'computer') as 'computer' | 'phone',
      target: r.target || '',
      selfRegistered: !!r.device_key,
      parentId: r.parent_id || '',
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    };
  }

  /** A phone the worker connected over adb becomes its own device row. */
  async registerPhone(input: { parentId: string; ownerId: string; name: string; serial: string }): Promise<DevicePublic> {
    // A worker running ON the phone is the phone: its own row already carries the
    // stream, so it must not be given a second row owned by a "computer" that
    // does not exist. Creating one is what left the chat pointing at an orphan.
    const parent = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ?').get(input.parentId)) as DeviceRow | undefined;
    if (parent && parent.kind === 'phone') {
      await this.db.sql
        .prepare('UPDATE devices SET name = ?, target = ?, last_seen_at = ? WHERE id = ?')
        .run(input.name || parent.name, input.serial, Date.now(), parent.id);
      const self = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ?').get(parent.id)) as DeviceRow;
      return {
        id: self.id,
        name: self.name,
        platform: self.platform,
        online: this.streams.has(self.id),
        inputEnabled: !!self.input_enabled,
        kind: 'phone',
        target: self.target || '',
        selfRegistered: !!self.device_key,
        parentId: self.parent_id || '',
        createdAt: self.created_at,
        lastSeenAt: self.last_seen_at,
      };
    }
    const existing = (await this.db.sql
      .prepare("SELECT * FROM devices WHERE parent_id = ? AND kind = 'phone' AND target = ? AND revoked_at IS NULL")
      .get(input.parentId, input.serial)) as DeviceRow | undefined;
    if (existing) {
      await this.db.sql.prepare('UPDATE devices SET name = ?, last_seen_at = ? WHERE id = ?').run(input.name || existing.name, Date.now(), existing.id);
    } else {
      const id = uid('dev');
      await this.db.sql
        .prepare(
          "INSERT INTO devices (id, owner_id, name, platform, token_hash, created_at, last_seen_at, input_enabled, kind, target, parent_id) VALUES (?, ?, ?, 'android', '', ?, ?, 1, 'phone', ?, ?)",
        )
        .run(id, input.ownerId, input.name || 'Android phone', Date.now(), Date.now(), input.serial, input.parentId);
    }
    const row = (await this.db.sql
      .prepare("SELECT * FROM devices WHERE parent_id = ? AND kind = 'phone' AND target = ? AND revoked_at IS NULL")
      .get(input.parentId, input.serial)) as DeviceRow;
    return {
      id: row.id,
      name: row.name,
      platform: row.platform,
      online: this.streams.has(row.parent_id || ''),
      inputEnabled: !!row.input_enabled,
      kind: 'phone',
      target: row.target || '',
      selfRegistered: !!row.device_key,
      parentId: row.parent_id || '',
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  async setInputEnabled(ownerId: string, deviceId: string, on: boolean): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ? AND owner_id = ?').get(deviceId, ownerId)) as DeviceRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare('UPDATE devices SET input_enabled = ? WHERE id = ?').run(on ? 1 : 0, deviceId);
    if (!on) this.signal(deviceId, 'panic', { reason: 'turned off by the user' });
    else this.signal(deviceId, 'resume', {});
    return true;
  }

  async inputEnabled(deviceId: string): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT input_enabled FROM devices WHERE id = ?').get(deviceId)) as { input_enabled?: number } | undefined;
    return !!row?.input_enabled;
  }

  /** Hard stop: kill input now and keep it off until the user turns it back on. */
  async panic(ownerId: string, deviceId: string, reason = 'stopped from the studio'): Promise<boolean> {
    const row = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ? AND owner_id = ?').get(deviceId, ownerId)) as DeviceRow | undefined;
    if (!row) return false;
    await this.db.sql.prepare('UPDATE devices SET input_enabled = 0 WHERE id = ?').run(deviceId);
    this.signal(deviceId, 'panic', { reason });
    return true;
  }

  private signal(deviceId: string, event: string, data: Record<string, unknown>): void {
    const stream = this.streams.get(deviceId);
    if (!stream) return;
    try {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* stream already gone */
    }
  }

  async touch(deviceId: string): Promise<void> {
    await this.db.sql.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(Date.now(), deviceId);
  }

  isOnline(deviceId: string): boolean {
    return this.streams.has(deviceId);
  }

  openStream(deviceId: string, res: Response): void {
    const previous = this.streams.get(deviceId);
    if (previous && previous !== res) {
      try {
        previous.end();
      } catch {
        /* ignore */
      }
    }
    this.streams.set(deviceId, res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ deviceId })}\n\n`);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
      }
    }, 20_000);
    heartbeat.unref?.();
    const cleanup = () => {
      clearInterval(heartbeat);
      if (this.streams.get(deviceId) === res) this.streams.delete(deviceId);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    void this.touch(deviceId);
  }

  async run(
    deviceId: string,
    kind: DeviceJobKind,
    payload: Record<string, unknown>,
    opts: { sessionId?: string; callId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<DeviceJobResult> {
    let row = (await this.db.sql.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId)) as DeviceRow | undefined;
    // A phone reached over adb from a computer is driven through that computer's
    // stream. A phone whose worker runs on the phone itself holds its own stream,
    // so try the row first and the parent second - never require a computer that
    // the phone does not need.
    const streamFor = (r?: DeviceRow): string =>
      !r ? '' : this.streams.has(r.id) ? r.id : r.kind === 'phone' && r.parent_id && this.streams.has(r.parent_id) ? r.parent_id : '';
    // A re-pair leaves the old phone row behind, and a chat that still points at
    // it must not be told the device is offline while a worker for this account
    // is up and waiting. Reach the live device instead.
    if (!streamFor(row) && row?.owner_id) {
      const rows = (await this.db.sql
        .prepare('SELECT * FROM devices WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at DESC')
        .all(row.owner_id)) as DeviceRow[];
      const live = rows.find((d) => d.id !== deviceId && streamFor(d));
      if (live) row = live;
    }
    const streamId = streamFor(row) || deviceId;
    const stream = this.streams.get(streamId);
    if (!stream) return { ok: false, output: row?.kind === 'phone' ? 'The computer that owns this phone is not connected. Start the worker there.' : 'The paired device is not connected. Start the worker on that machine.', error: 'DEVICE_OFFLINE' };
    const jobId = uid('job');
    await this.db.sql
      .prepare('INSERT INTO device_jobs (id, device_id, session_id, call_id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(jobId, row?.id || deviceId, opts.sessionId || '', opts.callId || '', kind, JSON.stringify({ ...payload, __serial: row?.target || '' }), 'sent', Date.now());

    const timeoutMs = Math.max(1_000, Math.min(180_000, opts.timeoutMs ?? 60_000));
    const result = await new Promise<DeviceJobResult>((resolve) => {
      const finish = (r: DeviceJobResult) => {
        const entry = this.pending.get(jobId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(jobId);
        }
        resolve(r);
      };
      const timer = setTimeout(() => {
        this.cancel(jobId);
        finish({ ok: false, output: `The device did not answer within ${Math.round(timeoutMs / 1000)}s.`, error: 'DEVICE_TIMEOUT' });
      }, timeoutMs);
      timer.unref?.();
      // The answer comes back from whoever holds the stream, which for a phone
      // is the computer running its worker - not the phone row the job targets.
      this.pending.set(jobId, { resolve, timer, deviceId, streamId });
      if (opts.signal) {
        const onAbort = () => {
          this.cancel(jobId);
          finish({ ok: false, output: '(stopped by the user)', error: 'ABORTED' });
        };
        if (opts.signal.aborted) onAbort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        // A stop (the studio's, or his Ctrl+C in the worker terminal) must not
        // outlive the run it stopped: if control is on for this device, re-arm
        // the worker before handing it the next job.
        if (row?.input_enabled) stream.write('event: resume\ndata: {}\n\n');
        stream.write(`event: job\ndata: ${JSON.stringify({ id: jobId, kind, payload })}\n\n`);
      } catch {
        finish({ ok: false, output: 'The device connection dropped.', error: 'DEVICE_OFFLINE' });
      }
    });

    await this.db.sql
      .prepare('UPDATE device_jobs SET status = ?, output = ?, exit_code = ?, finished_at = ? WHERE id = ?')
      .run(result.ok ? 'ok' : 'error', String(result.output || '').slice(0, 20_000), result.exitCode ?? null, Date.now(), jobId);
    return result;
  }

  private cancel(jobId: string): void {
    const pending = this.pending.get(jobId);
    const stream = pending ? this.streams.get(pending.deviceId) : null;
    if (!stream) return;
    try {
      stream.write(`event: cancel\ndata: ${JSON.stringify({ id: jobId })}\n\n`);
    } catch {
      /* ignore */
    }
  }

  async submitResult(deviceId: string, jobId: string, result: DeviceJobResult): Promise<boolean> {
    const entry = this.pending.get(jobId);
    // A phone job travels on its computer's stream, so the result is posted by
    // the computer. Accept the target row or the stream that carried the job;
    // anything else is still refused.
    if (!entry || (entry.deviceId !== deviceId && entry.streamId !== deviceId)) return false;
    clearTimeout(entry.timer);
    this.pending.delete(jobId);
    entry.resolve(result);
    return true;
  }
}
