/**
 * Terminal sessions.
 *
 * One PTY per (owner, session) running a shell inside that session's workspace
 * directory. Output is buffered and fanned out to any number of SSE listeners,
 * so a reload re-attaches instead of starting over, and a run keeps going while
 * nobody is watching.
 *
 * The approval gate lives here, not in the UI: a command submitted through the
 * gate is checked against a destructive-pattern list before it reaches the PTY.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Sandbox, sandboxArgs, sharedSandbox, type SandboxStatus } from './sandbox';

export interface TerminalChunk {
  seq: number;
  data: string;
}

export interface TerminalSessionInfo {
  key: string;
  ownerId: string | null;
  sessionId: string;
  cwd: string;
  shell: string;
  alive: boolean;
  startedAt: number;
  lastActivity: number;
}

interface Session {
  info: TerminalSessionInfo;
  pty: any;
  buffer: string;
  seq: number;
  listeners: Set<(chunk: TerminalChunk) => void>;
  exitListeners: Set<(code: number) => void>;
}

/** Commands that need an explicit approval before they reach the shell. */
const DESTRUCTIVE = [
  /\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i,
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bnpm\s+publish\b/i,
  /\bsudo\b/i,
  /\b(shutdown|reboot|mkfs|dd\s+if=)\b/i,
  /\bcurl\b.*\s(-X\s*(POST|PUT|DELETE)|--data|-d\s)/i,
  /\bwget\b.*--post/i,
  /\bchmod\s+777\b/i,
  /\bkill\s+-9\b/i,
];

const MAX_BUFFER = 200_000;
const IDLE_KILL_MS = 45 * 60 * 1000;

const WRITE_COMMAND = /(^|[;&|]\s*)(rm|mv|cp|mkdir|touch|chmod|chown|ln|tee|dd|truncate)\b|>\s*\S|sed\s+-i|git\s+(checkout|clean|restore)\b/i;

/** Absolute paths a command would touch, ignoring flags and the sandbox itself. */
function absolutePaths(text: string): string[] {
  return (text.match(/(?<![\w.-])\/[^\s;&|"'`]+/g) || []).filter((p) => p.length > 1);
}

/**
 * A command needs approval when it is destructive, or when it writes to a path
 * outside the session's workspace. `workspace` is the only writable place.
 */
export function commandNeedsApproval(command: string, workspace?: string): { needsApproval: boolean; reason?: string } {
  const text = String(command || '');
  for (const re of DESTRUCTIVE) {
    if (re.test(text)) return { needsApproval: true, reason: `matches ${re.source}` };
  }
  if (WRITE_COMMAND.test(text)) {
    const root = workspace ? workspace.replace(/\/+$/, '') : '';
    for (const p of absolutePaths(text)) {
      const inside = root && (p === root || p.startsWith(`${root}/`));
      const harmless = ['/dev/null', '/dev/stdout', '/dev/stderr', '/tmp'].some((ok) => p === ok || p.startsWith(`${ok}/`));
      if (!inside && !harmless) {
        return { needsApproval: true, reason: `writes outside the workspace: ${p}` };
      }
    }
  }
  return { needsApproval: false };
}

export class TerminalService {
  private readonly sessions = new Map<string, Session>();
  /** Optional per-session transcript file, used by an agent's own shell. */
  private readonly logs = new Map<string, string>();
  private readonly dataDir: string;
  private sweeper: NodeJS.Timeout | null = null;
  /** Kernel-level jail in front of every shell; falls back cleanly if absent. */
  readonly sandbox: Sandbox;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.sandbox = sharedSandbox(dataDir);
    this.sweeper = setInterval(() => this.sweepIdle(), 5 * 60 * 1000);
    this.sweeper.unref?.();
  }

  /** Build + verify the jail once, on the first shell, and reuse the answer. */
  sandboxStatus(workspace?: string): SandboxStatus {
    const current = this.sandbox.current;
    if (current.reason !== 'not checked yet') return current;
    return this.sandbox.selfTest(workspace || path.join(this.dataDir, 'workspaces'), process.cwd());
  }

  /** Workspace directory for a session: created on demand, never outside dataDir. */
  workspaceFor(ownerId: string | null, sessionId: string): string {
    const safe = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '');
    const dir = path.join(this.dataDir, 'workspaces', ownerId ? String(ownerId).replace(/[^A-Za-z0-9_-]/g, '') : 'shared', safe);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info, alive: !!s.pty }));
  }

  info(key: string): TerminalSessionInfo | null {
    const s = this.sessions.get(key);
    return s ? { ...s.info, alive: !!s.pty } : null;
  }

  private keyFor(ownerId: string | null, sessionId: string): string {
    return `${ownerId || 'shared'}::${sessionId}`;
  }

  /**
   * Start (or reuse) the PTY for a session.
   *
   * `workdir` lets an agent's shell run inside the agent's own directory instead
   * of the generic per-session workspace, so the files it sees are the same ones
   * its chat writes. It is still confined to the data directory.
   */
  open(ownerId: string | null, sessionId: string, shell = '/bin/bash', workdir?: string): TerminalSessionInfo {
    const key = this.keyFor(ownerId, sessionId);
    const existing = this.sessions.get(key);
    if (existing && existing.pty) return { ...existing.info, alive: true };

    const require = createRequire(import.meta.url);
    const pty = require('node-pty');
    const root = path.resolve(this.dataDir);
    const wanted = workdir ? path.resolve(workdir) : '';
    const cwd = wanted && (wanted === root || wanted.startsWith(`${root}${path.sep}`)) ? wanted : this.workspaceFor(ownerId, sessionId);
    fs.mkdirSync(cwd, { recursive: true });
    const home = path.join(cwd, '.home');
    fs.mkdirSync(home, { recursive: true });

    // Only a small allowlist of variables reaches the shell. The service's own
    // secrets (DATABASE_URL, the vault master key, provider keys) are never
    // visible from inside the terminal.
    const ALLOWED_ENV = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'NODE_ENV'];
    const env: Record<string, string> = {};
    for (const key of ALLOWED_ENV) {
      const value = process.env[key];
      if (typeof value === 'string') env[key] = value;
    }
    env.HOME = home;
    env.TERM = 'xterm-256color';
    // Scratch space lives inside the workspace: /tmp itself is not writable from
    // inside the sandbox, so TMPDIR has to point at something the shell owns.
    const tmpDir = path.join(cwd, '.tmp');
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      env.TMPDIR = tmpDir;
    } catch {
      /* the shell still works without a private tmp */
    }
    // The harnesses are installed as npm dependencies, so their binaries live in
    // the app's node_modules/.bin; keep them on PATH for every shell.
    const binDir = path.join(process.cwd(), 'node_modules', '.bin');
    env.PATH = `${binDir}:${home}/.local/bin:${env.PATH || '/usr/local/bin:/usr/bin:/bin'}`;
    // A login shell re-reads the profile and would drop PATH again, so write the
    // profile this HOME will read and put the harness binaries there too.
    const profile = [
      '# Written by AI Agent Studio for this workspace shell.',
      `export PATH="${binDir}:${home}/.local/bin:$PATH"`,
      '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
      '',
    ].join('\n');
    try {
      fs.writeFileSync(path.join(home, '.bash_profile'), profile, { mode: 0o644 });
      fs.writeFileSync(path.join(home, '.profile'), profile, { mode: 0o644 });
    } catch {
      /* the env above still carries PATH for non-login shells */
    }
    env.PS1 = '\\[\\e[38;5;99m\\]studio\\[\\e[0m\\]:\\w$ ';

    // The shell runs inside the Landlock jail when this host supports it. The
    // allowlist is the workspace plus a read-only runtime; everything else in the
    // container is denied, so one session cannot read another's files.
    const jail = this.sandboxStatus(cwd);
    const jailArgs = jail.enabled && jail.helper ? [...sandboxArgs({ workspace: cwd, dataDir: this.dataDir, appDir: process.cwd() }), '--', shell, '-l'] : ['-l'];
    const proc = pty.spawn(jail.enabled && jail.helper ? jail.helper : shell, jailArgs, {
      name: 'xterm-256color',
      cols: 100,
      rows: 30,
      cwd,
      env,
    });

    const info: TerminalSessionInfo = {
      key,
      ownerId,
      sessionId,
      cwd,
      shell,
      alive: true,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    };
    const logPath = this.logs.get(key);
    let seeded = '';
    if (logPath) {
      try {
        // A restart keeps the agent's shell history: the tail of its transcript
        // is what a late subscriber would have seen anyway.
        const text = fs.readFileSync(logPath, 'utf8');
        seeded = text.slice(-MAX_BUFFER);
      } catch {
        /* first run */
      }
    }
    const session: Session = { info, pty: proc, buffer: seeded, seq: 0, listeners: new Set(), exitListeners: new Set() };
    this.sessions.set(key, session);

    proc.onData((data: string) => {
      session.info.lastActivity = Date.now();
      session.buffer = (session.buffer + data).slice(-MAX_BUFFER);
      session.seq += 1;
      if (logPath) {
        // The transcript belongs to the agent, not to the tab: it is written as
        // the output arrives, so closing the page loses nothing.
        fs.appendFile(logPath, data, () => {
          /* a full disk must not take the shell down */
        });
      }
      for (const fn of session.listeners) {
        try {
          fn({ seq: session.seq, data });
        } catch {
          /* a dead listener is dropped on its own */
        }
      }
    });

    proc.onExit(({ exitCode }: { exitCode: number }) => {
      session.info.alive = false;
      session.pty = null;
      for (const fn of session.exitListeners) {
        try {
          fn(exitCode);
        } catch {
          /* ignore */
        }
      }
    });

    return { ...info };
  }

  write(key: string, data: string): void {
    const s = this.sessions.get(key);
    if (!s?.pty) throw new Error('Terminal is not running.');
    s.info.lastActivity = Date.now();
    s.pty.write(data);
  }

  resize(key: string, cols: number, rows: number): void {
    const s = this.sessions.get(key);
    if (!s?.pty) return;
    try {
      s.pty.resize(Math.max(20, Math.min(400, Math.floor(cols))), Math.max(5, Math.min(200, Math.floor(rows))));
    } catch {
      /* the process may have exited between the check and the call */
    }
  }

  /**
   * Run a command through the approval gate. Without approval a destructive
   * command is refused; with approval it is sent to the PTY as typed input.
   */
  submit(key: string, command: string, approved: boolean): { accepted: boolean; needsApproval: boolean; reason?: string } {
    const verdict = commandNeedsApproval(command, this.sessions.get(key)?.info.cwd);
    if (verdict.needsApproval && !approved) return { accepted: false, needsApproval: true, reason: verdict.reason };
    this.write(key, `${command}\n`);
    return { accepted: true, needsApproval: verdict.needsApproval };
  }

  /**
   * Keep this session's transcript on disk at `file`, and replay its tail when
   * the session is opened again.
   */
  attachLog(ownerId: string | null, sessionId: string, file: string): void {
    const key = this.keyFor(ownerId, sessionId);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, '');
      this.logs.set(key, file);
    } catch {
      /* no transcript is better than a shell that refuses to start */
    }
  }

  /** Replay what a late subscriber missed. */
  backlog(key: string): string {
    return this.sessions.get(key)?.buffer || '';
  }

  subscribe(key: string, onChunk: (c: TerminalChunk) => void, onExit?: (code: number) => void): () => void {
    const s = this.sessions.get(key);
    if (!s) return () => {};
    s.listeners.add(onChunk);
    if (onExit) s.exitListeners.add(onExit);
    return () => {
      s.listeners.delete(onChunk);
      if (onExit) s.exitListeners.delete(onExit);
    };
  }

  close(key: string): void {
    const s = this.sessions.get(key);
    if (!s) return;
    try {
      s.pty?.kill();
    } catch {
      /* already gone */
    }
    this.sessions.delete(key);
  }

  closeAll(): void {
    for (const key of [...this.sessions.keys()]) this.close(key);
    if (this.sweeper) clearInterval(this.sweeper);
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (s.listeners.size === 0 && now - s.info.lastActivity > IDLE_KILL_MS) this.close(key);
    }
  }
}
