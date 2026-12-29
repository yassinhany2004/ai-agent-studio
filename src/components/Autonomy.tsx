import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Bot, Loader2, Play, Sparkles, Square } from 'lucide-react';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import type { AutonomyRunView, AutonomySettings, AutonomyState, AutonomyStatus } from '../../shared/autonomy';

/**
 * Autonomous mode, in two pieces:
 *
 * - AutonomyCard is the settings section: the goal, the three guardrails, the
 *   switch, and the step-by-step log of the run it started.
 * - AutonomyStopBar is mounted at the app shell so the stop control is on
 *   screen on every page while a run is going.
 *
 * Both poll the same endpoint. The run itself lives on the server, so closing
 * the tab does not stop it; the UI only reflects it.
 */

const POLL_MS = 4000;

function useAutonomyState(): { state: AutonomyState | null; error: string | null; reload: () => Promise<void> } {
  const [state, setState] = useState<AutonomyState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lang = useApp((s) => s.lang);

  const reload = useCallback(async () => {
    try {
      setState(await api.autonomyState());
      setError(null);
    } catch (err) {
      setError(apiErrorText(err, lang));
    }
  }, [lang]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  return { state, error, reload };
}

function isActive(run: AutonomyRunView | null): boolean {
  return !!run && (run.status === 'running' || run.status === 'waiting_approval');
}

function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function statusText(run: AutonomyRunView, ar: boolean): string {
  const map: Record<AutonomyStatus, [string, string]> = {
    running: ['شغال', 'Running'],
    waiting_approval: ['مستني موافقتك', 'Waiting for your approval'],
    done: ['خلص الهدف', 'Goal reached'],
    stopped: ['متوقف', 'Stopped'],
    limit: ['وقف عند الحد', 'Stopped at a limit'],
    error: ['حصل خطأ', 'Error'],
  };
  const [arText, enText] = map[run.status];
  return ar ? arText : enText;
}

function stopReasonText(run: AutonomyRunView, ar: boolean): string {
  switch (run.stopReason) {
    case 'goal_met':
      return ar ? 'الوكيل قال إن الهدف اتحقق.' : 'The agent reported the goal as met.';
    case 'user':
      return ar ? 'إنت وقفته.' : 'You stopped it.';
    case 'blocked':
      return ar ? 'الوكيل قال إنه واقف ومحتاج حاجة منك.' : 'The agent said it is blocked and needs something from you.';
    case 'wall_clock':
      return ar ? `وصل لحد الوقت (${run.maxMinutes} دقيقة) ووقف نفسه.` : `Hit the wall-clock limit (${run.maxMinutes} min) and stopped itself.`;
    case 'steps':
      return ar ? `وصل لحد الخطوات (${run.maxSteps}) ووقف نفسه.` : `Hit the step limit (${run.maxSteps}) and stopped itself.`;
    case 'cost':
      return ar ? `وصل لحد التكلفة ($${run.maxCostUsd.toFixed(2)}) ووقف نفسه.` : `Hit the cost limit ($${run.maxCostUsd.toFixed(2)}) and stopped itself.`;
    case 'session_missing':
      return ar ? 'المحادثة بتاعته اتمسحت.' : 'Its chat was deleted.';
    case 'error':
      return ar ? 'حصل خطأ في التشغيل.' : 'The run hit an error.';
    default:
      return '';
  }
}

export function AutonomyCard() {
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const ar = lang === 'ar';
  const { state, error, reload } = useAutonomyState();
  const [settings, setSettings] = useState<AutonomySettings | null>(null);
  const [busy, setBusy] = useState(false);
  const goalRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (state && !settings) setSettings(state.settings);
  }, [state, settings]);

  const save = useCallback(
    async (patch: Partial<AutonomySettings>) => {
      setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
      try {
        const saved = await api.saveAutonomySettings(patch);
        setSettings(saved.settings);
      } catch (err) {
        pushToast('error', apiErrorText(err, lang));
        await reload();
      }
    },
    [lang, pushToast, reload],
  );

  const start = async () => {
    setBusy(true);
    try {
      const goal = (goalRef.current?.value ?? settings?.goal ?? '').trim();
      const run = await api.startAutonomy({ goal });
      setSettings((prev) => (prev ? { ...prev, goal, enabled: true } : prev));
      pushToast('success', ar ? 'بدأ الشغل لوحده. تقدر تتابع الخطوات هنا.' : 'It started working on its own. Follow the steps here.');
      await reload();
      return run;
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      await api.stopAutonomy();
      pushToast('success', ar ? 'وقفته.' : 'Stopped.');
      await reload();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  const run = state?.run ?? null;
  const active = isActive(run);
  const current = settings ?? state?.settings ?? null;

  return (
    <section className="card settings-card">
      <div className="settings-card-head">
        <div>
          <h3 className="settings-card-title">
            <Sparkles size={16} /> {ar ? 'الوضع المستقل' : 'Autonomous mode'}
          </h3>
          <p className="settings-card-sub">
            {ar
              ? 'الوكيل يشتغل لوحده على هدف من غير ما تبعتله رسالة كل خطوة. الشغل بيتم على السيرفر، فلو قفلت التاب بيكمل.'
              : 'The agent works toward a goal on its own, without a message from you each round. It runs on the server, so closing the tab does not stop it.'}
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void save({ enabled: !current?.enabled })}
          aria-pressed={!!current?.enabled}
        >
          {current?.enabled ? (ar ? 'مفعّل' : 'On') : ar ? 'مقفول' : 'Off'}
        </button>
      </div>

      {error && <p className="settings-card-sub" style={{ color: 'var(--danger, #e5484d)' }}>{error}</p>}

      <label className="field" style={{ display: 'block', marginTop: 12 }}>
        <span style={{ display: 'block', marginBottom: 6 }}>{ar ? 'الهدف' : 'The goal'}</span>
        <textarea
          ref={goalRef}
          className="input"
          rows={3}
          defaultValue={current?.goal ?? ''}
          disabled={active}
          placeholder={ar ? 'مثال: راجع كل ملفات المشروع، صلّح أخطاء الـTypeScript، وتأكد إن البناء بينجح.' : 'e.g. Go through the project files, fix the TypeScript errors, and confirm the build passes.'}
          onBlur={(e) => {
            const value = e.target.value;
            if (value !== (current?.goal ?? '')) void save({ goal: value });
          }}
          style={{ width: '100%', resize: 'vertical' }}
        />
      </label>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12, marginTop: 12 }}>
        <label className="field">
          <span style={{ display: 'block', marginBottom: 6 }}>{ar ? 'أقصى وقت (دقيقة)' : 'Max minutes'}</span>
          <input
            className="input"
            type="number"
            min={1}
            max={240}
            value={current?.maxMinutes ?? 20}
            disabled={active}
            onChange={(e) => void save({ maxMinutes: Number(e.target.value) })}
            style={{ width: '100%' }}
          />
        </label>
        <label className="field">
          <span style={{ display: 'block', marginBottom: 6 }}>{ar ? 'أقصى خطوات' : 'Max steps'}</span>
          <input
            className="input"
            type="number"
            min={1}
            max={50}
            value={current?.maxSteps ?? 8}
            disabled={active}
            onChange={(e) => void save({ maxSteps: Number(e.target.value) })}
            style={{ width: '100%' }}
          />
        </label>
        <label className="field">
          <span style={{ display: 'block', marginBottom: 6 }}>{ar ? 'أقصى تكلفة ($)' : 'Max cost ($)'}</span>
          <input
            className="input"
            type="number"
            min={0}
            max={50}
            step={0.05}
            value={current?.maxCostUsd ?? 0.5}
            disabled={active}
            onChange={(e) => void save({ maxCostUsd: Number(e.target.value) })}
            style={{ width: '100%' }}
          />
        </label>
      </div>

      <p className="settings-card-sub" style={{ marginTop: 12 }}>
        {ar
          ? 'أي حاجة مدمّرة، أو بتصرف فلوس، أو بتبعت رسالة لحد تاني بتوقف وتستنى موافقتك — حتى لو الـauto-approve شغال. الباقي بيعمله لوحده.'
          : 'Anything destructive, anything that spends money, or anything that sends a message to another person pauses for your approval, even with auto-approve on. Everything else it does on its own.'}
      </p>

      <div className="settings-card-actions" style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        {active ? (
          <button type="button" className="btn btn-danger" onClick={() => void stop()} disabled={busy}>
            {busy ? <Loader2 size={14} className="spin" /> : <Square size={14} />} {ar ? 'وقّف الشغل' : 'Stop the run'}
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={busy}>
            {busy ? <Loader2 size={14} className="spin" /> : <Play size={14} />} {ar ? 'ابدأ من غير أمر مني' : 'Start without me'}
          </button>
        )}
        <button type="button" className="btn btn-ghost" onClick={() => void reload()} disabled={busy}>
          <Activity size={14} /> {ar ? 'حدّث' : 'Refresh'}
        </button>
      </div>

      {run && (
        <div style={{ marginTop: 16, borderTop: '1px solid var(--line, rgba(255,255,255,0.08))', paddingTop: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
            <strong>{statusText(run, ar)}</strong>
            <span>
              {ar ? 'خطوة' : 'step'} {run.stepsDone}/{run.maxSteps}
            </span>
            <span>{clock(run.elapsedMs)} / {run.maxMinutes}:00</span>
            <span>${run.costUsd.toFixed(3)} / ${run.maxCostUsd.toFixed(2)}</span>
            {run.status === 'waiting_approval' && (
              <span style={{ color: 'var(--warning, #f5a524)' }}>{ar ? 'الوقت متوقف لحد ما توافق' : 'Clock paused until you approve'}</span>
            )}
          </div>
          {run.stopReason && <p className="settings-card-sub" style={{ marginTop: 6 }}>{stopReasonText(run, ar)}</p>}
          {run.steps.length > 0 && (
            <ol style={{ margin: '10px 0 0', paddingInlineStart: 20, fontSize: 13, lineHeight: 1.6 }}>
              {run.steps.map((step) => (
                <li key={step.id} style={{ opacity: step.status === 'running' ? 1 : 0.85 }}>
                  <strong>
                    {step.status === 'running' ? (ar ? 'شغال…' : 'working…') : `#${step.index} · ${step.status}`}
                  </strong>{' '}
                  <span className="settings-card-sub">
                    {step.toolCalls} {ar ? 'أداة' : 'tools'} · ${step.costUsd.toFixed(3)}
                  </span>
                  {step.summary && (
                    <div style={{ whiteSpace: 'pre-wrap', marginTop: 2 }}>{step.summary.slice(0, 600)}</div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}

/** Always on screen while a run is going, on every page. */
export function AutonomyStopBar() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const { state, reload } = useAutonomyState();
  const [busy, setBusy] = useState(false);
  const run = state?.run ?? null;
  if (!isActive(run)) return null;

  const stop = async () => {
    setBusy(true);
    try {
      await api.stopAutonomy();
      await reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      style={{
        position: 'fixed',
        insetInline: 0,
        bottom: 0,
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        padding: '10px 14px',
        background: 'rgba(16,18,24,0.92)',
        borderTop: '1px solid rgba(255,255,255,0.12)',
        backdropFilter: 'blur(8px)',
        color: '#fff',
        fontSize: 13,
        flexWrap: 'wrap',
      }}
    >
      <Bot size={16} />
      <strong>{ar ? 'شغل مستقل' : 'Autonomous run'}</strong>
      <span>{statusText(run as AutonomyRunView, ar)}</span>
      <span>
        {ar ? 'خطوة' : 'step'} {run!.stepsDone}/{run!.maxSteps} · {clock(run!.elapsedMs)} · ${run!.costUsd.toFixed(3)}
      </span>
      <button type="button" className="btn btn-danger btn-sm" onClick={() => void stop()} disabled={busy}>
        {busy ? <Loader2 size={14} className="spin" /> : <Square size={14} />} {ar ? 'وقّف' : 'Stop'}
      </button>
    </div>
  );
}
