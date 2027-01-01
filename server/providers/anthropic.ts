import type { RemoteModel } from '../../shared/types';
import { computeUsage } from '../../shared/tokens';
import { ProviderError, errorFromResponse, truncateDetail } from './errors';
import { parseSSE } from './sse';
import {
  type ChatResult,
  type ProviderAdapter,
  type ProviderChatRequest,
  type ProviderConfig,
  type StreamChunk,
  parseDataUrl,
  parseToolArguments,
  providerFetch,
  readErrorBody,
  requestHeaders,
  safeJsonParse,
  trimTrailingSlash,
} from './types';

const ANTHROPIC_VERSION = '2023-06-01';

export function anthropicBase(baseUrl: string): string {
  const base = trimTrailingSlash(baseUrl);
  return /\/v1$/i.test(base) ? base : `${base}/v1`;
}

function headers(cfg: ProviderConfig, req?: ProviderChatRequest): Record<string, string> {
  if (!cfg.apiKey) throw new ProviderError('NO_KEY', 'Anthropic requires an API key.');
  const h: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': cfg.apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (req?.promptCaching) h['anthropic-beta'] = 'prompt-caching-2024-07-31';
  return requestHeaders(cfg, h, req?.model);
}

export function toAnthropicMessages(messages: ProviderChatRequest['messages']): any[] {
  const out: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };

  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      const blocks: any[] = [];
      for (const att of msg.attachments || []) {
        if (att.type !== 'image') continue;
        const parsed = parseDataUrl(att.dataUrl);
        if (!parsed) continue;
        const media = parsed.mime === 'image/jpg' ? 'image/jpeg' : parsed.mime;
        if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(media)) continue;
        blocks.push({ type: 'image', source: { type: 'base64', media_type: media, data: parsed.data } });
      }
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
      push('user', blocks);
    } else if (msg.role === 'assistant') {
      const blocks: any[] = [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const tc of msg.toolCalls || []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: parseToolArguments(tc.arguments) });
      }
      if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
      push('assistant', blocks);
    } else if (msg.role === 'tool') {
      push('user', [
        {
          type: 'tool_result',
          tool_use_id: msg.toolCallId || '',
          content: msg.content || '(no output)',
        },
      ]);
    }
  }
  return out;
}

function buildBody(req: ProviderChatRequest, stream: boolean): Record<string, any> {
  // Anthropic has no per-request retention switch either; retention is set by
  // the account's agreement. The body carries only the model, the turns, the
  // system prompt and the generation settings - no `metadata.user_id`, which is
  // the one optional identifier this API would otherwise accept.
  const body: Record<string, any> = {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: toAnthropicMessages(req.messages),
    stream,
  };
  if (req.system) {
    const block: Record<string, any> = { type: 'text', text: req.system };
    if (req.promptCaching) block.cache_control = { type: 'ephemeral' };
    body.system = [block];
  }
  if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) body.temperature = req.temperature;
  if (typeof req.topP === 'number' && Number.isFinite(req.topP) && req.topP !== 1) body.top_p = req.topP;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  return body;
}

function parseUsage(json: any): { promptTokens?: number; completionTokens?: number } | null {
  const u = json?.usage || json?.message?.usage;
  if (!u) return null;
  const prompt = u.input_tokens;
  const completion = u.output_tokens;
  if (prompt === undefined && completion === undefined) return null;
  return {
    promptTokens: typeof prompt === 'number' ? prompt : undefined,
    completionTokens: typeof completion === 'number' ? completion : undefined,
  };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly protocol = 'anthropic' as const;
  readonly supportsNativeToolCalls = true;

  async fetchModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<RemoteModel[]> {
    const h = headers(cfg);
    const base = anthropicBase(cfg.baseUrl);
    const models: RemoteModel[] = [];
    const seen = new Set<string>();
    let afterId: string | undefined;
    for (let page = 0; page < 5; page++) {
      const url = `${base}/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`;
      const res = await providerFetch(url, { headers: h, signal, apiKey: cfg.apiKey });
      if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
      const json: any = await res.json().catch(() => null);
      if (!json || !Array.isArray(json.data)) throw new ProviderError('PARSE', 'Provider returned an invalid model list.');
      for (const item of json.data) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        models.push({
          id: String(item.id),
          displayName: item.display_name || undefined,
          contextWindow: typeof item.max_input_tokens === 'number' ? item.max_input_tokens : typeof item.context_window === 'number' ? item.context_window : undefined,
          maxOutputTokens: typeof item.max_tokens === 'number' ? item.max_tokens : undefined,
        });
      }
      if (!json.has_more || !json.last_id) break;
      afterId = json.last_id;
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return models;
  }

  async chat(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult> {
    const h = headers(cfg, req);
    const res = await providerFetch(`${anthropicBase(cfg.baseUrl)}/messages`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify(buildBody(req, false)),
      signal: req.signal,
      apiKey: cfg.apiKey,
    }, 180_000);
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
    const json: any = await res.json().catch(() => null);
    if (!json) throw new ProviderError('PARSE', 'Provider returned an invalid JSON response.');
    if (json.type === 'error') throw errorFromResponse(400, JSON.stringify(json), cfg.apiKey);
    const blocks = Array.isArray(json.content) ? json.content : [];
    let text = '';
    const toolCalls = [];
    for (const block of blocks) {
      if (block.type === 'text') text += block.text || '';
      else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id || `call_${toolCalls.length}`,
          name: block.name || '',
          arguments: JSON.stringify(block.input ?? {}),
        });
      }
    }
    const u = parseUsage(json);
    return {
      text,
      toolCalls: toolCalls.filter((t) => !!t.name),
      usage: computeUsage({
        promptTokens: u?.promptTokens || 0,
        completionTokens: u?.completionTokens || 0,
        estimated: !u,
      }),
      finishReason: json.stop_reason,
      reportedUsage: u || undefined,
    };
  }

  async *streamChat(cfg: ProviderConfig, req: ProviderChatRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const h = { ...headers(cfg, req), Accept: 'text/event-stream' };
    const res = await providerFetch(`${anthropicBase(cfg.baseUrl)}/messages`, {
      method: 'POST',
      headers: h,
      body: JSON.stringify(buildBody(req, true)),
      signal: req.signal,
      apiKey: cfg.apiKey,
    }, 180_000);
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);

    interface ToolAcc {
      id: string;
      name: string;
      args: string;
      ended: boolean;
    }
    const toolBlocks = new Map<number, ToolAcc>();
    const usage: { promptTokens?: number; completionTokens?: number } = {};
    let finishReason: string | undefined;
    let doneEmitted = false;

    try {
      for await (const msg of parseSSE(res.body!, req.signal)) {
        const data = msg.data.trim();
        if (!data) continue;
        const json = safeJsonParse<any>(data);
        if (!json) continue;
        const type = json.type || msg.event;
        switch (type) {
          case 'message_start': {
            const u = parseUsage(json);
            if (u?.promptTokens !== undefined) usage.promptTokens = u.promptTokens;
            if (u?.completionTokens !== undefined) usage.completionTokens = u.completionTokens;
            break;
          }
          case 'content_block_start': {
            const index = Number(json.index ?? 0);
            const block = json.content_block || {};
            if (block.type === 'tool_use') {
              const acc: ToolAcc = { id: block.id || `call_${index}`, name: block.name || '', args: '', ended: false };
              toolBlocks.set(index, acc);
              yield { type: 'tool_call_start', index, id: acc.id, name: acc.name };
              if (block.input && Object.keys(block.input).length > 0) {
                const initial = JSON.stringify(block.input);
                acc.args = initial;
                yield { type: 'tool_call_delta', index, argumentsDelta: initial };
              }
            } else if (block.type === 'text' && block.text) {
              yield { type: 'text_delta', text: String(block.text) };
            }
            break;
          }
          case 'content_block_delta': {
            const index = Number(json.index ?? 0);
            const delta = json.delta || {};
            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
              yield { type: 'text_delta', text: delta.text };
            } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
              const acc = toolBlocks.get(index);
              if (acc) {
                acc.args += delta.partial_json;
                yield { type: 'tool_call_delta', index, argumentsDelta: delta.partial_json };
              }
            }
            // thinking_delta / signature_delta are intentionally ignored (no hidden reasoning is displayed).
            break;
          }
          case 'content_block_stop': {
            const index = Number(json.index ?? 0);
            const acc = toolBlocks.get(index);
            if (acc && !acc.ended) {
              acc.ended = true;
              yield { type: 'tool_call_end', index, id: acc.id, name: acc.name, arguments: acc.args || '{}' };
            }
            break;
          }
          case 'message_delta': {
            if (json.delta?.stop_reason) finishReason = json.delta.stop_reason;
            const u = parseUsage(json);
            if (u?.completionTokens !== undefined) usage.completionTokens = u.completionTokens;
            if (u?.promptTokens !== undefined && usage.promptTokens === undefined) usage.promptTokens = u.promptTokens;
            break;
          }
          case 'message_stop': {
            doneEmitted = true;
            break;
          }
          case 'error': {
            const err = json.error || {};
            throw new ProviderError(err.type === 'authentication_error' ? 'AUTH' : 'SERVER', err.message || 'Anthropic stream error');
          }
          default:
            break;
        }
        if (doneEmitted) break;
      }
      for (const [index, acc] of [...toolBlocks.entries()].sort((a, b) => a[0] - b[0])) {
        if (!acc.ended) {
          acc.ended = true;
          yield { type: 'tool_call_end', index, id: acc.id, name: acc.name, arguments: acc.args || '{}' };
        }
      }
      if (usage.promptTokens !== undefined || usage.completionTokens !== undefined) {
        yield { type: 'usage', promptTokens: usage.promptTokens, completionTokens: usage.completionTokens };
      }
      yield { type: 'done', finishReason };
    } catch (err) {
      if (req.signal?.aborted || (err as any)?.name === 'AbortError') throw new ProviderError('ABORTED', 'Request was cancelled.');
      if (err instanceof ProviderError) throw err;
      throw new ProviderError('NETWORK', `Stream interrupted: ${truncateDetail((err as Error).message || String(err), 200)}`);
    }
  }
}
