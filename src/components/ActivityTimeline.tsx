import { useEffect, useMemo, useRef } from 'react';
import { AppWindow, CheckCircle2, CircleDot, Globe, Loader2, SquareTerminal, Wrench, XCircle } from 'lucide-react';
import type { LiveSnapshot } from '../lib/live';
import { eventTimestampLabel } from '../lib/live';
import { useApp } from '../store';
import { cx } from '../lib/format';
import type { I18nKey } from '../i18n';

/**
 * What the agent is doing, as steps instead of a video feed.
 *
 * Four phases in the order a run actually goes: the session starts, the agent
 * enters a site, it runs commands in the terminal, then it drives apps. Each
 * step is one action with its own state, so a phone on a weak connection can
 * follow the run from this list alone even when the screen frames are thin.
 *
 * Everything here is derived from the events the server already emits; nothing
 * is invented, and an unknown tool still shows up as a step rather than being
 * dropped.
 */

export type ActivityPhase = 'session' | 'site' | 'terminal' | 'apps' | 'tool';

export interface ActivityStep {
  id: string;
  phase: ActivityPhase;
  name: string;
  detail: string;
  ts: number;
  status: 'running' | 'ok' | 'error';
  callId?: string;
  durationMs?: number;
}

const PHASE_ORDER: ActivityPhase[] = ['session', 'site', 'terminal', 'apps'];

const TOOL_MAP: Record<string, { phase: ActivityPhase; key: string }> = {
  browser_open: { phase: 'site', key: 'activity.step.siteOpen' },
  browser_read: { phase: 'site', key: 'activity.step.siteRead' },
  browser_click: { phase: 'site', key: 'activity.step.siteClick' },
  browser_type: { phase: 'site', key: 'activity.step.siteType' },
  browser_screenshot: { phase: 'site', key: 'activity.step.siteShot' },
  run_command: { phase: 'terminal', key: 'activity.step.command' },
  phone_open_app: { phase: 'apps', key: 'activity.step.appOpen' },
  phone_apps: { phase: 'apps', key: 'activity.step.appList' },
  phone_tap: { phase: 'apps', key: 'activity.step.appTap' },
  phone_type: { phase: 'apps', key: 'activity.step.appType' },
  phone_swipe: { phase: 'apps', key: 'activity.step.appSwipe' },
  phone_keys: { phase: 'apps', key: 'activity.step.appKeys' },
  phone_screenshot: { phase: 'apps', key: 'activity.step.appShot' },
  device_mouse: { phase: 'apps', key: 'activity.step.deviceMouse' },
  device_keys: { phase: 'apps', key: 'activity.step.deviceKeys' },
  device_windows: { phase: 'apps', key: 'activity.step.deviceWindows' },
};

export function buildActivity(snap: LiveSnapshot, tr: (key: I18nKey, vars?: Record<string, string | number>) => string): ActivityStep[] {
  const steps: ActivityStep[] = [];
  const byCall = new Map<string, ActivityStep>();
  for (const ev of snap.events) {
    const d = ev.data || {};
    if (ev.type === 'run_started') {
      steps.push({ id: `run-${ev.seq}`, phase: 'session', name: tr('activity.step.runStart'), detail: String(d.mode || ''), ts: ev.ts, status: 'running' });
    } else if (ev.type === 'run_finished') {
      const ok = String(d.status || 'done') === 'done';
      steps.push({
        id: `fin-${ev.seq}`,
        phase: 'session',
        name: ok ? tr('activity.step.runDone') : tr('activity.step.runStopped'),
        detail: String(d.error || d.status || ''),
        ts: ev.ts,
        status: ok ? 'ok' : 'error',
      });
    } else if (ev.type === 'user_message') {
      steps.push({
        id: `msg-${ev.seq}`,
        phase: 'session',
        name: tr('activity.step.request'),
        detail: String(d.content || '').slice(0, 160),
        ts: ev.ts,
        status: 'ok',
      });
    } else if (ev.type === 'browser_active') {
      steps.push({
        id: `site-${ev.seq}`,
        phase: 'site',
        name: tr('activity.step.siteEnter'),
        detail: String(d.title || d.url || ''),
        ts: ev.ts,
        status: 'ok',
      });
    } else if (ev.type === 'tool_call') {
      const name = String(d.name || 'tool');
      const mapped = TOOL_MAP[name];
      const step: ActivityStep = {
        id: `call-${d.callId || ev.seq}`,
        phase: mapped ? mapped.phase : 'tool',
        name: mapped ? tr(mapped.key as I18nKey) : name,
        detail: String(d.summary || d.title || ''),
        ts: ev.ts,
        status: 'running',
        callId: String(d.callId || ''),
      };
      steps.push(step);
      if (step.callId) byCall.set(step.callId, step);
    } else if (ev.type === 'tool_result') {
      const step = byCall.get(String(d.callId || ''));
      if (step) {
        step.status = d.isError ? 'error' : 'ok';
        step.durationMs = Number(d.durationMs) || undefined;
        if (d.isError) step.detail = String(d.output || step.detail).slice(0, 160);
      }
    } else if (ev.type === 'approval_request') {
      steps.push({
        id: `appr-${ev.seq}`,
        phase: 'tool',
        name: tr('activity.step.approval'),
        detail: String(d.title || d.tool || ''),
        ts: ev.ts,
        status: 'running',
      });
    } else if (ev.type === 'error') {
      steps.push({ id: `err-${ev.seq}`, phase: 'session', name: tr('activity.step.error'), detail: String(d.message || ''), ts: ev.ts, status: 'error' });
    }
  }
  return steps.slice(-120);
}

function phaseIcon(phase: ActivityPhase) {
  if (phase === 'site') return Globe;
  if (phase === 'terminal') return SquareTerminal;
  if (phase === 'apps') return AppWindow;
  if (phase === 'tool') return Wrench;
  return CircleDot;
}

export function ActivityTimeline({ snap }: { snap: LiveSnapshot }) {
  const t = useApp((s) => s.t);
  const steps = useMemo(() => buildActivity(snap, t), [snap, t]);
  const boxRef = useRef<HTMLDivElement>(null);
  const active = snap.active;
  const lastPhase = steps.length ? steps[steps.length - 1].phase : 'session';

  useEffect(() => {
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [steps.length]);

  return (
    <div className="live-section activity-block">
      <div className="live-section-title">
        <CircleDot size={14} /> {t('activity.title')}
        <span className="count-badge">{steps.length}</span>
      </div>

      <div className="activity-phases">
        {PHASE_ORDER.map((phase, i) => {
          const reached = steps.some((s) => s.phase === phase);
          const now = active && phase === lastPhase;
          return (
            <span key={phase} className={cx('activity-phase', reached && 'done', now && 'now')}>
              {i + 1}. {t(`activity.phase.${phase}` as I18nKey)}
            </span>
          );
        })}
      </div>

      {steps.length === 0 ? (
        <div className="live-empty-sm">{t('activity.empty')}</div>
      ) : (
        <div className="activity-steps" ref={boxRef}>
          {steps.map((step) => {
            const Icon = phaseIcon(step.phase);
            return (
              <div key={step.id} className={cx('activity-step', `st-${step.status}`)}>
                <span className="activity-marker">
                  {step.status === 'ok' ? (
                    <CheckCircle2 size={12} />
                  ) : step.status === 'error' ? (
                    <XCircle size={12} />
                  ) : (
                    <Loader2 size={12} className="spin" />
                  )}
                </span>
                <div className="activity-main">
                  <div className="activity-row">
                    <Icon size={12} className={cx('activity-icon', `ph-${step.phase}`)} />
                    <span className="activity-name">{step.name}</span>
                    {step.durationMs !== undefined && <span className="activity-dur">{step.durationMs} ms</span>}
                    <span className="activity-time">{eventTimestampLabel(step.ts)}</span>
                  </div>
                  {step.detail && <div className="activity-detail">{step.detail}</div>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
