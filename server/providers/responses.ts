import type { ChatMessage, RemoteModel, ToolCall } from '../../shared/types';
import { computeUsage } from '../../shared/tokens';
import { ProviderError, errorFromResponse, truncateDetail } from './errors';
import { parseSSE } from './sse';
import {
  type ChatResult,
  type ProviderAdapter,
  type ProviderChatRequest,
  type ProviderConfig,
  type StreamChunk,
  collectStream,
  joinUrl,
  providerFetch,
  readErrorBody,
  requestHeaders,
  safeJsonParse,
} from './types';

/**
 * OpenAI *Responses* API adapter.
 *
 * Some gateways (Jarvis, and OpenAI's own newer surface) do not serve
 * /chat/completions at all: they only speak POST /responses, and they require
 * streaming. The wire shape is different from Chat Completions in three ways
 * that matter here:
 *
 *  - the system prompt travels as `instructions`, not as a message;
 *  - conversation turns are *items* (`function_call`, `function_call_output`)
 *    instead of assistant tool_calls / role:tool messages;
 *  - the response arrives as typed events (`response.output_text.delta`,
 *    `response.function_call_arguments.delta`, `response.completed`).
 *
 * Everything above the adapter (agent loop, tools, usage accounting) keeps
 * talking the app's own StreamChunk vocabulary, so this adapter is the only
 * place that knows the Responses dialect.
 */

function authHeaders(cfg: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  return headers;
}

/** Conversation turns -> Responses `input` items. */
export function toResponsesInput(messages: ChatMessage[]): any[] {
  const items: any[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      const images = (msg.attachments || []).filter((a) => a.type === 'image' && a.dataUrl);
      if (images.length > 0) {
        const parts: any[] = [{ type: 'input_text', text: msg.content || 'Describe the attached image(s).' }];
        for (const img of images) parts.push({ type: 'input_image', image_url: img.dataUrl });
        items.push({ role: 'user', content: parts });
      } else {
        items.push({ role: 'user', content: msg.content || '' });
      }
    } else if (msg.role === 'assistant') {
      if (msg.content) items.push({ role: 'assistant', content: msg.content });
      for (const tc of msg.toolCalls || []) {
        items.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments || '{}' });
      }
    } else if (msg.role === 'tool') {
      items.push({ type: 'function_call_output', call_id: msg.toolCallId || '', output: msg.content || '(no output)' });
    }
  }
  return items;
}

export function buildResponsesBody(req: ProviderChatRequest, stream: boolean): Record<string, any> {
  const body: Record<string, any> = {
    model: req.model,
    input: toResponsesInput(req.messages),
    stream,
    // Nothing here is stored server-side: the studio keeps its own history.
    store: false,
  };
  if (req.system) body.instructions = req.system;
  if (typeof req.maxTokens === 'number' && req.maxTokens > 0) body.max_output_tokens = req.maxTokens;
  if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) body.temperature = req.temperature;
  if (typeof req.topP === 'number' && Number.isFinite(req.topP)) body.top_p = req.topP;
  if (req.tools?.length) {
    // Responses tools are flat ({type:'function', name, ...}), not nested under `function`.
    body.tools = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    body.tool_choice = 'auto';
  }
  return body;
}

function usageFrom(json: any): { promptTokens?: number; completionTokens?: number } | null {
  const u = json?.usage || json?.response?.usage;
  if (!u || typeof u !== 'object') return null;
  const prompt = u.input_tokens ?? u.prompt_tokens;
  const completion = u.output_tokens ?? u.completion_tokens;
  if (prompt === undefined && completion === undefined) return null;
  return {
    promptTokens: typeof prompt === 'number' ? prompt : undefined,
    completionTokens: typeof completion === 'number' ? completion : undefined,
  };
}

function textFromContent(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part?.text || part?.refusal || ''))
    .join('');
}

/** Parses a complete (non-streamed) response object into a ChatResult. */
export function parseResponsesObject(json: any): ChatResult {
  const output = Array.isArray(json?.output) ? json.output : [];
  let text = '';
  const toolCalls: ToolCall[] = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message') text += textFromContent(item.content);
    else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id || item.id || `call_${toolCalls.length}`,
        name: item.name || '',
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      });
    }
  }
  const u = usageFrom(json);
  return {
    text,
    toolCalls: toolCalls.filter((t) => !!t.name),
    usage: computeUsage({
      promptTokens: u?.promptTokens || 0,
      completionTokens: u?.completionTokens || 0,
      estimated: !u,
    }),
    finishReason: json?.status === 'incomplete' ? (json?.incomplete_details?.reason || 'incomplete') : json?.status,
    reportedUsage: u || undefined,
  };
}

export class ResponsesAdapter implements ProviderAdapter {
  readonly protocol = 'openai-responses' as const;
  readonly supportsNativeToolCalls = true;

  async fetchModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<RemoteModel[]> {
    const res = await providerFetch(joinUrl(cfg.baseUrl, 'models'), { headers: requestHeaders(cfg, authHeaders(cfg)), signal, apiKey: cfg.apiKey });
    // A gateway that only implements /responses may not expose /models. That is
    // not a broken connection: the preset ships its model ids, so an empty list
    // is a usable answer while a 401/500 still surfaces as a real error.
    if (res.status === 404 || res.status === 405 || res.status === 501) return [];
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
      const ctx = item?.context_length ?? item?.context_window ?? item?.max_context_length;
      const maxOut = item?.max_output_tokens ?? item?.max_completion_tokens;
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

  /**
   * Non-streaming call, built on the streaming path: several Responses gateways
   * only implement `stream: true`, so asking for a plain JSON body would fail
   * where a stream succeeds. collectStream assembles the same ChatResult.
   */
  async chat(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult> {
    return collectStream(this.streamChat(cfg, { ...req, stream: true }));
  }

  async *streamChat(cfg: ProviderConfig, req: ProviderChatRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const url = joinUrl(cfg.baseUrl, 'responses');
    const res = await providerFetch(
      url,
      {
        method: 'POST',
        headers: { ...requestHeaders(cfg, authHeaders(cfg), req.model), Accept: 'text/event-stream' },
        body: JSON.stringify(buildResponsesBody(req, true)),
        signal: req.signal,
        apiKey: cfg.apiKey,
      },
      180_000,
    );
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);

    // A gateway may ignore stream=true and answer with one JSON object.
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const raw = await res.text();
      const json = safeJsonParse<any>(raw);
      if (!json) throw new ProviderError('PARSE', 'Provider returned an unexpected response instead of an event stream.');
      if (json.error) throw errorFromResponse(400, raw, cfg.apiKey);
      const result = parseResponsesObject(json);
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

    interface ToolAcc {
      id: string;
      name: string;
      args: string;
      started: boolean;
      ended: boolean;
      sentArgs: number;
    }
    const tools = new Map<number, ToolAcc>();
    let usage: { promptTokens?: number; completionTokens?: number } | null = null;
    let finishReason: string | undefined;

    const ensureTool = (index: number, item?: any): ToolAcc => {
      let acc = tools.get(index);
      if (!acc) {
        acc = { id: '', name: '', args: '', started: false, ended: false, sentArgs: 0 };
        tools.set(index, acc);
      }
      if (item) {
        if (!acc.id && (item.call_id || item.id)) acc.id = String(item.call_id || item.id);
        if (!acc.name && item.name) acc.name = String(item.name);
        if (!acc.args && typeof item.arguments === 'string' && item.arguments) acc.args = item.arguments;
      }
      return acc;
    };

    const startTool = function* (index: number, acc: ToolAcc): Generator<StreamChunk> {
      if (acc.started || !acc.name) return;
      acc.started = true;
      yield { type: 'tool_call_start', index, id: acc.id || `call_${index}`, name: acc.name };
      if (acc.args) {
        acc.sentArgs = acc.args.length;
        yield { type: 'tool_call_delta', index, argumentsDelta: acc.args };
      }
    };

    const endTool = function* (index: number, acc: ToolAcc): Generator<StreamChunk> {
      if (!acc.started) yield* startTool(index, acc);
      if (acc.ended || !acc.started) return;
      acc.ended = true;
      yield { type: 'tool_call_end', index, id: acc.id || `call_${index}`, name: acc.name, arguments: acc.args || '{}' };
    };

    try {
      for await (const msg of parseSSE(res.body!, req.signal)) {
        const data = msg.data.trim();
        if (!data) continue;
        if (data === '[DONE]') break;
        const json = safeJsonParse<any>(data);
        if (!json) {
          if (msg.event === 'error') throw new ProviderError('SERVER', truncateDetail(data, 300));
          continue;
        }
        const type = json.type || msg.event || '';
        switch (type) {
          case 'response.output_text.delta': {
            const delta = typeof json.delta === 'string' ? json.delta : '';
            if (delta) yield { type: 'text_delta', text: delta };
            break;
          }
          case 'response.refusal.delta': {
            const delta = typeof json.delta === 'string' ? json.delta : '';
            if (delta) yield { type: 'text_delta', text: delta };
            break;
          }
          case 'response.output_item.added': {
            const item = json.item;
            if (item?.type === 'function_call') {
              const index = typeof json.output_index === 'number' ? json.output_index : tools.size;
              const acc = ensureTool(index, item);
              yield* startTool(index, acc);
            }
            break;
          }
          case 'response.function_call_arguments.delta': {
            const index = typeof json.output_index === 'number' ? json.output_index : 0;
            const acc = ensureTool(index);
            const delta = typeof json.delta === 'string' ? json.delta : '';
            if (delta) {
              acc.args += delta;
              if (acc.started) {
                acc.sentArgs += delta.length;
                yield { type: 'tool_call_delta', index, argumentsDelta: delta };
              }
            }
            break;
          }
          case 'response.function_call_arguments.done': {
            const index = typeof json.output_index === 'number' ? json.output_index : 0;
            const acc = ensureTool(index);
            if (typeof json.arguments === 'string') acc.args = json.arguments;
            if (json.name && !acc.name) acc.name = String(json.name);
            if (json.item_id && !acc.id) acc.id = String(json.item_id);
            yield* startTool(index, acc);
            break;
          }
          case 'response.output_item.done': {
            const item = json.item;
            if (item?.type === 'function_call') {
              const index = typeof json.output_index === 'number' ? json.output_index : 0;
              const acc = ensureTool(index, item);
              if (typeof item.arguments === 'string' && item.arguments) acc.args = item.arguments;
              yield* endTool(index, acc);
            }
            break;
          }
          case 'response.completed': {
            usage = usageFrom(json.response || json) || usage;
            const status = json.response?.status;
            finishReason = status === 'incomplete' ? (json.response?.incomplete_details?.reason || 'incomplete') : (status || 'stop');
            break;
          }
          case 'response.incomplete': {
            usage = usageFrom(json.response || json) || usage;
            finishReason = json.response?.incomplete_details?.reason || 'incomplete';
            break;
          }
          case 'response.failed': {
            const err = json.response?.error || json.error;
            const status = typeof err?.code === 'number' ? err.code : undefined;
            throw new ProviderError(
              status === 401 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' : 'SERVER',
              truncateDetail(err?.message || 'The provider reported a failed response.'),
              status,
            );
          }
          case 'error': {
            const err = json.error || json;
            const status = typeof err?.code === 'number' ? err.code : undefined;
            throw new ProviderError(
              status === 401 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' : 'SERVER',
              truncateDetail(err?.message || 'Provider stream error'),
              status,
            );
          }
          default: {
            // Gateways sometimes attach usage to other event types.
            const u = usageFrom(json);
            if (u) usage = u;
            break;
          }
        }
      }
      for (const [index, acc] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
        yield* endTool(index, acc);
      }
      if (usage) yield { type: 'usage', ...usage };
      yield { type: 'done', finishReason };
    } catch (err) {
      if (req.signal?.aborted || (err as any)?.name === 'AbortError') throw new ProviderError('ABORTED', 'Request was cancelled.');
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('NETWORK', `Stream interrupted: ${truncateDetail((err as Error).message || String(err), 200)}`);
    }
  }
}
