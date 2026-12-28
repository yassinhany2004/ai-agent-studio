import React, { useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronRight,
  ClipboardPaste,
  CloudDownload,
  Code2,
  FileArchive,
  FileText,
  FolderOpen,
  Globe,
  Info,
  Loader2,
  Pencil,
  Plus,
  Puzzle,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { api, apiErrorText } from '../api';
import { useApp } from '../store';
import { cx, downloadText, formatDateTime } from '../lib/format';
import type { SkillImportFile, SkillPublic } from '../../shared/types';

type AddMode = 'paste' | 'folder' | 'zip' | 'url';

const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|jar|so|dylib|dll|woff2?|ttf|otf|mp[34]|webm|wasm)$/i;

function bytesToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function AddSkillModal({ mode, onClose }: { mode: AddMode; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshSkills = useApp((s) => s.refreshSkills);

  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [folderFiles, setFolderFiles] = useState<Array<{ path: string; content: string; encoding: 'utf8' | 'base64' }>>([]);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const zipRef = useRef<HTMLInputElement>(null);

  const title = mode === 'paste' ? t('skills.pasteTitle') : mode === 'folder' ? t('skills.importFolder') : mode === 'zip' ? t('skills.importZip') : t('skills.importUrl');

  const onFolder = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setError(null);
    const list = Array.from(files).slice(0, 300);
    const out: Array<{ path: string; content: string; encoding: 'utf8' | 'base64' }> = [];
    let total = 0;
    for (const f of list) {
      const rel = (f as any).webkitRelativePath || f.name;
      if (BINARY_EXT.test(rel) || f.size > 2 * 1024 * 1024) {
        if (f.size > 4 * 1024 * 1024 || total > 8 * 1024 * 1024) continue;
      }
      if (BINARY_EXT.test(rel)) {
        const buf = await f.arrayBuffer();
        out.push({ path: rel, content: bytesToBase64(buf), encoding: 'base64' });
        total += f.size;
      } else {
        const text = await f.text();
        out.push({ path: rel, content: text, encoding: 'utf8' });
        total += text.length;
      }
    }
    if (!out.length) {
      setError(t('skills.folderEmpty'));
      return;
    }
    setFolderFiles(out);
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      let created: SkillPublic;
      if (mode === 'paste') {
        if (!content.trim()) {
          setError(t('skills.contentInvalid'));
          return;
        }
        created = await api.createSkill({ content });
      } else if (mode === 'url') {
        if (!/^https?:\/\//i.test(url.trim())) {
          setError(t('skills.urlHint'));
          return;
        }
        created = await api.createSkill({ url: url.trim() });
      } else if (mode === 'zip') {
        if (!zipFile) return;
        created = await api.importSkillZip(zipFile);
      } else {
        if (!folderFiles.length) {
          setError(t('skills.folderEmpty'));
          return;
        }
        const files: SkillImportFile[] = folderFiles.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding }));
        created = await api.createSkill({ files });
      }
      await refreshSkills();
      pushToast('success', t('skills.imported', { name: created.name }));
      onClose();
    } catch (err) {
      setError(apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  const canSubmit =
    mode === 'paste' ? !!content.trim() : mode === 'url' ? /^https?:\/\//i.test(url.trim()) : mode === 'zip' ? !!zipFile : folderFiles.length > 0;

  return (
    <Modal
      title={title}
      onClose={onClose}
      size="lg"
      busy={busy}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={busy || !canSubmit}>
            {busy ? <Loader2 size={15} className="spin" /> : <Plus size={15} />} {busy ? t('common.saving') : t('skills.add')}
          </button>
        </>
      }
    >
      {error && (
        <div className="inline-error" role="alert">
          <Info size={15} /> <span>{error}</span>
        </div>
      )}

      {mode === 'paste' && (
        <>
          <label className="field">
            <span>{t('skills.pasteLabel')}</span>
            <textarea
              className="textarea mono"
              dir="ltr"
              rows={14}
              data-autofocus
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={t('skills.pastePlaceholder')}
              spellCheck={false}
            />
            <small className="hint">{t('skills.pasteHint')}</small>
          </label>
          <div className="modal-sample-row">
            <span className="hint">{t('skills.pastePlaceholder').split('\n')[0]}</span>
            <button
              type="button"
              className="link-btn"
              onClick={() =>
                setContent(
                  '---\nname: Release Notes Writer\ndescription: Turn a list of merged changes into clear, categorized release notes. Use for changelogs and version announcements.\nversion: 1.0.0\n---\n\n# Release Notes Writer\n\nWhen invoked:\n1. Group changes into Added, Changed, Fixed, Removed, Security.\n2. Write one concise line per change in user-facing language.\n3. Put breaking changes first and highlight migration steps.\n4. End with a short upgrade checklist.\n',
                )
              }
            >
              {t('common.preview')}: {t('common.default')}
            </button>
          </div>
        </>
      )}

      {mode === 'folder' && (
        <div className="skill-import-box">
          <FolderOpen size={30} />
          <p>{t('skills.folderHint')}</p>
          <input
            ref={folderRef}
            type="file"
            hidden
            multiple
            // @ts-expect-error non-standard but widely supported directory picker
            webkitdirectory=""
            directory=""
            onChange={(e) => void onFolder(e.target.files)}
          />
          <button type="button" className="btn btn-outline" onClick={() => folderRef.current?.click()}>
            <FolderOpen size={15} /> {t('skills.importFolder')}
          </button>
          {folderFiles.length > 0 && (
            <div className="skill-files-preview">
              {folderFiles.slice(0, 40).map((f) => (
                <span key={f.path} className="re-chip" dir="ltr">
                  {f.path}
                </span>
              ))}
              {folderFiles.length > 40 && <span className="hint">+{folderFiles.length - 40}</span>}
            </div>
          )}
        </div>
      )}

      {mode === 'zip' && (
        <div className="skill-import-box">
          <FileArchive size={30} />
          <p>{t('skills.zipHint')}</p>
          <input
            ref={zipRef}
            type="file"
            hidden
            accept=".zip,application/zip"
            onChange={(e) => {
              setZipFile(e.target.files?.[0] || null);
              setError(null);
            }}
          />
          <button type="button" className="btn btn-outline" onClick={() => zipRef.current?.click()}>
            <FileArchive size={15} /> {t('skills.importZip')}
          </button>
          {zipFile && (
            <div className="zip-selected">
              <FileArchive size={14} /> {zipFile.name} <span className="muted">({Math.round(zipFile.size / 1024)} KB)</span>
            </div>
          )}
        </div>
      )}

      {mode === 'url' && (
        <div className="field">
          <label className="field">
            <span>{t('skills.urlLabel')}</span>
            <input
              className="input"
              dir="ltr"
              data-autofocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('skills.urlPlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit) void submit();
              }}
            />
            <small className="hint">{t('skills.urlHint')}</small>
          </label>
        </div>
      )}
    </Modal>
  );
}

function SkillEditModal({ skill, onClose }: { skill: SkillPublic; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshSkills = useApp((s) => s.refreshSkills);
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(skill.description);
  const [version, setVersion] = useState(skill.version);
  const [instructions, setInstructions] = useState(skill.instructions);
  const [enabled, setEnabled] = useState(skill.enabled);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!name.trim() || !description.trim()) {
      pushToast('error', t('skills.contentInvalid'));
      return;
    }
    setBusy(true);
    try {
      await api.updateSkill(skill.id, { name: name.trim(), description: description.trim(), version: version.trim() || '1.0.0', instructions, enabled });
      await refreshSkills();
      pushToast('success', t('skills.updated'));
      onClose();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('skills.editTitle')}
      subtitle={`/${skill.slug}`}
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
          <span>{t('skills.slug')}</span>
          <input className="input mono" value={`/${skill.slug}`} disabled />
          <small className="hint">{t('skills.slugNote', { slug: skill.slug })}</small>
        </label>
        <label className="field">
          <span>{t('skills.name')}</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} data-autofocus />
        </label>
        <label className="field">
          <span>{t('skills.version')}</span>
          <input className="input" value={version} onChange={(e) => setVersion(e.target.value)} maxLength={24} />
        </label>
        <label className="field span-2">
          <span>{t('skills.description')}</span>
          <textarea className="textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </label>
        <label className="field span-2">
          <span>{t('skills.instructionsLabel')}</span>
          <textarea className="textarea mono" dir="ltr" rows={12} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
        </label>
        <label className="check-row span-2">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>{enabled ? t('skills.enabled') : t('skills.disabled')}</span>
        </label>
      </div>
    </Modal>
  );
}

function SkillViewModal({ skill, onClose }: { skill: SkillPublic; onClose: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const [resource, setResource] = useState<{ path: string; content: string } | null>(null);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);

  const readResource = async (path: string) => {
    setLoadingPath(path);
    try {
      const res = await api.readSkillResource(skill.id, path);
      setResource({ path: res.path, content: res.content });
    } catch (err) {
      pushToast('error', `${t('skills.resourceUnavailable')} ${err instanceof Error ? err.message : ''}`);
    } finally {
      setLoadingPath(null);
    }
  };

  return (
    <Modal title={skill.name} subtitle={`/${skill.slug} · v${skill.version}`} onClose={onClose} size="lg">
      <div className="skill-view">
        <p className="skill-view-desc">{skill.description}</p>
        <div className="skill-view-meta">
          <span className="pill-soft">{skill.enabled ? t('skills.enabled') : t('skills.disabled')}</span>
          <span className="pill-soft">
            {t('skills.source')}: {skill.source}
          </span>
          <span className="pill-soft">
            {t('skills.resources', { count: skill.resources.length })}
          </span>
        </div>
        <div className="skill-view-section">
          <div className="skill-view-label">
            <BookOpen size={14} /> {t('skills.instructions')}
          </div>
          <pre className="skill-instructions" dir="auto">
            {skill.instructions}
          </pre>
        </div>
        {skill.resources.length > 0 && (
          <div className="skill-view-section">
            <div className="skill-view-label">
              <FolderOpen size={14} /> {t('skills.resourcesTitle')}
            </div>
            <div className="skill-resource-list">
              {skill.resources.map((r) => (
                <button key={r} type="button" className={cx('skill-resource', resource?.path === r && 'active')} onClick={() => void readResource(r)} dir="ltr">
                  {loadingPath === r ? <Loader2 size={13} className="spin" /> : <FileText size={13} />} {r}
                </button>
              ))}
            </div>
            {resource && (
              <div className="skill-resource-view">
                <div className="skill-view-label">
                  {t('skills.resourceContent')}: <code dir="ltr">{resource.path}</code>
                </div>
                <pre className="skill-instructions" dir="auto">
                  {resource.content.length > 80_000 ? `${resource.content.slice(0, 80_000)}\n…` : resource.content}
                </pre>
              </div>
            )}
          </div>
        )}
        <div className="skill-invoke-note">
          <Info size={14} /> {t('skills.invokeHint', { slug: skill.slug })}
        </div>
      </div>
    </Modal>
  );
}

function SkillCard({ skill, onView, onEdit }: { skill: SkillPublic; onView: () => void; onEdit: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const refreshSkills = useApp((s) => s.refreshSkills);
  const confirm = useApp((s) => s.confirm);

  const toggle = async () => {
    try {
      await api.updateSkill(skill.id, { enabled: !skill.enabled });
      await refreshSkills();
    } catch (err) {
      pushToast('error', apiErrorText(err, lang) || t('skills.toggleError'));
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('skills.deleteConfirm', { name: skill.name }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteSkill(skill.id);
      await refreshSkills();
      pushToast('success', t('skills.deleted'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    }
  };

  return (
    <div className={cx('skill-card', !skill.enabled && 'disabled')}>
      <div className="skill-card-head">
        <div className="skill-card-icon">
          <Puzzle size={19} />
        </div>
        <div className="skill-card-title">
          <strong>{skill.name}</strong>
          <code dir="ltr">/{skill.slug}</code>
        </div>
        <label className="switch" title={skill.enabled ? t('skills.enabled') : t('skills.disabled')}>
          <input type="checkbox" checked={skill.enabled} onChange={() => void toggle()} aria-label={skill.enabled ? t('skills.enabled') : t('skills.disabled')} />
          <span className="switch-track" />
        </label>
      </div>
      <p className="skill-card-desc">{skill.description}</p>
      <div className="skill-card-tags">
        <span className="pill-soft">v{skill.version}</span>
        <span className="pill-soft">{skill.enabled ? t('skills.enabled') : t('skills.disabled')}</span>
        {skill.resources.length > 0 && (
          <span className="pill-soft">
            <FolderOpen size={11} /> {t('skills.resources', { count: skill.resources.length })}
          </span>
        )}
        <span className="pill-soft">
          {t('skills.source')}: {skill.source}
        </span>
      </div>
      <div className="skill-card-foot">
        <button type="button" className="btn btn-outline btn-xs" onClick={onView}>
          <BookOpen size={13} /> {t('skills.view')}
        </button>
        <button type="button" className="btn btn-ghost btn-xs" onClick={onEdit}>
          <Pencil size={13} /> {t('skills.edit')}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-xs"
          onClick={() => {
            const md = `---\nname: ${skill.name}\ndescription: ${skill.description}\nversion: ${skill.version}\n---\n\n${skill.instructions}\n`;
            downloadText(`${skill.slug}.SKILL.md`, md, 'text/markdown;charset=utf-8');
          }}
          title={t('common.export')}
        >
          <Code2 size={13} /> SKILL.md
        </button>
        <span className="flex-spacer" />
        <button type="button" className="icon-btn sm danger-ghost" onClick={() => void remove()} title={t('common.delete')} aria-label={t('common.delete')}>
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}

export function SkillsPage() {
  const t = useApp((s) => s.t);
  const skills = useApp((s) => s.skills);
  const refreshSkills = useApp((s) => s.refreshSkills);
  const [addMode, setAddMode] = useState<AddMode | null>(null);
  const [viewing, setViewing] = useState<SkillPublic | null>(null);
  const [editing, setEditing] = useState<SkillPublic | null>(null);
  const [query, setQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.slug.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
      .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  }, [skills, query]);

  const enabledCount = skills.filter((s) => s.enabled).length;
  // Keep the view/edit modals in sync with refreshed data.
  const viewingLive = viewing ? skills.find((s) => s.id === viewing.id) || viewing : null;
  const editingLive = editing ? skills.find((s) => s.id === editing.id) || editing : null;

  return (
    <div className="page skills-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            <Puzzle size={24} /> {t('skills.title')}
          </h1>
          <p className="page-sub">{t('skills.subtitle')}</p>
        </div>
        <div className="page-head-actions">
          <div className="add-menu-wrap">
            <button type="button" className="btn btn-primary" onClick={() => setMenuOpen((v) => !v)} aria-expanded={menuOpen}>
              <Plus size={16} /> {t('skills.add')}
            </button>
            {menuOpen && (
              <>
                <div className="menu-scrim" onClick={() => setMenuOpen(false)} />
                <div className="menu-pop add-menu" role="menu">
                  <button type="button" className="menu-item" role="menuitem" onClick={() => { setMenuOpen(false); setAddMode('paste'); }}>
                    <ClipboardPaste size={15} /> {t('skills.importPaste')}
                  </button>
                  <button type="button" className="menu-item" role="menuitem" onClick={() => { setMenuOpen(false); setAddMode('folder'); }}>
                    <FolderOpen size={15} /> {t('skills.importFolder')}
                  </button>
                  <button type="button" className="menu-item" role="menuitem" onClick={() => { setMenuOpen(false); setAddMode('zip'); }}>
                    <FileArchive size={15} /> {t('skills.importZip')}
                  </button>
                  <button type="button" className="menu-item" role="menuitem" onClick={() => { setMenuOpen(false); setAddMode('url'); }}>
                    <Globe size={15} /> {t('skills.importUrl')}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="skills-toolbar">
        <div className="input-icon-wrap skills-search">
          <Search size={15} />
          <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('common.search')} aria-label={t('common.search')} />
        </div>
        <span className="soft-count">
          {enabledCount} {t('skills.enabled')} / {skills.length}
        </span>
        <button type="button" className="icon-btn sm" onClick={() => void refreshSkills()} title={t('common.refresh')} aria-label={t('common.refresh')}>
          <CloudDownload size={15} />
        </button>
      </div>

      <div className="progressive-note">
        <Info size={15} />
        <span>{t('skills.subtitle')}</span>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <Puzzle size={28} />
          </div>
          <h3>{skills.length === 0 ? t('skills.empty') : t('common.none')}</h3>
          {skills.length === 0 && (
            <div className="empty-actions">
              <button type="button" className="btn btn-primary" onClick={() => setAddMode('paste')}>
                <ClipboardPaste size={15} /> {t('skills.importPaste')}
              </button>
              <button type="button" className="btn btn-outline" onClick={() => setAddMode('zip')}>
                <FileArchive size={15} /> {t('skills.importZip')}
              </button>
              <button type="button" className="btn btn-outline" onClick={() => setAddMode('url')}>
                <Globe size={15} /> {t('skills.importUrl')}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="skills-grid">
          {filtered.map((skill) => (
            <SkillCard key={skill.id} skill={skill} onView={() => setViewing(skill)} onEdit={() => setEditing(skill)} />
          ))}
        </div>
      )}

      {addMode && <AddSkillModal mode={addMode} onClose={() => setAddMode(null)} />}
      {viewingLive && (
        <>
          <SkillViewModal skill={viewingLive} onClose={() => setViewing(null)} />
        </>
      )}
      {editingLive && <SkillEditModal skill={editingLive} onClose={() => setEditing(null)} />}
    </div>
  );
}
