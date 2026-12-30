/* Waking page: shown by the service worker when the server takes too long to
 * answer a navigation (a slept instance, a cold start, a bad connection).
 * It polls the cheapest endpoint there is and moves on the moment the server
 * answers, so nobody has to reload by hand. */
(function () {
  var started = Date.now();
  var slow = document.getElementById('slow');
  var retry = document.getElementById('retry');
  var done = false;

  function go() {
    if (done) return;
    done = true;
    window.location.replace('./');
  }

  function probe() {
    if (done) return;
    fetch('./api/auth/status', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (res) { if (res && res.status < 500) go(); })
      .catch(function () { /* still waking */ });
  }

  var timer = setInterval(probe, 2000);
  probe();
  setTimeout(function () { if (slow) slow.hidden = false; }, 8000);
  setTimeout(function () {
    if (done) return;
    clearInterval(timer);
    if (retry) {
      retry.hidden = false;
      retry.addEventListener('click', function () {
        retry.disabled = true;
        window.location.replace('./');
      });
    }
  }, 45000);
  window.addEventListener('beforeunload', function () { clearInterval(timer); });
  void started;
})();
