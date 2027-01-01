import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Check, Send, ShieldAlert, Square, X } from 'lucide-react';
import { useApp } from '../store';

/**
 * An agent's chat.
 *
 * The thread is the agent's own durable conversation on the server, not a page
 * state: the panel only reads it and asks for the next message. A run keeps
 * going after this panel (or the whole tab) goes away, so coming back shows
 * what the agent finished while nobody was watching, with the times to prove it.
 */

interface ChatMessageRow {
  id: number;
  role: string;
  content: string;
  createdAt: number;
  name?: string | null;
}
interface ApprovalRow {
  approvalId: string;
  tool: string;
  title: string;
  summary: string;
}
interface RunRow {
  id: string;
  status: string;
  title: string;
  startedAt: number;
  endedAt: number | null;
}
interface ChatState {
  sessionId: string;
  running: boolean;
  messages: ChatMessageRow[];
  approvals: ApprovalRow[];
  runs: RunRow[];
  /** Messages sent while the agent was working, waiting their turn. */
  queued?: Array<{ id: string; content: string; createdAt: number }>;
}

const dim: CSSProperties = { color: 'var(--text-dim)' };

function clock(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

export function AgentChat({ agentId, agentName }: { agentId: string; agentName: string }) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);

  const [state, setState] = useState<ChatState | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()) as ChatState;
      setState(next);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  // While the agent is working the panel reads the thread again; the run itself
  // lives on the server, so this only decides how fresh the view is.
  useEffect(() => {
    if (!state?.running) return;
    const timer = setInterval(() => void load(), 1500);
    return () => clearInterval(timer);
  }, [state?.running, load]);

  useEffect(() => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages.length, state?.running]);

  const send = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body?.error?.message || `HTTP ${res.status}`);
      }
      const body = (await res.json().catch(() => ({}))) as { queued?: boolean };
      setDraft('');
      // A message sent mid-run is queued, not refused: it will start by itself,
      // so the composer clears and the chat shows it waiting.
      if (!body?.queued) setState((s) => (s ? { ...s, running: true } : s));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    try {
      await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat/stop`, { method: 'POST' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const decide = async (approvalId: string, decision: 'approve' | 'deny') => {
    try {
      await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const messages = state?.messages || [];
  const lastRun = state?.runs?.[0];
  const resume = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat/resume`, { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        throw new Error(body?.error?.message || `HTTP ${res.status}`);
      }
      setState((s) => (s ? { ...s, running: true } : s));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const cancelQueued = async (itemId: string) => {
    try {
      await fetch(`/api/agents/${encodeURIComponent(agentId)}/chat/queued/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const running = !!state?.running;

  return (
    <section style={{ marginTop: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: 0 }}>
          {L('Chat', 'المحادثة')}
        </h3>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            border: '1px solid var(--border)',
            borderRadius: 999,
            padding: '2px 9px',
            fontSize: 11,
            color: running ? 'var(--accent)' : 'var(--text-dim)',
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: 999,
              background: running ? 'var(--accent)' : 'var(--text-dim)',
              opacity: running ? 1 : 0.5,
            }}
          />
          {running ? L('working now', 'شغّال دلوقتي') : L('idle', 'جاهز')}
        </span>
        {lastRun && (
          <span style={{ fontSize: 11, ...dim }}>
            {L('last run', 'آخر تشغيل')} {clock(lastRun.startedAt)} → {clock(lastRun.endedAt)}
          </span>
        )}
        <span style={{ fontSize: 11, ...dim }}>
          {L('this thread is stored on the server, not in the tab', 'المحادثة دي محفوظة على السيرفر، مش في التاب')}
        </span>
      </div>

      <div
        ref={threadRef}
        style={{
          border: '1px solid var(--border)',
          borderRadius: 12,
          background: 'var(--surface-1)',
          padding: 10,
          display: 'grid',
          gap: 8,
          maxHeight: 340,
          overflowY: 'auto',
        }}
      >
        {!messages.length && (
          <p className="hint" style={{ margin: 0 }}>
            {L(
              `No messages yet. Give ${agentName} a task; it keeps working after you close the tab.`,
              `مفيش رسائل لسه. ادّي ${agentName} مهمة، وهيكمّل شغل بعد ما تقفل التاب.`,
            )}
          </p>
        )}
        {messages.map((m) => {
          const mine = m.role === 'user';
          const body = String(m.content || '');
          return (
            <div key={m.id} style={{ display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start' }}>
              <div
                style={{
                  maxWidth: '82%',
                  background: mine ? 'var(--accent)' : 'var(--surface-2)',
                  color: mine ? '#08131a' : 'var(--text)',
                  borderRadius: 12,
                  padding: '7px 10px',
                  fontSize: 13,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {body || (m.role === 'assistant' ? '…' : '')}
                <div style={{ fontSize: 10, opacity: 0.65, marginTop: 4, textAlign: mine ? 'end' : 'start' }}>
                  {mine ? L('you', 'إنت') : agentName} · {clock(m.createdAt)}
                </div>
              </div>
            </div>
          );
        })}
        {running && (
          <div style={{ fontSize: 12, ...dim }}>
            {agentName} {L('is working…', 'بيشتغل…')}
          </div>
        )}
        {(state?.queued || []).map((q, i) => (
          <div
            key={q.id}
            style={{
              border: '1px dashed var(--border)',
              borderRadius: 10,
              padding: '6px 10px',
              fontSize: 12,
              opacity: 0.85,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
            }}
          >
            <span style={{ ...dim, whiteSpace: 'nowrap' }}>
              {L('queued', 'في الانتظار')} #{i + 1}
            </span>
            <span style={{ flex: 1, minWidth: 0 }}>{q.content}</span>
            <button
              className="btn btn-ghost btn-xs"
              onClick={() => void cancelQueued(q.id)}
              aria-label={L('Cancel', 'إلغاء')}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {!running && state?.runs?.[0]?.status === 'interrupted' && (
        <div
          style={{
            marginTop: 8,
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: '8px 10px',
            display: 'flex',
            gap: 10,
            alignItems: 'center',
            fontSize: 12,
          }}
        >
          <span style={{ flex: 1, ...dim }}>
            {L('The last run was interrupted by a restart.', 'آخر تشغيل اتقطع بسبب إعادة تشغيل.')}
          </span>
          <button className="btn btn-outline btn-xs" disabled={busy} onClick={() => void resume()}>
            {L('Resume', 'كمّل')}
          </button>
        </div>
      )}

      {(state?.approvals || []).map((a) => (
        <div
          key={a.approvalId}
          style={{
            marginTop: 8,
            border: '1px solid #f59e0b',
            borderRadius: 10,
            padding: '8px 10px',
            display: 'grid',
            gap: 6,
            background: 'var(--surface-2)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <ShieldAlert size={14} color="#f59e0b" />
            <strong>{a.title || a.tool}</strong>
          </div>
          <div style={{ fontSize: 12, ...dim }}>{a.summary}</div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="btn btn-primary btn-xs" onClick={() => void decide(a.approvalId, 'approve')}>
              <Check size={12} /> {L('Allow', 'اسمح')}
            </button>
            <button className="btn btn-outline btn-xs" onClick={() => void decide(a.approvalId, 'deny')}>
              <X size={12} /> {L('Refuse', 'ارفض')}
            </button>
          </div>
        </div>
      ))}

      <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'flex-end' }}>
        <textarea
          className="input"
          rows={2}
          style={{ flex: 1, minWidth: 0, resize: 'vertical' }}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder={L('Give the agent a task…', 'ادّي الوكيل مهمة…')}
        />
        {running ? (
          <button className="btn btn-outline btn-sm" onClick={() => void stop()}>
            <Square size={13} /> {L('Stop', 'وقف')}
          </button>
        ) : (
          <button className="btn btn-primary btn-sm" onClick={() => void send()} disabled={busy || !draft.trim()}>
            <Send size={13} /> {L('Send', 'ابعت')}
          </button>
        )}
      </div>
      {error && (
        <p className="hint" style={{ color: '#f87171', marginTop: 6 }}>
          {error}
        </p>
      )}
    </section>
  );
}
