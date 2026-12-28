import { useCallback, useEffect, useState } from 'react';
import { Bot, Cpu, FolderGit2, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import { useApp } from '../store';
import { cx } from '../lib/format';

/**
 * Agents.
 *
 * Each agent is a named worker with its own workspace directory, its own harness
 * (Codex or OpenCode), its own Postgres memory and its own run/step history.
 * This page is the roster plus the board line: who exists, what they are running
 * on right now, and what they have already done.
 */

interface AgentRow {
  id: string;
  name: string;
  glyph: string;
  personaId: string | null;
  harness: 'codex' | 'opencode';
  workspaceDir: string;
  unrestricted: boolean;
  createdAt: number;
  updatedAt: number;
}
interface MemoryRow { id: string; kind: string; content: string; createdAt: number }
interface RunRow { id: string; status: string; title: string; startedAt: number; endedAt: number | null }
interface StepRow { seq: number; kind: string; title: string; detail: string; createdAt: number }

const GLYPHS = ['bot', 'hammer', 'spark', 'search', 'shield', 'wrench'];

async function jget<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function jsend(url: string, method: string, body?: unknown): Promise<Response> {
  return fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function AgentsPage() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const pushToast = useApp((s) => s.pushToast);

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [harness, setHarness] = useState<'codex' | 'opencode'>('codex');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [memory, setMemory] = useState<Record<string, MemoryRow[]>>({});
  const [runs, setRuns] = useState<Record<string, RunRow[]>>({});
  const [steps, setSteps] = useState<Record<string, StepRow[]>>({});
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setAgents(await jget<AgentRow[]>('/api/agents'));
    } catch (e) {
      pushToast('error', (e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      const res = await jsend('/api/agents', 'POST', { name: trimmed, harness, glyph: 'bot' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setName('');
      await load();
      pushToast('success', L('Agent created', 'تم إنشاء الوكيل'));
    } catch (e) {
      pushToast('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const patch = async (id: string, body: Record<string, unknown>) => {
    try {
      const res = await jsend(`/api/agents/${id}`, 'PATCH', body);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const remove = async (id: string) => {
    try {
      const res = await jsend(`/api/agents/${id}`, 'DELETE');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (open === id) setOpen(null);
      await load();
      pushToast('success', L('Agent deleted', 'تم حذف الوكيل'));
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const expand = async (id: string) => {
    if (open === id) {
      setOpen(null);
      return;
    }
    setOpen(id);
    try {
      const [mem, rn] = await Promise.all([
        jget<MemoryRow[]>(`/api/agents/${id}/memory`),
        jget<RunRow[]>(`/api/agents/${id}/runs`),
      ]);
      setMemory((m) => ({ ...m, [id]: mem }));
      setRuns((r) => ({ ...r, [id]: rn }));
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const openRun = async (agentId: string, runId: string) => {
    try {
      const rows = await jget<StepRow[]>(`/api/agents/${agentId}/runs/${runId}/steps`);
      setSteps((s) => ({ ...s, [runId]: rows }));
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const addNote = async (id: string) => {
    const content = note.trim();
    if (!content) return;
    try {
      const res = await jsend(`/api/agents/${id}/memory`, 'POST', { kind: 'note', content });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNote('');
      setMemory((m) => ({ ...m, [id]: undefined as unknown as MemoryRow[] }));
      const rows = await jget<MemoryRow[]>(`/api/agents/${id}/memory`);
      setMemory((m) => ({ ...m, [id]: rows }));
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const running = agents.length ? runs : {};

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pb-24 pt-6 sm:px-6">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight sm:text-3xl">{L('Agents', 'الوكلاء')}</h1>
          <p className="mt-1 text-sm text-muted">
            {L(
              'Each agent has its own workspace, harness and memory. Runs and steps are kept per agent.',
              'كل وكيل له مساحة عمل وأداة تشغيل وذاكرة خاصة. تُحفظ التشغيلات والخطوات لكل وكيل على حدة.',
            )}
          </p>
        </div>
        <button
          onClick={() => void load()}
          className="inline-flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-sm hover:bg-surface-2"
        >
          <RefreshCw className={cx('h-4 w-4', loading && 'animate-spin')} />
          {L('Refresh', 'تحديث')}
        </button>
      </header>

      <div className="mb-6 flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface-1 p-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void create();
          }}
          placeholder={L('Agent name', 'اسم الوكيل')}
          className="min-w-0 flex-1 rounded-xl border border-line bg-surface-2 px-3 py-2 text-sm outline-none focus:border-accent"
        />
        <select
          value={harness}
          onChange={(e) => setHarness(e.target.value as 'codex' | 'opencode')}
          className="rounded-xl border border-line bg-surface-2 px-3 py-2 text-sm outline-none"
        >
          <option value="codex">Codex</option>
          <option value="opencode">OpenCode</option>
        </select>
        <button
          onClick={() => void create()}
          disabled={busy || !name.trim()}
          className="inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
        >
          <Plus className="h-4 w-4" />
          {L('Create agent', 'إنشاء وكيل')}
        </button>
      </div>

      <div className="mb-4 flex flex-wrap gap-2 text-xs text-muted">
        <span className="rounded-full border border-line px-2.5 py-1">{agents.length} {L('agents', 'وكيل')}</span>
        <span className="rounded-full border border-line px-2.5 py-1">
          {Object.values(running).flat().filter((r) => r.status === 'running').length} {L('running now', 'قيد التشغيل الآن')}
        </span>
      </div>

      {loading && !agents.length && <p className="text-sm text-muted">{L('Loading…', 'جارٍ التحميل…')}</p>}
      {!loading && !agents.length && (
        <div className="rounded-2xl border border-dashed border-line p-8 text-center text-sm text-muted">
          {L('No agents yet. Create one above.', 'لا يوجد وكلاء بعد. أنشئ واحداً بالأعلى.')}
        </div>
      )}

      <ul className="space-y-3">
        {agents.map((a) => (
          <li key={a.id} className="rounded-2xl border border-line bg-surface-1">
            <div className="flex flex-wrap items-center gap-3 p-4">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-accent-soft text-accent">
                <Bot className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    defaultValue={a.name}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== a.name) void patch(a.id, { name: v });
                    }}
                    className="min-w-0 rounded-lg bg-transparent font-medium outline-none focus:bg-surface-2 focus:px-2"
                  />
                  <span className="rounded-full border border-line px-2 py-0.5 text-[11px] uppercase tracking-wide text-muted">
                    {a.harness}
                  </span>
                  {a.unrestricted && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-600">
                      <Zap className="h-3 w-3" /> {L('unrestricted', 'بلا قيود')}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-muted">
                  <span className="inline-flex items-center gap-1">
                    <FolderGit2 className="h-3 w-3" /> {a.workspaceDir.split('/').slice(-2).join('/')}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Cpu className="h-3 w-3" /> {a.id}
                  </span>
                </div>
              </div>
              <select
                value={a.harness}
                onChange={(e) => void patch(a.id, { harness: e.target.value })}
                className="rounded-lg border border-line bg-surface-2 px-2 py-1 text-xs"
              >
                <option value="codex">Codex</option>
                <option value="opencode">OpenCode</option>
              </select>
              <button
                onClick={() => void expand(a.id)}
                className="rounded-lg border border-line px-3 py-1.5 text-xs hover:bg-surface-2"
              >
                {open === a.id ? L('Hide', 'إخفاء') : L('Open', 'فتح')}
              </button>
              <button
                onClick={() => void remove(a.id)}
                className="rounded-lg border border-line p-1.5 text-muted hover:text-red-500"
                aria-label={L('Delete agent', 'حذف الوكيل')}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>

            {open === a.id && (
              <div className="grid gap-4 border-t border-line p-4 sm:grid-cols-2">
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                    {L('Memory', 'الذاكرة')}
                  </h3>
                  <div className="flex gap-2">
                    <input
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void addNote(a.id);
                      }}
                      placeholder={L('Add a note', 'أضف ملاحظة')}
                      className="min-w-0 flex-1 rounded-lg border border-line bg-surface-2 px-2 py-1.5 text-xs outline-none"
                    />
                    <button
                      onClick={() => void addNote(a.id)}
                      className="rounded-lg border border-line px-2 py-1.5 text-xs hover:bg-surface-2"
                    >
                      {L('Add', 'إضافة')}
                    </button>
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {(memory[a.id] || []).map((m) => (
                      <li key={m.id} className="rounded-lg bg-surface-2 px-2 py-1.5 text-xs">
                        <span className="text-muted">{m.kind}</span> · {m.content}
                      </li>
                    ))}
                    {!(memory[a.id] || []).length && (
                      <li className="text-xs text-muted">{L('Nothing remembered yet.', 'لا يوجد شيء محفوظ بعد.')}</li>
                    )}
                  </ul>
                </section>

                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                    {L('Runs', 'التشغيلات')}
                  </h3>
                  <ul className="space-y-1.5">
                    {(runs[a.id] || []).map((r) => (
                      <li key={r.id} className="rounded-lg bg-surface-2 px-2 py-1.5 text-xs">
                        <button onClick={() => void openRun(a.id, r.id)} className="w-full text-start">
                          <span className={cx('me-2 rounded px-1.5 py-0.5 text-[10px]', r.status === 'running' ? 'bg-accent-soft text-accent' : 'bg-surface-1 text-muted')}>
                            {r.status}
                          </span>
                          {r.title}
                        </button>
                        {steps[r.id] && (
                          <ol className="mt-1.5 space-y-1 border-s border-line ps-2">
                            {steps[r.id].map((s) => (
                              <li key={s.seq} className="text-[11px] text-muted">
                                <span className="font-mono">{s.seq}</span> {s.title}
                                {s.detail && <pre className="mt-1 max-h-32 overflow-auto rounded bg-surface-1 p-1.5 text-[10px]">{s.detail}</pre>}
                              </li>
                            ))}
                          </ol>
                        )}
                      </li>
                    ))}
                    {!(runs[a.id] || []).length && (
                      <li className="text-xs text-muted">{L('No runs yet.', 'لا توجد تشغيلات بعد.')}</li>
                    )}
                  </ul>
                </section>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
