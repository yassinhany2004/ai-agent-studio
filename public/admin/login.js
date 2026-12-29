/* Admin sign-in. A separate page and a separate cookie from the studio. */
(function () {
  var form = document.getElementById('login-form');
  var error = document.getElementById('error');
  var submit = document.getElementById('submit');

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    error.textContent = '';
    submit.disabled = true;
    try {
      var res = await fetch('/api/admin/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
        body: JSON.stringify({
          email: document.getElementById('email').value.trim(),
          password: document.getElementById('password').value,
        }),
      });
      var body = await res.json().catch(function () {
        return {};
      });
      if (!res.ok) {
        error.textContent = (body && body.error && (body.error.messageAr || body.error.message)) || 'تعذّر الدخول.';
        submit.disabled = false;
        return;
      }
      window.location.href = '/admin';
    } catch (err) {
      error.textContent = 'مشكلة في الاتصال. جرّب تاني.';
      submit.disabled = false;
    }
  });
})();
