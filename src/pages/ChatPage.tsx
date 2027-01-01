import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Copy,
  FilePlus2,
  FileText,
  FolderOpen,
  Gamepad2,
  Globe,
  Clock,
  Hammer,
  ShieldAlert,
  Laptop,
  MoreHorizontal,
  Loader2,
  MessageSquare,
  MonitorSmartphone,
  Smartphone,
  Pencil,
  Play,
  Puzzle,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Sparkles,
  SquareTerminal,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { BrandGlyph, glyphForAvatar } from '../components/BrandGlyph';
import { NoolMark } from '../components/NoolMark';
import { useApp, useActiveSession, selectActiveSession } from '../store';
import type { I18nKey } from '../i18n';
import { ApprovalCard } from '../components/ApprovalCard';
import { SubAgentPanel } from '../components/SubAgentPanel';
import { FirstRunGate } from '../components/WelcomeScreen';
import { BrandCredit } from '../components/BrandCredit';
import { api, type DevicePublic } from '../api';
import { Composer } from '../components/Composer';
import { Markdown } from '../components/Markdown';
import { copyText, cx, formatCost, formatDuration, formatTokens } from '../lib/format';
import type { AgentMode, Attachment, LiveEventType, PersonaPublic, SkillPublic, StoredMessage, ToolCall } from '../../shared/types';
import type { LiveToolCall } from '../lib/live';

const MODES: Array<{ mode: AgentMode; icon: typeof MessageSquare; short: I18nKey; tip: I18nKey }> = [
  { mode: 'chat', icon: MessageSquare, short: 'chat.mode.chat', tip: 'chat.mode.chatTip' },
  { mode: 'plan', icon: ClipboardList, short: 'chat.mode.plan', tip: 'chat.mode.planTip' },
  { mode: 'build', icon: Hammer, short: 'chat.mode.build', tip: 'chat.mode.buildTip' },
];

function toolInfo(name: string): { icon: typeof Wrench; label: string } {
  switch (name) {
    case 'read_file':
      return { icon: FileText, label: 'Read file' };
    case 'write_file':
      return { icon: FilePlus2, label: 'Write file' };
    case 'edit_file':
      return { icon: Pencil, label: 'Edit file' };
    case 'delete_path':
      return { icon: Trash2, label: 'Delete path' };
    case 'list_files':
      return { icon: FolderOpen, label: 'List files' };
    case 'search_files':
      return { icon: Search, label: 'Search files' };
    case 'run_command':
      return { icon: SquareTerminal, label: 'Terminal' };
    case 'web_fetch':
    case 'web_search':
      return { icon: Globe, label: name === 'web_search' ? 'Web search' : 'Web fetch' };
    case 'load_skill':
    case 'read_skill_resource':
      return { icon: Puzzle, label: 'Skill' };
    case 're_inspect_app':
      return { icon: ScanSearch, label: 'Inspect package' };
    case 're_scan_app':
      return { icon: ScanSearch, label: 'Static scan' };
    case 're_decompile_app':
      return { icon: ScanSearch, label: 'Decompile app' };
    default:
      return { icon: Wrench, label: name };
  }
}

function prettyArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw || '{}');
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw || '{}';
  }
}

function CopyMessageButton({ text }: { text: string }) {
  const t = useApp((s) => s.t);
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="msg-copy"
      title={t('chat.messageActions.copy')}
      aria-label={t('chat.messageActions.copy')}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
}

function AttachmentViews({ attachments }: { attachments: Attachment[] }) {
  const t = useApp((s) => s.t);
  if (!attachments.length) return null;
  return (
    <div className="msg-attachments">
      {attachments.map((a, i) =>
        a.type === 'image' ? (
          a.dataUrl ? (
            <a key={i} href={a.dataUrl} target="_blank" rel="noopener noreferrer" className="msg-image-link" title={a.name}>
              <img src={a.dataUrl} alt={a.name} className="msg-image" loading="lazy" />
            </a>
          ) : (
            <span key={i} className="msg-att-chip">
              <Sparkles size={13} /> {a.name}
            </span>
          )
        ) : (
          <span key={i} className="msg-att-chip" title={a.text ? a.text.slice(0, 400) : a.name}>
            <FileText size={13} /> {a.name} <em>{t('chat.file')}</em>
          </span>
        ),
      )}
    </div>
  );
}

interface ToolCallViewProps {
  call: ToolCall;
  result?: StoredMessage;
  liveTool?: LiveToolCall;
  hasMessage?: boolean;
}

function ToolCallCard({ call, result, liveTool, hasMessage }: ToolCallViewProps) {
  const t = useApp((s) => s.t);
  const [open, setOpen] = useState(false);
  const info = toolInfo(call.name);
  const Icon = info.icon;
  const meta = result?.meta || {};
  let status: 'ok' | 'error' | 'denied' | 'cancelled' | 'limited' | 'running' | 'pending' = 'running';
  if (result) {
    status = meta.limited
      ? 'limited'
      : meta.cancelled
        ? 'cancelled'
        : meta.denied
          ? 'denied'
          : meta.isError
            ? 'error'
            : 'ok';
  } else if (liveTool) {
    if (liveTool.status === 'pending_approval') status = 'pending';
    else if (liveTool.status === 'denied') status = 'denied';
    else if (liveTool.status === 'cancelled') status = 'cancelled';
    else if (liveTool.status === 'error') status = 'error';
    else if (liveTool.status === 'ok') status = 'ok';
    else status = 'running';
  } else if (!hasMessage) {
    status = 'cancelled';
  }
  const subtitle = liveTool?.summary || liveTool?.title || '';
  const output = result ? result.content : liveTool?.output || '';
  const durationMs = (meta.durationMs as number | undefined) ?? liveTool?.durationMs;
  const argsText = useMemo(() => prettyArgs(call.arguments), [call.arguments]);
  const outputDisplay = output.length > 9000 ? `${output.slice(0, 9000)}\n…` : output;
  // A tool that took a picture says where it is; the card shows the picture
  // itself, so the user sees what the agent was aiming at without opening a link.
  const shot = String((meta.imageUrl as string | undefined) || liveTool?.imageUrl || '');

  const statusNode =
    status === 'ok' ? (
      <span className="tool-status ok">
        <CheckCircle2 size={14} /> {durationMs !== undefined ? formatDuration(durationMs) : t('common.done')}
      </span>
    ) : status === 'error' ? (
      <span className="tool-status err">
        <XCircle size={14} /> {t('message.failed')}
      </span>
    ) : status === 'denied' ? (
      <span className="tool-status err">
        <XCircle size={14} /> {t('message.denied')}
      </span>
    ) : status === 'limited' ? (
      <span className="tool-status warn">
        <AlertTriangle size={14} /> {t('message.limited')}
      </span>
    ) : status === 'cancelled' ? (
      <span className="tool-status muted">
        <XCircle size={14} /> {t('message.cancelled')}
      </span>
    ) : status === 'pending' ? (
      <span className="tool-status warn">
        <AlertTriangle size={14} /> {t('message.awaiting')}
      </span>
    ) : (
      <span className="tool-status run">
        <Loader2 size={14} className="spin" /> {t('message.running')}
      </span>
    );

  return (
    <div className={cx('tool-card', 'sk-tool-call', `tool-${status}`, open && 'open')}>
      <button type="button" className="tool-card-head sk-tool-call__head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="tool-caret">{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</span>
        <span className={cx('tool-icon', `kind-${liveTool?.kind || 'read'}`)}>
          <Icon size={15} />
        </span>
        <span className="tool-title-wrap">
          <span className="tool-name sk-tool-call__name">{liveTool?.title || info.label}</span>
          <span className="tool-raw-name">{call.name}</span>
          {subtitle && <span className="tool-sub">{subtitle}</span>}
        </span>
        {statusNode}
      </button>
      {open && (
        <div className="tool-card-body">
          <div className="tool-section-label">{t('message.args')}</div>
          <pre className="tool-args">{argsText.length > 6000 ? `${argsText.slice(0, 6000)}\n…` : argsText}</pre>
          {shot ? (
            <a className="tool-shot" href={shot} target="_blank" rel="noreferrer">
              <img src={shot} alt={liveTool?.title || call.name} loading="lazy" />
            </a>
          ) : null}
          {output ? (
            <>
              <div className="tool-section-label">{t('message.output')}</div>
              <pre className={cx('tool-output', (meta.isError as boolean) && 'is-error')} dir="auto">
                {outputDisplay || '(no output)'}
              </pre>
              {meta.truncated && (
                <div className="tool-truncated-note">
                  {t('message.truncated', { from: meta.originalChars ?? '?', to: output.length })}
                </div>
              )}
            </>
          ) : status === 'running' ? (
            <div className="tool-running-note">
              <Loader2 size={14} className="spin" /> {t('message.running')}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function TypingBubble({ label }: { label: string }) {
  const t = useApp((s) => s.t);
  return (
    <div className="msg-row assistant">
      <div className="msg-avatar assistant-avatar">
        <Sparkles size={16} />
      </div>
      <div className="msg-body">
        <div className="msg-author">{t('chat.assistant')}</div>
        <div className="typing-bubble sk-msg__bubble">
          <span className="typing-dots">
            <span />
            <span />
            <span />
          </span>
          <span>{label}</span>
        </div>
      </div>
    </div>
  );
}

function UserBubble({ message }: { message: StoredMessage }) {
  const t = useApp((s) => s.t);
  return (
    <div className="msg-row user">
      <div className="msg-body">
        <div className="msg-author">
          <span>{t('chat.you')}</span>
          <CopyMessageButton text={message.content || ''} />
        </div>
        <div className="user-bubble sk-msg__bubble">
          <AttachmentViews attachments={message.attachments || []} />
          {message.content && <div className="user-text" dir="auto">{message.content}</div>}
        </div>
      </div>
    </div>
  );
}

function AssistantMessageView({
  message,
  toolResults,
  liveTools,
  liveOrder,
}: {
  message: StoredMessage;
  toolResults: Map<string, StoredMessage>;
  liveTools: Record<string, LiveToolCall>;
  liveOrder: string[];
}) {
  const t = useApp((s) => s.t);
  const calls = message.toolCalls || [];
  return (
    <div className="msg-row assistant">
      <div className="msg-avatar assistant-avatar">
        <Sparkles size={16} />
      </div>
      <div className="msg-body">
        <div className="msg-author">
          <span>{t('chat.assistant')}</span>
          {message.content && <CopyMessageButton text={message.content} />}
          {message.usage && (
            <span className="msg-usage" title={message.usage.estimated ? 'estimated' : 'reported'}>
              {formatTokens(message.usage.totalTokens)} {t('common.tokens')}
              {message.usage.cost > 0 ? ` · ${formatCost(message.usage.cost)}` : ''}
            </span>
          )}
        </div>
        {message.content && (
          <div className="assistant-bubble sk-msg__bubble">
            <Markdown content={message.content} />
          </div>
        )}
        {calls.length > 0 && (
          <div className="tool-list">
            {calls.map((c) => (
              <ToolCallCard
                key={c.id}
                call={c}
                result={toolResults.get(c.id)}
                liveTool={liveTools[c.id]}
                hasMessage={liveOrder.includes(c.id) || !!toolResults.get(c.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}


/** Shows where tools run for this session and lets the user switch to a paired device. */
function DeviceMenu() {
  const t = useApp((s) => s.t);
  const activeSession = useActiveSession();
  const updateSession = useApp((s) => s.updateSession);
  const pushToast = useApp((s) => s.pushToast);
  const liveActive = useApp((s) => s.live.active);
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<DevicePublic[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const [linking, setLinking] = useState(false);

  const deviceLabel = () => {
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent || '';
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone';
    if (/Mac/i.test(ua)) return 'Mac';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Linux/i.test(ua)) return 'Linux';
    return 'This device';
  };

  // One tap: this client registers itself against the account and the chat is
  // pointed at it. The key it keeps means the next visit needs no tap at all.
  const linkSelf = async () => {
    if (!activeSession) return;
    const key = window.localStorage.getItem('aias-device-key') || '';
    if (!key) {
      // This browser has never registered a device. Do not invent one here: a
      // row with no worker behind it is a target that can only fail. Show what
      // the account actually has, or say how to add one.
      if (!devices.length) {
        pushToast('error', t('chat.noDevices'));
        return;
      }
      setOpen(true);
      return;
    }
    setLinking(true);
    try {
      const res = await api.linkDeviceSelf({
        key,
        name: deviceLabel(),
        platform: typeof navigator === 'undefined' ? '' : navigator.platform,
        kind: 'computer',
      });
      window.localStorage.setItem('aias-device-key', res.key);
      await updateSession({ deviceId: res.deviceId });
      pushToast('success', t('chat.deviceLinked', { name: res.name }));
      setOpen(false);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setLinking(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await api.listDevices();
        if (alive) setDevices(res.devices);
      } catch {
        /* ignore */
      }
    };
    void load();
    const id = window.setInterval(load, 8000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  // A device this browser linked before is chosen as soon as a chat opens with
  // no target, so a known device never asks again.
  useEffect(() => {
    if (!activeSession || activeSession.deviceId) return;
    const key = window.localStorage.getItem('aias-device-key');
    if (!key) return;
    let alive = true;
    void (async () => {
      try {
        const res = await api.linkDeviceSelf({ key });
        if (!alive) return;
        window.localStorage.setItem('aias-device-key', res.key);
        await updateSession({ deviceId: res.deviceId });
      } catch {
        /* the button stays there to do it by hand */
      }
    })();
    return () => {
      alive = false;
    };
  }, [activeSession?.id, activeSession?.deviceId]);

  const current = devices.find((d) => d.id === activeSession?.deviceId) || null;
  const panic = async () => {
    if (!current) return;
    try {
      await api.panicDevice(current.id);
      pushToast('success', t('devices.panicked'));
      setDevices((list) => list.map((d) => (d.id === current.id ? { ...d, inputEnabled: false } : d)));
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };
  const choose = async (deviceId: string | null) => {
    setOpen(false);
    if (!activeSession) return;
    try {
      await updateSession({ deviceId });
      const picked = devices.find((d) => d.id === deviceId);
      pushToast('success', picked ? t('chat.deviceSet', { name: picked.name }) : t('chat.targetServer'));
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  return (
    <div className="persona-menu" ref={ref}>
      {!current && (
        <button
          type="button"
          className="control-btn device-btn link-self-btn"
          onClick={() => void linkSelf()}
          disabled={!activeSession || linking || liveActive}
          title={t('chat.linkThisDeviceHint')}
        >
          <MonitorSmartphone size={15} />
          <span className="control-label">{linking ? t('chat.linkingDevice') : t('chat.linkThisDevice')}</span>
        </button>
      )}
      <button
        type="button"
        className={cx('control-btn device-btn', current && 'on-device')}
        onClick={() => setOpen((v) => !v)}
        disabled={!activeSession || liveActive}
        title={t('chat.targetMenu')}
        aria-expanded={open}
      >
        {current?.kind === 'phone' ? <Smartphone size={15} /> : <Laptop size={15} />}
        <span className="control-label">{current ? current.name : t('chat.targetServer')}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="menu-pop persona-pop" role="menu">
          <div className="menu-heading">{t('chat.targetMenu')}</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!current}
            className={cx('menu-item persona-item', !current && 'selected')}
            onClick={() => void choose(null)}
          >
            <span className="device-dot online" aria-hidden />
            <span className="menu-item-label">{t('chat.targetServer')}</span>
          </button>
          {devices.map((d) => (
            <button
              key={d.id}
              type="button"
              role="menuitemradio"
              aria-checked={current?.id === d.id}
              className={cx('menu-item persona-item', current?.id === d.id && 'selected')}
              onClick={() => void choose(d.id)}
            >
              <span className={cx('device-dot', d.online && 'online')} aria-hidden />
              <span className="menu-item-label">
                {d.kind === 'phone' ? <Smartphone size={13} /> : <Laptop size={13} />} {d.name}
                {d.kind === 'phone' && <span className="device-sub"> · {t('settings.devices.kindPhone')}</span>}
                {!d.online && <span className="device-sub"> · {t('chat.deviceOffline')}</span>}
              </span>
            </button>
          ))}
          {devices.length === 0 && <p className="menu-empty">{t('chat.noDevices')}</p>}
          {current?.inputEnabled && (
            <button type="button" className="menu-item device-panic" onClick={() => void panic()}>
              <ShieldAlert size={14} /> <span className="menu-item-label">{t('chat.panic')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}


/** The agent's own schedules for this chat: what it will do, and when, with cancel. */
function ScheduleMenu() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const activeSession = useActiveSession();
  const pushToast = useApp((s) => s.pushToast);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Array<{ id: string; prompt: string; kind: 'once' | 'cadence'; nextFireAt: number; intervalMinutes: number; status: string }>>([]);
  const ref = useRef<HTMLDivElement>(null);

  const load = async () => {
    if (!activeSession) return;
    try {
      const res = await api.listSchedules(activeSession.id);
      setRows(res.schedules);
    } catch {
      /* signed out or offline */
    }
  };

  useEffect(() => {
    void load();
    const id = window.setInterval(load, 15000);
    return () => window.clearInterval(id);
  }, [activeSession?.id]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const cancel = async (id: string) => {
    if (!activeSession) return;
    try {
      await api.cancelSchedule(activeSession.id, id);
      pushToast('success', t('chat.scheduleCancelled'));
      await load();
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const activeCount = rows.filter((r) => r.status === 'active').length;
  if (!activeSession) return null;

  return (
    <div className="persona-menu" ref={ref}>
      <button
        type="button"
        className={cx('control-btn schedule-btn', activeCount > 0 && 'has-schedules')}
        onClick={() => setOpen((v) => !v)}
        title={t('chat.schedules')}
        aria-expanded={open}
      >
        <Clock size={15} />
        <span className="control-label">{t('chat.schedules')}</span>
        {activeCount > 0 && <span className="schedule-count">{activeCount}</span>}
      </button>
      {open && (
        <div className="menu-pop persona-pop schedule-pop" role="menu">
          <div className="menu-heading">{t('chat.schedules')}</div>
          {rows.length === 0 && <p className="menu-empty">{t('chat.schedulesEmpty')}</p>}
          {rows.map((r) => (
            <div key={r.id} className="schedule-row">
              <div className="schedule-meta">
                <span className="schedule-when">
                  {r.kind === 'cadence' ? t('chat.scheduleEvery', { min: String(r.intervalMinutes) }) : t('chat.scheduleOnce')}
                  {' · '}
                  {r.status === 'active'
                    ? t('chat.scheduleNext', { when: new Date(r.nextFireAt).toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) })
                    : r.status === 'done'
                      ? t('chat.scheduleDone')
                      : t('chat.scheduleCancelledState')}
                </span>
                <span className="schedule-prompt">{r.prompt.slice(0, 140)}</span>
              </div>
              {r.status === 'active' && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void cancel(r.id)}>
                  {t('chat.scheduleCancel')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PersonaMenu() {
  const t = useApp((s) => s.t);
  const personas = useApp((s) => s.personas);
  const activeSession = useActiveSession();
  const draftPersonaId = useApp((s) => s.draftPersonaId);
  const setDraftPersonaId = useApp((s) => s.setDraftPersonaId);
  const updateSession = useApp((s) => s.updateSession);
  const pushToast = useApp((s) => s.pushToast);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const personaId = activeSession?.personaId || draftPersonaId || personas[0]?.id || '';
  const current = personas.find((p) => p.id === personaId);
  const disabled = useApp((s) => s.live.active);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const choose = async (p: PersonaPublic) => {
    setOpen(false);
    if (activeSession) {
      if (p.id === activeSession.personaId) return;
      await updateSession({ personaId: p.id });
      pushToast('success', t('chat.personaSwitched', { name: p.name }));
    } else {
      setDraftPersonaId(p.id);
    }
  };

  return (
    <div className="persona-menu" ref={ref}>
      <button
        type="button"
        className="control-btn persona-btn"
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title={disabled ? t('chat.activeRun') : t('chat.personaMenu')}
        aria-expanded={open}
      >
        <span className="persona-avatar">
          <BrandGlyph name={glyphForAvatar(current?.avatar)} size={16} />
        </span>
        <span className="control-label">{current?.name || t('chat.persona')}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="menu-pop persona-pop" role="menu">
          <div className="menu-heading">{t('chat.personaMenu')}</div>
          {personas.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === personaId}
              className={cx('menu-item persona-item', p.id === personaId && 'selected')}
              onClick={() => void choose(p)}
            >
              <span className="persona-avatar sm"><BrandGlyph name={glyphForAvatar(p.avatar)} size={14} /></span>
              <span className="persona-item-text">
                <strong>{p.name}</strong>
                <small>{p.description}</small>
              </span>
              {p.id === personaId && <Check size={15} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ChatHeader() {
  const t = useApp((s) => s.t);
  const activeSession = useActiveSession();
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const draftModel = useApp((s) => s.draftModel);
  const newChatMode = useApp((s) => s.newChatMode);
  const updateSession = useApp((s) => s.updateSession);
  const setNewChatMode = useApp((s) => s.setNewChatMode);
  const setModelPickerOpen = useApp((s) => s.setModelPickerOpen);
  const setSessionSettingsOpen = useApp((s) => s.setSessionSettingsOpen);
  const liveActive = useApp((s) => s.live.active);

  const mode: AgentMode = activeSession?.mode || newChatMode;
  const providerId = activeSession ? activeSession.providerId : draftModel?.providerId;
  const modelId = activeSession ? activeSession.modelId : draftModel?.modelId;
  const model = models.find((m) => m.providerId === providerId && m.modelId === modelId);
  const provider = providers.find((p) => p.id === providerId);
  const usage = activeSession?.usage;
  const ratio = usage && usage.budget > 0 ? usage.tokensUsed / usage.budget : 0;
  const pct = Math.min(100, Math.round(ratio * 100));

  const changeMode = async (next: AgentMode) => {
    if (liveActive || next === mode) return;
    if (activeSession) await updateSession({ mode: next });
    else setNewChatMode(next);
  };

  const currentMode = MODES.find((m) => m.mode === mode) || MODES[0];

  return (
    <div className="chat-head">
      <NoolMark size={26} animated={liveActive} className="chat-head-mark" />
      <div className="mode-switch" role="group" aria-label={t('common.mode')}>
        {MODES.map((m) => {
          const Icon = m.icon;
          return (
            <button
              key={m.mode}
              type="button"
              className={cx('mode-btn', mode === m.mode && 'active', `mode-${m.mode}`)}
              onClick={() => void changeMode(m.mode)}
              disabled={liveActive}
              title={t(m.tip)}
              aria-pressed={mode === m.mode}
            >
              <Icon size={15} />
              <span>{t(m.short)}</span>
            </button>
          );
        })}
      </div>
      <span className="mode-hint" title={t(currentMode.tip)}>
        {t(currentMode.tip)}
      </span>
      <button
        type="button"
        className={cx('control-btn model-btn', !model && 'needs-model')}
        onClick={() => setModelPickerOpen(true)}
        disabled={liveActive}
        title={`${t('chat.pickModel')}${model ? ` — ${model.modelId}` : ''}`}
      >
        <Sparkles size={15} />
        <span className="control-label">{model ? model.displayName || model.modelId : t('chat.noModelSelected')}</span>
        {provider && <span className="control-sub hide-mobile-sm">{provider.name}</span>}
        <ChevronDown size={14} />
      </button>
      <div className="chat-head-spacer" />
      <details className="chat-more">
        <summary
          className="control-btn chat-more-btn"
          title={t('chat.sessionSettings')}
          aria-label={t('chat.sessionSettings')}
        >
          <MoreHorizontal size={18} />
        </summary>
        <div className="chat-more-sheet">
          <PersonaMenu />
          <DeviceMenu />
          <ScheduleMenu />
          {activeSession && (
            <>
          <button
            type="button"
            className={cx('budget-ring', pct >= 80 && pct < 100 && 'warn', pct >= 100 && 'danger')}
            style={{ ['--ring-pct' as any]: `${pct * 3.6}deg`, ['--ring-pct-pct' as any]: `${pct}%` }}
            title={
              usage
                ? `${t('chat.budgetLabel')}: ${t('chat.budgetUsed', { used: formatTokens(usage.tokensUsed), budget: formatTokens(usage.budget) })}${usage.cost > 0 ? ` · ${t('common.cost')}: ${formatCost(usage.cost)}` : ''}`
                : t('chat.budgetLabel')
            }
            onClick={() => setSessionSettingsOpen(true)}
            aria-label={t('chat.sessionSettings')}
          >
            <span>{t('chat.budgetLabel')} · {pct}%</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setSessionSettingsOpen(true)}
            title={t('chat.sessionSettings')}
            aria-label={t('chat.sessionSettings')}
          >
            <SlidersHorizontal size={17} />
            <span className="chat-more-label">{t('chat.sessionSettings')}</span>
          </button>
            </>
          )}
        </div>
      </details>
    </div>
  );
}

function ChatEmptyState() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const openSettings = useApp((s) => s.openSettings);
  const setView = useApp((s) => s.setView);
  const sendMessage = useApp((s) => s.sendMessage);
  const setDraftPersonaId = useApp((s) => s.setDraftPersonaId);
  const personas = useApp((s) => s.personas);
  const newChat = useApp((s) => s.newChat);
  const reing = /builtin-reverse-engineer-${lang}/;

  const suggestions: Array<{ key: 'chat.suggestion.re1' | 'chat.suggestion.re2' | 'chat.suggestion.re3' | 'chat.suggestion.re4'; icon: typeof Sparkles }> = [
    { key: 'chat.suggestion.re1', icon: ScanSearch },
    { key: 'chat.suggestion.re2', icon: Sparkles },
    { key: 'chat.suggestion.re3', icon: ClipboardList },
    { key: 'chat.suggestion.re4', icon: FileText },
  ];

  return (
    <div className="chat-empty">
      <div className="hero-stage">
        <div className="hero-copy">
          <div className="hero-kicker">
            <Sparkles size={13} />
            {lang === 'ar' ? 'مساحة عمل ذكية محلية' : 'Local-first AI workspace'}
          </div>
          <h1 className="hero-title">{t('chat.emptyTitle')}</h1>
          <p className="hero-sub">{t('chat.emptySubtitle')}</p>
          <BrandCredit className="hero-credit" />
        </div>
      </div>

      {providers.length === 0 || models.length === 0 ? (
        <div className="onboarding-card">
          <div className="onboarding-head">
            <div className="onboarding-icon">
              <AlertCircle size={20} />
            </div>
            <div>
              <strong>{t('chat.noModelTitle')}</strong>
              <p>{t('chat.noModelBody')}</p>
            </div>
          </div>
          <ol className="onboarding-steps">
            <li>
              <span className="step-num">1</span> {t('onboarding.step1')}
            </li>
            <li>
              <span className="step-num">2</span> {t('onboarding.step2')}
            </li>
            <li>
              <span className="step-num">3</span> {t('onboarding.step3')}
            </li>
          </ol>
          <div className="onboarding-actions">
            <button type="button" className="btn btn-primary" onClick={() => openSettings('providers')}>
              {t('chat.openProviders')}
            </button>
            <button type="button" className="btn btn-outline" onClick={() => setView('re')}>
              <ScanSearch size={16} /> {t('onboarding.reLab')}
            </button>
          </div>
        </div>
      ) : (
        <div className="suggestion-grid">
          {suggestions.map(({ key, icon: Icon }) => (
            <button
              key={key}
              type="button"
              className="suggestion-card"
              onClick={async () => {
                if (key === 'chat.suggestion.re1') {
                  const rePersona = personas.find((p) => reing.test(p.id));
                  if (rePersona) setDraftPersonaId(rePersona.id);
                }
                const el = document.querySelector<HTMLElement>('.chat-scroll');
                void el;
                await sendMessage(t(key), []);
              }}
            >
              <span className="suggestion-icon">
                <Icon size={17} />
              </span>
              <span>{t(key)}</span>
            </button>
          ))}
        </div>
      )}

      {providers.length > 0 && models.length > 0 && (
        <div className="hero-links">
          <button type="button" className="link-btn" onClick={() => void newChat({ mode: 'chat' })}>
            <MessageSquare size={14} /> {t('chat.mode.chat')} — {t('chat.mode.chatTip')}
          </button>
          <button type="button" className="link-btn" onClick={() => setView('games')}>
            <Gamepad2 size={14} /> {t('games.kicker')}
          </button>
          <button type="button" className="link-btn" onClick={() => setView('pilot')}>
            <MonitorSmartphone size={14} /> {t('pilot.kicker')}
          </button>
        </div>
      )}
    </div>
  );
}

export function ChatPage() {
  const t = useApp((s) => s.t);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const activeSession = useActiveSession();
  const messages = useApp((s) => s.messages);
  const messagesLoading = useApp((s) => s.messagesLoading);
  const live = useApp((s) => s.live);
  const streamingText = useApp((s) => s.streamingText);
  const setView = useApp((s) => s.setView);
  const setLiveOpen = useApp((s) => s.setLiveOpen);
  const liveOpen = useApp((s) => s.liveOpen);
  const skills = useApp((s) => s.skills);
  const persona = useApp((s) => s.personas.find((p) => p.id === activeSession?.personaId));

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  // Tool results indexed by call id; tool rows are rendered inside assistant tool call cards.
  const { toolResults, consumedToolIds } = useMemo(() => {
    const map = new Map<string, StoredMessage>();
    const consumed = new Set<number>();
    for (const m of messages) {
      if (m.role === 'tool' && m.toolCallId) {
        map.set(m.toolCallId, m);
        consumed.add(m.id);
      }
    }
    return { toolResults: map, consumedToolIds: consumed };
  }, [messages]);

  const orphanToolMessages = useMemo(() => {
    const referenced = new Set<string>();
    for (const m of messages) {
      if (m.role === 'assistant' && m.toolCalls) for (const c of m.toolCalls) referenced.add(c.id);
    }
    return messages.filter((m) => m.role === 'tool' && !referenced.has(m.toolCallId || ''));
  }, [messages]);

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    stickRef.current = near;
    setAtBottom(near);
  };

  useEffect(() => {
    stickRef.current = true;
    setAtBottom(true);
    const timer = window.setTimeout(() => scrollToBottom(false), 30);
    return () => window.clearTimeout(timer);
  }, [activeSessionId]);

  useEffect(() => {
    if (stickRef.current) scrollToBottom(false);
  }, [messages, streamingText, live.active, live.status.state]);

  const running = live.active;
  const waitingApproval = live.pendingApprovals.length > 0 || live.status.state === 'waiting_approval';
  const statusLabel = running
    ? live.status.state === 'waiting_approval'
      ? t('chat.waitingApproval')
      : live.status.state === 'calling_tool'
        ? t('chat.callingTool')
        : live.status.state === 'compacting'
          ? t('chat.compacting')
          : live.status.state === 'streaming'
            ? t('chat.streaming')
            : live.status.state === 'retrying'
              ? t('chat.retrying', { s: String(live.status.label || '') })
              : t('chat.thinking')
    : '';

  const usage = activeSession?.usage;
  const ratio = usage && usage.budget > 0 ? usage.tokensUsed / usage.budget : 0;
  const loadedSkills = live.skills.map((s) => s.slug);
  const skillNames = live.skills.map((s) => `/${s.slug}`).join(', ');
  const showTyping = running && !streamingText;

  return (
    <div className="chat-page">
      <ChatHeader />

      {(live.skills.length > 0 || (activeSession && activeSession.compactedCount > 0)) && (
        <div className="chat-subbar">
          {live.skills.length > 0 && (
            <span className="subbar-chip accent" title={t('chat.skillsLoaded', { names: skillNames })}>
              <Puzzle size={13} />
              {live.skills.map((s) => (
                <span key={s.slug} className="skill-chip-slug" title={t(`live.skills.reason.${s.reason}` as I18nKey)}>
                  /{s.slug}
                </span>
              ))}
            </span>
          )}
          {activeSession && activeSession.compactedCount > 0 && (
            <span className="subbar-chip" title={activeSession.memory.slice(0, 800)}>
              <Sparkles size={13} /> {t('chat.memoryActive', { count: activeSession.compactedCount })}
            </span>
          )}
        </div>
      )}

      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {!activeSessionId ? (
          <FirstRunGate>
            <ChatEmptyState />
          </FirstRunGate>
        ) : messages.length === 0 && messagesLoading ? (
          <div className="messages skeleton-messages" aria-label={t('common.loading')}>
            <div className="skeleton sk-bubble user" />
            <div className="skeleton sk-bubble assistant" />
            <div className="skeleton sk-bubble assistant short" />
          </div>
        ) : messages.length === 0 && !running ? (
          <div className="conversation-empty">
            <div className="conversation-empty-icon">
              <Sparkles size={22} />
            </div>
            <h2>{t('chat.emptyTitle')}</h2>
            <p>{t('chat.emptySubtitle')}</p>
            <div className="conversation-empty-chips">
              {(['chat.suggestion.re1', 'chat.suggestion.re2', 'chat.suggestion.re3'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  className="chip-btn"
                  onClick={() => {
                    useApp.getState().setDraft(t(key));
                    const ta = document.querySelector<HTMLTextAreaElement>('.composer-input');
                    ta?.focus();
                  }}
                >
                  {t(key)}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="messages" role="log" aria-live="polite">
            {messages.map((m) => {
              if (m.role === 'user') return <UserBubble key={m.id} message={m} />;
              if (m.role === 'assistant')
                return (
                  <AssistantMessageView
                    key={m.id}
                    message={m}
                    toolResults={toolResults}
                    liveTools={live.tools}
                    liveOrder={live.toolOrder}
                  />
                );
              if (m.role === 'tool' && !orphanToolMessages.some((o) => o.id === m.id)) return null;
              return null;
            })}

            {orphanToolMessages.map((m) => {
              const callId = m.toolCallId || '';
              return (
                <div key={m.id} className="tool-orphan">
                  <ToolCallCard
                    call={{ id: callId, name: m.name || 'tool', arguments: '{}' }}
                    result={m}
                    liveTool={live.tools[callId]}
                    hasMessage
                  />
                </div>
              );
            })}

            {streamingText && running && (
              <div className="msg-row assistant streaming">
                <div className="msg-avatar assistant-avatar">
                  <Sparkles size={16} />
                </div>
                <div className="msg-body">
                  <div className="msg-author">
                    <span>{t('chat.assistant')}</span>
                    <span className="streaming-label">
                      <span className="status-dot" /> {t('chat.streaming')}
                    </span>
                  </div>
                  <div className="assistant-bubble streaming-bubble sk-msg__bubble">
                    <Markdown content={streamingText} />
                    <span className="stream-cursor" aria-hidden />
                  </div>
                </div>
              </div>
            )}

            {showTyping && <TypingBubble label={statusLabel || t('chat.thinking')} />}

            {live.error && !running && (
              <div className="live-error-card" role="alert">
                <AlertCircle size={18} />
                <div>
                  <strong>{t('common.error')}</strong>
                  <p>{live.error.message}</p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {!atBottom && activeSessionId && messages.length > 0 && (
        <button type="button" className="scroll-bottom-btn" onClick={() => scrollToBottom(true)} aria-label={t('chat.scrollToBottom')}>
          ↓
        </button>
      )}

      {ratio >= 0.8 && usage && (
        <div className={cx('budget-banner', ratio >= 1 ? 'exceeded' : 'warning')} role="status">
          <AlertTriangle size={15} />
          <span>
            {ratio >= 1
              ? t('chat.budgetExceeded', { used: formatTokens(usage.tokensUsed), budget: formatTokens(usage.budget) })
              : t('chat.budgetAlmost', { percent: Math.round(ratio * 100) })}
          </span>
          <button type="button" className="link-btn" onClick={() => useApp.getState().setSessionSettingsOpen(true)}>
            {t('chat.sessionSettings')}
          </button>
        </div>
      )}

      {live.subagents.length ? <SubAgentPanel batches={live.subagents} /> : null}

      {live.pendingApprovals.map((a) => (
        <div key={a.approvalId} className="approval-dock">
          <ApprovalCard approval={a} />
        </div>
      ))}

      <UsageCapNotice />

      <FreeTierNotice />

      {!activeSessionId || activeSession ? (
        <Composer />
      ) : null}

      {activeSessionId && !liveOpen && (
        <button
          type="button"
          className="mobile-live-fab"
          onClick={() => {
            setLiveOpen(true);
            setView('chat');
          }}
          aria-label={t('chat.viewLive')}
        >
          <Play size={15} /> {t('top.live')}
          {running && <span className="live-pip" />}
        </button>
      )}

      {skillNames && loadedSkills.length > 0 && (
        <span className="sr-only">
          {t('chat.skillsLoaded', { names: skillNames })}
          {persona ? ` — ${persona.name}` : ''}
        </span>
      )}
    </div>
  );
}

/**
 * The account's daily allowance, when it is reached: what was used, what the cap
 * is, and when it comes back. It stays on screen while the account is stopped,
 * so a refused send is explained instead of looking like a silent failure.
 */
function UsageCapNotice() {
  const cap = useApp((s) => s.usageCap);
  const lang = useApp((s) => s.lang);
  const t = useApp((s) => s.t);
  if (!cap) return null;
  const fmt = (n: number) => n.toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-US');
  const money = (n: number) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  const when = cap.resetAt
    ? new Date(cap.resetAt).toLocaleString(lang === 'ar' ? 'ar-EG' : 'en-GB', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '';
  const parts: string[] = [];
  if (cap.tokensLimit > 0) parts.push(t('cap.tokens', { used: fmt(cap.tokensUsed), limit: fmt(cap.tokensLimit) }));
  if (cap.costLimit > 0) parts.push(t('cap.cost', { used: money(cap.costUsed), limit: money(cap.costLimit) }));
  return (
    <div className="local-status is-cap" role="status" aria-live="polite">
      <span className="local-status-label">{t('cap.title')}</span>
      <span>{parts.join(lang === 'ar' ? ' · ' : ' · ')}</span>
      {when && <span className="local-status-note">{t('cap.resets', { when })}</span>}
      <span className="local-status-note">{t('cap.blocked')} {t('cap.askAdmin')}</span>
    </div>
  );
}

/** Shown when the free endpoint forced a trimmed request. */
function FreeTierNotice() {
  const notice = useApp((s) => s.freeNotice);
  const t = useApp((s) => s.t);
  const setState = useApp.setState;
  if (!notice) return null;
  return (
    <div className="local-status is-note" role="status">
      <span className="local-status-label">{notice}</span>
      <button type="button" className="link-btn" onClick={() => setState({ freeNotice: null })}>
        {t('common.close')}
      </button>
    </div>
  );
}
