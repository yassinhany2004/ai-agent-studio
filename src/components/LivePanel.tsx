import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleSlash,
  Clock,
  Code2,
  Eye,
  FileDiff,
  FileText,
  Monitor,
  FolderOpen,
  Loader2,
  Pause,
  Play,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SkipBack,
  SkipForward,
  Smartphone,
  Sparkles,
  SquareTerminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { useApp, useActiveSession } from '../store';
import { applyLiveEvent, deriveLive, emptyLive, eventTimestampLabel, matchFilter, summarizeEvent, STATUS_LABEL_KEY, type LiveSnapshot, type LiveToolCall } from '../lib/live';
import { cx, formatCost, formatTokens } from '../lib/format';
import { api } from '../api';
import type { EventFilter, LiveEvent, LiveEventType } from '../../shared/types';
import type { I18nKey } from '../i18n';
import { FilesPanel } from './FilesPanel';
import { ChatScreen } from './ChatScreen';
import { PhoneScreen } from './PhoneScreen';
import { ActivityTimeline } from './ActivityTimeline';

const FILTERS: Array<{ key: EventFilter; label: I18nKey }> = [
  { key: 'all', label: 'live.filter.all' },
  { key: 'tools', label: 'live.filter.tools' },
  { key: 'files', label: 'live.filter.files' },
  { key: 'terminal', label: 'live.filter.terminal' },
];

function eventIcon(type: LiveEventType) {
  switch (type) {
    case 'run_started':
      return Play;
    case 'run_finished':
      return CheckCircle2;
    case 'user_message':
      return Circle;
    case 'assistant_message':
      return Sparkles;
    case 'tool_call':
    case 'tool_result':
      return Wrench;
    case 'approval_request':
    case 'approval_resolved':
      return ShieldAlert;
    case 'terminal_output':
      return SquareTerminal;
    case 'file_diff':
    case 'preview':
      return FileDiff;
    case 'compaction':
      return RefreshCw;
    case 'skills_loaded':
      return Puzzle;
    case 'usage':
      return Activity;
    case 'budget_warning':
      return AlertTriangle;
    case 'error':
      return XCircle;
    case 'title':
    case 'persona_changed':
      return FileText;
    default:
      return Circle;
  }
}

function ToolDetailCard({ tool }: { tool: LiveToolCall }) {
  const t = useApp((s) => s.t);
  const [open, setOpen] = useState(false);
  const statusIcon =
    tool.status === 'ok' ? (
      <CheckCircle2 size={15} className="tc-ok" />
    ) : tool.status === 'error' ? (
      <XCircle size={15} className="tc-err" />
    ) : tool.status === 'denied' || tool.status === 'cancelled' ? (
      <CircleSlash size={15} className="tc-muted" />
    ) : tool.status === 'pending_approval' ? (
      <ShieldAlert size={15} className="tc-warn" />
    ) : (
      <Loader2 size={15} className="spin tc-run" />
    );
  let argsText = '';
  try {
    argsText = JSON.stringify(tool.args ?? {}, null, 2);
  } catch {
    argsText = String(tool.args);
  }
  return (
    <div className={cx('live-tool-card', `status-${tool.status}`)}>
      <button type="button" className="live-tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        {statusIcon}
        <span className="live-tool-title">{tool.title || tool.name}</span>
        <span className={cx('kind-chip', `kind-${tool.kind}`)}>{tool.kind}</span>
        {tool.durationMs !== undefined && <span className="live-tool-dur">{tool.durationMs} ms</span>}
      </button>
      {tool.summary && <div className="live-tool-summary">{tool.summary}</div>}
      {open && (
        <div className="live-tool-body">
          <div className="live-mini-label">{t('message.args')}</div>
          <pre className="live-pre" dir="auto">
            {argsText.length > 4000 ? `${argsText.slice(0, 4000)}\n…` : argsText}
          </pre>
          {tool.output !== undefined && (
            <>
              <div className="live-mini-label">{t('message.output')}</div>
              <pre className={cx('live-pre', tool.isError && 'is-error')} dir="auto">
                {tool.output.length > 5000 ? `${tool.output.slice(0, 5000)}\n…` : tool.output || '(empty)'}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function LiveBody({ snap, isReplay }: { snap: LiveSnapshot; isReplay: boolean }) {
  const t = useApp((s) => s.t);
  const liveFilter = useApp((s) => s.liveFilter);
  const setLiveFilter = useApp((s) => s.setLiveFilter);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [showTerminal, setShowTerminal] = useState(true);
  const termRef = useRef<HTMLDivElement>(null);
  const tools = useMemo(() => snap.toolOrder.map((id) => snap.tools[id]).filter(Boolean), [snap.toolOrder, snap.tools]);
  const filtered = useMemo(() => snap.events.filter((ev) => matchFilter(ev, liveFilter) && ev.type !== 'assistant_delta'), [snap.events, liveFilter]);
  const statusKey = (STATUS_LABEL_KEY[snap.status.state] || 'live.status.idle') as I18nKey;

  useEffect(() => {
    const el = termRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [snap.terminal.length, showTerminal]);

  const previewHref = snap.preview && activeSessionId ? api.previewUrl(activeSessionId, snap.preview.path) : null;
  const previewPath = snap.preview?.path || '';
  const isHtml = /\.html?$/i.test(previewPath);

  return (
    <div className="live-body">
      {!isReplay && (
        <div className="live-status-card">
          <div className="live-status-row">
            <span className={cx('live-state-badge', `st-${snap.status.state}`)}>
              {snap.active ? <span className="pulse-dot" /> : <Circle size={9} fill="currentColor" />}
              {t(statusKey)}
            </span>
            {snap.runStartedAt && snap.active && (
              <span className="live-muted">
                <Clock size={12} /> {eventTimestampLabel(snap.runStartedAt)}
              </span>
            )}
            {snap.lastRunStatus && !snap.active && (
              <span className="live-muted">
                {t('live.ev.run_finished')}: {snap.lastRunStatus}
              </span>
            )}
          </div>
          {snap.usage && (
            <div className="live-usage-row">
              <span className="live-usage-pill">
                {formatTokens(snap.usage.tokensUsed)} / {formatTokens(snap.usage.budget)} {t('common.tokens')}
              </span>
              {snap.usage.cost > 0 && <span className="live-usage-pill">{formatCost(snap.usage.cost)}</span>}
              <span className="live-usage-pill">{snap.usage.requests} {t('usage.requests')}</span>
              <span className="live-bar">
                <span
                  className={cx('live-bar-fill', snap.usage.ratio >= 1 && 'danger', snap.usage.ratio >= 0.8 && snap.usage.ratio < 1 && 'warn')}
                  style={{ width: `${Math.min(100, Math.round(snap.usage.ratio * 100))}%` }}
                />
              </span>
            </div>
          )}
          {snap.budget && snap.budget.level !== 'exceeded' && (
            <div className="live-note warn">
              <AlertTriangle size={13} /> {t('chat.budgetAlmost', { percent: Math.round(snap.budget.ratio * 100) })}
            </div>
          )}
          {snap.error && (
            <div className="live-note err">
              <XCircle size={13} /> {snap.error.message}
            </div>
          )}
        </div>
      )}

      <ActivityTimeline snap={snap} />

      {snap.skills.length > 0 && (
        <div className="live-section">
          <div className="live-section-title">
            <Puzzle size={14} /> {t('live.section.skills')}
          </div>
          <div className="live-skills">
            {snap.skills.map((s) => (
              <span key={s.slug} className="skill-chip" title={t(`live.skills.reason.${s.reason}` as I18nKey)}>
                /{s.slug} <em>{t(`live.skills.reason.${s.reason}` as I18nKey)}</em>
              </span>
            ))}
          </div>
        </div>
      )}

      {snap.compaction && (
        <div className="live-note info">
          <RefreshCw size={13} />
          <span>
            {t('live.compaction.note', { count: snap.compaction.count, tokens: snap.compaction.memoryTokens })} ({snap.compaction.method})
          </span>
        </div>
      )}

      {snap.preview && (
        <div className="live-section">
          <div className="live-section-head">
            <div className="live-section-title">
              <Eye size={14} /> {t('live.section.preview')}
            </div>
            <div className="live-section-actions">
              <button type="button" className="icon-btn sm" onClick={() => setPreviewNonce((n) => n + 1)} title={t('live.preview.reload')} aria-label={t('live.preview.reload')}>
                <RotateCcw size={13} />
              </button>
              {previewHref && (
                <a className="icon-btn sm" href={previewHref} target="_blank" rel="noopener noreferrer" title={t('live.preview.newTab')}>
                  <ArrowUpRight size={14} />
                </a>
              )}
            </div>
          </div>
          <div className="preview-path" title={previewPath}>
            {previewPath}
          </div>
          {isHtml && previewHref ? (
            <iframe
              key={`${previewPath}-${previewNonce}`}
              className="live-preview-frame"
              src={`${previewHref}?t=${previewNonce}`}
              title={t('live.section.preview')}
              sandbox="allow-scripts allow-forms allow-modals allow-popups"
            />
          ) : (
            <div className="live-empty-sm">{t('live.preview.waiting')}</div>
          )}
        </div>
      )}

      <div className="live-section">
        <div className="live-section-title">
          <Wrench size={14} /> {t('live.filter.tools')}
          {tools.length > 0 && <span className="count-badge">{tools.length}</span>}
        </div>
        {tools.length === 0 ? (
          <div className="live-empty-sm">{t('live.section.toolDetails')} — {t('common.none')}</div>
        ) : (
          <div className="live-tools">
            {tools.map((tool) => (
              <ToolDetailCard key={tool.callId} tool={tool} />
            ))}
          </div>
        )}
      </div>

      {snap.diffs.length > 0 && (
        <div className="live-section">
          <div className="live-section-title">
            <FileDiff size={14} /> {t('live.section.diffs')}
            <span className="count-badge">{snap.diffs.length}</span>
          </div>
          {snap.diffs.map((d, i) => (
            <details key={`${d.callId}-${i}`} className="live-diff" open={i === snap.diffs.length - 1}>
              <summary>
                <span className={cx('diff-kind', `dk-${d.kind}`)}>{t(`live.diff.${d.kind}` as I18nKey)}</span>
                <span className="diff-path">{d.path}</span>
              </summary>
              <pre className="diff-pre">
                {d.diff.split('\n').slice(0, 400).map((line, j) => (
                  <div
                    key={j}
                    className={cx(
                      'diff-line',
                      line.startsWith('+') && !line.startsWith('+++') && 'add',
                      line.startsWith('-') && !line.startsWith('---') && 'del',
                      line.startsWith('@@') && 'hunk',
                    )}
                  >
                    {line || ' '}
                  </div>
                ))}
              </pre>
            </details>
          ))}
        </div>
      )}

      <div className="live-section">
        <div className="live-section-head">
          <button type="button" className="live-section-title as-btn" onClick={() => setShowTerminal((v) => !v)} aria-expanded={showTerminal}>
            <SquareTerminal size={14} /> {t('live.section.terminal')}
            {snap.terminal.length > 0 && <span className="count-badge">{snap.terminal.length}</span>}
            {showTerminal ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>
        {showTerminal && (
          <div className="live-terminal" ref={termRef}>
            {snap.terminal.length === 0 ? (
              <div className="live-empty-sm">{t('live.terminal.empty')}</div>
            ) : (
              snap.terminal.map((line, i) => (
                <div key={i} className={cx('term-line', line.stream === 'stderr' && 'stderr')}>
                  <span className="term-ts">{eventTimestampLabel(line.ts).slice(0, 8)}</span>
                  <span className="term-text">{line.line}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <div className="live-section">
        <div className="live-section-head">
          <div className="live-section-title">
            <Clock size={14} /> {t('live.section.timeline')}
            <span className="count-badge">{snap.events.length}</span>
          </div>
          <div className="live-filters" role="tablist" aria-label={t('live.section.timeline')}>
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                role="tab"
                aria-selected={liveFilter === f.key}
                className={cx('filter-chip', liveFilter === f.key && 'active')}
                onClick={() => setLiveFilter(f.key)}
              >
                {t(f.label)}
              </button>
            ))}
          </div>
        </div>
        {filtered.length === 0 ? (
          <div className="live-empty-sm">{t('live.timeline.empty')}</div>
        ) : (
          <div className="timeline">
            {filtered.map((ev, i) => {
              const Icon = eventIcon(ev.type);
              const summary = summarizeEvent(ev);
              return (
                <div key={`${ev.seq}-${i}`} className={cx('tl-item', `tl-${ev.type}`)}>
                  <span className="tl-time">{eventTimestampLabel(ev.ts)}</span>
                  <span className={cx('tl-icon', `ic-${ev.type}`)}>
                    <Icon size={13} />
                  </span>
                  <span className="tl-type">{t(`live.ev.${ev.type}` as I18nKey)}</span>
                  <span className="tl-summary" title={summary}>
                    {summary}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function ReplayBar({ replay }: { replay: NonNullable<ReturnType<typeof useApp.getState>['replay']> }) {
  const t = useApp((s) => s.t);
  const events = useApp((s) => s.live.events);
  const exitReplay = useApp((s) => s.exitReplay);
  const setIndex = useApp((s) => s.replaySetIndex);
  const setPlaying = useApp((s) => s.replaySetPlaying);
  const setSpeed = useApp((s) => s.replaySetSpeed);
  const total = events.length;
  return (
    <div className="replay-bar">
      <div className="replay-row">
        <span className="replay-badge">
          <RotateCcw size={13} /> {t('chat.replaying')}
        </span>
        <button type="button" className="icon-btn sm" onClick={() => setIndex(0)} title={t('live.replay')} aria-label={t('live.replay')}>
          <SkipBack size={15} />
        </button>
        <button type="button" className="icon-btn sm accent" onClick={() => setPlaying(!replay.playing)} title={replay.playing ? t('live.replayPause') : t('live.replayPlay')} aria-label={replay.playing ? t('live.replayPause') : t('live.replayPlay')}>
          {replay.playing ? <Pause size={15} /> : <Play size={15} />}
        </button>
        <button type="button" className="icon-btn sm" onClick={() => setIndex(total - 1)} title={t('live.replayStep')} aria-label={t('live.replayStep')}>
          <SkipForward size={15} />
        </button>
        <input
          type="range"
          className="replay-range"
          min={0}
          max={Math.max(0, total - 1)}
          value={replay.index}
          onChange={(e) => setIndex(Number(e.target.value))}
          aria-label={t('live.section.timeline')}
        />
        <span className="replay-count">
          {replay.index + 1} / {total}
        </span>
        <select className="select select-xs" value={replay.speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label={t('live.replaySpeed')}>
          {[0.5, 1, 2, 4].map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
        <button type="button" className="btn btn-ghost btn-xs" onClick={exitReplay}>
          {t('live.replayExit')}
        </button>
      </div>
    </div>
  );
}

export function LivePanel() {
  const t = useApp((s) => s.t);
  const live = useApp((s) => s.live);
  const replay = useApp((s) => s.replay);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const liveConnected = useApp((s) => s.liveConnected);
  const rightTab = useApp((s) => s.rightTab);
  const setRightTab = useApp((s) => s.setRightTab);
  const setLiveOpen = useApp((s) => s.setLiveOpen);
  const startReplay = useApp((s) => s.startReplay);
  const replaySetIndex = useApp((s) => s.replaySetIndex);
  const replaySetPlaying = useApp((s) => s.replaySetPlaying);
  const stopRun = useApp((s) => s.stopRun);
  const stopping = useApp((s) => s.stopping);
  const activeSession = useActiveSession();

  // Pause/resume stream view: freeze the rendered snapshot while events keep buffering.
  const [paused, setPaused] = useState(false);
  const frozenRef = useRef<{ snap: LiveSnapshot; count: number } | null>(null);
  const buffered = paused && frozenRef.current ? Math.max(0, live.events.length - frozenRef.current.count) : 0;

  useEffect(() => {
    // Unpause automatically when switching sessions or replay.
    setPaused(false);
    frozenRef.current = null;
  }, [activeSessionId, replay?.active]);

  const togglePause = () => {
    if (paused) {
      frozenRef.current = null;
      setPaused(false);
    } else {
      frozenRef.current = { snap: { ...live, events: [...live.events] }, count: live.events.length };
      setPaused(true);
    }
  };

  // Replay playback timer.
  useEffect(() => {
    if (!replay?.active || !replay.playing) return;
    const max = Math.max(0, live.events.length - 1);
    const delay = Math.max(60, Math.round(420 / (replay.speed || 1)));
    const timer = window.setInterval(() => {
      const cur = useApp.getState().replay;
      if (!cur?.active) return;
      if (cur.index >= max) {
        replaySetPlaying(false);
        return;
      }
      replaySetIndex(cur.index + 1);
    }, delay);
    return () => window.clearInterval(timer);
  }, [replay?.active, replay?.playing, replay?.speed, live.events.length, replaySetIndex, replaySetPlaying]);

  const replaySnap = useMemo(() => {
    if (!replay?.active) return null;
    let snap = emptyLive();
    for (let i = 0; i <= replay.index && i < live.events.length; i++) {
      snap = applyLiveEvent(snap, live.events[i]);
    }
    return { ...snap, events: live.events.slice(0, replay.index + 1) };
  }, [replay?.active, replay?.index, live.events]);

  const displayed = replaySnap || (paused && frozenRef.current ? frozenRef.current.snap : live);
  const statusKey = (STATUS_LABEL_KEY[displayed.status.state] || 'live.status.idle') as I18nKey;

  return (
    <aside className="right-panel" aria-label={t('live.title')}>
      <div className="right-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={rightTab === 'live'} className={cx('right-tab', rightTab === 'live' && 'active')} onClick={() => setRightTab('live')}>
          <Activity size={15} /> {t('live.tab.live')}
          {live.active && <span className="live-pip" />}
        </button>
        <button type="button" role="tab" aria-selected={rightTab === 'files'} className={cx('right-tab', rightTab === 'files' && 'active')} onClick={() => setRightTab('files')}>
          <FolderOpen size={15} /> {t('live.tab.files')}
        </button>
        <button type="button" role="tab" aria-selected={rightTab === 'screen'} className={cx('right-tab', rightTab === 'screen' && 'active')} onClick={() => setRightTab('screen')}>
          <Monitor size={15} /> {t('screen.tab')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={rightTab === 'phone'}
          className={cx('right-tab', rightTab === 'phone' && 'active')}
          onClick={() => setRightTab('phone')}
        >
          <Smartphone size={15} /> {t('phone.screen.tab')}
        </button>
        <button
          type="button"
          className="right-close-mobile"
          onClick={() => setLiveOpen(false)}
          aria-label={t('common.close')}
          title={t('common.close')}
        >
          <X size={16} />
        </button>
      </div>

      {rightTab === 'screen' ? (
        <ChatScreen />
      ) : rightTab === 'phone' ? (
        <PhoneScreen />
      ) : rightTab === 'files' ? (
        <FilesPanel />
      ) : (
        <>
          <div className="live-toolbar">
            <div className="live-toolbar-left">
              <span
                className={cx('conn-dot', liveConnected ? 'on' : 'off')}
                role="img"
                aria-label={liveConnected ? t('live.connected') : t('live.disconnected')}
                title={liveConnected ? t('live.connected') : t('live.disconnected')}
              />
              <div className="live-title-text">
                <strong>{t('live.title')}</strong>
                {/* A dropped stream used to leave the last state on screen, so the
                    panel kept saying "Streaming" while nothing arrived. */}
                <small>
                  {!liveConnected ? t('live.disconnected') : t(statusKey)}
                  {displayed.lastRunStatus && !displayed.active && displayed.lastRunStatus !== 'done' ? ` · ${displayed.lastRunStatus}` : ''}
                </small>
              </div>
            </div>
            <div className="live-toolbar-actions">
              {replay?.active ? null : (
                <>
                  <button
                    type="button"
                    className={cx('icon-btn sm', paused && 'accent')}
                    onClick={togglePause}
                    title={paused ? t('live.resume') : t('live.pause')}
                    aria-label={paused ? t('live.resume') : t('live.pause')}
                    aria-pressed={paused}
                  >
                    {paused ? <Play size={14} /> : <Pause size={14} />}
                  </button>
                  <button type="button" className="icon-btn sm" onClick={startReplay} disabled={live.events.length === 0} title={t('live.replay')} aria-label={t('live.replay')}>
                    <RotateCcw size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-xs"
                    onClick={() => void stopRun()}
                    disabled={!live.active || stopping}
                    title={t('live.stopAgent')}
                  >
                    <CircleSlash size={13} /> {stopping ? t('chat.stopping') : t('live.stopAgent')}
                  </button>
                </>
              )}
            </div>
          </div>
          {paused && (
            <div className="paused-banner">
              <Pause size={13} /> {t('live.paused')} {buffered > 0 ? `(+${buffered})` : ''}
              <button type="button" className="link-btn" onClick={togglePause}>
                {t('live.resume')}
              </button>
            </div>
          )}
          {replay && <ReplayBar replay={replay} />}
          {replay && live.events.length === 0 ? (
            <div className="live-empty">{t('live.replayEmpty')}</div>
          ) : !activeSessionId ? (
            <div className="live-empty">
              <div className="live-empty-icon">
                <Activity size={26} />
              </div>
              <strong>{t('live.empty')}</strong>
              <p>{t('live.subtitle')}</p>
            </div>
          ) : (
            <LiveBody snap={displayed} isReplay={!!replay?.active} />
          )}
          <div className="live-foot">
            <span>
              {t('live.events.recorded', { count: displayed.events.length })} · {activeSession?.messageCount ?? 0}
            </span>
            <span className="live-foot-note">{t('chat.ephemeralNotice')}</span>
          </div>
        </>
      )}
    </aside>
  );
}
