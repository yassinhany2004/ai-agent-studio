import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { scheduleLiveRecovery } from './store';
import { ErrorBoundary } from './components/ErrorBoundary';
import { applyLangToDocument, detectInitialLang } from './lib/dom';
import './sukoon/sukoon.css';
import '@fontsource-variable/space-grotesk/index.css';
import '@fontsource-variable/manrope/index.css';
import '@fontsource-variable/cairo/index.css';
import './styles/index.css';
import './styles/redesign.css';
import './styles/features.css';
import './styles/premium.css';
import './styles/background.css';
import './styles/system.css';
import './styles/sukoon-theme.css';
import './styles/ui-pass1.css';
import './styles/ui-pass2.css';
import './styles/ui-pass3.css';
import './styles/ui-pass4.css';
import './styles/ui-pass5-3d.css';
import './styles/ui-pass6-bg.css';
import './styles/ui-pass7-fonts.css';
import './styles/ui-pass8-theme.css';
import './styles/ui-pass9-mobile.css';
import './styles/nool-theme.css';
import './styles/nool-system.css';
import './styles/nool-screens.css';
import './styles/nool-chat.css';
import './styles/nool-live.css';
import './styles/ui-pass10-sidebar-mobile.css';
import './styles/ui-pass11-chat-head.css';
import './styles/ui-pass12-warm-states.css';
import './styles/nool-landing.css';
import './styles/nool-auth.css';
import './styles/nool-pilot.css';

// A deploy replaces every hashed chunk. A tab that was open across one fails to
// import a route chunk and lands on the error screen, so reload once and let the
// tab pick up the new build. The timestamp guard stops a reload loop when a
// chunk is genuinely missing.
function reloadForNewBuild(): void {
  const key = 'aias:preload-reload';
  let last = 0;
  try {
    last = Number(window.sessionStorage.getItem(key) || 0);
  } catch {
    /* storage can be blocked; the reload below still fixes the tab */
  }
  if (Date.now() - last < 30_000) return;
  try {
    window.sessionStorage.setItem(key, String(Date.now()));
  } catch {
    /* ignore */
  }
  window.location.reload();
}

// A script that arrived as HTML (a cached error page, an old service worker)
// fails to parse without ever firing preloadError. The element error is the only
// signal, so it gets the same one-shot reload.
window.addEventListener(
  'error',
  (event) => {
    const target = event.target as HTMLScriptElement | null;
    if (target && target.tagName === 'SCRIPT') reloadForNewBuild();
  },
  true,
);

window.addEventListener('vite:preloadError', () => {
  reloadForNewBuild();
});

// Before anything paints: the document direction has to match the language the
// dictionaries will render in, or a signed-out visitor gets English mirrored.
applyLangToDocument(detectInitialLang());

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element #root not found');

createRoot(rootEl).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

// A run lives on the server; this tab only watches it. Wire up the moments a
// phone or a laptop comes back - visible again, online again, restored from the
// back/forward cache - so the tab catches up instead of showing a stale screen.
scheduleLiveRecovery();

// Progressive Web App: register the app-shell service worker in production builds only.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* PWA installability is optional; the app works without it. */
    });
  });
}
