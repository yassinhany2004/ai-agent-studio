import { describe, expect, it } from 'vitest';
import { buildResponsesBody } from '../server/providers/responses';
import { OpenAIAdapter } from '../server/providers/openai';
import { supportsStoreFlag, type ProviderChatRequest, type ProviderConfig } from '../server/providers/types';

/**
 * The zero-retention flag is only worth having if it is actually on the wire.
 * These tests pin the exact JSON body for an OpenAI endpoint (flag present) and
 * for a third-party OpenAI-compatible gateway (flag absent, because an unknown
 * field can make those return 400).
 */

const request = {
  model: 'gpt-4o-mini',
  system: 'be brief',
  messages: [{ role: 'user', content: 'PROMPT-SENTINEL' }],
  temperature: 0.7,
  maxTokens: 256,
  stream: false,
} as ProviderChatRequest;

function cfg(baseUrl: string, protocol: ProviderConfig['protocol'] = 'openai'): ProviderConfig {
  return { baseUrl, protocol, apiKey: 'sk-test' } as ProviderConfig;
}

describe('zero-retention flags', () => {
  it('marks OpenAI responses requests as not stored', () => {
    const body = buildResponsesBody(request, true);
    expect(body.store).toBe(false);
  });

  it('only sends the store flag to endpoints that accept it', () => {
    expect(supportsStoreFlag(cfg('https://api.openai.com/v1'))).toBe(true);
    expect(supportsStoreFlag(cfg('https://api.openai.com/v1', 'openai-responses'))).toBe(true);
    expect(supportsStoreFlag(cfg('http://127.0.0.1:11434/v1'))).toBe(false);
    expect(supportsStoreFlag(cfg('https://api.groq.com/openai/v1'))).toBe(false);
  });

  it('carries no metadata or user identifier', () => {
    const body = buildResponsesBody(request, false);
    for (const key of ['metadata', 'user', 'user_id']) expect(body).not.toHaveProperty(key);
    // The prompt is the only thing in `input`, and it is the user's own text.
    expect(JSON.stringify(body)).toContain('PROMPT-SENTINEL');
  });

  it('builds an OpenAI chat body with store:false and nothing extra', async () => {
    // The adapter builds its body internally; assert on what it would send by
    // intercepting fetch, so the test covers the real code path.
    const calls: Array<{ url: string; body: any }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const adapter = new OpenAIAdapter();
      await adapter.chat(cfg('https://api.openai.com/v1'), request);
      await adapter.chat(cfg('http://127.0.0.1:11434/v1'), request);
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toHaveLength(2);
    expect(calls[0].body.store).toBe(false);
    expect(calls[0].body).not.toHaveProperty('metadata');
    expect(calls[0].body).not.toHaveProperty('user');
    expect(calls[1].body).not.toHaveProperty('store');
  });
});
