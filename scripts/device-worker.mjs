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
import { readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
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

/**
 * Local input control.
 *
 * Everything that moves the mouse or types is refused while PANIC is set, and
 * PANIC can be thrown by the studio (a "panic" event on the stream) or right
 * here in this terminal (type "stop" and Enter, or press Ctrl+C). Nothing is
 * ever held down across a panic: a drag in progress gets its button released.
 */
let PANIC = false;
let INPUT_OFF_REASON = '';

function refuseInput(what) {
  if (!PANIC) return null;
  return { ok: false, output: `Input is stopped on this device${INPUT_OFF_REASON ? ` (${INPUT_OFF_REASON})` : ''}. Turn it back on from Settings → Devices in the studio, or restart the worker.`, error: 'INPUT_STOPPED', exitCode: null };
}

function panic(reason) {
  PANIC = true;
  INPUT_OFF_REASON = reason || 'stopped';
  // Release anything a drag may have left pressed.
  try {
    if (process.platform === 'win32') {
      spawn('powershell', ['-NoProfile', '-Command', 'Add-Type -MemberDefinition "[DllImport(\"user32.dll\")]public static extern void mouse_event(int f,int x,int y,int d,int e);" -Name M -Namespace W; [W.M]::mouse_event(4,0,0,0,0)'], { stdio: 'ignore' });
    } else {
      spawn('xdotool', ['mouseup', '1'], { stdio: 'ignore' });
      spawn('xdotool', ['mouseup', '3'], { stdio: 'ignore' });
    }
  } catch {
    /* nothing was held */
  }
  console.log(`\n[STOP] Local input disabled (${INPUT_OFF_REASON}). The agent can still read the screen and run terminal commands.`);
}

function run(cmd, args, timeoutMs = 15_000) {
  return new Promise((resolvePromise) => {
    let out = '';
    let err = '';
    const child = spawn(cmd, args, { windowsHide: true });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      resolvePromise({ code: -1, out, err: `${err}\n[timed out after ${Math.round(timeoutMs / 1000)}s]` });
    }, timeoutMs);
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolvePromise({ code: -1, out, err: String(e?.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ code, out, err }); });
  });
}

function ps(script, timeoutMs = 20_000) {
  return run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], timeoutMs);
}

const WIN_MOUSE = `Add-Type -MemberDefinition '[DllImport("user32.dll")]public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")]public static extern void mouse_event(int dwFlags,int dx,int dy,int dwData,int dwExtraInfo);' -Name U -Namespace W;`;

async function captureScreen() {
  if (process.platform === 'win32') {
    const file = join(process.env.TEMP || '.', `aias-shot-${Date.now()}.png`);
    const res = await ps(`${WIN_MOUSE}
Add-Type -AssemblyName System.Windows.Forms,System.Drawing;
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height;
$g = [System.Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);
$bmp.Save('${file.replace(/\\/g, '/')}', [System.Drawing.Imaging.ImageFormat]::Png);
Write-Output "$($b.Width)x$($b.Height)"`, 25_000);
    if (res.code !== 0) return { ok: false, output: `Could not capture the screen: ${res.err || res.out}`, exitCode: res.code };
    const bytes = readFileSync(file);
    try { unlinkSync(file); } catch { /* temp */ }
    return { ok: true, output: `Screenshot ${res.out.trim()}`, image: bytes.toString('base64'), exitCode: 0 };
  }
  // Linux: scrot talks to X11 directly (some ImageMagick builds ship without the
  // X11 delegate), so it goes first and import is the backup.
  const file = `/tmp/aias-shot-${Date.now()}.png`;
  let res = await run('scrot', ['-o', file]);
  if (res.code !== 0 || !existsSync(file)) res = await run('import', ['-window', 'root', file]);
  if (!existsSync(file)) {
    return { ok: false, output: `Could not capture the screen. Is a display available (DISPLAY=${process.env.DISPLAY || 'unset'})? ${res.err || res.out}`, exitCode: 1 };
  }
  const bytes = readFileSync(file);
  try { unlinkSync(file); } catch { /* temp */ }
  return { ok: true, output: `Screenshot ${Math.round(bytes.length / 1024)} KB`, image: bytes.toString('base64'), exitCode: 0 };
}

async function mouseAction(payload) {
  const stopped = refuseInput('mouse');
  if (stopped) return stopped;
  const x = Math.round(Number(payload.x) || 0);
  const y = Math.round(Number(payload.y) || 0);
  const action = String(payload.action || 'click');
  if (process.platform === 'win32') {
    const flags = { leftdown: '0x0002', leftup: '0x0004', rightdown: '0x0008', rightup: '0x0010', wheel: '0x0800' };
    let script = `${WIN_MOUSE} [W.U]::SetCursorPos(${x}, ${y}); Start-Sleep -Milliseconds 60;`;
    if (action === 'move') script += ' Write-Output "moved";';
    else if (action === 'click') script += ` [W.U]::mouse_event(${flags.leftdown},0,0,0,0); [W.U]::mouse_event(${flags.leftup},0,0,0,0); Write-Output "clicked";`;
    else if (action === 'double') script += ` [W.U]::mouse_event(${flags.leftdown},0,0,0,0); [W.U]::mouse_event(${flags.leftup},0,0,0,0); Start-Sleep -Milliseconds 90; [W.U]::mouse_event(${flags.leftdown},0,0,0,0); [W.U]::mouse_event(${flags.leftup},0,0,0,0); Write-Output "double-clicked";`;
    else if (action === 'right') script += ` [W.U]::mouse_event(${flags.rightdown},0,0,0,0); [W.U]::mouse_event(${flags.rightup},0,0,0,0); Write-Output "right-clicked";`;
    else if (action === 'scroll') script += ` [W.U]::mouse_event(${flags.wheel},0,0,${-Math.round(Number(payload.amount) || 3) * 120},0); Write-Output "scrolled";`;
    else if (action === 'drag') {
      const tx = Math.round(Number(payload.toX) || x);
      const ty = Math.round(Number(payload.toY) || y);
      script += ` [W.U]::mouse_event(${flags.leftdown},0,0,0,0); Start-Sleep -Milliseconds 120; [W.U]::SetCursorPos(${tx}, ${ty}); Start-Sleep -Milliseconds 120; [W.U]::mouse_event(${flags.leftup},0,0,0,0); Write-Output "dragged";`;
    } else return { ok: false, output: `Unknown mouse action "${action}".`, exitCode: 1 };
    const res = await ps(script, 20_000);
    return { ok: res.code === 0, output: res.code === 0 ? `${res.out.trim() || action} at ${x},${y}` : `Mouse action failed: ${res.err || res.out}`, exitCode: res.code };
  }
  const xd = (args) => run('xdotool', args, 12_000);
  let res;
  if (action === 'move') res = await xd(['mousemove', String(x), String(y)]);
  else if (action === 'click') res = await xd(['mousemove', String(x), String(y), 'click', '1']);
  else if (action === 'double') res = await xd(['mousemove', String(x), String(y), 'click', '--repeat', '2', '--delay', '90', '1']);
  else if (action === 'right') res = await xd(['mousemove', String(x), String(y), 'click', '3']);
  else if (action === 'scroll') {
    const amount = Math.round(Number(payload.amount) || 3);
    const button = amount < 0 ? '4' : '5';
    const times = Math.max(1, Math.abs(amount));
    res = await xd(['mousemove', String(x), String(y), 'click', '--repeat', String(times), '--delay', '40', button]);
  } else if (action === 'drag') {
    const tx = Math.round(Number(payload.toX) || x);
    const ty = Math.round(Number(payload.toY) || y);
    res = await xd(['mousemove', String(x), String(y), 'mousedown', '1', 'mousemove', String(tx), String(ty), 'mouseup', '1']);
  } else return { ok: false, output: `Unknown mouse action "${action}".`, exitCode: 1 };
  return { ok: res.code === 0, output: res.code === 0 ? `${action} at ${x},${y}` : `Mouse action failed: ${res.err || res.out}. Is xdotool installed and DISPLAY set?`, exitCode: res.code };
}

async function keyAction(payload) {
  const stopped = refuseInput('keys');
  if (stopped) return stopped;
  const text = typeof payload.text === 'string' ? payload.text : '';
  const combo = typeof payload.combo === 'string' ? payload.combo.trim() : '';
  if (!text && !combo) return { ok: false, output: 'Give either text to type or a key combo to press.', exitCode: 1 };
  if (process.platform === 'win32') {
    const escape = (t) => t.replace(/[+^%~(){}[\]]/g, (m) => `{${m}}`);
    const keys = combo ? combo.split('+').map((k) => (k.length === 1 ? k : `{${k.toUpperCase()}}`)).join('') : '';
    const script = `Add-Type -AssemblyName System.Windows.Forms; ${text ? `[System.Windows.Forms.SendKeys]::SendWait('${escape(text).replace(/'/g, "''")}');` : ''} ${keys ? `[System.Windows.Forms.SendKeys]::SendWait('${keys}');` : ''} Write-Output "sent"`;
    const res = await ps(script, 20_000);
    return { ok: res.code === 0, output: res.code === 0 ? `Sent ${text ? `text (${text.length} chars)` : ''}${combo ? ` ${combo}` : ''}`.trim() : `Keys failed: ${res.err || res.out}`, exitCode: res.code };
  }
  let res;
  if (text) res = await run('xdotool', ['type', '--delay', '25', '--', text], 30_000);
  if (combo && (!res || res.code === 0)) {
    const mapped = combo.replace(/\+/g, '+');
    res = await run('xdotool', ['key', '--clearmodifiers', mapped], 15_000);
  }
  return { ok: !!res && res.code === 0, output: res && res.code === 0 ? `Sent ${text ? `text (${text.length} chars)` : ''}${combo ? ` ${combo}` : ''}`.trim() : `Keys failed: ${res ? res.err || res.out : 'no display'}. Is xdotool installed and DISPLAY set?`, exitCode: res ? res.code : 1 };
}

async function windowAction(payload) {
  const action = String(payload.action || 'list');
  if (process.platform === 'win32') {
    const script = `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 40 Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress`;
    const res = await ps(script, 20_000);
    if (res.code !== 0) return { ok: false, output: `Could not list windows: ${res.err || res.out}`, exitCode: res.code };
    let list = [];
    try { list = JSON.parse(res.out.trim() || '[]'); } catch { list = []; }
    if (!Array.isArray(list)) list = [list];
    const titles = list.map((w) => `${w.Id}\t${w.ProcessName}\t${w.MainWindowTitle}`);
    if (action === 'focus') {
      const want = String(payload.name || '').toLowerCase();
      const hit = list.find((w) => String(w.MainWindowTitle || '').toLowerCase().includes(want));
      if (!hit) return { ok: false, output: `No window matching "${payload.name}". Open windows:\n${titles.join('\n')}`, exitCode: 1 };
      const focus = await ps(`Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::AppActivate(${hit.Id}) | Out-Null; Write-Output "focused"`, 15_000);
      return { ok: focus.code === 0, output: focus.code === 0 ? `Focused ${hit.MainWindowTitle}` : `Could not focus: ${focus.err || focus.out}`, exitCode: focus.code };
    }
    return { ok: true, output: titles.length ? titles.join('\n') : 'No visible windows.', exitCode: 0 };
  }
  let rows = [];
  const res = await run('wmctrl', ['-l'], 12_000);
  if (res.code === 0 && res.out.trim()) {
    rows = res.out.trim().split('\n').filter(Boolean).map((line) => {
      const id = line.split(/\s+/)[0];
      const title = line.replace(/^\S+\s+\S+\s+\S+\s+/, '');
      return { id, title };
    });
  } else {
    // No window manager (or no _NET_CLIENT_LIST): ask X directly.
    const ids = await run('xdotool', ['search', '--onlyvisible', '--name', '.*'], 12_000);
    for (const id of ids.out.trim().split('\n').filter(Boolean)) {
      const name = await run('xdotool', ['getwindowname', id], 5_000);
      const title = (name.out || '').trim();
      if (title) rows.push({ id, title });
    }
    if (!rows.length) return { ok: false, output: `Could not list windows: ${res.err || 'no windows visible'}. Is a display available (DISPLAY=${process.env.DISPLAY || 'unset'})?`, exitCode: 1 };
  }
  if (action === 'focus') {
    const want = String(payload.name || '').toLowerCase();
    const hit = rows.find((w) => w.title.toLowerCase().includes(want));
    if (!hit) return { ok: false, output: `No window matching "${payload.name}". Open windows:\n${rows.map((w) => w.title).join('\n')}`, exitCode: 1 };
    const focus = await run('wmctrl', ['-a', hit.title], 12_000);
    return { ok: focus.code === 0, output: focus.code === 0 ? `Focused ${hit.title}` : `Could not focus: ${focus.err || focus.out}`, exitCode: focus.code };
  }
  return { ok: true, output: rows.length ? rows.map((w) => `${w.id}\t${w.title}`).join('\n') : 'No windows open.', exitCode: 0 };
}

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
  if (kind === 'screen_shot') return captureScreen();
  if (kind === 'mouse') return mouseAction(payload || {});
  if (kind === 'keys') return keyAction(payload || {});
  if (kind === 'windows') return windowAction(payload || {});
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
      if (event === 'panic') {
        panic('stopped from the studio');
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

function watchKeyboardStop() {
  if (!process.stdin.isTTY) return;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (/^\s*(stop|s)\s*$/i.test(String(chunk))) panic('stopped from the worker terminal');
  });
  process.on('SIGINT', () => {
    panic('Ctrl+C in the worker terminal');
  });
}

async function main() {
  watchKeyboardStop();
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
