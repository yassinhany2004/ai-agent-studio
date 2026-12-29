import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Play, Plug, RotateCcw, ShieldAlert, SquareTerminal, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useApp } from '../store';
import { cx } from '../lib/format';

/**
 * Terminal panel.
 *
 * A real PTY on the server rendered by xterm.js, so full-screen TUIs (OpenCode's
 * provider picker, Codex's prompts) repaint in place instead of stacking frames.
 * Keystrokes go straight to the PTY; commands typed into the box below go
 * through the server's approval gate first.
 */

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]/g;

const KEYLESS = ['Anthropic (Claude Pro/Max)', 'OpenAI (ChatGPT Plus/Pro)', 'GitHub Copilot'];

export function TerminalPage() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const pushToast = useApp((s) => s.pushToast);

  const sessionId = activeSessionId || 'terminal-default';
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const mirrorRef = useRef('');
  const [connected, setConnected] = useState(false);
  const [cwd, setCwd] = useState('');
  const [command, setCommand] = useState('');
  const [pending, setPending] = useState<{ command: string; reason?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [harness, setHarness] = useState<'codex' | 'opencode'>('codex');
  const [jail, setJail] = useState<{ enabled: boolean; abi: number | null; reason: string } | null>(null);
  const [mirror, setMirror] = useState('');

  const deviceAuth = useMemo(() => {
    const tail = mirror.slice(-4000);
    const url = /(https?:\/\/[^\s"'<>]+)/g.exec(tail)?.[1] || '';
    const code = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,8})\b/.exec(tail)?.[1] || '';
    return { url, code };
  }, [mirror]);

  // xterm instance, PTY stream and keystrokes
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 12.5,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      scrollback: 5000,
      theme: {
        // Neutral console, accent cursor, and a muted ANSI palette: the default
        // bright green/cyan/yellow made the terminal the loudest screen in the
        // app (mean saturation 0.41 against a 0.40 bar).
        background: '#0b0e0c',
        foreground: '#dfe7e0',
        cursor: '#82d8bc',
        cursorAccent: '#0b0e0c',
        selectionBackground: '#26302a',
        black: '#0b0e0c',
        red: '#d98b8b',
        green: '#8fbf9a',
        yellow: '#c9b27e',
        blue: '#8fa8bf',
        magenta: '#b39cc4',
        cyan: '#8fbfb4',
        white: '#dfe7e0',
        brightBlack: '#6f7b73',
        brightRed: '#e0a0a0',
        brightGreen: '#a3cfae',
        brightYellow: '#d8c493',
        brightBlue: '#a3b8cc',
        brightMagenta: '#c4b0d4',
        brightCyan: '#a3cfc4',
        brightWhite: '#eef3ee',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    const doFit = () => {
      try {
        fit.fit();
      } catch {
        /* the host may be hidden for a frame */
      }
    };
    doFit();
    term.writeln(`\x1b[38;5;99mstudio\x1b[0m ${L('connecting to the shell…', 'جارٍ الاتصال بالصدفة…')}`);

    const resize = () => {
      doFit();
      void fetch('/api/terminal/resize', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, cols: term.cols, rows: term.rows }),
      }).catch(() => undefined);
    };
    window.addEventListener('resize', resize);
    const observer = new ResizeObserver(() => resize());
    observer.observe(host);

    const dataDisposable = term.onData((data) => {
      void fetch('/api/terminal/input', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, data }),
      }).catch(() => undefined);
    });

    void fetch('/api/terminal/open', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((info) => {
        setCwd(info.cwd || '');
        if (info.sandbox) setJail(info.sandbox);
        setTimeout(resize, 250);
      })
      .catch(() => pushToast('error', L('Could not open a terminal', 'تعذّر فتح الطرفية')));

    const source = new EventSource(`/api/terminal/stream?sessionId=${encodeURIComponent(sessionId)}`);
    source.addEventListener('ready', () => setConnected(true));
    source.addEventListener('backlog', (event) => {
      const payload = JSON.parse((event as MessageEvent).data);
      const data = String(payload.data || '');
      term.reset();
      term.write(data);
      mirrorRef.current = data.replace(ANSI, '');
      setMirror(mirrorRef.current);
    });
    source.addEventListener('chunk', (event) => {
      const payload = JSON.parse((event as MessageEvent).data);
      const data = String(payload.data || '');
      term.write(data);
      mirrorRef.current = (mirrorRef.current + data.replace(ANSI, '')).slice(-20000);
      setMirror(mirrorRef.current);
    });
    source.addEventListener('exit', () => {
      setConnected(false);
      source.close();
    });
    source.onerror = () => setConnected(false);

    return () => {
      window.removeEventListener('resize', resize);
      observer.disconnect();
      dataDisposable.dispose();
      source.close();
      term.dispose();
      termRef.current = null;
    };
  }, [sessionId]);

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

  const startSignIn = () => {
    const cmd = harness === 'codex' ? 'codex login --device-auth' : 'opencode auth login';
    // TUI harnesses draw nothing until they see a keypress.
    void run(`${cmd}`);
    setTimeout(() => {
      void fetch('/api/terminal/input', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, data: '\r' }),
      }).catch(() => undefined);
    }, 1200);
  };

  return (
    <div className="terminal-page">
      <header className="terminal-head">
        <div className="terminal-title">
          <SquareTerminal size={20} />
          <div>
            <h1>{L('Terminal', 'الطرفية')}</h1>
            <p className="hint">
              {L(
                'A real shell in this agent’s workspace, jailed by the kernel to that folder: other workspaces, the database and the app’s secrets are not readable from it. Commands that can destroy or publish still ask first.',
                'صدفة حقيقية داخل مساحة عمل هذا الوكيل، ومعزولة على مستوى النواة على هذا المجلد وحده: مساحات العمل الأخرى وقاعدة البيانات وأسرار التطبيق غير قابلة للقراءة منها. الأوامر التي قد تُتلف أو تنشر ما زالت تطلب موافقة أولًا.',
              )}
            </p>
          </div>
        </div>
        <div className="terminal-head-actions">
          <span className={cx('terminal-status', connected ? 'ok' : 'off')}>{connected ? L('connected', 'متصل') : L('offline', 'غير متصل')}</span>
          {jail && (
            <span className={cx('terminal-status', jail.enabled ? 'ok' : 'off')} title={jail.reason}>
              {jail.enabled ? L(`sandboxed (landlock ${jail.abi})`, `معزولة (Landlock ${jail.abi})`) : L('not sandboxed', 'غير معزولة')}
            </span>
          )}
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
              window.location.reload();
            }}
            title={L('Restart the shell', 'إعادة تشغيل الصدفة')}
          >
            <RotateCcw size={14} />
          </button>
        </div>
      </header>

      {harness === 'opencode' && (
        <div className="terminal-keyless">
          <strong>{L('Sign in without buying a key:', 'الدخول بدون شراء مفتاح:')}</strong>
          <span>{KEYLESS.join(' · ')}</span>
          <small>
            {L(
              'In the picker, those three use your existing account. OpenCode, OpenRouter, Vercel and the rest below them ask for an API key.',
              'في القائمة، هذه الثلاثة تستخدم حسابك الحالي. OpenCode وOpenRouter وVercel وما بعدها تطلب مفتاح API.',
            )}
          </small>
        </div>
      )}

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

      <div className="terminal-host" ref={hostRef} />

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
          placeholder={L('Type a command and press Enter (or type in the terminal above)', 'اكتب أمرًا واضغط Enter (أو اكتب في الطرفية أعلاه)')}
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
