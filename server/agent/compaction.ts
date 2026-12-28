import type { Attachment, ChatMessage, StoredMessage } from '../../shared/types';
import { estimateMessageTokens } from '../../shared/tokens';

export const COMPACTION_TRIGGER_RATIO = 0.62;
export const COMPACTION_KEEP_RATIO = 0.34;
export const MIN_COMPACT_MESSAGES = 4;
export const MEMORY_MAX_CHARS = 5000;

export interface CompactionPlan {
  shouldCompact: boolean;
  /** Absolute index in the full message list where the kept (active) part starts. */
  keepFromIndex: number;
  /** Number of leading messages (absolute) that will have been folded into memory. */
  compactedCount: number;
  activeTokens: number;
  oldTokens: number;
  keepTokens: number;
  reason: string;
}

export interface PlanInput {
  messages: Array<Pick<StoredMessage, 'role' | 'content' | 'attachments' | 'toolCalls' | 'toolCallId' | 'name'>>;
  compactedCount: number;
  /** Token budget for the conversation part of the prompt (context window minus system/tools/output reserve). */
  conversationBudget: number;
}

function rowTokens(msg: PlanInput['messages'][number]): number {
  return estimateMessageTokens({
    role: msg.role,
    content: msg.content || '',
    attachments: msg.attachments,
    toolCalls: msg.toolCalls,
    toolCallId: msg.toolCallId,
    name: msg.name,
  });
}

export function estimateActiveTokens(messages: PlanInput['messages'], fromIndex: number): number {
  let total = 3;
  for (let i = Math.max(0, fromIndex); i < messages.length; i++) total += rowTokens(messages[i]);
  return total;
}

/**
 * Decides whether older turns should be folded into the memory block.
 *
 * Invariant: we only cut at a `user` message boundary, so a kept assistant
 * tool-call message is never separated from the tool results that follow it.
 * The compacted region is always a prefix of the active region, which keeps
 * session.compactedCount a single monotonic number.
 */
export function planCompaction(input: PlanInput): CompactionPlan {
  const { messages, compactedCount } = input;
  const start = Math.max(0, Math.min(compactedCount, messages.length));
  const activeTokens = estimateActiveTokens(messages, start);
  const triggerAt = Math.max(1, Math.floor(input.conversationBudget * COMPACTION_TRIGGER_RATIO));
  const base: CompactionPlan = {
    shouldCompact: false,
    keepFromIndex: start,
    compactedCount: start,
    activeTokens,
    oldTokens: 0,
    keepTokens: activeTokens,
    reason: 'below-threshold',
  };
  if (activeTokens <= triggerAt || messages.length - start < MIN_COMPACT_MESSAGES) return base;

  const keepTarget = Math.max(600, Math.floor(input.conversationBudget * COMPACTION_KEEP_RATIO));

  // Walk backwards from the newest message until we've covered the keep target.
  let keepTokens = 0;
  let keepIdx = messages.length;
  const sizes = messages.map((m) => rowTokens(m));
  while (keepIdx > start && keepTokens < keepTarget) {
    keepIdx--;
    keepTokens += sizes[keepIdx];
  }
  // Move the cut to the nearest user message at or before keepIdx so the kept
  // region starts cleanly at a user turn and never includes orphan tool results.
  let cut = -1;
  for (let i = Math.min(keepIdx, messages.length - 1); i > start; i--) {
    if (messages[i].role === 'user') {
      cut = i;
      break;
    }
  }
  if (cut <= start) {
    // No usable boundary (e.g. only one giant user turn). Nothing safe to compact.
    return { ...base, reason: 'no-boundary' };
  }
  const oldMessages = messages.slice(start, cut);
  const oldHasUser = oldMessages.some((m) => m.role === 'user');
  if (!oldHasUser || oldMessages.length < 2) {
    return { ...base, reason: 'nothing-to-compact' };
  }
  let keepTokensFinal = 0;
  for (let i = cut; i < messages.length; i++) keepTokensFinal += sizes[i];
  const oldTokens = activeTokens - keepTokensFinal;
  if (oldTokens < 120) return { ...base, reason: 'too-small' };
  return {
    shouldCompact: true,
    keepFromIndex: cut,
    compactedCount: cut,
    activeTokens,
    oldTokens,
    keepTokens: keepTokensFinal,
    reason: 'threshold-exceeded',
  };
}

function collapse(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  const t = collapse(text);
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function shortPathFromArgs(rawArgs: string): string | null {
  try {
    const parsed = JSON.parse(rawArgs || '{}');
    for (const key of ['path', 'file', 'skill', 'url', 'name']) {
      if (typeof parsed?.[key] === 'string' && parsed[key].trim()) return String(parsed[key]).trim();
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Deterministic, dependency-free extractive summary used when no utility model
 * is configured and as a guaranteed fallback when an LLM summary fails.
 */
export function summarizeMessagesExtractively(messages: StoredMessage[], previousMemory = ''): string {
  const lines: string[] = [];
  lines.push(`_Summary updated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC._`);

  const users = messages.filter((m) => m.role === 'user' && (m.content || m.attachments?.length));
  if (users.length) {
    lines.push('', '### User requests (older turns)');
    let picked = users;
    if (users.length > 12) picked = [...users.slice(0, 5), ...users.slice(-7)];
    for (let i = 0; i < picked.length; i++) {
      const m = picked[i];
      const wasSkipped = users.length > 12 && i === 5;
      if (wasSkipped) lines.push(`- … (${users.length - 12} earlier user message(s) omitted)`);
      const atts = (m.attachments || []).map((a) => a.name).filter(Boolean);
      const attNote = atts.length ? ` [attachments: ${atts.join(', ')}]` : '';
      const text = clip(m.content || '(attachments only)', 210);
      lines.push(`- ${text}${attNote}`);
    }
  }

  const toolCalls: Array<{ name: string; args: string }> = [];
  for (const m of messages) {
    for (const tc of m.toolCalls || []) toolCalls.push({ name: tc.name, args: tc.arguments });
  }
  if (toolCalls.length) {
    const counts = new Map<string, number>();
    for (const tc of toolCalls) counts.set(tc.name, (counts.get(tc.name) || 0) + 1);
    const summary = [...counts.entries()].map(([n, c]) => `${n}×${c}`).join(', ');
    lines.push('', '### Tools used');
    lines.push(clip(summary, 400));
    const targets: string[] = [];
    for (const tc of toolCalls) {
      if (['write_file', 'edit_file', 'read_file', 'delete_path', 're_inspect_app', 're_scan_app', 're_decompile_app', 'load_skill'].includes(tc.name)) {
        const p = shortPathFromArgs(tc.args);
        if (p) {
          const label = `${tc.name}:${p}`;
          if (!targets.includes(label)) targets.push(label);
        }
      }
    }
    if (targets.length) {
      lines.push('', '### Files / artifacts referenced');
      for (const t of targets.slice(0, 25)) lines.push(`- ${clip(t, 160)}`);
      if (targets.length > 25) lines.push(`- … and ${targets.length - 25} more`);
    }
  }

  const assistantTexts = messages.filter((m) => m.role === 'assistant' && collapse(m.content).length > 0);
  if (assistantTexts.length) {
    lines.push('', '### Key assistant outputs');
    for (const m of assistantTexts.slice(-5)) lines.push(`- ${clip(m.content, 260)}`);
  }

  const toolErrors = messages
    .filter((m) => m.role === 'tool' && /^(error\b|tool error|exit code:? [1-9]|failed\b)/i.test(collapse(m.content).slice(0, 80)))
    .slice(-5);
  if (toolErrors.length) {
    lines.push('', '### Errors encountered');
    for (const m of toolErrors) lines.push(`- ${clip(m.content, 180)}`);
  }

  let memory = '';
  if (previousMemory.trim()) {
    const prev = previousMemory.trim();
    const keep = Math.max(0, MEMORY_MAX_CHARS - lines.join('\n').length - 80);
    if (keep > 160) {
      memory += `### Earlier summary\n${prev.length > keep ? `${prev.slice(-keep)}` : prev}\n\n`;
    }
  }
  memory += lines.join('\n');
  if (memory.length > MEMORY_MAX_CHARS) memory = memory.slice(memory.length - MEMORY_MAX_CHARS);
  return memory.trim();
}

export function transcriptForSummary(messages: StoredMessage[], maxChars = 18_000): string {
  const out: string[] = [];
  let total = 0;
  for (const m of messages) {
    let line = '';
    if (m.role === 'user') {
      const atts = (m.attachments || []).map((a: Attachment) => a.name).join(', ');
      line = `USER: ${m.content || ''}${atts ? ` [attachments: ${atts}]` : ''}`;
    } else if (m.role === 'assistant') {
      const calls = (m.toolCalls || []).map((tc) => `${tc.name}(${clip(tc.arguments, 160)})`).join('; ');
      line = `ASSISTANT: ${m.content || ''}${calls ? ` [tool calls: ${calls}]` : ''}`;
    } else if (m.role === 'tool') {
      line = `TOOL RESULT (${m.name || 'tool'}): ${m.content || ''}`;
    } else continue;
    line = line.length > 1600 ? `${line.slice(0, 1600)}…` : line;
    if (total + line.length + 2 > maxChars) {
      out.push('… (earlier transcript truncated)');
      break;
    }
    out.push(line);
    total += line.length + 2;
  }
  return out.join('\n\n');
}

export const COMPACTION_SYSTEM_PROMPT = `You compress older portions of a conversation into a compact long-term memory block for an AI agent.
Rules:
- Output Markdown only, no preamble, at most 220 words.
- Use these sections when relevant: "### User goals & requests", "### Decisions & answers", "### Files, artifacts & commands", "### Open tasks".
- Preserve concrete names, file paths, URLs, commands, numbers, and unresolved questions. Keep the user's language.
- Record constraints and preferences the user stated. Do not invent facts. Do not include secrets, API keys or tokens.
- If an "Earlier memory" block is provided, merge its still-relevant facts and drop superseded details.`;

export function buildCompactionPrompt(oldMessages: StoredMessage[], previousMemory: string): string {
  const parts: string[] = [];
  if (previousMemory.trim()) {
    parts.push(`## Earlier memory (merge and keep still-relevant facts)\n${previousMemory.trim().slice(0, 2500)}`);
  }
  parts.push(`## Conversation segment to summarize\n${transcriptForSummary(oldMessages)}`);
  parts.push('Return the updated memory block in Markdown.');
  return parts.join('\n\n');
}

export function finalizeMemory(memory: string): string {
  const trimmed = memory.trim();
  if (trimmed.length <= MEMORY_MAX_CHARS) return trimmed;
  return trimmed.slice(trimmed.length - MEMORY_MAX_CHARS).trim();
}
