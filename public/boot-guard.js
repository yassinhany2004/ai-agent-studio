/* Boot guard — a page that fails to mount must never look like a dead site,
 * and it must not need the user to fix it by hand.
 * Runs before the app bundle, needs no framework, and is allowed by the CSP
 * because it is a same-origin file rather than an inline script.
 *
 * When the app really did not paint (the entry bundle failed to load, threw
 * before mounting, or #root is still empty after a generous wait) it repairs
 * itself, in order:
 *   1. one cache-busted retry — fetch a fresh copy of the page, take the entry
 *      bundle it names, and load that bundle again with a cache-buster so a
 *      stale shell or a poisoned cache entry cannot answer for it.
 *   2. if the page still does not mount: drop the service worker and its caches
 *      for this origin and reload once.
 *   3. only then a manual button.
 * The stage is kept in localStorage, so a reload continues the sequence instead
 * of restarting it: at most one automatic pass per session, never a loop. A
 * record older than ten minutes is ignored, and a page that mounts clears it.
 */
(function () {
  var KEY = 'aias-boot-recovery';
  var RESET_MS = 10 * 60 * 1000; // an old record must not block a later visit
  var MOUNT_WAIT_MS = 5000; // how long a cache-busted retry gets to boot
  var done = false;
  var busy = false;
  var timer = null;
  var watch = null;
  var failedSrc = '';
  var resetting = false;

  function store() {
    try { return window.localStorage; } catch (e) { return null; }
  }
  function readStage() {
    var s = store();
    if (!s) return 0;
    try {
      var raw = s.getItem(KEY);
      if (!raw) return 0;
      var v = JSON.parse(raw);
      if (!v || typeof v.stage !== 'number') return 0;
      if (typeof v.at !== 'number' || Date.now() - v.at > RESET_MS) return 0;
      return v.stage;
    } catch (e) { return 0; }
  }
  function setStage(n) {
    var s = store();
    if (!s) return;
    try { s.setItem(KEY, JSON.stringify({ stage: n, at: Date.now() })); } catch (e) { /* private mode */ }
  }
  function clearStage() {
    var s = store();
    if (!s) return;
    try { s.removeItem(KEY); } catch (e) { /* private mode */ }
  }

  // The app has mounted when #root holds something that is not our own card.
  function mounted() {
    var el = document.getElementById('root');
    if (!el || !el.children.length) return false;
    // Our own card is not the app either: counting it would clear the stage the
    // moment the guard painted, and the next load would start the sequence again.
    if (document.getElementById('boot-guard-card')) return false;
    return true;
  }
  function stop() {
    done = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (watch) { clearInterval(watch); watch = null; }
  }

  // The only screen this file may ever paint: one plain reload button, after every
  // automatic stage is spent. No explanation, no progress, nothing else.
  function paintManual() {
    if (done || mounted()) return;
    var el = document.getElementById('root');
    if (!el) return;
    el.innerHTML =
      '<div id="boot-guard-card" style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#0C130F;direction:rtl">' +
      '<button id="boot-guard-reload" type="button" style="font:inherit;font-weight:700;padding:14px 26px;border-radius:12px;' +
      'border:0;background:#7CE3AE;color:#06251A;cursor:pointer">تحديث الصفحة</button>' +
      '</div>';
    var b = document.getElementById('boot-guard-reload');
    if (b) {
      b.addEventListener('click', function () {
        b.disabled = true;
        setStage(3);
        hardReset(false);
      });
    }
  }

  // Drop the worker and its caches for this origin, then reload once. The phone
  // companion keeps its own caches and its own lifetime, exactly as the worker
  // itself treats them. skipCaches is for a server that is not answering: the
  // offline shell is the only thing that can still show a page, so keep it.
  function hardReset(skipCaches) {
    if (resetting) return;
    resetting = true;
    var jobs = [];
    if (!skipCaches) {
      try {
        if (window.caches && caches.keys) {
          jobs.push(
            caches.keys().then(function (keys) {
              return Promise.all(
                keys.map(function (k) {
                  if (k.indexOf('aias-companion-') === 0) return null;
                  return caches.delete(k);
                }),
              );
            }),
          );
        }
      } catch (e) { /* no Cache API */ }
    }
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
        jobs.push(
          navigator.serviceWorker.getRegistrations().then(function (rs) {
            return Promise.all(
              rs.map(function (r) {
                return r.unregister();
              }),
            );
          }),
        );
      }
    } catch (e) { /* no SW API */ }
    var go = function () { window.location.reload(); };
    if (!jobs.length || typeof Promise === 'undefined') { go(); return; }
    Promise.all(jobs).then(go, go);
  }

  function pickBundle(html, skip) {
    var re = /<script([^>]*)>/gi;
    var m;
    var first = null;
    while ((m = re.exec(html))) {
      var attrs = m[1] || '';
      var src = /src\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!src) continue;
      var url = src[1];
      if (url.indexOf('/assets/') === -1 || !/\.js(\?|$)/i.test(url)) continue;
      var item = { src: url, module: /type\s*=\s*["']module["']/i.test(attrs) };
      if (skip && url === skip) { if (!first) first = item; continue; }
      return item;
    }
    return first; // only the bundle that already failed exists: retry it anyway
  }

  function inject(item) {
    var s = document.createElement('script');
    if (item.module) s.type = 'module';
    s.src = item.src + (item.src.indexOf('?') === -1 ? '?' : '&') + '__boot_retry=' + Date.now();
    s.onerror = function () {
      setStage(2);
      hardReset(false);
    };
    document.head.appendChild(s);
  }

  function waitForMount() {
    setTimeout(function () {
      if (mounted()) { clearStage(); stop(); return; }
      setStage(2);
      hardReset(false);
    }, MOUNT_WAIT_MS);
  }

  function retryFresh() {
    var probe = location.pathname + '?__boot_retry=' + Date.now();
    var p;
    try {
      p = window.fetch(probe, { cache: 'no-store', credentials: 'same-origin' });
    } catch (e) { p = null; }
    if (!p || !p.then) { setStage(2); hardReset(false); return; }
    p.then(function (r) {
      if (!r || !r.ok) throw new Error('probe ' + (r && r.status));
      return r.text();
    })
      .then(function (html) {
        var item = pickBundle(html, failedSrc);
        if (!item) throw new Error('no bundle in the fresh page');
        inject(item);
        waitForMount();
      })
      .catch(function () {
        // The server did not answer at all. Nothing cached is at fault, so keep
        // the offline shell and let the worker show it on one reload.
        setStage(2);
        hardReset(true);
      });
  }

  function recover(reason) {
    if (done || busy || mounted()) return;
    if (navigator.onLine === false) {
      paintManual();
      stop();
      return;
    }
    busy = true;
    var stage = readStage();
    if (stage >= 2) {
      setStage(3);
      paintManual();
      busy = false;
      return;
    }
    if (stage === 1) {
      // A previous load already spent the cache-busted retry.
      setStage(2);
      hardReset(false);
      return;
    }
    setStage(1);
    retryFresh();
    void reason;
  }

  window.addEventListener(
    'error',
    function (e) {
      var t = e && e.target;
      if (t && t.tagName === 'LINK' && /stylesheet/i.test(t.rel || '')) {
        reloadForAssets();
        return;
      }
      if (t && t.tagName === 'SCRIPT') {
        if (t.src) failedSrc = t.src;
        recover('script failed to load');
        return;
      }
      // Anything thrown while the page is still booting is a failed mount too.
      // Waiting for the mount timeout turns a one-line throw into six extra seconds.
      if (!mounted()) recover('startup error');
    },
    true,
  );
  window.addEventListener('unhandledrejection', function () {
    setTimeout(function () { if (!mounted()) recover('startup failed'); }, 1500);
  });

  function check() {
    if (mounted()) { clearStage(); stop(); return; }
    recover('app did not mount');
  }

  /* A deploy replaces every hashed asset, and a tab that was open across one
   * keeps the document it was built with. The new build has already pruned the
   * old files, so the document's stylesheet answers 404: the page paints
   * unstyled while the bundle still mounts, which means the mount watch above
   * never fires - nothing failed to boot, the CSS just is not there. One reload
   * fixes it, and it is recorded so a genuinely missing asset cannot loop.
   */
  var ASSET_KEY = 'aias-asset-reload';
  var ASSET_WINDOW_MS = 60 * 1000;
  var assetBusy = false;

  function isEntry(name) {
    return name.indexOf('main-') === 0;
  }
  function documentAssets() {
    var out = [];
    var nodes = document.querySelectorAll('script[src], link[rel~="stylesheet"]');
    for (var i = 0; i < nodes.length; i++) {
      var url = nodes[i].src || nodes[i].href || '';
      var m = /assets\/([A-Za-z0-9._-]+\.(?:js|css))/.exec(url);
      if (m && isEntry(m[1])) out.push(m[1]);
    }
    return out;
  }
  function htmlAssets(html) {
    var out = [];
    var re = /assets\/([A-Za-z0-9._-]+\.(?:js|css))/g;
    var m;
    while ((m = re.exec(html))) if (isEntry(m[1])) out.push(m[1]);
    return out;
  }
  function assetReloadSpent() {
    var s = store();
    if (!s) return false;
    try {
      var at = Number(s.getItem(ASSET_KEY) || 0);
      return !!at && Date.now() - at < ASSET_WINDOW_MS;
    } catch (e) { return false; }
  }
  function reloadForAssets() {
    if (assetBusy || assetReloadSpent()) return;
    assetBusy = true;
    var s = store();
    if (s) {
      try { s.setItem(ASSET_KEY, String(Date.now())); } catch (e) { /* private mode */ }
    }
    // A plain reload can come back from the same stale cache entry, so drop the
    // worker and its caches first: that is where the old document lives.
    hardReset(false);
  }
  function checkAssets() {
    if (document.hidden) return;
    // A stylesheet that never loaded leaves .sheet empty, and that is the 404
    // the new build caused.
    var links = document.querySelectorAll('link[rel~="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      if (links[i].sheet === null) { reloadForAssets(); return; }
    }
    // Nothing failed to load but the page may still be a build behind (a cached
    // document with a cached stylesheet). Compare the entry files with the ones
    // the server serves now.
    var probe = location.pathname + (location.search ? '&' : '?') + '__asset_check=' + Date.now();
    var p;
    try {
      p = window.fetch(probe, { cache: 'no-store', credentials: 'same-origin' });
    } catch (e) { return; }
    if (!p || !p.then) return;
    p.then(function (r) { return r && r.ok ? r.text() : ''; })
      .then(function (html) {
        if (!html) return;
        var here = documentAssets();
        var fresh = htmlAssets(html);
        for (var j = 0; j < fresh.length; j++) {
          if (here.indexOf(fresh[j]) === -1) { reloadForAssets(); return; }
        }
      })
      .catch(function () { /* offline or blocked: leave the page alone */ });
  }

  function start() {
    watch = setInterval(function () {
      if (mounted()) { clearStage(); stop(); }
    }, 400);
    // Give a cold start room to finish before saying anything.
    timer = setTimeout(check, 20000);
    window.addEventListener('load', function () {
      setTimeout(check, 6000);
      setTimeout(checkAssets, 300);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) setTimeout(checkAssets, 200);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
