/* Boot guard — a page that fails to mount must never look like a dead site.
 * Runs before the app bundle, needs no framework, and is allowed by the CSP
 * because it is a same-origin file rather than an inline script.
 * It only acts when the app really did not paint: the bundle failed to load,
 * threw before mounting, or #root is still empty after a generous wait.
 */
(function () {
  var root = null;
  var done = false;
  var timer = null;

  function mounted() {
    var el = document.getElementById('root');
    return !!(el && el.children.length > 0);
  }

  function show(reason) {
    if (done || mounted()) return;
    done = true;
    if (timer) clearTimeout(timer);
    var el = document.getElementById('root');
    if (!el) return;
    el.innerHTML =
      '<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;' +
      'font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#0C130F;color:#E8F2EC;direction:rtl">' +
      '<div style="max-width:420px;text-align:center">' +
      '<div style="font-size:18px;font-weight:700;margin-bottom:8px">الصفحة لم تفتح صح</div>' +
      '<div style="font-size:14px;line-height:1.7;opacity:.8;margin-bottom:18px">حصلت مشكلة في تحميل التطبيق. ' +
      'اضغط الزر لتحديث الصفحة وتنضيف النسخة القديمة المحفوظة.</div>' +
      '<button id="boot-guard-reload" style="font:inherit;font-weight:700;padding:12px 22px;border-radius:12px;' +
      'border:0;background:#7CE3AE;color:#06251A;cursor:pointer">تحديث الصفحة</button>' +
      '<div style="font-size:12px;opacity:.5;margin-top:14px">Reload — ' + reason + '</div>' +
      '</div></div>';
    var b = document.getElementById('boot-guard-reload');
    if (b) {
      b.addEventListener('click', function () {
        b.textContent = '...';
        var go = function () { window.location.reload(); };
        try {
          if (window.caches && caches.keys) {
            caches.keys().then(function (keys) {
              return Promise.all(keys.map(function (k) { return caches.delete(k); }));
            }).then(function () {
              if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
                return navigator.serviceWorker.getRegistrations().then(function (rs) {
                  return Promise.all(rs.map(function (r) { return r.unregister(); }));
                });
              }
            }).then(go, go);
            return;
          }
        } catch (e) { /* fall through to a plain reload */ }
        go();
      });
    }
  }

  window.addEventListener('error', function (e) {
    var t = e && e.target;
    if (t && t.tagName === 'SCRIPT') show('script failed to load');
  }, true);
  window.addEventListener('unhandledrejection', function () {
    setTimeout(function () { if (!mounted()) show('startup failed'); }, 1500);
  });

  function check() {
    if (mounted()) { done = true; if (timer) clearTimeout(timer); return; }
    show('app did not mount');
  }
  function start() {
    // Give a cold start room to finish before saying anything.
    timer = setTimeout(check, 20000);
    window.addEventListener('load', function () { setTimeout(check, 6000); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
