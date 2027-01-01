import type { ChatMessage, RemoteModel, ToolCall } from '../../shared/types';
import { computeUsage } from '../../shared/tokens';
import { ProviderError, errorFromResponse, truncateDetail } from './errors';
import { parseSSE } from './sse';
import {
  supportsStoreFlag,
  type ChatResult,
  type ProviderAdapter,
  type ProviderChatRequest,
  type ProviderConfig,
  type StreamChunk,
  joinUrl,
  providerFetch,
  readErrorBody,
  requestHeaders,
  safeJsonParse,
} from './types';

function authHeaders(cfg: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  return headers;
}

function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
      .join('');
  }
  return '';
}

export function toOpenAIMessages(system: string, messages: ChatMessage[]): any[] {
  const out: any[] = [];
  if (system) out.push({ role: 'system', content: system });
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      const images = (msg.attachments || []).filter((a) => a.type === 'image' && a.dataUrl);
      if (images.length > 0) {
        const parts: any[] = [{ type: 'text', text: msg.content || 'Describe the attached image(s).' }];
        for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        out.push({ role: 'user', content: parts });
      } else {
        out.push({ role: 'user', content: msg.content || '' });
      }
    } else if (msg.role === 'assistant') {
      const item: any = { role: 'assistant', content: msg.content || '' };
      if (msg.toolCalls?.length) {
        item.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments || '{}' },
        }));
      }
      out.push(item);
    } else if (msg.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: msg.toolCallId || '', content: msg.content || '' });
    }
  }
  return out;
}

function buildBody(
  req: ProviderChatRequest,
  stream: boolean,
  includeStreamOptions: boolean,
  storeFlag: boolean,
): Record<string, any> {
  const body: Record<string, any> = {
    model: req.model,
    messages: toOpenAIMessages(req.system, req.messages),
    stream,
    temperature: req.temperature,
    max_tokens: req.maxTokens,
  };
  // Ask OpenAI not to keep a copy of the request for its own use. Nothing else
  // is added: no user id, no metadata, no trace headers.
  if (storeFlag) body.store = false;
  if (typeof req.topP === 'number' && Number.isFinite(req.topP)) body.top_p = req.topP;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = 'auto';
  }
  if (stream && includeStreamOptions) body.stream_options = { include_usage: true };
  return body;
}

function parseUsage(usage: any): { promptTokens?: number; completionTokens?: number } | null {
  if (!usage || typeof usage !== 'object') return null;
  const prompt = usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens;
  const completion = usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens;
  if (prompt === undefined && completion === undefined) return null;
  return {
    promptTokens: typeof prompt === 'number' ? prompt : undefined,
    completionTokens: typeof completion === 'number' ? completion : undefined,
  };
}

function parseNonStreamJson(json: any, pricing: { inputPrice?: number; outputPrice?: number }): ChatResult {
  const choice = json?.choices?.[0];
  const message = choice?.message || {};
  const text = contentToText(message.content);
  const toolCalls: ToolCall[] = Array.isArray(message.tool_calls)
    ? message.tool_calls.map((tc: any, i: number) => ({
        id: tc.id || `call_${i}_${Math.random().toString(36).slice(2, 8)}`,
        name: tc.function?.name || tc.name || '',
        arguments: tc.function?.arguments || '{}',
      }))
    : [];
  const u = parseUsage(json?.usage);
  return {
    text,
    toolCalls: toolCalls.filter((t) => !!t.name),
    usage: computeUsage({
      promptTokens: u?.promptTokens || 0,
      completionTokens: u?.completionTokens || 0,
      inputPrice: pricing.inputPrice,
      outputPrice: pricing.outputPrice,
      estimated: !u,
    }),
    finishReason: choice?.finish_reason,
    reportedUsage: u || undefined,
  };
}

export class OpenAIAdapter implements ProviderAdapter {
  readonly protocol = 'openai' as const;
  readonly supportsNativeToolCalls = true;

  async fetchModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<RemoteModel[]> {
    const res = await providerFetch(joinUrl(cfg.baseUrl, 'models'), { headers: requestHeaders(cfg, authHeaders(cfg)), signal, apiKey: cfg.apiKey });
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
    const json: any = await res.json().catch(() => null);
    if (!json) throw new ProviderError('PARSE', 'Provider returned an invalid model list.');
    const raw = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : Array.isArray(json) ? json : [];
    const seen = new Set<string>();
    const models: RemoteModel[] = [];
    for (const item of raw) {
      const id = typeof item === 'string' ? item : item?.id || item?.name || item?.model;
      if (!id || seen.has(String(id))) continue;
      seen.add(String(id));
      const ctx = item?.context_length ?? item?.context_window ?? item?.max_context_length ?? item?.top_provider?.context_length;
      const maxOut = item?.max_output_tokens ?? item?.max_completion_tokens ?? item?.top_provider?.max_completion_tokens;
      models.push({
        id: String(id),
        displayName: typeof item?.name === 'string' && item.name !== id ? item.name : undefined,
        contextWindow: typeof ctx === 'number' && ctx > 0 ? ctx : undefined,
        maxOutputTokens: typeof maxOut === 'number' && maxOut > 0 ? maxOut : undefined,
      });
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return models;
  }

  async chat(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult> {
    const body = buildBody(req, false, false, supportsStoreFlag(cfg));
    const res = await providerFetch(joinUrl(cfg.baseUrl, 'chat/completions'), {
      method: 'POST',
      headers: requestHeaders(cfg, authHeaders(cfg), req.model),
      body: JSON.stringify(body),
      signal: req.signal,
      apiKey: cfg.apiKey,
    }, 180_000);
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
    const json: any = await res.json().catch(() => null);
    if (!json) throw new ProviderError('PARSE', 'Provider returned an invalid JSON response.');
    if (json.error) throw errorFromResponse(400, JSON.stringify(json), cfg.apiKey);
    return parseNonStreamJson(json, {});
  }

  async *streamChat(cfg: ProviderConfig, req: ProviderChatRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const url = joinUrl(cfg.baseUrl, 'chat/completions');
    let res = await providerFetch(
      url,
      { method: 'POST', headers: { ...requestHeaders(cfg, authHeaders(cfg), req.model), Accept: 'text/event-stream' }, body: JSON.stringify(buildBody(req, true, true, supportsStoreFlag(cfg))), signal: req.signal, apiKey: cfg.apiKey },
      180_000,
    );
    if (!res.ok) {
      let err = await readErrorBody(res, cfg.apiKey);
      // Some OpenAI-compatible servers reject stream_options; retry without it.
      if (res.status === 400 && /stream_options|include_usage/i.test(err.detail || err.message)) {
        res = await providerFetch(
          url,
          { method: 'POST', headers: { ...requestHeaders(cfg, authHeaders(cfg), req.model), Accept: 'text/event-stream' }, body: JSON.stringify(buildBody(req, true, false, supportsStoreFlag(cfg))), signal: req.signal, apiKey: cfg.apiKey },
          180_000,
        );
        if (!res.ok) err = await readErrorBody(res, cfg.apiKey);
      }
      if (!res.ok) throw err;
    }

    // Some compatible servers ignore stream=true and return a normal JSON response.
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const text = await res.text();
      const json = safeJsonParse<any>(text);
      if (json?.error) throw errorFromResponse(400, text, cfg.apiKey);
      if (json?.choices) {
        const result = parseNonStreamJson(json, {});
        if (result.text) yield { type: 'text_delta', text: result.text };
        for (let i = 0; i < result.toolCalls.length; i++) {
          const tc = result.toolCalls[i];
          yield { type: 'tool_call_start', index: i, id: tc.id, name: tc.name };
          yield { type: 'tool_call_delta', index: i, argumentsDelta: tc.arguments };
          yield { type: 'tool_call_end', index: i, id: tc.id, name: tc.name, arguments: tc.arguments };
        }
        if (result.reportedUsage) yield { type: 'usage', ...result.reportedUsage };
        yield { type: 'done', finishReason: result.finishReason };
        return;
      }
      throw new ProviderError('PARSE', 'Provider returned an unexpected response instead of an event stream.');
    }

    interface ToolAcc {
      id: string;
      name: string;
      args: string;
      started: boolean;
      ended: boolean;
      sentArgs: number;
      fallbackId: string;
    }
    const tools = new Map<number, ToolAcc>();
    let finishReason: string | undefined;
    let usage: { promptTokens?: number; completionTokens?: number } | null = null;
    let callCounter = 0;

    const finalizeTools = function* (): Generator<StreamChunk> {
      for (const [index, acc] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
        if (!acc.started && acc.name) {
          acc.started = true;
          yield { type: 'tool_call_start', index, id: acc.id || acc.fallbackId, name: acc.name };
          if (acc.args) {
            yield { type: 'tool_call_delta', index, argumentsDelta: acc.args };
            acc.sentArgs = acc.args.length;
          }
        }
        if (!acc.ended && acc.started) {
          acc.ended = true;
          yield { type: 'tool_call_end', index, id: acc.id || acc.fallbackId, name: acc.name, arguments: acc.args };
        }
      }
    };

    try {
      let doneSeen = false;
      for await (const msg of parseSSE(res.body!, req.signal)) {
        const data = msg.data.trim();
        if (!data) continue;
        if (data === '[DONE]') {
          doneSeen = true;
          break;
        }
        const json = safeJsonParse<any>(data);
        if (!json) {
          if (msg.event === 'error') throw new ProviderError('SERVER', truncateDetail(data, 300));
          continue;
        }
        if (json.error) {
          const e = json.error;
          const status = typeof e.code === 'number' ? e.code : undefined;
          throw new ProviderError(status === 401 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' : 'SERVER', e.message || 'Provider stream error', status);
        }
        const u = parseUsage(json.usage);
        if (u) usage = u;
        const choice = json.choices?.[0];
        if (choice) {
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || choice.message || {};
          const text = contentToText(delta.content);
          if (text) yield { type: 'text_delta', text };
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const index = typeof tc.index === 'number' ? tc.index : 0;
              let acc = tools.get(index);
              if (!acc) {
                acc = { id: '', name: '', args: '', started: false, ended: false, sentArgs: 0, fallbackId: `call_${index}_${callCounter++}` };
                tools.set(index, acc);
              }
              if (!acc.id && tc.id) acc.id = String(tc.id);
              const fnName = tc.function?.name;
              if (fnName) acc.name = acc.name ? acc.name : String(fnName);
              const argDelta = tc.function?.arguments;
              if (typeof argDelta === 'string' && argDelta) acc.args += argDelta;
              if (!acc.started && acc.name) {
                acc.started = true;
                yield { type: 'tool_call_start', index, id: acc.id || acc.fallbackId, name: acc.name };
                if (acc.args) {
                  yield { type: 'tool_call_delta', index, argumentsDelta: acc.args };
                  acc.sentArgs = acc.args.length;
                }
              } else if (acc.started && typeof argDelta === 'string' && argDelta) {
                acc.sentArgs += argDelta.length;
                yield { type: 'tool_call_delta', index, argumentsDelta: argDelta };
              }
            }
          }
          // choice.delta can also be the full message (non-stream fallback inside a stream)
        }
        if (doneSeen) break;
      }
      for (const chunk of finalizeTools()) yield chunk;
      if (usage) yield { type: 'usage', ...usage };
      yield { type: 'done', finishReason };
    } catch (err) {
      if (req.signal?.aborted || (err as any)?.name === 'AbortError') throw new ProviderError('ABORTED', 'Request was cancelled.');
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('NETWORK', `Stream interrupted: ${truncateDetail((err as Error).message || String(err), 200)}`);
    }
  }
}
