import { describe, expect, it } from 'vitest';
import { AgentRunner } from '../server/agent/runner';

/**
 * A run no longer stops at the tool-round cap and asks the user to type a word.
 * These tests drive the real loop with a model that keeps calling a tool past the
 * old cap of 20 rounds, and check what the user would actually see.
 */

interface Harness {
  runner: AgentRunner;
  messages: any[];
  events: Array<{ type: string; data: any }>;
  modelCalls: () => number;
  finish: () => Promise<void>;
}

function makeRunner(toolRounds: number, opts: { subscriberCount?: () => number } = {}): Harness {
  const messages: any[] = [];
  const events: Array<{ type: string; data: any }> = [];
  let nextId = 1;
  let calls = 0;
  const session = {
    id: 's1', title: 'Long job', mode: 'build', personaId: null,
    providerId: 'p1', modelId: 'm1', ownerId: null, active: false,
    createdAt: Date.now(), updatedAt: Date.now(), budget: 0,
  };
  const anyAsync = () => async () => null;
  const db: any = new Proxy(
    {
      getSession: async () => session,
      getMessages: async () => messages.slice(),
      addMessage: async (row: any) => {
        const saved = { id: nextId++, sessionId: 's1', tokensEst: 0, usage: null, meta: {}, createdAt: Date.now(), ...row };
        messages.push(saved);
        return saved;
      },
      getSetting: async () => null,
      getPersona: async () => null,
      getProviderRow: async () => ({ id: 'p1', name: 'Fake', models_error: null }),
      getUserById: async () => null,
      updateSessionRow: async () => undefined,
      countMessages: async () => messages.length,
      getSessionUsage: async () => ({ tokensUsed: 0, cost: 0, promptTokens: 0, completionTokens: 0, budget: 0 }),
    },
    { get: (t: any, p: string) => (p in t ? t[p] : anyAsync()) },
  );
  const bus: any = {
    emit: async (_sessionId: string, type: string, data: any) => {
      events.push({ type, data });
      return { sessionId: 's1', seq: events.length, type, data, ts: Date.now() };
    },
    subscriberCount: opts.subscriberCount || (() => 1),
    onAny: () => () => {},
  };
  const providers: any = {
    resolveModelForRun: async () => ({
      provider: { id: 'p1', name: 'Fake', protocol: 'openai', base_url: 'http://x', api_key_enc: '' },
      model: {
        provider_id: 'p1', model_id: 'm1', display_name: 'Fake', tool_calling: 1, streaming: 0,
        max_tokens: 4096, max_output_tokens: 4096, temperature: 0, top_p: 1,
      },
    }),
    // Every round up to `toolRounds` asks for the same tool with different
    // arguments, so the repeated-call guard never trips; after that it answers.
    streamChat: async function* () {
      calls += 1;
      const n = calls;
      if (n <= toolRounds) {
        yield { type: 'tool_call_start', index: 0, id: `call_${n}`, name: 'noop_tool' };
        yield { type: 'tool_call_delta', index: 0, argumentsDelta: `{"n":${n}}` };
        yield { type: 'tool_call_end', index: 0, id: `call_${n}`, name: 'noop_tool', arguments: `{"n":${n}}` };
        yield { type: 'usage', promptTokens: 10, completionTokens: 5 };
        yield { type: 'done', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'text_delta', text: `Done after ${toolRounds} tool rounds.` };
      yield { type: 'usage', promptTokens: 10, completionTokens: 5 };
      yield { type: 'done', finishReason: 'stop' };
    },
    completeUtility: async () => ({ text: 'Long job' }),
  };
  const noopTool = {
    name: 'noop_tool', description: 'Does nothing.',
    parameters: { type: 'object', properties: { n: { type: 'number' } } },
    kind: 'read', modes: ['build', 'chat', 'plan'],
    preview: async () => ({ title: 'Noop', summary: '' }),
    execute: async () => ({ output: 'ok' }),
  };
  const tools: any = {
    all: [noopTool], byName: new Map([['noop_tool', noopTool]]),
    forMode: () => [noopTool],
    schemas: () => [{ name: 'noop_tool', description: 'Does nothing.', parameters: noopTool.parameters }],
  };
  const skills: any = new Proxy({ listSkills: async () => [], loadSkill: async () => null }, {
    get: (t: any, p: string) => (p in t ? t[p] : anyAsync()),
  });
  const runner = new AgentRunner({
    db, bus, providers, skills, tools,
    vault: { decrypt: () => '', encrypt: () => '' } as any,
    config: { modelOutputCap: 4096 } as any,
  });
  return {
    runner,
    messages,
    events,
    modelCalls: () => calls,
    finish: async () => {
      const deadline = Date.now() + 20_000;
      while (runner.isRunning('s1') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    },
  };
}

const assistantText = (messages: any[]): string =>
  messages.filter((m) => m.role === 'assistant').map((m) => String(m.content || '')).join('\n');

describe('tool round budget', () => {
  it('keeps going past the old cap of 20 rounds instead of asking for a continue word', async () => {
    const h = makeRunner(24);
    await h.runner.startRun('s1', { language: 'en' });
    await h.finish();

    const executed = h.events.filter((e) => e.type === 'tool_result').length;
    const rollovers = h.events.filter((e) => e.type === 'status' && e.data && e.data.batch);
    const text = assistantText(h.messages);

    expect(executed).toBe(24);
    expect(rollovers.length).toBeGreaterThanOrEqual(1);
    expect(text).not.toMatch(/say "continue"|اكتب "أكمل"|type continue/i);
    expect(text).toContain('Done after 24 tool rounds.');
    expect(h.events.some((e) => e.type === 'run_finished' && e.data?.status === 'done')).toBe(true);
  });

  it('stops at the hard ceiling without asking the user for a word', async () => {
    const h = makeRunner(1000);
    await h.runner.startRun('s1', { language: 'en' });
    await h.finish();

    const text = assistantText(h.messages);
    const finished = h.events.find((e) => e.type === 'run_finished');
    expect(h.modelCalls()).toBeGreaterThan(100);
    expect(text).toMatch(/working limit \(100 tool rounds\)/);
    expect(text).not.toMatch(/say "continue"|اكتب "أكمل"/i);
    expect(finished?.data?.status).toBe('done');
  }, 60_000);
});
