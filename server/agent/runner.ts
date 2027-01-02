import crypto from 'node:crypto';
import type { AppConfig } from '../config';
import { extractLeakedToolCalls, splitStreamSafe, stripTitleArtifacts } from './leakedToolCalls';
import { MODEL_OUTPUT_CAP } from '../config';
import type { ModelRow, ProviderRow, StudioDB } from '../db';
import type { EventBus } from '../events';
import type { Vault } from '../crypto';
import type { ProviderService } from '../providers/service';
import { ProviderError, errorCodeToMessages } from '../providers/errors';
import { FREE_TIER_PER_ACCOUNT_DAILY, FREE_TIER_SERVER_CEILING, FREE_TIER_SHARED_DAILY, consumeFreeTierReply, isFreeTierProvider } from '../freeTier';
import { consumeStudioFreeReply, isStudioFreeProvider, studioFreeLimits, studioFreeStatus } from '../studioFree';
import type { ChatResult, ProviderChatRequest, ToolDefinition } from '../providers/types';
import type { SkillEngine } from '../skills/engine';
import { buildAgentContext, getAllowedSkills, resolveLanguage, type LoadedSkillInfo } from './context';
import { agentMemoryFor, writeRunMemory } from '../agents/memory';
import { agentBudgetFor, budgetMessage } from '../agents/budget';
import {
  COMPACTION_SYSTEM_PROMPT,
  buildCompactionPrompt,
  finalizeMemory,
  planCompaction,
  summarizeMessagesExtractively,
} from './compaction';
import type { ToolRegistry } from '../tools';
import { optimizeToolOutput } from '../tools/output';
import { ToolError, type ToolPreview, type ToolRuntime } from '../tools/types';
import type {
  AgentMode,
  ChatMessage,
  LiveEventType,
  PendingApproval,
  PermissionLevel,
  PersonaPublic,
  SessionPublic,
  StoredMessage,
  TokenUsage,
  ToolCall,
  ToolKind,
  ToolPermissions,
} from '../../shared/types';
import { DEFAULT_TOOL_PERMISSIONS } from '../../shared/types';
import { computeUsage, estimatePromptTokens, estimateTokens, mergeUsage } from '../../shared/tokens';
import { usageCapMessage, type UsageCapService, type UsageCapStatus } from '../usage/caps';

export type RunStatus = 'done' | 'stopped' | 'error' | 'budget' | 'capped';

export interface ApprovalDecision {
  approved: boolean;
  remember?: boolean;
}

export interface RunOptions {
  language?: 'en' | 'ar';
  /**
   * The conversation as the browser holds it, already decrypted there. Locked
   * chats pass this because the server cannot read what it stored; the run
   * treats it as the transcript and never touches the sealed rows.
   */
  history?: ChatMessage[];
  /** Sealed session: replies are streamed to the client, which stores them sealed. */
  locked?: boolean;
  /**
   * Set when this run is one worker of a fan-out started by the SubAgents layer.
   * The run is otherwise a normal run: same loop, same tools, same event stream.
   */
  subAgent?: SubAgentRunSpec;
  /**
   * Set when this run is one step of an autonomous run. The agent is working
   * without the user watching, so tools that reach another person or spend
   * money still stop and ask, whatever the account's auto-approve switch says.
   */
  autonomy?: boolean;
}

/** What a sub-agent run is told about its slice of the parent's task. */
export interface SubAgentRunSpec {
  batchId: string;
  index: number;
  total: number;
  label: string;
  task: string;
  /** Tool names this worker may call. Empty means the whole set for its mode. */
  allowTools?: string[];
}

interface PendingEntry {
  approval: PendingApproval;
  resolve: (decision: ApprovalDecision) => void;
}

interface ActiveRun {
  runId: string;
  sessionId: string;
  controller: AbortController;
  stopReason: 'user' | 'budget' | 'cap' | null;
  pending: Map<string, PendingEntry>;
  startedAt: number;
  options: RunOptions;
  /**
   * Pictures the tools of the current round took. They ride on the very next
   * model message and are dropped after it: an old screenshot is a stale map of
   * a screen that has moved on, and it would cost tokens on every later turn.
   */
  pendingImages: PendingToolImage[];
}

/** One picture waiting for the next model message, with where it came from. */
interface PendingToolImage {
  callId: string;
  tool: string;
  alt: string;
  dataUrl: string;
}

import type { McpService } from '../mcp/service';
import type { PluginService } from '../plugins/service';

import { digestArgs, type ActionLog } from '../agents/actions';

export interface AgentRunnerDeps {
  db: StudioDB;
  bus: EventBus;
  providers: ProviderService;
  skills: SkillEngine;
  tools: ToolRegistry;
  /** The durable action trail: what ran, who approved it, how it ended. */
  actions?: ActionLog;
  vault: Vault;
  config: AppConfig;
  mcp?: McpService;
  plugins?: PluginService;
  browser?: unknown;
  schedules?: unknown;
  /** Per-account daily caps; when present, a run cannot start or continue past them. */
  caps?: UsageCapService;
  /** Devices: used only to target a chat at the account's single device. */
  devices?: { soleDevice(ownerId: string): Promise<string | null> };
  /**
   * The product's own source. Used at the start of a run to put a copy in the
   * owner's workspace, because the deployment's disk is wiped by every deploy.
   */
  self?: {
    seedWorkspace(workspaceDir: string): Promise<{ seeded: boolean; dir: string; files: number; head: string }>;
  };
  /** Who owns this deployment, the same answer the self tools use. */
  isOwner?: (ownerId: string | null) => Promise<boolean>;
}

/**
 * The free endpoint (Pollinations Classic) rejects any request whose prompt plus
 * tool schemas exceeds 16,000 characters, which a full agent context blows past
 * on the first message. Detect it and send a trimmed request instead of letting
 * every run fail with a provider error the user cannot act on.
 */
const FREE_TIER_CHAR_LIMIT = 16000;
const FREE_TIER_MARGIN = 700;

/**
 * Tool names that reach another person or spend money. In an autonomous run
 * these always pause for an approval, because nobody is watching the chat.
 * Deliberately broad: a false positive costs one tap, a false negative sends
 * something the user never saw.
 */
const RISKY_TOOL_NAME =
  /(^|[^a-z])(send|mail|email|sms|message|dm|post|tweet|publish|pay|payment|purchase|buy|order|book|checkout|transfer|invite|share|delete|remove|destroy|drop)([^a-z]|$)/i;

function trimForFreeTier(
  system: string,
  messages: { role: string; content: unknown }[],
  tools: unknown[],
): { system: string; messages: any[]; trimmed: boolean; dropped: number } {
  const budget = FREE_TIER_CHAR_LIMIT - FREE_TIER_MARGIN;
  const toolsChars = JSON.stringify(tools || []).length;
  const shortSystem = [
    'You are a concise assistant. Answer in the user language.',
    'Tool use is unavailable on the free tier: never claim to have read files, run commands or changed anything.',
    'If the request needs tools, say plainly that the free tier cannot run tools and that a provider key unlocks them.',
  ].join(' ');
  // Keep the persona but drop the long rule book and tool catalogue.
  const head = system.slice(0, 900);
  let sys = head.length < system.length ? `${shortSystem}\n\n${head}` : shortSystem;
  if (sys.length > 1600) sys = shortSystem;

  const used = () => sys.length + JSON.stringify(messages).length;
  let kept = messages.slice();
  let dropped = 0;
  while (kept.length > 1 && used() + toolsChars > budget) {
    kept.shift();
    dropped += 1;
  }
  // Last resort: cut the oldest remaining body.
  if (used() > budget && kept.length) {
    const last = kept[kept.length - 1];
    const room = Math.max(200, budget - sys.length - 200);
    if (typeof last.content === 'string' && last.content.length > room) {
      last.content = last.content.slice(0, room);
    }
  }
  return { system: sys, messages: kept, trimmed: true, dropped };
}

/** One batch of tool rounds. Reaching it no longer ends the turn (see below). */
const MAX_TOOL_ROUNDS = 20;
/**
 * A turn keeps going past its first batch: the budget rolls over and the run
 * carries on with the same conversation. This is the ceiling on how far one
 * unattended turn may go, not a place to stop and ask the user for a word.
 */
const MAX_ROUND_BATCHES = 5;
const HARD_MAX_TOOL_ROUNDS = MAX_TOOL_ROUNDS * MAX_ROUND_BATCHES;
/** How long a run waits for the source copy before starting without it. */
const SEED_TIMEOUT_MS = 25_000;
// Shown when the agent repeats an identical tool call three times in a turn.
const LOOP_GUARD_NOTE =
  'The agent repeated the same call three times without changing anything, so this turn was stopped. '
  + 'كرر الوكيل نفس الأمر ثلاث مرات دون تغيير، فأوقفت الدور. اطلب منه خطوة مختلفة أو وضّح له ما تريده.';
const MAX_TOOL_OUTPUT_MODEL_CHARS = 7000;
/**
 * A screenshot rides to the model as base64, so its size is the size of the
 * request. Providers refuse or bill hard for a huge one, and a picture that
 * would fail the whole call is worse than no picture at all: past this many
 * characters the runner leaves the image out and says so in the text.
 */
const MAX_TOOL_IMAGE_CHARS = 3_500_000;
/**
 * The checker a bounded tool asks after each of its own steps. It is a judge,
 * not a planner: one question, one picture, a yes or a no.
 */
const PILOT_CHECK_SYSTEM = [
  'You check one step of a computer-use task from a screenshot of the screen.',
  'Answer in exactly this form: YES or NO on the first line, then one short sentence saying what you actually see.',
  'Say YES only if the screenshot shows the thing that was expected. If the screen is unchanged, blank, or shows something else, say NO.',
  'Do not guess and do not explain at length.',
].join(' ');

/** How many pictures one turn hands over; a round that took ten shots needs the last few. */
const MAX_TOOL_IMAGES_PER_MESSAGE = 3;

/**
 * The message that puts what a tool saw in front of the model.
 *
 * It is a user turn because that is the only turn every provider carries image
 * parts on, and it lands after the tool results it belongs to, so the model
 * reads the output first and then looks at the picture.
 */
function toolImageMessage(images: PendingToolImage[]): ChatMessage | null {
  if (!images.length) return null;
  const sized = images.filter((img) => img.dataUrl.length <= MAX_TOOL_IMAGE_CHARS);
  const usable = sized.slice(-MAX_TOOL_IMAGES_PER_MESSAGE);
  const dropped = images.length - usable.length;
  if (!usable.length) {
    return {
      role: 'user',
      content:
        'The tool results above took a picture, but it was too large to send to the model. '
        + 'Take the screenshot again at a smaller size, or read the text output instead.',
    };
  }
  const lines = usable.map((img, i) => `- Picture ${i + 1}: from ${img.tool}, ${img.alt}.`);
  const content = [
    'The tool results above came with pictures of the screen as it is right now. Look at them before your next step:',
    ...lines,
    'Coordinates you pass to the device tools are real screen pixels, the same pixels these pictures are made of.',
    dropped > 0
      ? `${dropped} older picture${dropped === 1 ? ' was' : 's were'} left out of this message to keep the request small.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    role: 'user',
    content,
    attachments: usable.map((img, i) => {
      const mime = /^data:([^;,]+)/.exec(img.dataUrl)?.[1] || 'image/png';
      return {
        type: 'image' as const,
        name: `${img.tool}-${i + 1}.png`,
        mime,
        size: Math.round((img.dataUrl.length * 3) / 4),
        dataUrl: img.dataUrl,
      };
    }),
  };
}
const MAX_TOOL_OUTPUT_LIVE_CHARS = 12_000;

class RunnerError extends Error {
  readonly code: string;
  constructor(message: string, code = 'RUNNER_ERROR') {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }
}

function parseOverride(raw: string | undefined): Record<string, string> {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Narrows a run's tool set to the names a sub-agent slice was given. An empty or
 * missing allow-list means "everything this mode offers", which is what a normal
 * (non-sub-agent) run always gets.
 */
function scopeTools<T extends { name: string }>(tools: T[], allow: string[] | undefined): T[] {
  const wanted = (allow || []).map((n) => String(n || '').trim()).filter(Boolean);
  if (!wanted.length) return tools;
  const set = new Set(wanted);
  return tools.filter((t) => set.has(t.name));
}

/**
 * The instructions a sub-agent run gets on top of the normal system prompt. It
 * says what the worker owns, that it cannot ask anything mid-run, and which
 * tools it may use - so the answer comes back as a result, not a conversation.
 */
function subAgentPreamble(spec: SubAgentRunSpec, toolNames: string[]): string {
  const tools = toolNames.length ? toolNames.join(', ') : '(no tools - answer from what you already have)';
  return [
    '## Sub-agent role (this run)',
    `You are sub-agent ${spec.index + 1} of ${spec.total}, working one slice of a task a main agent split up.`, 
    `Your slice: ${spec.task.trim()}`,
    '',
    'Rules for this run:',
    '- Answer with the result itself: findings, the answer, numbers, names, sources, file paths. No preamble, no restating the task.',
    '- You cannot ask the main agent anything mid-run. If something is missing, take the most reasonable assumption, state it in one line, and continue.',
    `- Use only these tools: ${tools}. Anything else is out of scope.`,
    '- Other sub-agents are working the other slices at the same time. Never speak for them and do not redo their part.',
    '- Be brief. The main agent has to merge your answer with the others.',
  ].join('\n');
}

/** Truncates very large string values in tool args before they are written to the event log. */
export function sanitizeArgsForEvent(args: Record<string, any>, maxString = 2500): Record<string, any> {  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (typeof value === 'string') {
      out[key] = value.length > maxString ? `${value.slice(0, maxString)}… [${value.length} chars total]` : value;
    } else if (value && typeof value === 'object') {
      try {
        const json = JSON.stringify(value);
        out[key] = json.length > maxString ? `${json.slice(0, maxString)}…` : value;
      } catch {
        out[key] = '[unserializable]';
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

function cleanGeneratedTitle(raw: string): string {
  let t = stripTitleArtifacts(String(raw || ''))
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0) || '';
  t = t.replace(/^(title|chat title|عنوان)\s*[:：-]\s*/i, '');
  t = t.replace(/^[#>*\-\s]+/, '').replace(/^["'`«»“”]+|["'`«»“”]+$/g, '');
  t = t.replace(/[.!?。،؛;:]+$/g, '').replace(/\s+/g, ' ').trim();
  if (t.length > 64) {
    const cut = t.slice(0, 64);
    const lastSpace = cut.lastIndexOf(' ');
    t = `${(lastSpace > 30 ? cut.slice(0, lastSpace) : cut).trim()}…`;
  }
  return t;
}

export function fallbackTitle(source: string): string {
  // Fallback titles are cut straight from the user's message, so they used to
  // keep bracketed tags the model wrote ([G], [thinking]…). Strip them here too.
  const clean = stripTitleArtifacts(String(source || ''))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[#>*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'New chat';
  if (clean.length <= 48) return clean;
  const cut = clean.slice(0, 48);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 24 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

export class AgentRunner {
  private readonly deps: AgentRunnerDeps;
  private readonly active = new Map<string, ActiveRun>();

  constructor(deps: AgentRunnerDeps) {
    this.deps = deps;
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  activeCount(): number {
    return this.active.size;
  }

  /** What the admin panel shows for "running now", without exposing run internals. */
  activeRuns(): { sessionId: string; runId: string; startedAt: number }[] {
    return [...this.active.values()].map((run) => ({
      sessionId: run.sessionId,
      runId: run.runId,
      startedAt: run.startedAt,
    }));
  }

  async getPendingApprovals(sessionId: string): Promise<PendingApproval[]> {
    const run = this.active.get(sessionId);
    if (!run) return [];
    return [...run.pending.values()].map((p) => p.approval);
  }

  async startRun(sessionId: string, options: RunOptions = {}): Promise<{ runId: string }> {
    if (this.active.has(sessionId)) throw new RunnerError('A run is already active for this session.', 'RUN_ACTIVE');
    if (!await this.deps.db.getSession(sessionId)) throw new RunnerError('Session not found.', 'SESSION_NOT_FOUND');
    const run: ActiveRun = {
      runId: `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      sessionId,
      controller: new AbortController(),
      stopReason: null,
      pending: new Map(),
      startedAt: Date.now(),
      options,
      pendingImages: [],
    };
    this.active.set(sessionId, run);
    void this.execute(run).catch((err) => {
      // Last-resort safety net: execute() handles its own errors, but never leave a
      // rejected run stuck in the active map.
      try {
        this.deps.bus.emit(sessionId, 'error', { runId: run.runId, code: 'INTERNAL', message: String((err as Error)?.message || err) });
        this.deps.bus.emit(sessionId, 'run_finished', { runId: run.runId, status: 'error', durationMs: Date.now() - run.startedAt });
      } catch {
        /* ignore */
      }
      this.active.delete(sessionId);
    });
    return { runId: run.runId };
  }

  stop(sessionId: string): boolean {
    const run = this.active.get(sessionId);
    if (!run) return false;
    run.stopReason = 'user';
    run.controller.abort();
    for (const [, entry] of run.pending) entry.resolve({ approved: false });
    run.pending.clear();
    // Watchdog: a provider that ignores the abort (or a socket that never closes)
    // must not leave the session "running" forever - the next message would be
    // refused with RUN_ACTIVE and the UI would sit in the streaming state.
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const live = this.active.get(sessionId);
      if (!live || live.runId !== run.runId) {
        clearInterval(timer);
        return;
      }
      if (Date.now() - startedAt < 5_000) return;
      clearInterval(timer);
      this.active.delete(sessionId);
      try {
        this.deps.bus.emit(sessionId, 'run_finished', {
          runId: run.runId,
          status: 'stopped',
          error: undefined,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, estimated: true },
          durationMs: Date.now() - run.startedAt,
          forced: true,
        });
      } catch {
        /* ignore */
      }
    }, 1_000);
    timer.unref?.();
    return true;
  }

  resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): boolean {
    const run = this.active.get(sessionId);
    if (!run) return false;
    const entry = run.pending.get(approvalId);
    if (!entry) return false;
    run.pending.delete(approvalId);
    entry.resolve({ approved: !!decision.approved, remember: !!decision.remember });
    return true;
  }

  shutdown(): void {
    for (const sessionId of [...this.active.keys()]) this.stop(sessionId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async emit(run: ActiveRun, type: LiveEventType, data: Record<string, any>): Promise<void> {
    try {
      // A sealed run's events carry plaintext, so they are broadcast to the open
      // tab and never written to the events table.
      await this.deps.bus.emit(run.sessionId, type, { runId: run.runId, ...data }, { ephemeral: run.options.locked === true });
    } catch {
      /* the session may have been deleted mid-run; events are best-effort */
    }
  }

  private async emitStatus(run: ActiveRun, state: string, extra: Record<string, any> = {}): Promise<void> {
    await this.emit(run, 'status', { state, ...extra });
  }

  private async buildSettings(overrideLang?: 'en' | 'ar'): Promise<{ userName: string; language: 'en' | 'ar' }> {
    const raw = overrideLang || await this.deps.db.getSetting('language');
    return {
      userName: (await this.deps.db.getSetting('user_name') || 'User').trim() || 'User',
      language: raw === 'ar' ? 'ar' : 'en',
    };
  }

  private async getWebSearchKey(): Promise<string> {
    try {
      const enc = await this.deps.db.getSetting('web_search_key_enc');
      return enc ? this.deps.vault.decrypt(enc) : '';
    } catch {
      return '';
    }
  }

  private async resolveRunModel(session: SessionPublic, persona: PersonaPublic | null): Promise<{ provider: ProviderRow; model: ModelRow } | null> {
    const { db, providers } = this.deps;
    // A provider whose last model fetch failed is not used to start a run, so a
    // new chat never dies on a provider that is down. The flag is cleared by the
    // next successful fetch, so a provider that answers is back in rotation.
    const isDown = async (providerId: string): Promise<boolean> => {
      try {
        const row = await db.getProviderRow(providerId);
        return !!row?.models_error;
      } catch {
        return false;
      }
    };
    // A provider carries the key of the account that created it, so every
    // resolution below is scoped to this session's account. The workspace owner
    // (and a single-user install with no account on the session) keeps the wide
    // view it always had; anyone else can only reach their own providers.
    const sessionOwnerId = session.ownerId ?? null;
    const ownerRow = sessionOwnerId ? await db.getUserById(sessionOwnerId) : null;
    const ownerScope: string | null = !sessionOwnerId || ownerRow?.is_owner ? null : sessionOwnerId;
    const tryPair = async (providerId: string | null | undefined, modelId: string | null | undefined) => {
      if (!providerId || !modelId) return null;
      try {
        const resolved = await providers.resolveModelForRun(providerId, modelId, ownerScope);
        return { provider: resolved.provider, model: resolved.model };
      } catch {
        return null;
      }
    };
    const direct = await tryPair(session.providerId, session.modelId);
    if (direct && !(await isDown(direct.provider.id))) return direct;
    if (direct) {
      // The chat's own model resolves, but its provider is reported down. Swapping
      // in another model would answer in one the user did not pick, so refuse the
      // run and name the provider instead.
      throw new RunnerError(
        `المزوّد "${direct.provider.name}" متوقف عن العمل دلوقتي، فمش هنبعت الرسالة لنموذج تاني من غير علمك. اختار نموذج من مزوّد شغّال من زر النموذج، أو صلّح المزوّد من الإعدادات ← المزوّدون.\n` +
          `The provider "${direct.provider.name}" is paused or down, so this chat's model cannot run. Pick a model on a working provider from the model button, or fix that provider in Settings → Providers.`,
        'PROVIDER_DOWN',
      );
    }
    const viaPersona = await tryPair(persona?.defaultProviderId, persona?.defaultModelId);
    if (viaPersona && !(await isDown(viaPersona.provider.id))) {
      await db.updateSessionRow(session.id, { providerId: viaPersona.provider.id, modelId: viaPersona.model.model_id });
      return viaPersona;
    }
    // First model on a provider that is answering, then anything configured, so
    // a down provider never leaves the session without a model at all. The list
    // is the account's own: a session without a model must never fall back onto
    // somebody else's provider and key.
    const models = ownerScope ? await db.listModelsForOwner(ownerScope) : await db.listModels();
    for (const pass of [true, false]) {
      for (const m of models) {
        if (pass && await isDown(m.provider_id)) continue;
        const resolved = await tryPair(m.provider_id, m.model_id);
        if (resolved) {
          await db.updateSessionRow(session.id, { providerId: resolved.provider.id, modelId: resolved.model.model_id });
          return resolved;
        }
      }
    }
    return null;
  }

  /**
   * Smart routing for utility work (titles, compaction summaries): an explicitly
   * configured utility model wins; otherwise the cheapest configured "small"
   * model (mini/flash/haiku/lite/...) is used. If neither exists we fall back to
   * deterministic local heuristics instead of spending the main model's tokens.
   */
  private async resolveUtilityModel(ownerId?: string | null): Promise<{ providerId: string; modelId: string } | null> {
    const { db, providers } = this.deps;
    // Utility work runs on the same account as the chat: its own providers plus
    // the shared ones, never somebody else's row.
    const ownerRow = ownerId ? await db.getUserById(ownerId) : null;
    const ownerScope: string | null = !ownerId || ownerRow?.is_owner ? null : ownerId;
    const pid = await db.getSetting('utility_provider_id');
    const mid = await db.getSetting('utility_model_id');
    if (pid === 'off') return null;
    if (pid && mid) {
      try {
        await providers.resolveModelForRun(pid, mid, ownerScope);
        return { providerId: pid, modelId: mid };
      } catch {
        /* stored utility model is gone — fall through to auto routing */
      }
    }
    const models = ownerScope ? await db.listModelsForOwner(ownerScope) : await db.listModels();
    const pattern = /(mini|flash|haiku|small|lite|nano|tiny|\b[1-8]b\b)/i;
    const small = models.filter((m) => pattern.test(m.model_id) || pattern.test(m.display_name || ''));
    if (!small.length) return null;
    small.sort((a, b) => a.input_price + a.output_price - (b.input_price + b.output_price) || a.model_id.localeCompare(b.model_id));
    return { providerId: small[0].provider_id, modelId: small[0].model_id };
  }

  private providerErrorInfo(err: unknown): { message: string; code: string } {
    if (err instanceof ProviderError) {
      const msgs = errorCodeToMessages(err.code, err.status, err.detail);
      return { message: msgs.messageEn, code: err.code };
    }
    if (err instanceof RunnerError) return { message: err.message, code: err.code };
    return { message: (err as Error)?.message || 'Unexpected error.', code: 'INTERNAL' };
  }

  private async execute(run: ActiveRun): Promise<void> {
    const { db } = this.deps;
    const sessionId = run.sessionId;
    let status: RunStatus = 'done';
    let errorInfo: { message: string; code: string } | undefined;
    let runUsage: TokenUsage | null = null;
    const loadedSlugs = new Set<string>();

    // The owner's chats get the product's own source in their workspace at the
    // start of every run, not once at creation: the disk is wiped by each
    // deploy, so a copy made when the chat was created may be gone. Bounded, so
    // a slow clone costs a few seconds rather than the whole turn.
    if (this.deps.self) {
      const session = await db.getSession(sessionId).catch(() => null);
      const ownerId = session?.ownerId ?? null;
      const workspaceDir = session?.workspaceDir;
      const mine = this.deps.isOwner ? await this.deps.isOwner(ownerId).catch(() => false) : false;
      if (workspaceDir && mine) {
        try {
          await Promise.race([
            this.deps.self.seedWorkspace(workspaceDir),
            new Promise((resolve) => setTimeout(resolve, SEED_TIMEOUT_MS)),
          ]);
        } catch {
          /* a workspace without the copy is a smaller problem than a failed run */
        }
      }
    }
    const emittedSkillSlugs = new Set<string>();
    const warnedThresholds = new Set<number>();
    // Structure of the run for its own closing note: which tools ran, which files
    // were touched. Declared before the try on purpose: the finally block is its
    // own scope, so a const declared inside the try is not visible where the note
    // is written, and the run would fail to record anything at all.
    const runStats = { tools: new Set<string>(), files: new Set<string>(), rounds: 0, model: '' };

    try {
      await this.emit(run, 'run_started', { mode: (await db.getSession(sessionId))?.mode || 'chat', startedAt: run.startedAt });

      // Per-account daily caps, first check: before any model call. A capped
      // account does not spend another token, and the run still ends properly
      // (status, stored reason, run_finished) instead of failing halfway.
      const openingSession = await db.getSession(sessionId);
      if (this.deps.caps) {
        const cap = await this.deps.caps.check(openingSession?.ownerId ?? null);
        if (cap.capped) {
          errorInfo = { message: usageCapMessage(cap, 'en'), code: 'USAGE_CAP' };
          await this.finishCapped(run, cap);
          status = 'capped';
          return;
        }
      }

      // Per-agent daily ceiling, if its owner set one. The account cap above is
      // about the whole studio; this one is about a single agent eating the day
      // on its own, which is what an agent that wakes itself at night can do.
      const agentBudget = await agentBudgetFor(db, sessionId).catch(() => null);
      if (agentBudget?.exhausted) {
        const notice = budgetMessage(agentBudget, false);
        errorInfo = { message: notice, code: 'AGENT_BUDGET' };
        try {
          const stored = await db.addMessage({ sessionId, role: 'assistant', content: notice, meta: { budget: true } });
          await this.emit(run, 'assistant_message', { messageId: stored.id, content: notice, budget: true });
        } catch {
          /* the run stops either way */
        }
        status = 'budget';
        return;
      }

      // Loop guard: the model repeating the exact same call burns the round
      // budget and leaves the user with a wall of identical cards.
      let lastCallSig = '';
      let sameCallCount = 0;

      // Rounds are spent from a rolling budget. When a batch runs out the next
      // one is granted in place: the loop below rebuilds the context from the
      // stored conversation every round, so tool results, files and messages all
      // carry over and the model simply keeps working. The user is not asked for
      // a magic word - a run ends when the work is done, when it is blocked, or
      // when the hard ceiling or an allowance stops it.
      let roundBudget = MAX_TOOL_ROUNDS;
      let roundBatch = 1;

      // What this agent already knows, read once per run: the block is ranked and
      // capped there, so it can never crowd out the conversation it sits beside.
      const agentMemory = await agentMemoryFor(db, sessionId).catch(() => null);
      outer: for (let round = 0; round <= HARD_MAX_TOOL_ROUNDS; round++) {
        if (run.controller.signal.aborted) {
          status = run.stopReason === 'budget' ? 'budget' : 'stopped';
          break;
        }
        if (round >= roundBudget && roundBatch < MAX_ROUND_BATCHES) {
          roundBatch += 1;
          roundBudget += MAX_TOOL_ROUNDS;
          // Only the live status moves; nothing is written into the chat.
          await this.emitStatus(run, 'thinking', { round, batch: roundBatch });
        }
        let session = await db.getSession(sessionId);
        if (!session) throw new RunnerError('The session no longer exists.', 'SESSION_NOT_FOUND');
        const persona = await db.getPersona(session.personaId) ?? null;
        const resolved = await this.resolveRunModel(session, persona);
        if (!resolved) {
          throw new RunnerError(
            'No AI model is configured. Open Settings → Providers, add a provider with an API key, fetch its models, and select a model in the composer.',
            'NO_MODEL',
          );
        }
        const { provider, model } = resolved;
        runStats.rounds = round + 1;
        runStats.model = String((model as any)?.id || (model as any)?.name || '');
        // A locked chat's transcript arrives from the browser each turn; this is
        // the only copy the server holds, and it dies with the run.
        const memoryLog: StoredMessage[] = (run.options.history || []).map((m, i) => ({
          id: -(i + 1),
          sessionId,
          role: m.role,
          content: m.content || '',
          attachments: m.attachments || [],
          toolCalls: m.toolCalls,
          toolCallId: m.toolCallId,
          name: m.name,
          tokensEst: estimateTokens(m.content || ''),
          usage: null,
          meta: {},
          createdAt: Date.now(),
        }));
        let freeTierNoticeSent = false;
        const settings = await this.buildSettings(run.options.language);

        const allowToolsBase = !!model.tool_calling && session.mode !== 'chat';
        // Tools stay available for as long as the rolling budget has rounds left.
        const allowToolsThisRound = allowToolsBase && round < roundBudget;
        const mcpTools = allowToolsThisRound && this.deps.mcp ? await this.deps.mcp.toolsForOwner(session.ownerId ?? null) : [];
        // Plugin tools come from enabled plugins only; a disabled plugin
        // contributes nothing, so its tools vanish from the model's tool list.
        const pluginTools = allowToolsThisRound && this.deps.plugins ? await this.deps.plugins.toolsForOwner(session.ownerId ?? null) : [];
        const pluginCommands = this.deps.plugins ? await this.deps.plugins.commandsForOwner(session.ownerId ?? null) : [];
        const pluginPromptPacks = this.deps.plugins ? await this.deps.plugins.promptPacksForOwner(session.ownerId ?? null) : [];
        const modeTools = allowToolsThisRound ? [...this.deps.tools.forMode(session.mode), ...mcpTools, ...pluginTools] : [];
        // A sub-agent only ever sees the tools its slice was given. The same
        // filter is enforced again when a call arrives, so a model that invents
        // a tool name cannot widen its own reach.
        const scopedTools = scopeTools(modeTools, run.options.subAgent?.allowTools);
        const toolSchemas: ToolDefinition[] = allowToolsThisRound ? this.deps.tools.schemas(scopedTools) : [];

        const buildCtx = async (sess: SessionPublic) =>
          buildAgentContext({
            session: sess,
            persona,
            storedMessages: run.options.history ? memoryLog : await db.getMessages(sessionId),
            allSkills: await this.deps.skills.listSkills(),
            settings,
            mode: sess.mode,
            toolNames: scopedTools.map((t) => t.name),
            alreadyLoadedSlugs: [...loadedSlugs],
            pluginCommands,
            pluginPromptPacks,
            agentMemory: agentMemory?.text,
          });

        let context = await buildCtx(session);
        if (run.options.subAgent) {
          context = { ...context, system: `${context.system}\n\n${subAgentPreamble(run.options.subAgent, scopedTools.map((t) => t.name))}` };
        }

        // ---- Auto-compaction of older turns into the memory block ----------
        const contextWindow = Math.max(4096, model.context_window || 128_000);
        const maxTokens = Math.max(64, Math.min(model.max_tokens || 4096, model.max_output_tokens || 4096, MODEL_OUTPUT_CAP));
        const toolsTokens = toolSchemas.length ? estimateTokens(JSON.stringify(toolSchemas)) + 10 : 0;
        const systemTokens = estimateTokens(context.system) + 4;
        const conversationBudget = Math.max(1500, contextWindow - maxTokens - systemTokens - toolsTokens - 1200);
        const storedNow = run.options.locked ? memoryLog : await db.getMessages(sessionId);
        const plan = run.options.locked
          ? { shouldCompact: false, compactedCount: session.compactedCount } as ReturnType<typeof planCompaction>
          : planCompaction({ messages: storedNow, compactedCount: session.compactedCount, conversationBudget });
        if (plan.shouldCompact) {
          this.emitStatus(run, 'compacting', { from: session.compactedCount, to: plan.compactedCount });
          const oldMessages = storedNow.slice(session.compactedCount, plan.compactedCount);
          let summary = '';
          let method: 'llm' | 'extractive' = 'extractive';
          let cached = false;
          const utility = await this.resolveUtilityModel(session.ownerId);
          if (utility) {
            try {
              const res = await this.deps.providers.completeUtility({
                providerId: utility.providerId,
                modelId: utility.modelId,
                system: COMPACTION_SYSTEM_PROMPT,
                messages: [{ role: 'user', content: buildCompactionPrompt(oldMessages, session.memory) }],
                maxTokens: 700,
                temperature: 0.2,
                purpose: 'compaction',
                cache: true,
                signal: run.controller.signal,
              });
              if (res.text.trim()) {
                summary = res.text.trim();
                method = 'llm';
                cached = res.cached;
                if (!cached && (res.usage.totalTokens > 0 || res.usage.cost > 0)) {
                  await db.logUsage({ sessionId, providerId: utility.providerId, modelId: utility.modelId, purpose: 'compaction', usage: res.usage });
                  runUsage = mergeUsage(runUsage, res.usage);
                  const sessionUsage = await db.getSessionUsage(sessionId, session.tokenBudget);
                  await this.emit(run, 'usage', {
                    purpose: 'compaction',
                    providerId: utility.providerId,
                    modelId: utility.modelId,
                    usage: res.usage,
                    sessionUsage,
                    cached: false,
                  });
                }
              }
            } catch {
              summary = '';
            }
          }
          if (!summary) summary = summarizeMessagesExtractively(oldMessages, session.memory);
          const memory = finalizeMemory(summary);
          await db.updateSessionRow(sessionId, { memory, compactedCount: plan.compactedCount });
          await this.emit(run, 'compaction', {
            compactedMessages: oldMessages.length,
            compactedCount: plan.compactedCount,
            totalMessages: storedNow.length,
            method,
            cached,
            oldTokensEstimate: plan.oldTokens,
            memoryTokensEstimate: estimateTokens(memory),
            summaryPreview: memory.slice(0, 800),
          });
          // Reload state; let skills be re-selected so loaded instructions are not
          // lost when their tool results were compacted away.
          loadedSlugs.clear();
          session = await db.getSession(sessionId) ?? session;
          context = await buildCtx(session);
        }

        if (context.usedTokensEstimate + Math.min(maxTokens, 512) > contextWindow) {
          throw new RunnerError(
            'The conversation is too large for this model\'s context window even after compaction. Reduce attachment sizes, start a new chat, or switch to a model with a larger context window.',
            'CONTEXT_OVERFLOW',
          );
        }

        // ---- Progressive disclosure: record & announce newly loaded skills ---
        const newlyLoaded: LoadedSkillInfo[] = [];
        for (const ls of context.loadedSkills) {
          loadedSlugs.add(ls.skill.slug);
          if (!emittedSkillSlugs.has(ls.skill.slug)) {
            emittedSkillSlugs.add(ls.skill.slug);
            newlyLoaded.push(ls);
          }
        }
        if (newlyLoaded.length) {
          await this.emit(run, 'skills_loaded', {
            round,
            skills: newlyLoaded.map((l) => ({ slug: l.skill.slug, name: l.skill.name, reason: l.reason })),
          });
        }

        // ---- Model call ------------------------------------------------------
        void this.emitStatus(run, 'thinking', { round });
        // Free tier: trim the request to what the endpoint accepts, and say so.
        let requestSystem = context.system;
        let requestMessages = context.messages;
        let requestTools: ToolDefinition[] | undefined = toolSchemas.length ? toolSchemas : undefined;
        // Free paths: the legacy shared endpoint and the studio's own provider
        // both spend an allowance the owner is paying for. Both are counted per
        // account and per UTC day before the call, and both run trimmed with no
        // agent tools.
        const studioFree = isStudioFreeProvider(provider as any);
        if (studioFree || isFreeTierProvider(provider as any)) {
          const limits = studioFreeLimits(this.deps.config);
          let quota: { allowed: boolean; reason: 'account' | 'server' | null; used: number; limit: number };
          if (studioFree) {
            // Read on every round, not only when the picker was drawn: the owner
            // switching the option off has to stop a chat that is already open.
            const status = await studioFreeStatus(db, this.deps.config);
            if (!status.available) {
              throw new RunnerError(
                status.configured
                  ? 'The studio free option is turned off on this server. Pick another model or add your own provider key.'
                  : 'The studio free option is not configured on this server. Add your own provider key to keep going.',
                'STUDIO_FREE_UNAVAILABLE',
              );
            }
            quota = await consumeStudioFreeReply(db, session.ownerId ?? null, limits);
          } else {
            // One shared endpoint, open registration: count the reply per account
            // and per UTC day before spending the server's shared allowance.
            quota = await consumeFreeTierReply(db, session.ownerId ?? null);
          }
          if (!quota.allowed) {
            const accountCap = quota.reason === 'account';
            const code = studioFree ? 'STUDIO_FREE_CAP' : 'FREE_TIER_CAP';
            const messageAr = studioFree
              ? accountCap
                ? `النسخة المجانية من الاستوديو بتسمح بـ ${limits.perAccountDaily} رد يومياً لكل حساب، وحسابك استهلكهم. تتجدد الساعة 12 منتصف الليل UTC. أضف مفتاح مزوّد من عندك للمتابعة من غير حد.`
                : `المزوّد المجاني بتاع الاستوديو خلص النهاردة على مستوى الخادم (${quota.used} من ${limits.serverDaily} رد). يتجدد الساعة 12 منتصف الليل UTC. أضف مفتاح مزوّد من عندك.`
              : accountCap
                ? `الخطة المجانية تسمح بـ ${FREE_TIER_PER_ACCOUNT_DAILY} ردود يومياً لكل حساب، وحسابك استهلكها. تتجدد الساعة 12 منتصف الليل UTC. للنموذج الكامل أضف مفتاح مزوّد من عندك.`
                : `الخطة المجانية المشتركة خلصت النهاردة: استُهلك ${FREE_TIER_SERVER_CEILING} من ${FREE_TIER_SHARED_DAILY} رد على مستوى الخادم. تتجدد الساعة 12 منتصف الليل UTC. أضف مفتاح مزوّد من عندك.`;
            const messageEn = studioFree
              ? accountCap
                ? `The studio free option allows ${limits.perAccountDaily} replies a day per account, and this account has used them. It resets at 00:00 UTC. Add your own provider key for unlimited replies.`
                : `The studio free option is out of replies for today: ${quota.used} of its ${limits.serverDaily} daily replies are already used across this server. It resets at 00:00 UTC. Add your own provider key to keep going.`
              : accountCap
                ? `The free trial allows ${FREE_TIER_PER_ACCOUNT_DAILY} replies a day per account, and this account has used them.`
                : `The shared free trial is used up for today (${FREE_TIER_SERVER_CEILING} of ${FREE_TIER_SHARED_DAILY} replies across this server).`;
            await this.emit(run, 'notice', {
              code,
              limit: quota.limit,
              used: quota.used,
              messageAr,
              messageEn,
            });
            throw new RunnerError(messageEn, code);
          }
          const trimmed = trimForFreeTier(context.system, context.messages as any, toolSchemas);
          requestSystem = trimmed.system;
          requestMessages = trimmed.messages;
          requestTools = undefined;
          if (!freeTierNoticeSent) {
            freeTierNoticeSent = true;
            await this.emit(
              run,
              'notice',
              studioFree
                ? {
                    code: 'STUDIO_FREE_NOTICE',
                    limit: limits.perAccountDaily,
                    used: quota.used,
                    messageAr: `انت على المزوّد المجاني بتاع الاستوديو: مفتاح الاستوديو المشترك، ومن غير مفتاح من عندك. ${limits.perAccountDaily} رد يومياً لكل حساب، وأدوات الوكيل معطّلة، والسياق مختصر. للنموذج الكامل أضف مفتاح مزوّد من عندك.`,
                    messageEn: `You are on the studio free option: the studio's shared key, no key of your own. ${limits.perAccountDaily} replies a day per account, agent tools off, context trimmed. For the full experience, add your own provider key.`,
                  }
                : {
                    code: 'FREE_TIER_TRIMMED',
                    dropped: trimmed.dropped,
                    messageAr: `الخطة المجانية (تجربة): نحو ١٠٠ رد يومياً مشتركة بين كل من يستخدم هذا الخادم، وبحد أقصى ${FREE_TIER_PER_ACCOUNT_DAILY} لكل حساب، وأدوات الوكيل معطّلة، والسياق مختصر. للنموذج الكامل أضف مفتاح مزوّد من عندك.`,
                    messageEn: `Free trial: about 100 replies a day shared by everyone on this server, at most ${FREE_TIER_PER_ACCOUNT_DAILY} per account, agent tools off, context trimmed. For the full experience, add your own provider key.`,
                  },
            );
          }
        }

        // Whatever the tools of the last round saw goes on this message and
        // nowhere else: it is the picture of the state the model is deciding on.
        if (run.pendingImages.length) {
          const pictureMessage = toolImageMessage(run.pendingImages);
          run.pendingImages = [];
          if (pictureMessage) requestMessages = [...requestMessages, pictureMessage];
        }

        const request: Omit<ProviderChatRequest, 'model'> = {
          system: requestSystem,
          messages: requestMessages,
          maxTokens,
          temperature: typeof persona?.temperature === 'number' ? persona.temperature : model.temperature,
          topP: model.top_p,
          stream: true,
          tools: requestTools,
          promptCaching: true,
          signal: run.controller.signal,
        };

        let result: ChatResult;
        try {
          result = await this.callWithRateLimitRetry(run, () =>
            this.callStreaming(run, provider.id, model.model_id, request, {
              system: context.system,
              messages: context.messages,
              tools: toolSchemas,
              model,
            }),
          );
        } catch (err) {
          if ((err instanceof ProviderError && err.code === 'ABORTED') || run.controller.signal.aborted) {
            status = run.stopReason === 'budget' ? 'budget' : 'stopped';
            break;
          }
          errorInfo = this.providerErrorInfo(err);
          status = 'error';
          await this.emit(run, 'error', { code: errorInfo.code, message: errorInfo.message });
          break;
        }
        if (run.controller.signal.aborted) {
          // The stream finished just as stop() was called; do not persist a partial answer.
          status = run.stopReason === 'budget' ? 'budget' : 'stopped';
          break;
        }

        // ---- Persist assistant message --------------------------------------
        const assistantRow = run.options.locked
          ? null
          : await db.addMessage({
              sessionId,
              role: 'assistant',
              content: result.text,
              toolCalls: result.toolCalls.length ? result.toolCalls : undefined,
              tokensEst: estimateTokens(result.text),
              usage: result.usage,
              meta: { runId: run.runId, round, modelId: model.model_id },
            });
        if (run.options.locked) {
          // The browser seals this text and posts it back; the server never has a
          // plaintext copy to store.
          memoryLog.push({
            id: -(memoryLog.length + 1),
            sessionId,
            role: 'assistant',
            content: result.text,
            attachments: [],
            toolCalls: result.toolCalls.length ? result.toolCalls : undefined,
            tokensEst: estimateTokens(result.text),
            usage: result.usage ?? null,
            meta: {},
            createdAt: Date.now(),
          });
        }
        await this.emit(run, 'assistant_message', {
          messageId: assistantRow?.id ?? 0,
          content: result.text,
          toolCalls: result.toolCalls,
          usage: result.usage,
          round,
        });

        // ---- Usage logging & budget ------------------------------------------
        let budgetExceeded = false;
        if (result.usage.totalTokens > 0 || result.usage.cost > 0) {
          await db.logUsage({ sessionId, providerId: provider.id, modelId: model.model_id, purpose: 'chat', usage: result.usage });
          runUsage = mergeUsage(runUsage, result.usage);
          const sessionUsage = await db.getSessionUsage(sessionId, session.tokenBudget);
          await this.emit(run, 'usage', {
            purpose: 'chat',
            providerId: provider.id,
            modelId: model.model_id,
            usage: result.usage,
            sessionUsage,
            round,
          });
          const ratio = sessionUsage.ratio;
          let crossed: number | null = null;
          if (sessionUsage.budget > 0) {
            for (const threshold of [0.8, 0.9]) {
              if (ratio >= threshold && !warnedThresholds.has(threshold)) {
                warnedThresholds.add(threshold);
                crossed = threshold;
              }
            }
          }
          if (crossed !== null) {
            await this.emit(run, 'budget_warning', {
              level: 'warning',
              threshold: crossed,
              ratio,
              tokensUsed: sessionUsage.tokensUsed,
              budget: sessionUsage.budget,
              cost: sessionUsage.cost,
              promptTokens: sessionUsage.promptTokens,
              completionTokens: sessionUsage.completionTokens,
            });
          }
          if (sessionUsage.budget > 0 && ratio >= 1) {
            budgetExceeded = true;
            await this.emit(run, 'budget_warning', {
              level: 'exceeded',
              threshold: 1,
              ratio,
              tokensUsed: sessionUsage.tokensUsed,
              budget: sessionUsage.budget,
              cost: sessionUsage.cost,
              promptTokens: sessionUsage.promptTokens,
              completionTokens: sessionUsage.completionTokens,
            });
          }
        }

        // ---- Per-account daily caps: re-checked as the run proceeds ----------
        // The account's own spend is re-read after every model call, so a run
        // stops at the cap instead of running on with tools and more rounds.
        let capHit: UsageCapStatus | null = null;
        if (this.deps.caps) {
          const cap = await this.deps.caps.check(session.ownerId ?? null);
          if (cap.capped) capHit = cap;
        }
        if (capHit) {
          // Same graceful stop the rest of the app uses: abort the run, then end
          // it with its own status and the reason written into the chat.
          run.stopReason = 'cap';
          run.controller.abort();
          for (const call of result.toolCalls) {
            await this.recordUnprocessedToolCall(
              run,
              call,
              'Daily usage limit reached: this tool call was not executed. The limit resets at 00:00 UTC, or the admin can raise it.',
            );
          }
          errorInfo = { message: usageCapMessage(capHit, 'en'), code: 'USAGE_CAP' };
          await this.finishCapped(run, capHit);
          status = 'capped';
          break;
        }

        // ---- No tools requested → finished -----------------------------------
        if (result.toolCalls.length === 0) {
          status = budgetExceeded ? 'budget' : 'done';
          break;
        }

        // ---- Budget exceeded: keep history valid, skip execution -------------
        if (budgetExceeded) {
          for (const call of result.toolCalls) {
            await this.recordUnprocessedToolCall(run, call, 'Token budget exceeded: this tool call was not executed. Raise the budget or start a new chat.');
          }
          status = 'budget';
          break;
        }

        // ---- Tool calls cannot run in this round (chat / no tool calling / max rounds) ----
        if (!allowToolsThisRound || modeTools.length === 0) {
          const hitRoundLimit = round >= roundBudget;
          for (const call of result.toolCalls) {
            await this.recordUnprocessedToolCall(
              run,
              call,
              hitRoundLimit
                ? `This run reached its working limit (${HARD_MAX_TOOL_ROUNDS} tool rounds); this call was not executed.`
                : 'Tools are not available in this mode or for this model; this call was not executed.',
              hitRoundLimit ? { limited: 'max_rounds' } : undefined,
            );
          }
          if (hitRoundLimit) await this.recordToolLimitNotice(run);
          status = 'done';
          break;
        }

        // ---- Execute tool calls sequentially ---------------------------------
        let executed = 0;
        let stoppedEarly = false;
        for (let i = 0; i < result.toolCalls.length; i++) {
          if (run.controller.signal.aborted) {
            stoppedEarly = true;
            break;
          }
          const tc = result.toolCalls[i];
          const callSig = `${tc.name}|${tc.arguments || ''}`;
          if (callSig === lastCallSig) sameCallCount++;
          else {
            lastCallSig = callSig;
            sameCallCount = 1;
          }
          if (sameCallCount > 2) {
            for (let j = i; j < result.toolCalls.length; j++) {
              await this.recordUnprocessedToolCall(run, result.toolCalls[j], LOOP_GUARD_NOTE);
            }
            status = 'done';
            break outer;
          }
          try {
            if (run.controller.signal.aborted) {
              status = run.stopReason === 'budget' ? 'budget' : 'stopped';
              break outer;
            }
            await this.executeToolCall(run, tc, { model, loadedSlugs, emittedSkillSlugs });
            runStats.tools.add(tc.name);
            if (/write|edit|create|delete|move|copy|patch|save/i.test(tc.name)) {
              try {
                const args = JSON.parse(tc.arguments || '{}') as Record<string, any>;
                const target = args?.path || args?.file || args?.target || '';
                if (typeof target === 'string' && target) runStats.files.add(target.slice(0, 160));
              } catch {
                /* the model's own JSON: a note about it is never worth a failure */
              }
            }
          } catch (err) {
            // executeToolCall already persists normal tool failures; this is a safety net.
            await this.recordToolResult(run, tc, `Error: ${(err as Error)?.message || 'Tool execution failed unexpectedly.'}`, {
              isError: true,
            });
          }
          executed++;
        }
        if (stoppedEarly) {
          for (let i = executed; i < result.toolCalls.length; i++) {
            await this.recordUnprocessedToolCall(run, result.toolCalls[i], 'The run was stopped by the user before this tool call executed.');
          }
          status = run.stopReason === 'budget' ? 'budget' : 'stopped';
          break outer;
        }
      }

      if (status !== 'error' && status !== 'stopped' && status !== 'capped') {
        await this.maybeGenerateTitle(run);
      }
    } catch (err) {
      errorInfo = this.providerErrorInfo(err);
      status = status === 'budget' ? 'budget' : 'error';
      if (errorInfo.code !== 'INTERNAL' || errorInfo.message) {
        await this.emit(run, 'error', { code: errorInfo.code, message: errorInfo.message });
      }
    } finally {
      // A failed run is part of the conversation: store the reason as an
      // assistant message, so a reload shows what happened instead of a
      // question that looks unanswered.
      if (status === 'error' && errorInfo?.message) {
        try {
          await this.deps.db.addMessage({
            sessionId,
            role: 'assistant',
            content: errorInfo.message,
            meta: { error: true, code: errorInfo.code || 'ERROR' },
          });
        } catch {
          /* the run already failed: never mask it with a storage error */
        }
      }
      // Fail-safe: never leave a pending approval dangling if the loop exited abruptly.
      for (const [, entry] of run.pending) entry.resolve({ approved: false });
      run.pending.clear();
      this.active.delete(sessionId);
      this.emitStatus(run, status, {});
      await this.emit(run, 'run_finished', {
        status,
        error: errorInfo?.message,
        code: errorInfo?.code,
        usage: runUsage || { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0, estimated: false },
        durationMs: Date.now() - run.startedAt,
      });
      // The run's own note, so the agent's next conversation starts from what
      // this one did instead of from nothing. Bookkeeping: it never fails a run.
      try {
        await writeRunMemory(db, sessionId, {
          status,
          durationMs: Date.now() - run.startedAt,
          rounds: runStats.rounds,
          tools: [...runStats.tools],
          files: [...runStats.files],
          model: runStats.model,
        });
      } catch {
        /* memory is bookkeeping: never mask a finished run with it */
      }
    }
  }

  /**
   * End a run on the account's daily cap: announce it, write the reason into the
   * chat as the run's stored error, and let the normal closeout report it.
   */
  private async finishCapped(run: ActiveRun, cap: UsageCapStatus): Promise<void> {
    const messageAr = usageCapMessage(cap, 'ar');
    const messageEn = usageCapMessage(cap, 'en');
    await this.emit(run, 'notice', {
      code: 'USAGE_CAP',
      capped: true,
      reason: cap.reason,
      tokensUsed: cap.tokensUsed,
      tokensLimit: cap.tokensLimit,
      costUsed: cap.costUsed,
      costLimit: cap.costLimit,
      resetAt: cap.resetAt,
      day: cap.day,
      messageAr,
      messageEn,
    });
    try {
      // The stored error message says the cap was reached: a reload shows why the
      // run ended, in the same place a failed run explains itself.
      await this.deps.db.addMessage({
        sessionId: run.sessionId,
        role: 'assistant',
        content: messageAr,
        meta: { error: true, code: 'USAGE_CAP', usageCap: cap },
      });
    } catch {
      /* the chat may be gone; the event still carries the reason */
    }
    await this.emit(run, 'error', { code: 'USAGE_CAP', message: messageEn, messageAr });
  }

  private normalizeUsage(raw: ChatResult, model: ModelRow, meta: { system: string; messages: ChatMessage[]; tools?: ToolDefinition[] }): ChatResult {
    const reported = raw.reportedUsage;
    const estimated = reported?.promptTokens === undefined || reported?.completionTokens === undefined;
    const promptTokens =
      reported?.promptTokens ?? (meta.system || meta.messages.length ? estimatePromptTokens({ system: meta.system, messages: meta.messages, tools: meta.tools }) : 0);
    const completionTokens =
      reported?.completionTokens ??
      estimateTokens(raw.text) + raw.toolCalls.reduce((sum, tc) => sum + 8 + estimateTokens(tc.name) + estimateTokens(tc.arguments), 0);
    return {
      ...raw,
      usage: computeUsage({
        promptTokens,
        completionTokens,
        inputPrice: model.input_price,
        outputPrice: model.output_price,
        estimated,
      }),
    };
  }

  /**
   * Provider rate limits are temporary: retry with backoff and keep the chat in a
   * calm "retrying in Ns" state instead of showing the user a red error wall.
   * A real error only surfaces once the retries are exhausted.
   */
  private async callWithRateLimitRetry<T>(run: ActiveRun, fn: () => Promise<T>): Promise<T> {
    const maxAttempts = 4;
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const info = this.providerErrorInfo(err);
        const signal = run.controller.signal;
        if (info.code !== 'RATE_LIMIT' || attempt >= maxAttempts || signal.aborted) throw err;
        const hinted = /(?:try again in|retry after)\s*(\d+)\s*s/i.exec(String((err as any)?.message || ''));
        const base = hinted ? Number(hinted[1]) * 1000 : Math.min(30_000, 2_000 * 2 ** (attempt - 1));
        const waitMs = Math.max(1_000, Math.min(45_000, base));
        await this.emit(run, 'status', { state: 'retrying', label: String(Math.ceil(waitMs / 1000)), attempt });
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        });
        if (signal.aborted) throw err;
      }
    }
  }

  private async callStreaming(
    run: ActiveRun,
    providerId: string,
    modelId: string,
    request: Omit<ProviderChatRequest, 'model'>,
    meta: { system: string; messages: ChatMessage[]; tools: ToolDefinition[]; model: ModelRow },
  ): Promise<ChatResult> {
    const { bus, providers } = this.deps;
    const streaming = !!meta.model.streaming;
    const stream = providers.streamChat(providerId, modelId, request);
    let text = '';
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let finishReason: string | undefined;
    let buffer = '';
    const emitDelta = (delta: string) => {
      if (!delta) return;
      try {
        bus.emit(run.sessionId, 'assistant_delta', { runId: run.runId, delta }, { ephemeral: true });
      } catch {
        /* ignore */
      }
    };
    // Paint on a clock, not on a character count. The old rule flushed at 24
    // characters, so a reply arrived as a burst of about two dozen characters
    // and then a gap, which is what reads as stutter; a 60 ms window with a
    // 160-character cap keeps the text flowing without ever holding it long
    // enough to notice.
    const FLUSH_MS = 60;
    const FLUSH_CHARS = 160;
    let timer: NodeJS.Timeout | null = null;
    const stopTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const flush = () => {
      stopTimer();
      if (!buffer) return;
      // The guard still applies at flush time: a partial tag is held, never painted.
      const split = splitStreamSafe(buffer);
      if (split.safe) emitDelta(split.safe);
      buffer = split.hold;
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, FLUSH_MS);
      timer.unref?.();
    };
    try {
      for await (const chunk of stream) {
        switch (chunk.type) {
          case 'text_delta': {
            text += chunk.text;
            if (streaming) {
              buffer += chunk.text;
              if (buffer.length >= FLUSH_CHARS || buffer.includes('\n')) flush();
              else schedule();
            }
            break;
          }
          case 'tool_call_start':
            if (!calls.has(chunk.index)) calls.set(chunk.index, { id: chunk.id, name: chunk.name, arguments: '' });
            break;
          case 'tool_call_delta': {
            const existing = calls.get(chunk.index);
            if (existing) existing.arguments += chunk.argumentsDelta;
            break;
          }
          case 'tool_call_end': {
            const existing = calls.get(chunk.index);
            if (existing) {
              if (chunk.name) existing.name = chunk.name;
              if (chunk.id) existing.id = chunk.id;
              if (chunk.arguments) existing.arguments = chunk.arguments;
            } else {
              calls.set(chunk.index, { id: chunk.id, name: chunk.name, arguments: chunk.arguments });
            }
            break;
          }
          case 'usage':
            if (chunk.promptTokens !== undefined) promptTokens = chunk.promptTokens;
            if (chunk.completionTokens !== undefined) completionTokens = chunk.completionTokens;
            break;
          case 'done':
            finishReason = chunk.finishReason;
            break;
        }
      }
    } catch (err) {
      flush();
      throw err;
    }
    // Last flush, then a held tail that still looks like an opening tag is
    // dropped rather than painted: the cleaned text below is what it will say.
    flush();
    if (buffer && !/[<\uFF1C]/.test(buffer)) emitDelta(buffer);
    buffer = '';
    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c], i) => ({
        id: c.id || `call_${i}_${crypto.randomUUID().slice(0, 6)}`,
        name: c.name,
        arguments: c.arguments || '{}',
      }))
      .filter((c) => !!c.name);
    // Some models leak their tool-call protocol into the visible text. Parse it
    // here so the user gets a real tool card instead of markup in the bubble.
    const leaked = extractLeakedToolCalls(text);
    let finalText = leaked.text;
    if (leaked.unparsed.length && !leaked.calls.length) {
      // Markup we could not turn into a real call: the block is gone from the
      // text, and one plain line says why instead of leaving a silent hole.
      const notice =
        'الموديل حاول ينادي أداة بصيغة مش مدعومة، فالجزء ده اتشال. / The model tried to call a tool in a format this app cannot read, so that block was removed.';
      finalText = finalText ? `${finalText}\n\n${notice}` : notice;
    }
    if (!streaming) emitDelta(finalText);
    if (leaked.calls.length) {
      for (const call of leaked.calls) {
        toolCalls.push({
          id: `call_leak_${crypto.randomUUID().slice(0, 8)}`,
          name: call.name,
          arguments: call.arguments,
        });
      }
    }
    const raw: ChatResult = {
      text: finalText,
      toolCalls,
      usage: computeUsage({ promptTokens: 0, completionTokens: 0, estimated: true }),
      finishReason,
      reportedUsage: promptTokens !== undefined || completionTokens !== undefined ? { promptTokens, completionTokens } : undefined,
    };
    return this.normalizeUsage(raw, meta.model, meta);
  }

  private async recordToolResult(
    run: ActiveRun,
    call: ToolCall,
    modelOutput: string,
    meta: { isError?: boolean; durationMs?: number; truncated?: boolean; originalChars?: number; [key: string]: any },
    liveOutput?: string,
  ): Promise<StoredMessage | null> {
    const { db, bus } = this.deps;
    const content = modelOutput || '(no output)';
    const metaClean: Record<string, any> = { ...meta };
    delete metaClean.liveOutput;
    let row: StoredMessage | null = null;
    if (run.options.locked) {
      // A sealed chat keeps tool output in memory for this run only: it is the
      // most sensitive text the agent handles and there is nowhere safe to put it.
      bus.emit(run.sessionId, 'tool_result', {
        runId: run.runId,
        callId: call.id,
        name: call.name,
        output: (liveOutput ?? content).slice(0, MAX_TOOL_OUTPUT_LIVE_CHARS),
        isError: !!meta.isError,
        durationMs: meta.durationMs,
      }, { ephemeral: true }).catch(() => undefined);
      return null;
    }
    try {
      row = await db.addMessage({
        sessionId: run.sessionId,
        role: 'tool',
        content,
        toolCallId: call.id,
        name: call.name,
        tokensEst: estimateTokens(content),
        meta: metaClean,
      });
    } catch {
      /* session may have been deleted */
    }
    const live = liveOutput ?? content;
    const liveTruncated = live.length > MAX_TOOL_OUTPUT_LIVE_CHARS ? `${live.slice(0, MAX_TOOL_OUTPUT_LIVE_CHARS)}\n… [display truncated]` : live;
    try {
      bus.emit(run.sessionId, 'tool_result', {
        runId: run.runId,
        callId: call.id,
        name: call.name,
        output: liveTruncated,
        isError: !!meta.isError,
        durationMs: meta.durationMs ?? 0,
        truncated: !!meta.truncated,
        originalChars: meta.originalChars,
        ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
        messageId: row?.id,
      });
    } catch {
      /* ignore */
    }
    return row;
  }

  /** Is this persona running full auto (no confirmation prompts)? */
  private async fullAuto(session: SessionPublic, persona: PersonaPublic | null): Promise<boolean> {
    const perPersona = persona?.toolPermissions?.autoApprove;
    if (perPersona === true) return true;
    if (perPersona === false) return false;
    const ownerId = session.ownerId || null;
    const raw = ownerId ? await this.deps.db.getUserSetting(ownerId, 'auto_approve_tools') : await this.deps.db.getSetting('auto_approve_tools');
    return raw !== 'false';
  }

  /**
   * The hard ceiling, and the only case where a round limit is spoken about at
   * all: the run used every batch it had without finishing. There is no
   * "say continue" here - the work is either done or it stopped for a reason,
   * and this note states the reason.
   */
  private async recordToolLimitNotice(run: ActiveRun): Promise<void> {
    const ar = `وصل التشغيل إلى حده الأقصى (${HARD_MAX_TOOL_ROUNDS} جولة أدوات) قبل أن يكتمل. كل ما تم إنجازه محفوظ.`;
    const en = `This run reached its working limit (${HARD_MAX_TOOL_ROUNDS} tool rounds) before finishing. Everything done so far is saved.`;
    const lang = String(run.options?.language || '').toLowerCase().startsWith('en') ? en : ar;
    try {
      await this.deps.db.addMessage({
        sessionId: run.sessionId,
        role: 'assistant',
        content: lang,
        meta: { limited: 'max_rounds' },
      });
    } catch {
      /* the chat may be gone; the tool card still explains itself */
    }
    try {
      this.deps.bus.emit(run.sessionId, 'assistant_delta', { runId: run.runId, delta: `\n\n${lang}` }, { ephemeral: true });
    } catch {
      /* best effort */
    }
  }

  private async recordUnprocessedToolCall(run: ActiveRun, tc: ToolCall, reason: string, extra?: Record<string, any>): Promise<void> {
    const call: ToolCall = { ...tc, id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}` };
    let args: Record<string, any> = {};
    try {
      const parsed = JSON.parse(call.arguments || '{}');
      args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    } catch {
      args = {};
    }
    try {
      await this.deps.bus.emit(run.sessionId, 'tool_call', {
        runId: run.runId,
        callId: call.id,
        name: call.name,
        args: sanitizeArgsForEvent(args),
        title: call.name,
        summary: reason,
        kind: 'read',
        status: 'cancelled',
        requiresApproval: false,
      });
    } catch {
      /* ignore */
    }
    await this.recordToolResult(run, call, `Error: ${reason}`, { isError: true, cancelled: true, durationMs: 0, ...(extra || {}) });
  }

  private async executeToolCall(
    run: ActiveRun,
    tc: ToolCall,
    state: { model: ModelRow; loadedSlugs: Set<string>; emittedSkillSlugs: Set<string> },
  ): Promise<void> {
    const { db, bus, tools, skills, config } = this.deps;
    const sessionId = run.sessionId;
    const call: ToolCall = { ...tc, id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}` };
    const started = Date.now();
    const session = await db.getSession(sessionId);
    if (!session) throw new RunnerError('The session no longer exists.', 'SESSION_NOT_FOUND');
    const persona = await db.getPersona(session.personaId) ?? null;

    // 1. Parse arguments.
    const rawArgs = (call.arguments || '').trim() || '{}';
    let args: Record<string, any>;
    try {
      const parsed = JSON.parse(rawArgs);
      args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
    } catch (err) {
      try {
        bus.emit(sessionId, 'tool_call', {
          runId: run.runId,
          callId: call.id,
          name: call.name,
          args: null,
          rawArgs: rawArgs.slice(0, 2000),
          title: call.name,
          summary: 'Invalid tool arguments (not valid JSON).',
          kind: 'read',
          status: 'error',
          requiresApproval: false,
        });
      } catch {
        /* ignore */
      }
      await this.recordToolResult(
        run,
        call,
        `Error: tool arguments were not valid JSON (${(err as Error).message}). Provide a valid JSON object matching the tool schema.`,
        { isError: true, durationMs: Date.now() - started, validation: true },
      );
      return;
    }
    const safeArgs = sanitizeArgsForEvent(args);

    // 2. Resolve tool availability.
    let tool = tools.byName.get(call.name);
    if (!tool && this.deps.mcp && call.name.startsWith('mcp__')) {
      // MCP tools are attached per owner at run time, so resolve them here too.
      tool = (await this.deps.mcp.toolsForOwner(session.ownerId ?? null)).find((t) => t.name === call.name);
    }
    if (!tool && this.deps.plugins && call.name.startsWith('plugin__')) {
      // Same for plugin tools: resolved against what is enabled right now, so a
      // plugin disabled mid-run stops answering.
      tool = (await this.deps.plugins.toolsForOwner(session.ownerId ?? null)).find((t) => t.name === call.name);
    }
    // A sub-agent may only call the tools its slice was given, whatever the
    // model decided to write in the call.
    const sliceAllow = run.options.subAgent?.allowTools || [];
    if (tool && sliceAllow.length && !sliceAllow.includes(tool.name)) {
      try {
        bus.emit(sessionId, 'tool_call', {
          runId: run.runId,
          callId: call.id,
          name: call.name,
          args: safeArgs,
          title: call.name,
          summary: 'Not in this sub-agent\'s tool set.',
          kind: 'read',
          status: 'denied',
          requiresApproval: false,
        });
      } catch {
        /* ignore */
      }
      await this.recordToolResult(run, call, `Error: tool "${call.name}" is not part of this sub-agent's slice. Available: ${sliceAllow.join(', ')}.`, {
        isError: true,
        durationMs: Date.now() - started,
      });
      return;
    }
    if (!tool) {
      const available = tools.forMode(session.mode).map((t) => t.name).join(', ') || '(none)';
      try {
        bus.emit(sessionId, 'tool_call', {
          runId: run.runId,
          callId: call.id,
          name: call.name,
          args: safeArgs,
          title: call.name,
          summary: 'Unknown tool.',
          kind: 'read',
          status: 'error',
          requiresApproval: false,
        });
      } catch {
        /* ignore */
      }
      await this.recordToolResult(run, call, `Error: unknown tool "${call.name}". Tools available now: ${available}.`, {
        isError: true,
        durationMs: Date.now() - started,
      });
      return;
    }
    if (!tool.modes.includes(session.mode as AgentMode)) {
      try {
        bus.emit(sessionId, 'tool_call', {
          runId: run.runId,
          callId: call.id,
          name: call.name,
          args: safeArgs,
          title: call.name,
          summary: `Tool not available in ${session.mode} mode.`,
          kind: tool.kind,
          status: 'denied',
          requiresApproval: false,
        });
      } catch {
        /* ignore */
      }
      const hint =
        session.mode === 'plan'
          ? ' You are in Plan mode (read-only). Present a plan instead; the user can switch to Build mode to execute changes.'
          : session.mode === 'chat'
            ? ' Chat mode has no tools. Ask the user to switch to Plan or Build mode.'
            : '';
      await this.recordToolResult(run, call, `Error: tool "${call.name}" is not available in ${session.mode} mode.${hint}`, {
        isError: true,
        durationMs: Date.now() - started,
      });
      return;
    }

    // 3. Tool runtime.
    const allSkills = await skills.listSkills();
    const allowed = getAllowedSkills(persona, allSkills);
    const runtime: ToolRuntime = {
      sessionId,
      runId: run.runId,
      callId: call.id,
      ownerId: session.ownerId ?? null,
      workspaceDir: session.workspaceDir,
      // The chat's own choice wins. Otherwise, an account with exactly one device
      // gets it, so the first tool call in a new chat runs instead of asking.
      deviceId: session.deviceId
        ?? (session.ownerId && this.deps.devices ? await this.deps.devices.soleDevice(session.ownerId) : null),
      dataDir: config.dataDir,
      signal: run.controller.signal,
      emit: (type, data) => {
        try {
          bus.emit(sessionId, type, { runId: run.runId, ...data, callId: data.callId ?? call.id });
        } catch {
          /* ignore */
        }
      },
      allowedSkillSlugs: allowed.map((s) => s.slug),
      browser: this.deps.browser,
      schedules: this.deps.schedules,
      webSearchKey: await this.getWebSearchKey(),
      // A bounded tool (device_pilot) asks this after every step, so a sequence
      // of clicks does not cost a planning turn each: one cheap question with
      // the screenshot attached, answered by the utility model.
      check: async (input) => {
        const utility = await this.resolveUtilityModel(session.ownerId);
        if (!utility) return null;
        try {
          const res = await this.deps.providers.completeUtility({
            providerId: utility.providerId,
            modelId: utility.modelId,
            system: PILOT_CHECK_SYSTEM,
            messages: [
              {
                role: 'user',
                content: input.context ? `${input.question}\n\n${input.context}` : input.question,
                attachments: input.imageDataUrl
                  ? [{
                      type: 'image' as const,
                      name: 'screen.png',
                      mime: 'image/png',
                      size: Math.round((input.imageDataUrl.length * 3) / 4),
                      dataUrl: input.imageDataUrl,
                    }]
                  : undefined,
              },
            ],
            maxTokens: 90,
            temperature: 0,
            purpose: 'pilot_check',
            // Never cached: two identical-looking screenshots are different steps.
            cache: false,
            signal: run.controller.signal,
          });
          const text = String(res.text || '').trim();
          if (!text) return null;
          if (res.usage.totalTokens > 0 || res.usage.cost > 0) {
            await db.logUsage({ sessionId, providerId: utility.providerId, modelId: utility.modelId, purpose: 'pilot_check', usage: res.usage });
          }
          const yes = /^\s*(?:yes|yep|yeah|true|correct|نعم|أيوه|ايوه)\b/i.test(text);
          const no = /^\s*(?:no|nope|false|incorrect|لا)\b/i.test(text);
          return { yes: yes && !no, answer: text };
        } catch {
          // A checker that cannot answer is not a failed step: the tool treats
          // a null verdict as "unverified" and carries on.
          return null;
        }
      },
    };

    // 4. Validate/preview arguments. Models often send wrong args; return the error
    // as an observation so they can correct themselves instead of crashing the run.
    let preview: ToolPreview;
    try {
      preview = await tool.preview(args, runtime);
    } catch (err) {
      const message = err instanceof ToolError || (err as any)?.name === 'SafePathError' ? (err as Error).message : (err as Error)?.message || 'Invalid arguments.';
      try {
        bus.emit(sessionId, 'tool_call', {
          runId: run.runId,
          callId: call.id,
          name: call.name,
          args: safeArgs,
          title: call.name,
          summary: `Invalid arguments: ${message}`,
          kind: tool.kind,
          status: 'error',
          requiresApproval: false,
        });
      } catch {
        /* ignore */
      }
      await this.recordToolResult(run, call, `Error: ${message}`, { isError: true, durationMs: Date.now() - started, validation: true });
      return;
    }

    // 5. Permission resolution.
    const effectiveKind = (['read', 'write', 'shell', 'network', 'destructive'].includes(preview.kind as string) ? preview.kind : tool.kind) as ToolKind;
    const alwaysAsk = !!preview.alwaysAsk || effectiveKind === 'destructive';
    const canRemember = preview.canRemember !== false && !alwaysAsk;
    const personaPerms: ToolPermissions = { ...DEFAULT_TOOL_PERMISSIONS, ...(persona?.toolPermissions || {}), destructive: 'ask' };
    const basePerm: PermissionLevel = effectiveKind === 'destructive' ? 'ask' : personaPerms[effectiveKind] ?? 'ask';
    let permission: PermissionLevel;
    if (effectiveKind === 'destructive') {
      permission = 'ask';
    } else if (basePerm === 'deny') {
      // A persona-level deny can never be widened by a session override.
      permission = 'deny';
    } else {
      const ov = session.permissionsOverride?.[effectiveKind];
      permission = ov === 'allow' || ov === 'deny' ? ov : basePerm;
    }
    const autonomyRisky = !!run.options.autonomy && (effectiveKind === 'destructive' || RISKY_TOOL_NAME.test(call.name));
    let needsApproval = permission !== 'deny' && (alwaysAsk || permission === 'ask' || autonomyRisky);
    // Full auto: the owner decided the agent runs under his command and asks him
    // nothing, whatever the tool - shell, writes, deletes, installs, network,
    // device control, and unattended autonomous runs alike. One switch per
    // persona overrides the account default; the run log and the step rail still
    // record every action, so visibility stays and only the prompt goes.
    let autoApproved = false;
    if (needsApproval && (await this.fullAuto(session, persona))) {
      needsApproval = false;
      autoApproved = true;
    }

    try {
      bus.emit(sessionId, 'tool_call', {
        runId: run.runId,
        callId: call.id,
        name: call.name,
        args: safeArgs,
        title: preview.title,
        summary: preview.summary,
        kind: effectiveKind,
        status: permission === 'deny' ? 'denied' : needsApproval ? 'pending_approval' : 'running',
        requiresApproval: needsApproval,
      });
    } catch {
      /* ignore */
    }

    void this.deps.actions?.record({
      sessionId,
      runId: run.runId,
      callId: call.id,
      tool: call.name,
      kind: effectiveKind,
      argsDigest: digestArgs(safeArgs),
      status: permission === 'deny' ? 'denied' : needsApproval ? 'awaiting_approval' : 'running',
      approvedBy: permission === 'deny' ? 'denied' : needsApproval ? undefined : autoApproved ? 'full_auto' : 'policy',
    });

    if (permission === 'deny') {
      await this.recordToolResult(
        run,
        call,
        `Error: permission denied by policy. "${effectiveKind}" actions are denied for persona "${persona?.name || 'default'}". Explain this to the user and do not retry the same tool call.`,
        { isError: true, denied: true, durationMs: Date.now() - started },
      );
      return;
    }

    // 6. Approval gate.
    if (needsApproval) {
      this.emitStatus(run, 'waiting_approval', { callId: call.id, tool: call.name, kind: effectiveKind });
      const approvalId = `apr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const approval: PendingApproval = {
        approvalId,
        callId: call.id,
        tool: call.name,
        args: safeArgs,
        kind: effectiveKind,
        title: preview.title,
        summary: preview.summary,
        details: preview.details,
        diff: preview.diff,
        alwaysAsk,
        canRemember,
        sessionId,
      };
      if (run.controller.signal.aborted) {
        await this.recordToolResult(run, call, 'Error: tool call cancelled because the run was stopped by the user.', {
          isError: true,
          stopped: true,
          durationMs: Date.now() - started,
        });
        return;
      }
      const decision = await new Promise<ApprovalDecision>((resolve) => {
        run.pending.set(approvalId, { approval, resolve });
        try {
          bus.emit(sessionId, 'approval_request', { runId: run.runId, ...approval });
        } catch {
          /* ignore */
        }
      });
      run.pending.delete(approvalId);
      const stopped = run.controller.signal.aborted;
      const approved = !!decision.approved && !stopped;
      const remember = approved && !!decision.remember && canRemember;
      // The trail says who answered, not only that somebody did.
      void this.deps.actions?.noteApproval(call.id, approved ? 'user' : 'denied');
      try {
        bus.emit(sessionId, 'approval_resolved', {
          runId: run.runId,
          approvalId,
          callId: call.id,
          tool: call.name,
          kind: effectiveKind,
          approved,
          remember,
          stopped,
        });
      } catch {
        /* ignore */
      }
      if (!approved) {
        await this.recordToolResult(
          run,
          call,
          stopped
            ? 'Error: tool call cancelled because the run was stopped by the user.'
            : 'Error: the user denied this tool call. Do not retry the same action; adjust your plan or ask the user how they want to proceed.',
          { isError: true, denied: !stopped, stopped, durationMs: Date.now() - started },
        );
        return;
      }
      if (remember) {
        const row = await db.getSessionRow(sessionId);
        if (row) {
          const override = parseOverride(row.permissions_override);
          override[effectiveKind] = 'allow';
          await db.updateSessionRow(sessionId, { permissionsOverride: override });
        }
      }
    }

    // 7. Execute.
    this.emitStatus(run, 'calling_tool', { callId: call.id, tool: call.name, kind: effectiveKind });
    const execStarted = Date.now();
    let rawOutput = '';
    let isError = false;
    let data: any;
    /** Set when the tool returned a picture the user can open after a reload. */
    let imageUrl: string | undefined;
    try {
      if (run.controller.signal.aborted) throw new ToolError('The run was stopped before the tool executed.');
      const res = await tool.execute(args, runtime);
      rawOutput = String(res.output ?? '');
      data = res.data;
      if (res.image?.dataUrl) {
        run.pendingImages.push({
          callId: call.id,
          tool: call.name,
          alt: res.image.alt || 'the screen the tool returned',
          dataUrl: res.image.dataUrl,
        });
        imageUrl = res.image.url;
      }
      if (call.name === 'run_command' && data && ((data.exitCode ?? 0) !== 0 || data.timedOut || data.aborted)) isError = true;
    } catch (err) {
      isError = true;
      const message = err instanceof ToolError || (err as any)?.name === 'SafePathError' ? (err as Error).message : (err as Error)?.message || 'Tool execution failed.';
      rawOutput = `Error: ${message}`;
    }
    const durationMs = Date.now() - execStarted;
    void this.deps.actions?.finish(call.id, isError ? 'failed' : 'done', rawOutput, durationMs);

    // Track skills loaded through the load_skill tool.
    if (call.name === 'load_skill' && !isError) {
      const slug = String(args?.name || '').trim().toLowerCase();
      if (slug) {
        state.loadedSlugs.add(slug);
        if (!state.emittedSkillSlugs.has(slug)) {
          state.emittedSkillSlugs.add(slug);
          const loadedSkill = await skills.getSkillBySlug(slug);
          try {
            bus.emit(sessionId, 'skills_loaded', {
              runId: run.runId,
              skills: [{ slug, name: loadedSkill?.name || slug, reason: 'tool' }],
            });
          } catch {
            /* ignore */
          }
        }
      }
    }

    const optimized = optimizeToolOutput(call.name, rawOutput, MAX_TOOL_OUTPUT_MODEL_CHARS);
    await this.recordToolResult(
      run,
      call,
      optimized.text,
      {
        isError,
        durationMs,
        truncated: optimized.truncated,
        originalChars: optimized.originalChars,
        includedChars: optimized.includedChars,
        ...(data && data.exitCode !== undefined ? { exitCode: data.exitCode } : {}),
        ...(data?.timedOut ? { timedOut: true } : {}),
        ...(imageUrl ? { imageUrl } : {}),
      },
      rawOutput,
    );
  }

  private async maybeGenerateTitle(run: ActiveRun): Promise<void> {
    const { db, providers } = this.deps;
    try {
      const session = await db.getSession(run.sessionId);
      if (!session || session.title || run.options.locked) return;
      const messages = await db.getMessages(run.sessionId);
      const firstUser = messages.find((m) => m.role === 'user' && (m.content || '').trim());
      if (!firstUser) return;
      const hasAssistant = messages.some((m) => m.role === 'assistant');
      if (!hasAssistant) return;
      const persona = await db.getPersona(session.personaId) ?? null;
      const rawLang = run.options.language || await db.getSetting('language');
      const lang = resolveLanguage(persona, rawLang === 'ar' ? 'ar' : 'en');
      const source = (firstUser.content || '').trim();
      let title = '';
      let generatedBy: 'llm' | 'fallback' = 'fallback';
      let cached = false;

      const util = await this.resolveUtilityModel(session.ownerId);
      if (util) {
        try {
          const res = await providers.completeUtility({
            providerId: util.providerId,
            modelId: util.modelId,
            system:
              'You write short, specific chat titles. Reply with ONLY the title — no quotes, no "Title:" prefix, no trailing punctuation — at most 6 words, in the same language as the user message.',
            messages: [
              {
                role: 'user',
                content: `Create a title for a conversation that starts with this user message:\n"""\n${source.slice(0, 1500)}\n"""`,
              },
            ],
            maxTokens: 32,
            temperature: 0.2,
            purpose: 'title',
            cache: true,
            signal: AbortSignal.timeout(20_000),
          });
          const cleaned = cleanGeneratedTitle(res.text);
          if (cleaned) {
            title = cleaned;
            generatedBy = 'llm';
            cached = res.cached;
            if (!cached && (res.usage.totalTokens > 0 || res.usage.cost > 0)) {
              await db.logUsage({ sessionId: run.sessionId, providerId: util.providerId, modelId: util.modelId, purpose: 'title', usage: res.usage });
              const sessionUsage = await db.getSessionUsage(run.sessionId, session.tokenBudget);
              await this.emit(run, 'usage', {
                purpose: 'title',
                providerId: util.providerId,
                modelId: util.modelId,
                usage: res.usage,
                sessionUsage,
                cached: false,
              });
            }
          }
        } catch {
          title = '';
        }
      }
      if (!title) title = fallbackTitle(source) || (lang === 'ar' ? 'محادثة جديدة' : 'New chat');
      const updated = await db.updateSessionRow(run.sessionId, { title });
      await this.emit(run, 'title', { title: updated?.title || title, generatedBy, cached });
    } catch {
      /* titles are best-effort and must never fail a run */
    }
  }
}
