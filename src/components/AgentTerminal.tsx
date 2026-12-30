import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Play, RefreshCw, ShieldAlert, Square, Terminal as TerminalIcon } from 'lucide-react';
import { useApp } from '../store';

/**
 * An agent's own shell.
 *
 * The shell is a server-side session in the agent's workspace, and its
 * transcript is written to that workspace as the output arrives. This panel is
 * only a window on it: closing the page does not stop a command, and coming back
 * shows everything the shell printed while nobody was looking.
 */

interface TerminalState {
  sessionId: string;
  harness: string;
  key: string;
  cwd: string;
  alive: boolean;
  backlog: string;
  sandbox?: { enabled?: boolean; reason?: string };
}

const dim: CSSProperties = { color: 'var(--text-dim)' };

/** Terminal output arrives with colour and mode escapes; the panel is text. */
function plain(text: string): string {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007]*\u0007/g, '')
    .replace(/\r/g, '');
}

export function AgentTerminal({ agentId, agentName }: { agentId: string; agentName: string }) {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);

  const [state, setState] = useState<TerminalState | null>(null);
  const [out, setOut] = useState('');
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ command: string; reason?: string } | null>(null);
  const boxRef = useRef<HTMLPreElement | null>(null);
  const esRef = useRef<EventSource | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/terminal`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()) as TerminalState;
      setState(next);
      setOut(plain(next.backlog || ''));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [agentId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live output while the panel is open. The shell itself is on the server, so
  // this only decides how fresh the view is.
  useEffect(() => {
    if (!state?.key) return;
    const es = new EventSource(`/api/agents/${encodeURIComponent(agentId)}/terminal/stream`);
    esRef.current = es;
    es.addEventListener('backlog', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { data?: string };
        setOut((prev) => {
        const next = plain(data.data || '');
        return next.length > prev.length ? next : prev;
      });
      } catch {
        /* ignore a malformed frame */
      }
    });
    es.addEventListener('chunk', (ev) => {
      try {
        const chunk = JSON.parse((ev as MessageEvent).data) as { data?: string };
        // Captured so the narrowing survives into the updater callback.
        const text = chunk.data;
        if (text) setOut((prev) => (prev + plain(text)).slice(-200_000));
      } catch {
        /* ignore */
      }
    });
    es.addEventListener('ready', () => {
      setError(null);
      // The stream only carries what happens from now on; the stored buffer is
      // the truth about what happened while the panel was closed.
      void load();
    });
    es.onerror = () => {
      /* the browser retries on its own */
    };
    return () => {
      es.close();
      esRef.current = null;
    };
  }, [agentId, state?.key]);

  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [out]);

  const run = async (cmd: string, approved = false) => {
    const text = cmd.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}/terminal/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: text, approved }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        needsApproval?: boolean;
        reason?: string;
        error?: { message?: string };
      };
      if (res.status === 409 && body.needsApproval) {
        setPending({ command: text, reason: body.reason });
        return;
      }
      if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
      setPending(null);
      setCommand('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const closeShell = async () => {
    try {
      await fetch(`/api/agents/${encodeURIComponent(agentId)}/terminal/close`, { method: 'POST' });
      setOut('');
      setState((s) => (s ? { ...s, alive: false } : s));
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <section style={{ marginTop: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <h3 style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.6, ...dim, margin: 0, display: 'flex', alignItems: 'center', gap: 5 }}>
          <TerminalIcon size={12} /> {L('Terminal', 'الطرفية')}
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
            color: state?.alive ? 'var(--accent)' : 'var(--text-dim)',
          }}
        >
          {state?.alive ? L('shell running', 'الشل شغّال') : L('shell idle', 'الشل مقفول')}
        </span>
        <span style={{ fontSize: 11, ...dim, direction: 'ltr', fontFamily: 'monospace' }}>
          {state?.cwd || '…'}
        </span>
        <span style={{ fontSize: 11, ...dim }}>
          {L('output is saved in the agent workspace', 'المخرجات محفوظة في مساحة الوكيل')}
        </span>
      </div>

      <pre
        ref={boxRef}
        dir="ltr"
        style={{
          margin: 0,
          border: '1px solid var(--border)',
          borderRadius: 10,
          background: '#05080b',
          color: '#d7e6ee',
          padding: 10,
          fontSize: 12,
          lineHeight: 1.45,
          maxHeight: 300,
          minHeight: 120,
          overflow: 'auto',
          textAlign: 'left',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {out || L(`The shell of ${agentName} is ready. Nothing has run yet.`, `طرفية ${agentName} جاهزة. مفيش حاجة اشتغلت لسه.`)}
      </pre>

      {pending && (
        <div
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
            <strong>{L('This command needs your approval', 'الأمر ده محتاج موافقتك')}</strong>
          </div>
          <code style={{ fontSize: 12, direction: 'ltr', textAlign: 'left' }}>{pending.command}</code>
          {pending.reason && <div style={{ fontSize: 11, ...dim }}>{pending.reason}</div>}
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              className="btn btn-primary btn-xs"
              onClick={() => {
                const cmd = pending.command;
                setPending(null);
                void run(cmd, true);
              }}
            >
              {L('Run it', 'شغّله')}
            </button>
            <button className="btn btn-outline btn-xs" onClick={() => setPending(null)}>
              {L('Cancel', 'إلغاء')}
            </button>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
        <input
          className="input"
          style={{ flex: 1, minWidth: 0, direction: 'ltr', textAlign: 'left', fontFamily: 'monospace', fontSize: 12 }}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void run(command);
            }
          }}
          placeholder={L('ls -la  ·  git status  ·  npm test', 'ls -la  ·  git status  ·  npm test')}
        />
        <button className="btn btn-primary btn-sm" onClick={() => void run(command)} disabled={busy || !command.trim()}>
          <Play size={13} /> {L('Run', 'شغّل')}
        </button>
        <button className="btn btn-outline btn-sm" onClick={() => void load()} title={L('Refresh', 'تحديث')}>
          <RefreshCw size={12} /> {L('Refresh', 'تحديث')}
        </button>
        <button className="btn btn-outline btn-sm" onClick={() => void closeShell()}>
          <Square size={12} /> {L('Close shell', 'اقفل الشل')}
        </button>
      </div>
      {error && (
        <p className="hint" style={{ color: '#f87171', marginTop: 6 }}>
          {error}
        </p>
      )}
    </section>
  );
}
