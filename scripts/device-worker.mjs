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
import { readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync, mkdirSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const MAX_OUTPUT = 20_000;
const STATE_FILE = join(homedir(), '.aias-device.json');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const server = (arg('server') || process.env.AIAS_SERVER || '').replace(/\/+$/, '');
/** Seconds of microphone audio one spoken command records. */
const VOICE_SECONDS = Math.max(2, Math.min(20, Number(arg('voice-seconds', '6')) || 6));
/** The global hotkey that starts a spoken command, in Windows form: CTRL+ALT+SPACE. */
const HOTKEY = arg('hotkey', 'CTRL+ALT+SPACE');
/** Presence is on by default on Windows; --no-presence keeps the worker headless. */
const PRESENCE_WANTED = process.argv.includes('--no-presence') ? false : process.platform === 'win32';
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
  // Release anything a drag may have left pressed, and any modifier the agent
  // was holding: a stuck Ctrl after a stop is the difference between a machine
  // the user can use and one that behaves like it is broken.
  try {
    // A phone has no desktop to release, and a missing xdotool used to throw an
    // unhandled 'error' event that killed the whole worker mid-run. Every child
    // here carries an error handler and a phone spawns nothing at all.
    if (ON_PHONE) {
      /* nothing is held on a phone */
    } else if (process.platform === 'win32') {
      const child = spawn('powershell', ['-NoProfile', '-Command', 'Add-Type -MemberDefinition "[DllImport(\"user32.dll\")]public static extern void mouse_event(int f,int x,int y,int d,int e); [DllImport(\"user32.dll\")]public static extern void keybd_event(byte k,byte s,uint f,int e);" -Name M -Namespace W; [W.M]::mouse_event(4,0,0,0,0); [W.M]::mouse_event(16,0,0,0,0); foreach ($k in 0x10,0x11,0x12,0x5B,0x5C,0x0D,0x09) { [W.M]::keybd_event($k,0,2,0) }'], { stdio: 'ignore' });
      child.on('error', () => undefined);
    } else {
      for (const button of ['1', '3']) {
        const child = spawn('xdotool', ['mouseup', button], { stdio: 'ignore' });
        child.on('error', () => undefined);
      }
    }
  } catch {
    /* nothing was held */
  }
  console.log(
    `\n[STOP] Local input disabled (${INPUT_OFF_REASON}). The agent can still read the screen and run terminal commands.`
    + '\n       Input comes back on its own the next time the studio starts a run with control switched on;'
    + ' or restart this worker.',
  );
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

/* ------------------------------------------------------------------ *
 * Android over adb
 *
 * The worker is the only thing that talks to the phone: it finds or
 * downloads platform-tools, pairs with the phone's wireless-debugging
 * code, and drives it with plain `adb` commands. Nothing here needs a
 * native build step, and the phone never has to be reachable from the
 * internet — adb connect runs from this machine.
 * ------------------------------------------------------------------ */

const ADB_HOME = join(homedir(), '.aias-platform-tools');
let ADB = '';

function adbExeName() {
  return process.platform === 'win32' ? 'adb.exe' : 'adb';
}

function adbDownloadUrl() {
  const plat = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
  return `https://dl.google.com/android/repository/platform-tools-latest-${plat}.zip`;
}

async function unzipFile(zip, dest) {
  if (process.platform === 'win32') {
    return ps(`Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force; Write-Output "ok"`, 180_000);
  }
  return run('unzip', ['-oq', zip, '-d', dest], 180_000);
}

/**
 * Find adb: PATH first, then our own copy, then download platform-tools.
 * Returns { path } on success or { error } with something a person can act on.
 */
async function ensureAdb(onProgress = () => {}) {
  if (ADB) return { path: ADB };
  const onPath = await run(adbExeName(), ['version'], 8_000);
  if (onPath.code === 0) {
    ADB = adbExeName();
    return { path: ADB };
  }
  const bundled = join(ADB_HOME, 'platform-tools', adbExeName());
  if (existsSync(bundled)) {
    const check = await run(bundled, ['version'], 8_000);
    if (check.code === 0) {
      ADB = bundled;
      return { path: ADB };
    }
  }
  onProgress('Downloading Android platform-tools (about 12 MB, one time)…');
  try {
    mkdirSync(ADB_HOME, { recursive: true });
    const zip = join(ADB_HOME, 'platform-tools.zip');
    const res = await fetch(adbDownloadUrl());
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(zip, buf);
    const un = await unzipFile(zip, ADB_HOME);
    if (un.code !== 0) throw new Error(un.err || un.out || 'unzip failed');
    if (process.platform !== 'win32') {
      await run('chmod', ['-R', 'u+x', join(ADB_HOME, 'platform-tools')], 20_000);
    }
    try { unlinkSync(zip); } catch { /* keep */ }
    const check = await run(bundled, ['version'], 10_000);
    if (check.code !== 0) throw new Error(check.err || check.out || 'adb did not run');
    ADB = bundled;
    return { path: ADB };
  } catch (err) {
    return {
      error:
        `Could not download Android platform-tools (${String(err?.message || err)}). ` +
        `Install adb yourself and put it on PATH, or unzip platform-tools into ${join(ADB_HOME, 'platform-tools')}. ` +
        'Get it from https://developer.android.com/tools/releases/platform-tools',
    };
  }
}

/** Run adb and return {code,out,err}; a missing adb is a readable message. */
async function adb(serial, args, timeoutMs = 30_000) {
  const found = await ensureAdb();
  if (found.error) return { code: -1, out: '', err: found.error };
  const full = serial ? ['-s', serial, ...args] : args;
  return run(found.path, full, timeoutMs);
}

/** adb exec-out returns raw bytes; keep them out of the utf8 path. */
function runBinary(exe, args, timeoutMs = 40_000) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    let err = '';
    const child = spawn(exe, args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (c) => chunks.push(Buffer.from(c)));
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolvePromise({ code: -1, buf: Buffer.alloc(0), err: String(e?.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolvePromise({ code, buf: Buffer.concat(chunks), err }); });
  });
}

function adbBinary(serial, args, timeoutMs = 40_000) {
  return new Promise(async (resolvePromise) => {
    const found = await ensureAdb();
    if (found.error) return resolvePromise({ code: -1, buf: Buffer.alloc(0), err: found.error });
    const full = serial ? ['-s', serial, ...args] : args;
    resolvePromise(await runBinary(found.path, full, timeoutMs));
  });
}

/**
 * A worker running on the phone itself (Termux) needs no adb at all: screencap,
 * input, pm, am and getprop are local Android binaries. Routing those jobs
 * through adb meant that a dropped wireless-debugging session made every phone
 * tool answer "no phone connected" while the worker was up and healthy.
 */
const ON_PHONE = (() => {
  try {
    return process.platform === 'android' || existsSync('/system/bin/screencap');
  } catch {
    return false;
  }
})();
const LOCAL_SERIAL = 'local';

function localArgs(args) {
  return args[0] === 'shell' || args[0] === 'exec-out' ? args.slice(1) : args;
}

/**
 * Termux does not put /system/bin on PATH, so a bare "screencap" spawns as
 * ENOENT even though the binary is right there. Android's own tools live in
 * /system/bin: use the absolute path when it exists.
 */
function androidExe(bin) {
  if (!ON_PHONE) return bin;
  try {
    if (existsSync(`/system/bin/${bin}`)) return `/system/bin/${bin}`;
  } catch {
    /* fall through to the bare name */
  }
  return bin;
}

/**
 * adb is the only way an app like Termux can capture the screen or inject input:
 * `screencap` and `input` belong to the shell user, so a plain app gets an empty
 * image and no taps. On the phone, adb is therefore preferred whenever it exists
 * and its device is usable, and the local binaries are only the fallback.
 *
 * When adb exists but the phone is unauthorized or offline, that is what the
 * caller must hear - "no phone connected" sent everyone chasing the wrong fault
 * three times tonight.
 */
let ADB_STATE = { at: 0, serial: '', reason: '' };

async function adbOnPhone() {
  if (Date.now() - ADB_STATE.at < 15_000) return ADB_STATE;
  const has = await run('sh', ['-c', 'command -v adb'], 6_000);
  if (has.code !== 0) {
    ADB_STATE = { at: Date.now(), serial: '', reason: 'no-adb' };
    return ADB_STATE;
  }
  const list = await run('adb', ['devices'], 12_000);
  const rows = String(list.out || '')
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  const good = rows.find((l) => /\sdevice$/.test(l));
  if (good) {
    ADB_STATE = { at: Date.now(), serial: good.split(/\s+/)[0], reason: '' };
    return ADB_STATE;
  }
  const unauthorized = rows.find((l) => /\sunauthorized$/.test(l));
  const offline = rows.find((l) => /\soffline$/.test(l));
  ADB_STATE = { at: Date.now(), serial: '', reason: unauthorized ? 'unauthorized' : offline ? 'offline' : 'none' };
  return ADB_STATE;
}

/** Why a phone command could not run, in the words of the actual fault. */
async function phoneFault(fallback) {
  if (!ON_PHONE) return fallback;
  const st = await adbOnPhone();
  if (st.reason === 'unauthorized') {
    return 'Android is waiting for you to allow USB debugging on the phone. Accept the "Allow USB debugging?" prompt on the phone (tick "always allow"), then try again.';
  }
  if (st.reason === 'offline') {
    return 'The phone shows in adb as offline. Turn wireless debugging off and on again on the phone, then reconnect.';
  }
  if (st.reason === 'no-adb') {
    return 'This worker has no adb, and Android only lets adb read the screen or inject taps. Install it in Termux with: pkg install android-tools';
  }
  return fallback;
}

/** Run a phone command here when this worker is the phone, over adb otherwise. */
async function phoneRun(serial, args, timeoutMs = 30_000) {
  if (!ON_PHONE) return adb(serial, args, timeoutMs);
  if (serial && serial !== LOCAL_SERIAL) return adb(serial, args, timeoutMs);
  const st = await adbOnPhone();
  if (st.serial) return adb(st.serial, args, timeoutMs);
  const parts = localArgs(args);
  return run(androidExe(parts[0]), parts.slice(1), timeoutMs);
}

/** Same routing for commands that return raw bytes (a screenshot). */
async function phoneBinary(serial, args, timeoutMs = 40_000) {
  if (!ON_PHONE) return adbBinary(serial, args, timeoutMs);
  if (serial && serial !== LOCAL_SERIAL) return adbBinary(serial, args, timeoutMs);
  const st = await adbOnPhone();
  if (st.serial) return adbBinary(st.serial, args, timeoutMs);
  const parts = localArgs(args);
  return runBinary(androidExe(parts[0]), parts.slice(1), timeoutMs);
}

async function adbDevices() {
  // On the phone the only device this worker can drive is itself - through adb
  // when that is usable, otherwise locally.
  if (ON_PHONE) {
    const st = await adbOnPhone();
    return { list: [st.serial || LOCAL_SERIAL] };
  }
  const res = await adb('', ['devices'], 15_000);
  if (res.code !== 0) return { error: res.err || res.out || 'adb devices failed', list: [] };
  const list = res.out
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/\s+/))
    .filter((p) => p.length >= 2 && p[1] === 'device')
    .map((p) => p[0]);
  return { list };
}

async function phoneInfo(serial) {
  const model = await phoneRun(serial, ['shell', 'getprop', 'ro.product.model'], 15_000);
  const maker = await phoneRun(serial, ['shell', 'getprop', 'ro.product.manufacturer'], 15_000);
  const size = await phoneRun(serial, ['shell', 'wm', 'size'], 15_000);
  const name = `${(maker.out || '').trim()} ${(model.out || '').trim()}`.trim() || serial;
  return { serial, name, screen: (size.out || '').trim() };
}

let TOKEN = '';

/** Tell the studio about a phone so it gets its own row next to the computer. */
async function registerPhone(serial) {
  if (!TOKEN) return;
  const info = await phoneInfo(serial);
  const res = await fetch(`${server}/api/device/phones`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ serial, name: info.name }),
  }).catch(() => null);
  if (res && res.ok) console.log(`Phone registered in the studio: ${info.name} (${serial}).`);
  else console.log(`Phone connected (${info.name}) but the studio did not take the registration.`);
}

/** Re-register phones that are already connected when the worker starts. */
async function syncPhones() {
  const d = await adbDevices();
  if (d.error) return;
  for (const serial of d.list) await registerPhone(serial);
}

/**
 * The phone's live screen for the studio's panel.
 *
 * The panel watches /api/devices/:id/screen/stream; frames arrive here and are
 * posted to /api/device/frames with the device token. The phone paces itself:
 * the POST answer says how many panels are watching, so with nobody watching it
 * drops to one frame every few seconds instead of burning battery on a screen
 * nobody sees.
 */
let CAST_TIMER = null;
let CAST_VIEWERS = 0;
let CAST_BUSY = false;
let CAST_FAILS = 0;
let CAST_CONVERTER = null; // '' = none found, 'ffmpeg' | 'convert' once known

async function castConverter() {
  if (CAST_CONVERTER !== null) return CAST_CONVERTER;
  const probe = await run('sh', ['-c', 'command -v ffmpeg || command -v convert'], 5_000);
  const out = String(probe.out || '').trim().split('\n')[0];
  CAST_CONVERTER = /ffmpeg/.test(out) ? 'ffmpeg' : /convert/.test(out) ? 'convert' : '';
  if (CAST_CONVERTER) console.log(`[cast] screen frames will be JPEG (${CAST_CONVERTER}).`);
  else console.log('[cast] no ffmpeg or ImageMagick on this phone: frames go out as PNG, which the panel can also read.');
  return CAST_CONVERTER;
}

async function captureFrame() {
  const shot = await phoneBinary(LOCAL_SERIAL, ['exec-out', 'screencap', '-p'], 20_000);
  if (shot.code !== 0 || !shot.buf.length || shot.buf[0] !== 0x89) return null;
  const conv = await castConverter();
  if (!conv) return { data: shot.buf.toString('base64'), w: 0, h: 0 };
  try {
    const png = join(homedir(), '.aias-frame.png');
    const jpg = join(homedir(), '.aias-frame.jpg');
    writeFileSync(png, shot.buf);
    const cmd = conv === 'ffmpeg'
      ? `ffmpeg -y -loglevel error -i "${png}" -vf scale=720:-2 -q:v 6 "${jpg}"`
      : `convert "${png}" -resize 720x -quality 70 "${jpg}"`;
    const made = await run('sh', ['-c', cmd], 10_000);
    if (made.code === 0) {
      const buf = readFileSync(jpg);
      if (buf.length) return { data: buf.toString('base64'), w: 0, h: 0 };
    }
  } catch {
    /* fall through to the PNG */
  }
  return { data: shot.buf.toString('base64'), w: 0, h: 0 };
}

async function castOnce() {
  if (!TOKEN || CAST_BUSY) return;
  CAST_BUSY = true;
  try {
    const frame = await captureFrame();
    if (!frame) {
      CAST_FAILS += 1;
      return;
    }
    CAST_FAILS = 0;
    const res = await fetch(`${server}/api/device/frames`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(frame),
    }).catch(() => null);
    if (res && res.ok) {
      const j = await res.json().catch(() => null);
      if (j && typeof j.viewers === 'number') CAST_VIEWERS = j.viewers;
    }
  } finally {
    CAST_BUSY = false;
  }
}

function startCast() {
  if (CAST_TIMER) return;
  const tick = async () => {
    if (!CAST_TIMER) return;
    await castOnce();
    if (!CAST_TIMER) return;
    const wait = CAST_FAILS > 3 ? 15_000 : CAST_VIEWERS > 0 ? 1_200 : 4_000;
    CAST_TIMER = setTimeout(tick, wait);
    CAST_TIMER.unref?.();
  };
  CAST_TIMER = setTimeout(tick, 1_000);
  CAST_TIMER.unref?.();
  console.log('[cast] phone screen sharing started.');
}

function stopCast() {
  if (!CAST_TIMER) return;
  clearTimeout(CAST_TIMER);
  CAST_TIMER = null;
  console.log('[cast] phone screen sharing stopped.');
}

function adbEscapeText(text) {
  // `input text` goes through the device shell: escape what it would eat and
  // turn spaces into %s, which is how input text spells a space.
  return String(text)
    .replace(/([\\"'`$&|;<>()*?[\]{}#!~^])/g, '\\$1')
    .replace(/ /g, '%s')
    .replace(/\n/g, '%s');
}

const PHONE_KEYS = {
  back: '4',
  home: '3',
  recent: '187',
  recents: '187',
  appswitch: '187',
  enter: '66',
  power: '26',
  wake: '224',
  sleep: '223',
  volumeup: '24',
  volumedown: '25',
  camera: '27',
  menu: '82',
  notification: '83',
};

async function phoneJob(kind, payload) {
  let serial = String(payload.__serial || payload.serial || '');
  // Pairing and connecting happen before any phone exists, so they carry no serial.
  if (!serial && kind !== 'phone_pair' && kind !== 'phone_connect') {
    if (ON_PHONE) {
      serial = LOCAL_SERIAL;
    } else {
      const found = await adbDevices();
      serial = found.list[0] || '';
      if (!serial) return { ok: false, output: 'No Android phone is connected over adb. Pair one from Settings → Devices first (أضف موبايل).', exitCode: null };
    }
  }
  const inputGated = kind === 'phone_tap' || kind === 'phone_swipe' || kind === 'phone_type' || kind === 'phone_keys' || kind === 'phone_apps';
  if (inputGated && kind !== 'phone_apps') {
    const stopped = refuseInput(kind.replace('phone_', ''));
    if (stopped) return stopped;
  }

  if (kind === 'phone_shot') {
    const shot = await phoneBinary(serial, ['exec-out', 'screencap', '-p'], 45_000);
    if (shot.code !== 0 || !shot.buf.length || shot.buf[0] !== 0x89) {
      const why = await phoneFault(shot.err || 'the screen came back empty');
      return { ok: false, output: `Could not capture the phone screen: ${why}`, exitCode: shot.code || 1 };
    }
    return { ok: true, output: `Phone screenshot ${Math.round(shot.buf.length / 1024)} KB`, image: shot.buf.toString('base64'), exitCode: 0 };
  }

  if (kind === 'phone_tap') {
    const x = Math.round(Number(payload.x) || 0);
    const y = Math.round(Number(payload.y) || 0);
    const res = await phoneRun(serial, ['shell', 'input', 'tap', String(x), String(y)], 20_000);
    return { ok: res.code === 0, output: res.code === 0 ? `Tapped ${x},${y} on the phone` : `Phone tap failed: ${res.err || res.out}`, exitCode: res.code };
  }

  if (kind === 'phone_swipe') {
    const nums = [payload.x1, payload.y1, payload.x2, payload.y2].map((v) => Math.round(Number(v) || 0));
    const ms = Math.min(10_000, Math.max(50, Math.round(Number(payload.durationMs) || 300)));
    const res = await phoneRun(serial, ['shell', 'input', 'swipe', ...nums.map(String), String(ms)], 25_000);
    return { ok: res.code === 0, output: res.code === 0 ? `Swiped ${nums[0]},${nums[1]} → ${nums[2]},${nums[3]} (${ms}ms)` : `Phone swipe failed: ${res.err || res.out}`, exitCode: res.code };
  }

  if (kind === 'phone_type') {
    const text = String(payload.text || '');
    if (!text) return { ok: false, output: 'Nothing to type.', exitCode: 1 };
    if (/[^\x20-\x7E]/.test(text)) {
      // `input text` only speaks ASCII. Arabic and other scripts need the
      // ADBKeyboard IME, which is a one-time install on the phone.
      const bc = await phoneRun(serial, ['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_TEXT', '--es', 'msg', text], 25_000);
      if (/Broadcast completed/i.test(bc.out || '')) return { ok: true, output: `Typed ${text.length} characters (via ADBKeyboard)`, exitCode: 0 };
      return {
        ok: false,
        output: `"${text.slice(0, 40)}" is not ASCII, and Android's built-in input command only types ASCII. Install the ADBKeyboard app on the phone and set it as the input method, then this works: https://github.com/senzhk/ADBKeyBoard`,
        exitCode: 1,
      };
    }
    const res = await phoneRun(serial, ['shell', 'input', 'text', adbEscapeText(text)], 30_000);
    return { ok: res.code === 0, output: res.code === 0 ? `Typed ${text.length} characters on the phone` : `Phone type failed: ${res.err || res.out}`, exitCode: res.code };
  }

  if (kind === 'phone_keys') {
    const raw = String(payload.key || 'back').trim().toLowerCase();
    const code = PHONE_KEYS[raw] || (/^\d+$/.test(raw) ? raw : '');
    if (!code) return { ok: false, output: `Unknown key "${raw}". Use back, home, recent, enter, power, volumeup, volumedown, or a raw Android keycode.`, exitCode: 1 };
    const res = await phoneRun(serial, ['shell', 'input', 'keyevent', code], 20_000);
    return { ok: res.code === 0, output: res.code === 0 ? `Pressed ${raw} (keycode ${code})` : `Phone key failed: ${res.err || res.out}`, exitCode: res.code };
  }

  if (kind === 'phone_apps') {
    const pkg = String(payload.package || '').trim();
    if (!pkg) {
      const res = await phoneRun(serial, ['shell', 'pm', 'list', 'packages', '-3'], 25_000);
      if (res.code !== 0) return { ok: false, output: `Could not list phone apps: ${res.err || res.out}`, exitCode: res.code };
      const rows = (res.out || '').split('\n').map((l) => l.trim().replace(/^package:/, '')).filter(Boolean).sort();
      return { ok: true, output: rows.length ? rows.join('\n') : 'No user-installed apps on this phone.', exitCode: 0 };
    }
    let res = await phoneRun(serial, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], 30_000);
    if (res.code !== 0 || /No activities found|monkey aborted/i.test(res.out || '')) {
      const alt = await phoneRun(serial, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg], 20_000);
      const activity = (alt.out || '').split('\n').map((l) => l.trim()).filter((l) => l.includes('/')).pop();
      if (activity) res = await phoneRun(serial, ['shell', 'am', 'start', '-n', activity], 30_000);
    }
    return { ok: res.code === 0, output: res.code === 0 ? `Launched ${pkg}` : `Could not launch ${pkg}: ${res.err || res.out}`, exitCode: res.code };
  }

  if (kind === 'phone_pair') {
    const addr = String(payload.address || '').trim();
    const code = String(payload.code || '').trim();
    if (!addr || !code) return { ok: false, output: 'Give the pairing address (ip:port shown under "Pair device with pairing code") and the 6-digit code.', exitCode: 1 };
    const res = await adb('', ['pair', addr, code], 90_000);
    const text = `${res.out || ''}${res.err || ''}`.trim();
    const ok = /Successfully paired/i.test(text);
    return { ok, output: ok ? `Paired with ${addr}. Now connect to the other address (the one under "IP address & Port").` : `adb pair ${addr} failed: ${text || `exit ${res.code}`}`, exitCode: res.code };
  }

  if (kind === 'phone_connect') {
    const addr = String(payload.address || '').trim();
    if (!addr) return { ok: false, output: 'Give the connect address (ip:port from "IP address & Port").', exitCode: 1 };
    const res = await adb('', ['connect', addr], 60_000);
    const text = `${res.out || ''}${res.err || ''}`.trim();
    if (!/connected to|already connected/i.test(text)) return { ok: false, output: `adb connect ${addr} failed: ${text || `exit ${res.code}`}`, exitCode: res.code || 1 };
    const d = await adbDevices();
    const serial = d.list.find((s) => s === addr) || d.list.find((s) => addr.startsWith(s.split(':')[0])) || d.list[0] || '';
    if (!serial) return { ok: false, output: `adb connected to ${addr} but no device showed up. Check the phone still has wireless debugging on.`, exitCode: 1 };
    await registerPhone(serial);
    const info = await phoneInfo(serial);
    return { ok: true, output: `Connected to ${info.name} (${serial})${info.screen ? ` · ${info.screen}` : ''}. It is now a phone row in Settings → Devices.`, exitCode: 0 };
  }

  if (kind === 'phone_info') {
    const info = await phoneInfo(serial);
    const d = await adbDevices();
    return { ok: true, output: `${info.name}\nserial ${info.serial}${info.screen ? `\n${info.screen}` : ''}\nconnected: ${d.list.join(', ') || 'none'}`, exitCode: 0 };
  }

  return { ok: false, output: `Unknown phone job: ${kind}`, exitCode: null };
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
  if (kind === 'phone_shot' || kind === 'phone_tap' || kind === 'phone_swipe' || kind === 'phone_type' || kind === 'phone_keys' || kind === 'phone_apps' || kind === 'phone_pair' || kind === 'phone_connect' || kind === 'phone_info') {
    return phoneJob(kind, payload || {});
  }
  // A phone worker has no desktop: a screen job there means the phone screen,
  // so a chat that reaches for the computer tool still gets a real picture.
  if (ON_PHONE && (kind === 'mouse' || kind === 'keys' || kind === 'windows')) {
    return {
      ok: false,
      output: 'This device is an Android phone, not a computer: there is no mouse, keyboard or window list to drive. Use phone_tap, phone_swipe, phone_type, phone_keys or phone_open_app.',
      exitCode: 1,
    };
  }
  if (kind === 'screen_shot') return ON_PHONE ? phoneJob('phone_shot', {}) : captureScreen();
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


/* ------------------------------------------------------------------ *
 * Presence on the machine
 *
 * The agent is only useful if reaching it does not mean finding a browser tab.
 * On Windows the worker starts a small helper (device-presence.ps1) that owns
 * a tray icon, a global hotkey and the Esc-Esc stop gesture, and prints one
 * line per event. This side does the work: it records, resamples, posts and
 * tells the studio to stop. The helper holds no token and decides nothing.
 *
 * Everything here is Windows-only for now; on other platforms the worker is
 * exactly what it was.
 * ------------------------------------------------------------------ */

const PRESENCE_HELPER = 'device-presence.ps1';
const PRESENCE_LOCAL = join(homedir(), '.aias-presence.ps1');
let PRESENCE = null;
let VOICE_BUSY = false;

/**
 * The helper next to this file when the repo is checked out, or the copy the
 * studio serves when the worker was downloaded on its own (the one-line start).
 */
async function presenceScriptPath() {
  const beside = join(fileURLToPath(new URL('.', import.meta.url)), PRESENCE_HELPER);
  if (existsSync(beside)) return beside;
  if (existsSync(PRESENCE_LOCAL)) return PRESENCE_LOCAL;
  try {
    const res = await fetch(`${server}/api/device/presence.ps1`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (!/param\s*\(/i.test(text)) throw new Error('the studio did not return the helper');
    writeFileSync(PRESENCE_LOCAL, text, 'utf8');
    return PRESENCE_LOCAL;
  } catch (err) {
    console.log(`[presence] could not fetch the helper (${String(err?.message || err)}). Hotkey and tray stay off.`);
    return '';
  }
}

/** RIFF/WAVE -> format plus the raw sample bytes. Null when it is not a WAV. */
function decodeWav(buf) {
  if (!buf || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        sampleRate: buf.readUInt32LE(start + 4),
        bits: buf.readUInt16LE(start + 14),
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the GUID.
      if (fmt.format === 0xFFFE && size >= 26) fmt.format = buf.readUInt16LE(start + 24);
    } else if (id === 'data') {
      data = buf.subarray(start, Math.min(buf.length, start + size));
    }
    off = start + size + (size % 2);
  }
  if (!fmt || !data || !fmt.channels || !fmt.sampleRate || !fmt.bits) return null;
  return { ...fmt, data };
}

/** Any PCM WAV -> mono float samples in -1..1. */
function toMonoFloat(wav) {
  const { data, bits, format, channels } = wav;
  const bytes = Math.max(1, Math.round(bits / 8));
  const frames = Math.floor(data.length / bytes / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const o = (i * channels + c) * bytes;
      let v = 0;
      if (format === 3 && bits === 32) v = data.readFloatLE(o);
      else if (bits === 16) v = data.readInt16LE(o) / 32768;
      else if (bits === 8) v = (data[o] - 128) / 128;
      else if (bits === 24) v = (((data[o] | (data[o + 1] << 8) | (data[o + 2] << 16)) << 8) >> 8) / 8388608;
      else if (bits === 32) v = data.readInt32LE(o) / 2147483648;
      sum += v;
    }
    out[i] = sum / channels;
  }
  return out;
}

/** Linear-interpolation resample. Speech at 16 kHz is what the studio's STT takes. */
function resample(samples, fromRate, toRate = 16000) {
  if (!samples.length) return samples;
  if (!fromRate || fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const t = pos - i0;
    out[i] = samples[i0] * (1 - t) + samples[i1] * t;
  }
  return out;
}

/**
 * Drop the silence a push-to-talk recording always carries at both ends. A
 * recording with no speech in it comes back empty, and an empty command is not
 * sent: transcribing room noise only produces a run nobody asked for.
 */
function trimSilence(samples, rate = 16000, threshold = 0.012) {
  const frame = Math.max(1, Math.round(rate * 0.02));
  const frames = Math.floor(samples.length / frame);
  let first = -1;
  let last = -1;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < frame; i++) {
      const v = samples[f * frame + i];
      sum += v * v;
    }
    if (Math.sqrt(sum / frame) > threshold) {
      if (first < 0) first = f;
      last = f;
    }
  }
  if (first < 0) return new Float32Array(0);
  // Keep 150 ms of room either side so the first and last syllable survive.
  const pad = Math.round(rate * 0.15);
  const from = Math.max(0, first * frame - pad);
  const to = Math.min(samples.length, (last + 1) * frame + pad);
  return samples.subarray(from, to);
}

/** Mono float samples -> the base64 PCM16 the studio's transcribe endpoint takes. */
function pcm16Base64(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return buf.toString('base64');
}

/** Record one spoken command and hand it to the studio as a new run. */
async function voiceCommand() {
  if (VOICE_BUSY) {
    console.log('[voice] still sending the last command.');
    return;
  }
  if (!TOKEN) {
    console.log('[voice] the worker is not connected yet, so there is nothing to send to.');
    return;
  }
  VOICE_BUSY = true;
  const wav = join(process.env.TEMP || homedir(), `aias-voice-${Date.now()}.wav`);
  try {
    const script = await presenceScriptPath();
    if (!script) return;
    console.log(`[voice] recording ${VOICE_SECONDS}s - speak now`);
    const rec = await run(
      'powershell',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Mode', 'record', '-Out', wav, '-Seconds', String(VOICE_SECONDS)],
      (VOICE_SECONDS + 25) * 1000,
    );
    if (rec.code !== 0 || !existsSync(wav)) {
      console.log(`[voice] recording failed: ${(rec.err || rec.out || `exit ${rec.code}`).trim()}`);
      return;
    }
    const bytes = readFileSync(wav);
    try { unlinkSync(wav); } catch { /* temp */ }
    const wavInfo = decodeWav(bytes);
    if (!wavInfo) {
      console.log('[voice] the recorder wrote a file this worker cannot read.');
      return;
    }
    const mono = trimSilence(resample(toMonoFloat(wavInfo), wavInfo.sampleRate));
    if (mono.length < 16000 * 0.35) {
      console.log('[voice] heard nothing, so nothing was sent.');
      return;
    }
    const res = await fetch(`${server}/api/device/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ audio: pcm16Base64(mono) }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.log(`[voice] the studio refused it: ${body?.error?.message || `HTTP ${res.status}`}`);
      return;
    }
    console.log(body.started
      ? `[voice] "${body.text}" -> run started in chat ${body.sessionId}`
      : `[voice] "${body.text || '(nothing heard)'}" - no run started`);
  } catch (err) {
    console.log(`[voice] ${String(err?.message || err)}`);
  } finally {
    VOICE_BUSY = false;
  }
}

/** Stop input now: locally first, so a dead network cannot leave keys held. */
async function stopInput(reason) {
  panic(reason);
  if (!TOKEN) return;
  try {
    const res = await fetch(`${server}/api/device/panic`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ reason }),
    });
    if (res.ok) console.log('[stop] the studio was told to stop this device.');
  } catch {
    /* the local stop already happened, which is the part that matters */
  }
}

/** Start the tray/hotkey helper. It is a convenience, never a dependency. */
async function startPresence() {
  if (!PRESENCE_WANTED || PRESENCE) return;
  const script = await presenceScriptPath();
  if (!script) return;
  try {
    PRESENCE = spawn(
      'powershell',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Mode', 'presence', '-Hotkey', HOTKEY],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
  } catch (err) {
    console.log(`[presence] could not start: ${String(err?.message || err)}`);
    PRESENCE = null;
    return;
  }
  let buf = '';
  PRESENCE.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (line === 'hotkey' || line === 'voice') void voiceCommand();
      else if (line === 'esc2') void stopInput('Esc pressed twice on the keyboard');
      else if (line === 'stop') void stopInput('Stop from the tray');
      else if (line === 'ready') console.log(`[presence] tray is live. ${HOTKEY} records a command, Esc Esc stops input.`);
      else if (line === 'ready-nohotkey') console.log(`[presence] tray is live, but ${HOTKEY} is taken by another app. Use the tray item.`);
      else if (line === 'quit') console.log('[presence] closed from the tray. The worker keeps running.');
      else console.log(`[presence] ${line}`);
    }
  });
  PRESENCE.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim();
    if (text) console.log(`[presence] ${text}`);
  });
  PRESENCE.on('exit', (code) => {
    PRESENCE = null;
    console.log(`[presence] helper exited (${code ?? 'signal'}). Input control still works; the hotkey and tray do not.`);
  });
}

async function connect(token) {
  TOKEN = token;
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
        syncPhones().catch(() => undefined);
        if (ON_PHONE) startCast();
        continue;
      }
      if (event === 'panic') {
        panic('stopped from the studio');
        continue;
      }
      if (event === 'resume') {
        // The studio believes input is allowed for this device (a new run after a
        // stop, or the switch turned back on). A stop must not outlive the run it
        // stopped, so re-arm here instead of making him restart the worker.
        if (PANIC) console.log('\n[GO] Input re-enabled by the studio.');
        PANIC = false;
        INPUT_OFF_REASON = '';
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

/**
 * Phone commands from the worker terminal, so the pairing code never has to
 * be pasted into the studio:
 *   phone pair 192.168.1.20:37123 123456
 *   phone connect 192.168.1.20:40001
 *   phone list
 */
async function runPhoneCommand(line) {
  const parts = line.split(/\s+/).slice(1);
  const sub = (parts.shift() || 'list').toLowerCase();
  if (sub === 'list') {
    const found = await ensureAdb();
    if (found.error) return console.log(found.error);
    const d = await adbDevices();
    console.log(d.error ? d.error : `adb devices: ${d.list.join(', ') || 'none connected'}`);
    return;
  }
  if (sub === 'pair') {
    const [address, code] = parts;
    const res = await phoneJob('phone_pair', { address, code });
    console.log(res.output);
    return;
  }
  if (sub === 'connect') {
    const [address] = parts;
    const res = await phoneJob('phone_connect', { address });
    console.log(res.output);
    return;
  }
  if (sub === 'download') {
    const found = await ensureAdb((m) => console.log(m));
    console.log(found.error || `adb ready: ${found.path}`);
    return;
  }
  console.log('Usage: phone list | phone pair <ip:port> <code> | phone connect <ip:port> | phone download');
}

function watchKeyboardStop() {
  if (!process.stdin.isTTY) return;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    const line = String(chunk).trim();
    if (/^(stop|s)$/i.test(line)) panic('stopped from the worker terminal');
    else if (/^phone\b/i.test(line)) runPhoneCommand(line).catch((err) => console.log(String(err?.message || err)));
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
  // The tray and the hotkey come up with the worker, so the machine is one
  // keystroke away from the agent from the moment the worker is running.
  void startPresence();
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

// A single bad job must never take the worker down: a crash means the studio
// sees a disconnected device and the user sees "nothing is connected" for a
// fault that had nothing to do with the device.
process.on('uncaughtException', (err) => {
  console.error(`[worker] recovered from an unhandled error: ${err?.message || err}`);
});
process.on('unhandledRejection', (err) => {
  console.error(`[worker] recovered from an unhandled rejection: ${String((err && err.message) || err)}`);
});

process.on('exit', () => {
  try { PRESENCE?.kill(); } catch { /* already gone */ }
});

main().catch((err) => {
  console.error(String(err?.message || err));
  process.exit(1);
});
