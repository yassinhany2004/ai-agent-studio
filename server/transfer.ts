import type { Attachment, ChatMessage, LiveEvent, PersonaPublic, SessionPublic, StoredMessage, TokenUsage, ToolCall } from '../shared/types';
import { formatTokens } from '../shared/tokens';

export interface ExportedMessage {
  role: ChatMessage['role'];
  content: string;
  attachments?: Attachment[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  tokensEst?: number;
  usage?: TokenUsage | null;
  meta?: Record<string, any>;
  createdAt?: number;
}

export interface SessionExport {
  format: 'ai-agent-studio-session';
  version: 1;
  exportedAt: number;
  session: {
    title: string;
    mode: SessionPublic['mode'];
    personaId: string;
    providerId: string | null;
    modelId: string | null;
    tokenBudget: number;
    memory: string;
    compactedCount: number;
    permissionsOverride: SessionPublic['permissionsOverride'];
    createdAt: number;
    updatedAt: number;
  };
  messages: ExportedMessage[];
  events?: LiveEvent[];
}

export function buildSessionExport(
  session: SessionPublic,
  messages: StoredMessage[],
  opts: { includeEvents?: boolean; events?: LiveEvent[] } = {},
): SessionExport {
  const out: SessionExport = {
    format: 'ai-agent-studio-session',
    version: 1,
    exportedAt: Date.now(),
    session: {
      title: session.title,
      mode: session.mode,
      personaId: session.personaId,
      providerId: session.providerId,
      modelId: session.modelId,
      tokenBudget: session.tokenBudget,
      memory: session.memory,
      compactedCount: session.compactedCount,
      permissionsOverride: session.permissionsOverride,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    },
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content || '',
      ...(m.attachments && m.attachments.length ? { attachments: m.attachments } : {}),
      ...(m.toolCalls && m.toolCalls.length ? { toolCalls: m.toolCalls } : {}),
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      ...(m.name ? { name: m.name } : {}),
      ...(m.tokensEst ? { tokensEst: m.tokensEst } : {}),
      ...(m.usage ? { usage: m.usage } : {}),
      ...(m.meta && Object.keys(m.meta).length ? { meta: m.meta } : {}),
      createdAt: m.createdAt,
    })),
  };
  if (opts.includeEvents) out.events = opts.events || [];
  return out;
}

function describeAttachment(att: Attachment): string {
  if (att.type === 'image') return `_Image attachment: ${att.name} (${att.mime || 'image'}, omitted from Markdown export; use JSON export to preserve it)_`;
  const text = att.text || '';
  const fence = text.includes('```') ? '~~~~' : '```';
  return `_Attached file: ${att.name} (${att.mime || 'text/plain'})_\n\n${fence}text\n${text}\n${fence}`;
}

export function renderSessionMarkdown(
  session: SessionPublic,
  messages: StoredMessage[],
  meta: { personaName?: string; modelLabel?: string } = {},
): string {
  const title = session.title || 'Untitled chat';
  const lines: string[] = [];
  lines.push(`# ${title}`, '');
  lines.push(`- **Exported:** ${new Date().toISOString()}`);
  lines.push(`- **Mode:** ${session.mode}`);
  if (meta.personaName) lines.push(`- **Persona:** ${meta.personaName}`);
  if (meta.modelLabel) lines.push(`- **Model:** ${meta.modelLabel}`);
  if (session.usage) lines.push(`- **Tokens used:** ${formatTokens(session.usage.tokensUsed)}`);
  lines.push('', '---', '');

  for (const m of messages) {
    if (m.role === 'user') {
      lines.push('## User', '');
      const text = (m.content || '').trim();
      if (text) lines.push(text, '');
      for (const att of m.attachments || []) lines.push(describeAttachment(att), '');
    } else if (m.role === 'assistant') {
      const text = (m.content || '').trim();
      const calls = m.toolCalls || [];
      if (!text && calls.length === 0) continue;
      lines.push('## Assistant', '');
      if (text) lines.push(text, '');
      if (calls.length) {
        lines.push('_Tool calls:_', '');
        for (const c of calls) {
          const args = c.arguments && c.arguments !== '{}' ? c.arguments.replace(/\s+/g, ' ').slice(0, 400) : '';
          lines.push(`- \`${c.name}\`${args ? ` — \`${args.replace(/`/g, "'")}\`` : ''}`);
        }
        lines.push('');
      }
    } else if (m.role === 'tool') {
      const out = (m.content || '').trim();
      lines.push(`## Tool (${m.name || 'tool'})`, '');
      const fence = out.includes('```') ? '~~~~' : '```';
      lines.push(fence, out.slice(0, 8000), fence, '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Parses the Markdown transcript format produced by renderSessionMarkdown.
 * Only User and Assistant sections are restored; tool outputs are skipped
 * (they have no tool-call linkage after a round-trip). Code fences are
 * respected so headings inside code blocks are not treated as separators.
 */
export function parseImportedMarkdown(markdown: string): { title?: string; messages: Array<{ role: 'user' | 'assistant'; content: string }> } {
  const text = String(markdown || '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
  const lines = text.split('\n');
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let title: string | undefined;
  let currentRole: 'user' | 'assistant' | 'tool' | null = null;
  let buffer: string[] = [];
  let inCode = false;
  let seenSeparator = false;

  const flush = () => {
    if (!currentRole || (currentRole !== 'user' && currentRole !== 'assistant')) {
      buffer = [];
      return;
    }
    const content = buffer.join('\n').trim();
    if (content) messages.push({ role: currentRole, content });
    buffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inCode = !inCode;
      if (currentRole) buffer.push(line);
      continue;
    }
    if (!inCode) {
      if (!title) {
        const h1 = /^#\s+(.+?)\s*$/.exec(trimmed);
        if (h1) {
          title = h1[1].trim();
          continue;
        }
      }
      if (!currentRole && /^---+$/.test(trimmed)) {
        seenSeparator = true;
        continue;
      }
      const h2 = /^##\s+(.+?)\s*$/.exec(trimmed);
      if (h2) {
        const heading = h2[1].trim();
        if (/^user\b/i.test(heading)) {
          flush();
          currentRole = 'user';
          continue;
        }
        if (/^assistant\b/i.test(heading)) {
          flush();
          currentRole = 'assistant';
          continue;
        }
        if (/^tool\b/i.test(heading)) {
          flush();
          currentRole = 'tool';
          continue;
        }
        if (currentRole === 'user' || currentRole === 'assistant') {
          // A non-standard H2 inside a plain markdown answer is content, not a role switch.
          buffer.push(line);
          continue;
        }
      }
      if (currentRole === 'tool' && /^##\s+/.test(trimmed)) {
        flush();
        currentRole = null;
        continue;
      }
    }
    if (currentRole) buffer.push(line);
    void seenSeparator;
  }
  flush();
  return { title, messages };
}
