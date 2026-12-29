import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { resolveWorkspacePath } from './fsSafe';
import { sandboxArgs, sharedSandbox } from '../terminal/sandbox';
import { ToolError, type AgentTool, type ToolPreview } from './types';

const READ_ONLY_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'grep', 'rg', 'wc', 'file', 'stat', 'du', 'df', 'which', 'echo', 'printf',
  'sort', 'uniq', 'cut', 'tr', 'nl', 'basename', 'dirname', 'realpath', 'readlink', 'sha256sum', 'sha1sum', 'md5sum',
  'unzip', 'zipinfo', 'strings', 'readelf', 'nm', 'objdump', 'javap', 'jq', 'tree', 'find', 'sed', 'git',
]);
const MAX_COMMAND_LENGTH = 4000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_TIMEOUT_MS = 180_000;

/**
 * Conservative classifier: only commands that are very likely read-only are
 * auto-eligible. Everything else (writes, installs, network side effects, shell
 * chaining, redirections, background jobs...) is treated as side-effecting and
 * therefore ALWAYS requires approval.
 */
export function classifyShellCommand(command: string): { readOnly: boolean; reason: string } {
  const cmd = command.trim();
  if (!cmd) return { readOnly: false, reason: 'Empty command.' };
  if (cmd.length > MAX_COMMAND_LENGTH) return { readOnly: false, reason: 'Command is too long.' };
  if (/[\n\r]/.test(cmd)) return { readOnly: false, reason: 'Multi-line commands are treated as side-effecting.' };
  // Reject redirections, command substitution, background jobs and process substitution.
  if (/(^|[^<])[>]|[<]\(|\$\(|`|(^|\s)&(\s|$)|\|\&/.test(cmd)) return { readOnly: false, reason: 'Contains redirection, substitution or background operator.' };
  // Chained commands (;, &&, ||) are conservatively treated as side-effecting.
  if (/;|&&|\|\|/.test(cmd)) return { readOnly: false, reason: 'Chained commands require approval.' };

  const segments = cmd.split('|').map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return { readOnly: false, reason: 'Empty command.' };

  for (const segment of segments) {
    const tokens = segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
    if (!tokens.length) continue;
    const first = (tokens[0] || '').replace(/^['"]|['"]$/g, '');
    const base = first.includes('/') ? first.split('/').pop()! : first;
    if (!READ_ONLY_COMMANDS.has(base)) return { readOnly: false, reason: `"${base}" is not in the read-only command whitelist.` };
    const args = tokens.slice(1).map((t) => t.replace(/^['"]|['"]$/g, ''));

    if (base === 'find') {
      if (args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a))) {
        return { readOnly: false, reason: 'find with -delete/-exec/-fprint modifies files or runs commands.' };
      }
    }
    if (base === 'sed') {
      if (args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='))) {
        return { readOnly: false, reason: 'sed -i edits files in place.' };
      }
    }
    if (base === 'git') {
      const sub = args.find((a) => !a.startsWith('-'));
      if (!sub || !['status', 'log', 'diff', 'show', 'ls-files', 'rev-parse', 'branch', 'describe', 'shortlog', 'blame'].includes(sub)) {
        return { readOnly: false, reason: 'Only read-only git subcommands are auto-classified.' };
      }
      if (args.some((a) => /^--output(=|$)/.test(a) || a === '--ext-diff')) {
        return { readOnly: false, reason: 'git option can write files or run external diff tools.' };
      }
      if (sub === 'branch' && args.some((a) => !a.startsWith('-') && a !== 'branch')) {
        return { readOnly: false, reason: 'git branch with arguments can create/delete branches.' };
      }
    }
    if (base === 'node' || base === 'python' || base === 'python3' || base === 'java' || base === 'apktool' || base === 'jadx' || base === 'aapt' || base === 'aapt2') {
      const versionOnly = args.every((a) => ['-v', '-V', '--version', 'version', '-version'].includes(a)) && args.length > 0;
      if (!versionOnly) return { readOnly: false, reason: `${base} is only auto-classified with a version flag.` };
    }
    if (base === 'unzip' && args.some((a) => !/^-[lZtv]$/.test(a) && !a.startsWith('-')) && false) {
      return { readOnly: false, reason: 'unzip extraction writes files.' };
    }
    if (base === 'unzip') {
      const listing = args.some((a) => /^-[lZtv]+$/.test(a) || a === '-l' || a === '-Z' || a === '-t' || a === '-v');
      if (!listing) return { readOnly: false, reason: 'unzip without a listing flag extracts files.' };
    }
  }
  return { readOnly: true, reason: 'All pipeline segments are read-only whitelisted commands.' };
}

function resolveCwd(workspaceDir: string, cwdArg: unknown) {
  const p = resolveWorkspacePath(workspaceDir, typeof cwdArg === 'string' && cwdArg.trim() ? cwdArg.trim() : '.', { allowRoot: true });
  if (!p.exists || !fs.statSync(p.abs).isDirectory()) throw new ToolError(`Working directory not found: ${p.rel || cwdArg}`);
  return p;
}

export const runCommandTool: AgentTool = {
  name: 'run_command',
  description:
    'Run a shell command inside the workspace using bash. Read-only whitelisted commands (ls, cat, rg, find, etc.) follow the shell permission policy; commands with side effects ALWAYS ask for approval and show the exact command. Output is streamed line by line to the Live Screen and capped at 64 KB.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute in the workspace.' },
      cwd: { type: 'string', description: 'Working directory relative to the workspace root (default ".").' },
      timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (1000-180000, default 30000).' },
    },
    required: ['command'],
  },
  kind: 'shell',
  modes: ['build'],
  async preview(args, ctx): Promise<ToolPreview> {
    const command = args?.command;
    if (typeof command !== 'string' || !command.trim()) throw new ToolError('command is required.');
    if (command.length > MAX_COMMAND_LENGTH) throw new ToolError(`Command is too long (max ${MAX_COMMAND_LENGTH} chars).`);
    const cwd = resolveCwd(ctx.workspaceDir, args?.cwd);
    const cls = classifyShellCommand(command);
    const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(args?.timeout_ms) || 30_000));
    return {
      title: cls.readOnly ? 'Run read-only command' : 'Run shell command',
      summary: `Run in "${cwd.rel || '.'}":\n$ ${command}\n${cls.readOnly ? `Classified as read-only (${cls.reason})` : `May modify files or system state (${cls.reason}) — explicit approval is always required.`}`,
      details: `Shell: bash -c\nWorking directory: ${cwd.abs}\nTimeout: ${Math.round(timeout / 1000)}s\nClassification: ${cls.readOnly ? 'read-only' : 'side-effecting'}`,
      kind: cls.readOnly ? 'shell' : 'destructive',
      alwaysAsk: !cls.readOnly,
      canRemember: cls.readOnly,
    };
  },
  async execute(args, ctx) {
    const command = String(args?.command || '').trim();
    if (!command) throw new ToolError('command is required.');
    const cwd = resolveCwd(ctx.workspaceDir, args?.cwd);
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(args?.timeout_ms) || 30_000));

    // Same jail as the Terminal view: this tool is the agent's other door into the
    // workspace, and a door without the lock would defeat the point.
    const jail = sharedSandbox().selfTest(cwd.root, process.cwd());
    const jailed = jail.enabled && jail.helper;
    const home = path.join(cwd.root, '.home');
    const tmp = path.join(cwd.root, '.tmp');
    if (jailed) {
      for (const dir of [home, tmp]) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          /* the workspace is writable or the shell will say so */
        }
      }
    }
    const bin = jailed ? jail.helper! : 'bash';
    const binArgs = jailed
      ? [...sandboxArgs({ workspace: cwd.root, dataDir: sharedSandbox().dataDir, appDir: process.cwd() }), '--', 'bash', '-c', command]
      : ['-c', command];

    return await new Promise((resolve) => {
      const child = spawn(bin, binArgs, {
        cwd: cwd.abs,
        env: {
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: jailed ? home : process.env.HOME || '/tmp',
          TMPDIR: jailed ? tmp : process.env.TMPDIR || '/tmp',
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          TERM: 'dumb',
          AI_AGENT_STUDIO_WORKSPACE: cwd.root,
          JAVA_HOME: process.env.JAVA_HOME || '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });

      let stdout = '';
      let stderr = '';
      let totalChars = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let finished = false;
      let lineEvents = 0;
      const maxLineEvents = 1200;

      const append = (stream: 'stdout' | 'stderr', line: string) => {
        const text = line + '\n';
        if (totalChars + text.length > MAX_OUTPUT_CHARS) {
          if (!truncated) {
            truncated = true;
            ctx.emit('terminal_output', { callId: ctx.callId, stream: 'system', line: '… output truncated at 64 KB …' });
          }
          return;
        }
        totalChars += text.length;
        if (stream === 'stdout') stdout += text;
        else stderr += text;
        if (lineEvents < maxLineEvents) {
          lineEvents++;
          ctx.emit('terminal_output', { callId: ctx.callId, stream, line: line.length > 2000 ? `${line.slice(0, 2000)}…` : line });
        }
      };

      const outRl = readline.createInterface({ input: child.stdout });
      const errRl = readline.createInterface({ input: child.stderr });
      outRl.on('line', (line) => append('stdout', line));
      errRl.on('line', (line) => append('stderr', line));

      const killGroup = (signal: NodeJS.Signals = 'SIGKILL') => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          try {
            child.kill(signal);
          } catch {
            /* ignore */
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 1200).unref();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 800).unref();
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });

      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        outRl.close();
        errRl.close();
        const parts: string[] = [`$ ${command}`, `(cwd: ${cwd.rel || '.'})`];
        if (stdout) parts.push('--- stdout ---', stdout.trimEnd());
        if (stderr) parts.push('--- stderr ---', stderr.trimEnd());
        if (timedOut) parts.push(`[timed out after ${Math.round(timeoutMs / 1000)}s]`);
        if (aborted) parts.push('[aborted by user]');
        if (truncated) parts.push('[output truncated at 64 KB]');
        const exitCode = code ?? (timedOut ? 124 : aborted ? 130 : -1);
        parts.push(`Exit code: ${exitCode}${signal ? ` (signal ${signal})` : ''}`);
        if (!stdout && !stderr) parts.push('(no output)');
        resolve({
          output: parts.join('\n'),
          data: { exitCode, timedOut, aborted, truncated, signal: signal || null },
        });
      };

      child.on('error', (err) => {
        stderr += `Failed to start command: ${err.message}\n`;
        finish(127, null);
      });
      child.on('close', (code, signal) => finish(code, signal));
    });
  },
};
