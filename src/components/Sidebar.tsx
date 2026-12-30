import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BarChart3,
  Check,
  Download,
  EyeOff,
  FileJson,
  FileText,
  FolderPlus,
  Gamepad2,
  MonitorSmartphone,
  MoreHorizontal,
  Pencil,
  Plus,
  Puzzle,
  ScanSearch,
  Search,
  Settings,
  Sparkles,
  Trash2,
  Upload,
  UsersRound,
  SquareTerminal,
  Bot,
  Heart,
  X,
} from 'lucide-react';
import { api, apiErrorText } from '../api';
import { filterSessions, useApp, type View } from '../store';
import { cx, formatRelative, timeBucket } from '../lib/format';
import { DEFAULT_PROJECT_ID } from '../../shared/constants';
import type { I18nKey } from '../i18n';
import type { SessionPublic } from '../../shared/types';
import { SidebarSignature, SidebarSignatureMini } from './BrandCredit';

const NAV_ITEMS: Array<{ view: View; icon: typeof ScanSearch; key: I18nKey; badge?: string }> = [
  { view: 'agents', icon: Bot, key: 'nav.agents', badge: 'NEW' },
  { view: 'terminal', icon: SquareTerminal, key: 'nav.terminal', badge: 'CLI' },
  { view: 're', icon: ScanSearch, key: 'nav.re', badge: 'APK' },
  { view: 'skills', icon: Puzzle, key: 'nav.skills' },
  { view: 'personas', icon: UsersRound, key: 'nav.personas' },
  { view: 'games', icon: Gamepad2, key: 'nav.games', badge: 'NEW' },
  { view: 'pilot', icon: MonitorSmartphone, key: 'nav.pilot', badge: 'AI' },
  { view: 'usage', icon: BarChart3, key: 'nav.usage' },
  { view: 'support', icon: Heart, key: 'nav.support' },
  { view: 'settings', icon: Settings, key: 'nav.settings' },
];

function triggerDownload(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function SessionRow({ session, active }: { session: SessionPublic; active: boolean }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const [menuOpen, setMenuOpen] = useState(false);
  // The list scrolls inside the sidebar, so an absolutely positioned menu is
  // clipped by that scroll container: the lower items existed but were painted
  // outside the visible area. The menu is portalled to the body and placed from
  // the button's rect instead.
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const MENU_HEIGHT = 214;
  const MENU_WIDTH = 232;
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(session.title);
  const menuRef = useRef<HTMLDivElement>(null);
  const selectSession = useApp((s) => s.selectSession);
  const setView = useApp((s) => s.setView);
  const setSidebarOpen = useApp((s) => s.setSidebarOpen);
  const renameSession = useApp((s) => s.renameSession);
  const deleteSession = useApp((s) => s.deleteSession);
  const confirm = useApp((s) => s.confirm);
  const pushToast = useApp((s) => s.pushToast);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreRef.current && moreRef.current.contains(target)) return;
      if (menuRef.current && !menuRef.current.contains(target)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    setRenameValue(session.title);
  }, [session.title]);

  const title = session.title || t('sidebar.untitled');

  const commitRename = async () => {
    setRenaming(false);
    const next = renameValue.trim();
    if (next !== session.title) await renameSession(session.id, next);
  };

  const open = () => {
    void selectSession(session.id);
    setView('chat');
    setSidebarOpen(false);
  };

  const onDelete = async () => {
    setMenuOpen(false);
    const ok = await confirm({
      title: t('common.confirmDeleteTitle'),
      message: t('sidebar.deleteChatConfirm', { title }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      danger: true,
    });
    if (ok) void deleteSession(session.id);
  };

  return (
    <div className={cx('session-row', active && 'active')} data-session-id={session.id}>
      {renaming ? (
        <input
          className="rename-input"
          autoFocus
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitRename();
            } else if (e.key === 'Escape') {
              setRenameValue(session.title);
              setRenaming(false);
            }
          }}
          aria-label={t('sidebar.renameChat')}
        />
      ) : (
        <button type="button" className="session-main" onClick={open} title={title}>
          <span className="session-title">{title}</span>
          <span className="session-meta">
            <span className={cx('mode-chip', `mode-${session.mode}`)}>{t(`sidebar.mode.${session.mode}`)}</span>
            {session.active && <span className="live-pip" aria-label={t('chat.activeRun')} />}
            <span className="session-time">{formatRelative(session.updatedAt, lang)}</span>
          </span>
        </button>
      )}
      {!renaming && (
        <div className="session-menu-wrap" ref={menuRef}>
          <button
            type="button"
            className="icon-btn session-more"
            ref={moreRef}
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const below = rect.bottom + 4;
              const above = rect.top - MENU_HEIGHT - 4;
              const left = Math.min(Math.max(8, rect.right - MENU_WIDTH), window.innerWidth - MENU_WIDTH - 8);
              setMenuPos({
                top: below + MENU_HEIGHT > window.innerHeight - 8 ? Math.max(8, above) : below,
                left: Math.max(8, left),
              });
              setMenuOpen((v) => !v);
            }}
            aria-label={t('sidebar.chatMenu')}
            aria-expanded={menuOpen}
          >
            <MoreHorizontal size={16} />
          </button>
          {menuOpen && menuPos && createPortal(
            <div className="menu-pop menu-pop-fixed" role="menu" ref={menuRef} style={{ top: menuPos.top, left: menuPos.left }}>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setRenameValue(session.title);
                  setRenaming(true);
                }}
              >
                <Pencil size={14} /> {t('sidebar.renameChat')}
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  triggerDownload(api.exportSessionUrl(session.id, 'json'));
                }}
              >
                <FileJson size={14} /> {t('sidebar.exportJson')}
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  triggerDownload(api.exportSessionUrl(session.id, 'json', true));
                }}
              >
                <Download size={14} /> {t('sidebar.exportJsonEvents')}
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  triggerDownload(api.exportSessionUrl(session.id, 'md'));
                }}
              >
                <FileText size={14} /> {t('sidebar.exportMd')}
              </button>
              <div className="menu-sep" />
              <button type="button" className="menu-item danger" role="menuitem" onClick={() => void onDelete()}>
                <Trash2 size={14} /> {t('sidebar.deleteChat')}
              </button>
            </div>,
            document.body,
          )}
        </div>
      )}
    </div>
  );
}

export function Sidebar() {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const view = useApp((s) => s.view);
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const sessions = useApp((s) => s.sessions);
  const sessionsQuery = useApp((s) => s.sessionsQuery);
  const projectFilter = useApp((s) => s.projectFilter);
  const projects = useApp((s) => s.projects);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const liveActive = useApp((s) => s.live.active);
  // Derived arrays must be memoized outside the Zustand selector: v5 compares
  // snapshots by identity, so returning a fresh array from a selector causes an
  // infinite re-render loop (React #185 / "Maximum update depth exceeded").
  const visible = useMemo(
    () => filterSessions(sessions, sessionsQuery, projectFilter),
    [sessions, sessionsQuery, projectFilter],
  );
  const setSidebarOpen = useApp((s) => s.setSidebarOpen);
  const setSessionsQuery = useApp((s) => s.setSessionsQuery);
  const setProjectFilter = useApp((s) => s.setProjectFilter);
  const newChat = useApp((s) => s.newChat);
  const setView = useApp((s) => s.setView);
  const toggleSidebarCollapsed = useApp((s) => s.toggleSidebarCollapsed);
  const createProject = useApp((s) => s.createProject);
  const deleteProject = useApp((s) => s.deleteProject);
  const confirm = useApp((s) => s.confirm);
  const pushToast = useApp((s) => s.pushToast);
  const searchRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [projectName, setProjectName] = useState('');

  useEffect(() => {
    const focusSearch = () => searchRef.current?.focus();
    window.addEventListener('aias:focus-search', focusSearch);
    return () => window.removeEventListener('aias:focus-search', focusSearch);
  }, []);

  const groups = useMemo(() => {
    const today: SessionPublic[] = [];
    const week: SessionPublic[] = [];
    const older: SessionPublic[] = [];
    for (const s of visible) {
      const b = timeBucket(s.updatedAt);
      (b === 'today' ? today : b === 'week' ? week : older).push(s);
    }
    return { today, week, older };
  }, [visible]);

  const submitNewProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = projectName.trim();
    if (!clean) return;
    await createProject(clean);
    setProjectName('');
    setNewProjectOpen(false);
  };

  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const content = await file.text();
      const lower = file.name.toLowerCase();
      const format = lower.endsWith('.json') ? 'json' : lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt') ? 'markdown' : undefined;
      const res = await api.importSession(content, format);
      await useApp.getState().refreshSessions();
      await useApp.getState().selectSession(res.session.id);
      setView('chat');
      setSidebarOpen(false);
      pushToast('success', t('sidebar.imported'));
    } catch (err) {
      pushToast('error', apiErrorText(err, lang));
    } finally {
      if (importRef.current) importRef.current.value = '';
    }
  };

  return (
    <>
      <div className={cx('sidebar-overlay', sidebarOpen && 'show')} onClick={() => setSidebarOpen(false)} />
      <aside className={cx('sidebar', sidebarOpen && 'open', sidebarCollapsed && 'collapsed')} aria-label={t('appName')}>
        <div className="sidebar-head">
          <div className="brand">
            <div className="brand-logo" aria-hidden>
              <Sparkles size={19} />
            </div>
            <div className="brand-text">
              <strong>{t('appName')}</strong>
              <span>{t('appTagline')}</span>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn sidebar-close-mobile"
            onClick={() => setSidebarOpen(false)}
            aria-label={t('common.close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="sidebar-primary">
            <button
              type="button"
              className="btn btn-primary new-chat-btn"
              onClick={() => void newChat()}
              title={t('sidebar.newChat')}
            >
              <Plus size={18} />
              <span className="hide-collapsed">{t('sidebar.newChat')}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost import-chat-btn"
              onClick={() => void newChat({ private: true })}
              title={t('privacy.privateChatTitle')}
            >
              <EyeOff size={16} />
              <span className="hide-collapsed">{t('privacy.privateChat')}</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost import-chat-btn"
              onClick={() => importRef.current?.click()}
              title={t('sidebar.importChat')}
            >
              <Upload size={16} />
              <span className="hide-collapsed">{t('sidebar.importChat')}</span>
            </button>
            <input
              ref={importRef}
              type="file"
              accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain"
              hidden
              onChange={(e) => void onImportFile(e.target.files?.[0])}
            />
          </div>

          <div className="sidebar-search-wrap hide-collapsed">
            <Search size={15} className="search-icon" />
            <input
              ref={searchRef}
              id="session-search"
              className="sidebar-search"
              value={sessionsQuery}
              onChange={(e) => setSessionsQuery(e.target.value)}
              placeholder={t('sidebar.searchSessions')}
              aria-label={t('sidebar.searchSessions')}
            />
            {sessionsQuery && (
              <button type="button" className="search-clear" onClick={() => setSessionsQuery('')} aria-label={t('common.close')}>
                <X size={13} />
              </button>
            )}
          </div>

          <div className="project-row hide-collapsed">
            <select
              className="select project-select"
              value={projectFilter || ''}
              onChange={(e) => setProjectFilter(e.target.value || null)}
              aria-label={t('sidebar.projects')}
            >
              <option value="">{t('sidebar.allProjects')}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="icon-btn"
              title={t('sidebar.newProject')}
              onClick={() => setNewProjectOpen((v) => !v)}
              aria-label={t('sidebar.newProject')}
            >
              <FolderPlus size={17} />
            </button>
            {projectFilter && projectFilter !== DEFAULT_PROJECT_ID && (
              <button
                type="button"
                className="icon-btn danger-ghost"
                title={t('common.delete')}
                aria-label={t('common.delete')}
                onClick={async () => {
                  const p = projects.find((x) => x.id === projectFilter);
                  if (!p) return;
                  const ok = await confirm({
                    title: t('common.confirmDeleteTitle'),
                    message: t('sidebar.deleteProjectConfirm', { name: p.name }),
                    confirmLabel: t('common.delete'),
                    cancelLabel: t('common.cancel'),
                    danger: true,
                  });
                  if (ok) void deleteProject(p.id);
                }}
              >
                <Trash2 size={15} />
              </button>
            )}
          </div>

          {newProjectOpen && (
            <form className="new-project-form hide-collapsed" onSubmit={(e) => void submitNewProject(e)}>
              <input
                className="input input-sm"
                autoFocus
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder={t('sidebar.newProjectPlaceholder')}
                maxLength={80}
              />
              <button type="submit" className="icon-btn accent" aria-label={t('common.add')}>
                <Check size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => {
                  setNewProjectOpen(false);
                  setProjectName('');
                }}
                aria-label={t('common.cancel')}
              >
                <X size={16} />
              </button>
            </form>
          )}

          <div className="sessions-area hide-collapsed">
            {visible.length === 0 ? (
              <div className="sidebar-empty">{sessions.length === 0 ? t('sidebar.noSessions') : t('sidebar.noResults')}</div>
            ) : (
              (['today', 'week', 'older'] as const).map((key) => {
                const list = groups[key];
                if (!list.length) return null;
                return (
                  <div key={key} className="session-group">
                    <div className="session-group-title">{t(`sidebar.${key}`)}</div>
                    {list.map((s) => (
                      <SessionRow key={s.id} session={s} active={s.id === activeSessionId} />
                    ))}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <nav className="sidebar-nav" aria-label={t('nav.more')}>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = view === item.view;
            return (
              <button
                key={item.view}
                type="button"
                className={cx('nav-item', active && 'active')}
                onClick={() => setView(item.view)}
                title={t(item.key)}
              >
                <Icon size={18} />
                <span className="hide-collapsed">{t(item.key)}</span>
                {item.badge && (
                  <span className={cx('nav-badge hide-collapsed', item.badge === 'NEW' && 'accent')}>{item.badge}</span>
                )}
                {item.view === 'chat' && liveActive && <span className="live-pip" />}
              </button>
            );
          })}
          <button
            type="button"
            className="nav-item collapse-btn hide-mobile"
            onClick={toggleSidebarCollapsed}
            title={sidebarCollapsed ? t('common.open') : t('sidebar.collapse')}
          >
            <span className="collapse-icon">{sidebarCollapsed ? '»' : '«'}</span>
            <span className="hide-collapsed">{t('sidebar.collapse')}</span>
          </button>
        </nav>
        <div className="sidebar-foot">
          <div className="sidebar-conn hide-collapsed">
            <span className="local-dot" />
            <span>{t('sidebar.connected')}</span>
          </div>
          <SidebarSignature />
          <SidebarSignatureMini />
        </div>
      </aside>
    </>
  );
}
