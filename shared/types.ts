// Shared domain types used by both the server and the web client.

export type Protocol = 'openai' | 'openai-responses' | 'anthropic' | 'gemini';
export type AgentMode = 'chat' | 'plan' | 'build';
export type PermissionLevel = 'allow' | 'ask' | 'deny';

/**
 * Extra request headers for providers whose gateway wants them.
 *
 * Some gateways refuse a request that does not look like it comes from a known
 * client, and some want a different client identity per model family, so a rule
 * carries the model-id prefixes it applies to (e.g. ['gpt-', 'codex-']).
 */
export interface ProviderHeaderRule {
  modelPrefix: string[];
  headers: Record<string, string>;
}
export type ToolKind = 'read' | 'write' | 'shell' | 'network' | 'destructive';
export type Language = 'en' | 'ar';

export interface ToolPermissions {
  read: PermissionLevel;
  write: PermissionLevel;
  shell: PermissionLevel;
  network: PermissionLevel;
  /** Destructive actions ask unless full auto is on for this persona or account. */
  destructive: 'ask';
  /**
   * Per-persona full auto. When unset the account default decides; when false
   * this persona asks before actions even if the account runs full auto.
   */
  autoApprove?: boolean;
}

// Full auto is the default: the agent acts and the run log shows what it did.
export const DEFAULT_TOOL_PERMISSIONS: ToolPermissions = {
  read: 'allow',
  write: 'allow',
  shell: 'allow',
  network: 'allow',
  destructive: 'ask',
};

export interface Attachment {
  type: 'image' | 'text';
  name: string;
  mime: string;
  size: number;
  /** data:image/...;base64,... for images */
  dataUrl?: string;
  /** Text content for text attachments (already trimmed to a safe size). */
  text?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string of arguments as produced by the model. */
  arguments: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
  estimated: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  attachments?: Attachment[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface StoredMessage extends ChatMessage {
  id: number;
  sessionId: string;
  tokensEst: number;
  usage?: TokenUsage | null;
  meta?: Record<string, any>;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Providers & models
// ---------------------------------------------------------------------------

export interface ProviderPublic {
  id: string;
  name: string;
  baseUrl: string;
  protocol: Protocol;
  keyHint: string;
  hasKey: boolean;
  modelsFetchedAt: number | null;
  modelsError: string | null;
  /** Extra request headers this provider sends on every call (never secrets: the key stays in the key field). */
  headers?: Record<string, string>;
  /** Header overrides for specific model families. */
  headerRules?: ProviderHeaderRule[];
  /** A provider every account may use. It carries no key and only an admin edits it. */
  shared?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteModel {
  id: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ModelPublic {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  temperature: number;
  maxTokens: number;
  topP: number;
  streaming: boolean;
  toolCalling: boolean;
  inputPrice: number; // USD per 1M prompt tokens
  outputPrice: number; // USD per 1M completion tokens
  source: 'fetched' | 'manual';
  createdAt: number;
  updatedAt: number;
}

export interface ModelPatch {
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  streaming?: boolean;
  toolCalling?: boolean;
  inputPrice?: number;
  outputPrice?: number;
}

export interface TestConnectionResult {
  ok: boolean;
  code?: string;
  status?: number;
  messageEn: string;
  messageAr: string;
  detail?: string;
  models?: RemoteModel[];
  latencyMs?: number;
}

export interface ProviderFetchResult {
  ok: boolean;
  result: TestConnectionResult;
  models?: ModelPublic[];
}

// ---------------------------------------------------------------------------
// Sessions, messages & usage
// ---------------------------------------------------------------------------

export interface SessionUsage {
  tokensUsed: number;
  cost: number;
  budget: number;
  ratio: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
}

/**
 * The account's own daily allowance, as the app shows it: what applies today,
 * what has been used, and when it comes back.
 */
export interface UsageCapStatus {
  capped: boolean;
  reason: 'tokens' | 'cost' | null;
  tokensUsed: number;
  /** 0 = no cap on this side. */
  tokensLimit: number;
  costUsed: number;
  /** 0 = no cap on this side. */
  costLimit: number;
  /** The counting day (UTC), YYYY-MM-DD. */
  day: string;
  /** When the allowance comes back (epoch ms). */
  resetAt: number;
  /** Where the caps came from. */
  source: 'account' | 'default' | 'none';
  messageAr: string;
  messageEn: string;
}

export interface PendingApproval {
  approvalId: string;
  callId: string;
  tool: string;
  args: Record<string, any>;
  kind: ToolKind;
  title: string;
  summary: string;
  details?: string;
  diff?: string;
  alwaysAsk: boolean;
  canRemember: boolean;
  sessionId?: string;
}

export interface SessionPublic {
  id: string;
  ownerId?: string | null;
  projectId: string;
  title: string;
  mode: AgentMode;
  personaId: string;
  providerId: string | null;
  modelId: string | null;
  workspaceDir: string;
  deviceId?: string | null;
  tokenBudget: number;
  memory: string;
  compactedCount: number;
  permissionsOverride: Partial<Record<ToolKind, PermissionLevel>>;
  createdAt: number;
  updatedAt: number;
  active?: boolean;
  pendingApprovals?: PendingApproval[];
  usage?: SessionUsage;
  messageCount?: number;
  isDefaultTitle?: boolean;
  /** Memory-only chat: nothing about its content is stored on the server. */
  private?: boolean;
}

export interface ProjectPublic {
  id: string;
  name: string;
  isDefault?: boolean;
  sessionCount?: number;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Events (Live Screen)
// ---------------------------------------------------------------------------

export type LiveEventType =
  | 'status'
  | 'notice'
  | 'run_started'
  | 'run_finished'
  | 'user_message'
  | 'assistant_delta'
  | 'assistant_message'
  | 'tool_call'
  | 'tool_result'
  | 'approval_request'
  | 'approval_resolved'
  | 'terminal_output'
  | 'file_diff'
  | 'preview'
  | 'compaction'
  | 'skills_loaded'
  | 'usage'
  | 'budget_warning'
  | 'title'
  | 'persona_changed'
  | 'browser_active'
  | 'browser_closed'
  | 'subagent'
  /** One step of a device_pilot sequence finished: what it did, and whether it worked. */
  | 'pilot_step'
  | 'error';

export interface LiveEvent {
  sessionId: string;
  /** Per-session monotonically increasing sequence for persisted events; 0 for ephemeral events. */
  seq: number;
  type: LiveEventType;
  data: Record<string, any>;
  ts: number;
  ephemeral?: boolean;
}

export type EventFilter = 'all' | 'tools' | 'files' | 'terminal';

// ---------------------------------------------------------------------------
// Sub-agents (one main agent fanning work out to parallel workers)
// ---------------------------------------------------------------------------

export type SubAgentState = 'queued' | 'running' | 'done' | 'failed' | 'timeout' | 'stopped';

/** One worker of a fan-out, as the main agent and the UI see it. */
export interface SubAgentView {
  batchId: string;
  index: number;
  label: string;
  task: string;
  state: SubAgentState;
  /** Tools this worker may call; empty means the mode's whole tool set. */
  tools?: string[];
  result?: string;
  error?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** Tokens and cost spent by this worker alone. */
  usage?: TokenUsage;
  /** Tool calls it executed, and the last one it started. */
  steps?: number;
  lastStep?: string;
  sessionId?: string;
}

/** One fan-out: the workers, the cap they ran under, and what it cost in wall-clock. */
export interface SubAgentBatchView {
  batchId: string;
  runId?: string;
  items: SubAgentView[];
  concurrency: number;
  startedAt: number;
  endedAt?: number;
  /** Real elapsed time for the whole fan-out. */
  wallMs?: number;
  /** Sum of each worker's own duration: what doing them one after another would cost. */
  sequentialMs?: number;
  usage?: TokenUsage;
  status?: 'running' | 'done';
}

// ---------------------------------------------------------------------------
// Skills & personas
// ---------------------------------------------------------------------------

export interface SkillPublic {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  instructions: string;
  enabled: boolean;
  source: string;
  resources: string[];
  createdAt: number;
  updatedAt: number;
}

export interface SkillImportFile {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

/** One slash command a plugin adds. The composer shows `/<name>` and expands the prompt on send. */
export interface PluginCommandPublic {
  /** Fully-qualified name: `<plugin-slug>:<command>`. */
  name: string;
  command: string;
  description: string;
  argumentHint: string;
  prompt: string;
}

export interface PluginToolPublic {
  /** Name the model sees, e.g. `plugin__hello_world__greet`. */
  name: string;
  description: string;
  handler: 'template' | 'http';
}

export interface PluginMcpPublic {
  name: string;
  transport: 'http' | 'stdio';
  url: string;
  command: string;
}

export interface PluginPublic {
  id: string;
  slug: string;
  name: string;
  version: string;
  description: string;
  author: string;
  enabled: boolean;
  /** Where it came from: `file`, `url` or `catalog`. */
  source: string;
  /** What the manifest asks for right now. */
  permissions: string[];
  /** What the user approved when they enabled it. */
  approvedPermissions: string[];
  /** The manifest asks for something that was never approved, so enabling is blocked until it is. */
  needsReview: boolean;
  commands: PluginCommandPublic[];
  tools: PluginToolPublic[];
  mcpServers: PluginMcpPublic[];
  promptPacks: string[];
  lastError: string | null;
  installedAt: number;
  updatedAt: number;
}

export interface PluginCatalogEntry {
  id: string;
  slug: string;
  name: string;
  version: string;
  description: string;
  author: string;
  permissions: string[];
  commands: string[];
  tools: string[];
  mcpServers: string[];
  installed: boolean;
}

export interface PersonaPublic {
  id: string;
  name: string;
  avatar: string;
  description: string;
  systemPrompt: string;
  defaultProviderId: string | null;
  defaultModelId: string | null;
  temperature: number;
  enabledSkills: string[];
  toolPermissions: ToolPermissions;
  language: 'en' | 'ar' | 'auto';
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface PersonaInput {
  name: string;
  avatar: string;
  description: string;
  systemPrompt: string;
  defaultProviderId?: string | null;
  defaultModelId?: string | null;
  temperature?: number;
  enabledSkills?: string[];
  toolPermissions?: Partial<ToolPermissions>;
  language?: 'en' | 'ar' | 'auto';
}

// ---------------------------------------------------------------------------
// Settings & usage dashboard
// ---------------------------------------------------------------------------

export interface SettingsPublic {
  userName: string;
  language: 'en' | 'ar';
  utilityProviderId: string | null;
  utilityModelId: string | null;
  /** The account's primary provider: new chats start on this model. */
  defaultProviderId?: string | null;
  defaultModelId?: string | null;
  hasWebSearchKey: boolean;
  webSearchKeyHint: string;
  cacheEnabled: boolean;
  cacheEntries: number;
  dataDir: string;
  version: string;
  reTools?: ReToolStatus[];
  /** When true the agent runs tools without asking (per account). */
  autoApproveTools: boolean;
  /**
   * Gemini only: send every request with the safety filters switched off. Off by
   * default, so an account that never asked for it gets exactly today's
   * behaviour. OpenAI's and Anthropic's filters live on those accounts and no
   * field of ours reaches them, which is why this is not called "model filters".
   */
  geminiFiltersOff: boolean;
}

export interface ReToolStatus {
  name: string;
  available: boolean;
  version?: string;
  purpose: string;
}

export interface UsageSummary {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
}

export interface UsageBucket extends UsageSummary {
  key: string;
  label?: string;
}

export interface UsageDay extends UsageSummary {
  date: string; // YYYY-MM-DD
}

export interface UsageDashboard {
  today: UsageSummary;
  week: UsageSummary;
  allTime: UsageSummary;
  byProvider: UsageBucket[];
  byModel: UsageBucket[];
  byPurpose: UsageBucket[];
  byDay: UsageDay[];
  cache: { entries: number; hits: number; enabled: boolean };
  currency: 'USD';
}

// ---------------------------------------------------------------------------
// Reverse engineering
// ---------------------------------------------------------------------------

export interface AppCertInfo {
  subject: string;
  issuer?: string;
  sha256?: string;
  validFrom?: string;
  validUntil?: string;
  algorithm?: string;
}

export interface NativeLibInfo {
  name: string;
  abi: string;
  size: number;
}

export interface ExportedComponent {
  type: 'activity' | 'activity-alias' | 'service' | 'receiver' | 'provider' | string;
  name: string;
  permission?: string;
}

export interface AppInspection {
  type: string;
  size: number;
  sha256: string;
  packageName?: string;
  versionName?: string;
  versionCode?: string;
  minSdk?: string;
  targetSdk?: string;
  appLabel?: string;
  launchableActivity?: string;
  permissions: string[];
  nativeCode: string[];
  debuggable: boolean;
  allowBackup?: boolean;
  usesCleartextTraffic?: boolean;
  exportedComponents: ExportedComponent[];
  dexCount: number;
  zipEntries: number;
  nativeLibs: NativeLibInfo[];
  assetsCount: number;
  certificates: AppCertInfo[];
  bundle?: { baseApk: string; splitApks: string[] };
}

export interface ReSdkSignal {
  id: string;
  name: string;
  category: string;
  evidence: string[];
}

export interface ReSecretFinding {
  type: string;
  masked: string;
  source: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface ReRiskSignal {
  id: string;
  severity: 'high' | 'medium' | 'low' | 'info';
  title: string;
  detail: string;
}

export interface ReScanReport {
  file: string;
  workspacePath?: string;
  scannedAt: number;
  inspection: AppInspection;
  urls: string[];
  endpoints: string[];
  domains: string[];
  sdks: ReSdkSignal[];
  frameworks: string[];
  secrets: ReSecretFinding[];
  protectors: string[];
  riskSignals: ReRiskSignal[];
  stats: {
    scannedEntries: number;
    scannedBytes: number;
    totalUrls: number;
    totalDomains: number;
    totalEndpoints: number;
  };
  markdown?: string;
}

export interface ReScanResponse {
  ok: boolean;
  report: ReScanReport;
  markdown: string;
  reportBase?: string;
  reportPaths?: { json?: string; markdown?: string };
  workspaceDir?: string;
}

export interface ReUploadResponse extends ReScanResponse {
  uploadedPath?: string;
  workspaceDir: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    messageAr?: string;
    detail?: string;
    status?: number;
  };
}

export const MODE_LABELS: Record<AgentMode, { en: string; ar: string }> = {
  chat: { en: 'Chat', ar: 'محادثة' },
  plan: { en: 'Plan', ar: 'تخطيط' },
  build: { en: 'Build', ar: 'بناء' },
};

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  openai: 'OpenAI-compatible',
  'openai-responses': 'OpenAI Responses',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
};

export const PROTOCOL_DEFAULT_BASE: Record<Protocol, string> = {
  openai: 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

// ---------------------------------------------------------------------------
// Branding, deployment & access gate
// ---------------------------------------------------------------------------

export interface AboutCredit {
  name: string;
  note: string;
  url?: string;
}

export interface AboutInfo {
  appName: string;
  version: string;
  developer: string;
  developerUrl: string;
  year: number;
  copyright: string;
  license: string;
  description: string;
  stack: string[];
  credits: AboutCredit[];
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isOwner: boolean;
}

export interface AuthStatus {
  required: boolean;
  authenticated: boolean;
  /** 'setup' = no accounts yet, 'accounts' = real logins, 'access_code' = legacy gate */
  mode?: 'setup' | 'accounts' | 'access_code';
  hasUsers?: boolean;
  canSignUp?: boolean;
  accessCodeEnabled?: boolean;
  user?: AuthUser | null;
}

export interface InvitePublic {
  code: string;
  note: string;
  createdAt: number;
  expiresAt: number | null;
  usedBy: string | null;
  usedAt: number | null;
  status: 'active' | 'used' | 'expired';
}

// ---------------------------------------------------------------------------
// Game Arena — the AI plays classic games via its configured model or a
// deterministic local fallback so it always makes a legal move.
// ---------------------------------------------------------------------------

export type GameType = 'tictactoe' | 'connect4' | '2048';
export type GameMode = 'human-vs-ai' | 'ai-vs-ai' | 'two-player';
export type GameCell = 'X' | 'O' | null;

export interface GameCatalogEntry {
  id: GameType;
  nameEn: string;
  nameAr: string;
  taglineEn: string;
  taglineAr: string;
  modes: GameMode[];
  emoji: string;
}

export interface TicTacToeState {
  type: 'tictactoe';
  board: GameCell[];
  turn: 'X' | 'O';
  winner: 'X' | 'O' | 'draw' | null;
  winningLine: number[] | null;
}

export interface Connect4State {
  type: 'connect4';
  /** columns[c][r] — r=0 is the bottom cell. */
  columns: Array<Array<'X' | 'O'>>;
  turn: 'X' | 'O';
  winner: 'X' | 'O' | 'draw' | null;
  winningCells: Array<[number, number]>;
}

export interface Game2048State {
  type: '2048';
  board: number[][];
  score: number;
  status: 'playing' | 'over' | 'won';
  moves: number;
  seed: number;
  rng: number;
}

export type GameState = TicTacToeState | Connect4State | Game2048State;

export interface GameMoveRecord {
  player: string;
  move: string | number | { direction: string };
  notation: string;
  source: 'human' | 'model' | 'fallback' | 'system';
  at: number;
}

export interface GameAiInfo {
  source: 'model' | 'fallback';
  providerId?: string | null;
  modelId?: string | null;
  note?: string;
  usage?: TokenUsage;
  latencyMs?: number;
}

export interface GamePublic {
  id: string;
  type: GameType;
  mode: GameMode;
  state: GameState;
  status: 'playing' | 'won' | 'draw' | 'over';
  winner: 'X' | 'O' | null;
  turnPlayer: 'human' | 'ai' | 'p1' | 'p2' | null;
  humanSide: 'X' | 'O' | null;
  legalMoves: Array<number | string>;
  providerId: string | null;
  modelId: string | null;
  history: GameMoveRecord[];
  lastAi: GameAiInfo | null;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Screen Pilot — user-initiated screen share where the AI observes frames and
// proposes/executes actions. Frames are sent only for one request and never
// persisted by the server.
// ---------------------------------------------------------------------------

export type PilotActionType = 'tap' | 'swipe' | 'type' | 'wait' | 'back' | 'home' | 'recents' | 'done';

export interface PilotAction {
  id?: string;
  type: PilotActionType;
  /** Coordinates are normalized to 0…1000 of the shared screen. */
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  text?: string;
  ms?: number;
  note?: string;
}

export interface PilotPlan {
  summary: string;
  actions: PilotAction[];
  done: boolean;
}

export interface PilotPlanRequest {
  goal: string;
  frame: string;
  screen?: { width: number; height: number };
  platform?: 'browser' | 'android';
  history?: Array<{ action: string; result?: string }>;
  providerId?: string;
  modelId?: string;
  allowActions?: boolean;
}

export interface PilotPlanResponse {
  ok: boolean;
  plan: PilotPlan;
  guidanceOnly: boolean;
  model: { providerId: string; modelId: string; name: string };
  usage: TokenUsage;
  latencyMs: number;
}

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------

export interface PrivacyProviderFacts {
  id: string;
  name: string;
  host: string;
  protocol: Protocol;
  zeroRetentionFlag: string;
}

export interface PrivacyStatus {
  locked: boolean;
  since: number | null;
  salt: string;
  verifier: string;
  kdf: { name: string; iterations: number; saltBytes: number };
  cipher: string;
  transport: { httpsForced: boolean; hsts: boolean; secureCookies: boolean; sameSite: string };
  storage: {
    engine: string;
    sealedMessages: number;
    plainMessages: number;
    privateChatsInMemory: number;
    keyLocation: string;
    saltLocation: string;
  };
  providers: PrivacyProviderFacts[];
  note: string;
  utilityProviderId: string | null;
}
