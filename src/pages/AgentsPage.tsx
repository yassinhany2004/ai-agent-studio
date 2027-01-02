import { useCallback, useEffect, useState } from 'react';
import { Bot, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import { useApp } from '../store';
import { AgentScreen } from '../components/AgentScreen';
import { AgentChannels } from '../components/AgentChannels';
import { AgentFiles } from '../components/AgentFiles';
import { AgentChat } from '../components/AgentChat';
import { AgentTerminal } from '../components/AgentTerminal';
import { AgentTrail } from '../components/AgentTrail';
import { formatRelative } from '../lib/format';

/**
 * Agents.
 *
 * Each agent is a named worker with its own workspace directory, its own harness
 * (Codex or OpenCode), its own Postgres memory and its own run/step history.
 * This page is the roster plus the board line: who exists, what each is running
 * on, and what it has already done.
 */

interface AgentRow {
  id: string;
  name: string;
  glyph: string;
  personaId: string | null;
  harness: 'codex' | 'opencode';
  workspaceDir: string;
  sessionId: string | null;
  unrestricted: boolean;
  dailyTokenCap: number;
  createdAt: number;
  updatedAt: number;
}
interface MemoryRow { id: string; kind: string; content: string; createdAt: number }
interface RunRow { id: string; status: string; title: string; startedAt: number; endedAt: number | null }
interface StepRow { seq: number; kind: string; title: string; detail: string; createdAt: number }

const card: React.CSSProperties = {
  background: 'var(--surface-1)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 10,
};
const dim: React.CSSProperties = { color: 'var(--text-dim)' };
const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 };
const chip: React.CSSProperties = {
  border: '1px solid var(--border)',
  borderRadius: 999,
  padding: '2px 9px',
  fontSize: 11,
  ...dim,
};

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

  // `silent` skips the spinner: the poll below must not flash the refresh icon
  // and the empty-state line every few seconds.
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const rows = await jget<AgentRow[]>('/api/agents');
      setAgents(rows);
      // The roster card carries each agent's state, so its runs and memory are
      // fetched up front rather than only when a card is opened.
      const pairs = await Promise.all(
        rows.map(async (a) => {
          try {
            const [mem, rn] = await Promise.all([
              jget<MemoryRow[]>(`/api/agents/${a.id}/memory`),
              jget<RunRow[]>(`/api/agents/${a.id}/runs`),
            ]);
            return [a.id, mem, rn] as const;
          } catch {
            return [a.id, null, null] as const;
          }
        }),
      );
      const memMap: Record<string, MemoryRow[]> = {};
      const runMap: Record<string, RunRow[]> = {};
      for (const [id, mem, rn] of pairs) {
        if (mem) memMap[id] = mem;
        if (rn) runMap[id] = rn;
      }
      setMemory(memMap);
      setRuns(runMap);
    } catch (e) {
      pushToast('error', (e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  // A run that is still going has to keep moving on screen. The page used to
  // load once, so a run started here stayed "running" (and kept its live pip) for
  // as long as the tab was open, finished or not.
  const anyRunning = Object.values(runs).some((list) => list.some((r) => r.status === 'running'));
  useEffect(() => {
    if (!anyRunning) return;
    const id = window.setInterval(() => void load(true), 5000);
    return () => window.clearInterval(id);
  }, [anyRunning, load]);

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
      const rows = await jget<MemoryRow[]>(`/api/agents/${id}/memory`);
      setMemory((m) => ({ ...m, [id]: rows }));
    } catch (e) {
      pushToast('error', (e as Error).message);
    }
  };

  const summaryOf = (id: string) => {
    const list = runs[id] || [];
    const live = list.some((r) => r.status === 'running');
    const last = list.slice().sort((x, y) => (y.startedAt || 0) - (x.startedAt || 0))[0];
    return { live, last, memCount: (memory[id] || []).length };
  };

  const runningCount = Object.values(runs).flat().filter((r) => r.status === 'running').length;

  return (
    <div style={{ maxWidth: 1240, margin: '0 auto', padding: '10px 14px 60px' }}>
      <div style={{ ...row, justifyContent: 'space-between', marginBottom: 6 }}>
        <h1 style={{ fontSize: 24, fontWeight: 600, margin: 0 }}>Skydive</h1>
        <button className="btn btn-outline btn-sm" onClick={() => void load()}>
          <RefreshCw size={14} className={loading ? 'spin' : undefined} />
          {L('Refresh', 'تحديث')}
        </button>
      </div>
      <p className="hint" style={{ marginTop: 0, marginBottom: 16 }}>
        {L(
          'Agents · each agent has its own workspace, harness and memory. Runs and steps are kept per agent.',
          'الوكلاء · كل وكيل له مساحة عمل وأداة تشغيل وذاكرة خاصة. تُحفظ التشغيلات والخطوات لكل وكيل على حدة.',
        )}
      </p>

      <div style={{ ...card, ...row, marginBottom: 14 }}>
        <input
          className="input"
          style={{ flex: '1 1 180px', minWidth: 0 }}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void create();
          }}
          placeholder={L('Agent name', 'اسم الوكيل')}
        />
        <select
          className="input"
          style={{ flex: '0 0 auto' }}
          value={harness}
          onChange={(e) => setHarness(e.target.value as 'codex' | 'opencode')}
        >
          <option value="codex">Codex</option>
          <option value="opencode">OpenCode</option>
        </select>
        <button className="btn btn-primary btn-sm" onClick={() => void create()} disabled={busy || !name.trim()}>
          <Plus size={14} />
          {L('Create agent', 'إنشاء وكيل')}
        </button>
      </div>

      <div style={{ ...row, marginBottom: 14 }}>
        <span style={chip}>
          {agents.length} {agents.length === 1 ? L('agent', 'وكيل') : L('agents', 'وكلاء')}
        </span>
        <span style={chip}>
          {runningCount} {L('running now', 'قيد التشغيل الآن')}
        </span>
      </div>

      {loading && !agents.length && <p className="hint">{L('Loading…', 'جارٍ التحميل…')}</p>}
      {!loading && !agents.length && (
        <div style={{ ...card, textAlign: 'center', ...dim }}>
          {L('No agents yet. Create one above.', 'لا يوجد وكلاء بعد. أنشئ واحداً بالأعلى.')}
        </div>
      )}

      <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))' }}>
        {agents.map((a) => {
          const s = summaryOf(a.id);
          return (
          <div key={a.id} style={open === a.id ? { ...card, gridColumn: '1 / -1' } : card}>
            <div style={row}>
              <span
                style={{
                  display: 'grid',
                  placeItems: 'center',
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  background: 'var(--surface-2)',
                  color: 'var(--accent)',
                }}
              >
                <Bot size={18} />
              </span>
              <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                <div style={row}>
                  <input
                    defaultValue={a.name}
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== a.name) void patch(a.id, { name: v });
                    }}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--text)',
                      fontSize: 15,
                      fontWeight: 600,
                      padding: 0,
                      minWidth: 0,
                      maxWidth: 200,
                    }}
                  />
                  <span style={{ ...chip, textTransform: 'uppercase', letterSpacing: 0.4 }}>{a.harness}</span>
                  {a.unrestricted && (
                    <span style={{ ...chip, color: '#f59e0b', borderColor: '#f59e0b' }}>
                      <Zap size={10} style={{ verticalAlign: -1 }} /> {L('unrestricted', 'بلا قيود')}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 11, ...dim, marginTop: 3, wordBreak: 'break-all' }}>{a.id}</div>
                <div style={{ ...row, marginTop: 6, gap: 6 }}>
                  <span
                    style={{
                      ...chip,
                      color: s.live ? 'var(--accent)' : undefined,
                      borderColor: s.live ? 'var(--accent)' : undefined,
                    }}
                  >
                    {s.live ? L('running', 'قيد التشغيل') : L('idle', 'جاهز')}
                  </span>
                  <span style={chip}>
                    {s.last
                      ? `${L('last run', 'آخر تشغيل')} ${formatRelative(s.last.startedAt, lang)}`
                      : L('no runs yet', 'لا توجد تشغيلات بعد')}
                  </span>
                  <span style={chip}>
                    {s.memCount} {L('in memory', 'في الذاكرة')}
                  </span>
                </div>
              </div>
              <select
                className="input"
                style={{ flex: '0 0 auto', padding: '4px 8px', fontSize: 12 }}
                value={a.harness}
                onChange={(e) => void patch(a.id, { harness: e.target.value })}
              >
                <option value="codex">Codex</option>
                <option value="opencode">OpenCode</option>
              </select>
              <button className="btn btn-ghost btn-xs" onClick={() => void expand(a.id)}>
                {open === a.id ? L('Hide', 'إخفاء') : L('Open', 'فتح')}
              </button>
              <button className="btn btn-ghost btn-xs" onClick={() => void remove(a.id)} aria-label={L('Delete', 'حذف')}>
                <Trash2 size={14} />
              </button>
            </div>

            {open === a.id && (
              <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', marginTop: 14 }}>
                <section>
                  <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: '0 0 8px' }}>
                    {L('Memory', 'الذاكرة')}
                  </h3>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 0 }}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void addNote(a.id);
                      }}
                      placeholder={L('Add a note', 'أضف ملاحظة')}
                    />
                    <button className="btn btn-outline btn-xs" onClick={() => void addNote(a.id)}>
                      {L('Add', 'إضافة')}
                    </button>
                  </div>
                  <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0 0', display: 'grid', gap: 6 }}>
                    {(memory[a.id] || []).map((m) => (
                      <li key={m.id} style={{ background: 'var(--surface-2)', borderRadius: 8, padding: '6px 8px', fontSize: 12 }}>
                        <span style={dim}>{m.kind}</span> · {m.content}
                      </li>
                    ))}
                    {!(memory[a.id] || []).length && <li className="hint">{L('Nothing remembered yet.', 'لا يوجد شيء محفوظ بعد.')}</li>}
                  </ul>
                </section>

                <AgentScreen agentId={a.id} agentName={a.name} />

                <AgentTrail agentId={a.id} />

                <section>
                  <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: '0 0 8px' }}>
                    {L('Daily ceiling', 'سقف يومي')}
                  </h3>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      step={1000}
                      defaultValue={a.dailyTokenCap || 0}
                      style={{ width: 130 }}
                      onBlur={(e) => {
                        const next = Math.max(0, Math.round(Number(e.target.value) || 0));
                        if (next !== (a.dailyTokenCap || 0)) void patch(a.id, { dailyTokenCap: next });
                      }}
                    />
                    <span style={{ fontSize: 12, ...dim }}>
                      {L('tokens per day, 0 = no ceiling', 'توكن في اليوم، 0 = بدون سقف')}
                    </span>
                  </div>
                </section>

                <AgentChannels agentId={a.id} />

                <AgentFiles agentId={a.id} />

                <section>
                  <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: '0 0 8px' }}>
                    {L('Runs', 'التشغيلات')}
                  </h3>
                  <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 6 }}>
                    {(runs[a.id] || []).map((r) => (
                      <li key={r.id} style={{ background: 'var(--surface-2)', borderRadius: 8, padding: '6px 8px', fontSize: 12 }}>
                        <button
                          onClick={() => void openRun(a.id, r.id)}
                          style={{ background: 'none', border: 'none', padding: 0, color: 'inherit', cursor: 'pointer', textAlign: 'start', width: '100%' }}
                        >
                          <span style={{ ...chip, marginInlineEnd: 6, color: r.status === 'running' ? 'var(--accent)' : undefined }}>{r.status}</span>
                          {r.title}
                        </button>
                        {steps[r.id] && (
                          <ol style={{ margin: '6px 0 0', paddingInlineStart: 16 }}>
                            {steps[r.id].map((s) => (
                              <li key={s.seq} style={{ fontSize: 11, ...dim }}>
                                {s.title}
                                {s.detail && (
                                  <pre style={{ margin: '3px 0 0', maxHeight: 120, overflow: 'auto', background: 'var(--surface-1)', padding: 6, borderRadius: 6, fontSize: 10 }}>
                                    {s.detail}
                                  </pre>
                                )}
                              </li>
                            ))}
                          </ol>
                        )}
                      </li>
                    ))}
                    {!(runs[a.id] || []).length && <li className="hint">{L('No runs yet.', 'لا توجد تشغيلات بعد.')}</li>}
                  </ul>
                </section>
              </div>
            )}

            {open === a.id && <AgentChat agentId={a.id} agentName={a.name} />}
            {open === a.id && <AgentTerminal agentId={a.id} agentName={a.name} />}
          </div>
          );
        })}
      </div>
    </div>
  );
}
