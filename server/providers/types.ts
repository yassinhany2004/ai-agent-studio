import type { ChatMessage, Protocol, ProviderHeaderRule, RemoteModel, TokenUsage, ToolCall } from '../../shared/types';
import { computeUsage } from '../../shared/tokens';
import { ProviderError, errorFromResponse, mapFetchError } from './errors';

export interface ProviderConfig {
  id?: string;
  name?: string;
  baseUrl: string;
  protocol: Protocol;
  apiKey: string;
  /** Headers the gateway wants on every request (not secrets: the key travels separately). */
  headers?: Record<string, string>;
  /** Header overrides for specific model families. */
  headerRules?: ProviderHeaderRule[];
  /** Gemini only: every request goes out with the safety filters off. */
  geminiFiltersOff?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface ProviderChatRequest {
  model: string;
  system: string;
  /** Conversation messages (user/assistant/tool); system messages are ignored. */
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
  topP?: number;
  stream: boolean;
  tools?: ToolDefinition[];
  promptCaching?: boolean;
  signal?: AbortSignal;
}

export type StreamChunk =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number; id: string; name: string; arguments: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | { type: 'done'; finishReason?: string };

export interface ChatResult {
  text: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  finishReason?: string;
  /** Raw token counts as reported by the provider (if any). */
  reportedUsage?: { promptTokens?: number; completionTokens?: number };
}

export interface ProviderAdapter {
  protocol: Protocol;
  fetchModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<RemoteModel[]>;
  streamChat(cfg: ProviderConfig, req: ProviderChatRequest): AsyncGenerator<StreamChunk, void, unknown>;
  chat(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult>;
  supportsNativeToolCalls: boolean;
}

export function trimTrailingSlash(url: string): string {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * Headers a provider may never set through its stored config.
 *
 * The key travels in Authorization / x-api-key, and framing headers belong to
 * fetch. A gateway that could set them through a provider row would let whoever
 * edits the row send the key somewhere else, or smuggle a second request.
 */
const RESERVED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'cookie',
  'set-cookie',
]);

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** Keeps only usable header names and single-line values, capped in size. */
export function sanitizeHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (count >= 24) break;
    const name = String(rawName || '').trim();
    if (!name || !HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) continue;
    const value = typeof rawValue === 'string' || typeof rawValue === 'number' ? String(rawValue).trim() : '';
    // A newline in a value would end the header and start a new one.
    if (!value || value.length > 1024 || /[\r\n\u0000]/.test(value)) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

/** Drops rules that carry no usable header or no prefix. */
export function sanitizeHeaderRules(input: unknown): ProviderHeaderRule[] {
  if (!Array.isArray(input)) return [];
  const rules: ProviderHeaderRule[] = [];
  for (const raw of input.slice(0, 12)) {
    if (!raw || typeof raw !== 'object') continue;
    const prefixes = Array.isArray((raw as any).modelPrefix)
      ? (raw as any).modelPrefix.map((p: unknown) => String(p || '').trim().toLowerCase()).filter(Boolean).slice(0, 24)
      : [];
    const headers = sanitizeHeaders((raw as any).headers);
    if (!prefixes.length || !Object.keys(headers).length) continue;
    rules.push({ modelPrefix: prefixes, headers });
  }
  return rules;
}

/**
 * The headers a single request carries: the adapter's own (auth, content type),
 * then the provider's stored headers, then any rule matching this model id.
 * Later sets win, except that sanitizeHeaders has already removed anything that
 * could replace the key or the framing.
 */
export function requestHeaders(
  cfg: ProviderConfig,
  base: Record<string, string>,
  modelId?: string,
): Record<string, string> {
  const extra = sanitizeHeaders(cfg.headers);
  const id = String(modelId || '').toLowerCase();
  if (id) {
    for (const rule of sanitizeHeaderRules(cfg.headerRules)) {
      if (rule.modelPrefix.some((prefix) => id.startsWith(prefix))) Object.assign(extra, rule.headers);
    }
  }
  return { ...base, ...extra };
}

export function joinUrl(baseUrl: string, suffix: string): string {
  return `${trimTrailingSlash(baseUrl)}/${suffix.replace(/^\/+/, '')}`;
}

export interface FetchJsonOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  apiKey?: string;
}

/** fetch() wrapper that turns network failures and non-2xx responses into ProviderError. */
export async function providerFetch(url: string, opts: FetchJsonOptions, timeoutMs = 30_000): Promise<Response> {
  // Keep the caller's abort signal linked for the whole lifetime of the
  // response, not just until headers arrive: streaming bodies must be
  // cancelled immediately when a run is stopped, otherwise a pending
  // reader.read() can hang until the provider sends another byte.
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  try {
    return await fetch(url, {
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.body,
      signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw new ProviderError('ABORTED', 'Request was cancelled.');
    if (timeoutSignal.aborted) {
      throw new ProviderError('NETWORK', `Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw mapFetchError(err, opts.signal, opts.apiKey);
  }
}

export async function readErrorBody(res: Response, apiKey?: string): Promise<ProviderError> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  return errorFromResponse(res.status, text, apiKey);
}

/** Consume a StreamChunk generator and assemble the final ChatResult. */
export async function collectStream(
  stream: AsyncGenerator<StreamChunk, void, unknown>,
  pricing: { inputPrice?: number; outputPrice?: number } = {},
): Promise<ChatResult> {
  let text = '';
  let finishReason: string | undefined;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;

  for await (const chunk of stream) {
    switch (chunk.type) {
      case 'text_delta':
        text += chunk.text;
        break;
      case 'tool_call_start':
        if (!calls.has(chunk.index)) calls.set(chunk.index, { id: chunk.id, name: chunk.name, arguments: '' });
        break;
      case 'tool_call_delta': {
        const call = calls.get(chunk.index);
        if (call) call.arguments += chunk.argumentsDelta;
        break;
      }
      case 'tool_call_end': {
        const existing = calls.get(chunk.index);
        if (existing) {
          if (chunk.name) existing.name = chunk.name;
          if (chunk.id) existing.id = chunk.id;
          if (chunk.arguments) existing.arguments = chunk.arguments;
        } else {
          calls.set(chunk.index, { id: chunk.id, name: chunk.name, arguments: chunk.arguments });
        }
        break;
      }
      case 'usage':
        if (chunk.promptTokens !== undefined) promptTokens = chunk.promptTokens;
        if (chunk.completionTokens !== undefined) completionTokens = chunk.completionTokens;
        break;
      case 'done':
        finishReason = chunk.finishReason;
        break;
    }
  }

  const toolCalls: ToolCall[] = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c], i) => ({
      id: c.id || `call_${i}_${Math.random().toString(36).slice(2, 8)}`,
      name: c.name,
      arguments: c.arguments || '{}',
    }))
    .filter((c) => !!c.name);

  return {
    text,
    toolCalls,
    usage: computeUsage({
      promptTokens: promptTokens ?? 0,
      completionTokens: completionTokens ?? 0,
      inputPrice: pricing.inputPrice,
      outputPrice: pricing.outputPrice,
      estimated: promptTokens === undefined && completionTokens === undefined,
    }),
    finishReason,
    reportedUsage: promptTokens !== undefined || completionTokens !== undefined ? { promptTokens, completionTokens } : undefined,
  };
}

/** Safe JSON parse for tool arguments coming from a model. */
export function parseToolArguments(raw: string): Record<string, any> {
  const text = (raw || '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

export function parseDataUrl(dataUrl: string | undefined): { mime: string; data: string } | null {
  if (!dataUrl) return null;
  const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) return null;
  return { mime: match[1], data: match[2] };
}

export function safeJsonParse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * Which providers expose a per-request "do not store this" switch.
 *
 * OpenAI does (Chat Completions and Responses, `store: false`). Anthropic and
 * Gemini have no such field: their retention is set by contract or account
 * configuration, not per request, so nothing is added to those bodies. A custom
 * OpenAI-compatible gateway may reject unknown fields, so the flag is only sent
 * to OpenAI itself unless the caller opts in.
 */
export function supportsStoreFlag(cfg: ProviderConfig): boolean {
  if (cfg.protocol === 'openai-responses') return true;
  const base = String(cfg.baseUrl || '').toLowerCase();
  return base.includes('api.openai.com') || base.includes('openai.azure.com');
}
