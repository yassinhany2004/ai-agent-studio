/**
 * terminal_run: the chat agent's hands.
 *
 * Runs a command in the same PTY the Terminal view uses, in the same
 * per-account workspace, and returns the streamed output as the tool result so
 * it renders as an inline step in the conversation. Approval is handled by the
 * runner (this tool always asks), so a flagged command stops in the chat itself.
 */
import type { AgentTool } from './types';
import type { TerminalService } from '../terminal/service';
import { runOnDevice } from './deviceBridge';

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]/g;
const MAX_OUTPUT = 2500;

function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(/\r/g, '');
}

export function createTerminalTool(terminal: TerminalService): AgentTool {
  return {
    name: 'terminal_run',
    description:
      'Run a shell command on the machine these tools act on: the agent workspace on the server, or the paired device when this chat targets one. Use it to execute programs, tests, git, package managers and the coding harnesses (codex, opencode). Do NOT use it to browse a website (use browser_open/browser_click) or to read a file you only need to look at (use read_file). Commands that can destroy, publish or write outside the workspace require the user\'s approval first.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        timeout_seconds: { type: 'number', description: 'How long to wait for output to settle, in seconds. Default 20, max 120.' },
      },
      required: ['command'],
    },
    kind: 'shell',
    modes: ['build'],
    preview: async (args: Record<string, any>) => ({
      title: 'Run in terminal',
      summary: String(args.command ?? '').slice(0, 300),
      details: String(args.command ?? ''),
      kind: 'shell' as const,
      alwaysAsk: true,
    }),
    execute: async (args: Record<string, any>, ctx) => {
      const command = String(args.command ?? '').trim();
      if (!command) return { output: 'No command was given.' };
      const timeoutMs = Math.min(120, Math.max(5, Number(args.timeout_seconds) || 20)) * 1000;
      // Session targets a paired device: the command runs on that machine, in its worker.
      if (ctx.deviceId) {
        return await runOnDevice(ctx, 'terminal', { command, timeoutMs }, { timeoutMs: timeoutMs + 10_000 });
      }
      const info = terminal.open(ctx.ownerId ?? null, ctx.sessionId);
      let captured = '';
      const unsubscribe = terminal.subscribe(info.key, (chunk) => {
        captured += chunk.data;
      });
      try {
        terminal.write(info.key, `${command}\n`);
        const deadline = Date.now() + timeoutMs;
        let lastLength = -1;
        let quietSince = Date.now();
        while (Date.now() < deadline) {
          // Stopping the run must stop the command, not wait out its timeout.
          if (ctx.signal?.aborted) {
            try {
              terminal.write(info.key, '\x03');
            } catch {
              /* the shell may already be gone */
            }
            return { output: '(stopped by the user)', data: { cwd: info.cwd, stopped: true } };
          }
          await new Promise((r) => setTimeout(r, 250));
          if (captured.length !== lastLength) {
            lastLength = captured.length;
            quietSince = Date.now();
          } else if (Date.now() - quietSince > 900) {
            break;
          }
        }
        const text = stripAnsi(captured).trim();
        return {
          output: text ? text.slice(-MAX_OUTPUT) : '(the command produced no output)',
          data: { cwd: info.cwd },
        };
      } finally {
        unsubscribe();
      }
    },
  };
}
