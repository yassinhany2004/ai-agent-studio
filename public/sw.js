/* AI Agent Studio — minimal app-shell service worker.
 * Strategy:
 *  - Never touch /api/* (the backend is local and stateful; SSE must stream directly).
 *  - Navigations: network-first, fall back to cached app shell when offline.
 *  - Hashed static assets under /assets/: cache-first.
 *  - Other same-origin GET static files: stale-while-revalidate.
 */
const VERSION = 'aias-v7';
// Everything is resolved against the registration scope so the app works from a
// sub-path (GitHub Pages project sites) as well as from the domain root.
const APP_SHELL = new URL('./', self.registration.scope).href;
const API_PREFIX = new URL('api/', self.registration.scope).pathname;
const SHELL_CACHE = `${VERSION}-shell`;
const ASSET_CACHE = `${VERSION}-assets`;
const OFFLINE_URL = new URL('offline.html', APP_SHELL).href;
const WAKING_URL = new URL('waking.html', APP_SHELL).href;
const SHELL_URLS = [APP_SHELL, OFFLINE_URL, WAKING_URL, new URL('manifest.webmanifest', APP_SHELL).href, new URL('icons/favicon.svg', APP_SHELL).href, new URL('icons/icon-192.png', APP_SHELL).href, new URL('icons/icon-512.png', APP_SHELL).href];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            // The phone companion has its own version and its own lifetime. A
            // studio deploy must not wipe its offline shell.
            .filter((k) => !k.startsWith(VERSION) && !k.startsWith('aias-companion-'))
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith(API_PREFIX)) return;
  // The paired companion (/p/...) has its own worker and its own cache rules; never cache its live answers here.
  if (url.pathname === '/p' || url.pathname.startsWith('/p/')) return;

  if (req.mode === 'navigate') {
    // Never a cached shell (its bundle hashes die with each deploy). Instead: the
    // real page if the server answers within a moment, and the waking page if it
    // does not - a slept instance can take half a minute, and a blank screen for
    // half a minute reads as a broken site.
    event.respondWith(
      (async () => {
        const network = fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(APP_SHELL, copy)).catch(() => undefined);
          }
          return res;
        });
        // 1.5s was too tight: on a phone an ordinary load can take longer than
        // that, and the waking page then tells the user the server is asleep when
        // it is not. Only a genuinely slow answer (a real cold start, a dead
        // connection) should reach that page.
        const slow = new Promise((resolve) => setTimeout(() => resolve(null), 5000));
        const first = await Promise.race([network.catch(() => null), slow]);
        if (first) return first;
        // Keep the real request going so its response lands in the cache, and
        // show the waking page in the meantime.
        network.catch(() => undefined);
        const waking = await caches.match(WAKING_URL);
        if (waking) return waking;
        const offline = await caches.match(OFFLINE_URL);
        return offline || new Response('Waking', { status: 503, headers: { 'Content-Type': 'text/plain' } });
      })(),
    );
    return;
  }

  // A hashed asset is only worth keeping when it really is the asset: a 200 with
  // text/html is the app shell or an error page, and serving that as a script is
  // what turns a stale tab into a white screen that never recovers.
  const isScript = (res) => {
    if (!res || !res.ok) return false;
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    return type.includes('javascript') || type.includes('ecmascript');
  };

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(req);
        if (cached) {
          if (isScript(cached)) return cached;
          // A poisoned entry: drop it and go to the network, so a browser that
          // cached HTML under a script URL heals itself on the next load.
          const cache = await caches.open(ASSET_CACHE);
          await cache.delete(req).catch(() => undefined);
        }
        const res = await fetch(req).catch(() => null);
        if (isScript(res)) {
          const copy = res.clone();
          caches.open(ASSET_CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
        }
        return res || new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      })(),
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok && res.type !== 'opaque') {
            const copy = res.clone();
            caches.open(ASSET_CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
