import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AudioLines, Download, Loader2, Mic, Square, Upload, Volume2 } from 'lucide-react';
import { useApp } from '../store';
import {
  VoiceLoop,
  type VoiceCommitMeta,
  type VoiceMetrics,
  type VoicePhase,
  arabicVoice,
  browserRecognition,
  saveSpeech,
  transcribeBlob,
} from '../lib/voiceClient';

const PHASE_TEXT: Record<VoicePhase, { ar: string; en: string }> = {
  idle: { ar: 'جاهز', en: 'Ready' },
  listening: { ar: 'بسمعك', en: 'Listening' },
  thinking: { ar: 'بينفّذ', en: 'Working' },
  speaking: { ar: 'بيرد بصوت', en: 'Speaking' },
};

const ACCENT = 'var(--accent, #9db89b)';
const SURFACE = 'var(--surface-2, rgba(255,255,255,0.05))';
const HAIRLINE = 'var(--hairline, rgba(255,255,255,0.10))';

export interface VoiceBarProps {
  /** Rendered inside the composer; the parent supplies how a committed line is sent. */
  onCommitSend: (text: string) => void;
}

export function VoiceBar({ onCommitSend }: VoiceBarProps) {
  const lang = useApp((s) => s.lang);
  const sending = useApp((s) => s.sending);
  const liveActive = useApp((s) => s.live.active);
  const streamingText = useApp((s) => s.streamingText);
  const messages = useApp((s) => s.messages);
  const setDraft = useApp((s) => s.setDraft);
  const pushToast = useApp((s) => s.pushToast);

  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [partial, setPartial] = useState('');
  const [handsFree, setHandsFree] = useState(false);
  const [metrics, setMetrics] = useState<VoiceMetrics | null>(null);
  const [clip, setClip] = useState<{ url: string; downloadUrl: string; bytes: number } | null>(null);
  const [busy, setBusy] = useState('');
  const loopRef = useRef<VoiceLoop | null>(null);
  const spokenRef = useRef<number>(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const isAr = lang === 'ar';
  const hasBrowserVoice = useMemo(() => !!arabicVoice(lang === 'ar' ? 'ar-EG' : 'en-US'), [lang, open]);

  const sendRef = useRef(onCommitSend);
  sendRef.current = onCommitSend;

  if (!loopRef.current) {
    loopRef.current = new VoiceLoop(
      {
        onPhase: setPhase,
        onPartial: (text) => {
          setPartial(text);
          setDraft(text);
        },
        onCommit: (text: string, _meta: VoiceCommitMeta) => {
          setPartial('');
          sendRef.current(text);
        },
        onHeard: () => undefined,
        onError: (message) => pushToast('error', message),
        onMetrics: setMetrics,
        onSpokenClip: setClip,
      },
      lang === 'ar' ? 'ar-EG' : 'en-US',
    );
  }

  useEffect(() => {
    loopRef.current?.setLang(lang === 'ar' ? 'ar-EG' : 'en-US');
  }, [lang]);

  // The agent started acting on the committed words: that timestamp is the
  // honest "speech end to action" number, not the send tap.
  useEffect(() => {
    if (!open) return;
    if (sending || liveActive || streamingText) loopRef.current?.markAction();
  }, [open, sending, liveActive, streamingText]);

  // Speak new assistant replies while voice mode is on.
  useEffect(() => {
    if (!open) return;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    if (last.id === spokenRef.current) return;
    if (!last.content.trim()) return;
    if (streamingText) return;
    spokenRef.current = last.id;
    void loopRef.current?.speak(last.content);
  }, [messages, open, streamingText]);

  useEffect(() => {
    return () => {
      loopRef.current?.dispose();
      loopRef.current = null;
    };
  }, []);

  // Small support hook: lets a machine without a microphone drive the same
  // speak/barge-in path the recogniser drives, and read the phase back.
  useEffect(() => {
    const w = window as unknown as { __aiasVoice?: Record<string, unknown> };
    w.__aiasVoice = {
      speak: (text: string) => loopRef.current?.speak(text),
      simulateSpeech: (text: string) => loopRef.current?.simulateSpeech(text),
      stopSpeaking: () => loopRef.current?.stopSpeaking('manual'),
      getPhase: () => loopRef.current?.getPhase(),
      getMetrics: () => loopRef.current?.getMetrics(),
    };
    return () => {
      delete w.__aiasVoice;
    };
  }, []);

  const startPtt = useCallback(async () => {
    setOpen(true);
    await loopRef.current?.startPushToTalk();
  }, []);

  const stopPtt = useCallback(() => {
    loopRef.current?.commitNow();
  }, []);

  const toggleHandsFree = useCallback(async () => {
    setOpen(true);
    if (handsFree) {
      loopRef.current?.stop();
      setHandsFree(false);
      return;
    }
    setHandsFree(true);
    await loopRef.current?.startHandsFree();
  }, [handsFree]);

  const onFile = useCallback(
    async (file: File) => {
      setOpen(true);
      setBusy('بنحوّل التسجيل لنص…');
      try {
        const { text, ms } = await transcribeBlob(file, lang === 'ar' ? 'ar-EG' : 'en-US');
        setPartial(text);
        setDraft(text);
        setMetrics((m) => ({ ...(m || emptyMetrics()), sttMs: ms }));
        if (text.trim()) {
          setBusy('بننفّذ الأمر…');
          sendRef.current(text.trim());
        } else {
          pushToast('warning', isAr ? 'مفيش كلام واضح في التسجيل' : 'No clear speech in that recording');
        }
      } catch (err) {
        pushToast('error', (err as Error).message);
      } finally {
        setBusy('');
      }
    },
    [isAr, lang, pushToast, setDraft],
  );

  const saveLastReply = useCallback(async () => {
    const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
    if (!last) return;
    setBusy('بنسجّل الصوت…');
    try {
      const result = await saveSpeech(last.content, lang === 'ar' ? 'ar-EG' : 'en-US');
      setClip(result);
      pushToast('success', isAr ? 'الصوت جاهز للتحميل' : 'Audio file ready');
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy('');
    }
  }, [isAr, lang, messages, pushToast]);

  const latency =
    metrics?.speechToActionMs != null
      ? `${Math.round(metrics.speechToActionMs)}ms`
      : metrics?.committedAt && metrics?.actionAt
        ? `${Math.round(metrics.actionAt - metrics.committedAt)}ms`
        : null;

  return (
    <div dir={isAr ? 'rtl' : 'ltr'} style={{ width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="icon-btn composer-tool"
          title={isAr ? 'اضغط واتكلم (وضع الصوت)' : 'Press to talk (voice mode)'}
          aria-label={isAr ? 'وضع الصوت' : 'Voice mode'}
          onMouseDown={() => void startPtt()}
          onMouseUp={stopPtt}
          onTouchStart={(e) => {
            e.preventDefault();
            void startPtt();
          }}
          onTouchEnd={(e) => {
            e.preventDefault();
            stopPtt();
          }}
          style={{
            color: phase === 'listening' ? ACCENT : undefined,
            background: phase === 'listening' ? 'rgba(157,184,155,0.16)' : undefined,
            borderRadius: 999,
          }}
        >
          <Mic size={18} />
        </button>
        <button
          type="button"
          className="icon-btn composer-tool"
          title={isAr ? 'وضع اليدين الحرّة (يسمع على طول)' : 'Hands-free (always listening)'}
          aria-label={isAr ? 'وضع اليدين الحرّة' : 'Hands-free mode'}
          onClick={() => void toggleHandsFree()}
          style={{
            color: handsFree ? ACCENT : undefined,
            background: handsFree ? 'rgba(157,184,155,0.16)' : undefined,
            borderRadius: 999,
          }}
        >
          <AudioLines size={18} />
        </button>
        <button
          type="button"
          className="icon-btn composer-tool"
          title={isAr ? 'ارفع تسجيل صوتي وجرّب نفس المسار' : 'Upload a recording (same path)'}
          aria-label={isAr ? 'تسجيل صوتي' : 'Audio file'}
          onClick={() => fileRef.current?.click()}
        >
          <Upload size={18} />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.opus,.aac,.flac"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void onFile(file);
            e.target.value = '';
          }}
        />
        {phase === 'speaking' && (
          <button type="button" className="icon-btn composer-tool" onClick={() => loopRef.current?.stopSpeaking('manual')} title={isAr ? 'اسكت' : 'Stop'}>
            <Square size={15} fill="currentColor" />
          </button>
        )}
        {open && (
          <button type="button" className="icon-btn composer-tool" onClick={() => void saveLastReply()} title={isAr ? 'احفظ الرد الأخير كملف صوت' : 'Save last reply as audio'}>
            {busy ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
          </button>
        )}
      </div>

      {open && (
        <div
          style={{
            marginTop: 8,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            padding: '8px 10px',
            border: `1px solid ${HAIRLINE}`,
            borderRadius: 12,
            background: SURFACE,
            fontSize: 12.5,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: phase === 'idle' ? 'var(--text-dim, #9aa0a6)' : ACCENT, fontWeight: 600 }}>
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: 99,
                background: phase === 'idle' ? 'var(--text-dim, #9aa0a6)' : ACCENT,
                boxShadow: phase === 'listening' || phase === 'speaking' ? `0 0 0 4px rgba(157,184,155,0.18)` : 'none',
              }}
            />
            {PHASE_TEXT[phase][isAr ? 'ar' : 'en']}
          </span>
          {handsFree && <span style={{ color: 'var(--text-dim, #9aa0a6)' }}>{isAr ? '· يدين حرّة' : '· hands-free'}</span>}
          {!hasBrowserVoice && <span style={{ color: 'var(--text-dim, #9aa0a6)' }}>{isAr ? '· صوت الرد من السيرفر' : '· server voice'}</span>}
          {latency && (
            <span title={isAr ? 'من آخر كلمة لبداية التنفيذ' : 'last word to action'} style={{ color: 'var(--text-dim, #9aa0a6)' }}>
              {isAr ? 'آخر كلمة ← تنفيذ' : 'speech → action'}: <b style={{ color: ACCENT }}>{latency}</b>
            </span>
          )}
          {metrics?.sttMs != null && (
            <span style={{ color: 'var(--text-dim, #9aa0a6)' }}>
              {isAr ? 'تحويل الصوت' : 'transcribe'}: {Math.round(metrics.sttMs)}ms
            </span>
          )}
          {busy && <span style={{ color: ACCENT }}>{busy}</span>}
          {clip && (
            <a href={clip.downloadUrl} style={{ color: ACCENT, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Volume2 size={13} /> {isAr ? 'ملف الرد الصوتي' : 'reply audio'}
            </a>
          )}
          <button
            type="button"
            onClick={() => {
              loopRef.current?.stop();
              setHandsFree(false);
              setOpen(false);
              setPhase('idle');
              setPartial('');
            }}
            style={{ marginInlineStart: 'auto', background: 'transparent', border: 'none', color: 'var(--text-dim, #9aa0a6)', cursor: 'pointer', fontSize: 12 }}
          >
            {isAr ? 'إغلاق' : 'Close'}
          </button>
        </div>
      )}

      {open && partial && (
        <div style={{ marginTop: 6, fontSize: 13, color: 'var(--text, #e8e8e8)', opacity: 0.9 }} dir="auto">
          {partial}
        </div>
      )}

      {!browserRecognition() && open && (
        <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-dim, #9aa0a6)' }}>
          {isAr
            ? 'المتصفح ده مابيدعمش التعرّف المباشر، فهنسجّل ونحوّل على السيرفر — أو ارفع ملف صوتي.'
            : 'This browser has no live recogniser; recording goes to the server instead. Or upload an audio file.'}
        </div>
      )}
    </div>
  );
}

function emptyMetrics(): VoiceMetrics {
  return { speechEndedAt: null, committedAt: null, actionAt: null, speechStartedAt: null, sttMs: null, speechToActionMs: null };
}
