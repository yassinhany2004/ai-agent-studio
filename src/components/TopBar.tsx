import { Activity, FolderOpen, Keyboard, Languages, Lock, LockOpen, Menu, Moon, Plus, Sun } from 'lucide-react';
import { selectActiveSession, useApp } from '../store';
import { STATUS_LABEL_KEY } from '../lib/live';
import { cx } from '../lib/format';
import type { I18nKey } from '../i18n';

const VIEW_TITLE: Record<string, I18nKey> = {
  chat: 'nav.chat',
  re: 're.title',
  skills: 'skills.title',
  personas: 'personas.title',
  games: 'games.title',
  pilot: 'pilot.title',
  usage: 'usage.title',
  settings: 'settings.title',
};

export function TopBar() {
  const t = useApp((s) => s.t);
  const view = useApp((s) => s.view);
  const theme = useApp((s) => s.theme);
  const toggleTheme = useApp((s) => s.toggleTheme);
  const toggleLang = useApp((s) => s.toggleLang);
  const setSidebarOpen = useApp((s) => s.setSidebarOpen);
  const setLiveOpen = useApp((s) => s.setLiveOpen);
  const liveOpen = useApp((s) => s.liveOpen);
  const rightTab = useApp((s) => s.rightTab);
  const setRightTab = useApp((s) => s.setRightTab);
  const live = useApp((s) => s.live);
  const activeSession = useApp((s) => selectActiveSession(s));
  const newChat = useApp((s) => s.newChat);
  const setShortcutsOpen = useApp((s) => s.setShortcutsOpen);
  const privacy = useApp((s) => s.privacy);
  const openSettings = useApp((s) => s.openSettings);
  const pendingCount = live.pendingApprovals.length;
  const active = live.active;
  const stateKey = live.status.state;
  const statusLabel = t((STATUS_LABEL_KEY[stateKey] || 'live.status.idle') as I18nKey);

  const openLiveTab = (tab: 'live' | 'files') => {
    if (liveOpen && rightTab === tab) setLiveOpen(false);
    else setRightTab(tab);
  };

  return (
    <header className="topbar">
      <button type="button" className="icon-btn mobile-menu-btn" onClick={() => setSidebarOpen(true)} aria-label={t('top.menu')}>
        <Menu size={20} />
      </button>

      <div className="topbar-title">
        {view === 'chat' ? (
          <>
            <span className="topbar-chat-title">{activeSession ? activeSession.title || t('sidebar.untitled') : t('nav.chat')}</span>
            <span className={cx('status-pill', active && 'is-active', `st-${stateKey}`)}>
              <span className="status-dot" />
              {active ? statusLabel : t('chat.ready')}
            </span>
            {activeSession?.private && <span className="status-pill privacy-pill">{t('privacy.privateBadge')}</span>}
            {privacy.locked && (
              <button
                type="button"
                className={cx('status-pill privacy-pill', privacy.unlocked && 'is-active')}
                title={t('privacy.lockBadge')}
                onClick={() => openSettings('privacy')}
              >
                {privacy.unlocked ? <LockOpen size={13} /> : <Lock size={13} />}
                {privacy.locked && !privacy.unlocked ? t('privacy.lockBadge') : t('privacy.unlockBadge')}
              </button>
            )}
          </>
        ) : (
          <span className="topbar-view-title">{t(VIEW_TITLE[view] || 'nav.chat')}</span>
        )}
      </div>

      <div className="topbar-actions">
        <button type="button" className="icon-btn hide-desktop" onClick={() => void newChat()} title={t('top.newChat')} aria-label={t('top.newChat')}>
          <Plus size={19} />
        </button>
        {view === 'chat' && (
          <>
            <button
              type="button"
              className={cx('topbar-toggle', liveOpen && rightTab === 'live' && 'active', active && 'running')}
              onClick={() => openLiveTab('live')}
              title={t('top.liveOpen')}
              aria-pressed={liveOpen && rightTab === 'live'}
            >
              <Activity size={17} />
              <span className="hide-mobile">{t('top.live')}</span>
              {pendingCount > 0 && <span className="count-badge warn">{pendingCount}</span>}
              {active && pendingCount === 0 && <span className="live-pip" />}
            </button>
            <button
              type="button"
              className={cx('topbar-toggle', liveOpen && rightTab === 'files' && 'active')}
              onClick={() => openLiveTab('files')}
              title={t('top.files')}
              aria-pressed={liveOpen && rightTab === 'files'}
            >
              <FolderOpen size={17} />
              <span className="hide-mobile">{t('top.files')}</span>
            </button>
          </>
        )}
        <button type="button" className="icon-btn hide-mobile" onClick={toggleLang} title={t('top.langSwitch')} aria-label={t('top.langSwitch')}>
          <Languages size={18} />
          <span className="lang-label">{t('top.lang')}</span>
        </button>
        <button type="button" className="icon-btn" onClick={toggleTheme} title={t('top.theme')} aria-label={t('top.theme')}>
          {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
        </button>
        <button
          type="button"
          className="icon-btn hide-mobile"
          onClick={() => setShortcutsOpen(true)}
          title={t('top.shortcuts')}
          aria-label={t('top.shortcuts')}
        >
          <Keyboard size={18} />
        </button>
      </div>
    </header>
  );
}
