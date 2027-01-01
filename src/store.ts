import { create } from 'zustand';
import { api, ApiError, apiErrorText } from './api';
import { applyLangToDocument, applyThemeToDocument, detectInitialLang, detectInitialTheme, type Theme } from './lib/dom';
import { applyAppearance } from './lib/appearance';
import { DEFAULT_APPEARANCE, normalizeAppearance, type Appearance } from '../shared/appearance';
import type { Lang } from './i18n';
import { makeT } from './i18n';
import { applyLiveEvent, deriveLive, emptyLive, type LiveSnapshot } from './lib/live';
import { checkVerifier, deriveKey, isSealed, makeVerifier, openText, randomSalt, sealText } from './lib/seal';
import { estimateMessageTokens, estimateTokens, formatTokens } from '../shared/tokens';
import type {
  AboutInfo,
  AgentMode,
  PrivacyStatus,
  Attachment,
  AuthStatus,
  EventFilter,
  LiveEvent,
  ModelPublic,
  PersonaPublic,
  PluginPublic,
  ProjectPublic,
  ProviderPublic,
  SessionPublic,
  SettingsPublic,
  SkillPublic,
  StoredMessage,
  UsageCapStatus,
  UsageDashboard,
} from '../shared/types';
import { DEFAULT_PROJECT_ID } from '../shared/constants';
import { BRAND_FALLBACK } from './brand';

export type View = 'chat' | 'agents' | 'terminal' | 're' | 'skills' | 'personas' | 'usage' | 'settings' | 'games' | 'pilot' | 'support';
export type SettingsTab = 'general' | 'appearance' | 'providers' | 'mcp' | 'plugins' | 'optimization' | 'privacy';

/**
 * The chat key. It exists only in this tab's memory: it is derived from the
 * passphrase in the browser and is never put in the store's persisted state, in
 * a cookie or in a request body. A reload asks for the passphrase again.
 */
let chatKey: CryptoKey | null = null;

/** Opens the sealed strings in a stored transcript. Unreadable rows stay locked. */
async function openMessages(list: StoredMessage[]): Promise<StoredMessage[]> {
  if (!chatKey || !list.some((m) => isSealed(m.content))) return list;
  const key = chatKey;
  return Promise.all(
    list.map(async (m) => {
      if (!isSealed(m.content)) return m;
      const opened = await openText(key, m.content);
      return { ...m, content: opened ?? '', meta: { ...(m.meta || {}), sealed: true, unreadable: opened === null } };
    }),
  );
}

/** Seals text for storage when a key is present; otherwise returns the text as-is. */
async function sealForStorage(text: string): Promise<string> {
  if (!chatKey) return text;
  return sealText(chatKey, text);
}
export type ToastKind = 'info' | 'success' | 'error' | 'warning';

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

export interface ConfirmRequest {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
  resolve: (ok: boolean) => void;
}

export interface AppState {
  booted: boolean;
  bootError: string | null;
  lang: Lang;
  theme: Theme;
  appearance: Appearance;
  view: View;
  settingsTab: SettingsTab;
  about: AboutInfo;
  aboutOpen: boolean;
  locked: boolean;
  auth: AuthStatus;
  authBusy: boolean;
  shortcutsOpen: boolean;
  modelPickerOpen: boolean;
  sessionSettingsOpen: boolean;
  sidebarOpen: boolean;
  sidebarCollapsed: boolean;
  liveOpen: boolean;
  rightTab: 'live' | 'files' | 'screen' | 'phone';
  /** Follow the agent's browser: open the Screen panel by itself when a page goes live. */
  screenAutoFollow: boolean;
  liveFilter: EventFilter;
  confirmReq: ConfirmRequest | null;
  toasts: Toast[];

  settings: SettingsPublic | null;
  providers: ProviderPublic[];
  models: ModelPublic[];
  personas: PersonaPublic[];
  skills: SkillPublic[];
  plugins: PluginPublic[];
  projects: ProjectPublic[];
  sessions: SessionPublic[];

  sessionsQuery: string;
  projectFilter: string | null;

  activeSessionId: string | null;
  messages: StoredMessage[];
  messagesLoading: boolean;
  live: LiveSnapshot;
  streamingText: string;
  streamingRunId: string | null;
  liveConnected: boolean;
  replay: { active: boolean; index: number; playing: boolean; speed: number } | null;
  filesVersion: number;

  draft: string;
  draftAttachments: Attachment[];
  draftModel: { providerId: string; modelId: string } | null;
  draftPersonaId: string | null;
  newChatMode: AgentMode;
  sending: boolean;
  stopping: boolean;

  usage: UsageDashboard | null;
  usageLoading: boolean;

  /** Locked-storage state. `locked` = the account has a lock; `unlocked` = key in this tab. */
  privacy: {
    loaded: boolean;
    locked: boolean;
    unlocked: boolean;
    since: number | null;
  };
  privacyStatus: PrivacyStatus | null;

  t: ReturnType<typeof makeT>;

  // Lifecycle & preferences
  boot: () => Promise<void>;
  unlock: (code: string) => Promise<boolean>;
  loginAccount: (email: string, password: string) => Promise<boolean>;
  signupAccount: (input: { email: string; password: string; name?: string; inviteCode?: string }) => Promise<boolean>;
  logout: () => Promise<void>;
  setAboutOpen: (open: boolean) => void;
  setLang: (lang: Lang) => Promise<void>;
  toggleLang: () => Promise<void>;
  setTheme: (theme: Theme) => void;
  toggleTheme: () => void;
  refreshAppearance: () => Promise<void>;
  setAppearance: (patch: Partial<Appearance>) => Promise<void>;
  resetAppearance: () => Promise<void>;
  setView: (view: View) => void;
  openSettings: (tab?: SettingsTab) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setShortcutsOpen: (open: boolean) => void;
  setModelPickerOpen: (open: boolean) => void;
  setSessionSettingsOpen: (open: boolean) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setSidebarCollapsed: (v: boolean) => void;
  setLiveOpen: (open: boolean) => void;
  toggleLiveOpen: () => void;
  setRightTab: (tab: 'live' | 'files' | 'screen' | 'phone') => void;
  setScreenAutoFollow: (on: boolean) => void;
  setLiveFilter: (f: EventFilter) => void;

  // Notifications & dialogs
  pushToast: (kind: ToastKind, message: string) => number;
  dismissToast: (id: number) => void;
  confirm: (opts: { title: string; message: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean }) => Promise<boolean>;
  resolveConfirm: (ok: boolean) => void;

  // Data loading
  refreshSessions: () => Promise<void>;
  loadPrivacy: () => Promise<void>;
  enableLock: (passphrase: string) => Promise<boolean>;
  unlockPrivacy: (passphrase: string) => Promise<boolean>;
  lockNow: () => void;
  disableLock: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  refreshProviders: () => Promise<void>;
  refreshModels: () => Promise<void>;
  refreshPersonas: () => Promise<void>;
  refreshSkills: () => Promise<void>;
  refreshPlugins: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  loadUsage: () => Promise<void>;
  setSessionsQuery: (q: string) => void;
  setProjectFilter: (id: string | null) => void;

  // Sessions & live
  selectSession: (id: string) => Promise<void>;
  newChat: (opts?: { personaId?: string; mode?: AgentMode; projectId?: string; private?: boolean }) => Promise<SessionPublic | null>;
  closeActiveSession: () => void;
  updateSession: (patch: Parameters<typeof api.updateSession>[1]) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  createProject: (name: string) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  refreshMessages: () => Promise<void>;
  handleEvent: (ev: LiveEvent) => void;
  resyncSession: () => Promise<void>;
  startReplay: () => void;
  exitReplay: () => void;
  replaySetIndex: (index: number) => void;
  replaySetPlaying: (playing: boolean) => void;
  replaySetSpeed: (speed: number) => void;

  // Composer & run controls
  setDraft: (text: string) => void;
  addDraftAttachments: (atts: Attachment[]) => void;
  removeDraftAttachment: (index: number) => void;
  clearDraftAttachments: () => void;
  setDraftModel: (m: { providerId: string; modelId: string } | null) => void;
  setDraftPersonaId: (id: string) => void;
  setNewChatMode: (mode: AgentMode) => void;
  selectModelForCurrent: (providerId: string, modelId: string) => Promise<void>;
  /** Shown when the free tier had to trim the request. */
  freeNotice: string | null;
  /** The account's daily allowance: shown when it is reached, cleared when it comes back. */
  usageCap: UsageCapStatus | null;
  loadUsageCap: () => Promise<void>;
  sendMessage: (text: string, attachments: Attachment[]) => Promise<boolean>;
  stopRun: () => Promise<void>;
  resolveApproval: (approvalId: string, decision: 'approve' | 'deny', remember?: boolean) => Promise<void>;
}

const LS_THEME = 'aias.theme';
const LS_LANG = 'aias.lang';
const LS_MODEL = 'aias.model';

function readLS(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLS(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function defaultPersonaIdFor(lang: Lang, personas: PersonaPublic[]): string {
  const preferred = personas.find((p) => p.id === `builtin-general-${lang}`) || personas.find((p) => p.id === 'builtin-general-en') || personas[0];
  return preferred?.id || 'builtin-general-en';
}

function pickDefaultModel(models: ModelPublic[], providerId?: string | null): { providerId: string; modelId: string } | null {
  if (!models.length) return null;
  const pool = providerId ? models.filter((m) => m.providerId === providerId) : models;
  const list = pool.length ? pool : models;
  const sorted = [...list].sort(
    (a, b) => Number(b.toolCalling) - Number(a.toolCalling) || a.inputPrice - b.inputPrice || a.createdAt - b.createdAt,
  );
  return { providerId: sorted[0].providerId, modelId: sorted[0].modelId };
}

function readStoredModel(models: ModelPublic[]): { providerId: string; modelId: string } | null {
  const raw = readLS(LS_MODEL);
  if (raw) {
    try {
      const m = JSON.parse(raw);
      if (m && typeof m.providerId === 'string' && typeof m.modelId === 'string') {
        const found = models.find((x) => x.providerId === m.providerId && x.modelId === m.modelId);
        if (found) return { providerId: found.providerId, modelId: found.modelId };
      }
    } catch {
      /* ignore */
    }
  }
  return pickDefaultModel(models);
}

// ---- Module-level SSE bookkeeping (not part of reactive state) -----------
let es: EventSource | null = null;
let esSessionId: string | null = null;
// Streamed text arrives as many small deltas. They are collected here and
// written to the store once per animation frame, so a fast stream paints
// smoothly instead of triggering a React render for every token.
let pendingDelta = '';
let pendingDeltaRunId: string | null = null;
let deltaFrame: number | null = null;

let seenEventSeqs = new Set<number>();
let sessionSwitchToken = 0;
let toastSeq = 0;
let msgTempSeq = -1;
/** Highest sequence number this tab has actually applied, used to resume after a gap. */
let lastSeenSeq = 0;
/** When the last event arrived, so a silent stream can be told apart from a stalled run. */
let lastEventAt = 0;
let resyncing = false;

function maxSeenSeq(): number {
  if (lastSeenSeq > 0) return lastSeenSeq;
  let max = 0;
  for (const seq of seenEventSeqs) if (seq > max) max = seq;
  return max;
}

function closeSSE(): void {
  if (es) {
    es.close();
    es = null;
  }
  esSessionId = null;
}

function connectSSE(sessionId: string, afterSeq: number): void {
  closeSSE();
  if (typeof EventSource === 'undefined') return;
  esSessionId = sessionId;
  lastSeenSeq = afterSeq;
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/live?after=${afterSeq}`;
  const source = new EventSource(url);
  es = source;
  let opened = false;
  source.onopen = () => {
    if (esSessionId !== sessionId) return;
    useApp.setState({ liveConnected: true });
    // A second open means the browser reconnected on its own after a drop, a
    // suspended tab or a server restart. Events that landed in the gap are only
    // in the database, so catch up instead of trusting the socket alone.
    if (opened) void useApp.getState().resyncSession();
    opened = true;
  };
  source.onerror = () => {
    if (esSessionId === sessionId) useApp.setState({ liveConnected: false });
  };
  source.onmessage = (e) => {
    try {
      const ev = JSON.parse(e.data) as LiveEvent;
      if (ev.seq > lastSeenSeq) lastSeenSeq = ev.seq;
      lastEventAt = Date.now();
      useApp.getState().handleEvent(ev);
    } catch {
      /* ignore malformed frame */
    }
  };
}

/**
 * Catches this tab up with the server after it was away: a closed tab, a frozen
 * mobile background, a dropped network or a restarted process. The run itself
 * never depended on the socket - it runs on the server - so the only thing that
 * can be wrong is this tab's picture of it. Two things are repaired here: the
 * events that were missed, and a local "running" state whose run is already over
 * (which would otherwise leave the composer stuck on Stop forever).
 */
function scheduleLiveRecovery(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const resync = () => void useApp.getState().resyncSession();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') resync();
  });
  window.addEventListener('online', resync);
  window.addEventListener('pageshow', (e) => {
    if ((e as PageTransitionEvent).persisted) resync();
  });
  // A stream that has gone quiet while the tab believes a run is active is
  // either a long tool call or a dead socket. Asking the server settles which.
  const watchdog = window.setInterval(() => {
    const state = useApp.getState();
    if (!state.activeSessionId || !state.live.active) return;
    if (Date.now() - lastEventAt < 120_000) return;
    resync();
  }, 30_000);
  window.addEventListener('beforeunload', () => window.clearInterval(watchdog));
}

// A session the user deleted must never come back into the list. A load that was
// already in flight when the delete landed would otherwise re-add it as a ghost
// row that only a reload clears.
const deletedSessionIds = new Set<string>();

function upsertSessionInList(list: SessionPublic[], session: SessionPublic): SessionPublic[] {
  if (deletedSessionIds.has(session.id)) return list;
  const idx = list.findIndex((s) => s.id === session.id);
  if (idx === -1) return [session, ...list];
  const copy = [...list];
  copy[idx] = { ...copy[idx], ...session };
  return copy;
}

function findSession(id: string | null): SessionPublic | undefined {
  if (!id) return undefined;
  return useApp.getState().sessions.find((s) => s.id === id);
}

export const useApp = create<AppState>()((set, get) => {
  // Same language the document was given before the first paint, so the
  // pre-auth screens and the studio itself never disagree about direction.
  const initialLang: Lang = detectInitialLang();
  const initialTheme = detectInitialTheme();

  return {
    booted: false,
    bootError: null,
    lang: initialLang,
    theme: initialTheme,
    appearance: DEFAULT_APPEARANCE,
    view: 'chat',
    settingsTab: 'general',
    about: BRAND_FALLBACK,
    aboutOpen: false,
    locked: false,
    auth: { required: false, authenticated: true },
    authBusy: false,
    shortcutsOpen: false,
    modelPickerOpen: false,
    sessionSettingsOpen: false,
    sidebarOpen: false,
    sidebarCollapsed: false,
    // Closed by default on phones and small tablets: the panel is a full-width
    // overlay there, and opening into it would hide the conversation.
    liveOpen: typeof window !== 'undefined' ? window.innerWidth >= 1100 : true,
    rightTab: 'live',
    screenAutoFollow: true,
    liveFilter: 'all',
    confirmReq: null,
    toasts: [],

    settings: null,
    providers: [],
    models: [],
    personas: [],
    skills: [],
    plugins: [],
    projects: [],
    sessions: [],

    sessionsQuery: '',
    projectFilter: null,

    activeSessionId: null,
    messages: [],
    messagesLoading: false,
    live: emptyLive(),
    streamingText: '',
    streamingRunId: null,
    liveConnected: false,
    replay: null,
    filesVersion: 0,

    draft: '',
    draftAttachments: [],
    draftModel: null,
    freeNotice: null as string | null,
    usageCap: null as UsageCapStatus | null,
    draftPersonaId: null,
    newChatMode: 'build',
    sending: false,
    stopping: false,

    usage: null,
    usageLoading: false,
    privacy: { loaded: false, locked: false, unlocked: false, since: null },
    privacyStatus: null,

    t: makeT(initialLang),

    // ---------------------------------------------------------------------
    // Lifecycle & preferences
    // ---------------------------------------------------------------------

    boot: async () => {
      applyThemeToDocument(initialTheme);
      let status: AuthStatus | null = null;
      try {
        // Both are needed before anything paints, so they go out together: one
        // round-trip saved is a second off a phone's first open.
        const [auth, about] = await Promise.all([
          api.getAuthStatus(),
          api.getAbout().catch(() => BRAND_FALLBACK),
        ]);
        status = auth;
        if (auth.required && !auth.authenticated) {
          set({ booted: true, bootError: null, locked: true, auth, about });
          return;
        }
        void get().loadPrivacy();
        // One call for the whole shell; the per-resource calls stay as the
        // fallback for an older server or a boot payload that fails.
        let settings: SettingsPublic;
        let providers: ProviderPublic[];
        let models: ModelPublic[];
        let personas: PersonaPublic[];
        let skills: SkillPublic[];
        let plugins: PluginPublic[];
        let projects: ProjectPublic[];
        let sessions: SessionPublic[];
        let bootPayload: Awaited<ReturnType<typeof api.boot>> | null = null;
        try {
          bootPayload = await api.boot();
        } catch {
          bootPayload = null;
        }
        if (bootPayload) {
          ({ settings, providers, models, personas, skills, plugins, projects, sessions } = bootPayload);
        } else {
          [settings, providers, models, personas, skills, plugins, projects, sessions] = await Promise.all([
            api.getSettings(),
            api.listProviders(),
            api.listModels(),
            api.listPersonas(),
            api.listSkills(),
            api.listPlugins().catch(() => [] as PluginPublic[]),
            api.listProjects(),
            api.listSessions(),
          ]);
        }
        const lang: Lang = settings.language === 'ar' ? 'ar' : 'en';
        applyLangToDocument(lang);
        writeLS(LS_LANG, lang);
        // The account's primary provider wins over this device's last pick, so
        // "make this my main provider" means every new chat, not one browser.
        const primaryDraft =
          settings.defaultProviderId && settings.defaultModelId &&
          models.some((m) => m.providerId === settings.defaultProviderId && m.modelId === settings.defaultModelId)
            ? { providerId: settings.defaultProviderId, modelId: settings.defaultModelId }
            : null;
        const draftModel = primaryDraft || readStoredModel(models);
        const draftPersonaId = defaultPersonaIdFor(lang, personas);
        set({
          booted: true,
          bootError: null,
          locked: false,
          auth,
          about,
          settings,
          providers,
          models,
          personas,
          skills,
          plugins,
          projects,
          sessions,
          lang,
          t: makeT(lang),
          draftModel,
          draftPersonaId,
        });
        // Resume the most recent chat automatically (but do not open the live sheet on mobile).
        if (sessions.length) {
          const mostRecent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
          void get().selectSession(mostRecent.id);
        }
      } catch (err) {
        if ((err as ApiError)?.code === 'AUTH_REQUIRED') {
          // Keep the status we already fetched: it carries canSignUp and mode,
          // and a bare object here made a signed-out visitor read "registration
          // is closed" even while the server had registration open.
          set({
            booted: true,
            bootError: null,
            locked: true,
            auth: status ? { ...status, required: true, authenticated: false } : { required: true, authenticated: false },
          });
          return;
        }
        set({ booted: true, bootError: apiErrorText(err, get().lang) });
      }
    },

    unlock: async (code) => {
      set({ authBusy: true });
      try {
        const res = await api.login({ code });
        const authenticated = !!res.status.authenticated;
        set({ authBusy: false, locked: !authenticated, auth: res.status });
        if (authenticated) {
          set({ booted: false, bootError: null });
          await get().boot();
          return true;
        }
        return false;
      } catch (err) {
        set({ authBusy: false });
        get().pushToast('error', apiErrorText(err, get().lang));
        return false;
      }
    },

    loginAccount: async (email, password) => {
      set({ authBusy: true });
      try {
        const res = await api.login({ email, password });
        const authenticated = !!res.status.authenticated;
        set({ authBusy: false, locked: !authenticated, auth: res.status });
        if (authenticated) {
          set({ booted: false, bootError: null });
          await get().boot();
          return true;
        }
        return false;
      } catch (err) {
        set({ authBusy: false });
        get().pushToast('error', apiErrorText(err, get().lang));
        return false;
      }
    },

    signupAccount: async (input) => {
      set({ authBusy: true });
      try {
        const res = await api.signup(input);
        const authenticated = !!res.status.authenticated;
        set({ authBusy: false, locked: !authenticated, auth: res.status });
        if (authenticated) {
          set({ booted: false, bootError: null });
          await get().boot();
          return true;
        }
        return false;
      } catch (err) {
        set({ authBusy: false });
        get().pushToast('error', apiErrorText(err, get().lang));
        return false;
      }
    },

    logout: async () => {
      try {
        const res = await api.logout();
        set({
          locked: res.status.required,
          auth: res.status,
          booted: true,
          activeSessionId: null,
          sessions: [],
          messages: [],
          settings: null,
        });
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    setAboutOpen: (open) => set({ aboutOpen: open }),

    setLang: async (lang) => {
      const prev = get().lang;
      if (prev === lang) return;
      applyLangToDocument(lang);
      writeLS(LS_LANG, lang);
      set({ lang, t: makeT(lang) });
      try {
        const settings = await api.patchSettings({ language: lang });
        set({ settings });
      } catch (err) {
        applyLangToDocument(prev);
        set({ lang: prev, t: makeT(prev) });
        get().pushToast('error', apiErrorText(err, prev));
      }
    },

    toggleLang: async () => {
      await get().setLang(get().lang === 'en' ? 'ar' : 'en');
    },

    setTheme: (theme) => {
      applyThemeToDocument(theme);
      writeLS(LS_THEME, theme);
      set({ theme });
    },

    toggleTheme: () => {
      get().setTheme(get().theme === 'dark' ? 'light' : 'dark');
    },

    refreshAppearance: async () => {
      try {
        const raw = await api.getAppearance();
        const next = normalizeAppearance(raw);
        applyAppearance(next);
        set({ appearance: next });
      } catch {
        applyAppearance(get().appearance);
      }
    },

    setAppearance: async (patch) => {
      const next = normalizeAppearance({ ...get().appearance, ...patch });
      applyAppearance(next);
      set({ appearance: next });
      try {
        const saved = normalizeAppearance(await api.saveAppearance(next));
        applyAppearance(saved);
        set({ appearance: saved });
      } catch {
        /* keep the local preview; the next load restores the account value */
      }
    },

    resetAppearance: async () => {
      await get().setAppearance(DEFAULT_APPEARANCE);
    },

    setView: (view) => {
      set({ view, sidebarOpen: false });
      if (view === 'usage') void get().loadUsage();
    },

    openSettings: (tab = 'general') => {
      set({ view: 'settings', settingsTab: tab, sidebarOpen: false });
    },

    setSettingsTab: (tab) => set({ settingsTab: tab }),
    setShortcutsOpen: (open) => set({ shortcutsOpen: open }),
    setModelPickerOpen: (open) => set({ modelPickerOpen: open }),
    setSessionSettingsOpen: (open) => set({ sessionSettingsOpen: open }),
    setSidebarOpen: (open) => set({ sidebarOpen: open }),
    toggleSidebarCollapsed: () => set({ sidebarCollapsed: !get().sidebarCollapsed }),
    setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),

    setLiveOpen: (open) => {
      set({ liveOpen: open });
      if (open) set({ rightTab: 'live' });
    },
    toggleLiveOpen: () => {
      const next = !get().liveOpen;
      set({ liveOpen: next, ...(next ? { rightTab: 'live' as const } : {}) });
    },
    setRightTab: (tab) => set({ rightTab: tab, liveOpen: true }),
    setScreenAutoFollow: (on) => set({ screenAutoFollow: on }),
    setLiveFilter: (f) => set({ liveFilter: f }),

    // ---------------------------------------------------------------------
    // Notifications & dialogs
    // ---------------------------------------------------------------------

    pushToast: (kind, message) => {
      const id = ++toastSeq;
      set({ toasts: [...get().toasts, { id, kind, message }].slice(-5) });
      const ttl = kind === 'error' ? 6500 : 4200;
      setTimeout(() => get().dismissToast(id), ttl);
      return id;
    },

    dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

    confirm: (opts) =>
      new Promise<boolean>((resolve) => {
        set({
          confirmReq: {
            title: opts.title,
            message: opts.message,
            confirmLabel: opts.confirmLabel || 'OK',
            cancelLabel: opts.cancelLabel || 'Cancel',
            danger: !!opts.danger,
            resolve,
          },
        });
      }),

    resolveConfirm: (ok) => {
      const req = get().confirmReq;
      set({ confirmReq: null });
      req?.resolve(ok);
    },

    // ---------------------------------------------------------------------
    // Data loading
    // ---------------------------------------------------------------------

    refreshSessions: async () => {
      try {
        const sessions = await api.listSessions();
        set({ sessions });
      } catch (err) {
        if ((err as ApiError)?.code === 'NETWORK') get().pushToast('error', get().t('toast.offline'));
      }
    },

    refreshSettings: async () => {
      try {
        const settings = await api.getSettings();
        set({ settings });
      } catch {
        /* ignore */
      }
    },

    refreshProviders: async () => {
      try {
        set({ providers: await api.listProviders() });
      } catch {
        /* ignore */
      }
    },

    refreshModels: async () => {
      try {
        const models = await api.listModels();
        const state = get();
        let draftModel = state.draftModel;
        const stillValid = draftModel && models.some((m) => m.providerId === draftModel!.providerId && m.modelId === draftModel!.modelId);
        if (!stillValid) draftModel = pickDefaultModel(models);
        set({ models, draftModel });
      } catch {
        /* ignore */
      }
    },

    refreshPersonas: async () => {
      try {
        set({ personas: await api.listPersonas() });
      } catch {
        /* ignore */
      }
    },

    refreshSkills: async () => {
      try {
        set({ skills: await api.listSkills() });
      } catch {
        /* ignore */
      }
    },

    refreshPlugins: async () => {
      try {
        set({ plugins: await api.listPlugins() });
      } catch {
        /* ignore */
      }
    },

    refreshProjects: async () => {
      try {
        set({ projects: await api.listProjects() });
      } catch {
        /* ignore */
      }
    },

    loadUsageCap: async () => {
      try {
        const cap = await api.getUsageCap();
        set({ usageCap: cap.capped ? cap : null });
      } catch {
        /* the state is also pushed by the run's own events */
      }
    },

    loadUsage: async () => {
      set({ usageLoading: true });
      try {
        const usage = await api.getUsageDashboard();
        set({ usage, usageLoading: false });
      } catch (err) {
        set({ usageLoading: false });
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    setSessionsQuery: (q) => set({ sessionsQuery: q }),
    setProjectFilter: (id) => set({ projectFilter: id }),

    // ---------------------------------------------------------------------
    // Sessions & live
    // ---------------------------------------------------------------------

    selectSession: async (id) => {
      const token = ++sessionSwitchToken;
      set({
        activeSessionId: id,
        messages: [],
        messagesLoading: true,
        live: emptyLive(),
        streamingText: '',
        streamingRunId: null,
        liveConnected: false,
        replay: null,
        stopping: false,
        sessionSettingsOpen: false,
      });
      sessionSwitchToken = token;
      seenEventSeqs = new Set<number>();
      lastSeenSeq = 0;
      lastEventAt = Date.now();
      closeSSE();
      try {
        const [session, stored, evRes] = await Promise.all([api.getSession(id), api.getMessages(id), api.getEvents(id, 0, 4000)]);
        const messages = await openMessages(stored);
        if (get().activeSessionId !== id || sessionSwitchToken !== token || deletedSessionIds.has(id)) return;
        const events = evRes.events || [];
        for (const ev of events) if (ev.seq > 0) seenEventSeqs.add(ev.seq);
        let live = deriveLive(events);
        live = { ...live, events };
        // Reconcile with authoritative server state.
        live.active = !!session.active;
        if (session.active && evRes.pendingApprovals?.length) {
          live.pendingApprovals = evRes.pendingApprovals;
        } else if (session.pendingApprovals?.length) {
          live.pendingApprovals = session.pendingApprovals;
        } else if (!session.active) {
          live.pendingApprovals = [];
        }
        if (session.usage) live.usage = session.usage;
        if (!session.active && live.status.state !== 'idle') {
          const st = live.lastRunStatus || (live.error ? 'error' : 'idle');
          live.status = {
            state: live.error
              ? 'error'
              : st === 'stopped'
                ? 'stopped'
                : st === 'budget'
                  ? 'budget'
                  : st === 'capped'
                    ? 'capped'
                    : live.lastRunStatus
                      ? 'done'
                      : 'idle',
          };
        }
        set((s) => ({
          messages,
          messagesLoading: false,
          live,
          sessions: upsertSessionInList(s.sessions, session),
          newChatMode: session.mode,
          draftPersonaId: session.personaId,
          liveConnected: false,
        }));
        const afterSeq = events.reduce((m, e) => (e.seq > m ? e.seq : m), 0);
        connectSSE(id, afterSeq > 0 ? afterSeq : (evRes.lastSeq ?? 0));
        void get().loadUsageCap();
      } catch (err) {
        if (sessionSwitchToken !== token) return;
        set({ messagesLoading: false });
        get().pushToast('error', apiErrorText(err, get().lang));
        if ((err as ApiError)?.status === 404) {
          get().closeActiveSession();
          void get().refreshSessions();
        }
      }
    },

    loadPrivacy: async () => {
      try {
        const status = await api.privacyStatus();
        set({
          privacyStatus: status,
          privacy: { loaded: true, locked: status.locked, unlocked: !!chatKey, since: status.since },
        });
      } catch {
        set((s) => ({ privacy: { ...s.privacy, loaded: true } }));
      }
    },

    enableLock: async (passphrase) => {
      const lang = get().lang;
      if (passphrase.trim().length < 8) {
        get().pushToast('warning', get().t('privacy.passShort'));
        return false;
      }
      try {
        const salt = randomSalt();
        const key = await deriveKey(passphrase, salt);
        const verifier = await makeVerifier(key);
        await api.setLock({ salt, verifier });
        chatKey = key;
        await get().loadPrivacy();
        get().pushToast('success', get().t('privacy.lockedToast'));
        return true;
      } catch (err) {
        get().pushToast('error', apiErrorText(err, lang));
        return false;
      }
    },

    unlockPrivacy: async (passphrase) => {
      const status = get().privacyStatus || (await api.privacyStatus().catch(() => null));
      if (!status || !status.salt || !status.verifier) return false;
      try {
        const key = await deriveKey(passphrase, status.salt);
        if (!(await checkVerifier(key, status.verifier))) {
          get().pushToast('error', get().t('privacy.wrongPass'));
          return false;
        }
        chatKey = key;
        set((s) => ({ privacy: { ...s.privacy, loaded: true, locked: true, unlocked: true, since: status.since } }));
        get().pushToast('success', get().t('privacy.unlockedToast'));
        await get().refreshMessages();
        return true;
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
        return false;
      }
    },

    lockNow: () => {
      chatKey = null;
      set((s) => ({ privacy: { ...s.privacy, unlocked: false } }));
      void get().refreshMessages();
      get().pushToast('info', get().t('privacy.relockedToast'));
    },

    disableLock: async () => {
      try {
        const res = await api.clearLock();
        chatKey = null;
        await get().loadPrivacy();
        get().pushToast('warning', res.warning || get().t('privacy.disabledToast'));
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    newChat: async (opts = {}) => {
      const state = get();
      const t = state.t;
      const personaId = opts.personaId || state.draftPersonaId || defaultPersonaIdFor(state.lang, state.personas);
      const persona = state.personas.find((p) => p.id === personaId);
      let model = state.draftModel;
      const personaModel = persona?.defaultProviderId && persona?.defaultModelId ? { providerId: persona.defaultProviderId, modelId: persona.defaultModelId } : null;
      if (personaModel && state.models.some((m) => m.providerId === personaModel.providerId && m.modelId === personaModel.modelId)) {
        model = personaModel;
      }
      // The account's primary provider wins for a new chat unless this device
      // already picked a model by hand.
      const primaryModel = state.settings?.defaultProviderId && state.settings?.defaultModelId
        ? { providerId: state.settings.defaultProviderId, modelId: state.settings.defaultModelId }
        : null;
      if (!state.draftModel && primaryModel && state.models.some((m) => m.providerId === primaryModel.providerId && m.modelId === primaryModel.modelId)) {
        model = primaryModel;
      }
      if (!model || !state.models.some((m) => m.providerId === model!.providerId && m.modelId === model!.modelId)) {
        model = pickDefaultModel(state.models);
      }
      const mode = opts.mode || state.newChatMode || 'build';
      try {
        const session = await api.createSession({
          mode,
          personaId,
          projectId: opts.projectId || state.projectFilter || undefined,
          providerId: model?.providerId || null,
          modelId: model?.modelId || null,
          private: opts.private === true,
        });
        set((s) => ({ sessions: [session, ...s.sessions.filter((x) => x.id !== session.id)], view: 'chat', sidebarOpen: false }));
        await get().selectSession(session.id);
        return session;
      } catch (err) {
        get().pushToast('error', apiErrorText(err, state.lang));
        return null;
      }
    },

    closeActiveSession: () => {
      sessionSwitchToken++;
      closeSSE();
      seenEventSeqs = new Set<number>();
      lastSeenSeq = 0;
      set({
        activeSessionId: null,
        messages: [],
        messagesLoading: false,
        live: emptyLive(),
        streamingText: '',
        streamingRunId: null,
        liveConnected: false,
        replay: null,
        stopping: false,
        sessionSettingsOpen: false,
      });
    },

    updateSession: async (patch) => {
      const id = get().activeSessionId;
      if (!id) return;
      const t = get().t;
      try {
        const updated = await api.updateSession(id, patch);
        set((s) => ({ sessions: upsertSessionInList(s.sessions, updated) }));
        if (patch.mode) set({ newChatMode: patch.mode });
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    deleteSession: async (id) => {
      try {
        await api.deleteSession(id);
        deletedSessionIds.add(id);
        set((s) => ({ sessions: s.sessions.filter((x) => x.id !== id) }));
        if (get().activeSessionId === id) get().closeActiveSession();
        get().pushToast('success', get().t('toast.sessionDeleted'));
        if (get().view === 'usage') void get().loadUsage();
        void get().loadUsageCap();
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    renameSession: async (id, title) => {
      try {
        const updated = await api.updateSession(id, { title: title.trim() });
        set((s) => ({ sessions: upsertSessionInList(s.sessions, updated) }));
        get().pushToast('success', get().t('chat.renamed'));
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    createProject: async (name) => {
      const clean = name.trim();
      if (!clean) return;
      try {
        const project = await api.createProject(clean);
        set((s) => ({ projects: [...s.projects, project] }));
        get().pushToast('success', get().t('common.done'));
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    deleteProject: async (id) => {
      try {
        await api.deleteProject(id);
        set((s) => ({ projects: s.projects.filter((p) => p.id !== id), projectFilter: s.projectFilter === id ? null : s.projectFilter }));
        if (get().activeSessionId && !findSession(get().activeSessionId)) get().closeActiveSession();
        void get().refreshSessions();
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    refreshMessages: async () => {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        const messages = await openMessages(await api.getMessages(id));
        if (get().activeSessionId !== id) return;
        set({ messages });
      } catch {
        /* keep what we have */
      }
    },

    handleEvent: (ev) => {
      // Streaming text is coalesced below; these hold it between frames.
      // (Declared per store instance so two tabs never share a buffer.)
      lastEventAt = Date.now();

      const state = get();
      if (ev.sessionId !== state.activeSessionId) return;
      const evSessionId = ev.sessionId;

      // Ephemeral streamed text (never persisted, never fabricated).
      if (ev.type === 'assistant_delta') {
        const runId = ev.data?.runId || null;
        // One state write per frame, not one per delta. A delta every few
        // milliseconds used to mean a React render for each one; batching them
        // into the next paint keeps the text smooth and the main thread free.
        pendingDelta += String(ev.data?.delta || '');
        if (pendingDeltaRunId === null) pendingDeltaRunId = runId;
        if (!deltaFrame) {
          const apply = () => {
            deltaFrame = null;
            const chunk = pendingDelta;
            const run = pendingDeltaRunId;
            pendingDelta = '';
            pendingDeltaRunId = null;
            if (!chunk) return;
            set((s) => {
              const sameRun = !s.streamingRunId || s.streamingRunId === run;
              return {
                streamingText: (sameRun ? s.streamingText : '') + chunk,
                streamingRunId: run,
              };
            });
          };
          deltaFrame =
            typeof requestAnimationFrame === 'function'
              ? requestAnimationFrame(apply)
              : (setTimeout(apply, 16) as unknown as number);
        }
        return;
      }

      if (ev.seq > 0) {
        if (seenEventSeqs.has(ev.seq)) return;
        seenEventSeqs.add(ev.seq);
      }

      const live = applyLiveEvent(state.live, ev);
      const patch: Partial<AppState> = { live };

      // The agent opened a page: bring the screen up by itself, unless the user
      // turned auto-follow off.
      if (ev.type === 'browser_active' && state.screenAutoFollow) {
        patch.liveOpen = true;
        patch.rightTab = 'screen';
      }

      switch (ev.type) {
        case 'run_started': {
          patch.streamingText = '';
          patch.streamingRunId = ev.data?.runId || null;
          patch.stopping = false;
          patch.replay = null;
          break;
        }
        case 'assistant_message': {
          const idNum = Number(ev.data?.messageId);
          const exists = Number.isFinite(idNum) && state.messages.some((m) => m.id === idNum);
          if (!exists) {
            const msg: StoredMessage = {
              id: Number.isFinite(idNum) ? idNum : msgTempSeq--,
              sessionId: evSessionId,
              role: 'assistant',
              content: String(ev.data?.content || ''),
              toolCalls: ev.data?.toolCalls || undefined,
              usage: ev.data?.usage || null,
              tokensEst: estimateTokens(String(ev.data?.content || '')),
              meta: { round: ev.data?.round },
              createdAt: ev.ts,
            };
            patch.messages = [...state.messages, msg];
          }
          patch.streamingText = '';
          patch.streamingRunId = null;
          // A locked chat stores the reply as ciphertext produced here: the server
          // streamed it but never had a copy it could keep.
          if (chatKey && String(ev.data?.content || '')) {
            const text = String(ev.data?.content || '');
            void (async () => {
              try {
                const cipher = await sealForStorage(text);
                await api.sealMessage(evSessionId, { role: 'assistant', cipher, tokensEst: estimateTokens(text) });
              } catch {
                /* the reply is still on screen; storing it is best effort */
              }
            })();
          }
          break;
        }
        case 'user_message': {
          const idNum = Number(ev.data?.messageId);
          const exists = Number.isFinite(idNum) && state.messages.some((m) => m.id === idNum);
          if (!exists) {
            const atts: Attachment[] = Array.isArray(ev.data?.attachments)
              ? ev.data.attachments.map((a: any) => ({ type: a.type, name: a.name, mime: a.mime, size: a.size }))
              : [];
            const msg: StoredMessage = {
              id: Number.isFinite(idNum) ? idNum : msgTempSeq--,
              sessionId: evSessionId,
              role: 'user',
              content: String(ev.data?.content || ''),
              attachments: atts.length ? atts : undefined,
              tokensEst: estimateMessageTokens({ role: 'user', content: String(ev.data?.content || ''), attachments: atts }),
              createdAt: ev.ts,
            };
            patch.messages = [...state.messages, msg];
          }
          break;
        }
        case 'tool_result': {
          const idNum = Number(ev.data?.messageId);
          const exists = Number.isFinite(idNum) && state.messages.some((m) => m.id === idNum);
          const callId = String(ev.data?.callId || '');
          const dupTool = state.messages.some((m) => m.role === 'tool' && m.toolCallId === callId);
          if (!exists && !dupTool && callId) {
            const msg: StoredMessage = {
              id: Number.isFinite(idNum) ? idNum : msgTempSeq--,
              sessionId: evSessionId,
              role: 'tool',
              content: String(ev.data?.output || ''),
              toolCallId: callId,
              name: String(ev.data?.name || 'tool'),
              tokensEst: estimateTokens(String(ev.data?.output || '')),
              meta: {
                isError: !!ev.data?.isError,
                durationMs: ev.data?.durationMs,
                truncated: !!ev.data?.truncated,
                originalChars: ev.data?.originalChars,
                ...(ev.data?.imageUrl ? { imageUrl: String(ev.data.imageUrl) } : {}),
              },
              createdAt: ev.ts,
            };
            patch.messages = [...state.messages, msg];
          }
          break;
        }
        case 'title': {
          const title = String(ev.data?.title || '');
          if (title) {
            patch.sessions = state.sessions.map((s) => (s.id === evSessionId ? { ...s, title } : s));
          }
          break;
        }
        case 'persona_changed': {
          const personaId = String(ev.data?.personaId || '');
          if (personaId) patch.sessions = state.sessions.map((s) => (s.id === evSessionId ? { ...s, personaId } : s));
          break;
        }
        case 'file_diff':
        case 'preview': {
          patch.filesVersion = state.filesVersion + 1;
          break;
        }
        case 'usage': {
          const su = ev.data?.sessionUsage;
          if (su) {
            patch.sessions = state.sessions.map((s) => (s.id === evSessionId ? { ...s, usage: su } : s));
          }
          break;
        }
        case 'budget_warning': {
          const level = String(ev.data?.level || 'warning');
          const ratio = Math.round((Number(ev.data?.ratio) || 0) * 100);
          if (level === 'exceeded') {
            patch.toasts = [
              ...state.toasts,
              {
                id: ++toastSeq,
                kind: 'error' as const,
                message: state.t('chat.budgetExceeded', {
                  used: formatTokens(ev.data?.tokensUsed),
                  budget: formatTokens(ev.data?.budget),
                }),
              },
            ].slice(-5);
          } else {
            patch.toasts = [
              ...state.toasts,
              { id: ++toastSeq, kind: 'warning' as const, message: state.t('chat.budgetAlmost', { percent: ratio }) },
            ].slice(-5);
          }
          break;
        }
        case 'error': {
          // Errors are shown inline in the chat and in the Live panel; also toast once.
          const message = String(
            (state.lang === 'ar' && ev.data?.messageAr) || ev.data?.message || state.t('common.unknownError'),
          );
          patch.toasts = [...state.toasts, { id: ++toastSeq, kind: 'error' as const, message }].slice(-5);
          break;
        }
        case 'notice': {
          const lang = state.lang;
          const text = String((lang === 'ar' ? ev.data?.messageAr : ev.data?.messageEn) || ev.data?.messageAr || ev.data?.messageEn || '');
          if (ev.data?.code === 'USAGE_CAP') {
            // The daily allowance is a state of its own: the chat shows it until
            // the allowance comes back, not a one-off note that scrolls away.
            patch.usageCap = {
              capped: true,
              reason: (ev.data?.reason as 'tokens' | 'cost' | null) ?? null,
              tokensUsed: Number(ev.data?.tokensUsed) || 0,
              tokensLimit: Number(ev.data?.tokensLimit) || 0,
              costUsed: Number(ev.data?.costUsed) || 0,
              costLimit: Number(ev.data?.costLimit) || 0,
              day: String(ev.data?.day || ''),
              resetAt: Number(ev.data?.resetAt) || 0,
              source: 'account',
              messageAr: String(ev.data?.messageAr || ''),
              messageEn: String(ev.data?.messageEn || ''),
            };
            break;
          }
          if (text) {
            patch.freeNotice = text;
            patch.toasts = [...state.toasts, { id: ++toastSeq, kind: 'warning' as const, message: text }].slice(-5);
          }
          break;
        }
        case 'run_finished': {
          patch.streamingText = '';
          patch.streamingRunId = null;
          patch.stopping = false;
          patch.filesVersion = state.filesVersion + 1;
          break;
        }
        case 'compaction': {
          // Refresh session memory/compactedCount in the background.
          void api
            .getSession(evSessionId)
            .then((sess) => {
              if (get().activeSessionId === evSessionId) set((s) => ({ sessions: upsertSessionInList(s.sessions, sess) }));
            })
            .catch(() => undefined);
          break;
        }
        default:
          break;
      }
      set(patch);

      if (ev.type === 'run_finished') {
        // Canonical refresh once the run settles (messages include real attachment data, tool rows, usage).
        void (async () => {
          const id = evSessionId;
          try {
            const [storedMessages, sessions, session] = await Promise.all([api.getMessages(id), api.listSessions(), api.getSession(id)]);
            const messages = await openMessages(storedMessages);
            if (get().activeSessionId !== id) {
              set({ sessions });
              return;
            }
            set((s) => {
              const fresh = sessions.length ? sessions : s.sessions;
              const found = fresh.find((x) => x.id === id);
              return {
                messages,
                sessions: fresh,
                live: {
                  ...s.live,
                  active: false,
                  pendingApprovals: [],
                  usage: found?.usage || session.usage || s.live.usage,
                },
              };
            });
          } catch {
            /* keep live state */
          }
        })();
        if (get().view === 'usage') void get().loadUsage();
        void get().loadUsageCap();
      }
    },

    resyncSession: async () => {
      const id = get().activeSessionId;
      if (!id || resyncing) return;
      resyncing = true;
      try {
        const after = maxSeenSeq();
        const [evRes, session] = await Promise.all([api.getEvents(id, after, 4000), api.getSession(id)]);
        if (get().activeSessionId !== id) return;
        for (const ev of evRes.events || []) get().handleEvent(ev);
        const stillRunning = !!session.active || !!evRes.active;
        const lookedRunning = get().live.active || !!get().streamingRunId;
        if (stillRunning) {
          // The run is real and still going; only this tab's socket was wrong.
          set((s) => ({ live: { ...s.live, active: true } }));
        } else if (lookedRunning) {
          // The run ended while this tab was away. Settle it here so the composer
          // never sits on a Stop button for a run that no longer exists.
          const finished = [...(get().live.events || [])].reverse().find((ev) => ev.type === 'run_finished');
          const status = String(finished?.data?.status || 'interrupted');
          set((s) => ({
            streamingText: '',
            streamingRunId: null,
            stopping: false,
            live: {
              ...s.live,
              active: false,
              pendingApprovals: [],
              lastRunStatus: s.live.lastRunStatus || status,
              status: { state: status === 'done' ? 'done' : status === 'error' ? 'error' : 'stopped' },
            },
          }));
          // And show what it produced.
          void get().refreshMessages();
          void get().refreshSessions();
        }
        if (!get().liveConnected) connectSSE(id, maxSeenSeq());
      } catch {
        /* offline: the next reconnect or visibility change tries again */
      } finally {
        resyncing = false;
      }
    },

    startReplay: () => {
      const events = get().live.events;
      if (!events.length) return;
      set({ replay: { active: true, index: events.length - 1, playing: false, speed: 1 }, liveFilter: 'all' });
    },

    exitReplay: () => set({ replay: null }),

    replaySetIndex: (index) => {
      const r = get().replay;
      if (!r) return;
      const max = Math.max(0, get().live.events.length - 1);
      set({ replay: { ...r, index: Math.max(0, Math.min(max, index)) } });
    },

    replaySetPlaying: (playing) => {
      const r = get().replay;
      if (!r) return;
      set({ replay: { ...r, playing } });
    },

    replaySetSpeed: (speed) => {
      const r = get().replay;
      if (!r) return;
      set({ replay: { ...r, speed } });
    },

    // ---------------------------------------------------------------------
    // Composer & run controls
    // ---------------------------------------------------------------------

    setDraft: (text) => set({ draft: text }),

    addDraftAttachments: (atts) => set((s) => ({ draftAttachments: [...s.draftAttachments, ...atts].slice(0, 8) })),

    removeDraftAttachment: (index) => set((s) => ({ draftAttachments: s.draftAttachments.filter((_, i) => i !== index) })),

    clearDraftAttachments: () => set({ draftAttachments: [] }),

    setDraftModel: (m) => {
      set({ draftModel: m });
      if (m) writeLS(LS_MODEL, JSON.stringify(m));
    },

    setDraftPersonaId: (id) => set({ draftPersonaId: id }),

    setNewChatMode: (mode) => set({ newChatMode: mode }),

    selectModelForCurrent: async (providerId, modelId) => {
      get().setDraftModel({ providerId, modelId });
      const id = get().activeSessionId;
      if (id) {
        try {
          const updated = await api.updateSession(id, { providerId, modelId });
          set((s) => ({ sessions: upsertSessionInList(s.sessions, updated) }));
        } catch (err) {
          get().pushToast('error', apiErrorText(err, get().lang));
        }
      }
    },

    sendMessage: async (text, attachments) => {
      const state = get();
      if (state.sending) return false;
      const clean = text.replace(/\r\n/g, '\n');
      if (!clean.trim() && attachments.length === 0) return false;
      // A locked account with no key in this tab cannot send anything: the
      // browser is the only place the key exists, so sending would reach the
      // server as plaintext and be refused. Open the passphrase card instead of
      // letting that come back as an error.
      if (state.privacy.locked && !chatKey) {
        get().pushToast(
          'warning',
          get().lang === 'ar'
            ? 'الحساب مقفول. افتح القفل بكلمة السر الأول عشان تقدر تبعت.'
            : 'The account is locked. Unlock it with your passphrase before sending.',
        );
        get().openSettings('privacy');
        return false;
      }
      set({ sending: true });
      try {
        let sessionId = get().activeSessionId;
        if (!sessionId) {
          const session = await get().newChat();
          if (!session) return false;
          sessionId = session.id;
        }
        const locked = !!chatKey;
        const body: Parameters<typeof api.sendMessage>[1] = { content: clean, attachments, language: get().lang };
        if (locked) {
          // The sealed copy is what goes to disk; the plaintext below is used for
          // this one run and never stored. The transcript travels with it because
          // the server cannot read what it saved.
          body.contentCipher = await sealForStorage(clean);
          body.history = [
            ...get().messages
              .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
              .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
            { role: 'user' as const, content: clean },
          ];
        }
        const res = await api.sendMessage(sessionId, body);
        set({ draft: '', draftAttachments: [] });
        // Mark the session active immediately so the composer switches to Stop even before the SSE event lands.
        // The SSE run_started/status events will confirm.
        void res;
        return true;
      } catch (err) {
        const lang = get().lang;
        get().pushToast('error', apiErrorText(err, lang));
        // A refused send because of the daily cap: show the allowance state, not
        // just a toast, so the reason and the reset time stay on screen.
        if (err instanceof ApiError && err.code === 'USAGE_CAP') void get().loadUsageCap();
        return false;
      } finally {
        set({ sending: false });
      }
    },

    stopRun: async () => {
      const id = get().activeSessionId;
      if (!id) return;
      set({ stopping: true });
      try {
        await api.stopSession(id);
        // If the run never reports back (a provider that ignores the abort), leave
        // the streaming state anyway so the composer is usable again.
        window.setTimeout(() => {
          const s = get();
          if (!s.stopping) return;
          set({ stopping: false, streamingText: '', streamingRunId: null });
        }, 6000);
        const stopToast = get().pushToast('info', get().t('toast.stopSent'));
        // The toast is about a stop that is in progress; the moment the run
        // reports stopped there is nothing left to tell him, so it goes then,
        // not on a timer that outlives the stop.
        const clearWhenStopped = () => {
          if (!get().stopping) {
            get().dismissToast(stopToast);
            return;
          }
          window.setTimeout(clearWhenStopped, 250);
        };
        window.setTimeout(clearWhenStopped, 250);
      } catch (err) {
        set({ stopping: false });
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },

    resolveApproval: async (approvalId, decision, remember = false) => {
      const id = get().activeSessionId;
      if (!id) return;
      try {
        await api.resolveApproval(id, approvalId, decision, remember);
        get().pushToast('info', get().t('toast.approvalSent'));
      } catch (err) {
        get().pushToast('error', apiErrorText(err, get().lang));
      }
    },
  };
});

export function selectActiveSession(state: AppState): SessionPublic | undefined {
  return state.activeSessionId ? state.sessions.find((s) => s.id === state.activeSessionId) : undefined;
}

export function useActiveSession(): SessionPublic | undefined {
  return useApp((s) => (s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) : undefined));
}

export function useT() {
  return useApp((s) => s.t);
}

export function filterSessions(
  sessions: SessionPublic[],
  sessionsQuery: string,
  projectFilter: string | null,
): SessionPublic[] {
  const q = sessionsQuery.trim().toLowerCase();
  return sessions
    .filter((s) => (projectFilter ? s.projectId === projectFilter : true))
    .filter((s) => {
      if (!q) return true;
      const title = (s.title || '').toLowerCase();
      const model = (s.modelId || '').toLowerCase();
      return title.includes(q) || model.includes(q);
    });
}

export function selectVisibleSessions(state: AppState): SessionPublic[] {
  return filterSessions(state.sessions, state.sessionsQuery, state.projectFilter);
}

export function useModelLabel(): (providerId: string | null | undefined, modelId: string | null | undefined) => string {
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  return (providerId, modelId) => {
    if (!providerId || !modelId) return '';
    const m = models.find((x) => x.providerId === providerId && x.modelId === modelId);
    if (m) return m.displayName || m.modelId;
    const p = providers.find((x) => x.id === providerId);
    return p ? `${modelId}` : modelId;
  };
}

export { DEFAULT_PROJECT_ID, findSession, scheduleLiveRecovery };
