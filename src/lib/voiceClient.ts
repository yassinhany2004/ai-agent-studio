/**
 * Voice mode for the chat: listen, commit the instruction early, speak the reply,
 * and stop speaking the moment the user talks over it.
 *
 * Two listening engines, one pipeline:
 *  - the browser's own recogniser (Web Speech API) when it exists, because it
 *    streams partial words with almost no delay and is free;
 *  - a recorder fallback that sends short audio windows to /api/voice/transcribe
 *    (the same endpoint the "upload a recording" test uses) when the browser has
 *    no recogniser, or when recognition is refused.
 *
 * Both call the same `onCommit`, so everything downstream - sending the message,
 * the agent running, the reply being spoken - is one path.
 */

export type VoicePhase = 'idle' | 'listening' | 'thinking' | 'speaking';

export type CommitReason = 'final' | 'pause' | 'manual' | 'file';

export interface VoiceCommitMeta {
  reason: CommitReason;
  /** When the last audio arrived, so the caller can measure speech-end to action. */
  speechEndedAt: number;
  /** How long the commit waited after the last audio. */
  settleMs: number;
  engine: 'browser' | 'server';
}

export interface VoiceMetrics {
  speechEndedAt: number | null;
  committedAt: number | null;
  actionAt: number | null;
  speechStartedAt: number | null;
  sttMs: number | null;
  /** speech end -> agent action, ms. The number we report honestly. */
  speechToActionMs: number | null;
}

export interface VoiceLoopHandlers {
  onPhase: (phase: VoicePhase) => void;
  onPartial: (text: string) => void;
  onCommit: (text: string, meta: VoiceCommitMeta) => void;
  onHeard: (text: string, engine: 'browser' | 'server', ms: number) => void;
  onError: (message: string) => void;
  onMetrics: (metrics: VoiceMetrics) => void;
  onSpokenClip: (clip: { url: string; downloadUrl: string; bytes: number }) => void;
}

type AnyRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};

const SILENCE_COMMIT_MS = 700;
const MIN_COMMIT_CHARS = 6;
const BARGE_RMS = 0.035;
const BARGE_FRAMES = 3;

export function browserRecognition(): (new () => AnyRecognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: new () => AnyRecognition; webkitSpeechRecognition?: new () => AnyRecognition };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export function arabicVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !window.speechSynthesis) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const want = lang.startsWith('ar') ? 'ar' : lang.slice(0, 2);
  const match = voices.filter((v) => v.lang.toLowerCase().startsWith(want));
  if (!match.length) return null;
  const preferred = match.find((v) => /google|natural|enhanced|neural/i.test(v.name)) || match[0];
  return preferred;
}

/** Decode any audio file the user uploads into the 16 kHz mono PCM the endpoint takes. */
export async function fileToPcm(file: Blob): Promise<{ pcm: ArrayBuffer; seconds: number }> {
  const bytes = await file.arrayBuffer();
  const Ctx = (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext) as typeof AudioContext;
  const ctx = new Ctx();
  const decoded = await ctx.decodeAudioData(bytes.slice(0));
  const targetRate = 16000;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * targetRate)), targetRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  await ctx.close();
  const channel = rendered.getChannelData(0);
  const pcm = new Int16Array(channel.length);
  for (let i = 0; i < channel.length; i++) {
    const s = Math.max(-1, Math.min(1, channel[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return { pcm: pcm.buffer as ArrayBuffer, seconds: rendered.duration };
}

function pcmToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export async function transcribeBlob(file: Blob, lang: string): Promise<{ text: string; ms: number }> {
  const started = Date.now();
  const { pcm, seconds } = await fileToPcm(file);
  if (seconds < 0.3) throw new Error('التسجيل قصير جداً');
  const res = await fetch('/api/voice/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: pcmToBase64(pcm), lang }),
  });
  const data = (await res.json()) as { ok?: boolean; text?: string; error?: string; ms?: number };
  if (!res.ok || !data.ok) throw new Error(data.error || 'تعذّر تحويل الصوت لنص');
  return { text: String(data.text || ''), ms: data.ms || Date.now() - started };
}

export async function saveSpeech(text: string, lang: string): Promise<{ url: string; downloadUrl: string; bytes: number }> {
  const res = await fetch('/api/voice/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, lang }),
  });
  const data = (await res.json()) as { ok?: boolean; url?: string; downloadUrl?: string; bytes?: number; error?: string };
  if (!res.ok || !data.ok || !data.url) throw new Error(data.error || 'تعذّر توليد الصوت');
  return { url: data.url, downloadUrl: data.downloadUrl || data.url, bytes: data.bytes || 0 };
}

/** Strip what should not be read out loud (code fences, markdown noise, URLs). */
export function speakable(text: string, max = 700): string {
  let out = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > max) out = `${out.slice(0, max)}…`;
  return out;
}

export class VoiceLoop {
  private handlers: VoiceLoopHandlers;
  private recognition: AnyRecognition | null = null;
  private phase: VoicePhase = 'idle';
  private handsFree = false;
  private lang = 'ar-EG';
  private pending = '';
  private lastAudioAt = 0;
  private commitTimer: number | null = null;
  private speaking = false;
  private audioEl: HTMLAudioElement | null = null;
  private monitorCtx: AudioContext | null = null;
  private monitorStream: MediaStream | null = null;
  private monitorRaf = 0;
  private bargeFrames = 0;
  private recorder: MediaRecorder | null = null;
  private recorderStream: MediaStream | null = null;
  private recorderTimer: number | null = null;
  private metrics: VoiceMetrics = {
    speechEndedAt: null,
    committedAt: null,
    actionAt: null,
    speechStartedAt: null,
    sttMs: null,
    speechToActionMs: null,
  };

  constructor(handlers: VoiceLoopHandlers, lang = 'ar-EG') {
    this.handlers = handlers;
    this.lang = lang;
  }

  getMetrics(): VoiceMetrics {
    return { ...this.metrics };
  }

  setLang(lang: string): void {
    this.lang = lang.startsWith('ar') ? 'ar-EG' : 'en-US';
    if (this.recognition) this.recognition.lang = this.lang;
  }

  getPhase(): VoicePhase {
    return this.phase;
  }

  private setPhase(phase: VoicePhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    this.handlers.onPhase(phase);
  }

  private patchMetrics(patch: Partial<VoiceMetrics>): void {
    this.metrics = { ...this.metrics, ...patch };
    if (this.metrics.speechEndedAt && this.metrics.actionAt) {
      this.metrics.speechToActionMs = this.metrics.actionAt - this.metrics.speechEndedAt;
    }
    this.handlers.onMetrics({ ...this.metrics });
  }

  /** Called by the chat UI when the agent actually starts acting on the committed words. */
  markAction(): void {
    if (this.metrics.actionAt) return;
    this.patchMetrics({ actionAt: Date.now() });
  }

  /** Press-to-talk: one utterance, committed on the first natural pause. */
  async startPushToTalk(): Promise<void> {
    this.handsFree = false;
    await this.startListening();
  }

  async startHandsFree(): Promise<void> {
    this.handsFree = true;
    await this.startListening();
  }

  stop(): void {
    this.stopCommitTimer();
    this.stopRecorder();
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.stop();
      } catch {
        /* already stopped */
      }
      this.recognition = null;
    }
    this.pending = '';
    if (!this.speaking) this.setPhase('idle');
  }

  private stopCommitTimer(): void {
    if (this.commitTimer !== null) {
      window.clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
  }

  private async startListening(): Promise<void> {
    if (this.speaking) this.stopSpeaking('barge');
    this.pending = '';
    this.patchMetrics({ speechEndedAt: null, committedAt: null, actionAt: null, sttMs: null, speechToActionMs: null });
    this.setPhase('listening');
    const Recognition = browserRecognition();
    if (Recognition) {
      try {
        this.startBrowserRecognition(Recognition);
        return;
      } catch {
        /* fall through to the recorder */
      }
    }
    await this.startRecorderFallback();
  }

  private startBrowserRecognition(Recognition: new () => AnyRecognition): void {
    const rec = new Recognition();
    rec.lang = this.lang;
    rec.continuous = this.handsFree;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = () => this.setPhase('listening');
    rec.onresult = (event: any) => {
      let interim = '';
      let finalText = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const text = String(result[0]?.transcript || '');
        if (result.isFinal) finalText += text;
        else interim += text;
      }
      const spoken = (finalText || interim).trim();
      if (spoken) {
        this.pending = spoken;
        this.lastAudioAt = Date.now();
        this.handlers.onPartial(spoken);
        // Speaking over the reply: cut the audio and take the new instruction.
        if (this.speaking) {
          this.stopSpeaking('barge');
          this.setPhase('listening');
        }
      }
      if (finalText.trim()) {
        this.commit(finalText.trim(), 'final');
        return;
      }
      if (interim.trim()) this.armCommitTimer();
    };
    rec.onerror = (event: any) => {
      const code = String(event?.error || '');
      if (code === 'no-speech' || code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        this.handlers.onError('المتصفح رافض المايك. اسمح بالوصول للمايك من إعدادات الموقع.');
        this.setPhase('idle');
        return;
      }
      this.handlers.onError(`تعذّر السمع: ${code}`);
    };
    rec.onend = () => {
      if (this.handsFree && this.phase === 'listening') {
        // Chrome ends the session on its own every minute or so; keep listening.
        try {
          rec.start();
        } catch {
          this.setPhase('idle');
        }
        return;
      }
      if (!this.speaking) this.setPhase('idle');
    };
    this.recognition = rec;
    rec.start();
  }

  /** Chrome can hold a partial forever; commit once the words stop changing. */
  private armCommitTimer(): void {
    this.stopCommitTimer();
    this.commitTimer = window.setTimeout(() => {
      const text = this.pending.trim();
      if (text.length >= MIN_COMMIT_CHARS) this.commit(text, 'pause');
    }, SILENCE_COMMIT_MS);
  }

  private async startRecorderFallback(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      this.recorderStream = stream;
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(stream);
      this.recorder = rec;
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      rec.start(250);
      const send = async () => {
        if (!chunks.length) return;
        const blob = new Blob(chunks.splice(0), { type: rec.mimeType || 'audio/webm' });
        if (blob.size < 4000) return;
        try {
          const { text, ms } = await transcribeBlob(blob, this.lang);
          this.patchMetrics({ sttMs: ms });
          if (text.trim()) {
            this.pending = text.trim();
            this.lastAudioAt = Date.now();
            this.handlers.onPartial(this.pending);
            this.handlers.onHeard(this.pending, 'server', ms);
            if (this.speaking) {
              this.stopSpeaking('barge');
              this.setPhase('listening');
            }
          }
        } catch (err) {
          this.handlers.onError((err as Error).message);
        }
      };
      // Every 1.2s a window goes out, so the transcript appears while talking.
      this.recorderTimer = window.setInterval(() => {
        void send();
      }, 1200);
    } catch {
      this.handlers.onError('مفيش مايك متاح. استخدم ملف صوتي أو اكتب.');
      this.setPhase('idle');
    }
  }

  private stopRecorder(): void {
    if (this.recorderTimer !== null) {
      window.clearInterval(this.recorderTimer);
      this.recorderTimer = null;
    }
    if (this.recorder) {
      try {
        this.recorder.stop();
      } catch {
        /* ignore */
      }
      this.recorder = null;
    }
    if (this.recorderStream) {
      this.recorderStream.getTracks().forEach((t) => t.stop());
      this.recorderStream = null;
    }
  }

  private commit(text: string, reason: CommitReason): void {
    const clean = text.trim();
    if (!clean) return;
    this.stopCommitTimer();
    const speechEndedAt = this.lastAudioAt || Date.now();
    const committedAt = Date.now();
    // A new instruction starts a new measurement. Without clearing the last
    // turn's action time the bar keeps the old one and reports a negative
    // "speech end to action" number on every utterance after the first.
    this.patchMetrics({ speechEndedAt, committedAt, actionAt: null, speechToActionMs: null });
    this.pending = '';
    const engine: 'browser' | 'server' = this.recognition ? 'browser' : 'server';
    if (!this.handsFree) {
      this.stop();
    }
    this.setPhase('thinking');
    this.handlers.onCommit(clean, {
      reason,
      speechEndedAt,
      settleMs: committedAt - speechEndedAt,
      engine,
    });
  }

  /**
   * Test hook: feeds the loop exactly what the recogniser feeds it when it hears
   * a result. Used to prove the barge-in wiring on a machine with no microphone.
   */
  simulateSpeech(text: string): void {
    const spoken = String(text || '').trim();
    if (!spoken) return;
    if (!this.speaking) {
      // A fresh utterance: drop the previous turn's timings, exactly as
      // startListening() does for a real recogniser session.
      this.patchMetrics({ speechEndedAt: null, committedAt: null, actionAt: null, sttMs: null, speechToActionMs: null });
    }
    this.pending = spoken;
    this.lastAudioAt = Date.now();
    this.handlers.onPartial(spoken);
    if (this.speaking) {
      this.stopSpeaking('barge');
      this.setPhase('listening');
      return;
    }
    this.armCommitTimer();
  }

  /** Finish listening now (a tap on the mic while talking). */
  commitNow(): void {
    if (this.pending.trim()) {
      this.commit(this.pending, 'manual');
      return;
    }
    this.stop();
    this.setPhase('idle');
  }

  /** Speak a reply out loud, with the browser's Arabic voice when one exists. */
  async speak(text: string): Promise<void> {
    const words = speakable(text);
    if (!words) return;
    this.setPhase('speaking');
    this.speaking = true;
    this.patchMetrics({ speechStartedAt: Date.now() });
    this.startBargeMonitor();
    const voice = arabicVoice(this.lang);
    if (voice && typeof window !== 'undefined' && window.speechSynthesis) {
      await new Promise<void>((resolve) => {
        const utter = new SpeechSynthesisUtterance(words);
        utter.voice = voice;
        utter.lang = voice.lang || this.lang;
        utter.rate = 1.02;
        utter.onend = () => resolve();
        utter.onerror = () => resolve();
        this.speechEndResolve = resolve;
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utter);
      });
      this.finishSpeaking();
      return;
    }
    // No Arabic voice installed in this browser: play the server clip instead,
    // which also gives us a file the user can keep.
    try {
      const clip = await saveSpeech(words, this.lang);
      this.handlers.onSpokenClip(clip);
      await new Promise<void>((resolve) => {
        const audio = new Audio(clip.url);
        this.audioEl = audio;
        this.speechEndResolve = resolve;
        audio.onended = () => resolve();
        audio.onerror = () => resolve();
        void audio.play().catch(() => resolve());
      });
    } catch (err) {
      this.handlers.onError((err as Error).message);
    }
    this.finishSpeaking();
  }

  private speechEndResolve: (() => void) | null = null;

  private finishSpeaking(): void {
    this.speaking = false;
    this.stopBargeMonitor();
    this.audioEl = null;
    this.speechEndResolve = null;
    if (this.phase === 'speaking') this.setPhase(this.handsFree ? 'listening' : 'idle');
    if (this.handsFree && !this.recognition && !this.recorder) void this.startListening();
  }

  stopSpeaking(reason: 'barge' | 'manual'): void {
    if (!this.speaking) return;
    if (typeof window !== 'undefined' && window.speechSynthesis) window.speechSynthesis.cancel();
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.src = '';
      } catch {
        /* ignore */
      }
    }
    const resolve = this.speechEndResolve;
    this.speaking = false;
    this.stopBargeMonitor();
    this.speechEndResolve = null;
    this.audioEl = null;
    if (resolve) resolve();
    if (reason === 'barge') this.setPhase(this.handsFree ? 'listening' : 'idle');
    else this.setPhase('idle');
  }

  /**
   * Watches the microphone while the reply is being spoken: the moment real
   * speech energy comes back, playback is cut. Echo cancellation on the stream
   * keeps the app's own voice from counting as the user talking.
   */
  private async startBargeMonitor(): Promise<void> {
    if (this.monitorCtx) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
      });
      const Ctx = (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext) as typeof AudioContext;
      const ctx = new Ctx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      this.monitorCtx = ctx;
      this.monitorStream = stream;
      const data = new Float32Array(analyser.fftSize);
      this.bargeFrames = 0;
      const tick = () => {
        if (!this.monitorCtx) return;
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        const rms = Math.sqrt(sum / data.length);
        if (rms > BARGE_RMS) this.bargeFrames++;
        else this.bargeFrames = Math.max(0, this.bargeFrames - 1);
        if (this.bargeFrames >= BARGE_FRAMES) {
          this.bargeFrames = 0;
          this.stopSpeaking('barge');
          if (!this.recognition && !this.recorder) void this.startListening();
          return;
        }
        this.monitorRaf = requestAnimationFrame(tick);
      };
      this.monitorRaf = requestAnimationFrame(tick);
    } catch {
      /* no mic permission for the monitor: the recogniser path still handles barge-in */
    }
  }

  private stopBargeMonitor(): void {
    if (this.monitorRaf) cancelAnimationFrame(this.monitorRaf);
    this.monitorRaf = 0;
    if (this.monitorStream) {
      this.monitorStream.getTracks().forEach((t) => t.stop());
      this.monitorStream = null;
    }
    if (this.monitorCtx) {
      void this.monitorCtx.close();
      this.monitorCtx = null;
    }
  }

  dispose(): void {
    this.stop();
    this.stopSpeaking('manual');
    this.stopBargeMonitor();
  }
}
