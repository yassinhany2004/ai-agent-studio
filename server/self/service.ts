/**
 * The product's own source, as something the agent inside it can work on.
 *
 * Everything the agent could reach before lived in one chat workspace under
 * data/workspaces/<session>. The app's own code was not there: the sandboxed
 * shell even mounts it read-only on purpose. So "the header overlaps on my
 * phone" could not be fixed from inside the product - the fix had to be shipped
 * from outside, by hand.
 *
 * This service gives that work a real place to happen:
 *
 *   <dataDir>/self-repo   a git checkout of the product repository, kept out of
 *                         every chat workspace and out of the shell's reach.
 *
 * The agent reads and edits that checkout through the self_* tools, and ships
 * the result with self_deploy: commit, push, and the deployment builds the new
 * commit. Reads work with no credential at all - the repository is public - so
 * the agent can always inspect its own source. Only the push needs one, and
 * when it is missing the tool says exactly which environment variable to set
 * instead of failing vaguely.
 *
 * Credentials are never written to disk and never placed in a command line:
 * the push hands git a credential helper that reads the token from the
 * environment of that one process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createTwoFilesPatch } from 'diff';
import { resolveWorkspacePath, toRel } from '../tools/fsSafe';
import { ToolError } from '../tools/types';

/** The repository the running deployment was built from. */
export const DEFAULT_REPO_URL = 'https://github.com/yassinhany2004/ai-agent-studio.git';
export const DEFAULT_BRANCH = 'main';

/** Paths the agent may not touch: build output, dependencies, git internals, secrets. */
const BLOCKED_SEGMENTS = new Set(['.git', 'node_modules', 'dist', 'dist-server', '.next', '.cache', 'data', 'coverage']);
const BLOCKED_FILES = [/^\.env(\..*)?$/i, /\.pem$/i, /\.key$/i, /^id_rsa/i];

/** How long one probe request may take. */
const PROBE_TIMEOUT_MS = 20_000;
/** How long to wait between probes while the site comes back. */
const PROBE_INTERVAL_MS = 10_000;
/** What a served page must contain to count as the app, not just a 200. */
const SHELL_MARKERS = [/<div id="root"/i, /AI Agent Studio/i, /boot-guard/i];

export interface HealthReport {
  ok: boolean;
  /** Every check that ran, in order, with its answer. */
  checked: string[];
  detail: string;
  at: number;
}

export interface LastGood {
  sha: string;
  at: number;
  branch: string;
}

/** fetch with a deadline: a probe that hangs is a failed probe. */
async function fetchWithTimeout(url: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // No `cache` option: the server's tsconfig has no DOM lib, so RequestInit
    // here is the runtime's own type and does not carry it. A no-store request
    // header does the same job and compiles everywhere.
    return await fetch(url, { ...init, signal: controller.signal, headers: { 'cache-control': 'no-store', ...(init.headers || {}) } });
  } finally {
    clearTimeout(timer);
  }
}

const MAX_FILE_BYTES = 600 * 1024;
/** Ceiling for the source copy put into a workspace. */
const MAX_SEED_BYTES = 40 * 1024 * 1024;
const MAX_SEED_FILES = 6000;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 400;
const MAX_SEARCH_HITS = 120;
const GIT_TIMEOUT_MS = 180_000;

export interface SelfServiceOptions {
  dataDir: string;
  /** The directory the running app was started from; used only to report a mismatch. */
  appDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Where durable records live. The database, because the disk does not last. */
  settings?: { getSetting(key: string): Promise<string | null>; setSetting(key: string, value: string | null): Promise<void> };
}

/** Key for the last commit the live site was seen serving. */
const LAST_GOOD_KEY = 'self_last_good_commit';
/** Side branch that holds snapshots of unpushed work. */
const WIP_BRANCH = 'nool-wip';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SelfStatus {
  repoUrl: string;
  branch: string;
  checkoutDir: string;
  checkoutExists: boolean;
  head: string | null;
  dirty: string[];
  /** Whether a credential that can push is configured. */
  canPush: boolean;
  /** Whether a deploy hook is configured, for hosts that do not build on push. */
  deployHook: boolean;
  publicUrl: string;
  appDir: string;
}

function firstOf(...values: (string | undefined)[]): string {
  for (const value of values) {
    const trimmed = String(value ?? '').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

export class SelfService {
  readonly dataDir: string;
  readonly appDir: string;
  readonly repoUrl: string;
  readonly branch: string;
  readonly publicUrl: string;
  private readonly token: string;
  private readonly deployHookUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly settings?: SelfServiceOptions['settings'];
  private gitOk: boolean | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: SelfServiceOptions) {
    const env = opts.env || process.env;
    this.env = env;
    this.settings = opts.settings;
    this.dataDir = path.resolve(opts.dataDir);
    this.appDir = path.resolve(opts.appDir || process.cwd());
    this.repoUrl = firstOf(env.AI_AGENT_STUDIO_SELF_REPO_URL, DEFAULT_REPO_URL);
    this.branch = firstOf(env.AI_AGENT_STUDIO_SELF_BRANCH, DEFAULT_BRANCH);
    this.token = firstOf(env.AI_AGENT_STUDIO_SELF_GIT_TOKEN, env.GITHUB_TOKEN, env.GH_TOKEN);
    this.deployHookUrl = firstOf(env.AI_AGENT_STUDIO_SELF_DEPLOY_HOOK, env.RENDER_DEPLOY_HOOK_URL);
    this.publicUrl = firstOf(env.AI_AGENT_STUDIO_PUBLIC_URL, env.AIAS_APP_URL, env.AI_AGENT_STUDIO_APP_URL);
  }

  get checkoutDir(): string {
    return path.join(this.dataDir, 'self-repo');
  }

  get canPush(): boolean {
    return this.token.length > 0;
  }

  get hasDeployHook(): boolean {
    return this.deployHookUrl.length > 0;
  }

  /**
   * Two operations on one checkout must not interleave: a push that lands in the
   * middle of another edit would commit half a change. Everything that writes
   * goes through this queue.
   */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async git(args: string[], opts: { cwd: string; timeoutMs?: number; extraEnv?: Record<string, string> }): Promise<GitResult> {
    if (this.gitOk === null) {
      const probe = await this.spawnGit(['--version'], { cwd: opts.cwd, timeoutMs: 15_000 });
      this.gitOk = probe.code === 0;
      if (!this.gitOk) throw new ToolError(`git is not available on this host (${probe.stderr || probe.stdout || 'no output'}).`);
    }
    if (!this.gitOk) throw new ToolError('git is not available on this host.');
    return this.spawnGit(args, opts);
  }

  private spawnGit(args: string[], opts: { cwd: string; timeoutMs?: number; extraEnv?: Record<string, string> }): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      const home = path.join(this.dataDir, '.self-git-home');
      try {
        fs.mkdirSync(home, { recursive: true });
      } catch {
        /* a read-only data dir surfaces in git's own error */
      }
      const child = spawn('git', args, {
        cwd: opts.cwd,
        env: {
          PATH: this.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: 'echo',
          LANG: 'C.UTF-8',
          ...(opts.extraEnv || {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        reject(new ToolError(`git ${args[0]} timed out after ${Math.round((opts.timeoutMs ?? GIT_TIMEOUT_MS) / 1000)}s.`));
      }, opts.timeoutMs ?? GIT_TIMEOUT_MS);
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 400_000) stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 400_000) stderr += String(chunk);
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ToolError(`Could not run git: ${err.message}`));
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }

  /** A relative path inside the checkout, with the guards every edit passes through. */
  resolve(rel: string): { abs: string; rel: string } {
    const input = String(rel || '').trim();
    if (!input) throw new ToolError('A path inside the repository is required.');
    if (input.includes('\0')) throw new ToolError('Path contains null bytes.');
    if (path.isAbsolute(input)) throw new ToolError('Use a path relative to the repository root, not an absolute path.');
    const parts = input.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
    if (parts.includes('..')) throw new ToolError('Path may not leave the repository.');
    const blocked = parts.find((p) => BLOCKED_SEGMENTS.has(p));
    if (blocked) throw new ToolError(`"${blocked}" is not part of the source the agent may change.`);
    const base = parts.length ? parts[parts.length - 1] : '';
    if (BLOCKED_FILES.some((re) => re.test(base))) throw new ToolError(`"${base}" looks like a secret file and is never written by the agent.`);
    const resolved = resolveWorkspacePath(this.checkoutDir, parts.join('/'), { allowRoot: true });
    return { abs: resolved.abs, rel: resolved.rel === '.' ? '' : resolved.rel };
  }

  private assertCheckedOut(): void {
    if (!fs.existsSync(path.join(this.checkoutDir, '.git'))) {
      throw new ToolError('The source checkout is not ready yet. Call self_source with action "sync" first.');
    }
  }

  /** Clone or refresh the checkout. Returns what happened, so the agent can report it. */
  async sync(): Promise<{ cloned: boolean; updated: boolean; head: string; dirty: string[]; note: string }> {
    return this.serialize(async () => {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const dir = this.checkoutDir;
      const exists = fs.existsSync(path.join(dir, '.git'));
      if (!exists) {
        if (fs.existsSync(dir)) {
          // A half-written directory from an interrupted clone: clear it so the
          // clone below starts from nothing.
          const entries = fs.readdirSync(dir).filter((name) => name !== '.git');
          if (entries.length) throw new ToolError(`The checkout directory ${dir} exists and is not a git repository. Empty it, then retry.`);
        }
        const res = await this.git(['clone', '--depth', '1', '--branch', this.branch, this.repoUrl, dir], { cwd: this.dataDir });
        if (res.code !== 0) throw new ToolError(`Could not clone ${this.repoUrl}: ${(res.stderr || res.stdout).trim().slice(0, 800)}`);
        return { cloned: true, updated: true, head: await this.head(), dirty: [], note: `Cloned ${this.repoUrl} (${this.branch}).` };
      }
      const dirty = await this.dirtyPaths();
      if (dirty.length) {
        // Local work is never thrown away to satisfy a sync: it may be the fix.
        return {
          cloned: false,
          updated: false,
          head: await this.head(),
          dirty,
          note: `Checkout already has ${dirty.length} uncommitted change(s), so it was left as it is. Deploy them with self_deploy, or discard them with action "reset".`,
        };
      }
      const fetch = await this.git(['fetch', '--depth', '1', 'origin', this.branch], { cwd: dir });
      if (fetch.code !== 0) throw new ToolError(`Could not fetch: ${(fetch.stderr || fetch.stdout).trim().slice(0, 800)}`);
      const reset = await this.git(['reset', '--hard', 'FETCH_HEAD'], { cwd: dir });
      if (reset.code !== 0) throw new ToolError(`Could not update the checkout: ${(reset.stderr || reset.stdout).trim().slice(0, 800)}`);
      return { cloned: false, updated: true, head: await this.head(), dirty: [], note: `Checkout is at origin/${this.branch}.` };
    });
  }

  async head(): Promise<string> {
    const res = await this.git(['rev-parse', '--short', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 20_000 });
    return res.code === 0 ? res.stdout.trim() : '';
  }

  async dirtyPaths(): Promise<string[]> {
    if (!fs.existsSync(path.join(this.checkoutDir, '.git'))) return [];
    const res = await this.git(['status', '--porcelain'], { cwd: this.checkoutDir, timeoutMs: 30_000 });
    if (res.code !== 0) return [];
    return res.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^[A-Z?!]{1,2}\s+/, ''));
  }

  async status(): Promise<SelfStatus> {
    const checkoutExists = fs.existsSync(path.join(this.checkoutDir, '.git'));
    return {
      repoUrl: this.repoUrl,
      branch: this.branch,
      checkoutDir: this.checkoutDir,
      checkoutExists,
      head: checkoutExists ? await this.head() : null,
      dirty: checkoutExists ? await this.dirtyPaths() : [],
      canPush: this.canPush,
      deployHook: this.hasDeployHook,
      publicUrl: this.publicUrl,
      appDir: this.appDir,
    };
  }

  async list(rel: string, depth = 2): Promise<{ entries: string[]; truncated: boolean }> {
    this.assertCheckedOut();
    const target = rel && rel.trim() && rel.trim() !== '.' ? this.resolve(rel) : { abs: this.checkoutDir, rel: '' };
    if (!fs.existsSync(target.abs)) throw new ToolError(`No such path in the repository: ${target.rel || '.'}`);
    if (!fs.statSync(target.abs).isDirectory()) return { entries: [target.rel], truncated: false };
    const entries: string[] = [];
    let truncated = false;
    const maxDepth = Math.min(6, Math.max(1, Math.round(depth)));
    const walk = (dir: string, level: number) => {
      let names: fs.Dirent[];
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      names.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of names) {
        if (entries.length >= MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory() && BLOCKED_SEGMENTS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const shown = toRel(this.checkoutDir, full);
        if (entry.isDirectory()) {
          entries.push(`${shown}/`);
          if (level < maxDepth) walk(full, level + 1);
        } else {
          entries.push(shown);
        }
      }
    };
    walk(target.abs, 1);
    return { entries, truncated };
  }

  async read(rel: string, fromLine = 1, maxLines = 400): Promise<{ rel: string; text: string; truncated: boolean; lines: number }> {
    this.assertCheckedOut();
    const target = this.resolve(rel);
    if (!fs.existsSync(target.abs)) throw new ToolError(`No such file in the repository: ${target.rel}`);
    const stat = fs.statSync(target.abs);
    if (stat.isDirectory()) throw new ToolError(`${target.rel} is a directory. Use action "list".`);
    if (stat.size > MAX_READ_BYTES) throw new ToolError(`${target.rel} is ${Math.round(stat.size / 1024)} KB, larger than the 1 MB read limit.`);
    const buf = fs.readFileSync(target.abs);
    if (buf.subarray(0, 8192).includes(0)) throw new ToolError(`${target.rel} looks binary.`);
    const all = buf.toString('utf8').split('\n');
    const start = Math.max(1, Math.round(fromLine));
    const count = Math.min(2000, Math.max(1, Math.round(maxLines)));
    const slice = all.slice(start - 1, start - 1 + count);
    return {
      rel: target.rel,
      text: slice.join('\n'),
      truncated: start - 1 + slice.length < all.length,
      lines: all.length,
    };
  }

  async search(pattern: string, rel = ''): Promise<{ hits: string[]; truncated: boolean; scanned: number }> {
    this.assertCheckedOut();
    const needle = String(pattern || '').trim();
    if (needle.length < 2) throw new ToolError('A search pattern of at least two characters is required.');
    let re: RegExp;
    try {
      re = new RegExp(needle, 'i');
    } catch {
      re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
    const root = rel && rel.trim() && rel.trim() !== '.' ? this.resolve(rel).abs : this.checkoutDir;
    const hits: string[] = [];
    let truncated = false;
    let scanned = 0;
    const walk = (dir: string) => {
      if (truncated) return;
      let names: fs.Dirent[];
      try {
        names = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of names) {
        if (truncated) return;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory() && BLOCKED_SEGMENTS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = fs.statSync(full);
        if (stat.size > 400 * 1024) continue;
        scanned++;
        let text: string;
        try {
          const buf = fs.readFileSync(full);
          if (buf.subarray(0, 4096).includes(0)) continue;
          text = buf.toString('utf8');
        } catch {
          continue;
        }
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          hits.push(`${toRel(this.checkoutDir, full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (hits.length >= MAX_SEARCH_HITS) {
            truncated = true;
            return;
          }
        }
      }
    };
    walk(root);
    return { hits, truncated, scanned };
  }

  /** The uncommitted diff of the checkout, for showing what is about to ship. */
  async diff(): Promise<{ diff: string; files: string[] }> {
    this.assertCheckedOut();
    const files = await this.dirtyPaths();
    if (!files.length) return { diff: '', files: [] };
    const res = await this.git(['diff', '--no-color', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 60_000 });
    let diff = res.code === 0 ? res.stdout : '';
    // Untracked files are not in `git diff`: include them, so a brand-new file
    // is never invisible in the preview of what will ship.
    for (const file of files) {
      const abs = path.join(this.checkoutDir, file);
      if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
      if (diff.includes(`b/${file}`)) continue;
      const text = fs.readFileSync(abs, 'utf8');
      diff += `\n${createTwoFilesPatch(`/dev/null`, file, '', text, '/dev/null', 'new file', { context: 2 })}`;
    }
    return { diff, files };
  }

  async write(rel: string, content: string): Promise<{ rel: string; bytes: number; created: boolean; diff: string }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      const target = this.resolve(rel);
      const text = String(content ?? '');
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > MAX_FILE_BYTES) throw new ToolError(`Content is ${Math.round(bytes / 1024)} KB; the write limit is ${MAX_FILE_BYTES / 1024} KB.`);
      const created = !fs.existsSync(target.abs);
      const before = created ? '' : fs.readFileSync(target.abs, 'utf8');
      fs.mkdirSync(path.dirname(target.abs), { recursive: true });
      fs.writeFileSync(target.abs, text, 'utf8');
      return { rel: target.rel, bytes, created, diff: this.previewDiff(target.rel, before, text, created) };
    });
  }

  async replace(rel: string, find: string, replaceWith: string, all = false): Promise<{ rel: string; replaced: number; diff: string }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      const target = this.resolve(rel);
      if (!fs.existsSync(target.abs)) throw new ToolError(`No such file in the repository: ${target.rel}`);
      const before = fs.readFileSync(target.abs, 'utf8');
      const needle = String(find ?? '');
      if (!needle) throw new ToolError('"find" is required for a replace.');
      const parts = before.split(needle);
      const replaced = all ? parts.length - 1 : Math.min(1, parts.length - 1);
      if (replaced === 0) throw new ToolError(`"find" does not appear in ${target.rel}. Read the file and copy the exact text.`);
      const after = all ? parts.join(String(replaceWith ?? '')) : before.replace(needle, () => String(replaceWith ?? ''));
      fs.writeFileSync(target.abs, after, 'utf8');
      return { rel: target.rel, replaced, diff: this.previewDiff(target.rel, before, after, false) };
    });
  }

  async remove(rel: string): Promise<{ rel: string; removed: boolean; diff: string }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      const target = this.resolve(rel);
      if (!fs.existsSync(target.abs)) throw new ToolError(`No such file in the repository: ${target.rel}`);
      const stat = fs.statSync(target.abs);
      if (stat.isDirectory()) throw new ToolError('Only files can be deleted here.');
      const before = fs.readFileSync(target.abs, 'utf8');
      fs.rmSync(target.abs, { force: true });
      return { rel: target.rel, removed: true, diff: this.previewDiff(target.rel, before, '', false) };
    });
  }

  /** Throw away uncommitted work, after an agent or the owner asks for a clean tree. */
  async reset(): Promise<{ head: string; discarded: string[] }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      const discarded = await this.dirtyPaths();
      const clean = await this.git(['clean', '-fd'], { cwd: this.checkoutDir, timeoutMs: 60_000 });
      if (clean.code !== 0) throw new ToolError(`Could not clean the checkout: ${(clean.stderr || clean.stdout).trim().slice(0, 400)}`);
      const reset = await this.git(['reset', '--hard', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 60_000 });
      if (reset.code !== 0) throw new ToolError(`Could not reset the checkout: ${(reset.stderr || reset.stdout).trim().slice(0, 400)}`);
      return { head: await this.head(), discarded };
    });
  }

  private previewDiff(rel: string, before: string, after: string, created: boolean): string {
    try {
      const patch = createTwoFilesPatch(rel, rel, before, after, created ? '/dev/null' : 'before', 'after', { context: 3 });
      return patch.length > 14_000 ? `${patch.slice(0, 10_000)}\n… [diff truncated: ${patch.length} chars] …\n${patch.slice(-3_000)}` : patch;
    } catch {
      return '';
    }
  }

  /**
   * Commit everything in the checkout and push it to the branch the deployment
   * builds from. The push is what makes the change real: the host rebuilds on it.
   */
  async commitAndPush(message: string): Promise<{ commit: string; branch: string; files: string[]; pushed: boolean; commitUrl: string }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      const files = await this.dirtyPaths();
      if (!files.length) throw new ToolError('There is nothing to deploy: the checkout has no changes.');
      if (!this.canPush) {
        throw new ToolError(
          'The checkout has changes but no credential that can push them. Ask the owner to set AI_AGENT_STUDIO_SELF_GIT_TOKEN '
          + '(a GitHub token with contents:write on ' + this.repoUrl + ') in the deployment environment, then call self_deploy again. '
          + 'The changes stay in the checkout until then.',
        );
      }
      const subject = String(message || '').trim().slice(0, 200) || 'Fix from inside the product';
      const add = await this.git(['add', '-A'], { cwd: this.checkoutDir, timeoutMs: 60_000 });
      if (add.code !== 0) throw new ToolError(`Could not stage the changes: ${(add.stderr || add.stdout).trim().slice(0, 400)}`);
      const commit = await this.git(
        ['-c', 'user.name=Nool agent', '-c', 'user.email=nool@users.noreply.github.com', 'commit', '-m', subject],
        { cwd: this.checkoutDir, timeoutMs: 60_000 },
      );
      if (commit.code !== 0) throw new ToolError(`Could not commit: ${(commit.stderr || commit.stdout).trim().slice(0, 600)}`);
      const sha = (await this.git(['rev-parse', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 20_000 })).stdout.trim();
      await this.pushHead(sha.slice(0, 7));
      return { commit: sha, branch: this.branch, files, pushed: true, commitUrl: this.commitUrl(sha) };
    });
  }

  /**
   * Push HEAD to the deployed branch. One place, so a fix, a revert and a
   * rollback all travel the same credential path.
   */
  private async pushHead(short: string): Promise<void> {
    const push = await this.git(
      [
        '-c',
        'credential.helper=!f() { echo username=x-access-token; echo "password=$AI_AGENT_STUDIO_SELF_GIT_TOKEN"; }; f',
        'push',
        'origin',
        `HEAD:${this.branch}`,
      ],
      { cwd: this.checkoutDir, timeoutMs: GIT_TIMEOUT_MS, extraEnv: { AI_AGENT_STUDIO_SELF_GIT_TOKEN: this.token } },
    );
    if (push.code !== 0) {
      const detail = (push.stderr || push.stdout).trim().slice(0, 800);
      throw new ToolError(
        `The commit ${short} is made but the push was refused: ${detail}. `
        + 'A token that is expired, lacks contents:write, or belongs to another account produces exactly this. '
        + 'The change is still in the checkout; fix the credential and call self_deploy again.',
      );
    }
  }

  /**
   * What "the site is up" actually means: the API answers and identifies this
   * app, and the page it serves contains the shell the browser boots from. A
   * 200 from any endpoint is not that - a broken deploy can answer 200 with an
   * error page or an empty document.
   */
  async healthCheck(): Promise<HealthReport> {
    const base = this.publicUrl.replace(/\/+$/, '');
    const at = Date.now();
    if (!base) {
      return { ok: true, checked: [], detail: 'No public URL is configured, so there is nothing to probe after a deploy.', at };
    }
    const checked: string[] = [];
    try {
      const res = await fetchWithTimeout(`${base}/api/about`, PROBE_TIMEOUT_MS);
      const body = await res.text();
      checked.push(`/api/about -> ${res.status}`);
      if (res.status !== 200) return { ok: false, checked, detail: `/api/about answered ${res.status}.`, at };
      let name = '';
      try {
        name = String((JSON.parse(body) as { appName?: string })?.appName || '');
      } catch {
        name = '';
      }
      if (!/ai agent studio/i.test(name)) {
        return { ok: false, checked, detail: `/api/about did not identify the app (appName "${name || 'missing'}").`, at };
      }
    } catch (err) {
      checked.push('/api/about -> no answer');
      return { ok: false, checked, detail: `The site did not answer: ${(err as Error)?.message || 'request failed'}.`, at };
    }
    try {
      const res = await fetchWithTimeout(`${base}/`, PROBE_TIMEOUT_MS);
      const html = await res.text();
      checked.push(`/ -> ${res.status} (${html.length} bytes)`);
      if (res.status !== 200) return { ok: false, checked, detail: `The page answered ${res.status}.`, at };
      if (!SHELL_MARKERS.some((re) => re.test(html))) {
        return { ok: false, checked, detail: 'The page loaded but the app shell was not in it.', at };
      }
    } catch (err) {
      checked.push('/ -> no answer');
      return { ok: false, checked, detail: `The page did not answer: ${(err as Error)?.message || 'request failed'}.`, at };
    }
    return { ok: true, checked, detail: 'The site answered and served the app shell.', at };
  }

  /**
   * Poll until the site is healthy or the window closes. A free instance spins
   * down when idle, so the first answer can take a minute: the window is
   * generous on purpose.
   */
  async waitForHealthy(opts: { timeoutMs: number; intervalMs?: number }): Promise<{
    ok: boolean;
    report: HealthReport;
    attempts: number;
    waitedMs: number;
  }> {
    const interval = Math.max(2000, opts.intervalMs ?? PROBE_INTERVAL_MS);
    const started = Date.now();
    let attempts = 0;
    let report = await this.healthCheck();
    attempts += 1;
    while (!report.ok && Date.now() - started < opts.timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, interval));
      report = await this.healthCheck();
      attempts += 1;
    }
    return { ok: report.ok, report, attempts, waitedMs: Date.now() - started };
  }

  /**
   * The last commit the live site was seen serving.
   *
   * In the database, not a file. The deployment runs on a free instance with no
   * disk, so the data directory is wiped by every deploy - which is exactly when
   * a rollback is needed. The database is the one thing here that persists.
   */
  async lastGood(): Promise<LastGood | null> {
    if (!this.settings) return this.lastGoodFromFile();
    try {
      const raw = await this.settings.getSetting(LAST_GOOD_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as LastGood;
      return parsed && typeof parsed.sha === 'string' ? parsed : null;
    } catch {
      return this.lastGoodFromFile();
    }
  }

  async recordGood(sha: string): Promise<void> {
    const record: LastGood = { sha, at: Date.now(), branch: this.branch };
    try {
      if (this.settings) await this.settings.setSetting(LAST_GOOD_KEY, JSON.stringify(record));
    } catch {
      /* fall through to the file, which at least survives a restart */
    }
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.lastGoodPath, JSON.stringify(record), 'utf8');
    } catch {
      /* a missing record only costs the rollback its target, never the deploy */
    }
  }

  private async lastGoodFromFile(): Promise<LastGood | null> {
    try {
      const raw = fs.readFileSync(this.lastGoodPath, 'utf8');
      const parsed = JSON.parse(raw) as LastGood;
      return parsed && typeof parsed.sha === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }

  private get lastGoodPath(): string {
    return path.join(this.dataDir, 'self-last-good.json');
  }

  /**
   * Keep unpushed work off the ephemeral disk: snapshot the working tree into a
   * commit object and push it to a side branch, without touching HEAD or the
   * index. A deploy can then wipe the checkout and the edit is still on the
   * remote, restorable by hand or by the next self_source sync.
   */
  async snapshotWork(): Promise<{ pushed: boolean; commit: string; branch: string; detail: string }> {
    return this.serialize(async () => {
      if (!fs.existsSync(path.join(this.checkoutDir, '.git'))) {
        return { pushed: false, commit: '', branch: WIP_BRANCH, detail: 'No checkout to snapshot.' };
      }
      const dirty = await this.dirtyPaths();
      if (!dirty.length) return { pushed: false, commit: '', branch: WIP_BRANCH, detail: 'Nothing to snapshot.' };
      // A temporary index, so the snapshot includes new files and never touches
      // the real index or HEAD: `git stash create` alone drops untracked files,
      // and a brand-new file is exactly what a self_edit often writes.
      const indexFile = path.join(this.dataDir, `.self-wip-index-${process.pid}`);
      try {
        const added = await this.git(['add', '-A'], { cwd: this.checkoutDir, timeoutMs: 60_000, extraEnv: { GIT_INDEX_FILE: indexFile } });
        if (added.code !== 0) {
          return { pushed: false, commit: '', branch: WIP_BRANCH, detail: `Could not snapshot the working tree: ${(added.stderr || added.stdout).trim().slice(0, 300)}` };
        }
        const tree = await this.git(['write-tree'], { cwd: this.checkoutDir, timeoutMs: 60_000, extraEnv: { GIT_INDEX_FILE: indexFile } });
        if (tree.code !== 0 || !tree.stdout.trim()) {
          return { pushed: false, commit: '', branch: WIP_BRANCH, detail: `Could not snapshot the working tree: ${(tree.stderr || tree.stdout).trim().slice(0, 300)}` };
        }
        const made = await this.git(
          ['-c', 'user.name=Nool', '-c', 'user.email=nool@localhost', 'commit-tree', tree.stdout.trim(), '-p', 'HEAD', '-m', `Unpushed work, ${new Date().toISOString()}`],
          { cwd: this.checkoutDir, timeoutMs: 60_000 },
        );
        const commit = made.stdout.trim();
        if (made.code !== 0 || !commit) {
          return { pushed: false, commit: '', branch: WIP_BRANCH, detail: `Could not snapshot the working tree: ${(made.stderr || made.stdout).trim().slice(0, 300)}` };
        }
        if (!this.canPush) {
          return { pushed: false, commit, branch: WIP_BRANCH, detail: 'Snapshot made locally, but there is no credential to push it; a deploy will still erase it.' };
        }
        const push = await this.git(
          [
            '-c',
            'credential.helper=!f() { echo username=x-access-token; echo "password=$AI_AGENT_STUDIO_SELF_GIT_TOKEN"; }; f',
            'push',
            'origin',
            `${commit}:refs/heads/${WIP_BRANCH}`,
          ],
          { cwd: this.checkoutDir, timeoutMs: GIT_TIMEOUT_MS, extraEnv: { AI_AGENT_STUDIO_SELF_GIT_TOKEN: this.token } },
        );
        if (push.code !== 0) {
          return { pushed: false, commit, branch: WIP_BRANCH, detail: `Could not push the snapshot: ${(push.stderr || push.stdout).trim().slice(0, 300)}` };
        }
        return { pushed: true, commit, branch: WIP_BRANCH, detail: `Snapshot of ${dirty.length} file(s) pushed to ${WIP_BRANCH}.` };
      } finally {
        try {
          fs.rmSync(indexFile, { force: true });
        } catch {
          /* a leftover temp index costs a few bytes, never a change */
        }
      }
    });
  }

  /** Undo one commit on the deployed branch, as a new commit that reverses it. */
  async revertCommit(sha: string, reason: string): Promise<{ commit: string; reverted: string }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      if (!this.canPush) throw new ToolError('No credential to push a revert with.');
      const revert = await this.git(
        ['-c', 'user.name=Nool agent', '-c', 'user.email=nool@users.noreply.github.com', 'revert', '--no-edit', sha],
        { cwd: this.checkoutDir, timeoutMs: 90_000 },
      );
      if (revert.code !== 0) {
        throw new ToolError(`Could not revert ${sha.slice(0, 7)}: ${(revert.stderr || revert.stdout).trim().slice(0, 500)}`);
      }
      const head = (await this.git(['rev-parse', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 20_000 })).stdout.trim();
      await this.pushHead(head.slice(0, 7));
      return { commit: head, reverted: sha };
    });
  }

  /**
   * Put the tree back to a known commit as a new commit on top, so history is
   * never rewritten and the host can still build it.
   */
  async restoreTo(sha: string, message: string): Promise<{ commit: string; restored: string; files: string[] }> {
    return this.serialize(async () => {
      this.assertCheckedOut();
      if (!this.canPush) throw new ToolError('No credential to push a rollback with.');
      const read = await this.git(['read-tree', '--reset', '-u', sha], { cwd: this.checkoutDir, timeoutMs: 90_000 });
      if (read.code !== 0) throw new ToolError(`Could not restore the tree at ${sha.slice(0, 7)}: ${(read.stderr || read.stdout).trim().slice(0, 500)}`);
      const staged = await this.git(['diff', '--cached', '--name-only'], { cwd: this.checkoutDir, timeoutMs: 30_000 });
      const files = staged.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      const commit = await this.git(
        ['-c', 'user.name=Nool agent', '-c', 'user.email=nool@users.noreply.github.com', 'commit', '-m', message.slice(0, 200)],
        { cwd: this.checkoutDir, timeoutMs: 60_000 },
      );
      if (commit.code !== 0) {
        throw new ToolError(`Could not commit the rollback: ${(commit.stderr || commit.stdout).trim().slice(0, 500)}`);
      }
      const head = (await this.git(['rev-parse', 'HEAD'], { cwd: this.checkoutDir, timeoutMs: 20_000 })).stdout.trim();
      await this.pushHead(head.slice(0, 7));
      return { commit: head, restored: sha, files };
    });
  }

  /** Ask a host that does not build on push to build now. */
  async triggerDeployHook(): Promise<{ called: boolean; detail: string }> {
    if (!this.deployHookUrl) return { called: false, detail: 'No deploy hook configured; the push itself triggers the build.' };
    try {
      const res = await fetch(this.deployHookUrl, { method: 'POST' });
      return { called: res.ok, detail: res.ok ? `Deploy hook answered ${res.status}.` : `Deploy hook answered ${res.status}.` };
    } catch (err) {
      return { called: false, detail: `Deploy hook failed: ${(err as Error)?.message || 'unknown error'}.` };
    }
  }

  /**
   * Put a read-only copy of the product's own source into a chat workspace, so
   * the agent starts with the code it is being asked to review instead of an
   * empty folder and a tool it has to think to call. Skips node_modules, build
   * output and the checkout's git metadata; the marker file records which
   * commit the copy came from, so a later call knows whether to refresh it.
   */
  async seedWorkspace(workspaceDir: string): Promise<{ seeded: boolean; dir: string; files: number; bytes: number; head: string; note: string }> {
    const target = path.join(workspaceDir, 'product-source');
    const marker = path.join(target, '.nool-source.json');
    const dir = path.resolve(workspaceDir);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const synced = await this.sync().catch(() => null);
    const head = (await this.head().catch(() => '')) || '';
    if (fs.existsSync(marker)) {
      let recorded = '';
      try {
        recorded = String((JSON.parse(fs.readFileSync(marker, 'utf8')) as { head?: string })?.head || '');
      } catch {
        recorded = '';
      }
      if (!head || recorded === head) {
        return { seeded: false, dir: target, files: 0, bytes: 0, head: recorded, note: 'The workspace already has a copy of the source at its recorded commit.' };
      }
      fs.rmSync(target, { recursive: true, force: true });
    }
    let files = 0;
    let bytes = 0;
    const copy = (from: string, to: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(from, { withFileTypes: true });
      } catch {
        return;
      }
      fs.mkdirSync(to, { recursive: true });
      for (const entry of entries) {
        if (bytes > MAX_SEED_BYTES || files > MAX_SEED_FILES) return;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory() && BLOCKED_SEGMENTS.has(entry.name)) continue;
        const src = path.join(from, entry.name);
        const dst = path.join(to, entry.name);
        if (entry.isDirectory()) {
          copy(src, dst);
          continue;
        }
        try {
          const stat = fs.statSync(src);
          if (stat.size > MAX_FILE_BYTES * 4) continue;
          fs.copyFileSync(src, dst);
          files += 1;
          bytes += stat.size;
        } catch {
          /* one unreadable file must not stop the copy */
        }
      }
    };
    copy(this.checkoutDir, target);
    fs.writeFileSync(marker, JSON.stringify({ head, at: Date.now(), source: this.repoUrl }), 'utf8');
    return {
      seeded: true,
      dir: target,
      files,
      bytes,
      head,
      note: synced?.note ? `${synced.note} Copied ${files} files (${Math.round(bytes / 1024)} KB) into ${target}.` : `Copied ${files} files into ${target}.`,
    };
  }

  /** A link to the commit, when the host is one that has such a page. */
  commitUrl(sha: string): string {
    if (!/^https:\/\/github\.com\//i.test(this.repoUrl)) return '';
    return `${this.repoUrl.replace(/\.git$/, '')}/commit/${sha}`;
  }
}
