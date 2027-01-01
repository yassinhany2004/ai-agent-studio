import { Suspense, lazy, useEffect, useState } from 'react';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { useApp, type View } from './store';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { BottomNav } from './components/BottomNav';
import { LivePanel } from './components/LivePanel';
import { ModelPicker } from './components/ModelPicker';
import { SessionSettingsModal } from './components/SessionSettingsModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { Toasts, ConfirmHost } from './components/Toasts';
import { LockScreen } from './components/LockScreen';
import { LandingPage } from './components/LandingPage';
import { NoolMark } from './components/NoolMark';
import { AboutModal, BrandCredit } from './components/BrandCredit';
import { ChatPage } from './pages/ChatPage';
import { AutonomyStopBar } from './components/Autonomy';
/* The chat is the first screen, so it ships eagerly. Every other view is split
   into its own chunk: a phone should not download and parse the terminal, the
   games and the RE lab before it can show a conversation. */
const TerminalPage = lazy(() => import('./pages/TerminalPage').then((m) => ({ default: m.TerminalPage })));
const AgentsPage = lazy(() => import('./pages/AgentsPage').then((m) => ({ default: m.AgentsPage })));
const ReLabPage = lazy(() => import('./pages/ReLabPage').then((m) => ({ default: m.ReLabPage })));
const SkillsPage = lazy(() => import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage })));
const PersonasPage = lazy(() => import('./pages/PersonasPage').then((m) => ({ default: m.PersonasPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const UsagePage = lazy(() => import('./pages/UsagePage').then((m) => ({ default: m.UsagePage })));
const GamesPage = lazy(() => import('./pages/GamesPage').then((m) => ({ default: m.GamesPage })));
const ScreenPilotPage = lazy(() => import('./pages/ScreenPilotPage').then((m) => ({ default: m.ScreenPilotPage })));
const SupportPage = lazy(() => import('./pages/SupportPage').then((m) => ({ default: m.SupportPage })));
import { cx } from './lib/format';
import { applyAppearance } from './lib/appearance';


const VIEW_ORDER: View[] = ['chat', 're', 'skills', 'personas', 'games', 'pilot', 'usage', 'settings', 'support'];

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
        <span className="splash-eyebrow">
          <span className={cx('splash-eyebrow-dot', error ? 'is-offline' : '')} />
          {ar ? 'مساحة عمل محلية' : 'Local-first workspace'}
        </span>
        <NoolMark size={76} animated className="splash-mark" />
        <h1>{t('appName')}</h1>
        {error ? (
          <>
            <p className="splash-tagline">
              {ar
                ? 'الواجهة اتحمّلت، بس الخادم المحلي مش شغّال.'
                : 'The interface loaded, but the local server is not running.'}
            </p>
            <div className="splash-error" role="alert">
              <span className="splash-error-icon">
                <AlertCircle size={17} />
              </span>
              <span className="splash-error-copy">
                <strong>{ar ? 'تعذّر الاتصال بالخادم المحلي' : 'Local server unreachable'}</strong>
                <span>
                  {ar
                    ? 'شغّل الخادم بالأمر npm run dev ثم اضغط إعادة المحاولة.'
                    : 'Start it with npm run dev, then retry. This app keeps your data on your own machine.'}
                </span>
              </span>
            </div>
            <pre className="splash-detail" dir="ltr">
              {error}
            </pre>
            <div className="splash-actions">
              <button type="button" className="btn btn-primary" onClick={onRetry}>
                <RefreshCw size={15} /> {t('common.retry')}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="splash-tagline">{t('appTagline')}</p>
            <div className="splash-loader">
              <Loader2 size={16} className="spin" /> {t('common.loading')}
            </div>
          </>
        )}
        <BrandCredit className="splash-credit" />
        <footer className="splash-footer">
          <span>© 2026 Yassin Hany</span>
          <span className="splash-footer-sep">·</span>
          <span>All rights reserved</span>
        </footer>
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
  const appearance = useApp((s) => s.appearance);
  const refreshAppearance = useApp((s) => s.refreshAppearance);
  const liveOpen = useApp((s) => s.liveOpen);
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const locked = useApp((s) => s.locked);
  const setLiveOpen = useApp((s) => s.setLiveOpen);
  // The /app entry opens sign-in directly; other paths keep the landing page.
  const [authOpen, setAuthOpen] = useState(() => window.location.pathname === '/app');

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

  // A tab resized down to phone width must not inherit an open Live panel:
  // below the breakpoint the panel is a full-screen overlay.
  useEffect(() => {
    const onResize = () => {
      const state = useApp.getState();
      if (window.innerWidth < 1100 && state.liveOpen) state.setLiveOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Per-account appearance: load once, then follow the OS theme if asked to.
  useEffect(() => {
    void refreshAppearance();
    let mq: MediaQueryList | null = null;
    try {
      mq = window.matchMedia('(prefers-color-scheme: light)');
    } catch {
      mq = null;
    }
    const onChange = () => {
      if (useApp.getState().appearance.theme === 'system') applyAppearance(useApp.getState().appearance);
    };
    mq?.addEventListener('change', onChange);
    return () => mq?.removeEventListener('change', onChange);
  }, []);

  if (locked) {
    return (
      <>
        {authOpen ? <LockScreen onBack={() => setAuthOpen(false)} /> : <LandingPage onStart={() => setAuthOpen(true)} />}
        <Toasts />
      </>
    );
  }

  if (!booted || (bootError && !useApp.getState().settings)) {
    return (
      <>
        <Splash error={booted ? bootError : null} onRetry={() => void boot()} />
      </>
    );
  }

  return (
    <>
      <div className={cx('app-shell', sidebarCollapsed && 'is-collapsed', view === 'chat' && 'view-chat', view === 'chat' && liveOpen && 'live-open')}>
        <Sidebar />
        <div className="app-main">
          <TopBar />
          <div className="app-content">
            <main className="app-view" key={view}>
              {view === 'chat' && <ChatPage />}
              <Suspense fallback={<div className="view-loading" role="status" aria-live="polite">…</div>}>
                {view === 'agents' && <AgentsPage />}
                {view === 'terminal' && <TerminalPage />}
                {view === 're' && <ReLabPage />}
                {view === 'skills' && <SkillsPage />}
                {view === 'personas' && <PersonasPage />}
                {view === 'games' && <GamesPage />}
                {view === 'pilot' && <ScreenPilotPage />}
                {view === 'usage' && <UsagePage />}
                {view === 'settings' && <SettingsPage />}
                {view === 'support' && <SupportPage />}
              </Suspense>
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
        <AutonomyStopBar />
      </div>
    </>
  );
}

export default App;
