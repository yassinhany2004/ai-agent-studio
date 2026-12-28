import { DatabaseSync } from './sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentMode,
  ChatMessage,
  LiveEvent,
  LiveEventType,
  ModelPatch,
  ModelPublic,
  PersonaInput,
  PersonaPublic,
  ProjectPublic,
  Protocol,
  ProviderPublic,
  SessionPublic,
  SessionUsage,
  SkillPublic,
  StoredMessage,
  TokenUsage,
  ToolPermissions,
  UsageBucket,
  UsageDashboard,
  UsageDay,
  UsageSummary,
} from '../shared/types';
import { DEFAULT_TOOL_PERMISSIONS } from '../shared/types';
import { DEFAULT_TOKEN_BUDGET } from './config';

const DEFAULT_PROJECT_ID = 'prj_default';
const DAY_MS = 86_400_000;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export interface ProviderRow {
  id: string;
  name: string;
  base_url: string;
  protocol: Protocol;
  api_key_enc: string;
  key_hint: string;
  models_fetched_at: number | null;
  models_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface ModelRow {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  context_window: number;
  max_output_tokens: number;
  input_price: number;
  output_price: number;
  temperature: number;
  max_tokens: number;
  top_p: number;
  streaming: number;
  tool_calling: number;
  source: 'fetched' | 'manual';
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  mode: AgentMode;
  persona_id: string;
  provider_id: string | null;
  model_id: string | null;
  workspace_dir: string;
  token_budget: number;
  memory: string;
  compacted_count: number;
  permissions_override: string;
  created_at: number;
  updated_at: number;
}

export interface SkillRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  enabled: number;
  source: string;
  dir_path: string;
  created_at: number;
  updated_at: number;
}

export interface PersonaRow {
  id: string;
  name: string;
  avatar: string;
  description: string;
  system_prompt: string;
  default_provider_id: string | null;
  default_model_id: string | null;
  temperature: number;
  enabled_skills: string;
  tool_permissions: string;
  language: string;
  is_builtin: number;
  created_at: number;
  updated_at: number;
}

export function toProviderPublic(row: ProviderRow): ProviderPublic {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    protocol: row.protocol,
    keyHint: row.key_hint,
    hasKey: !!row.api_key_enc,
    modelsFetchedAt: row.models_fetched_at,
    modelsError: row.models_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toModelPublic(row: ModelRow): ModelPublic {
  return {
    id: row.id,
    providerId: row.provider_id,
    modelId: row.model_id,
    displayName: row.display_name || row.model_id,
    contextWindow: row.context_window,
    maxOutputTokens: row.max_output_tokens,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    topP: row.top_p,
    streaming: !!row.streaming,
    toolCalling: !!row.tool_calling,
    inputPrice: row.input_price,
    outputPrice: row.output_price,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toSkillPublic(row: SkillRow, resources: string[] = []): SkillPublic {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    version: row.version,
    instructions: row.instructions,
    enabled: !!row.enabled,
    source: row.source,
    resources,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toPersonaPublic(row: PersonaRow): PersonaPublic {
  const perms = { ...DEFAULT_TOOL_PERMISSIONS, ...parseJson<Partial<ToolPermissions>>(row.tool_permissions, {}) };
  perms.destructive = 'ask';
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar || '🤖',
    description: row.description || '',
    systemPrompt: row.system_prompt || '',
    defaultProviderId: row.default_provider_id || null,
    defaultModelId: row.default_model_id || null,
    temperature: row.temperature,
    enabledSkills: parseJson<string[]>(row.enabled_skills, []),
    toolPermissions: perms,
    language: (row.language as 'en' | 'ar' | 'auto') || 'auto',
    isBuiltin: !!row.is_builtin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toStoredMessage(row: any): StoredMessage {
  return {
    id: Number(row.id),
    sessionId: row.session_id,
    role: row.role,
    content: row.content || '',
    attachments: parseJson(row.attachments, []),
    toolCalls: row.tool_calls ? parseJson(row.tool_calls, undefined) : undefined,
    toolCallId: row.tool_call_id || undefined,
    name: row.name || undefined,
    tokensEst: row.tokens_est || 0,
    usage: row.usage ? parseJson<TokenUsage | null>(row.usage, null) : null,
    meta: parseJson(row.meta, {}),
    createdAt: row.created_at,
  };
}

export class StudioDB {
  readonly raw: DatabaseSync;
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dataDir, 'workspaces'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'tmp'), { recursive: true });
    this.raw = new DatabaseSync(path.join(dataDir, 'studio.db'));
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  close(): void {
    try {
      this.raw.close();
    } catch {
      /* ignore */
    }
  }

  private migrate(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        protocol TEXT NOT NULL,
        api_key_enc TEXT NOT NULL DEFAULT '',
        key_hint TEXT NOT NULL DEFAULT '',
        models_fetched_at INTEGER,
        models_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        context_window INTEGER NOT NULL DEFAULT 128000,
        max_output_tokens INTEGER NOT NULL DEFAULT 4096,
        input_price REAL NOT NULL DEFAULT 0,
        output_price REAL NOT NULL DEFAULT 0,
        temperature REAL NOT NULL DEFAULT 0.7,
        max_tokens INTEGER NOT NULL DEFAULT 4096,
        top_p REAL NOT NULL DEFAULT 1,
        streaming INTEGER NOT NULL DEFAULT 1,
        tool_calling INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'fetched',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(provider_id, model_id)
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT_ID}',
        title TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'build',
        persona_id TEXT NOT NULL DEFAULT 'builtin-general-en',
        provider_id TEXT,
        model_id TEXT,
        workspace_dir TEXT NOT NULL,
        token_budget INTEGER NOT NULL DEFAULT ${DEFAULT_TOKEN_BUDGET},
        memory TEXT NOT NULL DEFAULT '',
        compacted_count INTEGER NOT NULL DEFAULT 0,
        permissions_override TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        attachments TEXT NOT NULL DEFAULT '[]',
        tool_calls TEXT,
        tool_call_id TEXT,
        name TEXT,
        tokens_est INTEGER NOT NULL DEFAULT 0,
        usage TEXT,
        meta TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL DEFAULT '{}',
        ts INTEGER NOT NULL,
        UNIQUE(session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
      CREATE TABLE IF NOT EXISTS usage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        provider_id TEXT,
        model_id TEXT,
        purpose TEXT NOT NULL DEFAULT 'chat',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        estimated INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_log(session_id);
      CREATE TABLE IF NOT EXISTS personas (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT '🤖',
        description TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        default_provider_id TEXT,
        default_model_id TEXT,
        temperature REAL NOT NULL DEFAULT 0.7,
        enabled_skills TEXT NOT NULL DEFAULT '[]',
        tool_permissions TEXT NOT NULL DEFAULT '{}',
        language TEXT NOT NULL DEFAULT 'auto',
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        version TEXT NOT NULL DEFAULT '1.0.0',
        instructions TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'paste',
        dir_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS response_cache (
        key TEXT PRIMARY KEY,
        response TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0
      );
    `);
    const now = Date.now();
    const existing = this.raw.prepare('SELECT id FROM projects WHERE id = ?').get(DEFAULT_PROJECT_ID);
    if (!existing) {
      this.raw
        .prepare('INSERT INTO projects (id, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
        .run(DEFAULT_PROJECT_ID, 'General', now, now);
    }
  }

  // -------------------------------------------------------------------------
  // Providers
  // -------------------------------------------------------------------------

  listProviderRows(): ProviderRow[] {
    return this.raw.prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as unknown as ProviderRow[];
  }

  getProviderRow(id: string): ProviderRow | null {
    return (this.raw.prepare('SELECT * FROM providers WHERE id = ?').get(id) as unknown as ProviderRow) || null;
  }

  createProvider(input: {
    name: string;
    baseUrl: string;
    protocol: Protocol;
    apiKeyEnc: string;
    keyHint: string;
  }): ProviderRow {
    const now = Date.now();
    const id = uid('prv');
    this.raw
      .prepare(
        `INSERT INTO providers (id, name, base_url, protocol, api_key_enc, key_hint, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.name, input.baseUrl, input.protocol, input.apiKeyEnc, input.keyHint, now, now);
    return this.getProviderRow(id)!;
  }

  updateProviderRow(
    id: string,
    patch: { name?: string; baseUrl?: string; protocol?: Protocol; apiKeyEnc?: string; keyHint?: string },
  ): ProviderRow | null {
    const current = this.getProviderRow(id);
    if (!current) return null;
    const now = Date.now();
    this.raw
      .prepare(
        `UPDATE providers SET name = ?, base_url = ?, protocol = ?, api_key_enc = ?, key_hint = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.baseUrl ?? current.base_url,
        patch.protocol ?? current.protocol,
        patch.apiKeyEnc ?? current.api_key_enc,
        patch.keyHint ?? current.key_hint,
        now,
        id,
      );
    return this.getProviderRow(id);
  }

  setProviderModelsStatus(id: string, fetchedAt: number | null, error: string | null): void {
    this.raw.prepare('UPDATE providers SET models_fetched_at = ?, models_error = ?, updated_at = ? WHERE id = ?').run(fetchedAt, error, Date.now(), id);
  }

  deleteProvider(id: string): boolean {
    const result = this.raw.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Models
  // -------------------------------------------------------------------------

  listModels(providerId?: string): ModelRow[] {
    if (providerId) {
      return this.raw.prepare('SELECT * FROM models WHERE provider_id = ? ORDER BY model_id ASC').all(providerId) as unknown as ModelRow[];
    }
    return this.raw.prepare('SELECT * FROM models ORDER BY provider_id ASC, model_id ASC').all() as unknown as ModelRow[];
  }

  getModelRow(id: string): ModelRow | null {
    return (this.raw.prepare('SELECT * FROM models WHERE id = ?').get(id) as unknown as ModelRow) || null;
  }

  getModelByProviderModel(providerId: string, modelId: string): ModelRow | null {
    return (
      (this.raw.prepare('SELECT * FROM models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as unknown as ModelRow) ||
      null
    );
  }

  upsertFetchedModel(providerId: string, remote: {
    id: string;
    displayName?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
  }): ModelRow {
    const now = Date.now();
    const existing = this.getModelByProviderModel(providerId, remote.id);
    if (existing) {
      const contextWindow = remote.contextWindow && remote.contextWindow > 0 ? remote.contextWindow : existing.context_window;
      const maxOutput = remote.maxOutputTokens && remote.maxOutputTokens > 0 ? remote.maxOutputTokens : existing.max_output_tokens;
      this.raw
        .prepare(
          `UPDATE models SET display_name = ?, context_window = ?, max_output_tokens = ?, updated_at = ? WHERE id = ?`,
        )
        .run(remote.displayName || existing.display_name || remote.id, contextWindow, maxOutput, now, existing.id);
      return this.getModelRow(existing.id)!;
    }
    const id = uid('mdl');
    this.raw
      .prepare(
        `INSERT INTO models (id, provider_id, model_id, display_name, context_window, max_output_tokens, created_at, updated_at, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'fetched')`,
      )
      .run(
        id,
        providerId,
        remote.id,
        remote.displayName || remote.id,
        remote.contextWindow && remote.contextWindow > 0 ? remote.contextWindow : 128_000,
        remote.maxOutputTokens && remote.maxOutputTokens > 0 ? remote.maxOutputTokens : 4096,
        now,
        now,
      );
    return this.getModelRow(id)!;
  }

  addManualModel(providerId: string, modelId: string, displayName?: string): ModelRow {
    const existing = this.getModelByProviderModel(providerId, modelId);
    if (existing) return existing;
    const now = Date.now();
    const id = uid('mdl');
    this.raw
      .prepare(
        `INSERT INTO models (id, provider_id, model_id, display_name, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'manual', ?, ?)`,
      )
      .run(id, providerId, modelId, displayName || modelId, now, now);
    return this.getModelRow(id)!;
  }

  updateModel(id: string, patch: ModelPatch): ModelRow | null {
    const current = this.getModelRow(id);
    if (!current) return null;
    const now = Date.now();
    this.raw
      .prepare(
        `UPDATE models SET display_name = ?, context_window = ?, max_output_tokens = ?, temperature = ?, max_tokens = ?,
         top_p = ?, streaming = ?, tool_calling = ?, input_price = ?, output_price = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.displayName ?? current.display_name,
        patch.contextWindow ?? current.context_window,
        patch.maxOutputTokens ?? current.max_output_tokens,
        patch.temperature ?? current.temperature,
        patch.maxTokens ?? current.max_tokens,
        patch.topP ?? current.top_p,
        patch.streaming === undefined ? current.streaming : patch.streaming ? 1 : 0,
        patch.toolCalling === undefined ? current.tool_calling : patch.toolCalling ? 1 : 0,
        patch.inputPrice ?? current.input_price,
        patch.outputPrice ?? current.output_price,
        now,
        id,
      );
    return this.getModelRow(id);
  }

  deleteModel(id: string): boolean {
    return Number(this.raw.prepare('DELETE FROM models WHERE id = ?').run(id).changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  listProjects(): ProjectPublic[] {
    const rows = this.raw
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id) AS session_count
         FROM projects p ORDER BY p.is_default DESC, p.created_at ASC`,
      )
      .all() as any[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      isDefault: !!r.is_default,
      sessionCount: Number(r.session_count || 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  createProject(name: string): ProjectPublic {
    const now = Date.now();
    const id = uid('prj');
    this.raw.prepare('INSERT INTO projects (id, name, is_default, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(id, name, now, now);
    return { id, name, isDefault: false, sessionCount: 0, createdAt: now, updatedAt: now };
  }

  getProject(id: string): ProjectPublic | null {
    const r = this.raw.prepare('SELECT * FROM projects WHERE id = ?').get(id) as any;
    if (!r) return null;
    return { id: r.id, name: r.name, isDefault: !!r.is_default, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  updateProject(id: string, name: string): ProjectPublic | null {
    this.raw.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, Date.now(), id);
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    const project = this.getProject(id);
    if (!project || project.isDefault) return false;
    this.raw.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
    this.raw.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return true;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  private buildSessionPublic(row: SessionRow): SessionPublic {
    const usage = this.getSessionUsage(row.id, row.token_budget);
    const count = this.raw.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?').get(row.id) as any;
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title || '',
      mode: row.mode,
      personaId: row.persona_id,
      providerId: row.provider_id || null,
      modelId: row.model_id || null,
      workspaceDir: row.workspace_dir,
      tokenBudget: row.token_budget,
      memory: row.memory || '',
      compactedCount: row.compacted_count || 0,
      permissionsOverride: parseJson(row.permissions_override, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      usage,
      messageCount: Number(count?.c || 0),
      isDefaultTitle: !row.title,
    };
  }

  createSession(input: {
    projectId?: string;
    title?: string;
    mode?: AgentMode;
    personaId?: string;
    providerId?: string | null;
    modelId?: string | null;
    workspaceDir?: string;
    tokenBudget?: number;
  }): SessionPublic {
    const id = uid('ses');
    const now = Date.now();
    let projectId = input.projectId || DEFAULT_PROJECT_ID;
    if (!this.getProject(projectId)) projectId = DEFAULT_PROJECT_ID;
    let workspaceDir = input.workspaceDir || path.join(this.dataDir, 'workspaces', id);
    workspaceDir = path.resolve(workspaceDir);
    fs.mkdirSync(workspaceDir, { recursive: true });
    this.raw
      .prepare(
        `INSERT INTO sessions (id, project_id, title, mode, persona_id, provider_id, model_id, workspace_dir, token_budget, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        input.title || '',
        input.mode || 'build',
        input.personaId || 'builtin-general-en',
        input.providerId || null,
        input.modelId || null,
        workspaceDir,
        input.tokenBudget && input.tokenBudget > 0 ? Math.round(input.tokenBudget) : DEFAULT_TOKEN_BUDGET,
        now,
        now,
      );
    return this.getSession(id)!;
  }

  getSessionRow(id: string): SessionRow | null {
    return (this.raw.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as SessionRow) || null;
  }

  getSession(id: string): SessionPublic | null {
    const row = this.getSessionRow(id);
    return row ? this.buildSessionPublic(row) : null;
  }

  listSessions(query?: string): SessionPublic[] {
    const q = (query || '').trim();
    let rows: SessionRow[];
    if (q) {
      const like = `%${q.replace(/[%_]/g, '')}%`;
      rows = this.raw
        .prepare(
          `SELECT DISTINCT s.* FROM sessions s
           LEFT JOIN messages m ON m.session_id = s.id
           WHERE s.title LIKE ? OR m.content LIKE ?
           ORDER BY s.updated_at DESC LIMIT 300`,
        )
        .all(like, like) as unknown as SessionRow[];
    } else {
      rows = this.raw.prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 300').all() as unknown as SessionRow[];
    }
    return rows.map((r) => this.buildSessionPublic(r));
  }

  updateSessionRow(
    id: string,
    patch: {
      title?: string;
      projectId?: string;
      mode?: AgentMode;
      personaId?: string;
      providerId?: string | null;
      modelId?: string | null;
      workspaceDir?: string;
      tokenBudget?: number;
      memory?: string;
      compactedCount?: number;
      permissionsOverride?: Record<string, string>;
      updatedAt?: number;
    },
  ): SessionPublic | null {
    const cur = this.getSessionRow(id);
    if (!cur) return null;
    this.raw
      .prepare(
        `UPDATE sessions SET title = ?, project_id = ?, mode = ?, persona_id = ?, provider_id = ?, model_id = ?,
         workspace_dir = ?, token_budget = ?, memory = ?, compacted_count = ?, permissions_override = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.projectId ?? cur.project_id,
        patch.mode ?? cur.mode,
        patch.personaId ?? cur.persona_id,
        patch.providerId !== undefined ? patch.providerId : cur.provider_id,
        patch.modelId !== undefined ? patch.modelId : cur.model_id,
        patch.workspaceDir ?? cur.workspace_dir,
        patch.tokenBudget ?? cur.token_budget,
        patch.memory ?? cur.memory,
        patch.compactedCount ?? cur.compacted_count,
        patch.permissionsOverride ? JSON.stringify(patch.permissionsOverride) : cur.permissions_override,
        patch.updatedAt ?? Date.now(),
        id,
      );
    return this.getSession(id);
  }

  touchSession(id: string, ts: number = Date.now()): void {
    this.raw.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(ts, id);
  }

  deleteSession(id: string): boolean {
    return Number(this.raw.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  addMessage(input: {
    sessionId: string;
    role: ChatMessage['role'];
    content?: string;
    attachments?: ChatMessage['attachments'];
    toolCalls?: ChatMessage['toolCalls'];
    toolCallId?: string;
    name?: string;
    tokensEst?: number;
    usage?: TokenUsage | null;
    meta?: Record<string, any>;
    createdAt?: number;
  }): StoredMessage {
    const now = input.createdAt ?? Date.now();
    const result = this.raw
      .prepare(
        `INSERT INTO messages (session_id, role, content, attachments, tool_calls, tool_call_id, name, tokens_est, usage, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId,
        input.role,
        input.content || '',
        JSON.stringify(input.attachments || []),
        input.toolCalls ? JSON.stringify(input.toolCalls) : null,
        input.toolCallId || null,
        input.name || null,
        Math.max(0, Math.round(input.tokensEst || 0)),
        input.usage ? JSON.stringify(input.usage) : null,
        JSON.stringify(input.meta || {}),
        now,
      );
    const row = this.raw.prepare('SELECT * FROM messages WHERE id = ?').get(Number(result.lastInsertRowid)) as any;
    this.touchSession(input.sessionId, now);
    return toStoredMessage(row);
  }

  getMessages(sessionId: string): StoredMessage[] {
    const rows = this.raw.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC').all(sessionId) as any[];
    return rows.map(toStoredMessage);
  }

  deleteMessage(sessionId: string, id: number): void {
    this.raw.prepare('DELETE FROM messages WHERE id = ? AND session_id = ?').run(id, sessionId);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  addEvent(sessionId: string, type: LiveEventType, data: Record<string, any>, ts: number = Date.now()): LiveEvent {
    const maxRow = this.raw.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE session_id = ?').get(sessionId) as any;
    const seq = Number(maxRow?.m || 0) + 1;
    this.raw.prepare('INSERT INTO events (session_id, seq, type, data, ts) VALUES (?, ?, ?, ?, ?)').run(sessionId, seq, type, JSON.stringify(data), ts);
    return { sessionId, seq, type, data, ts };
  }

  getEvents(sessionId: string, afterSeq = 0, limit = 5000): LiveEvent[] {
    const rows = this.raw
      .prepare('SELECT session_id, seq, type, data, ts FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(sessionId, afterSeq, limit) as any[];
    return rows.map((r) => ({
      sessionId: r.session_id,
      seq: Number(r.seq),
      type: r.type,
      data: parseJson<Record<string, any>>(r.data, {}),
      ts: Number(r.ts),
    }));
  }

  getLatestEvents(sessionId: string, limit = 5000): LiveEvent[] {
    const rows = this.raw
      .prepare('SELECT session_id, seq, type, data, ts FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, limit) as any[];
    return rows.reverse().map((r) => ({
      sessionId: r.session_id,
      seq: Number(r.seq),
      type: r.type,
      data: parseJson<Record<string, any>>(r.data, {}),
      ts: Number(r.ts),
    }));
  }

  deleteEvents(sessionId: string): void {
    this.raw.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
  }

  // -------------------------------------------------------------------------
  // Usage
  // -------------------------------------------------------------------------

  logUsage(input: {
    sessionId?: string | null;
    providerId: string;
    modelId: string;
    purpose: string;
    usage: TokenUsage;
    createdAt?: number;
  }): void {
    this.raw
      .prepare(
        `INSERT INTO usage_log (session_id, provider_id, model_id, purpose, prompt_tokens, completion_tokens, total_tokens, cost, estimated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId || null,
        input.providerId,
        input.modelId,
        input.purpose,
        input.usage.promptTokens,
        input.usage.completionTokens,
        input.usage.totalTokens,
        input.usage.cost,
        input.usage.estimated ? 1 : 0,
        input.createdAt ?? Date.now(),
      );
  }

  getSessionUsage(sessionId: string, budget: number): SessionUsage {
    const r = this.raw
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
         COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost),0) AS cost FROM usage_log WHERE session_id = ?`,
      )
      .get(sessionId) as any;
    const tokensUsed = Number(r?.total_tokens || 0);
    return {
      tokensUsed,
      cost: Math.round(Number(r?.cost || 0) * 1_000_000) / 1_000_000,
      budget: Math.max(0, budget),
      ratio: budget > 0 ? tokensUsed / budget : 0,
      requests: Number(r?.requests || 0),
      promptTokens: Number(r?.prompt_tokens || 0),
      completionTokens: Number(r?.completion_tokens || 0),
    };
  }

  private summarize(where = '', params: any[] = []): UsageSummary {
    const r = this.raw
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
         COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost),0) AS cost FROM usage_log ${where}`,
      )
      .get(...params) as any;
    return {
      requests: Number(r?.requests || 0),
      promptTokens: Number(r?.prompt_tokens || 0),
      completionTokens: Number(r?.completion_tokens || 0),
      totalTokens: Number(r?.total_tokens || 0),
      cost: Math.round(Number(r?.cost || 0) * 1_000_000) / 1_000_000,
    };
  }

  getUsageDashboard(tzOffsetMinutes: number, now: number = Date.now()): UsageDashboard {
    const offsetMs = tzOffsetMinutes * 60_000;
    const localNow = now - offsetMs;
    const localDayIndex = Math.floor(localNow / DAY_MS);
    const todayStart = localDayIndex * DAY_MS + offsetMs;
    const weekdayMon0 = (((localDayIndex + 3) % 7) + 7) % 7;
    const weekStart = (localDayIndex - weekdayMon0) * DAY_MS + offsetMs;

    const today = this.summarize('WHERE created_at >= ? AND created_at <= ?', [todayStart, now]);
    const week = this.summarize('WHERE created_at >= ? AND created_at <= ?', [weekStart, now]);
    const allTime = this.summarize();

    const providerNames = new Map<string, string>();
    for (const p of this.listProviderRows()) providerNames.set(p.id, p.name);

    const group = (column: string): UsageBucket[] => {
      const rows = this.raw
        .prepare(
          `SELECT ${column} AS k, COALESCE(provider_id,'') AS provider_id, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost),0) AS cost
           FROM usage_log GROUP BY k${column === 'model_id' ? ', provider_id' : ''} ORDER BY total_tokens DESC LIMIT 50`,
        )
        .all() as any[];
      return rows.map((r) => ({
        key: column === 'model_id' ? `${r.provider_id}::${r.k}` : String(r.k || 'unknown'),
        label: column === 'provider_id' ? providerNames.get(r.k) || r.k || 'Unknown provider' : r.k || 'unknown',
        requests: Number(r.requests),
        promptTokens: Number(r.prompt_tokens),
        completionTokens: Number(r.completion_tokens),
        totalTokens: Number(r.total_tokens),
        cost: Math.round(Number(r.cost) * 1_000_000) / 1_000_000,
      }));
    };

    // Last 7 local days including today.
    const byDay: UsageDay[] = [];
    const startDay = todayStart - 6 * DAY_MS;
    const rows = this.raw
      .prepare(
        `SELECT created_at, prompt_tokens, completion_tokens, total_tokens, cost FROM usage_log WHERE created_at >= ? AND created_at <= ?`,
      )
      .all(startDay, now) as any[];
    const dayMap = new Map<string, UsageDay>();
    for (let i = 0; i < 7; i++) {
      // startDay is the UTC instant of local midnight; subtract the offset to get the local calendar date.
      const localDate = new Date(startDay + i * DAY_MS - offsetMs).toISOString().slice(0, 10);
      dayMap.set(localDate, { date: localDate, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0 });
    }
    for (const r of rows) {
      const localDate = new Date(Number(r.created_at) - offsetMs).toISOString().slice(0, 10);
      const bucket = dayMap.get(localDate);
      if (bucket) {
        bucket.requests += 1;
        bucket.promptTokens += Number(r.prompt_tokens || 0);
        bucket.completionTokens += Number(r.completion_tokens || 0);
        bucket.totalTokens += Number(r.total_tokens || 0);
        bucket.cost = Math.round((bucket.cost + Number(r.cost || 0)) * 1_000_000) / 1_000_000;
      }
    }
    for (const bucket of dayMap.values()) byDay.push(bucket);

    return {
      today,
      week,
      allTime,
      byProvider: group('provider_id'),
      byModel: group('model_id'),
      byPurpose: group('purpose'),
      byDay,
      cache: this.getCacheStats(now),
      currency: 'USD',
    };
  }

  // -------------------------------------------------------------------------
  // Personas
  // -------------------------------------------------------------------------

  listPersonas(): PersonaPublic[] {
    const rows = this.raw.prepare('SELECT * FROM personas ORDER BY is_builtin DESC, created_at ASC').all() as unknown as PersonaRow[];
    return rows.map(toPersonaPublic);
  }

  getPersonaRow(id: string): PersonaRow | null {
    return (this.raw.prepare('SELECT * FROM personas WHERE id = ?').get(id) as unknown as PersonaRow) || null;
  }

  getPersona(id: string): PersonaPublic | null {
    const row = this.getPersonaRow(id);
    return row ? toPersonaPublic(row) : null;
  }

  createPersona(input: PersonaInput & { isBuiltin?: boolean; id?: string }): PersonaPublic {
    const now = Date.now();
    const id = input.id || uid('per');
    const perms: ToolPermissions = { ...DEFAULT_TOOL_PERMISSIONS, ...(input.toolPermissions || {}), destructive: 'ask' };
    this.raw
      .prepare(
        `INSERT INTO personas (id, name, avatar, description, system_prompt, default_provider_id, default_model_id, temperature,
         enabled_skills, tool_permissions, language, is_builtin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.avatar || '🤖',
        input.description || '',
        input.systemPrompt || '',
        input.defaultProviderId || null,
        input.defaultModelId || null,
        input.temperature ?? 0.7,
        JSON.stringify(input.enabledSkills || []),
        JSON.stringify(perms),
        input.language || 'auto',
        input.isBuiltin ? 1 : 0,
        now,
        now,
      );
    return this.getPersona(id)!;
  }

  updatePersona(id: string, patch: Partial<PersonaInput>): PersonaPublic | null {
    const row = this.getPersonaRow(id);
    if (!row) return null;
    const cur = toPersonaPublic(row);
    const perms: ToolPermissions = {
      ...cur.toolPermissions,
      ...(patch.toolPermissions || {}),
      destructive: 'ask',
    };
    this.raw
      .prepare(
        `UPDATE personas SET name = ?, avatar = ?, description = ?, system_prompt = ?, default_provider_id = ?, default_model_id = ?,
         temperature = ?, enabled_skills = ?, tool_permissions = ?, language = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.avatar ?? cur.avatar,
        patch.description ?? cur.description,
        patch.systemPrompt ?? cur.systemPrompt,
        patch.defaultProviderId !== undefined ? patch.defaultProviderId : cur.defaultProviderId,
        patch.defaultModelId !== undefined ? patch.defaultModelId : cur.defaultModelId,
        patch.temperature ?? cur.temperature,
        JSON.stringify(patch.enabledSkills ?? cur.enabledSkills),
        JSON.stringify(perms),
        patch.language ?? cur.language,
        Date.now(),
        id,
      );
    return this.getPersona(id);
  }

  deletePersona(id: string): boolean {
    return Number(this.raw.prepare('DELETE FROM personas WHERE id = ? AND is_builtin = 0').run(id).changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Skills
  // -------------------------------------------------------------------------

  listSkillRows(): SkillRow[] {
    return this.raw.prepare('SELECT * FROM skills ORDER BY created_at ASC').all() as unknown as SkillRow[];
  }

  getSkillRowBySlug(slug: string): SkillRow | null {
    return (this.raw.prepare('SELECT * FROM skills WHERE slug = ?').get(slug) as unknown as SkillRow) || null;
  }

  getSkillRow(id: string): SkillRow | null {
    return (this.raw.prepare('SELECT * FROM skills WHERE id = ?').get(id) as unknown as SkillRow) || null;
  }

  createSkill(input: {
    id?: string;
    slug: string;
    name: string;
    description: string;
    version: string;
    instructions: string;
    enabled?: boolean;
    source: string;
    dirPath: string;
  }): SkillRow {
    const now = Date.now();
    const id = input.id || uid('skl');
    this.raw
      .prepare(
        `INSERT INTO skills (id, slug, name, description, version, instructions, enabled, source, dir_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.slug,
        input.name,
        input.description,
        input.version,
        input.instructions,
        input.enabled === false ? 0 : 1,
        input.source,
        input.dirPath,
        now,
        now,
      );
    return this.getSkillRow(id)!;
  }

  updateSkill(
    id: string,
    patch: { name?: string; description?: string; version?: string; instructions?: string; enabled?: boolean; source?: string },
  ): SkillRow | null {
    const cur = this.getSkillRow(id);
    if (!cur) return null;
    this.raw
      .prepare(
        `UPDATE skills SET name = ?, description = ?, version = ?, instructions = ?, enabled = ?, source = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.description ?? cur.description,
        patch.version ?? cur.version,
        patch.instructions ?? cur.instructions,
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        patch.source ?? cur.source,
        Date.now(),
        id,
      );
    return this.getSkillRow(id);
  }

  deleteSkill(id: string): boolean {
    return Number(this.raw.prepare('DELETE FROM skills WHERE id = ?').run(id).changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Settings & cache
  // -------------------------------------------------------------------------

  getSetting(key: string): string | null {
    const row = this.raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
    return row ? String(row.value) : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.raw.prepare('DELETE FROM settings WHERE key = ?').run(key);
    } else {
      this.raw
        .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value);
    }
  }

  getCache(key: string, now: number = Date.now()): string | null {
    const row = this.raw.prepare('SELECT response, expires_at FROM response_cache WHERE key = ?').get(key) as any;
    if (!row) return null;
    if (Number(row.expires_at) <= now) {
      this.raw.prepare('DELETE FROM response_cache WHERE key = ?').run(key);
      return null;
    }
    this.raw.prepare('UPDATE response_cache SET hits = hits + 1 WHERE key = ?').run(key);
    return String(row.response);
  }

  setCache(key: string, response: string, ttlMs: number, now: number = Date.now()): void {
    this.raw
      .prepare(
        `INSERT INTO response_cache (key, response, created_at, expires_at, hits) VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(key) DO UPDATE SET response = excluded.response, created_at = excluded.created_at, expires_at = excluded.expires_at, hits = 0`,
      )
      .run(key, response, now, now + ttlMs);
    // Bound the cache to the 500 most recently written entries.
    this.raw.exec('DELETE FROM response_cache WHERE key NOT IN (SELECT key FROM response_cache ORDER BY created_at DESC LIMIT 500)');
  }

  clearCache(): void {
    this.raw.exec('DELETE FROM response_cache');
  }

  getCacheStats(now: number = Date.now()): { entries: number; hits: number; enabled: boolean } {
    this.raw.prepare('DELETE FROM response_cache WHERE expires_at <= ?').run(now);
    const row = this.raw.prepare('SELECT COUNT(*) AS entries, COALESCE(SUM(hits),0) AS hits FROM response_cache').get() as any;
    return {
      entries: Number(row?.entries || 0),
      hits: Number(row?.hits || 0),
      enabled: this.getSetting('cache_enabled') !== 'false',
    };
  }
}

export { DEFAULT_PROJECT_ID };
