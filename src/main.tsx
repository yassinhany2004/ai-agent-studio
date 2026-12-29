import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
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

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element #root not found');

createRoot(rootEl).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

// Progressive Web App: register the app-shell service worker in production builds only.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* PWA installability is optional; the app works without it. */
    });
  });
}
