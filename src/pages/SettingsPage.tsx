import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Users, BarChart3, CheckCircle2, Cog, Database, Download, Eye, EyeOff, Globe, Info, KeyRound, Keyboard, Laptop, Languages, Loader2, Monitor, Moon, Pencil, PlugZap, Plus, Puzzle, RefreshCw, Search, Server, Settings as SettingsIcon, ShieldCheck, ShieldOff, Smartphone, Sparkles, Sun, Trash2, XCircle, Zap, UserPlus, LogOut, Palette, Plug } from 'lucide-react';
import { api, apiErrorText, type DevicePublic } from '../api';
import { useApp } from '../store';
import type { AuthUser } from '../../shared/types';
import { ProviderForm } from '../components/ProviderForm';
import { PluginsPanel } from '../components/PluginsPanel';
import { ModelEditModal } from '../components/ModelEditModal';
import { AutonomyCard } from '../components/Autonomy';
import { NotificationsCard } from '../components/Notifications';
import { cx, formatDateTime } from '../lib/format';
import { PROTOCOL_LABELS, type ModelPublic, type ProviderPublic, type ReToolStatus, type TestConnectionResult } from '../../shared/types';
import type { I18nKey } from '../i18n';
import { toolLabel } from '../i18n';
import { ACCENT_CHOICES, BACKDROP_CHOICES } from '../../shared/appearance';
import { PrivacyTab } from './PrivacyPage';

/**
 * A provider row used to print whatever the upstream returned, which for a
 * paused provider was the vendor's own notice in another language with a promo
 * link inside it. Keep the row readable and keep that text out of the UI.
 */
function friendlyProviderError(raw: string, lang: 'en' | 'ar'): string {
  const ar = lang === 'ar';
  const status = Number((/HTTP (\d{3})/.exec(raw) || [])[1] || 0);
  if (status >= 500 || /server error/i.test(raw)) {
    return ar ? 'المزوّد متوقف أو بيرجّع خطأ في الخادم دلوقتي. جرّب تاني بعد شوية.' : 'The provider is down or returning a server error right now. Try again later.';
  }
  if (status === 401 || status === 403) return ar ? 'المفتاح مرفوض. راجع مفتاح API.' : 'The API key was rejected. Check the key.';
  if (status === 404) return ar ? 'العنوان أو النموذج غير موجود. راجع Base URL.' : 'Endpoint or model not found. Check the Base URL.';
  if (status === 429) return ar ? 'تجاوزت حد الطلبات. جرّب بعد شوية.' : 'Rate limited. Try again later.';
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

type Tab = 'general' | 'appearance' | 'providers' | 'mcp' | 'plugins' | 'optimization' | 'privacy';

const TABS: Array<{ key: Tab; label: I18nKey; icon: typeof SettingsIcon }> = [
  { key: 'general', label: 'settings.tab.general', icon: SettingsIcon },
  { key: 'appearance', label: 'settings.tab.appearance', icon: Palette },
  { key: 'mcp', label: 'settings.tab.mcp', icon: Plug },
  { key: 'plugins', label: 'settings.tab.plugins', icon: Puzzle },
  { key: 'providers', label: 'settings.tab.providers', icon: Server },
  { key: 'optimization', label: 'settings.tab.optimization', icon: Zap },
  { key: 'privacy', label: 'settings.tab.privacy', icon: ShieldCheck },
];

// ---------------------------------------------------------------------------
// General
// ---------------------------------------------------------------------------

function GeneralTab() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const settings = useApp((s) => s.settings);
  const refreshSettings = useApp((s) => s.refreshSettings);
  const setLang = useApp((s) => s.setLang);
  const theme = useApp((s) => s.theme);
  const setTheme = useApp((s) => s.setTheme);
  const setShortcutsOpen = useApp((s) => s.setShortcutsOpen);
  const pushToast = useApp((s) => s.pushToast);
  const auth = useApp((s) => s.auth);
  const logout = useApp((s) => s.logout);

  const [userName, setUserName] = useState(settings?.userName || '');
  const [savingName, setSavingName] = useState(false);
  const [reTools, setReTools] = useState<ReToolStatus[]>(settings?.reTools || []);

  useEffect(() => {
    setUserName(settings?.userName || '');
  }, [settings?.userName]);

  useEffect(() => {
    if (settings?.reTools?.length) setReTools(settings.reTools);
  }, [settings?.reTools]);

  // Settings responses stay instant by returning cached tool status; fetch the
  // full detection result separately so slow JVM tools never block the page.
  useEffect(() => {
    let alive = true;
    api
      .getReTools()
      .then((res) => {
        if (alive && Array.isArray(res.tools)) setReTools(res.tools);
      })
      .catch(() => {
        /* keep the settings-provided list */
      });
    return () => {
      alive = false;
    };
  }, []);

  const [savingAutonomy, setSavingAutonomy] = useState(false);

  const setAutonomy = async (next: boolean) => {
    setSavingAutonomy(true);
    try {
      await api.patchSettings({ autoApproveTools: next });
      await refreshSettings();
      pushToast('success', t('settings.opt.saved'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setSavingAutonomy(false);
    }
  };

  const saveName = async () => {
    const clean = userName.trim() || 'User';
    setSavingName(true);
    try {
      await api.patchSettings({ userName: clean });
      await refreshSettings();
      pushToast('success', t('settings.general.saved'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setSavingName(false);
    }
  };

  return (
    <div className="settings-tab-body">
      <section className="card settings-card">
        <h2 className="settings-card-title">{t('settings.tab.general')}</h2>
        <div className="settings-form">
          <label className="field">
            <span>{t('settings.general.userName')}</span>
            <div className="row-inline">
              <input className="input" value={userName} onChange={(e) => setUserName(e.target.value)} maxLength={60} />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveName()} disabled={savingName || userName.trim() === (settings?.userName || '')}>
                {savingName ? <Loader2 size={14} className="spin" /> : null} {t('common.save')}
              </button>
            </div>
            <small className="hint">{t('settings.general.userNameHint')}</small>
          </label>

          <div className="field">
            <span>{t('settings.general.language')}</span>
            <div className="seg-control inline">
              <button type="button" className={lang === 'en' ? 'active' : ''} onClick={() => void setLang('en')}>
                English (LTR)
              </button>
              <button type="button" className={lang === 'ar' ? 'active' : ''} onClick={() => void setLang('ar')}>
                العربية (RTL)
              </button>
            </div>
          </div>

          <div className="field">
            <span>{t('settings.general.theme')}</span>
            <div className="seg-control inline">
              <button type="button" className={theme === 'dark' ? 'active' : ''} onClick={() => setTheme('dark')}>
                <Moon size={14} /> {t('common.dark')}
              </button>
              <button type="button" className={theme === 'light' ? 'active' : ''} onClick={() => setTheme('light')}>
                <Sun size={14} /> {t('common.light')}
              </button>
            </div>
          </div>

          <div className="settings-info-grid">
            <div className="info-tile">
              <Database size={16} />
              <div>
                <span>{t('settings.general.dataDir')}</span>
                <code dir="ltr">{settings?.dataDir && !settings.dataDir.startsWith('/opt/render') ? settings.dataDir : t('settings.general.dataDirManaged')}</code>
              </div>
            </div>
            <div className="info-tile">
              <Info size={16} />
              <div>
                <span>{t('settings.general.version')}</span>
                <code>{settings?.version || '1.0.0'}</code>
              </div>
            </div>
          </div>

          <div className="field">
            <span>{t('settings.export.title')}</span>
            <div className="row" style={{ alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <a className="btn btn-ghost btn-sm" href="/api/export/account" download>
                <Download size={13} /> {t('settings.export.button')}
              </a>
              <span className="muted" style={{ fontSize: 12 }}>{t('settings.export.hint')}</span>
            </div>
          </div>

          <div className="field">
            <span>{t('settings.general.reTools')}</span>
            <div className="re-tools-list">
              {reTools.map((tool) => (
                <div key={tool.name} className={cx('re-tool-chip', tool.available ? 'ok' : 'missing')} title={tool.purpose}>
                  {tool.available ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                  <span className="re-tool-name">{toolLabel(t, tool.name)}</span>
                  <span className="re-tool-ver">{tool.available ? tool.version : t('re.tools.missing')}</span>
                </div>
              ))}
            </div>
          </div>
          <div className="field">
            <span>
              <ShieldCheck size={14} /> {t('settings.auto.title')}
            </span>
            <div className="row-inline">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={!!settings?.autoApproveTools}
                  disabled={savingAutonomy}
                  onChange={(e) => void setAutonomy(e.target.checked)}
                />
                <span>{settings?.autoApproveTools ? t('settings.auto.on') : t('settings.auto.off')}</span>
              </label>
              <span className={cx('pill-soft', settings?.autoApproveTools && 'pill-warn')}>{settings?.autoApproveTools ? t('settings.auto.badgeOn') : t('settings.auto.badgeOff')}</span>
            </div>
            <small className="hint">{t('settings.auto.hint')}</small>
          </div>
        </div>
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">
          <ShieldCheck size={17} /> {t('settings.general.aboutTitle')}
        </h2>
        <p className="settings-about">{t('settings.general.aboutBody')}</p>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setShortcutsOpen(true)}>
          <Keyboard size={15} /> {t('settings.general.shortcuts')}
        </button>
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">
          <LogOut size={17} /> {t('settings.account.title')}
        </h2>
        <div className="row-inline" style={{ gap: 8, flexWrap: 'wrap' }}>
          {auth.user ? (
            <>
              <strong>{auth.user.email}</strong>
              {auth.user.isOwner && <span className="pill-soft">{t('settings.accounts.admin')}</span>}
            </>
          ) : (
            <span className="pill-warn">{t('settings.account.legacy')}</span>
          )}
          <button type="button" className="btn btn-outline btn-sm" onClick={() => void logout()}>
            <LogOut size={14} /> {t('settings.account.signOut')}
          </button>
        </div>
        <small className="hint">{t('settings.account.hint')}</small>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Providers & models
// ---------------------------------------------------------------------------

function ProviderCard({
  provider,
  modelCount,
  onEdit,
  onDeleted,
}: {
  provider: ProviderPublic;
  modelCount: number;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const isAdmin = !!useApp((s) => s.auth.user?.isOwner);
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const refreshModels = useApp((s) => s.refreshModels);
  const confirm = useApp((s) => s.confirm);
  const [busy, setBusy] = useState<'test' | 'fetch' | 'delete' | null>(null);
  const [result, setResult] = useState<TestConnectionResult | null>(null);

  const resultText = (r: TestConnectionResult) => (lang === 'ar' && r.messageAr ? r.messageAr : r.messageEn);

  const test = async () => {
    setBusy('test');
    setResult(null);
    try {
      const r = await api.testProvider(provider.id);
      setResult(r);
      await refreshProviders();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const fetchModels = async () => {
    setBusy('fetch');
    setResult(null);
    try {
      const r = await api.fetchProviderModels(provider.id);
      setResult(r.result);
      await Promise.all([refreshProviders(), refreshModels()]);
      if (r.ok) pushToast('success', t('settings.providers.fetchOk', { count: r.models?.length ?? 0 }));
      else pushToast('error', t('settings.providers.fetchFailed', { message: resultText(r.result) }));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('settings.providers.deleteConfirm', { name: provider.name }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    setBusy('delete');
    try {
      await api.deleteProvider(provider.id);
      await Promise.all([refreshProviders(), refreshModels(), useApp.getState().refreshSessions()]);
      pushToast('success', t('settings.providers.deleted'));
      onDeleted();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="provider-card">
      <div className="provider-card-head">
        <div className={cx('provider-icon', `proto-${provider.protocol}`)}>
          <PlugZap size={19} />
        </div>
        <div className="provider-card-title">
          <strong>{provider.name}</strong>
          <span className="provider-url" dir="ltr">
            {provider.baseUrl}
          </span>
        </div>
        <div className="provider-card-badges">
          <span className="pill-soft accent">{PROTOCOL_LABELS[provider.protocol]}</span>
          {provider.shared ? (
            <span className="pill-soft accent" title={t('settings.providers.sharedHint')}>
              <Users size={11} /> {t('settings.providers.shared')}
            </span>
          ) : (
            <span className={cx('pill-soft', provider.hasKey ? 'ok' : 'muted')}>
              <KeyRound size={11} /> {provider.hasKey ? t('settings.providers.keySet', { hint: provider.keyHint }) : t('settings.providers.noKey')}
            </span>
          )}
        </div>
      </div>

      <div className="provider-card-meta">
        <span>{t('settings.providers.models', { count: modelCount })}</span>
        <span>
          {provider.modelsFetchedAt ? t('settings.providers.lastFetched', { time: formatDateTime(provider.modelsFetchedAt, lang) }) : t('settings.providers.neverFetched')}
        </span>
        {provider.modelsError && (
          <span className="provider-error">
            <AlertTriangle size={12} /> {friendlyProviderError(provider.modelsError, lang)}
          </span>
        )}
      </div>

      <div className="provider-card-actions">
        <button type="button" className="btn btn-outline btn-sm" onClick={() => void test()} disabled={!!busy}>
          {busy === 'test' ? <Loader2 size={14} className="spin" /> : <PlugZap size={14} />} {busy === 'test' ? t('common.testing') : t('settings.providers.test')}
        </button>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => void fetchModels()} disabled={!!busy}>
          {busy === 'fetch' ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} {busy === 'fetch' ? t('settings.providers.fetching') : t('settings.providers.fetchModels')}
        </button>
        <span className="flex-spacer" />
        {/* A shared row belongs to the workspace, not to the account looking at
            it, so editing and deleting stay with the admin. */}
        {(!provider.shared || isAdmin) && (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onEdit} disabled={!!busy}>
              <Pencil size={14} /> {t('common.edit')}
            </button>
            <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => void remove()} disabled={!!busy}>
              {busy === 'delete' ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />} {t('common.delete')}
            </button>
          </>
        )}
      </div>

      {result && (
        <div className={cx('test-result compact', result.ok ? 'ok' : 'bad')} role="status">
          {result.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
          <div>
            <strong>{resultText(result)}</strong>
            <div className="test-result-meta">
              {result.latencyMs !== undefined && <span>{result.latencyMs} ms</span>}
              {result.models && <span>{result.models.length} {t('common.models')}</span>}
              {result.code && <code>{result.code}</code>}
            </div>
            {!result.ok && result.detail && (
              <pre className="test-result-detail" dir="ltr">
                {result.detail.slice(0, 600)}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ProvidersTab() {
  const isAdmin = !!useApp((s) => s.auth.user?.isOwner);
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const settings = useApp((s) => s.settings);
  const refreshSettings = useApp((s) => s.refreshSettings);
  const providers = useApp((s) => s.providers);
  const models = useApp((s) => s.models);
  const refreshModels = useApp((s) => s.refreshModels);
  const pushToast = useApp((s) => s.pushToast);
  const confirm = useApp((s) => s.confirm);

  const [formOpen, setFormOpen] = useState<{ provider?: ProviderPublic } | null>(null);
  const [editingModel, setEditingModel] = useState<ModelPublic | null>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState('all');
  const [manualProvider, setManualProvider] = useState('');
  const [manualModelId, setManualModelId] = useState('');
  const [adding, setAdding] = useState(false);

  // Only Gemini has a filter this app can reach: OpenAI's and Anthropic's live on
  // those accounts, so the switch appears only where it would do something.
  const hasGemini = providers.some((p) => p.protocol === 'gemini');
  const [savingGemini, setSavingGemini] = useState(false);
  const setGeminiFilters = async (next: boolean) => {
    setSavingGemini(true);
    try {
      await api.patchSettings({ geminiFiltersOff: next });
      await refreshSettings();
      pushToast('success', t('settings.opt.saved'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setSavingGemini(false);
    }
  };

  const modelCount = (pid: string) => models.filter((m) => m.providerId === pid).length;
  const providerName = (pid: string) => providers.find((p) => p.id === pid)?.name || pid;

  const filteredModels = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return models
      .filter((m) => (providerFilter === 'all' ? true : m.providerId === providerFilter))
      .filter((m) => !q || m.modelId.toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q))
      .sort((a, b) => providerName(a.providerId).localeCompare(providerName(b.providerId)) || a.modelId.localeCompare(b.modelId));
  }, [models, modelQuery, providerFilter, providers]);

  const editingLive = editingModel ? models.find((m) => m.id === editingModel.id) || editingModel : null;

  const addManual = async () => {
    const pid = manualProvider || providers[0]?.id;
    const mid = manualModelId.trim();
    if (!pid || !mid) return;
    setAdding(true);
    try {
      await api.addManualModel({ providerId: pid, modelId: mid });
      await refreshModels();
      pushToast('success', t('settings.models.added'));
      setManualModelId('');
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setAdding(false);
    }
  };

  const removeModel = async (m: ModelPublic) => {
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('settings.models.deleteConfirm', { name: m.displayName || m.modelId }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteModel(m.id);
      await refreshModels();
      pushToast('success', t('settings.models.deleted'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  const priceLabel = (m: ModelPublic) => {
    if (!m.inputPrice && !m.outputPrice) return t('settings.models.free');
    return `$${m.inputPrice} / $${m.outputPrice}`;
  };

  return (
    <div className="settings-tab-body">
      {hasGemini && (
        <section className="card settings-card">
          <div className="settings-card-head">
            <div>
              <h2 className="settings-card-title">
                <ShieldOff size={17} /> {t('settings.gemini.title')}
              </h2>
              <p className="hint">{t('settings.gemini.hint')}</p>
            </div>
            <div className="row-inline">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={!!settings?.geminiFiltersOff}
                  disabled={savingGemini}
                  onChange={(e) => void setGeminiFilters(e.target.checked)}
                />
                <span>{settings?.geminiFiltersOff ? t('settings.gemini.on') : t('settings.gemini.off')}</span>
              </label>
              <span className={cx('pill-soft', settings?.geminiFiltersOff && 'pill-warn')}>
                {settings?.geminiFiltersOff ? t('settings.gemini.badgeOn') : t('settings.gemini.badgeOff')}
              </span>
            </div>
          </div>
        </section>
      )}

      <section className="card settings-card">
        <div className="settings-card-head">
          <div>
            <h2 className="settings-card-title">
              <PlugZap size={17} /> {t('settings.providers.title')}
            </h2>
            <p className="hint">{t('settings.providers.subtitle')}</p>
          </div>
          <button type="button" className="btn btn-primary" onClick={() => setFormOpen({})}>
            <Plus size={16} /> {t('settings.providers.add')}
          </button>
        </div>

        {providers.length === 0 ? (
          <div className="empty-state small">
            <div className="empty-icon">
              <PlugZap size={26} />
            </div>
            <h3>{t('settings.providers.empty')}</h3>
            <button type="button" className="btn btn-primary" onClick={() => setFormOpen({})}>
              <Plus size={16} /> {t('settings.providers.add')}
            </button>
          </div>
        ) : (
          <div className="providers-list">
            {providers.map((p) => (
              <ProviderCard key={p.id} provider={p} modelCount={modelCount(p.id)} onEdit={() => setFormOpen({ provider: p })} onDeleted={() => undefined} />
            ))}
          </div>
        )}
      </section>

      <section className="card settings-card">
        <div className="settings-card-head">
          <div>
            <h2 className="settings-card-title">
              <Sparkles size={17} /> {t('common.models')} <span className="count-badge">{models.length}</span>
            </h2>
            <p className="hint">{t('settings.providers.addModel')}: {t('settings.providers.modelIdPlaceholder')}</p>
          </div>
        </div>

        {providers.some((p) => !p.shared) && (
          <div className="manual-model-row">
            <select
              className="select"
              value={manualProvider || providers[0]?.id || ''}
              onChange={(e) => setManualProvider(e.target.value)}
              aria-label={t('common.provider')}
              disabled={!providers.length}
            >
              {providers.filter((p) => !p.shared).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              className="input mono"
              dir="ltr"
              value={manualModelId}
              onChange={(e) => setManualModelId(e.target.value)}
              placeholder={t('settings.providers.modelIdPlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addManual();
              }}
              disabled={!providers.length}
            />
            <button type="button" className="btn btn-outline" onClick={() => void addManual()} disabled={adding || !manualModelId.trim() || !providers.length}>
              {adding ? <Loader2 size={15} className="spin" /> : <Plus size={15} />} {t('settings.providers.addModelButton')}
            </button>
          </div>
        )}

        <div className="models-toolbar">
          <div className="input-icon-wrap">
            <Search size={15} />
            <input className="input" value={modelQuery} onChange={(e) => setModelQuery(e.target.value)} placeholder={t('settings.providers.modelsSearch')} aria-label={t('settings.providers.modelsSearch')} />
          </div>
          <select className="select" value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)} aria-label={t('common.provider')}>
            <option value="all">{t('common.all')}</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        {filteredModels.length === 0 ? (
          <div className="models-empty">{models.length === 0 ? t('settings.providers.noModels') : t('modelPicker.noResults')}</div>
        ) : (
          <div className="models-table">
            {filteredModels.map((m) => (
              <div key={m.id} className="model-row">
                <div className="model-row-main">
                  <strong>{m.displayName || m.modelId}</strong>
                  <code dir="ltr">{m.modelId}</code>
                </div>
                <div className="model-row-badges">
                  <span className="pill-soft">{providerName(m.providerId)}</span>
                  <span className="pill-soft">{Math.round(m.contextWindow / 1024)}K ctx</span>
                  <span className="pill-soft">{priceLabel(m)}</span>
                  {m.toolCalling ? <span className="pill-soft ok">{t('settings.models.toolCalling')}</span> : <span className="pill-soft muted">{t('settings.models.noTool')}</span>}
                  {m.streaming ? <span className="pill-soft ok">stream</span> : null}
                  <span className="pill-soft muted">{m.source === 'manual' ? t('settings.models.sourceManual') : t('settings.models.sourceFetched')}</span>
                </div>
                {(isAdmin || !providers.find((p) => p.id === m.providerId)?.shared) && (
                  <div className="model-row-actions">
                    <button type="button" className="icon-btn sm" onClick={() => setEditingModel(m)} title={t('common.edit')} aria-label={t('common.edit')}>
                      <Pencil size={14} />
                    </button>
                    <button type="button" className="icon-btn sm danger-ghost" onClick={() => void removeModel(m)} title={t('common.delete')} aria-label={t('common.delete')}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {formOpen && <ProviderForm provider={formOpen.provider} onClose={() => setFormOpen(null)} />}
      {editingLive && <ModelEditModal model={editingLive} onClose={() => setEditingModel(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Token optimization
// ---------------------------------------------------------------------------

function OptimizationTab() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const settings = useApp((s) => s.settings);
  const providers = useApp((s) => s.providers);
  const models = useApp((s) => s.models);
  const refreshSettings = useApp((s) => s.refreshSettings);
  const pushToast = useApp((s) => s.pushToast);

  const [busy, setBusy] = useState<string | null>(null);
  const [webKey, setWebKey] = useState('');
  const [showWebKey, setShowWebKey] = useState(false);

  const utilityValue = settings?.utilityProviderId === 'off' ? 'off' : settings?.utilityProviderId && settings?.utilityModelId ? `${settings.utilityProviderId}::${settings.utilityModelId}` : 'auto';

  const patch = async (key: string, body: Parameters<typeof api.patchSettings>[0], okMsg?: string) => {
    setBusy(key);
    try {
      await api.patchSettings(body);
      await refreshSettings();
      if (okMsg) pushToast('success', okMsg);
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const onUtility = async (v: string) => {
    if (v === 'auto') await patch('utility', { utilityProviderId: null, utilityModelId: null }, t('settings.opt.saved'));
    else if (v === 'off') await patch('utility', { utilityProviderId: 'off', utilityModelId: null }, t('settings.opt.saved'));
    else {
      const [pid, ...rest] = v.split('::');
      await patch('utility', { utilityProviderId: pid, utilityModelId: rest.join('::') }, t('settings.opt.saved'));
    }
  };

  const clearCache = async () => {
    setBusy('cache');
    try {
      await api.clearCache();
      await refreshSettings();
      pushToast('success', t('settings.opt.cacheCleared'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(null);
    }
  };

  const saveWebKey = async () => {
    const clean = webKey.trim();
    if (!clean) return;
    await patch('web', { webSearchApiKey: clean }, t('settings.opt.webSearchKeySaved'));
    setWebKey('');
  };

  const features: I18nKey[] = ['settings.opt.f1', 'settings.opt.f2', 'settings.opt.f3', 'settings.opt.f4', 'settings.opt.f5', 'settings.opt.f6'];

  return (
    <div className="settings-tab-body">
      <section className="card settings-card">
        <h2 className="settings-card-title">
          <Zap size={17} /> {t('settings.opt.title')}
        </h2>

        <div className="settings-form">
          <label className="field">
            <span>{t('settings.opt.utility')}</span>
            <div className="row-inline">
              <select className="select" value={utilityValue} onChange={(e) => void onUtility(e.target.value)} disabled={busy === 'utility'}>
                <option value="auto">{t('settings.opt.utilityAuto')}</option>
                <option value="off">{t('settings.opt.utilityOff')}</option>
                {providers.map((p) => {
                  const list = models.filter((m) => m.providerId === p.id);
                  if (!list.length) return null;
                  return (
                    <optgroup key={p.id} label={p.name}>
                      {list.map((m) => (
                        <option key={m.id} value={`${m.providerId}::${m.modelId}`}>
                          {m.displayName || m.modelId}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
              {busy === 'utility' && <Loader2 size={16} className="spin" />}
            </div>
            <small className="hint">{t('settings.opt.utilityHint')}</small>
          </label>

          <div className="field">
            <span>{t('settings.opt.cache')}</span>
            <div className="row-inline">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={!!settings?.cacheEnabled}
                  disabled={busy === 'cache'}
                  onChange={(e) => void patch('cache', { cacheEnabled: e.target.checked }, t('settings.opt.saved'))}
                />
                <span>{settings?.cacheEnabled ? t('common.enabled') : t('common.disabled')}</span>
              </label>
              <span className="pill-soft">{t('settings.opt.cacheEntries', { count: settings?.cacheEntries ?? 0 })}</span>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => void clearCache()} disabled={busy === 'cache' || !settings?.cacheEntries}>
                {busy === 'cache' ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />} {t('settings.opt.clearCache')}
              </button>
            </div>
            <small className="hint">{t('settings.opt.cacheHint')}</small>
          </div>

          <label className="field">
            <span>
              <Globe size={14} /> {t('settings.opt.webSearch')}
            </span>
            <div className="row-inline">
              <div className="key-input-wrap">
                <KeyRound size={15} className="key-input-icon" />
                <input
                  className="input mono key-input"
                  dir="ltr"
                  type={showWebKey ? 'text' : 'password'}
                  value={webKey}
                  onChange={(e) => setWebKey(e.target.value)}
                  placeholder={settings?.hasWebSearchKey ? t('settings.opt.webSearchKeep', { hint: settings.webSearchKeyHint }) : t('settings.opt.webSearchPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="button" className="icon-btn sm key-eye" onClick={() => setShowWebKey((v) => !v)} aria-label={t('settings.showHideKey')}>
                  {showWebKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveWebKey()} disabled={!webKey.trim() || busy === 'web'}>
                {busy === 'web' ? <Loader2 size={14} className="spin" /> : null} {t('common.save')}
              </button>
              {settings?.hasWebSearchKey && (
                <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => void patch('web', { webSearchApiKey: '' }, t('settings.general.saved'))} disabled={busy === 'web'}>
                  {t('settings.opt.removeWebSearchKey')}
                </button>
              )}
            </div>
            <small className="hint">{t('settings.opt.webSearchHint')}</small>
          </label>
        </div>
      </section>

      <section className="card settings-card">
        <h2 className="settings-card-title">
          <Sparkles size={17} /> {t('settings.opt.featuresTitle')}
        </h2>
        <ul className="feature-list">
          {features.map((f) => (
            <li key={f}>
              <CheckCircle2 size={16} /> <span>{t(f)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}


/** Paired local devices: pairing code, connected rows, revoke. */
function DevicesSection() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const confirm = useApp((s) => s.confirm);
  const [devices, setDevices] = useState<DevicePublic[]>([]);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [phoneHelp, setPhoneHelp] = useState(false);
  const [phoneAddr, setPhoneAddr] = useState('');
  const [phoneCode, setPhoneCode] = useState('');
  const [connectAddr, setConnectAddr] = useState('');
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneMsg, setPhoneMsg] = useState('');
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    try {
      const res = await api.listDevices();
      setDevices(res.devices);
      setDevicesError(null);
    } catch (err) {
      // A failed poll used to leave the previous list on screen with no hint, so
      // a signed-out or offline session looked exactly like "no devices paired".
      setDevicesError(apiErrorText(err, lang));
    }
  }, [lang]);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => {
      void load();
      setNow(Date.now());
    }, 4000);
    return () => window.clearInterval(id);
  }, [load]);

  const startPairing = async () => {
    setBusy(true);
    try {
      const res = await api.createDevicePairingCode();
      setPairing(res);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleInput = async (d: DevicePublic, on: boolean) => {
    setBusy(true);
    try {
      await api.setDeviceInput(d.id, on);
      pushToast('success', on ? t('devices.inputEnabledToast', { name: d.name }) : t('devices.inputDisabledToast', { name: d.name }));
      await load();
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const panicDevice = async (d: DevicePublic) => {
    setBusy(true);
    try {
      await api.panicDevice(d.id);
      pushToast('success', t('devices.panicked'));
      await load();
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (d: DevicePublic) => {
    const ok = await confirm({
      title: t('settings.devices.disconnect'),
      message: t('settings.devices.confirmDisconnect', { name: d.name }),
      confirmLabel: t('settings.devices.disconnect'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.revokeDevice(d.id);
      pushToast('success', t('settings.devices.disconnected'));
      await load();
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // The phone is paired through the computer that already runs the worker: the
  // site sends the two numbers the phone shows, the worker runs adb.
  const workerDevice = devices.find((d) => (d.kind || 'computer') === 'computer') || null;

  const pairPhone = async () => {
    if (!workerDevice) {
      setPhoneMsg(t('settings.devices.phoneNoComputer'));
      return;
    }
    setPhoneBusy(true);
    setPhoneMsg('');
    try {
      const res = await api.pairPhone(workerDevice.id, { address: phoneAddr.trim(), code: phoneCode.trim() });
      setPhoneMsg(res.output || (res.ok ? t('settings.devices.phonePaired') : t('settings.devices.phoneFailed')));
      if (res.ok) pushToast('success', t('settings.devices.phonePaired'));
    } catch (err) {
      setPhoneMsg(apiErrorText(err, lang));
    } finally {
      setPhoneBusy(false);
    }
  };

  const connectPhone = async () => {
    if (!workerDevice) {
      setPhoneMsg(t('settings.devices.phoneNoComputer'));
      return;
    }
    setPhoneBusy(true);
    setPhoneMsg('');
    try {
      const res = await api.connectPhone(workerDevice.id, { address: connectAddr.trim() });
      setPhoneMsg(res.output || (res.ok ? t('settings.devices.phoneConnected') : t('settings.devices.phoneFailed')));
      if (res.devices) setDevices(res.devices);
      if (res.ok) pushToast('success', t('settings.devices.phoneConnected'));
    } catch (err) {
      setPhoneMsg(apiErrorText(err, lang));
    } finally {
      setPhoneBusy(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const command = pairing
    ? `curl -fsSL ${origin}/api/device/worker.mjs -o aias-device.mjs && node aias-device.mjs --server ${origin} --code ${pairing.code}`
    : '';
  const minutesLeft = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 60000)) : 0;

  return (
    <section className="card settings-card" style={{ marginTop: 18 }}>
      <div className="settings-card-head">
        <div>
          <h3 className="settings-card-title">
            <Laptop size={16} /> {t('settings.devices.title')}
          </h3>
          <p className="settings-card-sub">{t('settings.devices.subtitle')}</p>
        </div>
        <div className="settings-card-actions">
          <button type="button" className="btn btn-ghost" onClick={() => setPhoneHelp((v) => !v)}>
            <Smartphone size={15} /> {t('settings.devices.addPhone')}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => void startPairing()} disabled={busy}>
            {t('settings.devices.pair')}
          </button>
        </div>
      </div>

      {phoneHelp && (
        <div className="device-pairing device-phone-help">
          <p className="device-pairing-hint">{t('settings.devices.phoneSteps')}</p>
          <ol className="device-phone-list">
            <li>{t('settings.devices.phoneStep1')}</li>
            <li>{t('settings.devices.phoneStep2')}</li>
            <li>{t('settings.devices.phoneStep3')}</li>
          </ol>
          <div className="phone-pair-form">
            <div className="phone-pair-row">
              <input
                className="input"
                dir="ltr"
                placeholder="192.168.1.20:37123"
                value={phoneAddr}
                onChange={(e) => setPhoneAddr(e.target.value)}
                aria-label={t('settings.devices.phonePairAddr')}
              />
              <input
                className="input phone-code-input"
                dir="ltr"
                inputMode="numeric"
                placeholder="123456"
                value={phoneCode}
                onChange={(e) => setPhoneCode(e.target.value)}
                aria-label={t('settings.devices.phoneCode')}
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void pairPhone()} disabled={phoneBusy || !phoneAddr.trim() || !phoneCode.trim()}>
                {phoneBusy ? <Loader2 size={14} className="spin" /> : null} {t('settings.devices.phonePair')}
              </button>
            </div>
            <div className="phone-pair-row">
              <input
                className="input"
                dir="ltr"
                placeholder="192.168.1.20:40001"
                value={connectAddr}
                onChange={(e) => setConnectAddr(e.target.value)}
                aria-label={t('settings.devices.phoneConnectAddr')}
              />
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void connectPhone()} disabled={phoneBusy || !connectAddr.trim()}>
                {t('settings.devices.phoneConnect')}
              </button>
            </div>
            {phoneMsg && <p className="phone-pair-msg" dir="auto">{phoneMsg}</p>}
          </div>
          <p className="settings-card-sub">{t('settings.devices.phoneNote')}</p>
        </div>
      )}

      {pairing && (
        <div className="device-pairing">
          <p className="device-pairing-hint">{t('settings.devices.codeHint')}</p>
          <div className="device-command device-command-primary" dir="ltr">
            <code>{command}</code>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(command);
                pushToast('success', t('settings.devices.copied'));
              }}
            >
              {t('settings.devices.copy')}
            </button>
          </div>
          <p className="device-pairing-hint device-pairing-keep">{t('settings.devices.codeKeepOpen')}</p>
          <div className="device-pairing-head">
            <span className="device-code-tag">{t('settings.devices.codeLabel')}</span>
            <span className="device-code">{pairing.code}</span>
            <span className="device-code-exp">{t('settings.devices.codeExpires', { min: String(minutesLeft) })}</span>
          </div>
          <p className="device-pairing-hint device-pairing-kind">{t('settings.devices.codeKind')}</p>
          <div className="device-windows-download">
            <a className="btn btn-secondary btn-sm" href={`${origin}/api/device/worker-windows.cmd`} download>
              <Laptop size={14} /> {t('settings.devices.downloadWindows')}
            </a>
            <span className="device-pairing-hint">{t('settings.devices.downloadWindowsHint')}</span>
          </div>
          <p className="device-pairing-hint device-pairing-note">{t('settings.devices.downloadWindowsNote')}</p>
        </div>
      )}

      <div className="device-list">
        {devicesError && (
          <p className="settings-card-sub" dir="auto" role="status">
            {t('devices.listFailed', { error: devicesError })}
          </p>
        )}
        {devices.length === 0 && !devicesError && <p className="settings-card-sub">{t('settings.devices.empty')}</p>}
        {devices.map((d) => (
          <div key={d.id} className="device-row">
            <span className={cx('device-dot', d.online && 'online')} aria-hidden />
            <div className="device-meta">
              <span className="device-name">
                {d.kind === 'phone' ? <Smartphone size={14} /> : <Laptop size={14} />} {d.name}
                {d.kind === 'phone' && <span className="device-kind-badge">{t('settings.devices.kindPhone')}</span>}
              </span>
              <span className="device-sub">
                {d.kind === 'phone' ? `${t('settings.devices.viaComputer')}${d.target ? ` · ${d.target}` : ''}` : d.platform || '—'} · {d.online ? t('settings.devices.online') : t('settings.devices.offline')}
                {d.lastSeenAt ? ` · ${t('settings.devices.lastSeen', { when: new Date(d.lastSeenAt).toLocaleString() })}` : ` · ${t('settings.devices.lastSeen', { when: t('settings.devices.never') })}`}
              </span>
            </div>
            <label className="device-input-toggle" title={t('devices.inputHint')}>
              <input
                type="checkbox"
                checked={!!d.inputEnabled}
                disabled={busy || !d.online}
                onChange={(e) => void toggleInput(d, e.target.checked)}
              />
              {t('devices.input')}
            </label>
            {d.inputEnabled && (
              <button type="button" className="btn btn-danger btn-sm" onClick={() => void panicDevice(d)} disabled={busy}>
                {t('devices.panic')}
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm device-disconnect" onClick={() => void disconnect(d)} disabled={busy}>
              {t('settings.devices.disconnect')}
            </button>
          </div>
        ))}
      </div>
      <p className="settings-card-sub">{t('settings.devices.note')}</p>
    </section>
  );
}

export function SettingsPage() {
  const t = useApp((s) => s.t);
  const tab = useApp((s) => s.settingsTab);
  const setTab = useApp((s) => s.setSettingsTab);

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <Cog size={24} /> {t('settings.title')}
          </h1>
          <p className="page-sub">{t('settings.providers.subtitle')}</p>
        </div>
      </div>

      <div className="settings-tabs" role="tablist">
        {TABS.map((tb) => {
          const Icon = tb.icon;
          return (
            <button key={tb.key} type="button" role="tab" aria-selected={tab === tb.key} className={cx('settings-tab', tab === tb.key && 'active')} onClick={() => setTab(tb.key)}>
              <Icon size={16} /> {t(tb.label)}
            </button>
          );
        })}
      </div>

      {tab === 'general' && <DevicesSection />}
      {tab === 'general' && <GeneralTab />}
      {tab === 'general' && <AutonomyCard />}
      {tab === 'general' && <NotificationsCard />}
      {tab === 'appearance' && <AppearanceTab />}
      {tab === 'mcp' && <McpTab />}
      {tab === 'plugins' && <PluginsPanel />}
      {tab === 'general' && <AccountsSection />}
      {tab === 'providers' && <ProvidersTab />}
      {tab === 'optimization' && <OptimizationTab />}
      {tab === 'privacy' && <PrivacyTab />}
    </div>
  );
}


/** Admin-only: the account list. Registration itself is open to anyone. */
function AccountsSection() {
  const t = useApp((s) => s.t);
  const auth = useApp((s) => s.auth);
  const pushToast = useApp((s) => s.pushToast);
  const lang = useApp((s) => s.lang);
  const [accounts, setAccounts] = useState<Array<AuthUser & { createdAt: number }>>([]);
  const [busy, setBusy] = useState(false);

  const isAdmin = !!auth.user?.isOwner;
  const confirm = useApp((s) => s.confirm);

  const removeAccount = async (u: AuthUser) => {
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('settings.accounts.confirmRemove', { email: u.email }),
      confirmLabel: t('settings.accounts.remove'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.removeAccount(u.id);
      pushToast('success', t('settings.accounts.removed'));
      await refresh();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async () => {
    if (!isAdmin) return;
    try {
      const acc = await api.listAccounts();
      setAccounts(acc.users);
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  if (!isAdmin) return null;

  return (
    <section className="card" style={{ marginTop: 18 }}>
      <div className="card-head">
        <h2>
          <UserPlus size={16} /> {t('settings.accounts.title')}
        </h2>
      </div>
      <p className="hint">{t('settings.accounts.hint')}</p>

      <h3 style={{ marginTop: 18 }}>{t('settings.accounts.people')}</h3>
      <ul className="list-plain">
        {accounts.map((u) => (
          <li key={u.id} className="row-inline" style={{ gap: 8 }}>
            <strong>{u.name || u.email}</strong>
            <span className="muted">{u.email}</span>
            {u.isOwner && <span className="pill-soft">{t('settings.accounts.admin')}</span>}
            {!u.isOwner && (
              <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => void removeAccount(u)} disabled={busy}>
                <Trash2 size={14} /> {t('settings.accounts.remove')}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Appearance (per account)
// ---------------------------------------------------------------------------

function AppearanceTab() {
  const lang = useApp((s) => s.lang);
  const appearance = useApp((s) => s.appearance);
  const setAppearance = useApp((s) => s.setAppearance);
  const resetAppearance = useApp((s) => s.resetAppearance);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);

  return (
    <section className="settings-card appearance-panel">
      <div className="settings-card-head">
        <div>
          <h3>{L('Appearance', 'المظهر')}</h3>
          <p className="hint">
            {L(
              'Saved to your account, so the same look follows you on every device. Every option is a CSS variable or a flag.',
              'محفوظ في حسابك، فيتبعك نفس الشكل على كل جهاز. كل خيار متغيّر CSS أو علم تشغيل.',
            )}
          </p>
        </div>
        <button type="button" className="btn btn-outline btn-sm" onClick={() => void resetAppearance()}>
          {L('Reset to defaults', 'استعادة الافتراضي')}
        </button>
      </div>

      <div className="appearance-grid">
        <div className="appearance-field">
          <span className="appearance-label">{L('Accent colour', 'اللون الأساسي')}</span>
          <div className="swatch-row">
            {ACCENT_CHOICES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={cx('swatch', appearance.accent === c.hex && 'active')}
                style={{ background: c.hex }}
                onClick={() => void setAppearance({ accent: c.hex })}
                title={ar ? c.ar : c.en}
                aria-label={ar ? c.ar : c.en}
              />
            ))}
          </div>
        </div>

        <div className="appearance-field">
          <span className="appearance-label">{L('Theme', 'السمة')}</span>
          <div className="seg-row">
            {(['onyx', 'dark', 'light', 'system'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={cx('seg', appearance.theme === mode && 'active')}
                onClick={() => void setAppearance({ theme: mode })}
              >
                {mode === 'onyx' ? L('Onyx', 'أونيكس') : mode === 'light' ? L('Light', 'فاتح') : mode === 'dark' ? L('Dark', 'داكن') : L('System', 'النظام')}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-field">
          <span className="appearance-label">{L('Backdrop', 'الخلفية')}</span>
          <div className="seg-row wrap">
            {BACKDROP_CHOICES.map((b) => (
              <button
                key={b.id}
                type="button"
                className={cx('seg', appearance.backdrop === b.id && 'active')}
                onClick={() => void setAppearance({ backdrop: b.id })}
              >
                {ar ? b.ar : b.en}
              </button>
            ))}
          </div>
        </div>

        <div className="appearance-field">
          <span className="appearance-label">{L('Interface density', 'كثافة الواجهة')}</span>
          <div className="seg-row">
            {(['comfortable', 'compact'] as const).map((d) => (
              <button
                key={d}
                type="button"
                className={cx('seg', appearance.density === d && 'active')}
                onClick={() => void setAppearance({ density: d })}
              >
                {d === 'comfortable' ? L('Comfortable', 'مريحة') : L('Compact', 'مضغوطة')}
              </button>
            ))}
          </div>
        </div>

        <label className="appearance-field toggle-row">
          <span className="appearance-label">{L('3D background scene', 'خلفية ثلاثية الأبعاد')}</span>
          <input
            type="checkbox"
            checked={appearance.scene3d}
            onChange={(e) => void setAppearance({ scene3d: e.target.checked })}
          />
          <small className="hint">
            {L('The three.js scene behind the interface. Falls back to the flat backdrop when WebGL is unavailable.', 'مشهد three.js خلف الواجهة. يعود للخلفية المسطحة عند غياب WebGL.')}
          </small>
        </label>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

interface McpServerView {
  id: string;
  name: string;
  transport: 'http' | 'stdio';
  url: string;
  command: string;
  enabled: boolean;
  tools: Array<{ name: string; description: string }>;
  lastError: string | null;
  connected: boolean;
}

function McpTab() {
  const lang = useApp((s) => s.lang);
  const ar = lang === 'ar';
  const L = (en: string, arabic: string) => (ar ? arabic : en);
  const pushToast = useApp((s) => s.pushToast);
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('https://mcp.deepwiki.com/mcp');
  const [busy, setBusy] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await fetch('/api/mcp/servers', { credentials: 'same-origin' });
      if (res.ok) setServers((await res.json()) as McpServerView[]);
    } catch {
      /* the list stays as it was */
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const add = async () => {
    if (!name.trim() || !url.trim()) return;
    setBusy('add');
    try {
      const res = await fetch('/api/mcp/servers', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), transport: 'http', url: url.trim() }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const created = (await res.json()) as McpServerView;
      // Connect straight away so the tool list is real, not empty.
      await fetch(`/api/mcp/servers/${created.id}/sync`, { method: 'POST', credentials: 'same-origin' });
      setName('');
      await load();
      pushToast('success', L('Server connected', 'تم ربط السيرفر'));
    } catch {
      pushToast('error', L('Could not add that server', 'تعذّر إضافة السيرفر'));
    } finally {
      setBusy(null);
    }
  };

  const sync = async (id: string) => {
    setBusy(id);
    try {
      await fetch(`/api/mcp/servers/${id}/sync`, { method: 'POST', credentials: 'same-origin' });
      await load();
    } finally {
      setBusy(null);
    }
  };

  const remove = async (id: string) => {
    setBusy(id);
    try {
      await fetch(`/api/mcp/servers/${id}`, { method: 'DELETE', credentials: 'same-origin' });
      await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <div>
          <h3>{L('MCP servers', 'سيرفرات MCP')}</h3>
          <p className="hint">
            {L(
              'Attach an external Model Context Protocol server and its tools become tools the agent can call in Plan and Build modes.',
              'اربط سيرفر MCP خارجيًا فتصبح أدواته متاحة للوكيل في وضعي التخطيط والبناء.',
            )}
          </p>
        </div>
      </div>

      <div className="mcp-add">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={L('Name, e.g. DeepWiki', 'الاسم، مثل DeepWiki')} maxLength={60} />
        <input className="input mono" dir="ltr" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://host/mcp" spellCheck={false} />
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void add()} disabled={busy === 'add' || !name.trim() || !url.trim()}>
          {busy === 'add' ? <Loader2 size={14} className="spin" /> : <Plug size={14} />} {L('Connect', 'ربط')}
        </button>
      </div>

      {servers.length === 0 && <p className="hint">{L('No MCP servers yet.', 'لا توجد سيرفرات MCP بعد.')}</p>}

      <ul className="mcp-list">
        {servers.map((sv) => (
          <li key={sv.id} className="mcp-item">
            <div className="mcp-item-head">
              <div>
                <strong>{sv.name}</strong>
                <span className={cx('mcp-badge', sv.connected ? 'ok' : 'idle')}>{sv.connected ? L('connected', 'متصل') : L('idle', 'غير متصل')}</span>
                <div className="mcp-url mono" dir="ltr">{sv.url || sv.command}</div>
              </div>
              <div className="mcp-actions">
                <button type="button" className="btn btn-outline btn-sm" onClick={() => void sync(sv.id)} disabled={busy === sv.id}>
                  {busy === sv.id ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {L('Sync tools', 'تحديث الأدوات')}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void remove(sv.id)} disabled={busy === sv.id} title={L('Remove', 'حذف')}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
            {sv.lastError && <div className="inline-error"><span>{sv.lastError}</span></div>}
            {sv.tools.length > 0 && (
              <ul className="mcp-tools">
                {sv.tools.map((tool) => (
                  <li key={tool.name}>
                    <code>{tool.name}</code>
                    <span>{tool.description}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
