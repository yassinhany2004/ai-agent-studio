import type { EventFilter, LiveEvent, PendingApproval, SessionUsage, SubAgentBatchView, SubAgentView } from '../../shared/types';

export interface LiveToolCall {
  callId: string;
  name: string;
  args: unknown;
  title: string;
  summary: string;
  kind: string;
  status: string; // running | pending_approval | ok | error | denied | cancelled
  requiresApproval: boolean;
  output?: string;
  isError?: boolean;
  durationMs?: number;
  truncated?: boolean;
  originalChars?: number;
  /** Where the user can open the picture this tool took, when it took one. */
  imageUrl?: string;
  ts: number;
  resultTs?: number;
}

export interface LiveDiff {
  callId: string;
  path: string;
  diff: string;
  kind: 'created' | 'edited' | 'deleted';
  ts: number;
  bytes?: number;
}

export interface LiveTerminalLine {
  callId: string;
  stream: string;
  line: string;
  ts: number;
}

export interface LiveSkillLoad {
  slug: string;
  name: string;
  reason: string;
  ts: number;
}

export interface LiveSnapshot {
  status: { state: string; label?: string };
  runId: string | null;
  active: boolean;
  lastRunStatus: string | null;
  runStartedAt: number | null;
  toolOrder: string[];
  tools: Record<string, LiveToolCall>;
  terminal: LiveTerminalLine[];
  diffs: LiveDiff[];
  preview: { callId?: string; path: string; ts: number } | null;
  pendingApprovals: PendingApproval[];
  skills: LiveSkillLoad[];
  compaction: { count: number; memoryTokens: number; method: string; ts: number; preview?: string } | null;
  usage: SessionUsage | null;
  budget: { level: string; threshold?: number; ratio: number; ts: number } | null;
  error: { message: string; code?: string; ts: number } | null;
  title?: { title: string; ts: number };
  /** Fan-outs started by the main agent, newest last. */
  subagents: SubAgentBatchView[];
  events: LiveEvent[];
}

export function emptyLive(): LiveSnapshot {
  return {
    status: { state: 'idle' },
    runId: null,
    active: false,
    lastRunStatus: null,
    runStartedAt: null,
    toolOrder: [],
    tools: {},
    terminal: [],
    diffs: [],
    preview: null,
    pendingApprovals: [],
    skills: [],
    compaction: null,
    usage: null,
    budget: null,
    error: null,
    subagents: [],
    events: [],
  };
}

const MAX_TERMINAL_LINES = 4000;
const MAX_EVENTS = 6000;

/**
 * Pure reducer for a single live event. Mirrors exactly what the server emitted;
 * nothing is invented. Used both for the live stream and for replaying recorded
 * session logs (where streamed deltas are absent because they are ephemeral).
 */
export function applyLiveEvent(prev: LiveSnapshot, ev: LiveEvent): LiveSnapshot {
  const d = ev.data || {};
  const next: LiveSnapshot = { ...prev };
  if (ev.type !== 'assistant_delta') {
    next.events = prev.events.length >= MAX_EVENTS ? [...prev.events.slice(-MAX_EVENTS + 1), ev] : [...prev.events, ev];
  }
  switch (ev.type) {
    case 'status':
      next.status = { state: String(d.state || 'idle'), label: d.label };
      break;
    case 'run_started':
      next.active = true;
      next.runId = d.runId || null;
      next.runStartedAt = d.startedAt || ev.ts;
      next.status = { state: 'thinking' };
      next.toolOrder = [];
      next.tools = {};
      next.terminal = [];
      next.diffs = [];
      next.pendingApprovals = [];
      next.skills = [];
      next.compaction = null;
      next.error = null;
      next.budget = null;
      next.subagents = [];
      break;
    case 'run_finished': {
      next.active = false;
      const st = String(d.status || 'done');
      next.lastRunStatus = st;
      next.pendingApprovals = [];
      next.status = {
        state:
          st === 'done' ? 'done' : st === 'budget' ? 'budget' : st === 'capped' ? 'capped' : st === 'stopped' ? 'stopped' : 'error',
      };
      if (typeof d.error === 'string' && d.error && !next.error) {
        next.error = { message: d.error, code: d.code, ts: ev.ts };
      }
      break;
    }
    case 'subagent': {
      const batchId = String(d.batchId || '');
      if (!batchId) break;
      const existing = prev.subagents.find((b) => b.batchId === batchId);
      const items = existing ? [...existing.items] : [];
      const item = d.item as SubAgentView | null;
      if (item && Number.isFinite(Number(item.index))) {
        const at = items.findIndex((i) => i.index === item.index);
        if (at >= 0) items[at] = { ...items[at], ...item };
        else items.push(item);
      }
      items.sort((a, b) => a.index - b.index);
      const batch: SubAgentBatchView = {
        batchId,
        runId: d.runId || existing?.runId,
        concurrency: Number(d.concurrency) || existing?.concurrency || items.length || 1,
        startedAt: Number(d.startedAt) || existing?.startedAt || ev.ts,
        endedAt: d.endedAt ?? existing?.endedAt,
        wallMs: d.wallMs ?? existing?.wallMs,
        sequentialMs: d.sequentialMs ?? existing?.sequentialMs,
        usage: d.usage ?? existing?.usage,
        status: (d.status as SubAgentBatchView['status']) || existing?.status || 'running',
        items,
      };
      next.subagents = [...prev.subagents.filter((b) => b.batchId !== batchId), batch].slice(-6);
      break;
    }
    case 'tool_call': {
      const callId = String(d.callId || '');
      if (!callId) break;
      const existing = prev.tools[callId];
      const tool: LiveToolCall = {
        callId,
        name: String(d.name || existing?.name || 'tool'),
        args: d.args ?? null,
        title: String(d.title || existing?.title || d.name || 'Tool'),
        summary: String(d.summary || existing?.summary || ''),
        kind: String(d.kind || existing?.kind || 'read'),
        status: String(d.status || 'running'),
        requiresApproval: !!d.requiresApproval,
        output: existing?.output,
        isError: existing?.isError,
        durationMs: existing?.durationMs,
        truncated: existing?.truncated,
        originalChars: existing?.originalChars,
        ts: existing?.ts ?? ev.ts,
        resultTs: existing?.resultTs,
      };
      next.tools = { ...prev.tools, [callId]: tool };
      next.toolOrder = prev.toolOrder.includes(callId) ? prev.toolOrder : [...prev.toolOrder, callId];
      break;
    }
    case 'tool_result': {
      const callId = String(d.callId || '');
      if (!callId) break;
      const existing = prev.tools[callId];
      const tool: LiveToolCall = existing
        ? { ...existing }
        : {
            callId,
            name: String(d.name || 'tool'),
            args: null,
            title: String(d.name || 'Tool'),
            summary: '',
            kind: 'read',
            status: 'running',
            requiresApproval: false,
            ts: ev.ts,
          };
      tool.status = d.isError ? 'error' : 'ok';
      tool.output = typeof d.output === 'string' ? d.output : '';
      tool.isError = !!d.isError;
      tool.durationMs = Number(d.durationMs) || 0;
      tool.truncated = !!d.truncated;
      tool.originalChars = d.originalChars;
      if (typeof d.imageUrl === 'string' && d.imageUrl) tool.imageUrl = d.imageUrl;
      tool.resultTs = ev.ts;
      next.tools = { ...prev.tools, [callId]: tool };
      next.toolOrder = prev.toolOrder.includes(callId) ? prev.toolOrder : [...prev.toolOrder, callId];
      break;
    }
    case 'approval_request': {
      const approval: PendingApproval = {
        approvalId: String(d.approvalId || ''),
        callId: String(d.callId || ''),
        tool: String(d.tool || ''),
        args: d.args || {},
        kind: d.kind || 'destructive',
        title: String(d.title || 'Approval required'),
        summary: String(d.summary || ''),
        details: d.details,
        diff: d.diff,
        alwaysAsk: !!d.alwaysAsk,
        canRemember: !!d.canRemember,
        sessionId: ev.sessionId,
      };
      if (!prev.pendingApprovals.some((a) => a.approvalId === approval.approvalId)) {
        next.pendingApprovals = [...prev.pendingApprovals, approval];
      }
      break;
    }
    case 'approval_resolved': {
      const approvalId = String(d.approvalId || '');
      next.pendingApprovals = prev.pendingApprovals.filter((a) => a.approvalId !== approvalId);
      const callId = String(d.callId || '');
      const tool = callId ? prev.tools[callId] : undefined;
      if (tool) {
        next.tools = {
          ...prev.tools,
          [callId]: { ...tool, status: d.approved ? 'running' : d.stopped ? 'cancelled' : 'denied' },
        };
      }
      break;
    }
    case 'terminal_output': {
      const line: LiveTerminalLine = {
        callId: String(d.callId || ''),
        stream: String(d.stream || 'stdout'),
        line: String(d.line ?? ''),
        ts: ev.ts,
      };
      const arr = prev.terminal.length >= MAX_TERMINAL_LINES ? [...prev.terminal.slice(-MAX_TERMINAL_LINES + 1), line] : [...prev.terminal, line];
      next.terminal = arr;
      break;
    }
    case 'file_diff': {
      const diff: LiveDiff = {
        callId: String(d.callId || ''),
        path: String(d.path || ''),
        diff: String(d.diff || ''),
        kind: d.deleted ? 'deleted' : d.created ? 'created' : 'edited',
        ts: ev.ts,
        bytes: typeof d.bytes === 'number' ? d.bytes : undefined,
      };
      next.diffs = [...prev.diffs, diff];
      break;
    }
    case 'preview':
      if (d.path) next.preview = { callId: d.callId, path: String(d.path), ts: ev.ts };
      break;
    case 'skills_loaded': {
      const list: LiveSkillLoad[] = Array.isArray(d.skills) ? d.skills : [];
      const merged = [...prev.skills];
      for (const s of list) {
        if (!merged.some((m) => m.slug === s.slug)) {
          merged.push({ slug: String(s.slug || ''), name: String(s.name || s.slug || ''), reason: String(s.reason || 'auto'), ts: ev.ts });
        }
      }
      next.skills = merged;
      break;
    }
    case 'compaction':
      next.compaction = {
        count: Number(d.compactedMessages) || 0,
        memoryTokens: Number(d.memoryTokensEstimate) || 0,
        method: String(d.method || 'extractive'),
        ts: ev.ts,
        preview: typeof d.summaryPreview === 'string' ? d.summaryPreview : undefined,
      };
      break;
    case 'usage':
      if (d.sessionUsage) next.usage = d.sessionUsage as SessionUsage;
      break;
    case 'budget_warning':
      next.budget = { level: String(d.level || 'warning'), threshold: d.threshold, ratio: Number(d.ratio) || 0, ts: ev.ts };
      break;
    case 'error':
      next.error = { message: String(d.message || 'Error'), code: d.code, ts: ev.ts };
      break;
    case 'title':
      next.title = { title: String(d.title || ''), ts: ev.ts };
      break;
    default:
      break;
  }
  return next;
}

export function deriveLive(events: LiveEvent[]): LiveSnapshot {
  let snap = emptyLive();
  for (const ev of events) snap = applyLiveEvent(snap, ev);
  return snap;
}

export function matchFilter(ev: LiveEvent, filter: EventFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'tools') return ev.type === 'tool_call' || ev.type === 'tool_result' || ev.type === 'approval_request' || ev.type === 'approval_resolved';
  if (filter === 'files') return ev.type === 'file_diff' || ev.type === 'preview';
  if (filter === 'terminal') return ev.type === 'terminal_output';
  return true;
}

/** Human-friendly one-line summary of an event for the timeline. */
export function summarizeEvent(ev: LiveEvent): string {
  const d = ev.data || {};
  switch (ev.type) {
    case 'status':
      return String(d.label || d.state || '');
    case 'run_started':
      return String(d.mode || '');
    case 'run_finished':
      return `${d.status || ''}${d.error ? ` — ${d.error}` : ''}`;
    case 'user_message':
      return String(d.content || '').slice(0, 120);
    case 'assistant_message':
      return String(d.content || '').trim().slice(0, 120) || `#${d.round ?? ''}`;
    case 'tool_call':
      return `${d.name || 'tool'} — ${d.summary || d.title || ''}`;
    case 'tool_result':
      return `${d.name || 'tool'} ${d.isError ? 'failed' : 'finished'} in ${d.durationMs ?? 0} ms`;
    case 'approval_request':
      return String(d.title || d.tool || 'Approval');
    case 'approval_resolved':
      return `${d.tool || ''} ${d.approved ? 'approved' : 'denied'}`;
    case 'terminal_output':
      return String(d.line || '').slice(0, 140);
    case 'file_diff':
      return `${d.created ? 'created' : d.deleted ? 'deleted' : 'edited'} ${d.path || ''}`;
    case 'preview':
      return String(d.path || '');
    case 'compaction':
      return `${d.compactedMessages ?? 0} msgs → ${d.method || ''}`;
    case 'skills_loaded':
      return (Array.isArray(d.skills) ? d.skills.map((s: any) => s.slug) : []).join(', ');
    case 'usage':
      return `${d.purpose || ''} · ${d.usage?.totalTokens ?? 0} tok`;
    case 'budget_warning':
      return `${d.level || ''} ${Math.round((Number(d.ratio) || 0) * 100)}%`;
    case 'subagent': {
      const item = d.item as SubAgentView | null;
      return item ? `${item.label} — ${item.state}` : `fan-out ${d.status || ''}`;
    }
    case 'title':
      return String(d.title || '');
    case 'persona_changed':
      return String(d.name || '');
    case 'error':
      return String(d.message || '');
    case 'assistant_delta':
      return '';
    default:
      return '';
  }
}

export function eventTimestampLabel(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export const STATUS_LABEL_KEY: Record<string, string> = {
  idle: 'live.status.idle',
  thinking: 'live.status.thinking',
  calling_tool: 'live.status.calling_tool',
  waiting_approval: 'live.status.waiting_approval',
  streaming: 'live.status.streaming',
  compacting: 'live.status.compacting',
  done: 'live.status.done',
  error: 'live.status.error',
  stopped: 'live.status.stopped',
  budget: 'live.status.budget',
};
