import React, { useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  FileJson,
  Info,
  Languages,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UsersRound,
  Variable,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { api, apiErrorText } from '../api';
import { BrandGlyph, glyphForAvatar } from '../components/BrandGlyph';
import { useApp } from '../store';
import { cx } from '../lib/format';
import { MAX_SYSTEM_PROMPT_CHARS } from '../../shared/constants';
import type { Language, PermissionLevel, PersonaInput, PersonaPublic, ToolKind, ToolPermissions } from '../../shared/types';

const KIND_KEYS: ToolKind[] = ['read', 'write', 'shell', 'network'];
const LEVELS: Array<Exclude<PermissionLevel, 'ask'>> = ['allow', 'deny'];
const VARIABLES = ['{{user_name}}', '{{language}}', '{{date}}'];

/** Characters as a person counts them: one Arabic letter or one emoji is one. */
function countChars(s: string): number {
  return [...s].length;
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

function defaultPermissions(): ToolPermissions {
  return { read: 'allow', write: 'ask', shell: 'ask', network: 'ask', destructive: 'ask' };
}

function downloadUrl(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

interface Draft {
  id?: string;
  name: string;
  avatar: string;
  description: string;
  systemPrompt: string;
  temperature: number;
  language: 'en' | 'ar' | 'auto';
  defaultProviderId: string | null;
  defaultModelId: string | null;
  enabledSkills: string[];
  toolPermissions: ToolPermissions;
}

function emptyDraft(): Draft {
  return {
    name: '',
    avatar: '🤖',
    description: '',
    systemPrompt: '',
    temperature: 0.7,
    language: 'auto',
    defaultProviderId: null,
    defaultModelId: null,
    enabledSkills: [],
    toolPermissions: defaultPermissions(),
  };
}

function draftFromPersona(p: PersonaPublic): Draft {
  return {
    id: p.id,
    name: p.name,
    avatar: p.avatar || '🤖',
    description: p.description || '',
    systemPrompt: p.systemPrompt || '',
    temperature: p.temperature,
    language: p.language,
    defaultProviderId: p.defaultProviderId,
    defaultModelId: p.defaultModelId,
    enabledSkills: [...(p.enabledSkills || [])],
    toolPermissions: { ...defaultPermissions(), ...p.toolPermissions },
  };
}

function PersonaEditor({ draft, onClose }: { draft: Draft; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const models = useApp((s) => s.models);
  const providers = useApp((s) => s.providers);
  const skills = useApp((s) => s.skills);
  const refreshPersonas = useApp((s) => s.refreshPersonas);
  const pushToast = useApp((s) => s.pushToast);
  const [form, setForm] = useState<Draft>(draft);
  const [busy, setBusy] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const isEdit = !!draft.id;

  const patch = (p: Partial<Draft>) => setForm((f) => ({ ...f, ...p }));

  const insertVariable = (v: string) => {
    const el = promptRef.current;
    if (!el) {
      patch({ systemPrompt: `${form.systemPrompt}${v}` });
      return;
    }
    const start = el.selectionStart ?? form.systemPrompt.length;
    const end = el.selectionEnd ?? start;
    const next = form.systemPrompt.slice(0, start) + v + form.systemPrompt.slice(end);
    patch({ systemPrompt: next });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + v.length, start + v.length);
    });
  };

  const toggleSkill = (id: string) => {
    setForm((f) => ({
      ...f,
      enabledSkills: f.enabledSkills.includes(id) ? f.enabledSkills.filter((x) => x !== id) : [...f.enabledSkills, id],
    }));
  };

  const setPerm = (kind: ToolKind, level: PermissionLevel) => {
    setForm((f) => ({ ...f, toolPermissions: { ...f.toolPermissions, [kind]: level, destructive: 'ask' } }));
  };

  const save = async () => {
    if (!form.name.trim()) {
      pushToast('error', t('personas.nameRequired'));
      return;
    }
    const promptChars = countChars(form.systemPrompt);
    if (promptChars > MAX_SYSTEM_PROMPT_CHARS) {
      pushToast('error', t('personas.promptTooLong', { count: formatCount(promptChars), max: formatCount(MAX_SYSTEM_PROMPT_CHARS) }));
      return;
    }
    setBusy(true);
    try {
      const body: PersonaInput = {
        name: form.name.trim(),
        avatar: form.avatar.trim() || '🤖',
        description: form.description.trim(),
        systemPrompt: form.systemPrompt,
        temperature: Math.max(0, Math.min(2, Number(form.temperature) || 0)),
        language: form.language,
        defaultProviderId: form.defaultProviderId || null,
        defaultModelId: form.defaultModelId || null,
        enabledSkills: form.enabledSkills,
        toolPermissions: form.toolPermissions,
      };
      if (isEdit && draft.id) await api.updatePersona(draft.id, body);
      else await api.createPersona(body);
      await refreshPersonas();
      pushToast('success', t('personas.saved'));
      onClose();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  const modelValue = form.defaultProviderId && form.defaultModelId ? `${form.defaultProviderId}::${form.defaultModelId}` : '';

  return (
    <Modal
      title={isEdit ? t('personas.edit') : t('personas.createTitle')}
      onClose={onClose}
      size="xl"
      busy={busy}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? <Loader2 size={15} className="spin" /> : null} {busy ? t('common.saving') : t('common.save')}
          </button>
        </>
      }
    >
      <div className="form-grid persona-form">
        <label className="field field-avatar">
          <span>{t('personas.avatar')}</span>
          <input className="input avatar-input" value={form.avatar} onChange={(e) => patch({ avatar: e.target.value.slice(0, 8) })} placeholder={t('personas.avatarPlaceholder')} data-autofocus />
        </label>
        <label className="field">
          <span>{t('common.name')}</span>
          <input className="input" value={form.name} onChange={(e) => patch({ name: e.target.value })} maxLength={80} />
        </label>
        <label className="field">
          <span>{t('personas.languageLabel')}</span>
          <select className="select" value={form.language} onChange={(e) => patch({ language: e.target.value as 'en' | 'ar' | 'auto' })}>
            <option value="auto">{t('personas.lang.auto')}</option>
            <option value="en">{t('personas.lang.en')}</option>
            <option value="ar">{t('personas.lang.ar')}</option>
          </select>
        </label>
        <label className="field span-2">
          <span>{t('common.description')}</span>
          <input className="input" value={form.description} onChange={(e) => patch({ description: e.target.value })} maxLength={240} />
        </label>

        <div className="field span-2">
          <div className="field-head-row">
            <span>{t('personas.systemPrompt')}</span>
            <div className="var-chips">
              <span className="var-label">
                <Variable size={12} /> {t('personas.variables')}:
              </span>
              {VARIABLES.map((v) => (
                <button key={v} type="button" className="var-chip" onClick={() => insertVariable(v)} dir="ltr">
                  {v}
                </button>
              ))}
            </div>
          </div>
          <textarea
            ref={promptRef}
            className="textarea mono persona-prompt"
            dir="auto"
            rows={11}
            value={form.systemPrompt}
            onChange={(e) => patch({ systemPrompt: e.target.value })}
            placeholder="You are …"
          />
          <small
            className="hint"
            style={countChars(form.systemPrompt) > MAX_SYSTEM_PROMPT_CHARS ? { color: 'var(--danger, #ef4444)', fontWeight: 600 } : undefined}
          >
            {t('personas.promptCount', { count: formatCount(countChars(form.systemPrompt)), max: formatCount(MAX_SYSTEM_PROMPT_CHARS) })}
          </small>
          <small className="hint">{t('personas.variablesHint')}</small>
        </div>

        <label className="field">
          <span>
            {t('personas.temperature')}: <strong>{Number(form.temperature).toFixed(2)}</strong>
          </span>
          <input type="range" min={0} max={2} step={0.05} value={form.temperature} onChange={(e) => patch({ temperature: Number(e.target.value) })} className="range" />
        </label>
        <label className="field">
          <span>{t('personas.defaultModel')}</span>
          <select
            className="select"
            value={modelValue}
            onChange={(e) => {
              const v = e.target.value;
              if (!v) patch({ defaultProviderId: null, defaultModelId: null });
              else {
                const [pid, ...rest] = v.split('::');
                patch({ defaultProviderId: pid, defaultModelId: rest.join('::') });
              }
            }}
          >
            <option value="">{t('personas.defaultModelAuto')}</option>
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
        </label>

        <div className="field span-2">
          <span className="field-title">
            <Sparkles size={14} /> {t('personas.skills')}
          </span>
          <small className="hint">{t('personas.skillsHint')}</small>
          {skills.length === 0 ? (
            <div className="hint">{t('personas.noSkills')}</div>
          ) : (
            <div className="skill-checks">
              {skills.map((s) => (
                <label key={s.id} className={cx('skill-check', form.enabledSkills.includes(s.slug) && 'checked', !s.enabled && 'is-off')}>
                  <input type="checkbox" checked={form.enabledSkills.includes(s.slug)} onChange={() => toggleSkill(s.slug)} />
                  <span>
                    <strong>/{s.slug}</strong> — {s.name}
                    {!s.enabled && <em> ({t('skills.disabled')})</em>}
                  </span>
                </label>
              ))}
            </div>
          )}
          <small className="hint">
            {form.enabledSkills.length === 0 ? t('personas.skillsAll') : t('personas.skillsSome', { count: form.enabledSkills.length })}
          </small>
        </div>

        <div className="field span-2">
          <span className="field-title">
            <ShieldCheck size={14} /> {t('personas.permissions')}
          </span>
          <p className="hint">{t('personas.perm.note')}</p>
          <div className="perm-table">
            {KIND_KEYS.map((kind) => (
              <div key={kind} className="perm-row">
                <span className="perm-label">{t(`personas.perm.${kind}` as any)}</span>
                <div className="seg-control" role="group" aria-label={t(`personas.perm.${kind}` as any)}>
                  {(['allow', 'ask', 'deny'] as PermissionLevel[]).map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      className={cx(form.toolPermissions[kind] === lv && 'active', `lv-${lv}`)}
                      onClick={() => setPerm(kind, lv)}
                      aria-pressed={form.toolPermissions[kind] === lv}
                    >
                      {t(`personas.perm.${lv}` as any)}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            <div className="perm-row">
              <span className="perm-label">{t('personas.perm.fullAuto')}</span>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={form.toolPermissions.autoApprove !== false}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, toolPermissions: { ...f.toolPermissions, autoApprove: e.target.checked } }))
                  }
                />
                <span>{form.toolPermissions.autoApprove !== false ? t('personas.perm.fullAutoOn') : t('personas.perm.fullAutoOff')}</span>
              </label>
            </div>
            <div className="perm-row">
              <span className="perm-label">
                destructive <em>(delete, overwrite, side effects)</em>
              </span>
              <span className="pill-soft">{t('personas.perm.ask')} — {form.toolPermissions.autoApprove !== false ? t('personas.perm.fullAutoOn') : t('personas.perm.ask')}</span>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function PersonaCard({
  persona,
  onEdit,
  onDuplicate,
  onDelete,
  onUse,
}: {
  persona: PersonaPublic;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onUse: () => void;
}) {
  const t = useApp((s) => s.t);
  const models = useApp((s) => s.models);
  const [menuOpen, setMenuOpen] = useState(false);
  const model = persona.defaultModelId ? models.find((m) => m.providerId === persona.defaultProviderId && m.modelId === persona.defaultModelId) : undefined;
  const blocked = KIND_KEYS.filter((k) => persona.toolPermissions?.[k] === 'deny');

  return (
    <div className="persona-card">
      <div className="persona-card-top">
        <div className="persona-avatar-lg" aria-hidden>
          <BrandGlyph name={glyphForAvatar(persona.avatar)} size={30} />
        </div>
        <div className="persona-card-title">
          <h3>{persona.name}</h3>
          <div className="persona-card-badges">
            {persona.isBuiltin && <span className="pill-soft accent">{t('personas.isBuiltin')}</span>}
            <span className="pill-soft">
              <Languages size={11} /> {t(`personas.lang.${persona.language}` as any)}
            </span>
          </div>
        </div>
        <div className="persona-menu-wrap">
          <button type="button" className="icon-btn sm" onClick={() => setMenuOpen((v) => !v)} aria-label={t('personas.moreActions')} aria-expanded={menuOpen}>
            <MoreHorizontal size={16} />
          </button>
          {menuOpen && (
            <>
              <div className="menu-scrim" onClick={() => setMenuOpen(false)} />
              <div className="menu-pop" role="menu">
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    downloadUrl(api.personaExportUrl(persona.id));
                  }}
                >
                  <FileJson size={14} /> {t('personas.exportOne')}
                </button>
                <button
                  type="button"
                  className="menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onDuplicate();
                  }}
                >
                  <Copy size={14} /> {t('common.duplicate')}
                </button>
                <div className="menu-sep" />
                <button
                  type="button"
                  className="menu-item danger"
                  role="menuitem"
                  disabled={persona.isBuiltin}
                  title={persona.isBuiltin ? t('personas.builtinNote') : undefined}
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete();
                  }}
                >
                  <Trash2 size={14} /> {t('common.delete')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      <p className="persona-desc">{persona.description || '—'}</p>
      <div className="persona-meta">
        <div className="persona-meta-row">
          <span>{t('personas.defaultModel')}</span>
          <strong>{model ? model.displayName || model.modelId : t('common.default')}</strong>
        </div>
        <div className="persona-meta-row">
          <span>{t('personas.skills')}</span>
          <strong>{persona.enabledSkills?.length ? t('personas.skillsSome', { count: persona.enabledSkills.length }) : t('personas.skillsAll')}</strong>
        </div>
        <div className="persona-meta-row">
          <span>{t('personas.blocks')}</span>
          <strong>{blocked.length ? blocked.map((k) => t(`personas.perm.${k}` as any)).join(', ') : t('common.none')}</strong>
        </div>
      </div>
      <div className="persona-card-foot">
        <button type="button" className="btn btn-primary btn-sm" onClick={onUse}>
          <MessageSquarePlus size={14} /> {t('personas.use')}
        </button>
        <button type="button" className="btn btn-outline btn-sm" onClick={onEdit}>
          <Pencil size={14} /> {t('common.edit')}
        </button>
      </div>
    </div>
  );
}

export function PersonasPage() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const personas = useApp((s) => s.personas);
  const refreshPersonas = useApp((s) => s.refreshPersonas);
  const newChat = useApp((s) => s.newChat);
  const setView = useApp((s) => s.setView);
  const pushToast = useApp((s) => s.pushToast);
  const confirm = useApp((s) => s.confirm);

  const [editing, setEditing] = useState<Draft | null>(null);
  const [filter, setFilter] = useState<'all' | 'en' | 'ar' | 'custom'>('all');
  const [query, setQuery] = useState('');
  const importRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return personas.filter((p) => {
      if (filter === 'custom' && p.isBuiltin) return false;
      if ((filter === 'en' || filter === 'ar') && p.language !== filter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q);
    });
  }, [personas, filter, query]);

  const usePersona = async (p: PersonaPublic) => {
    const session = await newChat({ personaId: p.id });
    if (session) setView('chat');
  };

  const duplicate = async (p: PersonaPublic) => {
    try {
      await api.duplicatePersona(p.id);
      await refreshPersonas();
      pushToast('success', t('personas.duplicated'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  const remove = async (p: PersonaPublic) => {
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('personas.deleteConfirm', { name: p.name }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deletePersona(p.id);
      await refreshPersonas();
      pushToast('success', t('personas.deleted'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  const onImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch {
        pushToast('error', t('personas.importNone'));
        return;
      }
      const res = await api.importPersonas(payload);
      await refreshPersonas();
      if (res.created.length) pushToast('success', t('personas.importedCount', { count: res.created.length }));
      else pushToast('error', res.errors[0] || t('personas.importNone'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      if (importRef.current) importRef.current.value = '';
    }
  };

  return (
    <div className="page personas-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <UsersRound size={24} /> {t('personas.title')}
          </h1>
          <p className="page-sub">{t('personas.subtitle')}</p>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn btn-ghost" onClick={() => importRef.current?.click()}>
            <Upload size={15} /> {t('personas.import')}
          </button>
          <input ref={importRef} type="file" accept=".json,application/json" hidden onChange={(e) => void onImport(e.target.files?.[0])} />
          <button type="button" className="btn btn-outline" onClick={() => downloadUrl(api.personaExportUrl())}>
            <Download size={15} /> {t('personas.exportAll')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => setEditing(emptyDraft())}>
            <Plus size={16} /> {t('personas.new')}
          </button>
        </div>
      </div>

      <div className="personas-toolbar">
        <div className="filter-tabs" role="tablist">
          {(['all', 'en', 'ar', 'custom'] as const).map((f) => (
            <button key={f} type="button" role="tab" aria-selected={filter === f} className={cx('filter-tab', filter === f && 'active')} onClick={() => setFilter(f)}>
              {f === 'all' ? t('common.all') : f === 'custom' ? t('common.custom') : f === 'en' ? t('personas.lang.en') : t('personas.lang.ar')}
            </button>
          ))}
        </div>
        <input className="input personas-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('common.search')} aria-label={t('common.search')} />
      </div>

      <div className="progressive-note">
        <Info size={15} />
        <span>{t('personas.builtinNote')}</span>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <UsersRound size={28} />
          </div>
          <h3>{t('common.none')}</h3>
        </div>
      ) : (
        <div className="personas-grid">
          {filtered.map((p) => (
            <PersonaCard
              key={p.id}
              persona={p}
              onEdit={() => setEditing(draftFromPersona(p))}
              onDuplicate={() => void duplicate(p)}
              onDelete={() => void remove(p)}
              onUse={() => void usePersona(p)}
            />
          ))}
        </div>
      )}

      {editing && <PersonaEditor draft={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
