import type {
  AuthUser,
  InvitePublic,
  AboutInfo,
  AgentMode,
  Attachment,
  AuthStatus,
  GameCatalogEntry,
  GameMode,
  GamePublic,
  GameType,
  ModelPatch,
  ModelPublic,
  PersonaInput,
  PersonaPublic,
  PilotPlanRequest,
  PilotPlanResponse,
  ProjectPublic,
  Protocol,
  ProviderFetchResult,
  ProviderHeaderRule,
  ProviderPublic,
  ReScanReport,
  ReToolStatus,
  SessionPublic,
  SettingsPublic,
  PluginCatalogEntry,
  PluginPublic,
  SkillImportFile,
  SkillPublic,
  StoredMessage,
  TestConnectionResult,
  UsageDashboard,
  UsageCapStatus,
  LiveEvent,
  PendingApproval,
  ReScanResponse,
  ReUploadResponse,
  PrivacyStatus,
} from '../shared/types';
import type { AutonomyRunView, AutonomySettings, AutonomyState } from '../shared/autonomy';

// Everything the shell needs before it can paint a chat, in one round trip.
export interface BootPayload {
  settings: SettingsPublic;
  providers: ProviderPublic[];
  models: ModelPublic[];
  personas: PersonaPublic[];
  skills: SkillPublic[];
  plugins: PluginPublic[];
  projects: ProjectPublic[];
  sessions: (SessionPublic & { active?: boolean; pendingApprovals?: PendingApproval[] })[];
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly messageAr?: string;
  readonly detail?: string;

  constructor(status: number, code: string, message: string, messageAr?: string, detail?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.messageAr = messageAr;
    this.detail = detail;
  }
}

/**
 * Provider failures come back as a 502 with the provider's own English message
 * and no Arabic one (server/errors.ts turns every ProviderError into that shape),
 * so an Arabic session used to read "invalid api key" in English. These name the
 * fault in Arabic and keep the provider's wording after it, because that wording
 * is what tells him which key or which model to fix.
 */
const PROVIDER_ERROR_AR: Record<string, string> = {
  AUTH: 'المزوّد رفض المفتاح. راجع مفتاح API في الإعدادات.',
  RATE_LIMIT: 'المزوّد رفض الطلب لأنه وصل حد المعدل. استنى شوية وجرّب تاني.',
  FREE_QUOTA: 'خلصت الحصة المجانية عند المزوّد.',
  NO_KEY: 'مفيش مفتاح API محفوظ للمزوّد ده. ضيفه من الإعدادات.',
  NOT_FOUND: 'المزوّد مش لاقي الموديل المطلوب.',
  NETWORK: 'مش قادر أوصل للمزوّد. راجع الشبكة.',
  SERVER: 'المزوّد رجّع خطأ من عنده. جرّب تاني.',
  PARSE: 'رد المزوّد مش مفهوم.',
  BLOCKED: 'المزوّد حجب الطلب.',
  BAD_REQUEST: 'المزوّد رفض الطلب.',
};

export function apiErrorText(err: unknown, lang: 'en' | 'ar'): string {
  if (err instanceof ApiError) {
    if (lang === 'ar' && err.messageAr) return err.messageAr;
    if (lang === 'ar' && err.code === 'NO_MODEL') {
      return 'لا يوجد نموذج ذكاء اصطناعي مُعدّ. أضف مزوّداً من الإعدادات ثم أعد المحاولة.';
    }
    // 502 is the provider path (server/errors.ts); a 404 from a missing session
    // must not borrow the provider's wording.
    if (lang === 'ar' && err.status === 502) {
      const arabic = PROVIDER_ERROR_AR[err.code];
      if (arabic) return err.message ? `${arabic} — ${err.message}` : arabic;
    }
    return err.message;
  }
  return (err as Error)?.message || String(err);
}

async function parseError(res: Response): Promise<ApiError> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* not json */
  }
  const e = body?.error;
  if (e && typeof e === 'object') {
    return new ApiError(res.status, String(e.code || 'HTTP_ERROR'), String(e.message || `Request failed (HTTP ${res.status})`), e.messageAr, e.detail);
  }
  return new ApiError(res.status, `HTTP_${res.status}`, body?.message || `Request failed (HTTP ${res.status})`);
}

/**
 * Where the API lives. Empty by default: the client calls its own origin, which
 * is what a local `npm run dev` / `npm start` setup needs. A build that is
 * hosted separately from the server sets VITE_API_BASE to the server's URL.
 */
const API_BASE = String(import.meta.env.VITE_API_BASE || '').replace(/\/+$/, '');

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the local server. Is it running?', 'تعذّر الوصول إلى الخادم المحلي. هل يعمل؟');
  }
  if (!res.ok) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      // A static host (GitHub Pages and friends) answered with a page, so there
      // is no API attached to this build at all.
      throw new ApiError(
        0,
        'NO_API',
        `No API server is attached to this build (HTTP ${res.status} from the web host).`,
        `مفيش خادم مربوط بالنسخة دي (HTTP ${res.status} من الاستضافة).`,
      );
    }
    const err = await parseError(res);
    if (res.status === 401 && err.code === 'AUTH_REQUIRED' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('aias:auth-required'));
    }
    throw err;
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    return (await res.text()) as unknown as T;
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export interface SessionsQuery {
  query?: string;
  projectId?: string;
}

export interface EventsResponse {
  events: LiveEvent[];
  lastSeq: number;
  active: boolean;
  pendingApprovals: PendingApproval[];
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'symlink';
  size: number;
  mtime: number;
}

export interface ReReportSummary {
  base: string;
  name: string;
  scannedAt: number;
  packageName: string | null;
  appLabel: string | null;
  versionName: string | null;
  size: number;
  workspacePath: string | null;
  counts: {
    urls: number;
    endpoints: number;
    domains: number;
    sdks: number;
    secrets: number;
    risks: number;
    nativeLibs: number;
  };
}

export interface SupportMethodPublic {
  id: string;
  kind: 'handle' | 'link';
  labelEn: string;
  labelAr: string;
  handle: string;
  handleLabelEn: string;
  handleLabelAr: string;
  noteEn: string;
  noteAr: string;
  presets: number[];
  currencyEn: string;
  currencyAr: string;
}

export interface SupporterPublic {
  id: string;
  name: string;
  createdAt: number;
}

export interface SupportPayload {
  methods: SupportMethodPublic[];
  purpose: { en: string; ar: string };
  amountsNote: { en: string; ar: string };
  supporters: SupporterPublic[];
}

export interface DevicePublic {
  id: string;
  name: string;
  platform: string;
  online: boolean;
  inputEnabled: boolean;
  /** 'computer' is the machine running the worker; 'phone' is an Android device behind it. */
  kind?: 'computer' | 'phone';
  /** adb serial for a phone. */
  target?: string;
  parentId?: string;
  createdAt: number;
  lastSeenAt: number | null;
}

export const api = {
  // ---- Branding, access gate & metadata -----------------------------------
  getAbout: () => request<AboutInfo>('/api/about'),
  getAuthStatus: () => request<AuthStatus>('/api/auth/status'),
  login: (body: { code?: string; email?: string; password?: string }) =>
    request<{ ok: boolean; status: AuthStatus; user?: AuthUser }>('/api/auth/login', { method: 'POST', body: JSON.stringify(body) }),
  signup: (body: { email: string; password: string; name?: string; inviteCode?: string }) =>
    request<{ ok: boolean; status: AuthStatus; user?: AuthUser }>('/api/auth/signup', { method: 'POST', body: JSON.stringify(body) }),
  listInvites: () => request<{ invites: InvitePublic[] }>('/api/invites'),
  createInvite: (body: { note?: string; expiresInHours?: number }) =>
    request<{ invite: InvitePublic }>('/api/invites', { method: 'POST', body: JSON.stringify(body) }),
  revokeInvite: (code: string) => request<{ ok: boolean }>(`/api/invites/${encodeURIComponent(code)}`, { method: 'DELETE' }),
  listAccounts: () => request<{ users: Array<AuthUser & { createdAt: number }> }>('/api/accounts'),
  removeAccount: (id: string) => request<{ ok: boolean }>(`/api/accounts/${enc(id)}`, { method: 'DELETE' }),
  logout: () => request<{ ok: boolean; status: AuthStatus }>('/api/auth/logout', { method: 'POST' }),

  // ---- Game Arena ---------------------------------------------------------
  gamesCatalog: () => request<{ games: GameCatalogEntry[] }>('/api/games/catalog'),
  createGame: (body: { type: GameType; mode: GameMode; providerId?: string | null; modelId?: string | null }) =>
    request<GamePublic>('/api/games', { method: 'POST', body: JSON.stringify(body) }),
  getGame: (id: string) => request<GamePublic>(`/api/games/${enc(id)}`),
  gameMove: (id: string, move: number | string) =>
    request<GamePublic>(`/api/games/${enc(id)}/move`, { method: 'POST', body: JSON.stringify({ move }) }),
  gameAiMove: (id: string, body: { providerId?: string | null; modelId?: string | null } = {}) =>
    request<GamePublic>(`/api/games/${enc(id)}/ai-move`, { method: 'POST', body: JSON.stringify(body) }),
  resetGame: (id: string) => request<GamePublic>(`/api/games/${enc(id)}/reset`, { method: 'POST' }),
  deleteGame: (id: string) => request<{ ok: boolean }>(`/api/games/${enc(id)}`, { method: 'DELETE' }),

  // ---- Screen Pilot (vision planning; frames are not stored server-side) --
  pilotPlan: (body: PilotPlanRequest) =>
    request<PilotPlanResponse>('/api/pilot/plan', { method: 'POST', body: JSON.stringify(body) }),

  // ---- Agent schedules ----------------------------------------------------
  listSchedules: (sessionId: string) =>
    request<{ schedules: Array<{ id: string; sessionId: string; prompt: string; kind: 'once' | 'cadence'; nextFireAt: number; intervalMinutes: number; status: string; fires: number }> }>(
      `/api/sessions/${enc(sessionId)}/schedules`,
    ),
  cancelSchedule: (sessionId: string, scheduleId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${enc(sessionId)}/schedules/${enc(scheduleId)}`, { method: 'DELETE' }),

  // ---- Developer support page --------------------------------------------
  getSupport: () => request<SupportPayload>('/api/support'),
  listSupportersAdmin: () => request<{ supporters: SupporterPublic[] }>('/api/support/admin'),
  addSupporter: (body: { name: string; note?: string }) =>
    request<{ supporter: SupporterPublic }>('/api/support/supporters', { method: 'POST', body: JSON.stringify(body) }),
  setSupporterHidden: (id: string, hidden: boolean) =>
    request<{ ok: boolean }>(`/api/support/supporters/${enc(id)}`, { method: 'PATCH', body: JSON.stringify({ hidden }) }),
  removeSupporter: (id: string) => request<{ ok: boolean }>(`/api/support/supporters/${enc(id)}`, { method: 'DELETE' }),

  // ---- Paired local devices ----------------------------------------------
  listDevices: () => request<{ devices: DevicePublic[] }>('/api/devices'),
  createDevicePairingCode: () => request<{ code: string; expiresAt: number }>('/api/devices/pairing-code', { method: 'POST' }),
  linkDeviceSelf: (input: { key?: string; name?: string; platform?: string; kind?: 'computer' | 'phone' }) =>
    request<{ deviceId: string; key: string; token: string | null; name: string; created: boolean }>('/api/devices/self', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  revokeDevice: (id: string) => request<{ ok: boolean }>(`/api/devices/${enc(id)}`, { method: 'DELETE' }),
  setDeviceInput: (id: string, inputEnabled: boolean) =>
    request<{ ok: boolean; inputEnabled: boolean }>(`/api/devices/${enc(id)}`, { method: 'PATCH', body: JSON.stringify({ inputEnabled }) }),
  pairPhone: (id: string, body: { address: string; code: string }) =>
    request<{ ok: boolean; output: string }>(`/api/devices/${enc(id)}/phone/pair`, { method: 'POST', body: JSON.stringify(body) }),
  connectPhone: (id: string, body: { address: string }) =>
    request<{ ok: boolean; output: string; devices: DevicePublic[] }>(`/api/devices/${enc(id)}/phone/connect`, { method: 'POST', body: JSON.stringify(body) }),
  panicDevice: (id: string) => request<{ ok: boolean }>(`/api/devices/${enc(id)}/panic`, { method: 'POST', body: JSON.stringify({}) }),

  // ---- Settings -----------------------------------------------------------
  getSettings: () => request<SettingsPublic>('/api/settings'),
  boot: () => request<BootPayload>('/api/boot'),
  getAppearance: () => request<any>('/api/appearance'),
  saveAppearance: (body: any) => request<any>('/api/appearance', { method: 'PUT', body: JSON.stringify(body) }),
  patchSettings: (body: Partial<{
    userName: string;
    language: 'en' | 'ar';
    utilityProviderId: string | null;
    utilityModelId: string | null;
    webSearchApiKey: string;
    cacheEnabled: boolean;
    autoApproveTools: boolean;
    geminiFiltersOff: boolean;
  }>) => request<SettingsPublic>('/api/settings', { method: 'PATCH', body: JSON.stringify(body) }),
  clearCache: () => request<{ ok: boolean; cacheEntries: number }>('/api/settings/cache/clear', { method: 'POST' }),

  // ---- Providers & models -------------------------------------------------
  listProviders: () => request<ProviderPublic[]>('/api/providers'),
  createProvider: (body: {
    name: string;
    baseUrl: string;
    protocol: Protocol;
    apiKey: string;
    headers?: Record<string, string>;
    headerRules?: ProviderHeaderRule[];
  }) =>
    request<ProviderPublic>('/api/providers', { method: 'POST', body: JSON.stringify(body) }),
  updateProvider: (
    id: string,
    body: {
      name?: string;
      baseUrl?: string;
      protocol?: Protocol;
      apiKey?: string;
      fetchModels?: boolean;
      headers?: Record<string, string>;
      headerRules?: ProviderHeaderRule[];
    },
  ) => request<ProviderFetchResult & { provider: ProviderPublic }>(`/api/providers/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteProvider: (id: string) => request<{ ok: boolean }>(`/api/providers/${enc(id)}`, { method: 'DELETE' }),
  testProviderConfig: (body: {
    name?: string;
    baseUrl: string;
    protocol: Protocol;
    apiKey: string;
    headers?: Record<string, string>;
    headerRules?: ProviderHeaderRule[];
  }) =>
    request<TestConnectionResult>('/api/providers/test', { method: 'POST', body: JSON.stringify(body) }),
  testProvider: (id: string) => request<TestConnectionResult>(`/api/providers/${enc(id)}/test`, { method: 'POST' }),
  fetchProviderModels: (id: string) =>
    request<ProviderFetchResult & { provider: ProviderPublic }>(`/api/providers/${enc(id)}/models/fetch`, { method: 'POST' }),

  listModels: (providerId?: string) =>
    request<ModelPublic[]>(`/api/models${providerId ? `?providerId=${enc(providerId)}` : ''}`),
  addManualModel: (body: { providerId: string; modelId: string; displayName?: string }) =>
    request<ModelPublic>('/api/models', { method: 'POST', body: JSON.stringify(body) }),
  updateModel: (id: string, patch: ModelPatch) =>
    request<ModelPublic>(`/api/models/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteModel: (id: string) => request<{ ok: boolean }>(`/api/models/${enc(id)}`, { method: 'DELETE' }),

  // ---- Projects -----------------------------------------------------------
  listProjects: () => request<ProjectPublic[]>('/api/projects'),
  createProject: (name: string) => request<ProjectPublic>('/api/projects', { method: 'POST', body: JSON.stringify({ name }) }),
  updateProject: (id: string, name: string) =>
    request<ProjectPublic>(`/api/projects/${enc(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  deleteProject: (id: string) => request<{ ok: boolean }>(`/api/projects/${enc(id)}`, { method: 'DELETE' }),

  // ---- Sessions -----------------------------------------------------------
  listSessions: (q: SessionsQuery = {}) => {
    const params = new URLSearchParams();
    if (q.query) params.set('query', q.query);
    if (q.projectId) params.set('projectId', q.projectId);
    const qs = params.toString();
    return request<SessionPublic[]>(`/api/sessions${qs ? `?${qs}` : ''}`);
  },
  createSession: (body: {
    projectId?: string;
    title?: string;
    mode?: AgentMode;
    personaId?: string;
    providerId?: string | null;
    modelId?: string | null;
    tokenBudget?: number;
    private?: boolean;
  }) => request<SessionPublic>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  getSession: (id: string) => request<SessionPublic>(`/api/sessions/${enc(id)}`),
  updateSession: (
    id: string,
    body: Partial<{
      title: string;
      projectId: string;
      mode: AgentMode;
      personaId: string;
      providerId: string | null;
      modelId: string | null;
      tokenBudget: number;
      deviceId: string | null;
      permissionsOverride: Record<string, string>;
    }>,
  ) => request<SessionPublic>(`/api/sessions/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteSession: (id: string) => request<{ ok: boolean }>(`/api/sessions/${enc(id)}`, { method: 'DELETE' }),
  getMessages: (id: string) => request<StoredMessage[]>(`/api/sessions/${enc(id)}/messages`),
  sendMessage: (
    id: string,
    body: {
      content: string;
      attachments?: Attachment[];
      language?: 'en' | 'ar';
      local?: boolean;
      /** Locked accounts: the sealed copy that goes to disk. */
      contentCipher?: string;
      /** Locked accounts: the decrypted transcript, used for this run only. */
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    },
  ) =>
    request<{ ok: boolean; runId?: string; local?: boolean; message: StoredMessage }>(`/api/sessions/${enc(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  sealMessage: (id: string, body: { role: 'user' | 'assistant'; cipher: string; tokensEst?: number; meta?: Record<string, unknown> }) =>
    request<{ ok: boolean; message: StoredMessage }>(`/api/sessions/${enc(id)}/seal`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  privacyStatus: () => request<PrivacyStatus>('/api/privacy/status'),
  setLock: (body: { salt: string; verifier: string }) =>
    request<{ ok: boolean; locked: boolean }>('/api/privacy/lock', { method: 'POST', body: JSON.stringify(body) }),
  clearLock: () => request<{ ok: boolean; locked: boolean; warning?: string }>('/api/privacy/lock', { method: 'DELETE' }),
  localReply: (id: string, body: { content: string; model?: string }) =>
    request<{ ok: boolean; message: StoredMessage }>(`/api/sessions/${enc(id)}/local-reply`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stopSession: (id: string) => request<{ ok: boolean; stopped: boolean }>(`/api/sessions/${enc(id)}/stop`, { method: 'POST' }),
  getEvents: (id: string, after = 0, limit = 4000) =>
    request<EventsResponse>(`/api/sessions/${enc(id)}/events?after=${after}&limit=${limit}`),
  getApprovals: (id: string) => request<PendingApproval[]>(`/api/sessions/${enc(id)}/approvals`),
  resolveApproval: (id: string, approvalId: string, decision: 'approve' | 'deny', remember = false) =>
    request<{ ok: boolean }>(`/api/sessions/${enc(id)}/approvals/${enc(approvalId)}`, {
      method: 'POST',
      body: JSON.stringify({ decision, remember }),
    }),
  importSession: (content: string, format?: 'json' | 'markdown') =>
    request<{ ok: boolean; session: SessionPublic; importedMessages: number }>('/api/sessions/import', {
      method: 'POST',
      body: JSON.stringify({ content, format }),
    }),
  exportSessionUrl: (id: string, format: 'json' | 'md', includeEvents = false) =>
    `/api/sessions/${enc(id)}/export?format=${format}${includeEvents ? '&includeEvents=1' : ''}`,

  // ---- Workspace files ----------------------------------------------------
  listFiles: (sessionId: string, path = '') =>
    request<{ path: string; workspace: string; entries: FileEntry[]; total: number }>(
      `/api/sessions/${enc(sessionId)}/files${path ? `?path=${enc(path)}` : ''}`,
    ),
  readFile: (sessionId: string, path: string) =>
    request<{ path: string; content: string; size: number; mtime: number }>(
      `/api/sessions/${enc(sessionId)}/files/content?path=${enc(path)}`,
    ),
  previewUrl: (sessionId: string, path: string) => `/api/sessions/${enc(sessionId)}/preview/${path.split('/').map(enc).join('/')}`,

  // ---- Personas -----------------------------------------------------------
  listPersonas: () => request<PersonaPublic[]>('/api/personas'),
  createPersona: (body: PersonaInput) => request<PersonaPublic>('/api/personas', { method: 'POST', body: JSON.stringify(body) }),
  updatePersona: (id: string, body: Partial<PersonaInput>) =>
    request<PersonaPublic>(`/api/personas/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deletePersona: (id: string) => request<{ ok: boolean }>(`/api/personas/${enc(id)}`, { method: 'DELETE' }),
  duplicatePersona: (id: string) => request<PersonaPublic>(`/api/personas/${enc(id)}/duplicate`, { method: 'POST' }),
  importPersonas: (payload: any) =>
    request<{ ok: boolean; created: PersonaPublic[]; errors: string[] }>('/api/personas/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  personaExportUrl: (id?: string) => `/api/personas/export${id ? `?id=${enc(id)}` : ''}`,

  // ---- Skills -------------------------------------------------------------
  listSkills: () => request<SkillPublic[]>('/api/skills'),
  createSkill: (body: { content: string } | { url: string } | { files: SkillImportFile[] }) =>
    request<SkillPublic>('/api/skills', { method: 'POST', body: JSON.stringify(body) }),
  importSkillZip: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request<SkillPublic>('/api/skills/import-zip', { method: 'POST', body: fd });
  },
  updateSkill: (id: string, patch: Partial<{ name: string; description: string; version: string; instructions: string; enabled: boolean }>) =>
    request<SkillPublic>(`/api/skills/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteSkill: (id: string) => request<{ ok: boolean }>(`/api/skills/${enc(id)}`, { method: 'DELETE' }),
  readSkillResource: (id: string, path: string) =>
    request<{ path: string; content: string; size: number; encoding?: string }>(
      `/api/skills/${enc(id)}/resource?path=${enc(path)}`,
    ),

  // ---- Plugins ------------------------------------------------------------
  listPlugins: () => request<PluginPublic[]>('/api/plugins'),
  listPluginCatalog: () => request<PluginCatalogEntry[]>('/api/plugins/catalog'),
  installPlugin: (body: { manifest?: unknown; url?: string; catalogId?: string }) =>
    request<PluginPublic>('/api/plugins', { method: 'POST', body: JSON.stringify(body) }),
  setPluginEnabled: (id: string, enabled: boolean, approvePermissions = false) =>
    request<PluginPublic>(`/api/plugins/${enc(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled, approvePermissions }),
    }),
  uninstallPlugin: (id: string) => request<{ ok: boolean }>(`/api/plugins/${enc(id)}`, { method: 'DELETE' }),

  // ---- Usage --------------------------------------------------------------
  getUsageDashboard: () => request<UsageDashboard>(`/api/usage/dashboard?tzOffset=${new Date().getTimezoneOffset()}`),
  getUsageCap: () => request<UsageCapStatus>('/api/usage/cap'),

  // ---- Reverse engineering ------------------------------------------------
  getReTools: () => request<{ tools: ReToolStatus[] }>('/api/re/tools'),
  reInspect: (body: { path: string; sessionId?: string }) =>
    request<{ ok: boolean; inspection: any; markdown: string; workspaceDir: string; path: string }>('/api/re/inspect', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reScan: (body: { path: string; sessionId?: string }) => request<ReScanResponse>('/api/re/scan', { method: 'POST', body: JSON.stringify(body) }),
  reScanUpload: (file: File, sessionId?: string, onProgress?: (percent: number) => void) => {
    // XMLHttpRequest gives us upload progress, unlike fetch.
    return new Promise<ReUploadResponse>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/re/scan-upload');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Upload failed: cannot reach the local server.', 'فشل الرفع: تعذّر الوصول إلى الخادم المحلي.'));
      xhr.onload = () => {
        const body = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300 && body?.ok) {
          resolve(body as ReUploadResponse);
        } else {
          const e = body?.error;
          reject(new ApiError(xhr.status, String(e?.code || 'UPLOAD_FAILED'), String(e?.message || `Upload failed (HTTP ${xhr.status})`), e?.messageAr));
        }
      };
      const fd = new FormData();
      fd.append('file', file);
      if (sessionId) fd.append('sessionId', sessionId);
      xhr.send(fd);
    });
  },
  reListReports: (sessionId?: string) =>
    request<{ reports: ReReportSummary[]; workspaceDir: string }>(`/api/re/reports${sessionId ? `?sessionId=${enc(sessionId)}` : ''}`),
  reGetReport: (base: string, sessionId?: string) =>
    request<{ ok: boolean; base: string; report: ReScanReport; markdown: string; workspaceDir: string }>(
      `/api/re/reports/${enc(base)}${sessionId ? `?sessionId=${enc(sessionId)}` : ''}`,
    ),
  reDeleteReport: (base: string, sessionId?: string) =>
    request<{ ok: boolean }>(`/api/re/reports/${enc(base)}${sessionId ? `?sessionId=${enc(sessionId)}` : ''}`, { method: 'DELETE' }),

  // ---- Autonomous mode ----------------------------------------------------
  autonomyState: () => request<AutonomyState>('/api/autonomy'),
  saveAutonomySettings: (body: Partial<AutonomySettings>) =>
    request<{ settings: AutonomySettings }>('/api/autonomy/settings', { method: 'PUT', body: JSON.stringify(body) }),
  startAutonomy: (body: { goal?: string } = {}) =>
    request<{ run: AutonomyRunView }>('/api/autonomy/start', { method: 'POST', body: JSON.stringify(body) }),
  stopAutonomy: (runId?: string) =>
    request<{ ok: boolean }>('/api/autonomy/stop', { method: 'POST', body: JSON.stringify(runId ? { runId } : {}) }),
};

export function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) return String((err as any).message);
  return String(err);
}
