import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, Plug, RotateCcw, ShieldAlert, SquareTerminal, X } from 'lucide-react';
import { useApp } from '../store';
import { cx } from '../lib/format';

/**
 * Terminal panel.
 *
 * A real PTY on the server, streamed over SSE. Commands typed here go through
 * the server's approval gate; anything it flags needs an explicit approval
 * before it reaches the shell. The panel re-attaches to a running session after
 * a reload because the server keeps the output buffer.
 */

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
}

export function TerminalPage() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const pushToast = useApp((s) => s.pushToast);

  const sessionId = activeSessionId || 'terminal-default';
  const [output, setOutput] = useState('');
  const [connected, setConnected] = useState(false);
  const [cwd, setCwd] = useState('');
  const [command, setCommand] = useState('');
  const [pending, setPending] = useState<{ command: string; reason?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [harness, setHarness] = useState<'codex' | 'opencode'>('codex');
  const outRef = useRef<HTMLPreElement>(null);

  // What the harness prints when it wants a device code: a URL and a short code.
  const deviceAuth = useMemo(() => {
    const tail = stripAnsi(output).slice(-4000);
    const url = /(https?:\/\/[^\s"'<>]+)/g.exec(tail)?.[1] || '';
    const code = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,8})\b/.exec(tail)?.[1] || '';
    return { url, code };
  }, [output]);

  useEffect(() => {
    let alive = true;
    const open = async () => {
      try {
        const res = await fetch('/api/terminal/open', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        if (!res.ok) throw new Error(`open failed: ${res.status}`);
        const info = await res.json();
        if (alive) setCwd(info.cwd || '');
      } catch {
        if (alive) pushToast('error', L('Could not open a terminal', 'تعذّر فتح الطرفية'));
      }
    };
    void open();

    const source = new EventSource(`/api/terminal/stream?sessionId=${encodeURIComponent(sessionId)}`);
    source.addEventListener('ready', () => setConnected(true));
    source.addEventListener('backlog', (event) => {
      const payload = JSON.parse((event as MessageEvent).data);
      setOutput(stripAnsi(String(payload.data || '')));
    });
    source.addEventListener('chunk', (event) => {
      const payload = JSON.parse((event as MessageEvent).data);
      setOutput((prev) => (prev + stripAnsi(String(payload.data || ''))).slice(-120000));
    });
    source.addEventListener('exit', () => {
      setConnected(false);
      source.close();
    });
    source.onerror = () => setConnected(false);
    return () => {
      alive = false;
      source.close();
    };
  }, [sessionId]);

  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [output]);

  const run = useCallback(
    async (text: string, approved = false) => {
      setBusy(true);
      try {
        const res = await fetch('/api/terminal/run', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, command: text, approved }),
        });
        const verdict = await res.json();
        if (verdict.needsApproval && !verdict.accepted) setPending({ command: text, reason: verdict.reason });
        else setPending(null);
      } catch {
        pushToast('error', L('Command did not reach the terminal', 'لم يصل الأمر إلى الطرفية'));
      } finally {
        setBusy(false);
      }
    },
    [sessionId, pushToast, lang],
  );

  const submit = () => {
    const text = command.trim();
    if (!text) return;
    setCommand('');
    void run(text);
  };

  const signInCommand = harness === 'codex' ? 'codex login --device-auth' : 'opencode auth login';
  const startSignIn = () => void run(signInCommand);

  return (
    <div className="terminal-page">
      <header className="terminal-head">
        <div className="terminal-title">
          <SquareTerminal size={20} />
          <div>
            <h1>{L('Terminal', 'الطرفية')}</h1>
            <p className="hint">
              {L(
                'A real shell in this agent’s workspace. Commands that can destroy or publish ask first.',
                'صدفة حقيقية داخل مساحة عمل هذا الوكيل. الأوامر التي قد تُتلف أو تنشر تطلب موافقة أولًا.',
              )}
            </p>
          </div>
        </div>
        <div className="terminal-head-actions">
          <span className={cx('terminal-status', connected ? 'ok' : 'off')}>{connected ? L('connected', 'متصل') : L('offline', 'غير متصل')}</span>
          <select
            className="select terminal-harness"
            value={harness}
            onChange={(e) => setHarness(e.target.value as 'codex' | 'opencode')}
            aria-label={L('Harness', 'الأداة')}
          >
            <option value="codex">Codex CLI</option>
            <option value="opencode">OpenCode</option>
          </select>
          <button type="button" className="btn btn-outline btn-sm" onClick={startSignIn} disabled={!connected || busy}>
            <Plug size={14} /> {L('Sign in', 'تسجيل الدخول')}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              await fetch('/api/terminal/close', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId }),
              });
              setOutput('');
              window.location.reload();
            }}
            title={L('Restart the shell', 'إعادة تشغيل الصدفة')}
          >
            <RotateCcw size={14} />
          </button>
        </div>
      </header>

      {deviceAuth.code && (
        <div className="device-code" role="status">
          <div>
            <span className="device-code-label">{harness === 'codex' ? L('Codex device code', 'رمز جهاز Codex') : L('OpenCode sign-in code', 'رمز دخول OpenCode')}</span>
            <strong className="device-code-value">{deviceAuth.code}</strong>
          </div>
          {deviceAuth.url && (
            <a className="btn btn-primary btn-sm" href={deviceAuth.url} target="_blank" rel="noreferrer">
              {L('Open sign-in page', 'افتح صفحة الدخول')}
            </a>
          )}
        </div>
      )}

      <pre className="terminal-out" ref={outRef} dir="ltr">
        {output || L('Starting the shell…', 'جارٍ تشغيل الصدفة…')}
      </pre>

      {pending && (
        <div className="terminal-approval" role="alert">
          <ShieldAlert size={17} />
          <div>
            <strong>{L('This command needs your approval', 'هذا الأمر يحتاج موافقتك')}</strong>
            <code dir="ltr">{pending.command}</code>
          </div>
          <div className="terminal-approval-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void run(pending.command, true)}>
              {L('Run it', 'نفّذ')}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPending(null)}>
              <X size={14} /> {L('Cancel', 'إلغاء')}
            </button>
          </div>
        </div>
      )}

      <div className="terminal-input-row">
        <span className="terminal-prompt">$</span>
        <input
          className="input mono"
          dir="ltr"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
          placeholder={L('Type a command and press Enter', 'اكتب أمرًا واضغط Enter')}
          spellCheck={false}
        />
        <button type="button" className="btn btn-primary" onClick={submit} disabled={busy || !command.trim()}>
          <Play size={15} /> {L('Run', 'نفّذ')}
        </button>
      </div>
      {cwd && <div className="terminal-cwd mono" dir="ltr">{cwd}</div>}
    </div>
  );
}
