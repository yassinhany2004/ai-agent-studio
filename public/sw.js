/* AI Agent Studio — minimal app-shell service worker.
 * Strategy:
 *  - Never touch /api/* (the backend is local and stateful; SSE must stream directly).
 *  - Navigations: network-first, and a page of ours only when the request fails.
 *  - Hashed static assets under /assets/: cache-first.
 *  - Other same-origin GET static files: stale-while-revalidate.
 */
const VERSION = 'aias-v12';
// Everything is resolved against the registration scope so the app works from a
// sub-path (GitHub Pages project sites) as well as from the domain root.
const APP_SHELL = new URL('./', self.registration.scope).href;
const API_PREFIX = new URL('api/', self.registration.scope).pathname;
const SHELL_CACHE = `${VERSION}-shell`;
const ASSET_CACHE = `${VERSION}-assets`;
const OFFLINE_URL = new URL('offline.html', APP_SHELL).href;
// Where the last real app page is kept. Only HTML that is the app itself is
// stored here (see the navigation branch), never the signed-out landing page.
const APP_SHELL_KEY = new URL('__app-shell__', APP_SHELL).href;
// The root is NOT in this list. `/` answers differently depending on who is
// asking (the landing page for a visitor, the app for a signed-in browser), so
// caching it would hand one of them the other's page. Only the offline page
// and the icons are safe to keep: they are the same for everybody.
const SHELL_URLS = [OFFLINE_URL, new URL('manifest.webmanifest', APP_SHELL).href, new URL('icons/favicon.svg', APP_SHELL).href, new URL('icons/icon-192.png', APP_SHELL).href, new URL('icons/icon-512.png', APP_SHELL).href];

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

// activate() runs once, at the moment a new worker takes over. A profile that
// already had the current worker active never runs it again, so caches from an
// older version can sit there forever. Sweep them once per worker instance.
let swept = false;
const sweepOldCaches = () => {
  if (swept) return;
  swept = true;
  caches
    .keys()
    .then((keys) =>
      Promise.all(
        keys
          .filter((k) => !k.startsWith(VERSION) && !k.startsWith('aias-companion-'))
          .map((k) => caches.delete(k)),
      ),
    )
    .catch(() => undefined);
};

self.addEventListener('fetch', (event) => {
  sweepOldCaches();
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith(API_PREFIX)) return;
  // The paired companion (/p/...) has its own worker and its own cache rules; never cache its live answers here.
  if (url.pathname === '/p' || url.pathname.startsWith('/p/')) return;

  if (url.pathname === '/sw.js') return; // never let a cached worker answer for the worker

  if (req.mode === 'navigate') {
    // An installed app should open instantly. The last real app page is kept and
    // painted from the cache, while the network answer replaces it for next time;
    // the page itself then asks the API who is signed in, so a cached shell can
    // never hand one account another account's data. The landing page is never
    // stored: only HTML that carries the app's root element is.
    const refresh = fetch(req)
      .then(async (res) => {
        try {
          const type = String(res.headers.get('content-type') || '').toLowerCase();
          if (res.ok && type.includes('text/html')) {
            const html = await res.clone().text();
            if (html.includes('id="root"')) {
              const cache = await caches.open(SHELL_CACHE);
              await cache.put(APP_SHELL_KEY, res.clone());
            }
          }
        } catch {
          /* storing the shell is best effort */
        }
        return res;
      })
      .catch(() => null);
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE).catch(() => null);
        const cached = cache ? await cache.match(APP_SHELL_KEY) : null;
        if (cached) return cached;
        const res = await refresh;
        if (res) return res;
        const offline = await caches.match(OFFLINE_URL);
        if (offline) return offline;
        return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
      })(),
    );
    event.waitUntil(refresh);
    return;
  }

  // A hashed asset is only worth keeping when it really is the asset: a 200 with
  // text/html is the app shell or an error page, and serving that as a script is
  // what turns a stale tab into a white screen that never recovers.
  const isScript = (res) => {
    if (!res || !res.ok) return false;
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (!type.includes('javascript') && !type.includes('ecmascript')) return false;
    // A real bundle or chunk is never a few bytes. A stub that claims to be
    // javascript but carries no length (or a tiny one) is a poisoned entry.
    const len = Number(res.headers.get('content-length') || 0);
    return !len || len >= 1024;
  };

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        // Only this version's asset cache may answer. caches.match() searches every
        // cache in the origin, so an entry left by an older worker can shadow a
        // hashed asset and hand the page a stub that never mounts.
        const cached = await caches.open(ASSET_CACHE).then((c) => c.match(req));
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

// ---- Web Push ---------------------------------------------------------------
// A run that finishes while the app is closed lands here. The payload is the
// small JSON the server sends: title, body, the page to open and a tag that lets
// a newer notification for the same run replace the older one.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'AI Agent Studio';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      icon: new URL('icons/icon-192.png', APP_SHELL).href,
      badge: new URL('icons/favicon-32.png', APP_SHELL).href,
      tag: data.tag || 'aias',
      data: { url: data.url || './' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let target;
  try {
    target = new URL((event.notification.data && event.notification.data.url) || './', APP_SHELL).href;
  } catch {
    target = APP_SHELL;
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(APP_SHELL)) {
          await client.focus();
          try {
            await client.navigate(target);
          } catch {
            /* focus is enough if the navigate is refused */
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
