import { useEffect } from 'react';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { useApp, type View } from './store';
import { BackgroundFX } from './components/BackgroundFX';
import { AiMascot3D } from './components/AiMascot3D';
import { MascotWidget } from './components/MascotWidget';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { BottomNav } from './components/BottomNav';
import { LivePanel } from './components/LivePanel';
import { ModelPicker } from './components/ModelPicker';
import { SessionSettingsModal } from './components/SessionSettingsModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { Toasts, ConfirmHost } from './components/Toasts';
import { LockScreen } from './components/LockScreen';
import { AboutModal, BrandCredit } from './components/BrandCredit';
import { ChatPage } from './pages/ChatPage';
import { ReLabPage } from './pages/ReLabPage';
import { SkillsPage } from './pages/SkillsPage';
import { PersonasPage } from './pages/PersonasPage';
import { SettingsPage } from './pages/SettingsPage';
import { UsagePage } from './pages/UsagePage';
import { GamesPage } from './pages/GamesPage';
import { ScreenPilotPage } from './pages/ScreenPilotPage';
import { cx } from './lib/format';

const VIEW_ORDER: View[] = ['chat', 're', 'skills', 'personas', 'games', 'pilot', 'usage', 'settings'];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

function useGlobalShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const state = useApp.getState();
      const mod = e.ctrlKey || e.metaKey;
      const typing = isTypingTarget(e.target);

      if (mod && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void state.newChat();
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (state.view !== 'chat') state.setView('chat');
        state.setSidebarCollapsed(false);
        state.setSidebarOpen(true);
        window.setTimeout(() => window.dispatchEvent(new Event('aias:focus-search')), 60);
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        if (window.matchMedia('(max-width: 900px)').matches) state.setSidebarOpen(!state.sidebarOpen);
        else state.toggleSidebarCollapsed();
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        state.toggleLiveOpen();
        return;
      }
      if (e.altKey && !mod && /^[1-8]$/.test(e.key)) {
        e.preventDefault();
        const view = VIEW_ORDER[Number(e.key) - 1];
        if (view) state.setView(view);
        return;
      }
      if (!mod && !e.altKey && (e.key === '?' || (e.shiftKey && e.key === '/' && !typing))) {
        if (typing) return;
        e.preventDefault();
        state.setShortcutsOpen(!state.shortcutsOpen);
        return;
      }
      if (e.key === 'Escape') {
        if (state.modelPickerOpen || state.shortcutsOpen || state.sessionSettingsOpen || state.confirmReq) return;
        if (state.sidebarOpen) state.setSidebarOpen(false);
        else if (state.liveOpen && window.matchMedia('(max-width: 1100px)').matches) state.setLiveOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function Splash({ error, onRetry }: { error?: string | null; onRetry?: () => void }) {
  const t = useApp((s) => s.t);
  const ar = useApp((s) => s.lang) === 'ar';
  return (
    <div className="splash">
      <div className="splash-card">
        <div className="splash-mascot-wrap">
          <AiMascot3D size={172} interactive={false} />
        </div>
        <h1>{t('appName')}</h1>
        {error ? (
          <>
            <div className="splash-error" role="alert">
              <AlertCircle size={18} />
              <span>{ar ? 'تعذّر الاتصال بالخادم المحلي.' : 'Could not reach the local server.'}</span>
            </div>
            <pre className="splash-detail" dir="ltr">
              {error}
            </pre>
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              <RefreshCw size={15} /> {t('common.retry')}
            </button>
          </>
        ) : (
          <>
            <p>{t('appTagline')}</p>
            <div className="splash-loader">
              <Loader2 size={18} className="spin" /> {t('common.loading')}
            </div>
          </>
        )}
        <BrandCredit className="splash-credit" />
      </div>
    </div>
  );
}

export function App() {
  const booted = useApp((s) => s.booted);
  const bootError = useApp((s) => s.bootError);
  const boot = useApp((s) => s.boot);
  const view = useApp((s) => s.view);
  const theme = useApp((s) => s.theme);
  const liveOpen = useApp((s) => s.liveOpen);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const locked = useApp((s) => s.locked);
  const setLiveOpen = useApp((s) => s.setLiveOpen);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    const onAuthRequired = () => {
      useApp.setState({
        locked: true,
        auth: { required: true, authenticated: false },
        booted: true,
        bootError: null,
      });
    };
    window.addEventListener('aias:auth-required', onAuthRequired);
    return () => window.removeEventListener('aias:auth-required', onAuthRequired);
  }, []);

  useGlobalShortcuts();

  if (locked) {
    return (
      <>
        <BackgroundFX theme={theme} />
        <LockScreen />
        <Toasts />
      </>
    );
  }

  if (!booted || (bootError && !useApp.getState().settings)) {
    return (
      <>
        <BackgroundFX theme={theme} />
        <Splash error={booted ? bootError : null} onRetry={() => void boot()} />
      </>
    );
  }

  return (
    <>
      <BackgroundFX theme={theme} />
      <div className={cx('app-shell', sidebarCollapsed && 'is-collapsed', view === 'chat' && 'view-chat', view === 'chat' && liveOpen && 'live-open')}>
        <Sidebar />
        <div className="app-main">
          <TopBar />
          <div className="app-content">
            <main className="app-view" key={view}>
              {view === 'chat' && <ChatPage />}
              {view === 're' && <ReLabPage />}
              {view === 'skills' && <SkillsPage />}
              {view === 'personas' && <PersonasPage />}
              {view === 'games' && <GamesPage />}
              {view === 'pilot' && <ScreenPilotPage />}
              {view === 'usage' && <UsagePage />}
              {view === 'settings' && <SettingsPage />}
            </main>
            {view === 'chat' && liveOpen && (
              <>
                <div className="live-scrim" onClick={() => setLiveOpen(false)} />
                <LivePanel />
              </>
            )}
          </div>
        </div>
        <BottomNav />
        <ModelPicker />
        <SessionSettingsModal />
        <ShortcutsModal />
        <AboutModal />
        <Toasts />
        <ConfirmHost />
        {view !== 'chat' && view !== 'pilot' && <MascotWidget />}
      </div>
    </>
  );
}

export default App;
