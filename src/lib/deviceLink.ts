/**
 * The phone as a paired device, driven from the page inside the app.
 *
 * The Android wrapper loads the site in a WebView and exposes the accessibility
 * bridge as window.AIASNative. This module turns that into a device the studio
 * can drive: pair once with a six-digit code, keep the token in localStorage,
 * then hold the device stream and execute whatever jobs arrive.
 *
 * It uses fetch + a streaming reader rather than EventSource because the device
 * stream authenticates with an Authorization header, and EventSource cannot set
 * one. The connection reconnects with a backoff, so a dropped mobile network
 * comes back on its own without pairing again.
 *
 * Limit that is worth saying out loud: this lives in the page, so it only runs
 * while the app is open in the foreground. Background control needs a native
 * foreground service holding the same stream.
 */

export type DeviceLinkStatus = 'idle' | 'pairing' | 'connected' | 'reconnecting' | 'error';

export interface DeviceLinkState {
  status: DeviceLinkStatus;
  deviceId: string;
  message?: string;
  lastJobAt?: number;
}

const TOKEN_KEY = 'aias.device.token';
const ID_KEY = 'aias.device.id';
const NAME_KEY = 'aias.device.name';

type Listener = (state: DeviceLinkState) => void;

interface NativeBridge {
  performControl?: (json: string) => string;
  requestScreenshot?: () => string;
  readScreen?: () => string;
  openApp?: (query: string) => string;
  listApps?: () => string;
  listPhotos?: (limit: number) => string;
  listFiles?: () => string;
  deviceControlInfo?: () => string;
}

function bridge(): NativeBridge | null {
  if (typeof window === 'undefined') return null;
  const native = (window as unknown as { AIASNative?: NativeBridge }).AIASNative;
  return native || null;
}

export function hasNativeApp(): boolean {
  return !!bridge();
}

export function deviceToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function pairedDeviceId(): string {
  try {
    return localStorage.getItem(ID_KEY) || '';
  } catch {
    return '';
  }
}

export function forgetDevice(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ID_KEY);
  } catch {
    /* storage unavailable */
  }
}

/** One-time pairing: exchange the six-digit code for a device token. */
export async function pairDevice(code: string, name: string): Promise<{ ok: boolean; error?: string }> {
  const clean = String(code || '').replace(/\D/g, '');
  if (clean.length !== 6) return { ok: false, error: 'The pairing code is the six digits shown on the site.' };
  try {
    const res = await fetch('/api/device/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: clean, name: name || 'My phone', platform: 'android' }),
    });
    if (!res.ok) return { ok: false, error: 'That pairing code is wrong or expired.' };
    const data = (await res.json()) as { deviceId?: string; token?: string };
    if (!data.token || !data.deviceId) return { ok: false, error: 'The server did not return a device token.' };
    localStorage.setItem(TOKEN_KEY, data.token);
    localStorage.setItem(ID_KEY, data.deviceId);
    localStorage.setItem(NAME_KEY, name || 'My phone');
    return { ok: true };
  } catch {
    return { ok: false, error: 'Could not reach the server.' };
  }
}

/* ------------------------------------------------------------------------- */
/* Job execution                                                             */
/* ------------------------------------------------------------------------- */

function waitForFrame(timeoutMs = 6000): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: string) => {
      if (done) return;
      done = true;
      window.removeEventListener('aias-native-frame', onFrame as EventListener);
      resolve(value);
    };
    const onFrame = (event: Event) => {
      const detail = (event as CustomEvent<{ dataUrl?: string }>).detail;
      const dataUrl = detail && typeof detail.dataUrl === 'string' ? detail.dataUrl : '';
      const comma = dataUrl.indexOf(',');
      finish(comma >= 0 ? dataUrl.slice(comma + 1) : '');
    };
    window.addEventListener('aias-native-frame', onFrame as EventListener);
    const started = bridge()?.requestScreenshot?.();
    if (started === 'false') finish('');
    window.setTimeout(() => finish(''), timeoutMs);
  });
}

/** Screenshot pixels from the tool -> the 0..1000 space the native gestures use. */
function normalize(x: number, y: number): { x: number; y: number } {
  const dpr = window.devicePixelRatio || 1;
  const widthPx = Math.max(1, (window.screen?.width || 360) * dpr);
  const heightPx = Math.max(1, (window.screen?.height || 720) * dpr);
  return {
    x: Math.max(0, Math.min(1000, Math.round((x / widthPx) * 1000))),
    y: Math.max(0, Math.min(1000, Math.round((y / heightPx) * 1000))),
  };
}

function control(action: Record<string, unknown>): { ok: boolean; error?: string; output: string } {
  const native = bridge();
  if (!native?.performControl) return { ok: false, error: 'No native bridge', output: 'The accessibility bridge is not available in this browser.' };
  try {
    const raw = native.performControl(JSON.stringify(action));
    const parsed = JSON.parse(String(raw || '{}'));
    return { ok: !!parsed.ok, error: parsed.error, output: parsed.error ? String(parsed.error) : JSON.stringify(parsed) };
  } catch (err) {
    return { ok: false, error: (err as Error).message, output: 'Native control failed.' };
  }
}

export async function runJob(kind: string, payload: Record<string, any>): Promise<{ ok: boolean; output: string; error?: string; image?: string }> {
  const native = bridge();
  if (!native) return { ok: false, output: 'This device is not the app, so it cannot be controlled.', error: 'NO_BRIDGE' };
  const p = payload || {};
  if (kind === 'phone_shot') {
    const image = await waitForFrame();
    if (!image) return { ok: false, output: 'The phone did not return a screenshot.', error: 'NO_FRAME' };
    return { ok: true, output: 'Screenshot taken.', image };
  }
  if (kind === 'phone_apps') {
    if (p.package) {
      const raw = native.openApp ? native.openApp(String(p.package)) : '';
      const parsed = safe(raw);
      return { ok: !!parsed.ok, output: parsed.ok ? `Opened ${parsed.label || p.package}` : String(parsed.error || 'Could not open that app'), error: parsed.error };
    }
    const raw = native.listApps ? native.listApps() : '';
    const parsed = safe(raw);
    if (!parsed.ok) return { ok: false, output: String(parsed.error || 'Could not list apps'), error: parsed.error };
    const apps = Array.isArray(parsed.apps) ? parsed.apps : [];
    return { ok: true, output: apps.map((a: any) => `${a.label} — ${a.package}`).join('\n') };
  }
  if (kind === 'phone_tap') {
    const point = normalize(Number(p.x) || 0, Number(p.y) || 0);
    const res = control({ type: 'tap', x: point.x, y: point.y });
    return { ok: res.ok, output: res.ok ? `Tapped ${p.x},${p.y}` : res.output, error: res.error };
  }
  if (kind === 'phone_swipe') {
    const from = normalize(Number(p.x) || 0, Number(p.y) || 0);
    const to = normalize(Number(p.x2) || 0, Number(p.y2) || 0);
    const res = control({ type: 'swipe', x: from.x, y: from.y, x2: to.x, y2: to.y });
    return { ok: res.ok, output: res.ok ? 'Swiped.' : res.output, error: res.error };
  }
  if (kind === 'phone_type') {
    const text = String(p.text || '');
    const res = control({ type: 'type', text });
    return { ok: res.ok, output: res.ok ? `Typed ${text.length} characters.` : res.output, error: res.error };
  }
  if (kind === 'phone_keys') {
    const key = String(p.key || 'back').toLowerCase();
    // The accessibility service can perform the three global actions. A raw
    // Enter key is not one of them: say so instead of pretending it worked.
    if (key !== 'back' && key !== 'home' && key !== 'recents') {
      return { ok: false, output: `The phone can press back, home and recents; "${key}" is not available.`, error: 'UNSUPPORTED_KEY' };
    }
    const res = control({ type: key });
    return { ok: res.ok, output: res.ok ? `Pressed ${key}.` : res.output, error: res.error };
  }
  if (kind === 'phone_read') {
    const raw = native.readScreen ? native.readScreen() : '';
    const parsed = safe(raw);
    return { ok: !!parsed.ok, output: String(parsed.text || parsed.error || ''), error: parsed.error };
  }
  if (kind === 'phone_scroll') {
    const res = control({ type: 'scroll', dir: String(p.dir || 'down') });
    return { ok: res.ok, output: res.ok ? 'Scrolled.' : res.output, error: res.error };
  }
  if (kind === 'phone_photos') {
    const raw = native.listPhotos ? native.listPhotos(Number(p.limit) || 40) : '';
    const parsed = safe(raw);
    const photos = Array.isArray(parsed.photos) ? parsed.photos : [];
    return { ok: !!parsed.ok, output: photos.map((ph: any) => `${ph.name} (${ph.size} bytes) ${ph.uri}`).join('\n'), error: parsed.error };
  }
  if (kind === 'phone_files') {
    const raw = native.listFiles ? native.listFiles() : '';
    const parsed = safe(raw);
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    return { ok: !!parsed.ok, output: files.map((f: any) => `${f.name} (${f.size} bytes)`).join('\n'), error: parsed.error };
  }
  return { ok: false, output: `The phone does not handle "${kind}" yet.`, error: 'UNSUPPORTED_JOB' };
}

function safe(raw: string): Record<string, any> {
  try {
    return JSON.parse(String(raw || '{}'));
  } catch {
    return { ok: false, error: 'The app returned an unreadable answer.' };
  }
}

/* ------------------------------------------------------------------------- */
/* The stream                                                                */
/* ------------------------------------------------------------------------- */

let stopFlag = false;
let running = false;
let listeners: Listener[] = [];

function emit(state: DeviceLinkState): void {
  for (const listener of listeners) {
    try {
      listener(state);
    } catch {
      /* a broken listener must not stop the link */
    }
  }
}

async function postResult(jobId: string, result: { ok: boolean; output: string; error?: string; image?: string }): Promise<void> {
  await fetch(`/api/device/jobs/${encodeURIComponent(jobId)}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deviceToken()}` },
    body: JSON.stringify({ ok: result.ok, output: result.output, error: result.error, image: result.image }),
  }).catch(() => undefined);
}

async function handleJob(raw: string): Promise<void> {
  let job: { id?: string; kind?: string; payload?: Record<string, any> };
  try {
    job = JSON.parse(raw);
  } catch {
    return;
  }
  if (!job.id || !job.kind) return;
  const result = await runJob(String(job.kind), job.payload || {});
  await postResult(String(job.id), result);
  emit({ status: 'connected', deviceId: pairedDeviceId(), lastJobAt: Date.now() });
}

/** Hold the device stream until stop() is called. Reconnects on its own. */
export function startDeviceLink(onState: Listener): () => void {
  listeners.push(onState);
  if (!running) {
    running = true;
    stopFlag = false;
    void loop();
  }
  return () => {
    listeners = listeners.filter((l) => l !== onState);
    if (listeners.length === 0) {
      stopFlag = true;
      running = false;
    }
  };
}

async function loop(): Promise<void> {
  let attempt = 0;
  while (!stopFlag) {
    const token = deviceToken();
    if (!token) {
      emit({ status: 'idle', deviceId: '' });
      return;
    }
    try {
      emit({ status: attempt === 0 ? 'connected' : 'reconnecting', deviceId: pairedDeviceId() });
      const res = await fetch('/api/device/stream', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        cache: 'no-store',
      });
      if (!res.ok || !res.body) {
        if (res.status === 401) {
          forgetDevice();
          emit({ status: 'error', deviceId: '', message: 'This phone was unpaired. Pair it again.' });
          running = false;
          return;
        }
        throw new Error(String(res.status));
      }
      attempt = 0;
      emit({ status: 'connected', deviceId: pairedDeviceId() });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!stopFlag) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split = buffer.indexOf('\n\n');
        while (split >= 0) {
          const chunk = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const eventLine = chunk.split('\n').find((line) => line.startsWith('event:'));
          const dataLine = chunk.split('\n').find((line) => line.startsWith('data:'));
          const event = eventLine ? eventLine.slice(6).trim() : 'message';
          const data = dataLine ? dataLine.slice(5).trim() : '';
          if (event === 'job' && data) void handleJob(data);
          split = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* fall through to the backoff below */
    }
    if (stopFlag) break;
    attempt += 1;
    const wait = Math.min(30_000, 1000 * attempt * attempt);
    emit({ status: 'reconnecting', deviceId: pairedDeviceId() });
    await new Promise((r) => window.setTimeout(r, wait));
  }
  running = false;
}
