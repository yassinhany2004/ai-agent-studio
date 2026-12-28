/**
 * Agents service: identity, workspace isolation, memory, runs and steps.
 *
 * Workspace rule: every agent writes under data/agents/<owner>/<agent>/ and
 * nothing outside it. The path is derived from ids, never taken from a client.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { StudioDB } from '../db';
import { badRequest, notFound } from '../errors';

export type AgentHarness = 'none' | 'codex' | 'opencode';

export interface AgentRow {
  id: string;
  owner_id: string;
  name: string;
  glyph: string;
  persona_id: string | null;
  harness: AgentHarness;
  workspace_dir: string;
  unrestricted: number;
  created_at: number;
  updated_at: number;
}

export interface AgentPublic {
  id: string;
  name: string;
  glyph: string;
  personaId: string | null;
  harness: AgentHarness;
  workspaceDir: string;
  unrestricted: boolean;
  createdAt: number;
  updatedAt: number;
}

function toPublic(row: AgentRow): AgentPublic {
  return {
    id: row.id,
    name: row.name,
    glyph: row.glyph || 'robot',
    personaId: row.persona_id,
    harness: row.harness,
    workspaceDir: row.workspace_dir,
    unrestricted: !!row.unrestricted,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SLUG = /[^A-Za-z0-9_-]/g;

export class AgentService {
  private readonly db: StudioDB;
  private readonly dataDir: string;

  constructor(db: StudioDB, dataDir: string) {
    this.db = db;
    this.dataDir = dataDir;
  }

  /** The one writable place for an agent. Created on demand. */
  workspaceFor(ownerId: string, agentId: string): string {
    const dir = path.join(this.dataDir, 'agents', String(ownerId).replace(SLUG, ''), String(agentId).replace(SLUG, ''));
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
    return dir;
  }

  async list(ownerId: string): Promise<AgentPublic[]> {
    const rows = (await this.db.sql
      .prepare('SELECT * FROM agents WHERE owner_id = ? ORDER BY created_at ASC')
      .all(ownerId)) as unknown as AgentRow[];
    return rows.map(toPublic);
  }

  async get(ownerId: string, id: string): Promise<AgentRow> {
    const row = (await this.db.sql
      .prepare('SELECT * FROM agents WHERE id = ? AND owner_id = ?')
      .get(id, ownerId)) as unknown as AgentRow | undefined;
    if (!row) throw notFound('Agent not found.', 'AGENT_NOT_FOUND', 'الوكيل غير موجود.');
    return row;
  }

  async create(input: { ownerId: string; name: string; glyph?: string; harness?: AgentHarness; personaId?: string | null }): Promise<AgentPublic> {
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('Agent name is required.', 'NAME_REQUIRED', 'اسم الوكيل مطلوب.');
    const harness: AgentHarness = input.harness === 'codex' || input.harness === 'opencode' ? input.harness : 'none';
    const id = `agt_${crypto.randomBytes(8).toString('hex')}`;
    const workspace = this.workspaceFor(input.ownerId, id);
    const now = Date.now();
    await this.db.sql
      .prepare(
        `INSERT INTO agents (id, owner_id, name, glyph, persona_id, harness, workspace_dir, unrestricted, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, input.ownerId, name, input.glyph || 'robot', input.personaId ?? null, harness, workspace, now, now);
    return toPublic(await this.get(input.ownerId, id));
  }

  async update(ownerId: string, id: string, patch: Partial<{ name: string; glyph: string; harness: AgentHarness; unrestricted: boolean }>): Promise<AgentPublic> {
    const row = await this.get(ownerId, id);
    const name = patch.name !== undefined ? String(patch.name).trim() || row.name : row.name;
    const glyph = patch.glyph !== undefined ? String(patch.glyph).slice(0, 24) : row.glyph;
    const harness = patch.harness && ['none', 'codex', 'opencode'].includes(patch.harness) ? patch.harness : row.harness;
    const unrestricted = patch.unrestricted !== undefined ? (patch.unrestricted ? 1 : 0) : row.unrestricted;
    await this.db.sql
      .prepare('UPDATE agents SET name = ?, glyph = ?, harness = ?, unrestricted = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
      .run(name, glyph, harness, unrestricted, Date.now(), id, ownerId);
    // Flipping the switch is a visible, auditable action, not a silent setting.
    if (unrestricted !== row.unrestricted) {
      await this.addMemory(ownerId, id, 'audit', `Unrestricted mode turned ${unrestricted ? 'ON' : 'OFF'}`);
    }
    return toPublic(await this.get(ownerId, id));
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.get(ownerId, id);
    for (const table of ['agent_memory', 'agent_steps', 'agent_runs', 'project_agents', 'agent_credentials']) {
      const column = table === 'project_agents' || table === 'agent_credentials' ? 'agent_id' : 'agent_id';
      await this.db.sql.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    }
    await this.db.sql.prepare('DELETE FROM agents WHERE id = ? AND owner_id = ?').run(id, ownerId);
  }

  async memory(ownerId: string, id: string, limit = 200): Promise<Array<{ id: string; kind: string; content: string; createdAt: number }>> {
    await this.get(ownerId, id);
    const rows = (await this.db.sql
      .prepare('SELECT * FROM agent_memory WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(id, Math.min(500, Math.max(1, limit)))) as unknown as Array<{ id: string; kind: string; content: string; created_at: number }>;
    return rows.map((r) => ({ id: r.id, kind: r.kind, content: r.content, createdAt: r.created_at }));
  }

  async addMemory(ownerId: string, id: string, kind: string, content: string): Promise<void> {
    await this.get(ownerId, id);
    await this.db.sql
      .prepare('INSERT INTO agent_memory (id, agent_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(`mem_${crypto.randomBytes(8).toString('hex')}`, id, kind, String(content).slice(0, 8000), Date.now());
  }

  async runs(ownerId: string, id: string, limit = 50): Promise<Array<{ id: string; status: string; title: string; startedAt: number; endedAt: number | null }>> {
    await this.get(ownerId, id);
    const rows = (await this.db.sql
      .prepare('SELECT * FROM agent_runs WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(id, Math.min(200, Math.max(1, limit)))) as unknown as Array<{ id: string; status: string; title: string; started_at: number; ended_at: number | null }>;
    return rows.map((r) => ({ id: r.id, status: r.status, title: r.title, startedAt: r.started_at, endedAt: r.ended_at }));
  }

  async steps(ownerId: string, id: string, runId: string): Promise<Array<{ seq: number; kind: string; title: string; detail: string; createdAt: number }>> {
    await this.get(ownerId, id);
    const rows = (await this.db.sql
      .prepare('SELECT * FROM agent_steps WHERE agent_id = ? AND run_id = ? ORDER BY seq ASC LIMIT 2000')
      .all(id, runId)) as unknown as Array<{ seq: number; kind: string; title: string; detail: string; created_at: number }>;
    return rows.map((r) => ({ seq: r.seq, kind: r.kind, title: r.title, detail: r.detail, createdAt: r.created_at }));
  }

  async startRun(ownerId: string, id: string, title: string, sessionId?: string | null): Promise<string> {
    await this.get(ownerId, id);
    const runId = `run_${crypto.randomBytes(8).toString('hex')}`;
    await this.db.sql
      .prepare('INSERT INTO agent_runs (id, agent_id, owner_id, session_id, status, title, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(runId, id, ownerId, sessionId ?? null, 'running', String(title).slice(0, 300), Date.now());
    return runId;
  }

  async addStep(agentId: string, runId: string, seq: number, kind: string, title: string, detail: string): Promise<void> {
    await this.db.sql
      .prepare('INSERT INTO agent_steps (id, run_id, agent_id, seq, kind, title, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`stp_${crypto.randomBytes(8).toString('hex')}`, runId, agentId, seq, kind, String(title).slice(0, 300), String(detail).slice(0, 20000), Date.now());
  }

  async finishRun(runId: string, status: 'done' | 'error' | 'stopped'): Promise<void> {
    await this.db.sql.prepare('UPDATE agent_runs SET status = ?, ended_at = ? WHERE id = ?').run(status, Date.now(), runId);
  }
}
