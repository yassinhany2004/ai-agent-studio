import { useState } from 'react';
import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, PlugZap, XCircle } from 'lucide-react';
import { Modal } from './Modal';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx } from '../lib/format';
import { PROTOCOL_DEFAULT_BASE, PROTOCOL_LABELS, type Protocol, type ProviderHeaderRule, type ProviderPublic, type TestConnectionResult } from '../../shared/types';
import { PROVIDER_PRESETS, type ProviderPreset } from '../../shared/providers';

export function ProviderForm({ provider, onClose }: { provider?: ProviderPublic; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshProviders = useApp((s) => s.refreshProviders);
  const refreshModels = useApp((s) => s.refreshModels);

  const editing = !!provider;
  const [presetId, setPresetId] = useState<string>(() => {
    const match = PROVIDER_PRESETS.find((p) => p.protocol === (provider?.protocol || 'openai') && p.baseUrl && p.baseUrl === provider?.baseUrl);
    return match ? match.id : 'custom';
  });
  const [name, setName] = useState(provider?.name || '');
  const [protocol, setProtocol] = useState<Protocol>(provider?.protocol || 'openai');
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl || PROTOCOL_DEFAULT_BASE.openai);
  const [apiKey, setApiKey] = useState('');
  // Headers a gateway wants, carried from the preset and kept across edits.
  const [headers, setHeaders] = useState<Record<string, string>>(() => provider?.headers || {});
  const [headerRules, setHeaderRules] = useState<ProviderHeaderRule[]>(() => provider?.headerRules || []);
  const [showKey, setShowKey] = useState(false);
  const [autoFetch, setAutoFetch] = useState(true);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (preset: ProviderPreset) => {
    setPresetId(preset.id);
    setProtocol(preset.protocol);
    if (!name.trim() || PROVIDER_PRESETS.some((p) => p.name === name.trim())) setName(preset.name);
    setBaseUrl(preset.baseUrl || PROTOCOL_DEFAULT_BASE[preset.protocol]);
    setHeaders(preset.defaultHeaders || {});
    setHeaderRules(preset.headerRules || []);
    setTestResult(null);
    setError(null);
  };

  const onProtocolChange = (next: Protocol) => {
    setProtocol(next);
    setTestResult(null);
    setError(null);
    // Auto-update the URL only when it is empty or still a known protocol default.
    const defaults = Object.values(PROTOCOL_DEFAULT_BASE);
    if (!baseUrl.trim() || defaults.includes(baseUrl.trim())) setBaseUrl(PROTOCOL_DEFAULT_BASE[next]);
  };

  const resultText = (r: TestConnectionResult) => (lang === 'ar' && r.messageAr ? r.messageAr : r.messageEn);

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      let res: TestConnectionResult;
      if (editing && provider && !apiKey.trim()) {
        if (!provider.hasKey) {
          setError(t('errors.apiKeyRequired'));
          return;
        }
        res = await api.testProvider(provider.id);
      } else {
        res = await api.testProviderConfig({ name: name.trim() || 'test', baseUrl: baseUrl.trim(), protocol, apiKey: apiKey.trim(), headers, headerRules });
      }
      setTestResult(res);
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    setError(null);
    setSaving(true);
    try {
      if (!editing) {
        const created = await api.createProvider({ name: name.trim(), baseUrl: baseUrl.trim(), protocol, apiKey: apiKey.trim(), headers, headerRules });
        if (autoFetch) {
          const fetched = await api.fetchProviderModels(created.id);
          if (fetched.ok) pushToast('success', `${t('settings.providers.saved')} · ${t('settings.providers.fetchOk')} (${fetched.models?.length ?? 0})`);
          else pushToast('warning', `${t('settings.providers.saved')} · ${lang === 'ar' && fetched.result.messageAr ? fetched.result.messageAr : fetched.result.messageEn}`);
        } else {
          pushToast('success', t('settings.providers.saved'));
        }
      } else {
        const patch: {
          name: string;
          baseUrl: string;
          protocol: Protocol;
          apiKey?: string;
          fetchModels?: boolean;
          headers: Record<string, string>;
          headerRules: ProviderHeaderRule[];
        } = {
          name: name.trim(),
          baseUrl: baseUrl.trim(),
          protocol,
          fetchModels: autoFetch,
          headers,
          headerRules,
        };
        if (apiKey.trim()) patch.apiKey = apiKey.trim();
        const res = await api.updateProvider(provider!.id, patch);
        if (autoFetch) {
          if (res.ok) pushToast('success', `${t('settings.providers.saved')} · ${t('settings.providers.fetchOk')} (${res.models?.length ?? 0})`);
          else pushToast('warning', `${t('settings.providers.saved')} · ${lang === 'ar' && res.result.messageAr ? res.result.messageAr : res.result.messageEn}`);
        } else {
          pushToast('success', t('settings.providers.saved'));
        }
      }
      await Promise.all([refreshProviders(), refreshModels()]);
      onClose();
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setSaving(false);
    }
  };

  const keyOptional = protocol === 'openai';

  return (
    <Modal
      title={
        <span className="pf-title">
          <PlugZap size={18} /> {editing ? t('settings.providers.editProvider') : t('settings.providers.newProvider')}
        </span>
      }
      onClose={onClose}
      size="lg"
      busy={saving}
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={() => void runTest()} disabled={testing || saving || (!apiKey.trim() && !(editing && provider?.hasKey))} title={t('settings.providers.test')}>
            {testing ? <Loader2 size={15} className="spin" /> : <PlugZap size={15} />} {testing ? t('common.testing') : t('settings.providers.test')}
          </button>
          <span className="flex-spacer" />
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving || !name.trim() || !baseUrl.trim()}>
            {saving ? <Loader2 size={15} className="spin" /> : null} {saving ? t('common.saving') : t('settings.providers.saveProvider')}
          </button>
        </>
      }
    >
      {!editing && (
        <div className="preset-block">
          <div className="preset-label">{t('settings.providers.choosePreset')}</div>
          <div className="preset-grid">
            {PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={cx('preset-card', presetId === preset.id && 'active')}
                onClick={() => applyPreset(preset)}
                title={lang === 'ar' ? preset.blurb.ar : preset.blurb.en}
              >
                <strong>{lang === 'ar' ? preset.nameAr : preset.name}</strong>
                <small>{PROTOCOL_LABELS[preset.protocol]}</small>
              </button>
            ))}
          </div>
          <small className="hint">{t('settings.providers.presetHint')}</small>
        </div>
      )}

      <div className="form-grid">
        <label className="field">
          <span>{t('settings.providers.name')}</span>
          <input className="input" data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('settings.providers.namePlaceholder')} maxLength={80} />
        </label>
        <label className="field">
          <span>{t('settings.providers.protocol')}</span>
          <select className="select" value={protocol} onChange={(e) => onProtocolChange(e.target.value as Protocol)}>
            {(Object.keys(PROTOCOL_LABELS) as Protocol[]).map((p) => (
              <option key={p} value={p}>
                {PROTOCOL_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="field span-2">
          <span>{t('settings.providers.baseUrl')}</span>
          <input className="input mono" dir="ltr" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={PROTOCOL_DEFAULT_BASE[protocol]} spellCheck={false} />
          <small className="hint">{t('settings.providers.baseUrlHint')}</small>
        </label>
        {Object.keys(headers).length > 0 && (
          <div className="field span-2">
            <span>{t('settings.providers.requestHeaders')}</span>
            <div className="headers-list mono" dir="ltr">
              {Object.entries(headers).map(([key, value]) => (
                <code key={key}>
                  {key}: {value}
                </code>
              ))}
            </div>
            {headerRules.length > 0 && (
              <small className="hint">
                {t('settings.providers.headerRulesHint').replace(
                  '{rules}',
                  headerRules.map((rule) => `${rule.modelPrefix.join(', ')} → ${Object.entries(rule.headers).map(([k, v]) => `${k}: ${v}`).join(', ')}`).join(' · '),
                )}
              </small>
            )}
            <small className="hint">{t('settings.providers.requestHeadersHint')}</small>
          </div>
        )}
        <label className="field span-2">
          <span>
            {t('settings.providers.apiKey')}
            {keyOptional && <em className="field-optional"> ({t('common.optional')})</em>}
            {editing && provider?.hasKey && <em className="field-optional"> — {t('settings.providers.apiKeyKeep')} {provider.keyHint}</em>}
          </span>
          <div className="key-input-wrap">
            <KeyRound size={15} className="key-input-icon" />
            <input
              className="input mono key-input"
              dir="ltr"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setTestResult(null);
              }}
              placeholder={editing && provider?.hasKey ? t('settings.providers.apiKeyKeep') : keyOptional ? t('settings.providers.apiKeyOptional') : 'sk-…'}
              autoComplete="off"
              spellCheck={false}
            />
            <button type="button" className="icon-btn sm key-eye" onClick={() => setShowKey((v) => !v)} title={showKey ? 'hide' : 'show'} aria-label={showKey ? 'hide key' : 'show key'}>
              {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <small className="hint">{t('settings.providers.apiKeyHint')}</small>
        </label>
        <label className="check-row span-2">
          <input type="checkbox" checked={autoFetch} onChange={(e) => setAutoFetch(e.target.checked)} />
          <span>{t('settings.providers.autoFetch')}</span>
        </label>
      </div>

      {error && (
        <div className="inline-error" role="alert">
          <XCircle size={15} /> <span>{error}</span>
        </div>
      )}

      {testResult && (
        <div className={cx('test-result', testResult.ok ? 'ok' : 'bad')} role="status">
          {testResult.ok ? <CheckCircle2 size={17} /> : <XCircle size={17} />}
          <div>
            <strong>{resultText(testResult)}</strong>
            <div className="test-result-meta">
              {testResult.latencyMs !== undefined && <span>{testResult.latencyMs} ms</span>}
              {testResult.models && <span>{testResult.models.length} {t('common.models')}</span>}
              {testResult.code && <code>{testResult.code}</code>}
            </div>
            {!testResult.ok && testResult.detail && <pre className="test-result-detail" dir="ltr">{testResult.detail}</pre>}
          </div>
        </div>
      )}
    </Modal>
  );
}
