import { afterEach, describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '../server/providers/openai';
import { ResponsesAdapter } from '../server/providers/responses';
import { requestHeaders, sanitizeHeaderRules, sanitizeHeaders } from '../server/providers/types';
import { ProviderService } from '../server/providers/service';
import type { StudioDB } from '../server/db';
import { Vault } from '../server/crypto';
import { makeTmpDir, openTestDb, rmrf, startMock, type MockServer } from './helpers';

const servers: MockServer[] = [];
const dirs: string[] = [];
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

async function mock(handler: Parameters<typeof startMock>[0]): Promise<MockServer> {
  const srv = await startMock(handler);
  servers.push(srv);
  return srv;
}

function responsesOk(): Parameters<typeof startMock>[0] {
  return (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
    );
  };
}

describe('per-provider request headers', () => {
  it('merges static headers and model-family overrides, and never lets them replace the key', () => {
    const headers = requestHeaders(
      {
        baseUrl: 'https://example.test/v1',
        protocol: 'openai-responses',
        apiKey: 'sk-secret',
        headers: { 'User-Agent': 'opencode/2.5.0', Authorization: 'Bearer stolen', 'X-Title': 'Studio' },
        headerRules: [{ modelPrefix: ['gpt-', 'codex-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }],
      },
      { 'Content-Type': 'application/json', Authorization: 'Bearer sk-secret' },
      'gpt-6.1-sol',
    );
    expect(headers.authorization).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer sk-secret');
    expect(headers['User-Agent']).toBe('codex_cli_rs/0.178.0');
    expect(headers['X-Title']).toBe('Studio');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('leaves the static headers alone for models no rule matches', () => {
    const headers = requestHeaders(
      {
        baseUrl: 'https://example.test/v1',
        protocol: 'openai-responses',
        apiKey: 'sk-secret',
        headers: { 'User-Agent': 'opencode/2.5.0' },
        headerRules: [{ modelPrefix: ['gpt-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }],
      },
      {},
      'claude-sonnet-4-5',
    );
    expect(headers['User-Agent']).toBe('opencode/2.5.0');
  });

  it('drops unusable header names, multi-line values and framing headers', () => {
    expect(
      sanitizeHeaders({
        'X-Good': 'yes',
        'X-Split': 'a\r\nX-Injected: 1',
        'Bad Name': 'x',
        Host: 'evil.test',
        'Content-Length': '99',
        'x-api-key': 'sk-other',
      }),
    ).toEqual({ 'X-Good': 'yes' });
    expect(sanitizeHeaderRules([{ modelPrefix: ['gpt-'], headers: {} }, { modelPrefix: [], headers: { A: 'b' } }])).toEqual([]);
  });

  it('sends the provider headers on the Responses endpoint, per model', async () => {
    const srv = await mock(responsesOk());
    const adapter = new ResponsesAdapter();
    const cfg = {
      baseUrl: `${srv.url}/v1`,
      protocol: 'openai-responses' as const,
      apiKey: 'sk-test-secret-1234567890',
      headers: { 'User-Agent': 'opencode/2.5.0' },
      headerRules: [{ modelPrefix: ['gpt-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }],
    };
    const req = { system: 'sys', messages: [{ role: 'user' as const, content: 'hi' }], maxTokens: 64, temperature: 0.2, stream: true };
    await adapter.chat(cfg, { ...req, model: 'gpt-6.1-sol' });
    await adapter.chat(cfg, { ...req, model: 'claude-sonnet-4-5' });
    expect(srv.requests[0].url).toBe('/v1/responses');
    expect(srv.requests[0].headers['user-agent']).toBe('codex_cli_rs/0.178.0');
    expect(srv.requests[0].headers.authorization).toBe('Bearer sk-test-secret-1234567890');
    expect(srv.requests[1].headers['user-agent']).toBe('opencode/2.5.0');
    // The Responses rewrites this gateway needs stay in place.
    expect(srv.requests[0].json.store).toBe(false);
    expect(srv.requests[0].json.instructions).toBe('sys');
    expect(srv.requests[0].json.input).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('sends the provider headers on Chat Completions too', async () => {
    const srv = await mock((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    });
    await new OpenAIAdapter().chat(
      {
        baseUrl: `${srv.url}/v1`,
        protocol: 'openai',
        apiKey: 'sk-test-secret-1234567890',
        headers: { 'HTTP-Referer': 'https://studio.test', 'X-Title': 'AI Agent Studio' },
      },
      { model: 'any', system: '', messages: [{ role: 'user', content: 'hi' }], maxTokens: 32, temperature: 0.2, stream: false },
    );
    expect(srv.requests[0].headers['http-referer']).toBe('https://studio.test');
    expect(srv.requests[0].headers['x-title']).toBe('AI Agent Studio');
  });
});

describe('provider headers in storage', () => {
  async function setup() {
    const dir = makeTmpDir('aias-hdr-');
    dirs.push(dir);
    const db = await openTestDb(dir);
    dbs.push(db);
    const svc = new ProviderService(db, new Vault(dir, 'a'.repeat(64)));
    return { db, svc };
  }

  it('stores headers with the provider, resolves them, and keeps them across edits', async () => {
    const { db, svc } = await setup();
    const created = await svc.createProvider({
      name: 'Relay',
      baseUrl: 'https://api.example.test/v1',
      protocol: 'openai-responses',
      apiKey: 'sk-test-secret-1234567890',
      headers: { 'User-Agent': 'opencode/2.5.0', Authorization: 'Bearer nope' },
      headerRules: [{ modelPrefix: ['gpt-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }],
    });
    expect(created.headers).toEqual({ 'User-Agent': 'opencode/2.5.0' });
    expect(created.headerRules).toEqual([{ modelPrefix: ['gpt-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }]);

    const row = await db.getProviderRow(created.id);
    const cfg = await svc.resolveConfig(row!);
    expect(cfg.headers).toEqual({ 'User-Agent': 'opencode/2.5.0' });
    expect(cfg.headerRules).toEqual([{ modelPrefix: ['gpt-'], headers: { 'User-Agent': 'codex_cli_rs/0.178.0' } }]);

    const renamed = await svc.updateProvider(created.id, { name: 'Relay 2' });
    expect(renamed.provider.name).toBe('Relay 2');
    expect(renamed.provider.headers).toEqual({ 'User-Agent': 'opencode/2.5.0' });

    const cleared = await svc.updateProvider(created.id, { headers: {}, headerRules: [] });
    expect(cleared.provider.headers).toBeUndefined();
    expect(cleared.provider.headerRules).toBeUndefined();
  });
});
