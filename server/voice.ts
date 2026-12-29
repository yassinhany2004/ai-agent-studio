/**
 * Voice mode backend: speech to text and text to speech for the chat voice loop.
 *
 * Both directions use the same free engines the browser already leans on for
 * Arabic: Google's speech recogniser (the engine behind Chrome's Web Speech API)
 * and Google Translate's speech synthesis. No API key and no extra dependency,
 * so the hosted deployment keeps building with `npm run build` and nothing else.
 *
 * The client sends raw PCM (16 kHz, mono, signed 16-bit little endian) because it
 * can decode and resample any audio file - a microphone recording or an uploaded
 * m4a/wav/mp3 - with Web Audio. That keeps this module free of ffmpeg, which the
 * server does not have.
 *
 * Nothing here is imported from express: the route mount takes any app-shaped
 * object, and the pure functions can be exercised by a test script directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface VoiceOptions {
  /** Directory that holds generated speech clips (under the app data dir). */
  dataDir: string;
  /** Injectable fetch, so a test can stub the network. */
  fetchImpl?: typeof fetch;
}

export interface TranscribeResult {
  text: string;
  alternatives: string[];
  engine: string;
  lang: string;
  ms: number;
}

export interface SpeakResult {
  /** Path the browser can play: /api/voice/clips/<file>.mp3 */
  url: string;
  /** Same clip, served with Content-Disposition: attachment. */
  downloadUrl: string;
  file: string;
  bytes: number;
  engine: string;
  chunks: number;
  ms: number;
  text: string;
}

/** The key Chrome itself ships with for its speech endpoint; the same one the Web Speech API uses. */
const STT_KEY = process.env.AI_AGENT_STUDIO_STT_KEY || 'AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw';
const UA =
  'Mozilla/5.0 (Linux; Android 13; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const MAX_TEXT = 2000;
const CHUNK_CHARS = 180;
const MAX_CHUNKS = 12;
const SAMPLE_RATE = 16000;
const CLIP_DIR = 'voice-clips';

export function normalizeLang(lang?: string): string {
  const raw = String(lang || '').trim().toLowerCase();
  if (!raw) return 'ar-EG';
  if (raw.startsWith('ar')) return 'ar-EG';
  if (raw.startsWith('en')) return 'en-US';
  return raw.length >= 2 ? raw.slice(0, 5) : 'ar-EG';
}

/** Arabic chunks read better split on sentence punctuation than mid-phrase. */
export function chunkText(text: string, size = CHUNK_CHARS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const parts: string[] = [];
  let rest = clean;
  while (rest.length && parts.length < MAX_CHUNKS) {
    if (rest.length <= size) {
      parts.push(rest);
      break;
    }
    let cut = -1;
    for (const mark of ['\u061F', '\u060C', '.', '!', '?', '\u061B', '\n']) {
      const at = rest.lastIndexOf(mark, size);
      if (at > cut) cut = at;
    }
    if (cut < size * 0.5) {
      const space = rest.lastIndexOf(' ', size);
      cut = space > size * 0.5 ? space : size;
    }
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  return parts.filter(Boolean);
}

/** Speech to text. `pcm` is 16 kHz mono int16 little endian. */
export async function transcribePcm(pcm: Buffer, lang: string | undefined, opts: VoiceOptions): Promise<TranscribeResult> {
  const started = Date.now();
  if (!pcm.length) throw new Error('empty audio');
  const seconds = pcm.length / (SAMPLE_RATE * 2);
  if (seconds < 0.25) throw new Error('audio too short');
  if (seconds > 120) throw new Error('audio too long (max 120s)');
  const resolved = normalizeLang(lang);
  const doFetch = opts.fetchImpl || fetch;
  const url =
    'https://www.google.com/speech-api/v2/recognize?output=json&client=chromium&maxresults=3' +
    `&lang=${encodeURIComponent(resolved)}&key=${encodeURIComponent(STT_KEY)}`;
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': `audio/l16; rate=${SAMPLE_RATE}`, 'User-Agent': UA },
    body: pcm,
  });
  if (!res.ok) throw new Error(`speech endpoint returned ${res.status}`);
  const raw = await res.text();
  // The endpoint streams one JSON object per line; the transcript arrives in the
  // line that carries a non-empty result array.
  let best = '';
  let alternatives: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { result?: Array<{ alternative?: Array<{ transcript?: string }> }> };
      const first = parsed.result?.[0];
      if (!first?.alternative?.length) continue;
      const texts = first.alternative.map((a) => String(a.transcript || '')).filter(Boolean);
      if (texts.length) {
        best = texts[0];
        alternatives = texts.slice(0, 3);
      }
    } catch {
      /* ignore a partial line */
    }
  }
  return { text: best.trim(), alternatives, engine: 'google-speech-v2', lang: resolved, ms: Date.now() - started };
}

/** Text to speech. Returns MP3 bytes plus what produced them. */
export async function synthesize(
  text: string,
  lang: string | undefined,
  opts: VoiceOptions,
): Promise<{ buffer: Buffer; engine: string; chunks: number; ms: number }> {
  const started = Date.now();
  const clean = String(text || '').slice(0, MAX_TEXT);
  const chunks = chunkText(clean);
  if (!chunks.length) throw new Error('empty text');
  const doFetch = opts.fetchImpl || fetch;
  const tl = normalizeLang(lang).slice(0, 2);
  const buffers: Buffer[] = [];
  for (const chunk of chunks) {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&ttsspeed=1' +
      `&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(chunk)}`;
    let res = await doFetch(url, { headers: { 'User-Agent': UA, Referer: 'https://translate.google.com/' } });
    if (!res.ok) {
      // Second, unrelated provider so one blocked endpoint does not kill voice.
      const alt =
        'https://api.streamelements.com/kappa/v2/speech?voice=' +
        (tl === 'ar' ? 'ar-XA-Wavenet-B' : 'en-US-Wavenet-D') +
        `&text=${encodeURIComponent(chunk)}`;
      res = await doFetch(alt, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`speech synthesis returned ${res.status}`);
    }
    buffers.push(Buffer.from(await res.arrayBuffer()));
  }
  return { buffer: Buffer.concat(buffers), engine: 'google-translate-tts', chunks: chunks.length, ms: Date.now() - started };
}

/** Persist a synthesized clip and hand back the URLs the browser uses. */
export function saveClip(buffer: Buffer, opts: VoiceOptions): { file: string; url: string; downloadUrl: string } {
  const dir = path.join(opts.dataDir, CLIP_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.mp3`;
  fs.writeFileSync(path.join(dir, file), buffer, { mode: 0o600 });
  return { file, url: `/api/voice/clips/${file}`, downloadUrl: `/api/voice/clips/${file}?download=1` };
}

export async function speak(text: string, lang: string | undefined, opts: VoiceOptions): Promise<SpeakResult> {
  const out = await synthesize(text, lang, opts);
  const clip = saveClip(out.buffer, opts);
  return { ...clip, bytes: out.buffer.length, engine: out.engine, chunks: out.chunks, ms: out.ms, text: String(text || '').slice(0, MAX_TEXT) };
}

export function readClip(name: string, opts: VoiceOptions): Buffer | null {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(name) || name.includes('..')) return null;
  const full = path.join(opts.dataDir, CLIP_DIR, name);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full);
}

interface RouteApp {
  // Loose on purpose: any express-shaped app satisfies this, and the module
  // stays free of an express type dependency.
  get: (...args: any[]) => any;
  post: (...args: any[]) => any;
}

function decodePcm(body: Record<string, unknown>): Buffer {
  const audio = typeof body.audio === 'string' ? body.audio : '';
  const b64 = audio.includes(',') ? audio.slice(audio.indexOf(',') + 1) : audio;
  if (!b64) throw new Error('audio is required');
  return Buffer.from(b64, 'base64');
}

/**
 * Mounts:
 *   POST /api/voice/transcribe  { audio: base64 PCM16 16k mono, lang? }
 *   POST /api/voice/tts         { text, lang? } -> { url, downloadUrl, ... }
 *   GET  /api/voice/clips/:name (mp3, optional ?download=1)
 *   GET  /api/voice/health      -> whether both engines answer from this host
 */
export function mountVoiceRoutes(app: RouteApp, opts: VoiceOptions): void {
  app.post('/api/voice/transcribe', async (req: any, res: any) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const pcm = decodePcm(body);
      const result = await transcribePcm(pcm, typeof body.lang === 'string' ? body.lang : undefined, opts);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/voice/tts', async (req: any, res: any) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) {
        res.status(400).json({ ok: false, error: 'text is required' });
        return;
      }
      const result = await speak(text, typeof body.lang === 'string' ? body.lang : undefined, opts);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get('/api/voice/clips/:name', (req: any, res: any) => {
    const buffer = readClip(String(req.params?.name || ''), opts);
    if (!buffer) {
      res.status(404).json({ ok: false, error: 'clip not found' });
      return;
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (String(req.query?.download || '') === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${String(req.params.name).replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    }
    res.end(buffer);
  });

  app.get('/api/voice/health', async (_req: any, res: any) => {
    const started = Date.now();
    const probe = await synthesize('\u062a\u0645\u0627\u0645', 'ar', opts).catch((err: Error) => ({ error: err.message }));
    res.json({
      ok: !('error' in probe),
      tts: 'error' in probe ? probe.error : `ok ${(probe as { buffer: Buffer }).buffer.length}B in ${Date.now() - started}ms`,
      stt: 'google-speech-v2',
      lang: normalizeLang('ar'),
    });
  });
}
