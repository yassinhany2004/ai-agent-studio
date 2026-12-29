/**
 * Terminal sandbox.
 *
 * The shell the Terminal view and the agent's terminal_run tool drive used to be
 * a plain `bash` in the session's workspace directory: cwd was the only thing
 * pointing at the right place, so `cd ..` reached every other account's
 * workspace, the SQLite database, and the process environment of the app itself.
 *
 * This module puts a real boundary in front of it. The container blocks mount()
 * (AppArmor profile cri-containerd.apparmor.d denies it, verified on the host),
 * so a mount/pid namespace jail is not available here. Landlock is: an
 * unprivileged, per-process, inherited, irreversible filesystem allowlist
 * enforced by the kernel. `aias-sandbox` (sandbox/aias-sandbox.c) applies that
 * allowlist, a seccomp denylist for the syscalls that would reach around it, and
 * a few rlimits, then execs the shell.
 *
 * Everything not named below is denied to the shell: other workspaces, data/,
 * /proc, /etc/secrets, the app's source, and the rest of the filesystem except a
 * read-only runtime (/usr, /lib, /bin, /sbin, /etc minus secrets) so compilers,
 * git, node and the coding harnesses keep working.
 *
 * If the helper cannot be built or the kernel has no Landlock, the terminal
 * falls back to the previous unsandboxed shell and reports why, rather than
 * silently claiming isolation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface SandboxStatus {
  /** True only when the helper built AND the kernel answered with a Landlock ABI. */
  enabled: boolean;
  helper: string | null;
  abi: number | null;
  /** Human readable: how the decision was reached. */
  reason: string;
}

/** /etc entries the shell has no business reading. */
const ETC_DENY = new Set(['secrets', 'shadow', 'shadow-', 'gshadow', 'gshadow-', 'sudoers', 'sudoers.d']);

/** Runtime trees mounted read-only for the shell. */
const ROOT_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32'];

/** Device nodes a shell needs to not break (the PTY itself is already an fd). */
const DEV_FILES = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty'];

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The argument list the helper runs with: the allowlist for one session.
 * Kept pure so it can be printed by the health endpoint and asserted in tests.
 */
export function sandboxArgs(opts: { workspace: string; dataDir: string; appDir: string }): string[] {
  const args: string[] = [];
  const dataDir = path.resolve(opts.dataDir);
  const appDir = path.resolve(opts.appDir);

  // The one writable place, and the only part of data/ that exists for this shell.
  args.push('--rw', opts.workspace);

  // The app itself, read-only, minus data/. node_modules has to stay reachable:
  // the coding harnesses (codex, opencode) live there.
  for (const entry of safeReaddir(appDir)) {
    const abs = path.join(appDir, entry);
    if (abs === dataDir) continue;
    args.push('--ro', abs);
  }

  for (const dir of ROOT_RO) {
    if (fs.existsSync(dir)) args.push('--ro', dir);
  }

  for (const entry of safeReaddir('/etc')) {
    if (ETC_DENY.has(entry)) continue;
    args.push('--ro', path.join('/etc', entry));
  }

  for (const dev of DEV_FILES) {
    if (fs.existsSync(dev)) args.push('--rw-file', dev);
  }

  args.push('--cwd', opts.workspace);
  // No RLIMIT_DATA: V8 reserves far more address space than the instance has
  // memory, and a 384 MB cap made `npm` and any node script die on the spot.
  // No RLIMIT_NPROC either: the counter is per uid across the whole host, so on a
  // shared Render node it limits other tenants' processes, not this session's.
  args.push('--fsize-mb', '2048', '--nofile', '4096');
  return args;
}

export class Sandbox {
  private status: SandboxStatus = { enabled: false, helper: null, abi: null, reason: 'not checked yet' };
  private verified = false;

  constructor(readonly dataDir: string) {}

  get current(): SandboxStatus {
    return { ...this.status };
  }

  /** Where the compiled helper lives: inside data/, which the shell cannot write. */
  private get helperPath(): string {
    return path.join(this.dataDir, '.sandbox', 'aias-sandbox');
  }

  private get sourcePath(): string {
    return path.join(process.cwd(), 'server', 'terminal', 'sandbox', 'aias-terminal-jail.c');
  }

  /** Build the helper if it is missing or older than its source. Best effort. */
  private build(): { ok: boolean; reason: string } {
    const src = this.sourcePath;
    if (!fs.existsSync(src)) return { ok: false, reason: `sandbox source missing at ${src}` };
    const out = this.helperPath;
    try {
      if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return { ok: true, reason: 'cached' };
    } catch {
      /* fall through to a build */
    }
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    } catch {
      return { ok: false, reason: `cannot create ${path.dirname(out)}` };
    }
    const tmp = `${out}.${process.pid}.tmp`;
    const cc = spawnSync('gcc', ['-O2', '-o', tmp, src], { encoding: 'utf8', timeout: 60_000 });
    if (cc.error || cc.status !== 0) {
      const why = (cc.stderr || cc.error?.message || 'gcc failed').split('\n')[0];
      return { ok: false, reason: `build failed: ${why}` };
    }
    try {
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, out);
    } catch (err) {
      return { ok: false, reason: `install failed: ${(err as Error).message}` };
    }
    return { ok: true, reason: 'built' };
  }

  /**
   * Build, then ask the kernel. `--probe` only reports the Landlock ABI, so a
   * pass here means the helper runs and the kernel will enforce the ruleset.
   */
  ensure(): SandboxStatus {
    const built = this.build();
    if (!built.ok) {
      this.status = { enabled: false, helper: null, abi: null, reason: built.reason };
      return this.current;
    }
    const probe = spawnSync(this.helperPath, ['--probe'], { encoding: 'utf8', timeout: 10_000 });
    const text = `${probe.stdout || ''}${probe.stderr || ''}`;
    const abi = /AIAS_SANDBOX_ABI=(\d+)/.exec(text);
    if (probe.status !== 0 || !abi) {
      this.status = { enabled: false, helper: null, abi: null, reason: `probe failed: ${text.trim().slice(0, 160) || 'no output'}` };
      return this.current;
    }
    this.status = { enabled: true, helper: this.helperPath, abi: Number(abi[1]), reason: built.reason };
    return this.current;
  }

  /** One end-to-end check: the helper must be able to start a shell at all. */
  selfTest(workspace: string, appDir: string): SandboxStatus {
    const status = this.ensure();
    if (!status.enabled || !status.helper) return status;
    if (this.verified) return status;
    const args = [...sandboxArgs({ workspace, dataDir: this.dataDir, appDir }), '--', '/bin/sh', '-c', 'exit 0'];
    const run = spawnSync(status.helper, args, { encoding: 'utf8', timeout: 15_000 });
    if (run.status !== 0) {
      this.status = {
        enabled: false,
        helper: null,
        abi: status.abi,
        reason: `self-test failed (exit ${run.status}): ${(run.stderr || '').trim().slice(0, 160)}`,
      };
    } else {
      this.verified = true;
    }
    return this.current;
  }
}

/**
 * One Sandbox per process. The Terminal view and the agent's run_command tool
 * are two doors into the same workspace, so they share one helper build and one
 * verdict about whether the kernel will enforce it.
 */
let shared: Sandbox | null = null;

export function sharedSandbox(dataDir?: string): Sandbox {
  if (!shared) shared = new Sandbox(dataDir || process.env.AI_AGENT_STUDIO_DATA_DIR || path.join(process.cwd(), 'data'));
  return shared;
}
