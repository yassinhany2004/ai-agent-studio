import crypto from 'node:crypto';
import type {
  ChatMessage,
  ModelPatch,
  ModelPublic,
  Protocol,
  ProviderFetchResult,
  ProviderHeaderRule,
  ProviderPublic,
  RemoteModel,
  TestConnectionResult,
} from '../../shared/types';
import { computeUsage, clampNumber } from '../../shared/tokens';
import type { ModelRow, ProviderRow, StudioDB } from '../db';
import { parseProviderHeaders, toModelPublic, toProviderPublic } from '../db';
import { badRequest, conflict, notFound } from '../errors';
import type { Vault } from '../crypto';
import { maskSecret } from '../crypto';
import { AnthropicAdapter } from './anthropic';
import { GeminiAdapter } from './gemini';
import { OpenAIAdapter } from './openai';
import { ResponsesAdapter } from './responses';
import { ProviderError, errorCodeToMessages, truncateDetail } from './errors';
import type { ChatResult, ProviderAdapter, ProviderChatRequest, ProviderConfig, StreamChunk } from './types';
import { collectStream, sanitizeHeaderRules, sanitizeHeaders } from './types';
import type { FreeProviderConfig } from '../config';
import {
  STUDIO_FREE_PROVIDER_ID,
  isStudioFreeProvider,
  studioFreeStatus,
} from '../studioFree';

export const PROTOCOLS: Protocol[] = ['openai', 'openai-responses', 'anthropic', 'gemini'];
/** Protocols whose endpoint may legitimately run without a key (local servers). */
const PROTOCOLS_WITHOUT_KEY = new Set<Protocol>(['openai', 'openai-responses']);
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ProviderInput {
  name: string;
  baseUrl: string;
  protocol: Protocol;
  apiKey?: string;
  /** Extra request headers the gateway wants. Never carries the key. */
  headers?: Record<string, string>;
  /** Header overrides for specific model families. */
  headerRules?: ProviderHeaderRule[];
}

/** The stored shape of a provider's extra headers, or '{}' when it has none. */
export function headersJson(headers: Record<string, string>, headerRules: ProviderHeaderRule[]): string {
  const cleanHeaders = sanitizeHeaders(headers);
  const cleanRules = sanitizeHeaderRules(headerRules);
  if (!Object.keys(cleanHeaders).length && !cleanRules.length) return '{}';
  return JSON.stringify({ headers: cleanHeaders, headerRules: cleanRules });
}

export function normalizeBaseUrl(raw: string): string {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw badRequest('Base URL must be a valid http(s) URL.', 'INVALID_BASE_URL', 'يجب أن يكون Base URL رابطًا صالحًا يبدأ بـ http أو https.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw badRequest('Base URL must start with http:// or https://.', 'INVALID_BASE_URL', 'يجب أن يبدأ Base URL بـ http:// أو https://.');
  }
  // Strip credentials, query and hash: base URLs must not carry secrets.
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

export class ProviderService {
  readonly adapters: Record<Protocol, ProviderAdapter>;
  private readonly db: StudioDB;
  private readonly vault: Vault;
  /** The studio's own free option, when the environment configures one. */
  private readonly freeProvider?: FreeProviderConfig;

  constructor(db: StudioDB, vault: Vault, freeProvider?: FreeProviderConfig) {
    this.db = db;
    this.vault = vault;
    this.freeProvider = freeProvider;
    this.adapters = {
      openai: new OpenAIAdapter(),
      'openai-responses': new ResponsesAdapter(),
      anthropic: new AnthropicAdapter(),
      gemini: new GeminiAdapter(),
    };
  }

  getAdapter(protocol: Protocol): ProviderAdapter {
    const adapter = this.adapters[protocol];
    if (!adapter) throw badRequest(`Unsupported protocol: ${protocol}`, 'UNSUPPORTED_PROTOCOL');
    return adapter;
  }

  private validate(input: ProviderInput): ProviderInput {
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('Provider name is required.', 'NAME_REQUIRED', 'اسم المزوّد مطلوب.');
    if (name.length > 80) throw badRequest('Provider name is too long (max 80 characters).', 'NAME_TOO_LONG');
    if (!PROTOCOLS.includes(input.protocol)) throw badRequest('Unsupported protocol type.', 'UNSUPPORTED_PROTOCOL', 'نوع البروتوكول غير مدعوم.');
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    // Stored headers are attacker-reachable through the panel, so they are
    // filtered here as well as at request time: nothing may replace the key.
    return {
      name,
      baseUrl,
      protocol: input.protocol,
      apiKey,
      headers: sanitizeHeaders(input.headers),
      headerRules: sanitizeHeaderRules(input.headerRules),
    };
  }

  async resolveConfig(row: ProviderRow): Promise<ProviderConfig> {
    // The studio's own free provider carries no key in the database: its key is
    // read from the environment on every call and its endpoint comes from there
    // too, so nothing in the panel can point the shared key somewhere else.
    let config: ProviderConfig;
    if (isStudioFreeProvider(row)) {
      config = {
        id: row.id,
        name: row.name,
        baseUrl: this.freeProvider?.baseUrl || row.base_url,
        protocol: (this.freeProvider?.protocol as Protocol) || row.protocol,
        apiKey: this.freeProvider?.key || '',
      };
    } else {
      // Headers the gateway wants on every request. Parsed here, on the one path
      // a row becomes a config, so every caller sends them and none has to know.
      const extra = parseProviderHeaders(row.headers_json);
      config = {
        id: row.id,
        name: row.name,
        baseUrl: row.base_url,
        protocol: row.protocol,
        apiKey: this.vault.decrypt(row.api_key_enc),
        headers: extra.headers,
        headerRules: extra.headerRules,
      };
    }
    // Gemini is the only provider whose filters this app can switch: the request
    // body is the switch. A shared provider has no owner, so it reads the global
    // setting instead of an account's.
    if (config.protocol === 'gemini') {
      const value = row.owner_id
        ? await this.db.getUserSetting(row.owner_id, 'gemini_filters_off')
        : await this.db.getSetting('gemini_filters_off');
      if (value === 'true') config.geminiFiltersOff = true;
    }
    return config;
  }

  /**
   * The public shape of a provider. The studio free row reports that a key is
   * configured without ever naming it, and its hint is empty on purpose.
   */
  private toPublic(row: ProviderRow): ProviderPublic {
    const pub = toProviderPublic(row);
    if (isStudioFreeProvider(row)) {
      return { ...pub, hasKey: !!this.freeProvider?.key, keyHint: '' };
    }
    return pub;
  }

  async listProviders(ownerId?: string | null): Promise<ProviderPublic[]> {
    const rows = await this.db.listProviderRows(ownerId);
    const showFree = (await studioFreeStatus(this.db, { freeProvider: this.freeProvider })).available;
    return rows
      .filter((row) => showFree || !isStudioFreeProvider(row))
      .map((row) => this.toPublic(row));
  }

  /**
   * A provider row this account may touch, or a 404. The owner (ownerId null)
   * may touch any; everyone else only the rows they created. It answers 404 for
   * someone else's provider on purpose: a member must not learn that an id
   * exists.
   */
  async assertOwned(providerId: string, ownerId?: string | null): Promise<ProviderRow> {
    const row = await this.db.getProviderRow(providerId);
    if (!row) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
    if (ownerId && row.owner_id !== ownerId) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
    return row;
  }

  /**
   * Use-only access: an account may read and run a provider it owns or one
   * marked shared. Editing, deleting, re-pointing and key changes stay with
   * assertOwned, so a shared row is usable by everyone and mutable by no one
   * but its admin.
   */
  async assertUsable(providerId: string, ownerId?: string | null): Promise<ProviderRow> {
    const row = await this.assertOwned(providerId, ownerId).catch(async (err) => {
      const shared = await this.db.getProviderRow(providerId);
      if (shared && shared.shared && ownerId) return shared;
      throw err;
    });
    return row;
  }

  async getProvider(id: string): Promise<ProviderPublic> {
    const row = await this.db.getProviderRow(id);
    if (!row) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
    if (isStudioFreeProvider(row)) {
      const status = await studioFreeStatus(this.db, { freeProvider: this.freeProvider });
      if (!status.available) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
    }
    return this.toPublic(row);
  }

  async createProvider(input: ProviderInput & { ownerId?: string | null }): Promise<ProviderPublic> {
    const clean = this.validate(input);
    if (!clean.apiKey && !PROTOCOLS_WITHOUT_KEY.has(clean.protocol)) {
      throw badRequest('API key is required for this protocol.', 'API_KEY_REQUIRED', 'مفتاح API مطلوب لهذا البروتوكول.');
    }
    const row = await this.db.createProvider({
      ownerId: input.ownerId ?? null,
      name: clean.name,
      baseUrl: clean.baseUrl,
      protocol: clean.protocol,
      apiKeyEnc: clean.apiKey ? this.vault.encrypt(clean.apiKey) : '',
      keyHint: maskSecret(clean.apiKey),
      headersJson: headersJson(clean.headers || {}, clean.headerRules || []),
    });
    return toProviderPublic(row);
  }

  async updateProvider(id: string, patch: Partial<ProviderInput> & { fetchModels?: boolean }, ownerId?: string | null): Promise<ProviderFetchResult & { provider: ProviderPublic }> {
    const row = await this.assertOwned(id, ownerId);
    if (isStudioFreeProvider(row)) {
      throw badRequest(
        'The studio free provider is managed by the server environment, not from the panel.',
        'STUDIO_FREE_MANAGED',
        'المزوّد المجاني بتاع الاستوديو بيتظبط من إعدادات السيرفر، مش من اللوحة.',
      );
    }
    const existingKey = this.vault.decrypt(row.api_key_enc);
    const storedExtra = parseProviderHeaders(row.headers_json);
    const merged: ProviderInput = {
      name: patch.name !== undefined ? patch.name : row.name,
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : row.base_url,
      protocol: patch.protocol !== undefined ? patch.protocol : row.protocol,
      apiKey: patch.apiKey !== undefined && patch.apiKey !== '' ? patch.apiKey : existingKey,
      headers: patch.headers !== undefined ? patch.headers : storedExtra.headers,
      headerRules: patch.headerRules !== undefined ? patch.headerRules : storedExtra.headerRules,
    };
    const clean = this.validate(merged);
    if (!clean.apiKey && !PROTOCOLS_WITHOUT_KEY.has(clean.protocol)) {
      throw badRequest('API key is required for this protocol.', 'API_KEY_REQUIRED', 'مفتاح API مطلوب لهذا البروتوكول.');
    }
    const keyChanged = !!patch.apiKey && patch.apiKey.trim() !== '';
    const updated = await this.db.updateProviderRow(id, {
      name: clean.name,
      baseUrl: clean.baseUrl,
      protocol: clean.protocol,
      apiKeyEnc: keyChanged ? this.vault.encrypt(clean.apiKey!) : row.api_key_enc,
      keyHint: keyChanged ? maskSecret(clean.apiKey) : row.key_hint,
      headersJson: headersJson(clean.headers || {}, clean.headerRules || []),
    })!;
    const provider = toProviderPublic(updated!);
    if (patch.fetchModels) {
      const fetched = await this.fetchAndStoreModelsAsync(id);
      return { provider: fetched.provider, ok: fetched.ok, result: fetched.result, models: fetched.models };
    }
    return { provider, ok: true, result: { ok: true, messageEn: 'Provider saved.', messageAr: 'تم حفظ المزوّد.' } };
  }

  async deleteProvider(id: string, ownerId?: string | null): Promise<void> {
    const row = await this.assertOwned(id, ownerId);
    if (isStudioFreeProvider(row)) {
      throw badRequest(
        'The studio free provider is managed by the server environment, not from the panel.',
        'STUDIO_FREE_MANAGED',
        'المزوّد المجاني بتاع الاستوديو بيتظبط من إعدادات السيرفر، مش من اللوحة.',
      );
    }
    if (!await this.db.deleteProvider(id)) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
  }

  private errorToTestResult(err: unknown, latencyMs?: number): TestConnectionResult {
    if (err instanceof ProviderError) {
      const msgs = errorCodeToMessages(err.code, err.status, err.detail);
      return { ok: false, code: err.code, status: err.status, detail: err.detail, latencyMs, ...msgs };
    }
    return {
      ok: false,
      code: 'UNKNOWN',
      detail: truncateDetail(String((err as Error)?.message || err), 200),
      latencyMs,
      messageEn: 'Connection failed.',
      messageAr: 'فشل الاتصال.',
    };
  }

  async runTest(config: ProviderConfig): Promise<TestConnectionResult> {
    const started = Date.now();
    try {
      const adapter = this.getAdapter(config.protocol);
      const models = await adapter.fetchModels(config);
      const latencyMs = Date.now() - started;
      if (models.length === 0) {
        return {
          ok: true,
          latencyMs,
          models,
          messageEn: 'Connected successfully, but the provider returned an empty model list.',
          messageAr: 'تم الاتصال بنجاح، لكن المزوّد لم يُرجع أي نماذج.',
        };
      }
      return {
        ok: true,
        latencyMs,
        models,
        messageEn: `Connection successful. Found ${models.length} model${models.length === 1 ? '' : 's'}.`,
        messageAr: `تم الاتصال بنجاح. تم العثور على ${models.length} نموذج.`,
      };
    } catch (err) {
      return this.errorToTestResult(err, Date.now() - started);
    }
  }

  async testProviderConfig(input: ProviderInput): Promise<TestConnectionResult> {
    try {
      const clean = this.validate(input);
      if (!clean.apiKey && !PROTOCOLS_WITHOUT_KEY.has(clean.protocol)) {
        return this.errorToTestResult(new ProviderError('NO_KEY', 'API key is required.'));
      }
      return await this.runTest({
        baseUrl: clean.baseUrl,
        protocol: clean.protocol,
        apiKey: clean.apiKey || '',
        headers: clean.headers,
        headerRules: clean.headerRules,
      });
    } catch (err) {
      return this.errorToTestResult(err);
    }
  }

  async testExistingProvider(id: string, ownerId?: string | null): Promise<TestConnectionResult> {
    const row = await this.assertOwned(id, ownerId);
    return this.runTest(await this.resolveConfig(row));
  }

  private async fetchModelsForRow(row: ProviderRow): Promise<{ models: RemoteModel[]; latencyMs: number }> {
    const started = Date.now();
    const adapter = this.getAdapter(row.protocol);
    const models = await adapter.fetchModels(await this.resolveConfig(row));
    return { models, latencyMs: Date.now() - started };
  }

  async fetchAndStoreModelsAsync(id: string, ownerId?: string | null): Promise<ProviderFetchResult & { provider: ProviderPublic }> {
    const row = await this.assertOwned(id, ownerId);
    if (isStudioFreeProvider(row)) {
      throw badRequest(
        'The studio free provider takes its models from the server environment.',
        'STUDIO_FREE_MANAGED',
        'موديلات المزوّد المجاني بتتحدد من إعدادات السيرفر.',
      );
    }
    const started = Date.now();
    try {
      const { models, latencyMs } = await this.fetchModelsForRow(row);
      for (const m of models) await this.db.upsertFetchedModel(id, m);
      await this.db.setProviderModelsStatus(id, Date.now(), null);
      const stored = (await this.db.listModels(id)).map(toModelPublic);
      return {
        ok: true,
        provider: toProviderPublic((await this.db.getProviderRow(id))!),
        models: stored,
        result: {
          ok: true,
          latencyMs,
          models,
          messageEn: `Connection successful. Found ${models.length} model${models.length === 1 ? '' : 's'}.`,
          messageAr: `تم الاتصال بنجاح. تم العثور على ${models.length} نموذج.`,
        },
      };
    } catch (err) {
      const result = this.errorToTestResult(err, Date.now() - started);
      await this.db.setProviderModelsStatus(id, row.models_fetched_at, `${result.code || 'ERROR'}: ${result.messageEn}`);
      return { ok: false, provider: toProviderPublic((await this.db.getProviderRow(id))!), result };
    }
  }

  // -------------------------------------------------------------------------
  // Models
  // -------------------------------------------------------------------------

  async listModels(providerId?: string, ownerId?: string | null): Promise<ModelPublic[]> {
    if (providerId) {
      await this.assertUsable(providerId, ownerId);
      if (providerId === STUDIO_FREE_PROVIDER_ID) {
        const status = await studioFreeStatus(this.db, { freeProvider: this.freeProvider });
        if (!status.available) throw notFound('Provider not found.', 'PROVIDER_NOT_FOUND', 'المزوّد غير موجود.');
      }
      return (await this.db.listModels(providerId)).map(toModelPublic);
    }
    const showFree = (await studioFreeStatus(this.db, { freeProvider: this.freeProvider })).available;
    return (await this.db.listModelsForOwner(ownerId))
      .filter((row) => showFree || row.provider_id !== STUDIO_FREE_PROVIDER_ID)
      .map(toModelPublic);
  }

  async addManualModel(providerId: string, modelId: string, displayName?: string, ownerId?: string | null): Promise<ModelPublic> {
    await this.assertOwned(providerId, ownerId);
    const id = String(modelId || '').trim();
    if (!id) throw badRequest('Model ID is required.', 'MODEL_ID_REQUIRED', 'معرّف النموذج مطلوب.');
    if (id.length > 200) throw badRequest('Model ID is too long.', 'MODEL_ID_TOO_LONG');
    if (/[\u0000-\u001f]/.test(id)) throw badRequest('Model ID contains invalid characters.', 'MODEL_ID_INVALID');
    const row = await this.db.addManualModel(providerId, id, displayName?.trim() || undefined);
    return toModelPublic(row);
  }

  async updateModel(id: string, patch: ModelPatch, ownerId?: string | null): Promise<ModelPublic> {
    const row = await this.db.getModelRow(id);
    if (!row) throw notFound('Model not found.', 'MODEL_NOT_FOUND', 'النموذج غير موجود.');
    if (ownerId) await this.assertOwned(row.provider_id, ownerId);
    const clean: ModelPatch = {};
    if (patch.displayName !== undefined) clean.displayName = String(patch.displayName).trim().slice(0, 160) || row.model_id;
    if (patch.contextWindow !== undefined) clean.contextWindow = Math.round(clampNumber(patch.contextWindow, 1024, 10_000_000, row.context_window));
    if (patch.maxOutputTokens !== undefined) clean.maxOutputTokens = Math.round(clampNumber(patch.maxOutputTokens, 64, 1_000_000, row.max_output_tokens));
    if (patch.temperature !== undefined) clean.temperature = clampNumber(patch.temperature, 0, 2, row.temperature);
    if (patch.maxTokens !== undefined) clean.maxTokens = Math.round(clampNumber(patch.maxTokens, 1, 1_000_000, row.max_tokens));
    if (patch.topP !== undefined) clean.topP = clampNumber(patch.topP, 0, 1, row.top_p);
    if (patch.streaming !== undefined) clean.streaming = !!patch.streaming;
    if (patch.toolCalling !== undefined) clean.toolCalling = !!patch.toolCalling;
    if (patch.inputPrice !== undefined) clean.inputPrice = clampNumber(patch.inputPrice, 0, 100_000, row.input_price);
    if (patch.outputPrice !== undefined) clean.outputPrice = clampNumber(patch.outputPrice, 0, 100_000, row.output_price);
    return toModelPublic((await this.db.updateModel(id, clean))!);
  }

  async deleteModel(id: string, ownerId?: string | null): Promise<void> {
    if (ownerId) {
      const row = await this.db.getModelRow(id);
      if (!row) throw notFound('Model not found.', 'MODEL_NOT_FOUND', 'النموذج غير موجود.');
      await this.assertOwned(row.provider_id, ownerId);
    }
    if (!await this.db.deleteModel(id)) throw notFound('Model not found.', 'MODEL_NOT_FOUND', 'النموذج غير موجود.');
  }

  // -------------------------------------------------------------------------
  // Completions (stream, non-stream and local cache)
  // -------------------------------------------------------------------------

  async *streamChat(
    providerId: string,
    modelId: string,
    request: Omit<ProviderChatRequest, 'model'> & { model?: string },
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const { row, config, model } = await this.resolveModel(providerId, modelId);
    const adapter = this.getAdapter(row.protocol);
    const req: ProviderChatRequest = {
      ...request,
      model: model.model_id,
      maxTokens: Math.min(request.maxTokens || model.max_tokens, model.max_output_tokens || request.maxTokens || 4096),
      temperature: request.temperature ?? model.temperature,
      topP: request.topP ?? model.top_p,
      promptCaching: request.promptCaching ?? true,
    };
    yield* adapter.streamChat(config, req);
  }

  async collectChat(
    providerId: string,
    modelId: string,
    request: Omit<ProviderChatRequest, 'model'> & { model?: string },
    signal?: AbortSignal,
  ): Promise<ChatResult> {
    const { config, model } = await this.resolveModel(providerId, modelId);
    const stream = this.streamChat(providerId, modelId, { ...request, signal: signal || request.signal });
    const result = await collectStream(stream);
    return this.priceResult(result, model);
  }

  async priceResult(result: ChatResult, model: ModelRow): Promise<ChatResult> {
    const usage = computeUsage({
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      inputPrice: model.input_price,
      outputPrice: model.output_price,
      estimated: result.usage.estimated,
    });
    return { ...result, usage };
  }

  private async resolveModel(providerId: string, modelId: string, ownerId?: string | null): Promise<{ row: ProviderRow; model: ModelRow; config: ProviderConfig }> {
    const row = await this.db.getProviderRow(providerId);
    if (!row) throw new ProviderError('NOT_FOUND', 'The selected provider no longer exists.');
    // A run may only use a provider its own account owns; the owner runs on
    // anything. Without this, an id alone would be enough to spend someone
    // else's key.
    if (ownerId && row.owner_id !== ownerId && !row.shared) throw new ProviderError('NOT_FOUND', 'The selected provider no longer exists.');
    // The studio free option is checked on every call, not only when the picker
    // was drawn: switching it off has to stop a chat that is already open.
    if (isStudioFreeProvider(row)) {
      const status = await studioFreeStatus(this.db, { freeProvider: this.freeProvider });
      if (!status.available) {
        throw status.configured
          ? new ProviderError('BLOCKED', 'The studio free option is turned off on this server. Pick another model or add your own provider key.')
          : new ProviderError('NO_KEY', 'The studio free option is not configured on this server. Add your own provider key to keep going.');
      }
    }
    const model = await this.db.getModelByProviderModel(providerId, modelId);
    if (!model) throw new ProviderError('NOT_FOUND', `Model "${modelId}" is not configured for provider "${row.name}". Fetch models or add it manually.`);
    return { row, model, config: await this.resolveConfig(row) };
  }

  /**
   * Non-streaming completion with optional exact-match local cache. Used for
   * utility work (titles, summaries, classification) where identical requests
   * are common. Returns cached=true when a previous response was reused.
   */
  async completeUtility(opts: {
    providerId: string;
    modelId: string;
    system: string;
    messages: ChatMessage[];
    maxTokens?: number;
    temperature?: number;
    purpose?: string;
    cache?: boolean;
    signal?: AbortSignal;
  }): Promise<ChatResult & { cached: boolean }> {
    const { row, model, config } = await this.resolveModel(opts.providerId, opts.modelId);
    const payload = {
      providerId: opts.providerId,
      modelId: opts.modelId,
      system: opts.system,
      messages: opts.messages,
      maxTokens: opts.maxTokens ?? Math.min(1024, model.max_output_tokens),
      temperature: opts.temperature ?? 0.2,
    };
    const cacheEnabled = opts.cache !== false && await this.db.getSetting('cache_enabled') !== 'false';
    const key = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    if (cacheEnabled) {
      const hit = await this.db.getCache(key);
      if (hit) {
        try {
          const parsed = JSON.parse(hit) as ChatResult;
          return { ...parsed, cached: true };
        } catch {
          /* ignore corrupt cache entry and recompute */
        }
      }
    }
    const adapter = this.getAdapter(row.protocol);
    const req: ProviderChatRequest = {
      model: model.model_id,
      system: payload.system,
      messages: payload.messages,
      maxTokens: Math.min(payload.maxTokens, model.max_output_tokens || payload.maxTokens),
      temperature: payload.temperature,
      topP: model.top_p,
      stream: false,
      promptCaching: true,
      signal: opts.signal,
    };
    const raw = await adapter.chat(config, req);
    const priced = await this.priceResult(raw, model);
    if (priced.usage.estimated && priced.usage.promptTokens === 0 && priced.usage.completionTokens === 0) {
      // Provider didn't report usage; caller (agent) estimates if needed.
    }
    if (cacheEnabled) {
      try {
        await this.db.setCache(key, JSON.stringify(priced), CACHE_TTL_MS);
      } catch {
        /* cache write failures must never break a call */
      }
    }
    return { ...priced, cached: false } as typeof priced & { cached: boolean };
  }

  // Used by AgentRunner to resolve model settings before a run.
  async resolveModelForRun(providerId: string, modelId: string, ownerId?: string | null): Promise<{ provider: ProviderRow; model: ModelRow; config: ProviderConfig }> {
    const { row, model, config } = await this.resolveModel(providerId, modelId, ownerId);
    return { provider: row, model, config };
  }

  async testAdapterStream(cfg: ProviderConfig, req: ProviderChatRequest): Promise<ChatResult> {
    const adapter = this.getAdapter(cfg.protocol);
    return collectStream(adapter.streamChat(cfg, req));
  }
}
