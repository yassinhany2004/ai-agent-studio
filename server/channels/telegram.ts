/**
 * The Telegram channel.
 *
 * An agent is a worker with an identity, not a page. This module gives it a
 * second door. A Telegram message lands on the same agent id, and therefore on
 * the same conversation, the same memory and the same workspace as the web
 * chat: one agent, two doors, one thread. Nothing is copied between them, so
 * there is nothing to keep in sync.
 *
 * Two rules hold this together:
 * - The bot token lives in the environment and never in the database, an
 *   endpoint body or a log line. With no token the channel does not exist.
 * - The webhook is the only unauthenticated entry, and it authenticates with
 *   the secret in its path. Everything it does afterwards goes through the same
 *   agent services the web chat uses, so a locked account, a running agent and a
 *   missing model behave exactly as they do in the browser.
 */
import crypto from 'node:crypto';
import { estimateMessageTokens } from '../../shared/tokens';
import type { AppConfig } from '../config';

export interface TelegramDeps {
  config: AppConfig;
  db: any;
  agents: any;
  agentChat: any;
  runner: any;
  bus: any;
  providers: any;
  /** The per-session inbox: a message sent mid-run waits there instead of being lost. */
  inbox?: any;
  resolveDefaultModelForPersona: (
    persona: any,
    ownerId?: string | null,
  ) => Promise<{ providerId: string; modelId: string } | null>;
}

export interface ChannelRow {
  id: string;
  agent_id: string;
  owner_id: string;
  channel: string;
  external_id: string;
  link_code: string | null;
  linked_at: number | null;
  created_at: number;
}

/** Telegram rejects a message over 4096 characters; stay under it with room. */
const MAX_TEXT = 3800;
const API = 'https://api.telegram.org';

function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_TEXT) {
    let cut = rest.lastIndexOf('\n', MAX_TEXT);
    if (cut < MAX_TEXT / 2) cut = MAX_TEXT;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) out.push(rest);
  return out;
}

export class TelegramChannel {
  private readonly deps: TelegramDeps;
  /** sessionId -> the chat its replies go to. A cache over the database, not state. */
  private readonly routes = new Map<string, { chatId: string; agentId: string }>();
  private started = false;

  constructor(deps: TelegramDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return !!this.deps.config.telegram?.token;
  }

  /**
   * Watches every run. An agent's reply is the same event the web chat renders,
   * so the channel does not need its own copy of the conversation: it forwards
   * what the run already produced, and only for agents a chat is linked to.
   */
  start(): void {
    if (this.started || !this.enabled) return;
    this.started = true;
    this.deps.bus.onAny((event: any) => {
      void this.onEvent(event).catch(() => undefined);
    });
  }

  private async onEvent(event: any): Promise<void> {
    if (!this.enabled || !event?.sessionId) return;
    const route = await this.routeFor(event.sessionId);
    if (!route) return;
    if (event.type === 'assistant_message') {
      const text = String(event.data?.content ?? '').trim();
      if (text) await this.send(route.chatId, text);
      return;
    }
    if (event.type === 'approval_request') {
      const approvalId = String(event.data?.approvalId ?? '');
      if (!approvalId) return;
      const title = String(event.data?.title || event.data?.tool || 'An action needs your approval');
      const summary = String(event.data?.summary || '').slice(0, 700);
      await this.send(route.chatId, `${title}${summary ? `\n\n${summary}` : ''}`, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Approve', callback_data: `apr:${approvalId}` },
              { text: 'Deny', callback_data: `den:${approvalId}` },
            ],
          ],
        },
      });
    }
  }

  /** Which chat a session belongs to, or null when nothing is linked to it. */
  private async routeFor(sessionId: string): Promise<{ chatId: string; agentId: string } | null> {
    const cached = this.routes.get(sessionId);
    if (cached) return cached;
    const row = (await this.deps.db.sql
      .prepare(
        `SELECT c.agent_id AS agent_id, c.external_id AS external_id
           FROM agent_channels c JOIN agents a ON a.id = c.agent_id
          WHERE a.session_id = ? AND c.channel = 'telegram' AND c.external_id <> ''
          LIMIT 1`,
      )
      .get(sessionId)) as { agent_id?: string; external_id?: string } | undefined;
    if (!row?.agent_id || !row.external_id) return null;
    const route = { chatId: String(row.external_id), agentId: String(row.agent_id) };
    this.routes.set(sessionId, route);
    return route;
  }

  // ---- Bot API -------------------------------------------------------------

  private async call(method: string, body: Record<string, any>): Promise<any> {
    const token = this.deps.config.telegram?.token;
    if (!token) return null;
    const res = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok || !json?.ok) {
      // The description carries Telegram's reason; the token must never be echoed.
      throw new Error(`telegram ${method}: ${json?.description || res.status}`);
    }
    return json.result;
  }

  async send(chatId: string | number, text: string, extra: Record<string, any> = {}): Promise<void> {
    for (const part of chunks(text)) {
      await this.call('sendMessage', { chat_id: chatId, text: part, disable_web_page_preview: true, ...extra });
    }
  }

  // ---- Updates -------------------------------------------------------------

  async handleUpdate(update: any): Promise<void> {
    if (!this.enabled || !update) return;
    const message = update.message || update.edited_message;
    if (message?.text) {
      await this.onMessage(message);
      return;
    }
    if (update.callback_query?.data) {
      await this.onCallback(update.callback_query);
    }
  }

  private async onMessage(message: any): Promise<void> {
    const chatId = String(message.chat?.id ?? '');
    if (!chatId) return;
    const text = String(message.text ?? '').trim();
    const start = /^\/start(?:\s+(\S+))?/i.exec(text);
    if (start) {
      const code = (start[1] || '').trim();
      if (!code) {
        await this.send(chatId, 'Open AI Agent Studio, choose an agent, and send the code it shows here.');
        return;
      }
      await this.link(chatId, code);
      return;
    }
    if (/^\/(stop|unlink)\b/i.test(text)) {
      await this.unlinkChat(chatId);
      return;
    }
    await this.forward(chatId, text);
  }

  /** Turns a message from Telegram into a message on the agent's own session. */
  private async forward(chatId: string, text: string): Promise<void> {
    if (!text) return;
    const link = (await this.deps.db.sql
      .prepare(
        "SELECT * FROM agent_channels WHERE channel = 'telegram' AND external_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(chatId)) as ChannelRow | undefined;
    if (!link) {
      await this.send(chatId, 'This chat is not linked to an agent yet. Open AI Agent Studio, choose an agent, and send the code it shows here.');
      return;
    }
    const ownerId = link.owner_id;
    const agentId = link.agent_id;
    try {
      const sessionId = await this.deps.agentChat.ensureSession(ownerId, agentId);
      if (this.deps.runner.isRunning(sessionId)) {
        // The user's words are never dropped because the timing was unlucky: the
        // message waits its turn and starts when the current run finishes.
        const queued = await this.deps.inbox?.enqueue(sessionId, ownerId, text);
        await this.send(
          chatId,
          queued
            ? 'Queued. I will answer here as soon as the current run finishes.'
            : 'Still working on the previous message. I will answer here when it is done.',
        );
        return;
      }
      const session = await this.deps.db.getSession(sessionId, ownerId);
      if (!session) {
        await this.send(chatId, 'The agent has no conversation on this account yet.');
        return;
      }
      let providerId = session.providerId;
      let modelId = session.modelId;
      let usable = false;
      if (providerId && modelId) {
        try {
          await this.deps.providers.resolveModelForRun(providerId, modelId, ownerId);
          usable = true;
        } catch {
          usable = false;
        }
      }
      if (!usable) {
        const persona = session.personaId ? await this.deps.db.getPersona(session.personaId) : null;
        const def = await this.deps.resolveDefaultModelForPersona(persona, ownerId);
        if (!def) {
          await this.send(chatId, 'No AI model is configured for this account. Add a provider in Settings first.');
          return;
        }
        await this.deps.db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }
      const body = text.slice(0, 20_000);
      const stored = await this.deps.db.addMessage({
        sessionId,
        role: 'user',
        content: body,
        attachments: [],
        tokensEst: estimateMessageTokens({ role: 'user', content: body, attachments: [] }),
      });
      await this.deps.bus.emit(sessionId, 'user_message', {
        messageId: stored.id,
        content: body,
        attachments: [],
        model: { providerId, modelId },
        via: 'telegram',
      });
      await this.deps.runner.startRun(sessionId, {});
      await this.deps.agents.startRun(ownerId, agentId, body.slice(0, 120), sessionId);
    } catch (err) {
      await this.send(chatId, `Could not reach the agent: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 500));
    }
  }

  private async onCallback(query: any): Promise<void> {
    const chatId = String(query.message?.chat?.id ?? '');
    const data = String(query.data ?? '');
    const match = /^(apr|den):(.+)$/.exec(data);
    if (!chatId || !match) {
      await this.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => undefined);
      return;
    }
    const approved = match[1] === 'apr';
    const approvalId = match[2];
    try {
      const link = (await this.deps.db.sql
        .prepare(
          "SELECT * FROM agent_channels WHERE channel = 'telegram' AND external_id = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(chatId)) as ChannelRow | undefined;
      if (!link) {
        await this.call('answerCallbackQuery', { callback_query_id: query.id, text: 'This chat is not linked to an agent.' });
        return;
      }
      const sessionId = await this.deps.agentChat.ensureSession(link.owner_id, link.agent_id);
      const resolved = this.deps.runner.resolveApproval(sessionId, approvalId, { approved, remember: false });
      await this.deps.agents.addMemory(
        link.owner_id,
        link.agent_id,
        'audit',
        `Approval ${approved ? 'given' : 'refused'} from Telegram for ${approvalId}`,
      );
      await this.call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: resolved ? (approved ? 'Approved' : 'Denied') : 'That approval is no longer pending.',
      });
      if (query.message?.message_id) {
        await this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: query.message.message_id }).catch(() => undefined);
      }
    } catch (err) {
      await this.call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: `Failed: ${err instanceof Error ? err.message : 'unknown error'}`.slice(0, 180),
      }).catch(() => undefined);
    }
  }

  // ---- Linking -------------------------------------------------------------

  /** A short code the account shows in the app and sends to the bot once. */
  async createLink(ownerId: string, agentId: string): Promise<{ code: string }> {
    await this.deps.agents.get(ownerId, agentId);
    await this.deps.db.sql
      .prepare("DELETE FROM agent_channels WHERE agent_id = ? AND owner_id = ? AND channel = 'telegram' AND external_id = ''")
      .run(agentId, ownerId);
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    await this.deps.db.sql
      .prepare(
        `INSERT INTO agent_channels (id, agent_id, owner_id, channel, external_id, link_code, linked_at, created_at)
         VALUES (?, ?, ?, 'telegram', '', ?, NULL, ?)`,
      )
      .run(`chn_${crypto.randomBytes(8).toString('hex')}`, agentId, ownerId, code, Date.now());
    return { code };
  }

  private async link(chatId: string, code: string): Promise<void> {
    const row = (await this.deps.db.sql
      .prepare("SELECT * FROM agent_channels WHERE channel = 'telegram' AND link_code = ? AND external_id = '' LIMIT 1")
      .get(code.toUpperCase())) as ChannelRow | undefined;
    if (!row) {
      await this.send(chatId, 'That code is not valid any more. Open AI Agent Studio and show a fresh one.');
      return;
    }
    // One chat, one agent: a chat that moves to another agent stops answering
    // for the old one.
    await this.deps.db.sql
      .prepare("DELETE FROM agent_channels WHERE channel = 'telegram' AND external_id = ? AND id <> ?")
      .run(chatId, row.id);
    await this.deps.db.sql
      .prepare("UPDATE agent_channels SET external_id = ?, link_code = NULL, linked_at = ? WHERE id = ?")
      .run(chatId, Date.now(), row.id);
    this.routes.clear();
    const agent = await this.deps.agents.get(row.owner_id, row.agent_id).catch(() => null);
    await this.send(
      chatId,
      `${agent?.name ? `${agent.name} is` : 'This chat is'} linked. Send a message and it lands in the same conversation you see in the app. /stop to unlink.`,
    );
  }

  private async unlinkChat(chatId: string): Promise<void> {
    await this.deps.db.sql.prepare("DELETE FROM agent_channels WHERE channel = 'telegram' AND external_id = ?").run(chatId);
    this.routes.clear();
    await this.send(chatId, 'Unlinked. This chat no longer reaches any agent.');
  }

  async links(ownerId: string, agentId: string): Promise<Array<{ id: string; linkedAt: number | null; chatId: string }>> {
    const rows = (await this.deps.db.sql
      .prepare("SELECT * FROM agent_channels WHERE owner_id = ? AND agent_id = ? AND channel = 'telegram' ORDER BY created_at ASC")
      .all(ownerId, agentId)) as unknown as ChannelRow[];
    return rows.map((row) => ({ id: row.id, linkedAt: row.linked_at, chatId: row.external_id }));
  }

  async remove(ownerId: string, agentId: string, channelId: string): Promise<void> {
    await this.deps.db.sql
      .prepare('DELETE FROM agent_channels WHERE id = ? AND owner_id = ? AND agent_id = ?')
      .run(channelId, ownerId, agentId);
    this.routes.clear();
  }
}
