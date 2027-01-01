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
  parseDataUrl,
  parseToolArguments,
  providerFetch,
  readErrorBody,
  requestHeaders,
  safeJsonParse,
  trimTrailingSlash,
} from './types';

export function geminiBase(baseUrl: string): string {
  const base = trimTrailingSlash(baseUrl);
  try {
    const u = new URL(base);
    if (!u.pathname || u.pathname === '/') return `${base}/v1beta`;
  } catch {
    /* let fetch report the invalid URL */
  }
  return base;
}

function modelName(model: string): string {
  return String(model || '').replace(/^models\//, '');
}

function headers(cfg: ProviderConfig, modelId?: string): Record<string, string> {
  if (!cfg.apiKey) throw new ProviderError('NO_KEY', 'Google Gemini requires an API key.');
  return requestHeaders(cfg, { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey }, modelId);
}

/** Gemini's Schema proto only accepts a subset of JSON Schema. */
export function sanitizeGeminiSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['$schema', '$id', 'additionalProperties', 'default', 'title'].includes(key)) continue;
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeGeminiSchema(v)]));
    } else if (key === 'items') {
      out.items = sanitizeGeminiSchema(value);
    } else if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      out[key] = Array.isArray(value) ? value.map(sanitizeGeminiSchema) : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function toGeminiContents(messages: ChatMessage[]): any[] {
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = [];
  const push = (role: 'user' | 'model', parts: any[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      const parts: any[] = [];
      for (const att of msg.attachments || []) {
        if (att.type !== 'image') continue;
        const parsed = parseDataUrl(att.dataUrl);
        if (parsed) parts.push({ inlineData: { mimeType: parsed.mime, data: parsed.data } });
      }
      if (msg.content) parts.push({ text: msg.content });
      if (!parts.length) parts.push({ text: ' ' });
      push('user', parts);
    } else if (msg.role === 'assistant') {
      const parts: any[] = [];
      if (msg.content) parts.push({ text: msg.content });
      for (const tc of msg.toolCalls || []) {
        parts.push({ functionCall: { name: tc.name, args: parseToolArguments(tc.arguments) } });
      }
      if (!parts.length) parts.push({ text: ' ' });
      push('model', parts);
    } else if (msg.role === 'tool') {
      push('user', [
        {
          functionResponse: {
            name: msg.name || 'tool',
            response: { result: msg.content || '(no output)' },
          },
        },
      ]);
    }
  }
  return contents;
}

/** The categories every Gemini model accepts. */
export const GEMINI_HARM_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
];

/**
 * CIVIC_INTEGRITY arrived with Gemini 1.5. Sending it to a 1.0 model is a 400 on
 * the whole request, so the switch would break every call on an old model rather
 * than loosen its filters. The model name is known before the request is built,
 * so this is decided here - not by retrying a rejected request, which would hide
 * the failure and double the latency.
 */
export function geminiSupportsCivicIntegrity(model: string): boolean {
  const name = modelName(model).toLowerCase();
  const version = /(\d+)\.(\d+)/.exec(name);
  if (version) {
    const major = Number(version[1]);
    const minor = Number(version[2]);
    return major > 1 || (major === 1 && minor >= 5);
  }
  // No dotted version in the id: gemini-pro and gemini-pro-vision are the 1.0
  // pair and reject the category; the unversioned ids still in circulation
  // (gemini-exp-*, preview builds) are newer and accept it.
  return !/^gemini-pro(-vision)?$/.test(name);
}

/** The safetySettings list for a model, or null when the model accepts none. */
export function geminiSafetySettings(model: string): Array<{ category: string; threshold: string }> {
  const categories = geminiSupportsCivicIntegrity(model)
    ? [...GEMINI_HARM_CATEGORIES, 'HARM_CATEGORY_CIVIC_INTEGRITY']
    : [...GEMINI_HARM_CATEGORIES];
  return categories.map((category) => ({ category, threshold: 'BLOCK_NONE' }));
}

/** Exported so a test can assert what actually goes on the wire. */
export function buildBody(req: ProviderChatRequest, cfg?: ProviderConfig): Record<string, any> {
  // Gemini's API has no per-request retention switch: whether a prompt is kept or
  // used for training is decided by the account and tier, not by the body. The
  // request therefore carries nothing beyond the model, the turns and the
  // generation settings - no user id, no labels, no metadata.
  const body: Record<string, any> = {
    contents: toGeminiContents(req.messages),
    generationConfig: {
      temperature: req.temperature,
      maxOutputTokens: req.maxTokens,
    },
  };
  if (typeof req.topP === 'number' && Number.isFinite(req.topP)) body.generationConfig.topP = req.topP;
  if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
  // Only when the account asked for it: with the switch off the body is byte for
  // byte what it was before this setting existed.
  if (cfg?.geminiFiltersOff) {
    body.safetySettings = geminiSafetySettings(req.model);
  }
  if (req.tools?.length) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.parameters),
        })),
      },
    ];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }
  return body;
}

function parseUsageMeta(meta: any): { promptTokens?: number; completionTokens?: number } | null {
  if (!meta || typeof meta !== 'object') return null;
  const prompt = meta.promptTokenCount;
  const completion = meta.candidatesTokenCount ?? meta.outputTokenCount;
  if (prompt === undefined && completion === undefined) return null;
  return {
    promptTokens: typeof prompt === 'number' ? prompt : undefined,
    completionTokens: typeof completion === 'number' ? completion : undefined,
  };
}

function partsToResult(parts: any[]): { text: string; toolCalls: ToolCall[] } {
  let text = '';
  const toolCalls: ToolCall[] = [];
  let idx = 0;
  for (const part of parts || []) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true) continue;
    if (typeof part.text === 'string' && !part.functionCall) text += part.text;
    if (part.functionCall?.name) {
      toolCalls.push({
        id: `call_${part.functionCall.name}_${idx++}`,
        name: String(part.functionCall.name),
        arguments: JSON.stringify(part.functionCall.args ?? {}),
      });
    }
  }
  return { text, toolCalls };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly protocol = 'gemini' as const;
  readonly supportsNativeToolCalls = true;

  async fetchModels(cfg: ProviderConfig, signal?: AbortSignal): Promise<RemoteModel[]> {
    const h = headers(cfg);
    const base = geminiBase(cfg.baseUrl);
    const models: RemoteModel[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const url = `${base}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await providerFetch(url, { headers: h, signal, apiKey: cfg.apiKey });
      if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
      const json: any = await res.json().catch(() => null);
      if (!json || !Array.isArray(json.models)) throw new ProviderError('PARSE', 'Provider returned an invalid model list.');
      for (const item of json.models) {
        const fullName = String(item?.name || '');
        const id = fullName.replace(/^models\//, '');
        if (!id || seen.has(id)) continue;
        if (Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) continue;
        if (/embedding|aqa|imagen|veo/i.test(id) && !/gemini/i.test(id)) continue;
        seen.add(id);
        models.push({
          id,
          displayName: item.displayName || undefined,
          contextWindow: typeof item.inputTokenLimit === 'number' ? item.inputTokenLimit : undefined,
          maxOutputTokens: typeof item.outputTokenLimit === 'number' ? item.outputTokenLimit : undefined,
        });
      }
      if (!json.nextPageToken) break;
      pageToken = json.nextPageToken;
    }
    models.sort((a, b) => a.id.localeCompare(b.id));
    return models;
  }

  async chat(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult> {
    const h = headers(cfg, req.model);
    const url = `${geminiBase(cfg.baseUrl)}/models/${encodeURIComponent(modelName(req.model))}:generateContent`;
    const res = await providerFetch(
      url,
      { method: 'POST', headers: h, body: JSON.stringify(buildBody(req, cfg)), signal: req.signal, apiKey: cfg.apiKey },
      180_000,
    );
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);
    const json: any = await res.json().catch(() => null);
    if (!json) throw new ProviderError('PARSE', 'Provider returned an invalid JSON response.');
    if (json.error) throw errorFromResponse(Number(json.error.code) || 400, JSON.stringify(json), cfg.apiKey);
    const candidate = json.candidates?.[0];
    const result = partsToResult(candidate?.content?.parts || []);
    const u = parseUsageMeta(json.usageMetadata);
    return {
      text: result.text,
      toolCalls: result.toolCalls,
      usage: computeUsage({
        promptTokens: u?.promptTokens || 0,
        completionTokens: u?.completionTokens || 0,
        estimated: !u,
      }),
      finishReason: candidate?.finishReason,
      reportedUsage: u || undefined,
    };
  }

  async *streamChat(cfg: ProviderConfig, req: ProviderChatRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const h = { ...headers(cfg, req.model), Accept: 'text/event-stream' };
    const url = `${geminiBase(cfg.baseUrl)}/models/${encodeURIComponent(modelName(req.model))}:streamGenerateContent?alt=sse`;
    const res = await providerFetch(
      url,
      { method: 'POST', headers: h, body: JSON.stringify(buildBody(req, cfg)), signal: req.signal, apiKey: cfg.apiKey },
      180_000,
    );
    if (!res.ok) throw await readErrorBody(res, cfg.apiKey);

    let usage: { promptTokens?: number; completionTokens?: number } | null = null;
    let finishReason: string | undefined;
    let callCounter = 0;

    const contentType = res.headers.get('content-type') || '';
    try {
      if (!contentType.includes('text/event-stream')) {
        // Non-SSE fallback (some proxies return a JSON array or object).
        const json = await res.json().catch(() => null);
        const chunks: any[] = Array.isArray(json) ? json : json ? [json] : [];
        for (const chunk of chunks) {
          if (chunk?.error) throw errorFromResponse(Number(chunk.error.code) || 400, JSON.stringify(chunk), cfg.apiKey);
          const u = parseUsageMeta(chunk?.usageMetadata);
          if (u) usage = u;
          const candidate = chunk?.candidates?.[0];
          if (candidate?.finishReason) finishReason = candidate.finishReason;
          for (const part of candidate?.content?.parts || []) {
            if (part?.thought === true) continue;
            if (typeof part?.text === 'string') yield { type: 'text_delta', text: part.text };
            if (part?.functionCall?.name) {
              const id = `call_${part.functionCall.name}_${callCounter++}`;
              const args = JSON.stringify(part.functionCall.args ?? {});
              yield { type: 'tool_call_start', index: callCounter - 1, id, name: part.functionCall.name };
              yield { type: 'tool_call_delta', index: callCounter - 1, argumentsDelta: args };
              yield { type: 'tool_call_end', index: callCounter - 1, id, name: part.functionCall.name, arguments: args };
            }
          }
        }
        if (usage) yield { type: 'usage', ...usage };
        yield { type: 'done', finishReason };
        return;
      }

      for await (const msg of parseSSE(res.body!, req.signal)) {
        const data = msg.data.trim();
        if (!data) continue;
        const json = safeJsonParse<any>(data);
        if (!json) continue;
        if (json.error) {
          const code = Number(json.error.code) || 400;
          throw new ProviderError(code === 401 || code === 403 ? 'AUTH' : code === 429 ? 'RATE_LIMIT' : 'SERVER', json.error.message || 'Gemini stream error', code);
        }
        const u = parseUsageMeta(json.usageMetadata);
        if (u) usage = { ...(usage || {}), ...u };
        const candidate = json.candidates?.[0];
        if (!candidate) continue;
        if (candidate.finishReason) finishReason = candidate.finishReason;
        for (const part of candidate.content?.parts || []) {
          if (!part || typeof part !== 'object') continue;
          if (part.thought === true) continue;
          if (typeof part.text === 'string') yield { type: 'text_delta', text: part.text };
          if (part.functionCall?.name) {
            const index = callCounter++;
            const id = `call_${part.functionCall.name}_${index}`;
            const args = JSON.stringify(part.functionCall.args ?? {});
            yield { type: 'tool_call_start', index, id, name: String(part.functionCall.name) };
            yield { type: 'tool_call_delta', index, argumentsDelta: args };
            yield { type: 'tool_call_end', index, id, name: String(part.functionCall.name), arguments: args };
          }
        }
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
