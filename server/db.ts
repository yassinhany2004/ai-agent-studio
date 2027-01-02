import { openSqlDriver, type SqlDialect, type SqlDriver } from './sql';
import { MCP_SCHEMA, PLUGIN_SCHEMA, POSTGRES_SCHEMA, SQLITE_SCHEMA, TERMINAL_SCHEMA } from './schema';
import { AGENTS_SCHEMA } from './agents/schema';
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
  ProviderHeaderRule,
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
import { PrivateStore } from './privateStore';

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

/**
 * A provider's stored request headers. The column holds JSON so one row can
 * carry a header set plus per-model-family overrides without a table of its
 * own; anything unparsable reads as "no extra headers".
 */
export function parseProviderHeaders(raw: string | null | undefined): {
  headers: Record<string, string>;
  headerRules: ProviderHeaderRule[];
} {
  const parsed = parseJson<any>(raw, null);
  if (!parsed || typeof parsed !== 'object') return { headers: {}, headerRules: [] };
  return {
    headers: parsed.headers && typeof parsed.headers === 'object' ? (parsed.headers as Record<string, string>) : {},
    headerRules: Array.isArray(parsed.headerRules) ? (parsed.headerRules as ProviderHeaderRule[]) : [],
  };
}

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export interface ProviderRow {
  id: string;
  /** 1 when every account may use this provider; it then carries no key. */
  shared?: number | null;
  /** The account whose key this row holds. NULL only on rows from before providers had owners. */
  owner_id?: string | null;
  name: string;
  base_url: string;
  protocol: Protocol;
  api_key_enc: string;
  key_hint: string;
  /** JSON: { headers?: Record<string,string>, headerRules?: ProviderHeaderRule[] }. */
  headers_json?: string | null;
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
  device_id?: string | null;
  token_budget: number;
  memory: string;
  compacted_count: number;
  permissions_override: string;
  sub_agent?: number;
  parent_session_id?: string | null;
  /** 1 when this row describes a private chat (memory only). */
  private?: number;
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
  const extra = parseProviderHeaders(row.headers_json);
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    protocol: row.protocol,
    keyHint: row.key_hint,
    hasKey: !!row.api_key_enc,
    ...(Object.keys(extra.headers).length ? { headers: extra.headers } : {}),
    ...(extra.headerRules.length ? { headerRules: extra.headerRules } : {}),
    modelsFetchedAt: row.models_fetched_at,
    modelsError: row.models_error,
    shared: !!row.shared,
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

export interface StudioDbOptions {
  /** Postgres connection string. When absent the studio keeps its SQLite file. */
  databaseUrl?: string;
  /** Postgres schema to hold the tables (isolated test runs use their own). */
  schema?: string;
  /** Drop the schema when the studio closes. Only for throwaway test schemas. */
  dropSchema?: boolean;
}


export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  is_owner: number;
  created_at: number;
  updated_at: number;
}

export interface InviteRow {
  code: string;
  note: string;
  created_by: string | null;
  created_at: number;
  expires_at: number | null;
  used_by: string | null;
  used_at: number | null;
}

export interface PushSubscriptionRow {
  endpoint: string;
  user_id: string | null;
  p256dh: string;
  auth: string;
  created_at: number;
  last_seen: number;
}

export interface AuthSessionRow {
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  last_seen: number;
}

export class StudioDB {
  readonly sql: SqlDriver;
  /**
   * Private chats are held only in this process. Every session/message/event
   * path below checks it first, so a private chat never reaches the store.
   */
  readonly privateSessions = new PrivateStore();
  readonly dataDir: string;
  readonly dialect: SqlDialect;

  private constructor(dataDir: string, driver: SqlDriver) {
    this.dataDir = dataDir;
    this.sql = driver;
    this.dialect = driver.dialect;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dataDir, 'workspaces'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'tmp'), { recursive: true });
  }

  static async open(dataDir: string, options: StudioDbOptions = {}): Promise<StudioDB> {
    const driver = await openSqlDriver({
      dataDir,
      databaseUrl: options.databaseUrl,
      schema: options.schema,
      dropSchema: options.dropSchema,
    });
    const db = new StudioDB(dataDir, driver);
    await db.migrate();
    return db;
  }

  get storeLabel(): string {
    return this.sql.label;
  }

  async close(): Promise<void> {
    await this.sql.close();
  }

  async migrate(): Promise<void> {
    await this.sql.exec(this.dialect === 'postgres' ? POSTGRES_SCHEMA : SQLITE_SCHEMA);
    await this.sql.exec(MCP_SCHEMA);
    await this.sql.exec(TERMINAL_SCHEMA);
    await this.sql.exec(PLUGIN_SCHEMA);
    await this.sql.exec(AGENTS_SCHEMA);
    if (this.dialect === 'postgres') {
      // Epoch milliseconds do not fit in a 32-bit INTEGER; widen the columns on
      // tables created by an earlier build.
      for (const col of ['created_at', 'updated_at', 'last_sync_at']) {
        try {
          await this.sql.exec(`ALTER TABLE mcp_servers ALTER COLUMN ${col} TYPE BIGINT`);
        } catch {
          /* already wide */
        }
      }
    }
    await this.ensureOwnershipColumns();
    await this.ensureSharedColumn();
    await this.backfillProviderOwners();
    await this.ensureBigIntTimestamps();
    await this.ensureSubAgentColumns();
    await this.ensureAgentColumns();
    await this.seedGeminiFiltersForOwner();
    const now = Date.now();
    const existing = await this.sql.prepare('SELECT id FROM projects WHERE id = ?').get(DEFAULT_PROJECT_ID);
    if (!existing) {
      await this.sql
        .prepare('INSERT INTO projects (id, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
        .run(DEFAULT_PROJECT_ID, 'General', now, now);
    }
  }

  /**
   * Providers created before they had an owner belong to the account that owns
   * the workspace (the first account), so the fix never orphans a live key.
   * Idempotent: it only touches rows whose owner_id is still NULL.
   */
  private async backfillProviderOwners(): Promise<void> {
    const owner = (await this.sql
      .prepare('SELECT id FROM users WHERE is_owner = 1 ORDER BY created_at ASC LIMIT 1')
      .get()) as { id?: string } | null;
    if (!owner?.id) return;
    // Sessions and projects carry the same history: everything created before
    // rows had an owner belongs to the account that owns the workspace, so a
    // second account never inherits the first one's conversations.
    for (const table of ['providers', 'sessions', 'projects']) {
      try {
        await this.sql.prepare(`UPDATE ${table} SET owner_id = ? WHERE owner_id IS NULL`).run(owner.id);
      } catch {
        /* an old build without owner_id: ensureOwnershipColumns will add it next boot */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Providers
  // -------------------------------------------------------------------------

  async listProviderRows(ownerId?: string | null): Promise<ProviderRow[]> {
    if (!ownerId) return (await this.sql.prepare('SELECT * FROM providers ORDER BY created_at ASC').all()) as unknown as ProviderRow[];
    // A private provider carries a key: it belongs to the account that created
    // it, and only the workspace owner sees every one. A shared provider carries
    // no key at all, so every account may use it - but only an admin edits it.
    return (await this.sql
      .prepare('SELECT * FROM providers WHERE owner_id = ? OR COALESCE(shared, 0) = 1 ORDER BY created_at ASC')
      .all(ownerId)) as unknown as ProviderRow[];
  }

  async getProviderRow(id: string): Promise<ProviderRow | null> {
    return (await this.sql.prepare('SELECT * FROM providers WHERE id = ?').get(id) as unknown as ProviderRow) || null;
  }

  async createProvider(input: {
    ownerId?: string | null;
    shared?: boolean;
    name: string;
    baseUrl: string;
    protocol: Protocol;
    apiKeyEnc: string;
    keyHint: string;
    headersJson?: string;
  }): Promise<ProviderRow> {
    const now = Date.now();
    const id = uid('prv');
    await this.sql
      .prepare(
        `INSERT INTO providers (id, owner_id, shared, name, base_url, protocol, api_key_enc, key_hint, headers_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId || null,
        input.shared ? 1 : 0,
        input.name,
        input.baseUrl,
        input.protocol,
        input.apiKeyEnc,
        input.keyHint,
        input.headersJson || '{}',
        now,
        now,
      );
    return (await this.getProviderRow(id))!;
  }

  /**
   * Creates or refreshes the studio's own shared provider row.
   *
   * The id is fixed by the caller (see studioFree.ts) so a model a chat already
   * points at keeps resolving across restarts. The row never carries key
   * material: the key is read from the environment at call time.
   */
  async ensureSharedProviderRow(input: {
    id: string;
    name: string;
    baseUrl: string;
    protocol: Protocol;
  }): Promise<ProviderRow> {
    const now = Date.now();
    const existing = await this.getProviderRow(input.id);
    if (!existing) {
      await this.sql
        .prepare(
          `INSERT INTO providers (id, owner_id, shared, name, base_url, protocol, api_key_enc, key_hint, created_at, updated_at)
           VALUES (?, NULL, 1, ?, ?, ?, '', '', ?, ?)`,
        )
        .run(input.id, input.name, input.baseUrl, input.protocol, now, now);
      return (await this.getProviderRow(input.id))!;
    }
    await this.sql
      .prepare('UPDATE providers SET shared = 1, name = ?, base_url = ?, protocol = ?, api_key_enc = ?, key_hint = ?, updated_at = ? WHERE id = ?')
      .run(input.name, input.baseUrl, input.protocol, '', '', now, input.id);
    return (await this.getProviderRow(input.id))!;
  }

  async updateProviderRow(
    id: string,
    patch: { name?: string; baseUrl?: string; protocol?: Protocol; apiKeyEnc?: string; keyHint?: string; headersJson?: string },
  ): Promise<ProviderRow | null> {
    const current = await this.getProviderRow(id);
    if (!current) return null;
    const now = Date.now();
    await this.sql
      .prepare(
        `UPDATE providers SET name = ?, base_url = ?, protocol = ?, api_key_enc = ?, key_hint = ?, headers_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? current.name,
        patch.baseUrl ?? current.base_url,
        patch.protocol ?? current.protocol,
        patch.apiKeyEnc ?? current.api_key_enc,
        patch.keyHint ?? current.key_hint,
        patch.headersJson ?? current.headers_json ?? '{}',
        now,
        id,
      );
    return await this.getProviderRow(id);
  }

  async setProviderModelsStatus(id: string, fetchedAt: number | null, error: string | null): Promise<void> {
    await this.sql.prepare('UPDATE providers SET models_fetched_at = ?, models_error = ?, updated_at = ? WHERE id = ?').run(fetchedAt, error, Date.now(), id);
  }

  async deleteProvider(id: string): Promise<boolean> {
    const result = await this.sql.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Models
  // -------------------------------------------------------------------------

  /** Every model of every provider this account may use. */
  async listModelsForOwner(ownerId?: string | null): Promise<ModelRow[]> {
    if (!ownerId) return await this.listModels();
    return (await this.sql
      .prepare(
        `SELECT m.* FROM models m JOIN providers p ON p.id = m.provider_id
         WHERE p.owner_id = ? OR COALESCE(p.shared, 0) = 1
         ORDER BY m.provider_id ASC, m.model_id ASC`,
      )
      .all(ownerId)) as unknown as ModelRow[];
  }

  async listModels(providerId?: string): Promise<ModelRow[]> {
    if (providerId) {
      return await this.sql.prepare('SELECT * FROM models WHERE provider_id = ? ORDER BY model_id ASC').all(providerId) as unknown as ModelRow[];
    }
    return await this.sql.prepare('SELECT * FROM models ORDER BY provider_id ASC, model_id ASC').all() as unknown as ModelRow[];
  }

  async getModelRow(id: string): Promise<ModelRow | null> {
    return (await this.sql.prepare('SELECT * FROM models WHERE id = ?').get(id) as unknown as ModelRow) || null;
  }

  async getModelByProviderModel(providerId: string, modelId: string): Promise<ModelRow | null> {
    return (
      (await this.sql.prepare('SELECT * FROM models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as unknown as ModelRow) ||
      null
    );
  }

  async upsertFetchedModel(providerId: string, remote: {
    id: string;
    displayName?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
  }): Promise<ModelRow> {
    const now = Date.now();
    const existing = await this.getModelByProviderModel(providerId, remote.id);
    if (existing) {
      const contextWindow = remote.contextWindow && remote.contextWindow > 0 ? remote.contextWindow : existing.context_window;
      const maxOutput = remote.maxOutputTokens && remote.maxOutputTokens > 0 ? remote.maxOutputTokens : existing.max_output_tokens;
      await this.sql
        .prepare(
          `UPDATE models SET display_name = ?, context_window = ?, max_output_tokens = ?, updated_at = ? WHERE id = ?`,
        )
        .run(remote.displayName || existing.display_name || remote.id, contextWindow, maxOutput, now, existing.id);
      return (await this.getModelRow(existing.id))!;
    }
    const id = uid('mdl');
    await this.sql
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
    return (await this.getModelRow(id))!;
  }

  async addManualModel(providerId: string, modelId: string, displayName?: string): Promise<ModelRow> {
    const existing = await this.getModelByProviderModel(providerId, modelId);
    if (existing) return existing;
    const now = Date.now();
    const id = uid('mdl');
    await this.sql
      .prepare(
        `INSERT INTO models (id, provider_id, model_id, display_name, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'manual', ?, ?)`,
      )
      .run(id, providerId, modelId, displayName || modelId, now, now);
    return (await this.getModelRow(id))!;
  }

  async updateModel(id: string, patch: ModelPatch): Promise<ModelRow | null> {
    const current = await this.getModelRow(id);
    if (!current) return null;
    const now = Date.now();
    await this.sql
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
    return await this.getModelRow(id);
  }

  async deleteModel(id: string): Promise<boolean> {
    const result = await this.sql.prepare('DELETE FROM models WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  async listProjects(ownerId?: string | null): Promise<ProjectPublic[]> {
    const rows = (ownerId
      ? await this.sql
          .prepare(
            // No `?::text` cast: SQLite cannot parse it, and this query has to
            // run on both stores. An account counts only its own sessions.
            `SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id AND s.owner_id = ?) AS session_count
             FROM projects p WHERE p.owner_id = ? ORDER BY p.is_default DESC, p.created_at ASC`,
          )
          .all(ownerId, ownerId)
      : await this.sql
          .prepare(
            `SELECT p.*, (SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id) AS session_count
             FROM projects p ORDER BY p.is_default DESC, p.created_at ASC`,
          )
          .all()) as any[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      isDefault: !!r.is_default,
      sessionCount: Number(r.session_count || 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  /** The project new chats land in when the caller names none. */
  async getDefaultProjectId(ownerId?: string | null): Promise<string> {
    if (!ownerId) return DEFAULT_PROJECT_ID;
    const row = (await this.sql
      .prepare('SELECT id FROM projects WHERE is_default = 1 AND owner_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(ownerId)) as any;
    if (row?.id) return row.id;
    await this.ensureDefaultProject(ownerId);
    const created = (await this.sql
      .prepare('SELECT id FROM projects WHERE is_default = 1 AND owner_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(ownerId)) as any;
    return created?.id || DEFAULT_PROJECT_ID;
  }

  /** Every account gets its own default project so its chats are visible to it. */
  async ensureDefaultProject(ownerId: string): Promise<void> {
    const existing = (await this.sql
      .prepare('SELECT id FROM projects WHERE is_default = 1 AND owner_id = ? LIMIT 1')
      .get(ownerId)) as any;
    if (existing?.id) return;
    const now = Date.now();
    await this.sql
      .prepare('INSERT INTO projects (id, owner_id, name, is_default, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run(uid('prj'), ownerId, 'General', now, now);
  }

  async createProject(name: string, ownerId?: string | null): Promise<ProjectPublic> {
    const now = Date.now();
    const id = uid('prj');
    await this.sql
      .prepare('INSERT INTO projects (id, owner_id, name, is_default, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(id, ownerId || null, name, now, now);
    return { id, name, isDefault: false, sessionCount: 0, createdAt: now, updatedAt: now };
  }

  async getProject(id: string, ownerId?: string | null): Promise<ProjectPublic | null> {
    const r = (ownerId
      ? await this.sql.prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?').get(id, ownerId)
      : await this.sql.prepare('SELECT * FROM projects WHERE id = ?').get(id)) as any;
    if (!r) return null;
    return { id: r.id, name: r.name, isDefault: !!r.is_default, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  async updateProject(id: string, name: string, ownerId?: string | null): Promise<ProjectPublic | null> {
    if (ownerId) {
      const current = await this.getProject(id, ownerId);
      if (!current) return null;
      await this.sql
        .prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ? AND (owner_id = ? OR owner_id IS NULL)')
        .run(name, Date.now(), id, ownerId);
    } else {
      await this.sql.prepare('UPDATE projects SET name = ?, updated_at = ? WHERE id = ?').run(name, Date.now(), id);
    }
    return await this.getProject(id, ownerId);
  }

  async deleteProject(id: string, ownerId?: string | null): Promise<boolean> {
    const project = await this.getProject(id, ownerId);
    if (!project || project.isDefault) return false;
    if (ownerId) {
      await this.sql.prepare('DELETE FROM sessions WHERE project_id = ? AND (owner_id = ? OR owner_id IS NULL)').run(id, ownerId);
      await this.sql.prepare('DELETE FROM projects WHERE id = ? AND (owner_id = ? OR owner_id IS NULL)').run(id, ownerId);
    } else {
      await this.sql.prepare('DELETE FROM sessions WHERE project_id = ?').run(id);
      await this.sql.prepare('DELETE FROM projects WHERE id = ?').run(id);
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async buildSessionPublic(row: SessionRow): Promise<SessionPublic> {
    const usage = await this.getSessionUsage(row.id, row.token_budget);
    const count = await this.sql.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?').get(row.id) as any;
    return {
      id: row.id,
      ownerId: (row as any).owner_id || null,
      projectId: row.project_id,
      title: row.title || '',
      mode: row.mode,
      personaId: row.persona_id,
      providerId: row.provider_id || null,
      modelId: row.model_id || null,
      workspaceDir: row.workspace_dir,
      deviceId: (row as any).device_id || null,
      tokenBudget: row.token_budget,
      memory: row.memory || '',
      compactedCount: row.compacted_count || 0,
      permissionsOverride: parseJson(row.permissions_override, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      usage,
      messageCount: Number(count?.c || 0),
      isDefaultTitle: !row.title,
      private: false,
    };
  }

  async createSession(input: {
    ownerId?: string | null;
    projectId?: string;
    title?: string;
    mode?: AgentMode;
    personaId?: string;
    providerId?: string | null;
    modelId?: string | null;
    workspaceDir?: string;
    tokenBudget?: number;
    /** Memory-only chat: no row, no messages, no events are written anywhere. */
    private?: boolean;
  }): Promise<SessionPublic> {
    let projectId = input.projectId || (await this.getDefaultProjectId(input.ownerId));
    if (input.private) {
      if (!(await this.getProject(projectId, input.ownerId))) projectId = await this.getDefaultProjectId(input.ownerId);
      const privateRow = this.privateSessions.create({
        ownerId: input.ownerId,
        projectId,
        title: input.title,
        mode: input.mode,
        personaId: input.personaId,
        providerId: input.providerId,
        modelId: input.modelId,
        workspaceDir: path.resolve(input.workspaceDir || path.join(this.dataDir, 'workspaces', 'private')),
        tokenBudget: input.tokenBudget,
      });
      return this.privateSessions.toPublic(privateRow);
    }
    const id = uid('ses');
    const now = Date.now();
    if (!(await this.getProject(projectId, input.ownerId))) projectId = await this.getDefaultProjectId(input.ownerId);
    let workspaceDir = input.workspaceDir || path.join(this.dataDir, 'workspaces', id);
    workspaceDir = path.resolve(workspaceDir);
    fs.mkdirSync(workspaceDir, { recursive: true });
    await this.sql
      .prepare(
        `INSERT INTO sessions (id, owner_id, project_id, title, mode, persona_id, provider_id, model_id, workspace_dir, token_budget, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.ownerId || null,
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
    return (await this.getSession(id))!;
  }

  async getSessionRow(id: string, ownerId?: string | null): Promise<SessionRow | null> {
    const privateRow = this.privateSessions.getRow(id);
    if (privateRow) {
      if (ownerId && privateRow.owner_id && privateRow.owner_id !== ownerId) return null;
      return privateRow as unknown as SessionRow;
    }
    const row = (ownerId
      ? await this.sql.prepare('SELECT * FROM sessions WHERE id = ? AND owner_id = ?').get(id, ownerId)
      : await this.sql.prepare('SELECT * FROM sessions WHERE id = ?').get(id)) as unknown as SessionRow;
    // The workspace lives on an ephemeral disk: every redeploy wipes it, while the
    // session row survives in Postgres. Recreate it on read so a restart can never
    // surface as ENOENT to the user.
    if (row?.workspace_dir) {
      try {
        fs.mkdirSync(row.workspace_dir, { recursive: true });
      } catch {
        /* read-only or removed mount: consumers report their own error */
      }
    }
    return row || null;
  }

  async getSession(id: string, ownerId?: string | null): Promise<SessionPublic | null> {
    const privateRow = this.privateSessions.getRow(id);
    if (privateRow) return this.privateSessions.toPublic(privateRow);
    const row = await this.getSessionRow(id, ownerId);
    return row ? await this.buildSessionPublic(row) : null;
  }

  async listSessions(query?: string, ownerId?: string | null): Promise<SessionPublic[]> {
    const q = (query || '').trim();
    // Private chats live in memory; only the ones whose title matches survive a search.
    const privateRows = this.privateSessions
      .listRows(ownerId)
      .filter((r) => (q ? (r.title || '').includes(q) : true))
      .map((r) => this.privateSessions.toPublic(r));
    let rows: SessionRow[];
    if (q) {
      // Search the whole conversation, not just the title: the message text is
      // what a person remembers. Two statements instead of one cast placeholder,
      // so the same SQL runs unchanged on SQLite and Postgres.
      const like = `%${q.replace(/[%_]/g, '')}%`;
      const sql = `SELECT DISTINCT s.* FROM sessions s
           LEFT JOIN messages m ON m.session_id = s.id
           WHERE (s.title LIKE ? OR m.content LIKE ?)${ownerId ? ' AND s.owner_id = ?' : ''}
             AND COALESCE(s.sub_agent, 0) = 0
           ORDER BY s.updated_at DESC LIMIT 300`;
      rows = (ownerId
        ? await this.sql.prepare(sql).all(like, like, ownerId)
        : await this.sql.prepare(sql).all(like, like)) as unknown as SessionRow[];
    } else {
      rows = (ownerId
        ? await this.sql
            .prepare('SELECT * FROM sessions WHERE owner_id = ? AND COALESCE(sub_agent, 0) = 0 ORDER BY updated_at DESC LIMIT 300')
            .all(ownerId)
        : await this.sql.prepare('SELECT * FROM sessions WHERE COALESCE(sub_agent, 0) = 0 ORDER BY updated_at DESC LIMIT 300').all()) as unknown as SessionRow[];
    }
    const publicRows = await Promise.all(rows.map((r) => this.buildSessionPublic(r)));
    return [...privateRows, ...publicRows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 300);
  }

  async updateSessionRow(
    id: string,
    patch: {
      title?: string;
      projectId?: string;
      mode?: AgentMode;
      personaId?: string;
      providerId?: string | null;
      modelId?: string | null;
      workspaceDir?: string;
      deviceId?: string | null;
      tokenBudget?: number;
      memory?: string;
      compactedCount?: number;
      permissionsOverride?: Record<string, string>;
      updatedAt?: number;
    },
  ): Promise<SessionPublic | null> {
    if (this.privateSessions.has(id)) {
      const cur = this.privateSessions.getRow(id)!;
      const updated = this.privateSessions.updateRow(id, {
        title: patch.title ?? cur.title,
        mode: patch.mode ?? cur.mode,
        persona_id: patch.personaId ?? cur.persona_id,
        provider_id: patch.providerId !== undefined ? patch.providerId : cur.provider_id,
        model_id: patch.modelId !== undefined ? patch.modelId : cur.model_id,
        token_budget: patch.tokenBudget ?? cur.token_budget,
        updated_at: patch.updatedAt ?? Date.now(),
      });
      return updated ? this.privateSessions.toPublic(updated) : null;
    }
    const cur = await this.getSessionRow(id);
    if (!cur) return null;
    await this.sql
      .prepare(
        `UPDATE sessions SET title = ?, project_id = ?, mode = ?, persona_id = ?, provider_id = ?, model_id = ?,
         workspace_dir = ?, device_id = ?, token_budget = ?, memory = ?, compacted_count = ?, permissions_override = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.title ?? cur.title,
        patch.projectId ?? cur.project_id,
        patch.mode ?? cur.mode,
        patch.personaId ?? cur.persona_id,
        patch.providerId !== undefined ? patch.providerId : cur.provider_id,
        patch.modelId !== undefined ? patch.modelId : cur.model_id,
        patch.workspaceDir ?? cur.workspace_dir,
        patch.deviceId !== undefined ? patch.deviceId : (cur.device_id ?? null),
        patch.tokenBudget ?? cur.token_budget,
        patch.memory ?? cur.memory,
        patch.compactedCount ?? cur.compacted_count,
        patch.permissionsOverride ? JSON.stringify(patch.permissionsOverride) : cur.permissions_override,
        patch.updatedAt ?? Date.now(),
        id,
      );
    return await this.getSession(id);
  }

  async touchSession(id: string, ts: number = Date.now()): Promise<void> {
    if (this.privateSessions.has(id)) {
      this.privateSessions.updateRow(id, { updated_at: ts });
      return;
    }
    await this.sql.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(ts, id);
  }

  async deleteSession(id: string): Promise<boolean> {
    if (this.privateSessions.has(id)) return this.privateSessions.delete(id);
    const result = await this.sql.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  async addMessage(input: {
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
  }): Promise<StoredMessage> {
    if (this.privateSessions.has(input.sessionId)) return this.privateSessions.addMessage(input);
    const now = input.createdAt ?? Date.now();
    // RETURNING keeps the inserted row identical on SQLite and Postgres, where
    // there is no `lastInsertRowid`.
    const row = (await this.sql
      .prepare(
        `INSERT INTO messages (session_id, role, content, attachments, tool_calls, tool_call_id, name, tokens_est, usage, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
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
      )) as any;
    await this.touchSession(input.sessionId, now);
    return toStoredMessage(row);
  }

  async getMessages(sessionId: string): Promise<StoredMessage[]> {
    if (this.privateSessions.has(sessionId)) return this.privateSessions.getMessages(sessionId);
    const rows = await this.sql.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC').all(sessionId) as any[];
    return rows.map(toStoredMessage);
  }

  async deleteMessage(sessionId: string, id: number): Promise<void> {
    await this.sql.prepare('DELETE FROM messages WHERE id = ? AND session_id = ?').run(id, sessionId);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  async addEvent(sessionId: string, type: LiveEventType, data: Record<string, any>, ts: number = Date.now()): Promise<LiveEvent> {
    if (this.privateSessions.has(sessionId)) return this.privateSessions.addEvent(sessionId, type, data, ts);
    const maxRow = await this.sql.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE session_id = ?').get(sessionId) as any;
    const seq = Number(maxRow?.m || 0) + 1;
    await this.sql.prepare('INSERT INTO events (session_id, seq, type, data, ts) VALUES (?, ?, ?, ?, ?)').run(sessionId, seq, type, JSON.stringify(data), ts);
    return { sessionId, seq, type, data, ts };
  }

  async getEvents(sessionId: string, afterSeq = 0, limit = 5000): Promise<LiveEvent[]> {
    if (this.privateSessions.has(sessionId)) return this.privateSessions.getEvents(sessionId, afterSeq, limit);
    const rows = await this.sql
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

  async getLatestEvents(sessionId: string, limit = 5000): Promise<LiveEvent[]> {
    if (this.privateSessions.has(sessionId)) return this.privateSessions.getLatestEvents(sessionId, limit);
    const rows = await this.sql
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

  async deleteEvents(sessionId: string): Promise<void> {
    if (this.privateSessions.has(sessionId)) return;
    await this.sql.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
  }

  // -------------------------------------------------------------------------
  // Usage
  // -------------------------------------------------------------------------

  async logUsage(input: {
    sessionId?: string | null;
    providerId: string;
    modelId: string;
    purpose: string;
    usage: TokenUsage;
    createdAt?: number;
  }): Promise<void> {
    await this.sql
      .prepare(
        `INSERT INTO usage_log (session_id, provider_id, model_id, purpose, prompt_tokens, completion_tokens, total_tokens, cost, estimated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        // A private chat has no session row, so its spend is recorded against the
        // account (session_id NULL) rather than a chat that does not exist.
        input.sessionId && !this.privateSessions.has(input.sessionId) ? input.sessionId : null,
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

  async getSessionUsage(sessionId: string, budget: number): Promise<SessionUsage> {
    const r = await this.sql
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

  async summarize(where = '', params: any[] = []): Promise<UsageSummary> {
    const r = await this.sql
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

  async getUsageDashboard(tzOffsetMinutes: number, now: number = Date.now()): Promise<UsageDashboard> {
    const offsetMs = tzOffsetMinutes * 60_000;
    const localNow = now - offsetMs;
    const localDayIndex = Math.floor(localNow / DAY_MS);
    const todayStart = localDayIndex * DAY_MS + offsetMs;
    const weekdayMon0 = (((localDayIndex + 3) % 7) + 7) % 7;
    const weekStart = (localDayIndex - weekdayMon0) * DAY_MS + offsetMs;

    const today = await this.summarize('WHERE created_at >= ? AND created_at <= ?', [todayStart, now]);
    const week = await this.summarize('WHERE created_at >= ? AND created_at <= ?', [weekStart, now]);
    const allTime = await this.summarize();

    const providerNames = new Map<string, string>();
    for (const p of await this.listProviderRows()) providerNames.set(p.id, p.name);

    const group = async (column: string): Promise<UsageBucket[]> => {
      const rows = await this.sql
        .prepare(
          `SELECT ${column} AS k, MIN(COALESCE(provider_id,'')) AS provider_key, COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens),0) AS completion_tokens, COALESCE(SUM(total_tokens),0) AS total_tokens, COALESCE(SUM(cost),0) AS cost
           FROM usage_log GROUP BY ${column}${column === 'model_id' ? ', provider_id' : ''} ORDER BY total_tokens DESC LIMIT 50`,
        )
        .all() as any[];
      return rows.map((r) => ({
        key: column === 'model_id' ? `${r.provider_key}::${r.k}` : String(r.k || 'unknown'),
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
    const rows = await this.sql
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
      byProvider: await group('provider_id'),
      byModel: await group('model_id'),
      byPurpose: await group('purpose'),
      byDay,
      cache: await this.getCacheStats(now),
      currency: 'USD',
    };
  }

  // -------------------------------------------------------------------------
  // Personas
  // -------------------------------------------------------------------------

  async listPersonas(): Promise<PersonaPublic[]> {
    const rows = await this.sql.prepare('SELECT * FROM personas ORDER BY is_builtin DESC, created_at ASC').all() as unknown as PersonaRow[];
    return rows.map(toPersonaPublic);
  }

  async getPersonaRow(id: string): Promise<PersonaRow | null> {
    return (await this.sql.prepare('SELECT * FROM personas WHERE id = ?').get(id) as unknown as PersonaRow) || null;
  }

  async getPersona(id: string): Promise<PersonaPublic | null> {
    const row = await this.getPersonaRow(id);
    return row ? toPersonaPublic(row) : null;
  }

  async createPersona(input: PersonaInput & { isBuiltin?: boolean; id?: string }): Promise<PersonaPublic> {
    const now = Date.now();
    const id = input.id || uid('per');
    const perms: ToolPermissions = { ...DEFAULT_TOOL_PERMISSIONS, ...(input.toolPermissions || {}), destructive: 'ask' };
    await this.sql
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
    return (await this.getPersona(id))!;
  }

  async updatePersona(id: string, patch: Partial<PersonaInput>): Promise<PersonaPublic | null> {
    const row = await this.getPersonaRow(id);
    if (!row) return null;
    const cur = toPersonaPublic(row);
    const perms: ToolPermissions = {
      ...cur.toolPermissions,
      ...(patch.toolPermissions || {}),
      destructive: 'ask',
    };
    await this.sql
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
    return await this.getPersona(id);
  }

  async deletePersona(id: string): Promise<boolean> {
    const result = await this.sql.prepare('DELETE FROM personas WHERE id = ? AND is_builtin = 0').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Skills
  // -------------------------------------------------------------------------

  async listSkillRows(): Promise<SkillRow[]> {
    return await this.sql.prepare('SELECT * FROM skills ORDER BY created_at ASC').all() as unknown as SkillRow[];
  }

  async getSkillRowBySlug(slug: string): Promise<SkillRow | null> {
    return (await this.sql.prepare('SELECT * FROM skills WHERE slug = ?').get(slug) as unknown as SkillRow) || null;
  }

  async getSkillRow(id: string): Promise<SkillRow | null> {
    return (await this.sql.prepare('SELECT * FROM skills WHERE id = ?').get(id) as unknown as SkillRow) || null;
  }

  async createSkill(input: {
    id?: string;
    slug: string;
    name: string;
    description: string;
    version: string;
    instructions: string;
    enabled?: boolean;
    source: string;
    dirPath: string;
  }): Promise<SkillRow> {
    const now = Date.now();
    const id = input.id || uid('skl');
    await this.sql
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
    return (await this.getSkillRow(id))!;
  }

  async updateSkill(
    id: string,
    patch: { name?: string; description?: string; version?: string; instructions?: string; enabled?: boolean; source?: string },
  ): Promise<SkillRow | null> {
    const cur = await this.getSkillRow(id);
    if (!cur) return null;
    await this.sql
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

  async deleteSkill(id: string): Promise<boolean> {
    const result = await this.sql.prepare('DELETE FROM skills WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // Settings & cache
  // -------------------------------------------------------------------------

  async getSetting(key: string): Promise<string | null> {
    const row = await this.sql.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
    return row ? String(row.value) : null;
  }

  async setSetting(key: string, value: string | null): Promise<void> {
    if (value === null) {
      await this.sql.prepare('DELETE FROM settings WHERE key = ?').run(key);
    } else {
      await this.sql
        .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value);
    }
  }

  async getCache(key: string, now: number = Date.now()): Promise<string | null> {
    const row = await this.sql.prepare('SELECT response, expires_at FROM response_cache WHERE key = ?').get(key) as any;
    if (!row) return null;
    if (Number(row.expires_at) <= now) {
      await this.sql.prepare('DELETE FROM response_cache WHERE key = ?').run(key);
      return null;
    }
    await this.sql.prepare('UPDATE response_cache SET hits = hits + 1 WHERE key = ?').run(key);
    return String(row.response);
  }

  async setCache(key: string, response: string, ttlMs: number, now: number = Date.now()): Promise<void> {
    await this.sql
      .prepare(
        `INSERT INTO response_cache (key, response, created_at, expires_at, hits) VALUES (?, ?, ?, ?, 0)
         ON CONFLICT(key) DO UPDATE SET response = excluded.response, created_at = excluded.created_at, expires_at = excluded.expires_at, hits = 0`,
      )
      .run(key, response, now, now + ttlMs);
    // Bound the cache to the 500 most recently written entries.
    await this.sql.exec('DELETE FROM response_cache WHERE key NOT IN (SELECT key FROM response_cache ORDER BY created_at DESC LIMIT 500)');
  }

  async clearCache(): Promise<void> {
    await this.sql.exec('DELETE FROM response_cache');
  }

  async getCacheStats(now: number = Date.now()): Promise<{ entries: number; hits: number; enabled: boolean }> {
    await this.sql.prepare('DELETE FROM response_cache WHERE expires_at <= ?').run(now);
    const row = await this.sql.prepare('SELECT COUNT(*) AS entries, COALESCE(SUM(hits),0) AS hits FROM response_cache').get() as any;
    return {
      entries: Number(row?.entries || 0),
      hits: Number(row?.hits || 0),
      enabled: (await this.getSetting('cache_enabled')) !== 'false',
    };
  }

  /** Epoch-millisecond columns must be BIGINT on Postgres. */
  private async ensureBigIntTimestamps(): Promise<void> {
    if (this.dialect !== 'postgres') return;
    const targets: Array<[string, string]> = [
      ['users', 'created_at'],
      ['users', 'updated_at'],
      ['invites', 'created_at'],
      ['invites', 'expires_at'],
      ['invites', 'used_at'],
      ['auth_sessions', 'created_at'],
      ['auth_sessions', 'expires_at'],
      ['auth_sessions', 'last_seen'],
    ];
    for (const [table, column] of targets) {
      try {
        await this.sql.exec(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE BIGINT`);
      } catch {
        /* table not created yet, or already BIGINT */
      }
    }
  }

  /**
   * The owner asked for Gemini's filters off on his own account, so the switch
   * starts on there and stays off everywhere else (a missing row reads as off).
   * Written once: an explicit "off" from him is never overwritten.
   */
  private async seedGeminiFiltersForOwner(): Promise<void> {
    try {
      await this.sql
        .prepare(
          `INSERT INTO user_settings (user_id, key, value)
           SELECT id, 'gemini_filters_off', 'true' FROM users
           WHERE is_owner = 1
             AND NOT EXISTS (SELECT 1 FROM user_settings s WHERE s.user_id = users.id AND s.key = 'gemini_filters_off')`,
        )
        .run();
    } catch {
      /* older store without users, or the row already exists */
    }
  }

  /** Adds owner_id to stores created before accounts existed. */
  private async ensureSharedColumn(): Promise<void> {
    // A shared provider is visible to every account and carries no key. The
    // column is added here so an existing install gains it on the next boot.
    for (const statement of [
      'ALTER TABLE providers ADD COLUMN shared INTEGER NOT NULL DEFAULT 0',
      // Request headers a gateway wants (User-Agent, attribution) arrived after
      // the first install, so an existing providers table gains the column here.
      "ALTER TABLE providers ADD COLUMN headers_json TEXT NOT NULL DEFAULT '{}'",
    ]) {
      try {
        if (this.dialect === 'postgres') {
          await this.sql.exec(statement.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS'));
        } else {
          await this.sql.exec(statement);
        }
      } catch {
        /* column already present */
      }
    }
  }

  private async ensureOwnershipColumns(): Promise<void> {    const tables = ['projects', 'sessions', 'providers'];
    for (const table of tables) {
      if (this.dialect === 'postgres') {
        await this.sql.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS owner_id TEXT`);
        continue;
      }
      try {
        await this.sql.exec(`ALTER TABLE ${table} ADD COLUMN owner_id TEXT`);
      } catch {
        /* column already present */
      }
    }
  }

  /**
   * An agent's chat is a session it owns. Stores created before agents had a
   * conversation get the column here.
   */
  private async ensureAgentColumns(): Promise<void> {
    try {
      if (this.dialect === 'postgres') {
        await this.sql.exec('ALTER TABLE agents ADD COLUMN IF NOT EXISTS session_id TEXT');
        await this.sql.exec('ALTER TABLE agents ADD COLUMN IF NOT EXISTS daily_token_cap INTEGER NOT NULL DEFAULT 0');
      } else {
        await this.sql.exec('ALTER TABLE agents ADD COLUMN session_id TEXT');
        await this.sql.exec('ALTER TABLE agents ADD COLUMN daily_token_cap INTEGER NOT NULL DEFAULT 0');
      }
    } catch {
      /* column already present */
    }
  }

  /**
   * Sub-agent sessions are real sessions (they run through the same runner, and
   * their spend stays in the usage ledger) but they are not chats the user
   * started, so the sidebar leaves them out.
   */
  private async ensureSubAgentColumns(): Promise<void> {
    for (const statement of [
      'ALTER TABLE sessions ADD COLUMN sub_agent INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE sessions ADD COLUMN parent_session_id TEXT',
      'ALTER TABLE auth_sessions ADD COLUMN source TEXT',
      'ALTER TABLE auth_sessions ADD COLUMN device_id TEXT',
    ]) {
      try {
        if (this.dialect === 'postgres') {
          await this.sql.exec(statement.replace('ADD COLUMN', 'ADD COLUMN IF NOT EXISTS'));
        } else {
          await this.sql.exec(statement);
        }
      } catch {
        /* column already present */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------

  async countUsers(): Promise<number> {
    const row = await this.sql.prepare('SELECT COUNT(*) AS c FROM users').get();
    return Number((row as any)?.c || 0);
  }

  async createUser(input: { email: string; name: string; passwordHash: string; isOwner?: boolean }): Promise<UserRow> {
    const now = Date.now();
    const id = uid('usr');
    await this.sql
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, is_owner, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.email.toLowerCase(), input.name, input.passwordHash, input.isOwner ? 1 : 0, now, now);
    return (await this.getUserById(id))!;
  }

  async getUserById(id: string): Promise<UserRow | null> {
    return ((await this.sql.prepare('SELECT * FROM users WHERE id = ?').get(id)) as UserRow) || null;
  }

  async getUserByEmail(email: string): Promise<UserRow | null> {
    return ((await this.sql.prepare('SELECT * FROM users WHERE lower(email) = ?').get(String(email || '').trim().toLowerCase())) as UserRow) || null;
  }

  async listUsers(): Promise<UserRow[]> {
    return (await this.sql.prepare('SELECT * FROM users ORDER BY created_at ASC').all()) as unknown as UserRow[];
  }

  /** Deletes an account together with every row it owns. */
  async deleteUser(id: string): Promise<boolean> {
    const user = await this.getUserById(id);
    if (!user) return false;
    await this.sql.prepare('DELETE FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE owner_id = ?)').run(id);
    await this.sql.prepare('DELETE FROM events WHERE session_id IN (SELECT id FROM sessions WHERE owner_id = ?)').run(id);
    await this.sql.prepare('DELETE FROM sessions WHERE owner_id = ?').run(id);
    await this.sql.prepare('DELETE FROM projects WHERE owner_id = ?').run(id);
    await this.sql.prepare('DELETE FROM providers WHERE owner_id = ?').run(id);
    await this.sql.prepare('DELETE FROM user_settings WHERE user_id = ?').run(id);
    await this.sql.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
    await this.sql.prepare('DELETE FROM users WHERE id = ?').run(id);
    return true;
  }

  /** Hands every pre-accounts row to the first real account. */
  async claimUnownedData(userId: string): Promise<void> {
    for (const table of ['projects', 'sessions', 'providers']) {
      await this.sql.prepare(`UPDATE ${table} SET owner_id = ? WHERE owner_id IS NULL`).run(userId);
    }
  }

  async createInvite(input: { code: string; note?: string; createdBy?: string | null; expiresAt?: number | null }): Promise<InviteRow> {
    await this.sql
      .prepare('INSERT INTO invites (code, note, created_by, created_at, expires_at, used_by, used_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)')
      .run(input.code, input.note || '', input.createdBy || null, Date.now(), input.expiresAt ?? null);
    return (await this.getInvite(input.code))!;
  }

  async getInvite(code: string): Promise<InviteRow | null> {
    return ((await this.sql.prepare('SELECT * FROM invites WHERE code = ?').get(String(code || '').trim().toUpperCase())) as InviteRow) || null;
  }

  async listInvites(): Promise<InviteRow[]> {
    return (await this.sql.prepare('SELECT * FROM invites ORDER BY created_at DESC LIMIT 200').all()) as unknown as InviteRow[];
  }

  async markInviteUsed(code: string, userId: string): Promise<boolean> {
    const result = await this.sql
      .prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL')
      .run(userId, Date.now(), String(code || '').trim().toUpperCase());
    return Number(result.changes) > 0;
  }

  async deleteInvite(code: string): Promise<boolean> {
    const result = await this.sql.prepare('DELETE FROM invites WHERE code = ?').run(String(code || '').trim().toUpperCase());
    return Number(result.changes) > 0;
  }

  // ---- Free-tier daily counters -------------------------------------------
  // One row per account per UTC day. `local` stands for a single-user install
  // running on the legacy access code, where there is no account to count.

  async getFreeTierUsed(userId: string, day: string): Promise<number> {
    const row = (await this.sql
      .prepare('SELECT used FROM free_tier_usage WHERE user_id = ? AND day = ?')
      .get(userId, day)) as { used?: number } | null;
    return Number(row?.used || 0);
  }

  async addFreeTierReply(userId: string, day: string): Promise<void> {
    await this.sql
      .prepare(
        `INSERT INTO free_tier_usage (user_id, day, used) VALUES (?, ?, 1)
         ON CONFLICT(user_id, day) DO UPDATE SET used = free_tier_usage.used + 1`,
      )
      .run(userId, day);
  }

  /** Replies the whole server has spent on the free endpoint for one UTC day. */
  async getFreeTierDayTotal(day: string): Promise<number> {
    const row = (await this.sql
      .prepare('SELECT COALESCE(SUM(used), 0) AS total FROM free_tier_usage WHERE day = ?')
      .get(day)) as { total?: number } | null;
    return Number(row?.total || 0);
  }

  // ---- Studio free provider daily counters --------------------------------
  // One row per account per UTC day, for the provider the server holds the key
  // for. `local` stands for a single-user install with no account on the
  // session.

  async getStudioFreeUsed(userId: string, day: string): Promise<number> {
    const row = (await this.sql
      .prepare('SELECT used FROM studio_free_usage WHERE user_id = ? AND day = ?')
      .get(userId, day)) as { used?: number } | null;
    return Number(row?.used || 0);
  }

  async addStudioFreeReply(userId: string, day: string): Promise<void> {
    await this.sql
      .prepare(
        `INSERT INTO studio_free_usage (user_id, day, used) VALUES (?, ?, 1)
         ON CONFLICT(user_id, day) DO UPDATE SET used = studio_free_usage.used + 1`,
      )
      .run(userId, day);
  }

  /** Replies the whole server has spent on the studio free provider today. */
  async getStudioFreeDayTotal(day: string): Promise<number> {
    const row = (await this.sql
      .prepare('SELECT COALESCE(SUM(used), 0) AS total FROM studio_free_usage WHERE day = ?')
      .get(day)) as { total?: number } | null;
    return Number(row?.total || 0);
  }

  async getUserSetting(userId: string, key: string): Promise<string | null> {
    const row = (await this.sql.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, key)) as any;
    return row ? String(row.value) : null;
  }

  async setUserSetting(userId: string, key: string, value: string | null): Promise<void> {
    if (value === null) {
      await this.sql.prepare('DELETE FROM user_settings WHERE user_id = ? AND key = ?').run(userId, key);
      return;
    }
    await this.sql
      .prepare('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value')
      .run(userId, key, value);
  }

  async createAuthSession(input: {
    tokenHash: string;
    userId: string;
    expiresAt: number;
    /** 'password' for the sign-in form, 'device' for a paired phone. */
    source?: string;
    deviceId?: string;
  }): Promise<void> {
    const now = Date.now();
    await this.sql
      .prepare(
        'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen, source, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(input.tokenHash, input.userId, now, input.expiresAt, now, input.source || 'password', input.deviceId || null);
  }

  async getAuthSession(tokenHash: string): Promise<AuthSessionRow | null> {
    return ((await this.sql.prepare('SELECT * FROM auth_sessions WHERE token_hash = ?').get(tokenHash)) as AuthSessionRow) || null;
  }

  async touchAuthSession(tokenHash: string, now: number = Date.now()): Promise<void> {
    await this.sql.prepare('UPDATE auth_sessions SET last_seen = ? WHERE token_hash = ?').run(now, tokenHash);
  }

  async savePushSubscription(input: { endpoint: string; p256dh: string; auth: string; userId: string | null }): Promise<void> {
    const now = Date.now();
    await this.sql
      .prepare(
        `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at, last_seen)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id = excluded.user_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           last_seen = excluded.last_seen`,
      )
      .run(input.endpoint, input.userId, input.p256dh, input.auth, now, now);
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    await this.sql.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  async listPushSubscriptions(userId: string | null): Promise<PushSubscriptionRow[]> {
    const rows = userId
      ? await this.sql.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId)
      : await this.sql.prepare('SELECT * FROM push_subscriptions WHERE user_id IS NULL').all();
    return (rows || []) as PushSubscriptionRow[];
  }

  /** Slides a session's expiry forward (see AuthService.resolve). */
  async extendAuthSession(tokenHash: string, expiresAt: number, lastSeen: number = Date.now()): Promise<void> {
    await this.sql
      .prepare('UPDATE auth_sessions SET expires_at = ?, last_seen = ? WHERE token_hash = ?')
      .run(expiresAt, lastSeen, tokenHash);
  }

  async deleteAuthSession(tokenHash: string): Promise<void> {
    await this.sql.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash);
  }

  /**
   * Drop the sessions a phone minted from its device token.
   *
   * Called when that device is revoked: un-pairing a phone has to take the
   * account access it was given with it, or revoking would only half work.
   */
  async deleteAuthSessionsForDevice(deviceId: string): Promise<void> {
    await this.sql.prepare('DELETE FROM auth_sessions WHERE device_id = ?').run(deviceId);
  }

  async deleteExpiredAuthSessions(now: number = Date.now()): Promise<void> {
    await this.sql.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
  }

  /** Replaces an account's password hash. Callers own the hashing. */
  async setUserPassword(userId: string, passwordHash: string, now: number = Date.now()): Promise<void> {
    await this.sql.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, now, userId);
  }

  /** Drops every session of one account, so a password change signs devices out. */
  async deleteAuthSessionsForUser(userId: string): Promise<void> {
    await this.sql.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId);
  }

  // -------------------------------------------------------------------------
  // Rendered films
  // -------------------------------------------------------------------------

  /**
   * Keeps a finished film's bytes in the database.
   *
   * The copy on disk is the fast path while the process lives, but the hosted
   * instance has an ephemeral filesystem: without this row a link sent to
   * somebody 404s after the next deploy. Base64 in a TEXT column rather than a
   * bytea/blob, because one DDL then works on both engines.
   */
  async saveVideo(job: Record<string, unknown> & { id: string; createdAt?: number }, data: Buffer): Promise<void> {
    const now = Number(job.createdAt || Date.now());
    await this.sql.prepare('DELETE FROM videos WHERE id = ?').run(job.id);
    await this.sql
      .prepare('INSERT INTO videos (id, job_json, data_b64, created_at) VALUES (?, ?, ?, ?)')
      .run(job.id, JSON.stringify(job), data.toString('base64'), now);
  }

  /** The films the store remembers, newest first. */
  async listStoredVideos(limit = 40): Promise<Array<Record<string, any>>> {
    const rows = (await this.sql
      .prepare('SELECT job_json FROM videos ORDER BY created_at DESC LIMIT ?')
      .all(limit)) as unknown as Array<{ job_json: string }>;
    const jobs: Array<Record<string, any>> = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.job_json);
        if (parsed?.id) jobs.push(parsed);
      } catch {
        /* a row that will not parse is not worth failing the list over */
      }
    }
    return jobs;
  }

  /** Whether the durable copy exists, without reading the bytes back. */
  async hasStoredVideo(id: string): Promise<boolean> {
    const row = (await this.sql.prepare('SELECT 1 AS present FROM videos WHERE id = ?').get(id)) as { present?: number } | null;
    return Boolean(row?.present);
  }

  async readStoredVideo(id: string): Promise<Buffer | null> {
    const row = (await this.sql.prepare('SELECT data_b64 FROM videos WHERE id = ?').get(id)) as { data_b64?: string } | null;
    if (!row?.data_b64) return null;
    return Buffer.from(row.data_b64, 'base64');
  }

  async deleteStoredVideo(id: string): Promise<void> {
    await this.sql.prepare('DELETE FROM videos WHERE id = ?').run(id);
  }

  // -------------------------------------------------------------------------
  // Backups and export
  // -------------------------------------------------------------------------

  /** One table's rows, for a logical backup. Table names are checked, never interpolated blind. */
  async dumpTable(table: string): Promise<Record<string, unknown>[]> {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) return [];
    return (await this.sql.prepare(`SELECT * FROM ${table}`).all()) as unknown as Record<string, unknown>[];
  }

  /** The columns a table actually has here, so a restore from another build fits. */
  async columnsOf(table: string): Promise<string[]> {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) return [];
    const rows = (this.dialect === 'postgres'
      ? await this.sql
          .prepare(
            `SELECT column_name AS name FROM information_schema.columns
             WHERE table_name = ? AND table_schema = current_schema()`,
          )
          .all(table)
      : await this.sql.prepare(`SELECT name FROM pragma_table_info('${table}')`).all()) as unknown as Array<{ name: string }>;
    return rows.map((row) => String(row.name));
  }

  /** Replace one table's contents with the rows from a backup, in one transaction. */
  async replaceTable(table: string, rows: Record<string, unknown>[]): Promise<void> {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) return;
    // A backup from a newer or older build can carry columns this one lacks (or
    // miss ones it has): insert the intersection and let defaults fill the rest.
    const existing = new Set(await this.columnsOf(table));
    await this.sql.prepare(`DELETE FROM ${table}`).run();
    for (const row of rows) {
      const columns = Object.keys(row).filter((key) => /^[a-z_][a-z0-9_]*$/.test(key) && existing.has(key));
      if (!columns.length) continue;
      const placeholders = columns.map(() => '?').join(', ');
      await this.sql
        .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
        .run(...columns.map((key) => row[key] as never));
    }
  }

  /** Every setting of one account, for its own export. */
  async listUserSettings(userId: string): Promise<Array<{ key: string; value: string }>> {
    const rows = (await this.sql
      .prepare('SELECT key, value FROM user_settings WHERE user_id = ? ORDER BY key ASC')
      .all(userId)) as unknown as Array<{ key: string; value: string }>;
    return rows.map((row) => ({ key: row.key, value: row.value }));
  }
}

export { DEFAULT_PROJECT_ID };
