#!/usr/bin/env node
/**
 * AI Agent Studio — local device worker.
 *
 * Runs on YOUR machine and pairs to your studio. The studio sends it terminal
 * and file jobs over an outbound stream; nothing on this machine is reachable
 * from the internet, and nothing runs unless you started this process.
 *
 *   node device-worker.mjs --server https://your-studio --code ABCD-2345
 *
 * No config file. The pairing token is written to ~/.aias-device.json (0600).
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const MAX_OUTPUT = 20_000;
const STATE_FILE = join(homedir(), '.aias-device.json');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const server = (arg('server') || process.env.AIAS_SERVER || '').replace(/\/+$/, '');
if (!server) {
  console.error('Missing --server. Example: node device-worker.mjs --server https://your-studio.onrender.com');
  process.exit(1);
}

function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return null;
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return parsed && parsed.server === server && parsed.token ? parsed : null;
  } catch {
    return null;
  }
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (answer) => { rl.close(); res(answer.trim()); }));
}

async function pair(code) {
  const res = await fetch(`${server}/api/device/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name: hostname(), platform: `${platform()} ${process.arch}` }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body?.error?.message || `Pairing failed (HTTP ${res.status}).`);
  }
  return res.json();
}

function runTerminal(command, timeoutMs) {
  return new Promise((resolvePromise) => {
    // bash on Linux/macOS (and Windows via Git Bash/WSL on PATH); cmd.exe on a
    // bare Windows box, which has no bash.
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', command], { cwd: process.cwd(), env: process.env, windowsVerbatimArguments: true })
      : spawn('bash', ['-lc', command], { cwd: process.cwd(), env: process.env });
    let out = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish({ ok: false, output: `${out}\n[timed out after ${Math.round(timeoutMs / 1000)}s]`, exitCode: null });
    }, timeoutMs);
    const append = (chunk) => {
      out += chunk.toString();
      if (out.length > MAX_OUTPUT * 4) out = out.slice(-MAX_OUTPUT * 4);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (err) => finish({ ok: false, output: String(err?.message || err), exitCode: null }));
    child.on('close', (code) => finish({ ok: code === 0, output: out.slice(-MAX_OUTPUT), exitCode: code }));
    ACTIVE.add(child);
  });
}

const ACTIVE = new Set();
const CANCELLED = new Set();

function handleJob(job) {
  const { id, kind, payload } = job;
  if (CANCELLED.has(id)) {
    CANCELLED.delete(id);
    return { ok: false, output: '(stopped by the user)', error: 'ABORTED' };
  }
  if (kind === 'terminal') {
    return runTerminal(String(payload.command || ''), Math.min(180_000, Math.max(1_000, Number(payload.timeoutMs) || 60_000)));
  }
  if (kind === 'file_read') {
    const p = resolve(String(payload.path || '.'));
    try {
      const text = readFileSync(p, 'utf8');
      return { ok: true, output: text.slice(0, MAX_OUTPUT), exitCode: 0 };
    } catch (err) {
      return { ok: false, output: String(err?.message || err), exitCode: null };
    }
  }
  if (kind === 'file_write') {
    const p = resolve(String(payload.path || ''));
    try {
      writeFileSync(p, String(payload.content ?? ''), 'utf8');
      return { ok: true, output: `wrote ${String(payload.content ?? '').length} chars to ${p}`, exitCode: 0 };
    } catch (err) {
      return { ok: false, output: String(err?.message || err), exitCode: null };
    }
  }
  if (kind === 'file_list') {
    const p = resolve(String(payload.path || '.'));
    try {
      return { ok: true, output: readdirSync(p).join('\n').slice(0, MAX_OUTPUT), exitCode: 0 };
    } catch (err) {
      return { ok: false, output: String(err?.message || err), exitCode: null };
    }
  }
  return { ok: false, output: `Unknown job kind: ${kind}`, exitCode: null };
}

async function connect(token) {
  const res = await fetch(`${server}/api/device/stream`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
  });
  if (res.status === 401) {
    const err = new Error('revoked');
    err.revoked = true;
    throw err;
  }
  if (!res.ok || !res.body) throw new Error(`Stream failed (HTTP ${res.status}).`);

  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trimEnd();
      buffer = buffer.slice(idx + 1);
      if (!line) { event = 'message'; continue; }
      if (line.startsWith('event:')) { event = line.slice(6).trim(); continue; }
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (event === 'hello') {
        console.log(`Connected to ${server}. Waiting for jobs…`);
        continue;
      }
      if (event === 'revoked') {
        const err = new Error('revoked');
        err.revoked = true;
        throw err;
      }
      if (event === 'cancel') {
        const { id } = JSON.parse(data || '{}');
        CANCELLED.add(id);
        for (const child of ACTIVE) {
          try { child.kill('SIGTERM'); } catch { /* gone */ }
          ACTIVE.delete(child);
        }
        continue;
      }
      if (event === 'job') {
        const job = JSON.parse(data || '{}');
        console.log(`→ ${job.kind} ${String(job.payload?.command || job.payload?.path || '').slice(0, 120)}`);
        Promise.resolve(handleJob(job))
          .catch((err) => ({ ok: false, output: String(err?.message || err), exitCode: null }))
          .then(async (result) => {
            await fetch(`${server}/api/device/jobs/${job.id}/result`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify(result),
            }).catch(() => {});
          });
      }
    }
  }
}

async function main() {
  const state = loadState();
  let token = state?.token;
  if (!token) {
    const code = arg('code') || process.env.AIAS_CODE || (await ask('Pairing code from Settings → Devices: '));
    if (!code) {
      console.error('No pairing code.');
      process.exit(1);
    }
    const paired = await pair(code);
    token = paired.token;
    saveState({ server, token, deviceId: paired.deviceId, name: paired.name });
    console.log(`Paired as "${paired.name}". Token saved to ${STATE_FILE} (keep it private).`);
  }
  for (;;) {
    try {
      await connect(token);
    } catch (err) {
      if (err?.revoked) {
        // The studio dropped this device: re-pair automatically when a code was
        // supplied, otherwise stop so a stale token can never sit there silently.
        const fresh = arg('code') || process.env.AIAS_CODE;
        if (!fresh) {
          console.error('This device was disconnected from the studio. Pair it again with a new code.');
          process.exit(2);
        }
        console.error('This device was disconnected. Pairing again with the supplied code…');
        const paired = await pair(fresh);
        token = paired.token;
        saveState({ server, token, deviceId: paired.deviceId, name: paired.name });
        console.log(`Paired as "${paired.name}".`);
        continue;
      }
      console.error(`Connection lost (${err?.message || err}). Reconnecting in 5s…`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
