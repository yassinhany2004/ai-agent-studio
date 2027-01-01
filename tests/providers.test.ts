import { afterEach, describe, expect, it } from 'vitest';
import { StudioDB } from '../server/db';
import { Vault, maskSecret, scrubSecret } from '../server/crypto';
import { ProviderService, normalizeBaseUrl } from '../server/providers/service';
import { makeTmpDir, rmrf, startMock, type MockServer, openTestDb } from './helpers';

const dirs: string[] = [];
const servers: MockServer[] = [];
const dbs: StudioDB[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) {
    try {
      await db.close();
    } catch {
      /* ignore */
    }
  }
  while (servers.length) await servers.pop()!.close();
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup() {
  const dir = makeTmpDir('aias-prov-');
  dirs.push(dir);
  const db = await openTestDb(dir);
  dbs.push(db);
  const vault = new Vault(dir, 'a'.repeat(64));
  const svc = new ProviderService(db, vault);
  return { dir, db, vault, svc };
}

async function mock(models: string[] = ['mock-small-mini', 'mock-large-pro']): Promise<MockServer> {
  const srv = await startMock((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      return;
    }
    if (url.pathname === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'utility-answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: { message: 'nope' } }));
  });
  servers.push(srv);
  return srv;
}

describe('Vault (AES-256-GCM)', () => {
  it('round-trips secrets and produces different ciphertexts for identical plaintext', async () => {
    const dir = makeTmpDir('aias-vault-');
    dirs.push(dir);
    const vault = new Vault(dir);
    const a = vault.encrypt('sk-super-secret-value-123');
    const b = vault.encrypt('sk-super-secret-value-123');
    expect(a).not.toBe(b);
    expect(a).not.toContain('sk-super-secret');
    expect(a.startsWith('v1.')).toBe(true);
    expect(vault.decrypt(a)).toBe('sk-super-secret-value-123');
    expect(vault.encrypt('')).toBe('');
    expect(vault.decrypt('')).toBe('');
    // A different master key cannot decrypt the blob.
    const other = new Vault(dir, 'b'.repeat(64));
    expect(() => other.decrypt(a)).toThrow();
  });

  it('rejects tampered ciphertext (GCM auth tag)', async () => {
    const dir = makeTmpDir('aias-vault-');
    dirs.push(dir);
    const vault = new Vault(dir);
    const blob = vault.encrypt('secret');
    const parts = blob.split('.');
    const tampered = [parts[0], parts[1], parts[2], parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA')].join('.');
    expect(() => vault.decrypt(tampered)).toThrow();
  });

  it('masks secrets and scrubs accidental key echoes', async () => {
    expect(maskSecret('sk-abcdefghijklmnop')).toBe('••••••••mnop');
    expect(maskSecret('abcd')).toBe('••••cd');
    expect(maskSecret('ab')).toBe('••••');
    expect(maskSecret('')).toBe('');
    const scrubbed = scrubSecret('Bad key sk-1234567890abcdef and AIza1234567890123456789012345', undefined);
    expect(scrubbed).not.toContain('sk-1234567890abcdef');
    expect(scrubbed).not.toContain('AIza1234567890123456789012345');
    expect(scrubSecret('token is my-secret-xyz', 'my-secret-xyz')).toBe('token is [redacted]');
  });
});

describe('ProviderService', () => {
  it('normalizes base URLs and rejects invalid ones', async () => {
    expect(normalizeBaseUrl('https://api.example.com/v1///')).toBe('https://api.example.com/v1');
    expect(normalizeBaseUrl('https://user:pass@api.example.com/v1?x=1#h')).toBe('https://api.example.com/v1');
    expect(() => normalizeBaseUrl('ftp://example.com')).toThrow();
    expect(() => normalizeBaseUrl('not a url')).toThrow();
  });

  it('stores API keys encrypted and never exposes plaintext in public objects', async () => {
    const { db, svc } = await setup();
    const created = await svc.createProvider({ name: 'Mock', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-plaintext-abcdef123456' });
    expect(created.hasKey).toBe(true);
    expect(created.keyHint).toBe('••••••••3456');
    expect(JSON.stringify(created)).not.toContain('sk-plaintext');
    expect((created as any).apiKeyEnc).toBeUndefined();
    const row = (await db.getProviderRow(created.id))!;
    expect(row.api_key_enc).toMatch(/^v1\./);
    expect(row.api_key_enc).not.toContain('sk-plaintext');
    expect((await svc.resolveConfig(row)).apiKey).toBe('sk-plaintext-abcdef123456');
  });

  it('requires a key for anthropic/gemini but allows keyless OpenAI-compatible endpoints', async () => {
    const { svc } = await setup();
    await expect(svc.createProvider({ name: 'Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: '' })).rejects.toThrow();
    await expect(svc.createProvider({ name: 'Gem', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiKey: '' })).rejects.toThrow();
    const local = await svc.createProvider({ name: 'Local', protocol: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' });
    expect(local.hasKey).toBe(false);
    expect(local.keyHint).toBe('');
  });

  it('updates a provider without clobbering the stored key, and replaces it when a new key is sent', async () => {
    const { db, svc } = await setup();
    const p = await svc.createProvider({ name: 'One', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-first-key-111111' });
    const before = (await db.getProviderRow(p.id))!.api_key_enc;
    const res1 = await svc.updateProvider(p.id, { name: 'One Renamed', baseUrl: 'http://127.0.0.1:2/v1' });
    expect(res1.provider.name).toBe('One Renamed');
    expect((await db.getProviderRow(p.id))!.api_key_enc).toBe(before);
    expect((await svc.resolveConfig((await db.getProviderRow(p.id))!)).apiKey).toBe('sk-first-key-111111');
    const res2 = await svc.updateProvider(p.id, { apiKey: 'sk-second-key-222222' });
    expect(res2.provider.keyHint).toBe('••••••••2222');
    expect((await svc.resolveConfig((await db.getProviderRow(p.id))!)).apiKey).toBe('sk-second-key-222222');
  });

  it('fetches models from the provider, stores them, and reports connection status', async () => {
    const srv = await mock(['mock-small-mini', 'mock-large-pro']);
    const { svc } = await setup();
    const p = await svc.createProvider({ name: 'Local Mock', protocol: 'openai', baseUrl: `${srv.url}/v1`, apiKey: 'sk-mock-12345678' });
    const test = await svc.testExistingProvider(p.id);
    expect(test.ok).toBe(true);
    expect(test.messageEn).toContain('2 models');
    expect(test.messageAr).toContain('نموذج');

    const fetched = await svc.fetchAndStoreModelsAsync(p.id);
    expect(fetched.ok).toBe(true);
    expect(fetched.models!.map((m) => m.modelId).sort()).toEqual(['mock-large-pro', 'mock-small-mini']);
    expect(fetched.provider.modelsFetchedAt).toBeTruthy();
    expect(fetched.provider.modelsError).toBeNull();
    // All fetched models are returned with sensible defaults.
    const models = await svc.listModels(p.id);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ streaming: true, toolCalling: true, source: 'fetched' });
    expect(models[0].contextWindow).toBeGreaterThanOrEqual(1024);
    expect(models[0].maxOutputTokens).toBeGreaterThanOrEqual(64);
    expect(srv.requests[0].headers.authorization).toBe('Bearer sk-mock-12345678');
  });

  it('reports failed connection in both languages and keeps the error on the provider', async () => {
    const srv = await startMock((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    });
    servers.push(srv);
    const { svc, db } = await setup();
    const p = await svc.createProvider({ name: 'Bad', protocol: 'openai', baseUrl: `${srv.url}/v1`, apiKey: 'sk-wrong-key-999999' });
    const test = await svc.testExistingProvider(p.id);
    expect(test.ok).toBe(false);
    expect(test.code).toBe('AUTH');
    expect(test.messageEn.length).toBeGreaterThan(5);
    expect(test.messageAr.length).toBeGreaterThan(5);
    const fetched = await svc.fetchAndStoreModelsAsync(p.id);
    expect(fetched.ok).toBe(false);
    expect((await db.getProviderRow(p.id))!.models_error).toMatch(/^AUTH:/);
    expect((await db.getProviderRow(p.id))!.models_error).not.toContain('sk-wrong-key');
  });

  it('adds manual models, validates updates, and resolves models for runs', async () => {
    const { svc } = await setup();
    const p = await svc.createProvider({ name: 'P', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '' });
    const m = await svc.addManualModel(p.id, 'custom-model', 'Custom Model');
    expect(m).toMatchObject({ providerId: p.id, modelId: 'custom-model', displayName: 'Custom Model' });
    expect((await svc.listModels()).some((x) => x.id === m.id)).toBe(true);
    await expect(svc.addManualModel(p.id, '   ')).rejects.toThrow();
    await expect(svc.addManualModel('prv_missing', 'x')).rejects.toThrow();
    const updated = await svc.updateModel(m.id, {
      temperature: 9,
      topP: -1,
      maxTokens: 2048,
      contextWindow: 64,
      inputPrice: 0.5,
      outputPrice: 1.5,
      toolCalling: false,
    });
    expect(updated.temperature).toBe(2);
    expect(updated.topP).toBe(0);
    expect(updated.maxTokens).toBe(2048);
    expect(updated.contextWindow).toBe(1024);
    expect(updated.inputPrice).toBe(0.5);
    expect(updated.toolCalling).toBe(false);
    const resolved = await svc.resolveModelForRun(p.id, 'custom-model');
    expect(resolved.model.id).toBe(m.id);
    expect(resolved.config.baseUrl).toBe('http://127.0.0.1:1/v1');
    await expect(svc.resolveModelForRun(p.id, 'nope')).rejects.toThrow();
    await svc.deleteModel(m.id);
    expect(await svc.listModels()).toHaveLength(0);
    await expect(svc.deleteModel(m.id)).rejects.toThrow();
  });

  it('caches identical utility requests locally and returns cached=true on repeat', async () => {
    const srv = await mock();
    const { svc, db } = await setup();
    const p = await svc.createProvider({ name: 'Mock', protocol: 'openai', baseUrl: `${srv.url}/v1`, apiKey: 'sk-mock-12345678' });
    const m = await svc.addManualModel(p.id, 'mock-small-mini');
    await db.setSetting('cache_enabled', 'true');
    const opts = {
      providerId: p.id,
      modelId: m.modelId,
      system: 'Summarize.',
      messages: [{ role: 'user' as const, content: 'hello world' }],
      purpose: 'title' as const,
    };
    const first = await svc.completeUtility(opts);
    expect(first.cached).toBe(false);
    expect(first.text).toBe('utility-answer');
    const callsAfterFirst = srv.requests.filter((r) => r.url.endsWith('/chat/completions')).length;
    const second = await svc.completeUtility(opts);
    expect(second.cached).toBe(true);
    expect(second.text).toBe('utility-answer');
    const callsAfterSecond = srv.requests.filter((r) => r.url.endsWith('/chat/completions')).length;
    expect(callsAfterSecond).toBe(callsAfterFirst);
    // Different input => cache miss.
    const third = await svc.completeUtility({ ...opts, messages: [{ role: 'user', content: 'different' }] });
    expect(third.cached).toBe(false);
    expect((await db.getCacheStats()).entries).toBeGreaterThanOrEqual(2);
  });

  it('deletes providers', async () => {
    const { svc } = await setup();
    const p = await svc.createProvider({ name: 'Temp', protocol: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: '' });
    await svc.deleteProvider(p.id);
    expect(await svc.listProviders()).toHaveLength(0);
    await expect(svc.deleteProvider(p.id)).rejects.toThrow();
  });
});
