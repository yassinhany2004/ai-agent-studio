import crypto from 'node:crypto';
import type { AgentMode, LiveEvent, LiveEventType, SessionPublic, StoredMessage } from '../shared/types';
import { DEFAULT_TOKEN_BUDGET } from './config';

/**
 * Private chats live here and nowhere else.
 *
 * A private chat is a real session to the runner - it has an id, a model, a
 * workspace and a message list - but every one of those things is held in this
 * process's memory. Nothing about its content is written to SQLite or Postgres:
 * no message row, no event row, no title, no memory block. When the process
 * restarts, the chat is gone, and there is nothing to delete because there was
 * never anything on disk.
 *
 * The trade is deliberate and the UI says it: a private chat cannot be searched,
 * exported or reopened later, and a reload of the page drops it.
 */

export interface PrivateSessionRow {
  id: string;
  owner_id: string | null;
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
  sub_agent: number;
  parent_session_id: string | null;
  private: number;
  created_at: number;
  updated_at: number;
}

interface PrivateSession {
  row: PrivateSessionRow;
  messages: StoredMessage[];
  events: LiveEvent[];
  eventSeq: number;
  messageSeq: number;
}

export interface PrivateCreateInput {
  ownerId?: string | null;
  projectId: string;
  title?: string;
  mode?: AgentMode;
  personaId?: string;
  providerId?: string | null;
  modelId?: string | null;
  workspaceDir: string;
  tokenBudget?: number;
}

export class PrivateStore {
  private readonly sessions = new Map<string, PrivateSession>();

  create(input: PrivateCreateInput): PrivateSessionRow {
    const now = Date.now();
    const id = `ses_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const row: PrivateSessionRow = {
      id,
      owner_id: input.ownerId ?? null,
      project_id: input.projectId,
      title: input.title || '',
      mode: input.mode || 'build',
      persona_id: input.personaId || 'builtin-general-en',
      provider_id: input.providerId ?? null,
      model_id: input.modelId ?? null,
      workspace_dir: input.workspaceDir,
      device_id: null,
      token_budget: input.tokenBudget && input.tokenBudget > 0 ? Math.round(input.tokenBudget) : DEFAULT_TOKEN_BUDGET,
      memory: '',
      compacted_count: 0,
      permissions_override: '{}',
      sub_agent: 0,
      parent_session_id: null,
      private: 1,
      created_at: now,
      updated_at: now,
    };
    this.sessions.set(id, { row, messages: [], events: [], eventSeq: 0, messageSeq: 0 });
    return row;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  getRow(id: string): PrivateSessionRow | null {
    return this.sessions.get(id)?.row ?? null;
  }

  listRows(ownerId?: string | null): PrivateSessionRow[] {
    const rows: PrivateSessionRow[] = [];
    for (const session of this.sessions.values()) {
      if (!ownerId || session.row.owner_id === ownerId || session.row.owner_id === null) rows.push(session.row);
    }
    return rows.sort((a, b) => b.updated_at - a.updated_at);
  }

  updateRow(id: string, patch: Partial<PrivateSessionRow>): PrivateSessionRow | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.row = { ...session.row, ...patch, updated_at: patch.updated_at ?? Date.now() };
    return session.row;
  }

  delete(id: string): boolean {
    return this.sessions.delete(id);
  }

  addMessage(input: {
    sessionId: string;
    role: StoredMessage['role'];
    content?: string;
    attachments?: StoredMessage['attachments'];
    toolCalls?: StoredMessage['toolCalls'];
    toolCallId?: string;
    name?: string;
    tokensEst?: number;
    usage?: StoredMessage['usage'];
    meta?: Record<string, any>;
    createdAt?: number;
  }): StoredMessage {
    const session = this.sessions.get(input.sessionId);
    const createdAt = input.createdAt ?? Date.now();
    const message: StoredMessage = {
      id: ++this.tempSeq,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content || '',
      attachments: input.attachments || [],
      toolCalls: input.toolCalls,
      toolCallId: input.toolCallId,
      name: input.name,
      tokensEst: Math.max(0, Math.round(input.tokensEst || 0)),
      usage: input.usage ?? null,
      meta: input.meta || {},
      createdAt,
    };
    if (session) {
      session.messages.push(message);
      session.row.updated_at = createdAt;
    }
    return message;
  }

  getMessages(id: string): StoredMessage[] {
    return [...(this.sessions.get(id)?.messages ?? [])];
  }

  addEvent(sessionId: string, type: LiveEventType, data: Record<string, any>, ts: number = Date.now()): LiveEvent {
    const session = this.sessions.get(sessionId);
    const seq = session ? ++session.eventSeq : 0;
    const event: LiveEvent = { sessionId, seq, type, data, ts };
    if (session) {
      session.events.push(event);
      // A long private chat must not grow without bound: the last 500 events are
      // enough to re-attach a live panel, and the messages themselves are kept.
      if (session.events.length > 500) session.events.splice(0, session.events.length - 500);
    }
    return event;
  }

  getEvents(sessionId: string, afterSeq = 0, limit = 5000): LiveEvent[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return session.events.filter((e) => e.seq > afterSeq).slice(0, limit);
  }

  getLatestEvents(sessionId: string, limit = 5000): LiveEvent[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return session.events.slice(-limit);
  }

  /**
   * A public session object for the UI. Usage is reported as zero: a private
   * chat's spend still lands in the account ledger, but it is not attributed to
   * a session row that does not exist.
   */
  toPublic(row: PrivateSessionRow): SessionPublic {
    const session = this.sessions.get(row.id);
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      title: row.title,
      mode: row.mode,
      personaId: row.persona_id,
      providerId: row.provider_id,
      modelId: row.model_id,
      workspaceDir: row.workspace_dir,
      deviceId: null,
      tokenBudget: row.token_budget,
      memory: '',
      compactedCount: 0,
      permissionsOverride: {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, budget: row.token_budget, estimated: true } as any,
      messageCount: session?.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length ?? 0,
      isDefaultTitle: !row.title,
      private: true,
    };
  }

  /** Ids of private sessions for one owner, used by the purge-on-restart path. */
  ids(): string[] {
    return [...this.sessions.keys()];
  }

  private tempSeq = 0;
}
