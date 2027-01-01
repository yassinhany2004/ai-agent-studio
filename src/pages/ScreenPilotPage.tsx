import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Accessibility,
  AlertTriangle,
  ArrowLeft,
  Camera,
  CheckCircle2,
  Clock,
  Eye,
  Home,
  Layers,
  Loader2,
  Monitor,
  MousePointer2,
  Move,
  Play,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  Type,
  XCircle,
} from 'lucide-react';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx } from '../lib/format';
import {
  getNativeControlInfo,
  onNativeFrame,
  openAccessibilitySettings,
  performNativeAction,
  requestNativeScreenshot,
  type NativeControlInfo,
} from '../lib/native';
import type { PilotAction, PilotActionType, PilotPlan } from '../../shared/types';
import { PhonePairCard } from '../components/PhonePairCard';

interface Frame {
  dataUrl: string;
  width: number;
  height: number;
  source: 'browser' | 'android';
  capturedAt: number;
}

interface LogEntry {
  id: number;
  at: number;
  kind: 'plan' | 'action' | 'info' | 'error';
  title: string;
  body?: string;
  actions?: PilotAction[];
  meta?: string;
  ok?: boolean;
}

const ACTION_ICON: Record<PilotActionType, typeof MousePointer2> = {
  tap: MousePointer2,
  swipe: Move,
  type: Type,
  wait: Clock,
  back: ArrowLeft,
  home: Home,
  recents: Layers,
  done: CheckCircle2,
};

const MAX_STEPS_OPTIONS = [3, 5, 10, 15, 20];
const BROWSER_MAX_DIM = 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function modelKeyOf(m: { providerId: string; modelId: string }): string {
  return `${m.providerId}::${m.modelId}`;
}

function describeAction(a: PilotAction): string {
  switch (a.type) {
    case 'tap':
      return `tap (${a.x}, ${a.y})`;
    case 'swipe':
      return `swipe (${a.x}, ${a.y}) → (${a.x2}, ${a.y2})`;
    case 'type':
      return `type "${(a.text || '').slice(0, 40)}"`;
    case 'wait':
      return `wait ${a.ms}ms`;
    default:
      return a.type;
  }
}

export function ScreenPilotPage() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const draftModel = useApp((s) => s.draftModel);
  const openSettings = useApp((s) => s.openSettings);
  const pushToast = useApp((s) => s.pushToast);

  const [nativeInfo, setNativeInfo] = useState<NativeControlInfo>(() => getNativeControlInfo());
  const nativeMode = nativeInfo.supported;

  // A provider that reported a models_error cannot answer, so a model from it is
  // never preselected: the pilot would fail at start with a model that looks
  // fine on screen.
  const providerDown = (providerId: string) => !!providers.find((p) => p.id === providerId)?.modelsError;
  const firstUsableModel = (list: typeof models) => list.find((m) => !providerDown(m.providerId)) || list[0];
  const [modelKey, setModelKey] = useState<string>(() => {
    if (draftModel && !providerDown(draftModel.providerId)) return modelKeyOf(draftModel);
    const first = firstUsableModel(models);
    return first ? modelKeyOf(first) : '';
  });
  const [goal, setGoal] = useState('');
  const [controlMode, setControlMode] = useState<'observe' | 'auto'>('observe');
  const [maxSteps, setMaxSteps] = useState(10);

  const [streamActive, setStreamActive] = useState(false);
  const [lastFrame, setLastFrame] = useState<Frame | null>(null);
  const [currentPlan, setCurrentPlan] = useState<PilotPlan | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [running, setRunning] = useState(false);
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'capturing' | 'planning'>('idle');

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const stopRef = useRef(false);
  const logSeq = useRef(0);
  const pendingNativeFrame = useRef<{ resolve: (f: Frame | null) => void; timer: number } | null>(null);
  const lastFrameRef = useRef<Frame | null>(null);
  lastFrameRef.current = lastFrame;
  const logsEndRef = useRef<HTMLDivElement>(null);
  // One encode at a time, and no more than a few frames a second: a backlog of
  // full-resolution frames is what turns a busy stage into a frozen page.
  const encodingRef = useRef(false);
  const lastFrameAtRef = useRef(0);

  useEffect(() => {
    if (!logs.length) return;
    // scrollIntoView per log line forces a layout on every entry; one frame is
    // enough, and only when the user is already at the bottom of the log.
    const id = window.requestAnimationFrame(() => {
      const el = logsEndRef.current;
      if (!el) return;
      const box = el.parentElement;
      if (box && box.scrollHeight - box.scrollTop - box.clientHeight > 80) return;
      el.scrollIntoView({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [logs]);

  const refreshNative = useCallback(() => {
    const next = getNativeControlInfo();
    setNativeInfo((prev) =>
      prev.supported === next.supported &&
      prev.sdk === next.sdk &&
      prev.accessibility === next.accessibility &&
      prev.canScreenshot === next.canScreenshot
        ? prev
        : next,
    );
  }, []);

  useEffect(() => {
    if (!nativeMode) return;
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      refreshNative();
    };
    const timer = window.setInterval(tick, 1500);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshNative();
    };
    window.addEventListener('focus', refreshNative);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshNative);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [nativeMode, refreshNative]);

  // Frames captured by the Android accessibility service arrive as DOM events.
  useEffect(() => {
    return onNativeFrame((frame) => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      // the phone can push faster than the stage can paint; a dropped frame is
      // cheaper than a growing queue
      if (now - lastFrameAtRef.current < 250) return;
      lastFrameAtRef.current = now;
      const next: Frame = {
        dataUrl: frame.dataUrl,
        width: frame.width,
        height: frame.height,
        source: 'android',
        capturedAt: Date.now(),
      };
      setLastFrame(next);
      if (pendingNativeFrame.current) {
        const pending = pendingNativeFrame.current;
        pendingNativeFrame.current = null;
        window.clearTimeout(pending.timer);
        pending.resolve(next);
      }
    });
  }, []);

  // Keep the selected model valid when providers/models change.
  useEffect(() => {
    if (!models.length) {
      setModelKey('');
      return;
    }
    const current = models.find((m) => modelKeyOf(m) === modelKey);
    if (!current || providerDown(current.providerId)) {
      const draftValid = draftModel
        && !providerDown(draftModel.providerId)
        && models.some((m) => m.providerId === draftModel.providerId && m.modelId === draftModel.modelId);
      const next = draftValid ? draftModel! : firstUsableModel(models);
      setModelKey(modelKeyOf(next));
    }
  }, [models, draftModel, modelKey, providers]);

  // Stop any active browser capture on unmount.
  useEffect(() => {
    return () => {
      stopRef.current = true;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (pendingNativeFrame.current) {
        window.clearTimeout(pendingNativeFrame.current.timer);
        pendingNativeFrame.current.resolve(null);
        pendingNativeFrame.current = null;
      }
    };
  }, []);

  const selectedModel = useMemo(() => {
    if (!modelKey) return null;
    const [providerId, modelId] = modelKey.split('::');
    return models.find((m) => m.providerId === providerId && m.modelId === modelId) || null;
  }, [modelKey, models]);

  const providerName = useCallback(
    (providerId?: string | null) => providers.find((p) => p.id === providerId)?.name || '',
    [providers],
  );

  const autoReady = nativeMode && nativeInfo.accessibility && nativeInfo.canScreenshot;
  const effectiveAuto = controlMode === 'auto';

  const addLog = useCallback((entry: Omit<LogEntry, 'id' | 'at'>) => {
    const id = ++logSeq.current;
    setLogs((prev) => [...prev, { ...entry, id, at: Date.now() }].slice(-60));
  }, []);

  const stopBrowserShare = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setStreamActive(false);
  }, []);

  const startBrowserShare = useCallback(async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      pushToast('error', t('pilot.noShareBody'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 8, max: 15 } },
        audio: false,
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (video) {
        video.srcObject = stream;
        void video.play().catch(() => undefined);
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', () => stopBrowserShare());
      setStreamActive(true);
      setCurrentPlan(null);
    } catch (err) {
      const name = (err as Error)?.name;
      if (name !== 'NotAllowedError' && name !== 'AbortError') {
        pushToast('error', (err as Error)?.message || apiErrorText(err, lang));
      }
    }
  }, [lang, pushToast, stopBrowserShare, t]);

  const grabBrowserFrame = useCallback((): Frame | null => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return null;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return null;
    // Encoding a full-resolution frame on the main thread is what freezes the
    // page. Encode at the size the stage actually shows it, capped, and skip
    // this frame entirely if the previous encode has not finished.
    if (encodingRef.current) return lastFrameRef.current;
    encodingRef.current = true;
    try {
      const box = video.getBoundingClientRect();
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const shownW = Math.max(1, Math.round((box.width || video.videoWidth) * dpr));
      const shownH = Math.max(1, Math.round((box.height || video.videoHeight) * dpr));
      const scale = Math.min(1, BROWSER_MAX_DIM / Math.max(shownW, shownH));
      const w = Math.max(1, Math.round(shownW * scale));
      const h = Math.max(1, Math.round(shownH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, w, h);
      const frame: Frame = {
        dataUrl: canvas.toDataURL('image/jpeg', 0.74),
        width: video.videoWidth,
        height: video.videoHeight,
        source: 'browser',
        capturedAt: Date.now(),
      };
      lastFrameAtRef.current = frame.capturedAt;
      setLastFrame(frame);
      return frame;
    } finally {
      encodingRef.current = false;
    }
  }, []);

  const waitNativeFrame = useCallback((timeoutMs = 3500): Promise<Frame | null> => {
    return new Promise((resolve) => {
      const prev = pendingNativeFrame.current;
      if (prev) {
        window.clearTimeout(prev.timer);
        prev.resolve(null);
      }
      const timer = window.setTimeout(() => {
        pendingNativeFrame.current = null;
        resolve(null);
      }, timeoutMs);
      pendingNativeFrame.current = { resolve, timer };
    });
  }, []);

  const captureFrame = useCallback(async (): Promise<Frame | null> => {
    if (nativeMode) {
      const requested = requestNativeScreenshot();
      if (!requested) return null;
      const fresh = await waitNativeFrame(3500);
      if (fresh) return fresh;
      const prev = lastFrameRef.current;
      return prev && prev.source === 'android' ? prev : null;
    }
    return grabBrowserFrame();
  }, [grabBrowserFrame, nativeMode, waitNativeFrame]);

  const captureOnce = useCallback(async () => {
    const frame = await captureFrame();
    if (!frame) {
      pushToast('warning', nativeMode ? t('pilot.accessHint') : t('pilot.noShareBody'));
      return;
    }
    addLog({
      kind: 'info',
      title: t('pilot.frameReady'),
      meta: t('pilot.screenSize', { w: frame.width, h: frame.height }),
    });
  }, [addLog, captureFrame, nativeMode, pushToast, t]);

  const stopPilot = useCallback(() => {
    if (!running) return;
    stopRef.current = true;
    addLog({ kind: 'info', title: t('pilot.stoppedMsg') });
  }, [addLog, running, t]);

  const runPilot = useCallback(async () => {
    if (running) return;
    const cleanGoal = goal.trim();
    if (!cleanGoal) {
      pushToast('warning', t('pilot.noGoal'));
      return;
    }
    if (!models.length) {
      pushToast('warning', t('pilot.noModel'));
      return;
    }
    if (effectiveAuto && !autoReady) {
      pushToast('warning', !nativeMode ? t('pilot.nativeAutoOnly') : t('pilot.nativePermissionMissing'));
      return;
    }
    if (!nativeMode && !streamActive) {
      pushToast('warning', t('pilot.noFrameYet'));
      return;
    }
    const autoActions = effectiveAuto && autoReady;
    const [providerId, modelId] = modelKey ? modelKey.split('::') : ['', ''];
    const history: Array<{ action: string; result?: string }> = [];
    stopRef.current = false;
    setRunning(true);
    setPhase('capturing');
    setStep(0);
    setCurrentPlan(null);
    addLog({ kind: 'info', title: t('pilot.running'), body: cleanGoal });
    let finalMessage = t('pilot.stoppedMsg');
    const limit = autoActions ? maxSteps : 1;
    try {
      for (let i = 1; i <= limit; i++) {
        if (stopRef.current) break;
        setStep(i);
        setPhase('capturing');
        const frame = await captureFrame();
        if (!frame) {
          addLog({ kind: 'error', title: t('pilot.noFrameYet') });
          pushToast('warning', t('pilot.noFrameYet'));
          break;
        }
        if (stopRef.current) break;
        setPhase('planning');
        const res = await api.pilotPlan({
          goal: cleanGoal,
          frame: frame.dataUrl,
          screen: { width: frame.width, height: frame.height },
          platform: nativeMode ? 'android' : 'browser',
          history: history.slice(-8),
          providerId: providerId || undefined,
          modelId: modelId || undefined,
          allowActions: autoActions,
        });
        if (stopRef.current) {
          setCurrentPlan(res.plan);
          break;
        }
        setCurrentPlan(res.plan);
        const modelLabel = `${res.model.name || res.model.modelId}${providerName(res.model.providerId) ? ` · ${providerName(res.model.providerId)}` : ''}`;
        addLog({
          kind: 'plan',
          title: res.plan.summary || t('pilot.planSummary'),
          actions: res.plan.actions,
          meta: `${t('pilot.step', { n: i })} · ${modelLabel} · ${res.latencyMs} ms${res.usage?.totalTokens ? ` · ${res.usage.totalTokens} ${t('common.tokens')}` : ''}`,
        });

        if (!autoActions) {
          // Guidance-only: one screenshot analysis pass; the human performs the actions.
          finalMessage = res.plan.done ? t('pilot.doneMsg') : t('pilot.stoppedMsg');
          break;
        }

        let reachedDone = res.plan.done;
        for (const action of res.plan.actions) {
          if (stopRef.current) break;
          if (action.type === 'done') {
            reachedDone = true;
            break;
          }
          if (action.type === 'wait') {
            const ms = Math.min(3000, Math.max(100, action.ms || 600));
            addLog({ kind: 'action', title: `${t('pilot.executed')} · wait ${ms}ms`, actions: [action], ok: true });
            await sleep(ms);
            history.push({ action: 'wait', result: 'waited' });
            continue;
          }
          const result = performNativeAction(action as unknown as Record<string, unknown>);
          addLog({
            kind: 'action',
            title: `${result.ok ? t('pilot.executed') : t('pilot.actionResults')} · ${describeAction(action)}`,
            body: action.note || result.error,
            actions: [action],
            ok: result.ok,
          });
          history.push({ action: describeAction(action), result: result.ok ? 'ok' : result.error || 'failed' });
          if (!result.ok) {
            await sleep(300);
            continue;
          }
          await sleep(action.type === 'swipe' ? 600 : 850);
        }
        if (reachedDone) {
          finalMessage = t('pilot.doneMsg');
          break;
        }
        if (i === limit) finalMessage = t('pilot.maxStepsMsg');
        if (stopRef.current) break;
        await sleep(450);
      }
    } catch (err) {
      const message = apiErrorText(err, lang) || t('pilot.unknownError');
      addLog({ kind: 'error', title: t('pilot.unknownError'), body: message });
      pushToast('error', message);
    } finally {
      if (stopRef.current) finalMessage = t('pilot.stoppedMsg');
      setRunning(false);
      setPhase('idle');
      setRunning(false);
      addLog({ kind: 'info', title: finalMessage });
    }
  }, [
    addLog,
    autoReady,
    captureFrame,
    effectiveAuto,
    goal,
    lang,
    maxSteps,
    modelKey,
    models.length,
    nativeMode,
    providerName,
    pushToast,
    running,
    streamActive,
    t,
  ]);

  const frameDims = lastFrame ? t('pilot.screenSize', { w: lastFrame.width, h: lastFrame.height }) : '';
  const markers = currentPlan?.actions.filter((a) => a.type === 'tap' || a.type === 'swipe') || [];
  const hasFrame = nativeMode ? !!lastFrame : streamActive;
  const stageBusy = running && (phase === 'capturing' || phase === 'planning');

  useEffect(() => {
    if (effectiveAuto && !nativeMode) setControlMode('observe');
  }, [effectiveAuto, nativeMode]);

  return (
    <div className="page feature-page pilot-page">
      <div className="feature-hero pilot-hero">
        <div className="feature-hero-orb" aria-hidden="true" />
        <div className="feature-hero-copy">
          <span className="feature-kicker">
            <Eye size={14} /> {t('pilot.kicker')}
          </span>
          <h1 className="feature-title">{t('pilot.title')}</h1>
          <p className="feature-subtitle">{t('pilot.subtitle')}</p>
        </div>
        <div className="feature-hero-badges">
          <span className="feature-badge">
            <Sparkles size={13} /> {t('pilot.badgeVision')}
          </span>
          <span className="feature-badge">
            <ShieldCheck size={13} /> {t('pilot.badgeControl')}
          </span>
        </div>
      </div>

      <div className="pilot-layout">
        <PhonePairCard />

        <section className="pilot-stage glass-card">
          <div className="pilot-panel-head">
            <div className="pilot-panel-title">
              {nativeMode ? <Smartphone size={17} /> : <Monitor size={17} />}
              <span>{t('pilot.stageTitle')}</span>
              <span className={cx('pilot-platform-chip', nativeMode ? 'native' : 'browser')}>
                {nativeMode ? t('pilot.androidMode') : t('pilot.browserMode')}
              </span>
            </div>
            <div className="pilot-stage-meta">
              {frameDims && <span>{frameDims}</span>}
              {stageBusy && (
                <span className="pilot-phase">
                  <Loader2 size={13} className="spin" />
                  {phase === 'capturing' ? t('pilot.waitingFrame') : t('pilot.running')}
                </span>
              )}
            </div>
          </div>

          <div className={cx('pilot-viewport', hasFrame && 'has-frame')}>
            <video ref={videoRef} className={cx('pilot-video', !nativeMode && streamActive && 'visible')} autoPlay playsInline muted />
            {nativeMode && lastFrame && <img className="pilot-frame-img" src={lastFrame.dataUrl} alt={t('pilot.lastFrameAlt')} />}
            {!nativeMode && streamActive && !lastFrame && (
              <div className="pilot-live-hint">
                <span className="pulse-dot" /> {t('pilot.sharing')}
              </div>
            )}

            {markers.length > 0 && hasFrame && (
              <div className="pilot-overlay" aria-hidden="true">
                {markers.some((m) => m.type === 'swipe') && (
                  <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="pilot-overlay-lines">
                    {markers
                      .filter((m) => m.type === 'swipe')
                      .map((m, i) => (
                        <line
                          key={`line-${i}`}
                          x1={(m.x ?? 500) / 10}
                          y1={(m.y ?? 500) / 10}
                          x2={(m.x2 ?? 500) / 10}
                          y2={(m.y2 ?? 500) / 10}
                          vectorEffect="non-scaling-stroke"
                        />
                      ))}
                  </svg>
                )}
                {markers.map((m, i) => (
                  <span
                    key={`marker-${i}`}
                    className={cx('pilot-marker', m.type === 'swipe' && 'swipe')}
                    style={{ left: `${(m.x ?? 500) / 10}%`, top: `${(m.y ?? 500) / 10}%` }}
                  >
                    {i + 1}
                  </span>
                ))}
              </div>
            )}

            {!hasFrame && (
              <div className="pilot-empty">
                <span className="pilot-empty-icon">
                  {nativeMode ? <Smartphone size={26} /> : <Monitor size={26} />}
                </span>
                {nativeMode ? (
                  <>
                    <strong>{nativeInfo.accessibility ? t('pilot.noFrame') : t('pilot.accessOff')}</strong>
                    <p>{nativeInfo.accessibility ? t('pilot.nativeBody') : t('pilot.accessHint')}</p>
                  </>
                ) : (
                  <>
                    <strong>{t('pilot.noShareTitle')}</strong>
                    <p>{t('pilot.noShareBody')}</p>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="pilot-stage-actions">
            {nativeMode ? (
              <>
                <div className="pilot-native-status">
                  <span className={cx('pilot-status-pill', nativeInfo.accessibility && 'ok')}>
                    <Accessibility size={14} /> {nativeInfo.accessibility ? t('pilot.accessOn') : t('pilot.accessOff')}
                  </span>
                  <span className={cx('pilot-status-pill', nativeInfo.canScreenshot && 'ok')}>
                    <Camera size={14} /> {nativeInfo.canScreenshot ? t('pilot.screenshotOn') : t('pilot.screenshotOff')}
                  </span>
                  <span className="pilot-status-pill muted">{t('pilot.apiLevel', { sdk: nativeInfo.sdk })}</span>
                </div>
                <div className="pilot-stage-buttons">
                  {!nativeInfo.accessibility && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => openAccessibilitySettings()}>
                      <SettingsIcon size={14} /> {t('pilot.accessBtn')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => void captureOnce()}
                    disabled={!nativeInfo.accessibility || !nativeInfo.canScreenshot || running}
                  >
                    {running ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} {t('pilot.refreshFrame')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="pilot-native-status">
                  <span className={cx('pilot-status-pill', streamActive && 'ok')}>
                    <Monitor size={14} /> {streamActive ? t('pilot.sharing') : t('pilot.noShareTitle')}
                  </span>
                  <span className="pilot-status-pill muted">{t('pilot.badgeControl')}</span>
                </div>
                <div className="pilot-stage-buttons">
                  {streamActive ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        onClick={() => void captureOnce()}
                        disabled={running}
                      >
                        {running ? <Loader2 size={14} className="spin" /> : <Camera size={14} />} {t('pilot.refreshFrame')}
                      </button>
                      <button type="button" className="btn btn-outline btn-sm danger" onClick={stopBrowserShare}>
                        <XCircle size={14} /> {t('pilot.stopSharing')}
                      </button>
                    </>
                  ) : (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void startBrowserShare()}>
                      <Monitor size={14} /> {t('pilot.shareScreen')}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>

          {currentPlan && ((currentPlan.actions?.length ?? 0) > 0 || currentPlan.summary) && (
            <div className="pilot-plan-strip">
              <div className="pilot-plan-strip-head">
                <Sparkles size={14} /> {t('pilot.planSummary')}
                {currentPlan.done && (
                  <span className="pilot-done-chip">
                    <CheckCircle2 size={13} /> {t('pilot.actionDone')}
                  </span>
                )}
              </div>
              {currentPlan.summary && <p className="pilot-plan-summary">{currentPlan.summary}</p>}
              <div className="pilot-plan-actions">
                {currentPlan.actions.map((action, i) => {
                  const Icon = ACTION_ICON[action.type] || MousePointer2;
                  return (
                    <span key={i} className={cx('pilot-action-chip', effectiveAuto && autoReady ? 'auto' : 'guide')}>
                      <b>{i + 1}</b>
                      <Icon size={13} />
                      <span>{describeAction(action)}</span>
                      {action.note && <em>{action.note}</em>}
                    </span>
                  );
                })}
              </div>
              {!effectiveAuto && <p className="pilot-guide-note">{t('pilot.guideNote')}</p>}
            </div>
          )}
        </section>

        <aside className="pilot-console">
          <section className="glass-card pilot-console-card">
            <div className="pilot-panel-head compact">
              <div className="pilot-panel-title">
                <Play size={16} />
                <span>{t('pilot.consoleTitle')}</span>
              </div>
              <span className={cx('pilot-run-state', running && 'running')}>
                {running ? <Loader2 size={13} className="spin" /> : <span className="pilot-idle-dot" />}
                {running ? t('pilot.running') : t('pilot.paused')}
              </span>
            </div>

            {!nativeMode && (
              <div className="pilot-info-banner">
                <AlertTriangle size={15} />
                <p>{t('pilot.noNative')}</p>
              </div>
            )}

            <div className="pilot-field">
              <label className="feature-label" htmlFor="pilot-goal">
                {t('pilot.goalLabel')}
              </label>
              <textarea
                id="pilot-goal"
                className="textarea pilot-goal-input"
                rows={3}
                value={goal}
                onChange={(e) => setGoal(e.target.value.slice(0, 500))}
                placeholder={t('pilot.goalPlaceholder')}
                disabled={running}
              />
              <div className="pilot-examples">
                <span>{t('pilot.examples')}</span>
                {(['pilot.ex1', 'pilot.ex2', 'pilot.ex3'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    className="pilot-example-chip"
                    disabled={running}
                    onClick={() => setGoal(t(key))}
                  >
                    {t(key)}
                  </button>
                ))}
              </div>
            </div>

            <div className="pilot-field">
              <label className="feature-label" htmlFor="pilot-model">
                {t('pilot.modelLabel')}
              </label>
              {models.length > 0 ? (
                <>
                  <select
                    id="pilot-model"
                    className="select"
                    value={modelKey}
                    onChange={(e) => setModelKey(e.target.value)}
                    disabled={running}
                  >
                    {models.map((m) => (
                      <option key={`${m.providerId}-${m.modelId}`} value={modelKeyOf(m)} disabled={providerDown(m.providerId)}>
                        {m.displayName || m.modelId} · {providerName(m.providerId) || m.providerId}
                        {providerDown(m.providerId) ? ` · ${t('pilot.modelUnavailable')}` : ''}
                      </option>
                    ))}
                  </select>
                  <small className="pilot-field-hint">{t('pilot.modelHint')}</small>
                </>
              ) : (
                <button type="button" className="btn btn-outline btn-sm" onClick={() => openSettings('providers')}>
                  <SettingsIcon size={14} /> {t('pilot.noModel')}
                </button>
              )}
            </div>

            <div className="pilot-field">
              <span className="feature-label">{t('pilot.controlLabel')}</span>
              <div className="seg-control pilot-mode-seg">
                <button
                  type="button"
                  className={cx(controlMode === 'observe' && 'active')}
                  onClick={() => setControlMode('observe')}
                  disabled={running}
                >
                  <Eye size={14} /> {t('pilot.modeObserve')}
                </button>
                <button
                  type="button"
                  className={cx(controlMode === 'auto' && 'active')}
                  onClick={() => setControlMode('auto')}
                  disabled={running || !nativeMode}
                  title={!nativeMode ? t('pilot.nativeAutoOnly') : undefined}
                >
                  <MousePointer2 size={14} /> {t('pilot.modeAuto')}
                </button>
              </div>
              <small className="pilot-field-hint">
                {controlMode === 'observe'
                  ? t('pilot.modeObserveHint')
                  : !nativeMode
                    ? t('pilot.nativeAutoOnly')
                    : !nativeInfo.accessibility
                      ? t('pilot.nativePermissionMissing')
                      : !nativeInfo.canScreenshot
                        ? t('pilot.screenshotOff')
                        : t('pilot.modeAutoHint')}
              </small>
              {controlMode === 'auto' && nativeMode && !autoReady && (
                <button type="button" className="btn btn-outline btn-sm pilot-enable-inline" onClick={() => openAccessibilitySettings()}>
                  <Accessibility size={14} /> {t('pilot.accessBtn')}
                </button>
              )}
            </div>

            {controlMode === 'auto' && nativeMode && (
              <div className="pilot-field pilot-steps-field">
                <label className="feature-label" htmlFor="pilot-steps">
                  {t('pilot.maxSteps')}
                </label>
                <select
                  id="pilot-steps"
                  className="select"
                  value={maxSteps}
                  onChange={(e) => setMaxSteps(Number(e.target.value) || 10)}
                  disabled={running}
                >
                  {MAX_STEPS_OPTIONS.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="pilot-run-row">
              {running ? (
                <button type="button" className="btn btn-danger pilot-run-btn" onClick={stopPilot}>
                  <Square size={15} /> {t('pilot.stop')}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary pilot-run-btn"
                  onClick={() => void runPilot()}
                  disabled={
                    !goal.trim() ||
                    models.length === 0 ||
                    (effectiveAuto ? !autoReady : !nativeMode && !streamActive)
                  }
                >
                  <Play size={15} /> {t('pilot.start')}
                </button>
              )}
              <span className="pilot-step-indicator">{step > 0 ? t('pilot.step', { n: step }) : ''}</span>
            </div>
          </section>

          <section className="glass-card pilot-log-card">
            <div className="pilot-panel-head compact">
              <div className="pilot-panel-title">
                <Layers size={16} />
                <span>{t('pilot.logTitle')}</span>
              </div>
              {logs.length > 0 && (
                <button type="button" className="pil-log-clear" onClick={() => setLogs([])} disabled={running}>
                  {t('common.reset')}
                </button>
              )}
            </div>
            {logs.length === 0 ? (
              <p className="pilot-log-empty">{t('pilot.logEmpty')}</p>
            ) : (
              <ol className="pilot-log-list">
                {logs.map((entry) => (
                  <li key={entry.id} className={cx('pilot-log-entry', `kind-${entry.kind}`, entry.ok === false && 'failed')}>
                    <span className="pilot-log-dot" />
                    <div className="pilot-log-body">
                      <div className="pilot-log-title">
                        {entry.kind === 'plan' && <Sparkles size={12} />}
                        {entry.kind === 'error' && <AlertTriangle size={12} />}
                        {entry.ok === true && <CheckCircle2 size={12} />}
                        {entry.ok === false && <XCircle size={12} />}
                        <span>{entry.title}</span>
                        <time>{new Date(entry.at).toLocaleTimeString(lang === 'ar' ? 'ar-EG' : 'en-US', { hour12: false })}</time>
                      </div>
                      {entry.body && <p className="pilot-log-text">{entry.body}</p>}
                      {entry.actions && entry.actions.length > 0 && entry.kind === 'plan' && (
                        <div className="pilot-log-actions">
                          {entry.actions.map((a, i) => {
                            const Icon = ACTION_ICON[a.type] || MousePointer2;
                            return (
                              <span key={i} className="pilot-log-action">
                                <Icon size={12} /> {describeAction(a)}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      {entry.meta && <span className="pilot-log-meta">{entry.meta}</span>}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            <div ref={logsEndRef} />
          </section>

          <section className="glass-card pilot-safety-card">
            <div className="pilot-panel-title">
              <ShieldCheck size={16} /> <span>{t('pilot.safetyTitle')}</span>
            </div>
            <ul>
              <li>{t('pilot.safety1')}</li>
              <li>{t('pilot.safety2')}</li>
              <li>{t('pilot.safety3')}</li>
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}
