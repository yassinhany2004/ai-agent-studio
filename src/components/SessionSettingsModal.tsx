import { useMemo, useState } from 'react';
import { MemoryStick, ShieldCheck } from 'lucide-react';
import { Modal } from './Modal';
import { BrandGlyph, glyphForAvatar } from './BrandGlyph';
import { useApp, useActiveSession } from '../store';
import { DEFAULT_TOKEN_BUDGET } from '../../shared/constants';
import { formatTokens } from '../lib/format';
import type { AgentMode, PermissionLevel, ToolKind } from '../../shared/types';

const KINDS: ToolKind[] = ['read', 'write', 'shell', 'network'];
const LEVELS: PermissionLevel[] = ['allow', 'ask', 'deny'];

export function SessionSettingsModal() {
  const t = useApp((s) => s.t);
  const open = useApp((s) => s.sessionSettingsOpen);
  const setOpen = useApp((s) => s.setSessionSettingsOpen);
  const session = useActiveSession();
  const personas = useApp((s) => s.personas);
  const projects = useApp((s) => s.projects);
  const updateSession = useApp((s) => s.updateSession);
  const refreshSessions = useApp((s) => s.refreshSessions);
  const pushToast = useApp((s) => s.pushToast);
  const running = useApp((s) => s.live.active);

  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [mode, setMode] = useState<AgentMode>('build');
  const [personaId, setPersonaId] = useState('');
  const [budget, setBudget] = useState('');
  const [overrides, setOverrides] = useState<Record<string, PermissionLevel | 'inherit'>>({});
  const [saving, setSaving] = useState(false);
  const [initializedFor, setInitializedFor] = useState<string | null>(null);

  // Re-initialize the form whenever the modal opens for a session.
  if (open && session && initializedFor !== `${session.id}:${session.updatedAt}`) {
    setInitializedFor(`${session.id}:${session.updatedAt}`);
    setTitle(session.title || '');
    setProjectId(session.projectId);
    setMode(session.mode);
    setPersonaId(session.personaId);
    setBudget(String(session.tokenBudget || ''));
    const ov: Record<string, PermissionLevel | 'inherit'> = {};
    for (const k of KINDS) ov[k] = (session.permissionsOverride?.[k] as PermissionLevel | undefined) || 'inherit';
    setOverrides(ov);
  }

  const persona = useMemo(() => personas.find((p) => p.id === (session?.personaId || '')), [personas, session?.personaId]);

  if (!open || !session) return null;

  const close = () => setOpen(false);

  const save = async () => {
    setSaving(true);
    try {
      const parsedBudget = Math.round(Number(budget));
      const nextBudget = Number.isFinite(parsedBudget) && parsedBudget >= 1000 ? Math.min(parsedBudget, 50_000_000) : DEFAULT_TOKEN_BUDGET;
      const cleanOverrides: Record<string, string> = {};
      for (const k of KINDS) {
        const v = overrides[k];
        if (v && v !== 'inherit') cleanOverrides[k] = v;
      }
      await updateSession({
        title: title.trim(),
        projectId,
        mode,
        personaId,
        tokenBudget: nextBudget,
        permissionsOverride: cleanOverrides,
      });
      pushToast('success', t('session.saved'));
      await refreshSessions();
      close();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t('chat.sessionSettings')}
      subtitle={session.workspaceDir}
      onClose={close}
      size="lg"
      busy={saving}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={close} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={saving}>
            {saving ? t('common.saving') : t('common.saveChanges')}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <label className="field span-2">
          <span>{t('session.title')}</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} data-autofocus />
        </label>
        <label className="field">
          <span>{t('sidebar.projects')}</span>
          <select className="select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('common.mode')}</span>
          <select className="select" value={mode} onChange={(e) => setMode(e.target.value as AgentMode)} disabled={running}>
            <option value="chat">{t('chat.mode.chat')}</option>
            <option value="plan">{t('chat.mode.plan')}</option>
            <option value="build">{t('chat.mode.build')}</option>
          </select>
        </label>
        <label className="field span-2">
          <span>{t('session.persona')}</span>
          <select className="select" value={personaId} onChange={(e) => setPersonaId(e.target.value)} disabled={running}>
            {personas.map((p) => (
              <option key={p.id} value={p.id}>
                <BrandGlyph name={glyphForAvatar(p.avatar)} size={14} /> {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field span-2">
          <span>{t('session.budget')}</span>
          <input
            className="input"
            type="number"
            min={1000}
            max={50_000_000}
            step={1000}
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
            placeholder={String(DEFAULT_TOKEN_BUDGET)}
          />
          <small className="hint">
            {t('session.budgetHint')}
            {session.usage ? ` · ${t('chat.budgetUsed', { used: formatTokens(session.usage.tokensUsed), budget: formatTokens(session.usage.budget) })}` : ''}
          </small>
        </label>

        <div className="field span-2">
          <span className="field-title">
            <ShieldCheck size={15} /> {t('session.permissions')}
          </span>
          <p className="hint">{t('session.permissionsHint')}</p>
          <div className="perm-table">
            {KINDS.map((kind) => (
              <div key={kind} className="perm-row">
                <span className="perm-label">
                  {t(`personas.perm.${kind}` as any)}
                  {persona && (
                    <em>
                      {t('session.persona')}: {t(`personas.perm.${persona.toolPermissions[kind]}` as any)}
                    </em>
                  )}
                </span>
                <div className="seg-control" role="group" aria-label={t(`personas.perm.${kind}` as any)}>
                  <button
                    type="button"
                    className={overrides[kind] === 'inherit' ? 'active' : ''}
                    onClick={() => setOverrides((o) => ({ ...o, [kind]: 'inherit' }))}
                    disabled={running}
                  >
                    {t('session.inherit')}
                  </button>
                  {LEVELS.map((lv) => {
                    const locked = persona?.toolPermissions?.[kind] === 'deny';
                    return (
                      <button
                        key={lv}
                        type="button"
                        className={overrides[kind] === lv ? `active lv-${lv}` : ''}
                        onClick={() => setOverrides((o) => ({ ...o, [kind]: lv }))}
                        disabled={running || locked}
                        title={locked ? t('personas.perm.note') : undefined}
                      >
                        {t(`personas.perm.${lv}` as any)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          {running && <small className="hint warn">{t('session.runningLock')}</small>}
        </div>

        <div className="field span-2">
          <span className="field-title">
            <MemoryStick size={15} /> {t('session.memory')}
          </span>
          {session.compactedCount > 0 && <small className="hint">{t('session.compacted', { count: session.compactedCount })}</small>}
          {session.memory ? (
            <pre className="memory-pre" dir="auto">
              {session.memory}
            </pre>
          ) : (
            <p className="hint">{t('session.memoryEmpty')}</p>
          )}
        </div>

        <div className="field span-2">
          <span className="field-title">{t('session.workspace')}</span>
          <code className="workspace-path">{session.workspaceDir}</code>
        </div>
      </div>
    </Modal>
  );
}
