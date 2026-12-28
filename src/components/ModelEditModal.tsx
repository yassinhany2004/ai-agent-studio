import { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Modal } from './Modal';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import type { ModelPatch, ModelPublic } from '../../shared/types';

export function ModelEditModal({ model, onClose }: { model: ModelPublic; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshModels = useApp((s) => s.refreshModels);
  const providers = useApp((s) => s.providers);
  const provider = providers.find((p) => p.id === model.providerId);

  const [displayName, setDisplayName] = useState(model.displayName || '');
  const [contextWindow, setContextWindow] = useState(String(model.contextWindow));
  const [maxOutputTokens, setMaxOutputTokens] = useState(String(model.maxOutputTokens));
  const [temperature, setTemperature] = useState(String(model.temperature));
  const [maxTokens, setMaxTokens] = useState(String(model.maxTokens));
  const [topP, setTopP] = useState(String(model.topP));
  const [streaming, setStreaming] = useState(model.streaming);
  const [toolCalling, setToolCalling] = useState(model.toolCalling);
  const [inputPrice, setInputPrice] = useState(String(model.inputPrice));
  const [outputPrice, setOutputPrice] = useState(String(model.outputPrice));
  const [busy, setBusy] = useState(false);

  const num = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  const save = async () => {
    setBusy(true);
    try {
      const patch: ModelPatch = {
        displayName: displayName.trim(),
        contextWindow: Math.round(num(contextWindow)),
        maxOutputTokens: Math.round(num(maxOutputTokens)),
        temperature: num(temperature),
        maxTokens: Math.round(num(maxTokens)),
        topP: num(topP),
        streaming,
        toolCalling,
        inputPrice: num(inputPrice),
        outputPrice: num(outputPrice),
      };
      await api.updateModel(model.id, patch);
      await refreshModels();
      pushToast('success', t('settings.models.saved'));
      onClose();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={
        <span className="pf-title">
          <SlidersHorizontal size={18} /> {t('settings.models.edit')}
        </span>
      }
      subtitle={`${model.modelId} · ${provider?.name || model.providerId}`}
      onClose={onClose}
      size="lg"
      busy={busy}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? t('common.saving') : t('common.saveChanges')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="field span-2">
          <span>{t('settings.models.displayName')}</span>
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.contextWindow')}</span>
          <input className="input" type="number" min={1024} step={1024} value={contextWindow} onChange={(e) => setContextWindow(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.maxOutput')}</span>
          <input className="input" type="number" min={256} step={256} value={maxOutputTokens} onChange={(e) => setMaxOutputTokens(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.maxTokens')}</span>
          <input className="input" type="number" min={64} step={64} value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.temperature')}</span>
          <input className="input" type="number" min={0} max={2} step={0.05} value={temperature} onChange={(e) => setTemperature(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.topP')}</span>
          <input className="input" type="number" min={0} max={1} step={0.05} value={topP} onChange={(e) => setTopP(e.target.value)} />
        </label>
        <div className="field" />
        <label className="field">
          <span>{t('settings.models.inputPrice')}</span>
          <input className="input" type="number" min={0} step={0.01} value={inputPrice} onChange={(e) => setInputPrice(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('settings.models.outputPrice')}</span>
          <input className="input" type="number" min={0} step={0.01} value={outputPrice} onChange={(e) => setOutputPrice(e.target.value)} />
        </label>
        <label className="check-row span-2">
          <input type="checkbox" checked={streaming} onChange={(e) => setStreaming(e.target.checked)} />
          <span>{t('settings.models.streaming')}</span>
        </label>
        <label className="check-row span-2">
          <input type="checkbox" checked={toolCalling} onChange={(e) => setToolCalling(e.target.checked)} />
          <span>
            {t('settings.models.toolCalling')} {!toolCalling && <em className="hint"> — {t('settings.models.noTool')}</em>}
          </span>
        </label>
      </div>
    </Modal>
  );
}
