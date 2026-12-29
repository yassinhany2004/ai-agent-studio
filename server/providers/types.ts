import type { ChatMessage, Protocol, RemoteModel, TokenUsage, ToolCall } from '../../shared/types';
import { computeUsage } from '../../shared/tokens';
import { ProviderError, errorFromResponse, mapFetchError } from './errors';

export interface ProviderConfig {
  id?: string;
  name?: string;
  baseUrl: string;
  protocol: Protocol;
  apiKey: string;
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
