import { afterEach, describe, expect, it } from 'vitest';
import { StudioDB } from '../server/db';
import { EventBus } from '../server/events';
import {
  COMPACTION_KEEP_RATIO,
  COMPACTION_TRIGGER_RATIO,
  MEMORY_MAX_CHARS,
  MIN_COMPACT_MESSAGES,
  buildCompactionPrompt,
  finalizeMemory,
  planCompaction,
  summarizeMessagesExtractively,
  transcriptForSummary,
} from '../server/agent/compaction';
import { buildChatMessages, buildSystemPrompt, renderPersonaPrompt } from '../server/agent/context';
import { buildSessionExport, parseImportedMarkdown, renderSessionMarkdown } from '../server/transfer';
import type { LiveEvent, PersonaPublic, SessionPublic, SkillPublic, StoredMessage } from '../shared/types';
import { makeTmpDir, rmrf, openTestDb } from './helpers';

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
  for (const d of dirs.splice(0)) rmrf(d);
});

type MiniMsg = Pick<StoredMessage, 'role' | 'content' | 'attachments' | 'toolCalls' | 'toolCallId' | 'name'>;

function bigPair(i: number, size = 3600): MiniMsg[] {
  return [
    { role: 'user', content: `Question ${i}: ` + 'u'.repeat(size) },
    { role: 'assistant', content: `Answer ${i}: ` + 'a'.repeat(size) },
  ];
}

describe('compaction planning', () => {
  it('exposes sensible thresholds', async () => {
    expect(COMPACTION_TRIGGER_RATIO).toBeGreaterThan(0.5);
    expect(COMPACTION_TRIGGER_RATIO).toBeLessThan(0.8);
    expect(COMPACTION_KEEP_RATIO).toBeLessThan(COMPACTION_TRIGGER_RATIO);
    expect(MEMORY_MAX_CHARS).toBe(5000);
  });

  it('does nothing when below the trigger threshold', async () => {
    const messages: MiniMsg[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'user', content: 'how are you' },
      { role: 'assistant', content: 'fine' },
    ];
    const plan = planCompaction({ messages, compactedCount: 0, conversationBudget: 100_000 });
    expect(plan.shouldCompact).toBe(false);
    expect(plan.keepFromIndex).toBe(0);
    expect(plan.reason).toBe('below-threshold');
  });

  it('does not compact with fewer than the minimum number of messages', async () => {
    const messages: MiniMsg[] = [
      { role: 'user', content: 'x'.repeat(20_000) },
      { role: 'assistant', content: 'y'.repeat(20_000) },
      { role: 'user', content: 'z'.repeat(100) },
    ];
    expect(messages.length).toBeLessThan(MIN_COMPACT_MESSAGES);
    const plan = planCompaction({ messages, compactedCount: 0, conversationBudget: 2000 });
    expect(plan.shouldCompact).toBe(false);
  });

  it('compacts older turns at a user-message boundary and keeps recent turns', async () => {
    const messages: MiniMsg[] = [];
    for (let i = 1; i <= 6; i++) messages.push(...bigPair(i));
    const plan = planCompaction({ messages, compactedCount: 0, conversationBudget: 3000 });
    expect(plan.shouldCompact).toBe(true);
    expect(plan.keepFromIndex).toBeGreaterThan(0);
    expect(plan.keepFromIndex).toBeLessThan(messages.length);
    expect(messages[plan.keepFromIndex].role).toBe('user');
    expect(plan.compactedCount).toBe(plan.keepFromIndex);
    expect(plan.oldTokens).toBeGreaterThan(0);
    expect(plan.keepTokens).toBeGreaterThan(0);
    expect(plan.oldTokens + plan.keepTokens).toBe(plan.activeTokens);
    // The kept region is the most recent part of the conversation.
    expect(plan.keepFromIndex).toBeGreaterThanOrEqual(messages.length - 4);
    // Subsequent planning uses the new compactedCount; active tokens are now small.
    const next = planCompaction({ messages, compactedCount: plan.compactedCount, conversationBudget: 3000 });
    expect(next.shouldCompact).toBe(false);
    expect(next.keepFromIndex).toBe(plan.compactedCount);
    expect(next.activeTokens).toBeLessThan(plan.activeTokens);
  });

  it('never splits a tool-call/result group because the cut is always at a user message', async () => {
    const messages: MiniMsg[] = [];
    for (let i = 1; i <= 4; i++) messages.push(...bigPair(i));
    // Replace the middle with a tool round: user -> assistant(toolCalls) -> tool -> assistant.
    messages.push(
      { role: 'user', content: 'run a tool please ' + 'q'.repeat(3000) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'list_files', arguments: '{}' }] },
      { role: 'tool', name: 'list_files', toolCallId: 'c1', content: 'out '.repeat(1500) },
      { role: 'assistant', content: 'final answer ' + 'f'.repeat(3000) },
    );
    const plan = planCompaction({ messages, compactedCount: 0, conversationBudget: 2500 });
    expect(plan.shouldCompact).toBe(true);
    expect(messages[plan.keepFromIndex].role).toBe('user');
  });

  it('returns no-boundary when there is no user message to cut at', async () => {
    const messages: MiniMsg[] = [
      { role: 'user', content: 'start ' + 'u'.repeat(4000) },
      { role: 'assistant', content: 'a1 ' + 'a'.repeat(4000) },
      { role: 'assistant', content: 'a2 ' + 'a'.repeat(4000) },
      { role: 'assistant', content: 'a3 ' + 'a'.repeat(4000) },
      { role: 'assistant', content: 'a4 ' + 'a'.repeat(4000) },
    ];
    const plan = planCompaction({ messages, compactedCount: 0, conversationBudget: 2000 });
    expect(plan.shouldCompact).toBe(false);
    expect(plan.reason).toBe('no-boundary');
  });
});

describe('extractive summary and memory', () => {
  const msgs = [
    { role: 'user', content: 'My project is called Nova and it is written in TypeScript.', createdAt: 1 },
    { role: 'assistant', content: 'Great, I will remember that Nova uses TypeScript.', createdAt: 2 },
    { role: 'user', content: 'Please add a dark mode toggle to the settings page.', createdAt: 3 },
    { role: 'assistant', content: 'Added the toggle and verified it with tests.', createdAt: 4 },
    { role: 'user', content: 'Now document the API endpoints in README.', createdAt: 5 },
  ] as unknown as StoredMessage[];

  it('builds a memory block from earlier user and assistant turns', async () => {
    const summary = summarizeMessagesExtractively(msgs);
    expect(summary).toContain('Nova');
    expect(summary).toContain('dark mode toggle');
    expect(summary).toContain('README');
    expect(summary).not.toContain('undefined');
    const withPrev = summarizeMessagesExtractively(msgs.slice(-1), 'PREVIOUS MEMORY: user likes tabs');
    expect(withPrev).toContain('PREVIOUS MEMORY');
  });

  it('finalizeMemory trims to the character cap and keeps existing memory when the new summary is empty', async () => {
    const huge = 'line of memory\n'.repeat(1000);
    const finalized = finalizeMemory(huge);
    expect(finalized.length).toBeLessThanOrEqual(MEMORY_MAX_CHARS);
    expect(finalized).toContain('line of memory');
    expect(finalized).not.toBe(huge.trim());
    expect(finalizeMemory('')).toBe('');
    expect(finalizeMemory('  new memory  ')).toBe('new memory');
    // When a new summary is empty, the extractive fallback keeps prior memory.
    expect(summarizeMessagesExtractively([], 'old memory')).toContain('old memory');
  });

  it('truncates very long transcripts for the LLM summarizer', async () => {
    const long = Array.from({ length: 500 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'x'.repeat(200) })) as unknown as StoredMessage[];
    const t = transcriptForSummary(long, 4000);
    expect(t.length).toBeLessThan(5000);
    expect(t).toContain('earlier transcript truncated');
  });

  it('buildCompactionPrompt includes previous memory and transcript', async () => {
    const prompt = buildCompactionPrompt(msgs, 'Previous facts here');
    expect(prompt).toContain('Previous facts here');
    expect(prompt).toContain('Nova');
  });
});

describe('context building', () => {
  const stored = (role: StoredMessage['role'], content: string, extra: Partial<StoredMessage> = {}): StoredMessage =>
    ({
      id: `msg_${Math.random()}`,
      sessionId: 'ses_test',
      role,
      content,
      createdAt: 1,
      ...extra,
    }) as StoredMessage;

  it('inlines text attachments and keeps only recent image turns', async () => {
    const img = (n: number) => ({ type: 'image' as const, name: `img${n}.png`, mime: 'image/png', dataUrl: `data:image/png;base64,AAAA${n}`, size: 4 });
    const rows: StoredMessage[] = [
      stored('user', 'first', { attachments: [img(1)] }),
      stored('assistant', 'ok 1'),
      stored('user', 'second', { attachments: [img(2)] }),
      stored('assistant', 'ok 2'),
      stored('user', 'third', { attachments: [img(3)] }),
      stored('user', 'fourth with text', {
        attachments: [{ type: 'text', name: 'notes.txt', mime: 'text/plain', text: 'secret notes', size: 13 }],
      }),
      stored('assistant', 'tool caller', { toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }] }),
      stored('tool', 'content of a', { name: 'read_file', toolCallId: 'c1' }),
    ];
    const { messages, omittedImages } = buildChatMessages(rows, 0, { recentImageTurns: 2 });
    expect(omittedImages).toBe(1);
    expect(messages).toHaveLength(rows.length);
    const firstUser = messages[0];
    expect((firstUser.attachments || []).some((a) => a.type === 'image')).toBe(false);
    expect(firstUser.content).toContain('omitted');
    // Images 2 and 3 survive.
    expect(messages[2].attachments?.filter((a) => a.type === 'image')).toHaveLength(1);
    expect(messages[4].attachments?.filter((a) => a.type === 'image')).toHaveLength(1);
    // Text attachment inlined with a clear delimiter.
    expect(messages[5].content).toContain('<attached_file name="notes.txt"');
    expect(messages[5].content).toContain('secret notes');
    // Tool call linkage preserved.
    expect(messages[6].toolCalls?.[0]).toMatchObject({ id: 'c1', name: 'read_file' });
    expect(messages[7]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: 'content of a' });
  });

  it('starts from compactedCount so folded history is not sent again', async () => {
    const rows: StoredMessage[] = [
      stored('user', 'old user'),
      stored('assistant', 'old assistant'),
      stored('user', 'kept user'),
      stored('assistant', 'kept assistant'),
    ];
    const { messages } = buildChatMessages(rows, 2);
    expect(messages.map((m) => m.content)).toEqual(['kept user', 'kept assistant']);
    // Out-of-range compactedCount is clamped safely.
    expect(buildChatMessages(rows, 99).messages).toHaveLength(0);
  });

  it('renders persona template variables and keeps the system prompt sections', async () => {
    const persona = {
      id: 'p1',
      name: 'Test Persona',
      avatar: '🧪',
      description: '',
      systemPrompt: 'Hello {{user_name}}, today is {{date}}. Lang={{language}}.',
      temperature: 0.4,
      enabledSkills: [],
      language: 'en',
      toolPermissions: { read: 'allow', write: 'ask', shell: 'ask', network: 'ask', destructive: 'ask' },
      defaultProviderId: null,
      defaultModelId: null,
      isBuiltin: false,
      createdAt: 0,
      updatedAt: 0,
    } as PersonaPublic;
    const rendered = renderPersonaPrompt(persona.systemPrompt, { userName: 'Layla', language: 'ar', date: '2026-01-02' });
    expect(rendered).toContain('Layla');
    expect(rendered).toContain('Arabic');
    expect(rendered).toContain('2026-01-02');
    expect(rendered).not.toContain('{{user_name}}');
    expect(rendered).not.toMatch(/\{\{date\}\}/);

    const skill: SkillPublic = {
      id: 's1',
      slug: 'apk-re-triage',
      name: 'APK RE Triage',
      description: 'Inspect APK metadata and endpoints.',
      version: '1.0.0',
      instructions: 'TOP SECRET FULL INSTRUCTIONS FOR APK',
      enabled: true,
      source: 'seed',
      resources: [],
      createdAt: 0,
      updatedAt: 0,
    };
    const session = { id: 'ses_1', workspaceDir: '/tmp/ws', mode: 'plan', memory: 'Known facts: user likes Rust.' } as unknown as SessionPublic;
    const system = buildSystemPrompt({
      persona,
      mode: 'plan',
      session,
      settings: { userName: 'Layla', language: 'en' },
      allowedSkills: [skill],
      loadedSkills: [],
      toolNames: ['read_file'],
    });
    expect(system).toContain('PLAN mode');
    expect(system).toContain('Known facts: user likes Rust.');
    expect(system).toContain('/tmp/ws');
    expect(system).toContain('`apk-re-triage`');
    expect(system).toContain('Inspect APK metadata and endpoints.');
    // Progressive disclosure: full instructions must NOT be in the system prompt until loaded.
    expect(system).not.toContain('TOP SECRET FULL INSTRUCTIONS');
    const withLoaded = buildSystemPrompt({
      persona,
      mode: 'plan',
      session,
      settings: { userName: 'Layla', language: 'en' },
      allowedSkills: [skill],
      loadedSkills: [{ skill, reason: 'explicit' }],
      toolNames: ['read_file'],
    });
    expect(withLoaded).toContain('TOP SECRET FULL INSTRUCTIONS');
  });
});

describe('EventBus (persisted vs ephemeral, replay)', () => {
  async function setupBus() {
    const dir = makeTmpDir('aias-ev-');
    dirs.push(dir);
    const db = await openTestDb(dir);
    dbs.push(db);
    const session = await db.createSession({ projectId: 'prj_default', title: 'Events', mode: 'chat', personaId: 'builtin-general-en', providerId: null, modelId: null, workspaceDir: dir, tokenBudget: 10_000 });
    return { db, bus: new EventBus(db), session };
  }

  it('persists events with monotonic sequence numbers and replays backlog before live events', async () => {
    const { db, bus, session } = await setupBus();
    const seen1: LiveEvent[] = [];
    const unsub1 = await bus.subscribe(session.id, 0, (e) => seen1.push(e));
    expect(seen1).toHaveLength(0);
    const e1 = await bus.emit(session.id, 'run_started', { mode: 'chat' });
    const e2 = await bus.emit(session.id, 'assistant_message', { content: 'hi' });
    const eph = await bus.emit(session.id, 'assistant_delta', { delta: 'h' }, { ephemeral: true });
    const e3 = await bus.emit(session.id, 'run_finished', { status: 'done' });
    expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3]);
    expect(eph).toMatchObject({ seq: 0, ephemeral: true });
    expect(seen1.map((e) => e.type)).toEqual(['run_started', 'assistant_message', 'assistant_delta', 'run_finished']);
    expect(seen1[2].ephemeral).toBe(true);
    // Ephemeral events are never written to SQLite.
    const stored = await db.getEvents(session.id, 0, 100);
    expect(stored.map((e) => e.type)).toEqual(['run_started', 'assistant_message', 'run_finished']);
    expect(stored.map((e) => e.seq)).toEqual([1, 2, 3]);

    // A late subscriber with after=2 receives backlog (seq 3) plus later live events only.
    const seen2: LiveEvent[] = [];
    const unsub2 = await bus.subscribe(session.id, 2, (e) => seen2.push(e));
    expect(seen2.map((e) => e.seq)).toEqual([3]);
    expect(bus.subscriberCount(session.id)).toBe(2);
    await bus.emit(session.id, 'status', { state: 'done' });
    expect(seen2.map((e) => e.type)).toEqual(['run_finished', 'status']);
    expect(seen1).toHaveLength(5);
    unsub1();
    unsub2();
    expect(bus.subscriberCount(session.id)).toBe(0);
  });

  it('isolates sessions and ignores listener errors', async () => {
    const { bus, db, session } = await setupBus();
    const other = await db.createSession({ projectId: 'prj_default', title: 'Other', mode: 'chat', personaId: 'builtin-general-en', providerId: null, modelId: null, workspaceDir: '/tmp', tokenBudget: 10_000 });
    const got: LiveEvent[] = [];
    await bus.subscribe(other.id, 0, (e) => got.push(e));
    bus.subscribe(session.id, 0, () => {
      throw new Error('listener boom');
    });
    await expect(bus.emit(session.id, 'status', { state: 'thinking' })).resolves.toBeTruthy();
    await bus.emit(other.id, 'status', { state: 'done' });
    expect(got).toHaveLength(1);
    expect(got[0].data.state).toBe('done');
  });
});

describe('session export / import transfer', () => {
  const session = {
    id: 'ses_x',
    projectId: 'prj_default',
    title: 'Reverse engineering notes',
    mode: 'build',
    personaId: 'builtin-reverse-engineer-en',
    providerId: 'prv_1',
    modelId: 'model-a',
    workspaceDir: '/tmp/ws',
    tokenBudget: 5000,
    memory: 'Remember the API base URL.',
    compactedCount: 2,
    permissionsOverride: { write: 'allow' },
    createdAt: 1000,
    updatedAt: 2000,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cost: 0.001, estimated: false, cacheReadTokens: 0, cacheWriteTokens: 0 },
  } as unknown as SessionPublic;
  const messages: StoredMessage[] = [
    { id: 'm1', sessionId: 'ses_x', role: 'user', content: 'Scan this APK', createdAt: 1001 },
    {
      id: 'm2',
      sessionId: 'ses_x',
      role: 'assistant',
      content: 'I will inspect it.',
      toolCalls: [{ id: 'c1', name: 're_inspect_app', arguments: '{"path":"app.apk"}' }],
      createdAt: 1002,
    },
    { id: 'm3', sessionId: 'ses_x', role: 'tool', name: 're_inspect_app', toolCallId: 'c1', content: 'package: com.example', createdAt: 1003 },
    { id: 'm4', sessionId: 'ses_x', role: 'assistant', content: '## Findings\n\n- Endpoint: `https://api.example.com/v1`\n\n```json\n{"ok":true}\n```', createdAt: 1004 },
    { id: 'm5', sessionId: 'ses_x', role: 'user', content: 'Thanks!', createdAt: 1005 },
  ] as unknown as StoredMessage[];

  it('builds a versioned JSON export with optional events', async () => {
    const withEvents = buildSessionExport(session, messages, { includeEvents: true, events: [] });
    expect(withEvents.format).toBe('ai-agent-studio-session');
    expect(withEvents.version).toBe(1);
    expect(withEvents.session).toMatchObject({ title: 'Reverse engineering notes', mode: 'build', tokenBudget: 5000, memory: 'Remember the API base URL.', compactedCount: 2 });
    expect(withEvents.messages).toHaveLength(5);
    expect(withEvents.messages[1].toolCalls?.[0].name).toBe('re_inspect_app');
    expect(Array.isArray(withEvents.events)).toBe(true);
    const withoutEvents = buildSessionExport(session, messages);
    expect(withoutEvents.events).toBeUndefined();
  });

  it('renders Markdown that round-trips User/Assistant messages and respects code fences', async () => {
    const md = renderSessionMarkdown(session, messages, { personaName: 'Reverse Engineer', modelLabel: 'Mock / model-a' });
    expect(md).toContain('# Reverse engineering notes');
    expect(md).toContain('- **Mode:** build');
    expect(md).toContain('## User');
    expect(md).toContain('## Assistant');
    expect(md).toContain('## Tool (re_inspect_app)');
    const imported = parseImportedMarkdown(md);
    expect(imported.title).toBe('Reverse engineering notes');
    expect(imported.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'user']);
    expect(imported.messages[0].content).toBe('Scan this APK');
    expect(imported.messages[1].content).toContain('I will inspect it.');
    expect(imported.messages[1].content).toContain('re_inspect_app');
    expect(imported.messages[2].content).toContain('## Findings');
    expect(imported.messages[2].content).toContain('```json');
    expect(imported.messages[3].content).toBe('Thanks!');
  });

  it('does not mistake an H2 inside a plain assistant answer for a role switch', async () => {
    const md = '## User\nHi\n\n## Assistant\nSure, here is a section:\n\n## Details\nSome detail text.\n\n## User\nNext question\n';
    const parsed = parseImportedMarkdown(md);
    expect(parsed.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(parsed.messages[1].content).toContain('## Details');
    expect(parsed.messages[2].content).toBe('Next question');
  });

  it('handles empty or message-less Markdown gracefully', async () => {
    expect(parseImportedMarkdown('just some text').messages).toEqual([]);
    expect(parseImportedMarkdown('').messages).toEqual([]);
  });
});
