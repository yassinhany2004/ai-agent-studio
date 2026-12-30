import { useMemo, useState } from 'react';
import { Check, Cog, Plus, Search, Sparkles, Wrench } from 'lucide-react';
import { Modal } from './Modal';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx, formatNumber, formatTokens } from '../lib/format';
import type { ModelPublic } from '../../shared/types';

function priceLabel(model: ModelPublic): string {
  if (!model.inputPrice && !model.outputPrice) return 'free';
  const fmt = (n: number) => (n >= 1 ? n.toFixed(2) : n.toFixed(n >= 0.01 ? 3 : 4));
  return `$${fmt(model.inputPrice)} / $${fmt(model.outputPrice)}`;
}

export function ModelPicker() {
  const t = useApp((s) => s.t);
  const open = useApp((s) => s.modelPickerOpen);
  const setOpen = useApp((s) => s.setModelPickerOpen);
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const sessions = useApp((s) => s.sessions);
  const draftModel = useApp((s) => s.draftModel);
  const selectModelForCurrent = useApp((s) => s.selectModelForCurrent);
  const refreshModels = useApp((s) => s.refreshModels);
  const openSettings = useApp((s) => s.openSettings);
  const pushToast = useApp((s) => s.pushToast);
  const lang = useApp((s) => s.lang);

  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<string>('');
  const [manualProvider, setManualProvider] = useState<string>('');
  const [manualModelId, setManualModelId] = useState('');
  const [adding, setAdding] = useState(false);

  const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined;
  const current = activeSession
    ? { providerId: activeSession.providerId, modelId: activeSession.modelId }
    : draftModel;

  const providerName = (id: string) => providers.find((p) => p.id === id)?.name || id;
  // A provider whose last model fetch failed is paused or down. Its models are
  // still listed, but they cannot run, so they must not look selectable.
  const providerDown = (id: string) => !!providers.find((p) => p.id === id)?.modelsError;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter((m) => (providerFilter ? m.providerId === providerFilter : true))
      .filter((m) => !q || m.modelId.toLowerCase().includes(q) || (m.displayName || '').toLowerCase().includes(q) || providerName(m.providerId).toLowerCase().includes(q))
      .sort((a, b) => Number(b.toolCalling) - Number(a.toolCalling) || a.inputPrice - b.inputPrice || a.modelId.localeCompare(b.modelId));
  }, [models, query, providerFilter, providers]);

  const close = () => setOpen(false);

  /**
   * Switching a model is a local choice, so it lands locally: the sheet closes
   * and the header changes on the tap, and the session row is saved behind it.
   * Waiting for the server here made every switch feel like a slow page on a
   * phone, because the round-trip to the host held the sheet open.
   */
  const choose = (m: ModelPublic) => {
    close();
    pushToast('success', t('chat.modelSwitched', { name: m.displayName || m.modelId }));
    void selectModelForCurrent(m.providerId, m.modelId);
  };

  const addManual = async () => {
    const pid = manualProvider || providers[0]?.id;
    const mid = manualModelId.trim();
    if (!pid || !mid) return;
    setAdding(true);
    try {
      const created = await api.addManualModel({ providerId: pid, modelId: mid });
      await refreshModels();
      pushToast('success', t('settings.models.added'));
      setManualModelId('');
      choose(created);
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setAdding(false);
    }
  };

  if (!open) return null;

  return (
    <Modal
      title={
        <span className="mp-title">
          <Sparkles size={17} /> {t('modelPicker.title')}
        </span>
      }
      subtitle={activeSession ? t('chat.pickModel') : t('modelPicker.selected')}
      onClose={close}
      size="lg"
    >
      <div className="mp-body">
        <div className="mp-search-row">
          <div className="input-icon-wrap">
            <Search size={15} />
            <input
              className="input mp-search"
              data-autofocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('modelPicker.search')}
              aria-label={t('modelPicker.search')}
            />
          </div>
          <select className="select mp-provider-filter" value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)} aria-label={t('common.provider')}>
            <option value="">{t('common.all')}</option>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        {providers.length === 0 ? (
          <div className="mp-empty">
            <p>{t('modelPicker.noProviders')}</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                close();
                openSettings('providers');
              }}
            >
              <Cog size={15} /> {t('modelPicker.manage')}
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="mp-empty">
            <p>{models.length === 0 ? t('settings.providers.noModels') : t('modelPicker.noResults')}</p>
          </div>
        ) : (
          <div className="mp-list" role="listbox" aria-label={t('modelPicker.title')}>
            {filtered.map((m) => {
              const selected = current?.providerId === m.providerId && current?.modelId === m.modelId;
              const down = providerDown(m.providerId);
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-disabled={down}
                  disabled={down}
                  className={cx('mp-item', selected && 'selected')}
                  onClick={() => void choose(m)}
                >
                  <span className="mp-item-main">
                    <span className="mp-item-name">{m.displayName || m.modelId}</span>
                    <span className="mp-item-id">
                      {m.modelId} · {providerName(m.providerId)}
                    </span>
                    <span className="mp-item-badges">
                      {down ? (
                        <span className="mini-badge muted">{lang === 'ar' ? 'المزوّد متوقف' : 'provider down'}</span>
                      ) : null}
                      {m.toolCalling ? (
                        <span className="mini-badge ok">
                          <Wrench size={11} /> {t('settings.models.toolCalling')}
                        </span>
                      ) : (
                        <span className="mini-badge muted">{t('settings.models.noTool')}</span>
                      )}
                      <span className="mini-badge">
                        {t('modelPicker.context').replace('{n}', () => String(formatTokens(m.contextWindow)))}
                      </span>
                      <span className="mini-badge">
                        {(() => {
                          const price = priceLabel(m);
                          if (price === 'free') return lang === 'ar' ? 'مجاني' : 'free';
                          const unit = t('modelPicker.pricing').replace('{in} / {out} $ ', '');
                          return (
                            <>
                              <bdi dir="ltr">{price}</bdi> {unit}
                            </>
                          );
                        })()}
                      </span>
                      {m.maxTokens && <span className="mini-badge">max {formatNumber(m.maxTokens)}</span>}
                    </span>
                  </span>
                  {selected && (
                    <span className="mp-check">
                      <Check size={17} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {providers.length > 0 && (
          <div className="mp-manual">
            <div className="mp-manual-title">{t('settings.providers.addModel')}</div>
            <div className="mp-manual-row">
              <select
                className="select"
                value={manualProvider || providers[0]?.id || ''}
                onChange={(e) => setManualProvider(e.target.value)}
                aria-label={t('common.provider')}
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                className="input"
                value={manualModelId}
                onChange={(e) => setManualModelId(e.target.value)}
                placeholder={t('settings.providers.modelIdPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addManual();
                }}
              />
              <button type="button" className="btn btn-outline" onClick={() => void addManual()} disabled={adding || !manualModelId.trim()}>
                <Plus size={15} /> {t('settings.providers.addModelButton')}
              </button>
            </div>
          </div>
        )}

        <div className="mp-foot">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              close();
              openSettings('providers');
            }}
          >
            <Cog size={14} /> {t('modelPicker.manage')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={close}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
