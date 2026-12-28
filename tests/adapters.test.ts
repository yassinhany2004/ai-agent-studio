import { afterEach, describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '../server/providers/openai';
import { AnthropicAdapter, anthropicBase, toAnthropicMessages } from '../server/providers/anthropic';
import { GeminiAdapter, geminiBase, sanitizeGeminiSchema, toGeminiContents } from '../server/providers/gemini';
import { collectStream, type ProviderChatRequest, type ProviderConfig } from '../server/providers/types';
import { ProviderError } from '../server/providers/errors';
import { openAiTextStream, openAiToolCallStream, sseHeaders, sseWrite, startMock, type MockServer } from './helpers';

const servers: MockServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});

async function mock(handler: Parameters<typeof startMock>[0]): Promise<MockServer> {
  const s = await startMock(handler);
  servers.push(s);
  return s;
}

function baseReq(overrides: Partial<ProviderChatRequest> = {}): ProviderChatRequest {
  return {
    model: 'test-model',
    system: 'You are a test assistant.',
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
      { role: 'user', content: 'What is 2+2?' },
    ],
    maxTokens: 512,
    temperature: 0.3,
    stream: true,
    ...overrides,
  };
}

function cfg(url: string, protocol: ProviderConfig['protocol'], apiKey = 'sk-test-secret-1234567890'): ProviderConfig {
  return { baseUrl: url, protocol, apiKey };
}

describe('OpenAI-compatible adapter', () => {
  it('fetches models from /models and sends the bearer token', async () => {
    const srv = await mock((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'zeta-mini' }, { id: 'alpha-pro' }, { id: 'zeta-mini' }] }));
        return;
      }
      res.writeHead(404).end();
    });
    const got = await new OpenAIAdapter().fetchModels(cfg(`${srv.url}/v1`, 'openai'));
    expect(got.map((m) => m.id)).toEqual(['alpha-pro', 'zeta-mini']);
    expect(srv.requests[0].headers.authorization).toBe('Bearer sk-test-secret-1234567890');
  });

  it('streams text deltas and usage over SSE', async () => {
    const srv = await mock((req, res) => {
      openAiTextStream(res, 'The answer is 4.', { prompt_tokens: 21, completion_tokens: 5 });
    });
    const result = await collectStream(
      new OpenAIAdapter().streamChat(cfg(`${srv.url}/v1`, 'openai'), baseReq({ tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } }] })),
      { inputPrice: 1, outputPrice: 2 },
    );
    expect(result.text).toBe('The answer is 4.');
    expect(result.finishReason).toBe('stop');
    expect(result.usage.totalTokens).toBe(26);
    expect(result.usage.estimated).toBe(false);
    expect(result.reportedUsage).toEqual({ promptTokens: 21, completionTokens: 5 });
    const body = srv.requests[0].json;
    expect(srv.requests[0].url).toBe('/v1/chat/completions');
    expect(body.model).toBe('test-model');
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(512);
    expect(body.temperature).toBe(0.3);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('test assistant');
    expect(body.tools[0].function.name).toBe('read_file');
  });

  it('streams tool calls with incremental argument deltas', async () => {
    const srv = await mock((req, res) => {
      openAiToolCallStream(res, { id: 'call_abc', name: 'read_file', arguments: { path: 'src/index.ts' } });
    });
    const result = await collectStream(new OpenAIAdapter().streamChat(cfg(`${srv.url}/v1`, 'openai'), baseReq()));
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({ id: 'call_abc', name: 'read_file' });
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: 'src/index.ts' });
    expect(result.finishReason).toBe('tool_calls');
  });

  it('supports non-streaming chat completions', async () => {
    const srv = await mock((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Non-stream reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        }),
      );
    });
    const res = await new OpenAIAdapter().chat(cfg(`${srv.url}/v1`, 'openai'), baseReq({ stream: false }));
    expect(res.text).toBe('Non-stream reply');
    expect(res.usage.totalTokens).toBe(13);
    expect(srv.requests[0].json.stream).toBe(false);
    expect(srv.requests[0].json.stream_options).toBeUndefined();
  });

  it('maps 401 responses to AUTH errors and scrubs the key from details', async () => {
    const secret = 'sk-leak-me-please-0987654321';
    const srv = await mock((req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${secret}` } }));
    });
    const adapter = new OpenAIAdapter();
    await expect(adapter.fetchModels(cfg(`${srv.url}/v1`, 'openai', secret))).rejects.toMatchObject({ code: 'AUTH' });
    try {
      await adapter.chat(cfg(`${srv.url}/v1`, 'openai', secret), baseReq({ stream: false }));
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).code).toBe('AUTH');
      expect((err as ProviderError).detail || '').not.toContain(secret);
      expect((err as Error).message).not.toContain(secret);
    }
  });
});

describe('Anthropic adapter', () => {
  it('normalizes the base URL to /v1', async () => {
    expect(anthropicBase('https://api.anthropic.com')).toBe('https://api.anthropic.com/v1');
    expect(anthropicBase('https://proxy.example.com/anthropic/v1/')).toBe('https://proxy.example.com/anthropic/v1');
  });

  it('fetches models with x-api-key and anthropic-version headers', async () => {
    const srv = await mock((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'claude-sonnet-test', display_name: 'Claude Sonnet Test', max_input_tokens: 200000, max_tokens: 8192 }],
          has_more: false,
        }),
      );
    });
    const models = await new AnthropicAdapter().fetchModels(cfg(srv.url, 'anthropic', 'sk-ant-test-12345'));
    expect(models).toEqual([{ id: 'claude-sonnet-test', displayName: 'Claude Sonnet Test', contextWindow: 200000, maxOutputTokens: 8192 }]);
    expect(srv.requests[0].url).toBe('/v1/models?limit=1000');
    expect(srv.requests[0].headers['x-api-key']).toBe('sk-ant-test-12345');
    expect(srv.requests[0].headers['anthropic-version']).toBeTruthy();
  });

  it('streams text, tool_use blocks and usage', async () => {
    const srv = await mock((req, res) => {
      sseHeaders(res);
      sseWrite(res, { type: 'message_start', message: { usage: { input_tokens: 33, output_tokens: 1 } } });
      sseWrite(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      sseWrite(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } });
      sseWrite(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'now.' } });
      sseWrite(res, { type: 'content_block_stop', index: 0 });
      sseWrite(res, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } });
      sseWrite(res, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
      sseWrite(res, { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"README.md"}' } });
      sseWrite(res, { type: 'content_block_stop', index: 1 });
      sseWrite(res, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } });
      sseWrite(res, { type: 'message_stop' });
      res.end();
    });
    const result = await collectStream(
      new AnthropicAdapter().streamChat(cfg(srv.url, 'anthropic', 'sk-ant-test-12345'), baseReq({ promptCaching: true, tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object' } }] })),
    );
    expect(result.text).toBe('Checking now.');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({ id: 'toolu_1', name: 'read_file' });
    expect(JSON.parse(result.toolCalls[0].arguments)).toEqual({ path: 'README.md' });
    expect(result.usage.promptTokens).toBe(33);
    expect(result.usage.completionTokens).toBe(12);
    expect(result.finishReason).toBe('tool_use');
    const req = srv.requests[0];
    expect(req.url).toBe('/v1/messages');
    expect(req.headers['x-api-key']).toBe('sk-ant-test-12345');
    expect(req.headers['anthropic-beta']).toContain('prompt-caching');
    expect(req.json.system[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(req.json.max_tokens).toBe(512);
    expect(req.json.tools[0].name).toBe('read_file');
  });

  it('serializes tool results and images into Anthropic content blocks', async () => {
    const out = toAnthropicMessages([
      { role: 'user', content: 'Look' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }] },
      { role: 'tool', content: 'file body', toolCallId: 'call_1', name: 'read_file' },
      {
        role: 'user',
        content: 'What is this?',
        attachments: [{ type: 'image', name: 'p.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA', size: 3 }],
      },
    ]);
    // Anthropic requires alternating roles, so a tool result and the next user
    // turn are merged into a single user message of content blocks.
    expect(out).toHaveLength(3);
    expect(out[1]).toMatchObject({ role: 'assistant' });
    expect(out[1].content[0]).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'read_file' });
    expect(out[2]).toMatchObject({ role: 'user' });
    expect(out[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1' });
    const imgMsg = out[2].content.find((b: any) => b.type === 'image');
    expect(imgMsg.source).toMatchObject({ type: 'base64', media_type: 'image/png', data: 'AAAA' });
    const textBlock = out[2].content.find((b: any) => b.type === 'text');
    expect(textBlock.text).toBe('What is this?');
  });
});

describe('Gemini adapter', () => {
  it('normalizes the base URL to /v1beta only for bare hosts', async () => {
    expect(geminiBase('https://generativelanguage.googleapis.com')).toBe('https://generativelanguage.googleapis.com/v1beta');
    expect(geminiBase('https://proxy.example.com/gemini/v1beta')).toBe('https://proxy.example.com/gemini/v1beta');
  });

  it('strips unsupported JSON-schema keywords for Gemini', async () => {
    const clean = sanitizeGeminiSchema({
      type: 'object',
      additionalProperties: false,
      $schema: 'http://json-schema.org/draft-07/schema#',
      properties: { path: { type: 'string', title: 'Path', default: '' } },
      required: ['path'],
    });
    expect(clean).toEqual({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] });
  });

  it('serializes function calls and function responses', async () => {
    const contents = toGeminiContents([
      { role: 'user', content: 'read something' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      { role: 'tool', content: 'hello', toolCallId: 'c1', name: 'read_file' },
    ]);
    expect(contents[0]).toMatchObject({ role: 'user', parts: [{ text: 'read something' }] });
    expect(contents[1].parts[0]).toMatchObject({ functionCall: { name: 'read_file', args: { path: 'a.txt' } } });
    expect(contents[2].parts[0].functionResponse.name).toBe('read_file');
    expect(contents[2].parts[0].functionResponse.response.result).toBe('hello');
  });

  it('fetches models, filtering non-chat embedding models', async () => {
    const srv = await mock((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
      );
    });
    const models = await new GeminiAdapter().fetchModels(cfg(srv.url, 'gemini', 'AIza-test-key-1234567890'));
    expect(models.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(models[0]).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 65536 });
    expect(srv.requests[0].url).toContain('/v1beta/models?pageSize=1000');
    expect(srv.requests[0].headers['x-goog-api-key']).toBe('AIza-test-key-1234567890');
  });

  it('streams text, function calls and usageMetadata', async () => {
    const srv = await mock((req, res) => {
      sseHeaders(res);
      sseWrite(res, {
        candidates: [{ content: { parts: [{ text: 'Hello ' }], role: 'model' }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 2, totalTokenCount: 16 },
      });
      sseWrite(res, {
        candidates: [{ content: { parts: [{ text: 'world' }], role: 'model' }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 6, totalTokenCount: 20 },
      });
      res.end();
    });
    const result = await collectStream(
      new GeminiAdapter().streamChat(cfg(srv.url, 'gemini', 'AIza-test-key-1234567890'), baseReq({ model: 'gemini-2.5-flash' })),
    );
    expect(result.text).toBe('Hello world');
    expect(result.usage.promptTokens).toBe(14);
    expect(result.usage.completionTokens).toBe(6);
    expect(srv.requests[0].url).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
    expect(srv.requests[0].headers['x-goog-api-key']).toBe('AIza-test-key-1234567890');

    const toolSrv = await mock((req, res) => {
      sseHeaders(res);
      sseWrite(res, {
        candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'package.json' } } }], role: 'model' }, finishReason: 'STOP' }],
      });
      res.end();
    });
    const toolResult = await collectStream(new GeminiAdapter().streamChat(cfg(toolSrv.url, 'gemini', 'AIza-test-key-1234567890'), baseReq({ model: 'gemini-2.5-flash' })));
    expect(toolResult.toolCalls).toHaveLength(1);
    expect(toolResult.toolCalls[0].name).toBe('read_file');
    expect(JSON.parse(toolResult.toolCalls[0].arguments)).toEqual({ path: 'package.json' });
  });

  it('maps 429 responses to RATE_LIMIT', async () => {
    const srv = await mock((req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Quota exceeded' } }));
    });
    await expect(new GeminiAdapter().chat(cfg(srv.url, 'gemini', 'AIza-test-key-1234567890'), baseReq())).rejects.toMatchObject({ code: 'RATE_LIMIT' });
  });
});
