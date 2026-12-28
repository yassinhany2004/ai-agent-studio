import type { Attachment, ChatMessage, TokenUsage } from './types';

/**
 * Fast, dependency-free token estimator.
 * Latin text averages ~3.8 characters/token, non-Latin scripts (Arabic, CJK, ...)
 * tend to tokenize much worse (~1.6 characters/token). It is intentionally an
 * estimate: when a provider reports real usage we always prefer that number.
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 128) ascii++;
    else nonAscii++;
  }
  if (ascii === 0 && nonAscii === 0) return 0;
  return Math.max(1, Math.ceil(ascii / 3.8 + nonAscii / 1.6));
}

export const IMAGE_TOKEN_ESTIMATE = 765;

export function estimateAttachmentTokens(att: Attachment): number {
  if (att.type === 'image') return IMAGE_TOKEN_ESTIMATE;
  return estimateTokens(att.text || '') + estimateTokens(att.name) + 6;
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let total = 4; // role + framing overhead
  total += estimateTokens(msg.content || '');
  if (msg.attachments?.length) {
    for (const att of msg.attachments) total += estimateAttachmentTokens(att);
  }
  if (msg.toolCalls?.length) {
    for (const call of msg.toolCalls) {
      total += 8 + estimateTokens(call.name) + estimateTokens(call.arguments);
    }
  }
  if (msg.toolCallId) total += 4;
  if (msg.name) total += estimateTokens(msg.name) + 2;
  return Math.max(1, total);
}

export function estimateConversationTokens(messages: ChatMessage[]): number {
  let total = 3;
  for (const msg of messages) total += estimateMessageTokens(msg);
  return total;
}

export interface PromptEstimateInput {
  system?: string;
  messages: ChatMessage[];
  tools?: Array<{ name: string; description: string; parameters: unknown }>;
}

export function estimatePromptTokens(input: PromptEstimateInput): number {
  let total = 3;
  if (input.system) total += estimateTokens(input.system) + 4;
  total += estimateConversationTokens(input.messages);
  if (input.tools?.length) {
    // Tool definitions are sent as JSON schema on every request.
    total += estimateTokens(JSON.stringify(input.tools)) + 10;
  }
  return total;
}

export function calculateUsageCost(
  promptTokens: number,
  completionTokens: number,
  inputPricePerMillion: number,
  outputPricePerMillion: number,
): number {
  const ip = Number.isFinite(inputPricePerMillion) ? Math.max(0, inputPricePerMillion) : 0;
  const op = Number.isFinite(outputPricePerMillion) ? Math.max(0, outputPricePerMillion) : 0;
  const cost = (Math.max(0, promptTokens) / 1_000_000) * ip + (Math.max(0, completionTokens) / 1_000_000) * op;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function computeUsage(params: {
  promptTokens: number;
  completionTokens: number;
  inputPrice?: number;
  outputPrice?: number;
  estimated?: boolean;
}): TokenUsage {
  const promptTokens = Math.max(0, Math.round(params.promptTokens || 0));
  const completionTokens = Math.max(0, Math.round(params.completionTokens || 0));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cost: calculateUsageCost(promptTokens, completionTokens, params.inputPrice || 0, params.outputPrice || 0),
    estimated: !!params.estimated,
  };
}

export function mergeUsage(a: TokenUsage | null | undefined, b: TokenUsage | null | undefined): TokenUsage {
  return {
    promptTokens: (a?.promptTokens || 0) + (b?.promptTokens || 0),
    completionTokens: (a?.completionTokens || 0) + (b?.completionTokens || 0),
    totalTokens: (a?.totalTokens || 0) + (b?.totalTokens || 0),
    cost: Math.round(((a?.cost || 0) + (b?.cost || 0)) * 1_000_000) / 1_000_000,
    estimated: !!(a?.estimated || b?.estimated),
  };
}

export function formatTokens(n: number | null | undefined): string {
  const value = Math.max(0, Math.round(Number(n) || 0));
  if (value < 10_000) return value.toLocaleString('en-US');
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 100_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

export function formatCost(usd: number | null | undefined): string {
  const value = Number(usd) || 0;
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(5)}`;
  if (value < 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Percentage (0..100) of a context window occupied by a token estimate. */
export function contextPercent(tokens: number, contextWindow: number): number {
  if (!contextWindow || contextWindow <= 0) return 0;
  return Math.min(100, Math.round((tokens / contextWindow) * 1000) / 10);
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.max(0, Math.floor((maxChars - 40) / 2));
  return `${text.slice(0, half)}\n… [${text.length - half * 2} chars omitted] …\n${text.slice(-half)}`;
}
