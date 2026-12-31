/* ==========================================================================
   Admin panel behaviour.
   Vanilla JS on purpose: this page is a separate surface from the React app,
   it loads no app code, and every number on it comes from /api/admin/*.
   ========================================================================== */
(function () {
  'use strict';

  var state = {
    tab: 'overview',
    users: [],
    overview: null,
    usage: null,
    sessions: { terminals: [], runs: [] },
    logs: null,
    usageDays: 14,
    logFilters: { kind: '', userId: '', q: '' },
    userSearch: '',
    usageCapDefaults: null,
  };

  var TITLES = {
    overview: ['نظرة عامة', 'حالة الاستوديو الآن'],
    users: ['المستخدمون', 'كل حساب، آخر استخدام، المحادثات، التخزين والتكلفة'],
    usage: ['الاستخدام والتكلفة', 'لكل مستخدم ولكل يوم، وتكلفة المزودين'],
    sessions: ['الجلسات والطرفيات', 'المفتوح الآن، ومفتاح قتل لكل جلسة'],
    limits: ['الحدود', 'المعالج، الذاكرة، القرص، الطلبات، والطرفية'],
    logs: ['السجلات', 'دخول، أوامر طرفية، وأخطاء — قابلة للبحث'],
  };

  function $(id) {
    return document.getElementById(id);
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function num(value) {
    var n = Number(value || 0);
    return n.toLocaleString('en-US');
  }

  function money(value) {
    var n = Number(value || 0);
    if (!n) return '$0';
    if (n < 0.01) return '$' + n.toFixed(5);
    if (n < 1) return '$' + n.toFixed(4);
    return '$' + n.toFixed(2);
  }

  function bytes(value) {
    var n = Number(value || 0);
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function when(ts) {
    if (!ts) return '—';
    var d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '—';
    var pad = function (v) {
      return String(v).padStart(2, '0');
    };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function ago(ts) {
    if (!ts) return '—';
    var diff = Date.now() - Number(ts);
    if (diff < 0) diff = 0;
    var mins = Math.floor(diff / 60000);
    if (mins < 1) return 'الآن';
    if (mins < 60) return 'قبل ' + mins + ' دقيقة';
    var hours = Math.floor(mins / 60);
    if (hours < 24) return 'قبل ' + hours + ' ساعة';
    var days = Math.floor(hours / 24);
    return 'قبل ' + days + ' يوم';
  }

  function toast(message) {
    var el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () {
      el.classList.remove('show');
    }, 2600);
  }

  async function api(path, options) {
    options = options || {};
    var init = {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: { 'X-Admin-Request': '1' },
    };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    var res = await fetch(path, init);
    if (res.status === 401) {
      window.location.href = '/admin';
      throw new Error('unauthorized');
    }
    if (res.status === 403) {
      window.location.href = '/admin';
      throw new Error('forbidden');
    }
    var body = {};
    try {
      body = await res.json();
    } catch (err) {
      body = {};
    }
    if (!res.ok) {
      var message = (body.error && (body.error.messageAr || body.error.message)) || 'فشل الطلب';
      throw new Error(message);
    }
    return body;
  }

  // ---------------------------------------------------------------- layout

  function setTab(tab) {
    state.tab = tab;
    var buttons = document.querySelectorAll('#nav button');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].classList.toggle('active', buttons[i].getAttribute('data-tab') === tab);
    }
    var panels = document.querySelectorAll('.panel');
    for (var j = 0; j < panels.length; j++) {
      panels[j].classList.toggle('active', panels[j].id === 'panel-' + tab);
    }
    var title = TITLES[tab] || TITLES.overview;
    $('page-title').textContent = title[0];
    $('page-sub').textContent = title[1];
    void loadTab(tab);
  }

  async function loadTab(tab) {
    try {
      if (tab === 'overview') {
        state.overview = await api('/api/admin/overview');
        renderOverview();
        if (!state.usage || !state.usage.days) {
          state.usage = await api('/api/admin/usage?days=14');
        }
        renderSpark();
        renderTopUsers();
        renderTopProviders();
      } else if (tab === 'users') {
        var users = await api('/api/admin/users');
        state.users = users.users || [];
        state.usageCapDefaults = users.usageCapDefaults || null;
        renderUsers();
      } else if (tab === 'usage') {
        state.usage = await api('/api/admin/usage?days=' + state.usageDays);
        renderUsage();
      } else if (tab === 'sessions') {
        state.sessions = await api('/api/admin/sessions');
        renderSessions();
      } else if (tab === 'limits') {
        var limits = await api('/api/admin/limits');
        renderLimits(limits.users || []);
        var reg = await api('/api/admin/registration');
        renderRegistration(reg.mode);
        var free = await api('/api/admin/free-provider');
        renderFreeProvider(free);
      } else if (tab === 'logs') {
        await loadLogs();
      }
      $('updated-at').textContent = 'آخر تحديث ' + when(Date.now());
      $('live-badge').className = 'badge ok';
      $('live-badge').textContent = 'متصل';
    } catch (err) {
      $('live-badge').className = 'badge off';
      $('live-badge').textContent = 'خطأ في التحديث';
      toast(err.message || 'فشل التحديث');
    }
  }

  // -------------------------------------------------------------- overview

  function kpi(label, value, hint) {
    return (
      '<div class="card kpi-card"><div class="label">' +
      esc(label) +
      '</div><div class="value">' +
      value +
      '</div><div class="hint">' +
      esc(hint || '') +
      '</div></div>'
    );
  }

  function renderOverview() {
    var o = state.overview || {};
    $('count-users').textContent = o.users ? String(o.users) : '';
    $('count-sessions').textContent = o.openTerminals || o.activeRuns ? String((o.openTerminals || 0) + (o.activeRuns || 0)) : '';
    $('kpis').innerHTML = [
      kpi('الحسابات', num(o.users), o.activeToday + ' نشط آخر ٢٤ ساعة'),
      kpi('المحادثات', num(o.chats), num(o.messages) + ' رسالة'),
      kpi('توكنز اليوم', num(o.tokensToday), money(o.costToday) + ' تكلفة اليوم'),
      kpi('تكلفة الكل', money(o.costAll), num(o.tokensAll) + ' توكن'),
      kpi('طرفيات مفتوحة', num(o.openTerminals), 'وكلاء شغالين: ' + num(o.activeRuns)),
      kpi('التخزين', bytes(o.dataBytes), 'مساحات الشغل على القرص'),
      kpi('المزودون', num(o.providers), num(o.models) + ' موديل'),
      kpi('التشغيل', o.uptimeSeconds ? Math.round(o.uptimeSeconds / 3600) + ' ساعة' : '—', (o.node || '') + ' · ' + (o.store || '')),
    ].join('');
    $('build').textContent = 'v' + (o.version || '') + ' · ' + (o.dataDir || '');
  }

  function renderSpark() {
    var days = (state.usage && state.usage.days) || [];
    if (!days.length) {
      $('spark').innerHTML = '<div class="empty">مفيش استخدام مسجّل بعد.</div>';
      $('spark-axis').textContent = '';
      return;
    }
    var max = Math.max.apply(
      null,
      days.map(function (d) {
        return d.tokens || 0;
      }),
    );
    $('spark').innerHTML = days
      .map(function (d) {
        var height = max ? Math.max(2, Math.round(((d.tokens || 0) / max) * 100)) : 2;
        var label = d.date.slice(5);
        return (
          '<div class="bar" title="' +
          esc(d.date + ' · ' + num(d.tokens) + ' توكن · ' + money(d.cost)) +
          '"><div class="fill" style="height:' +
          height +
          '%"></div><div class="cap">' +
          esc(label) +
          '</div></div>'
        );
      })
      .join('');
    var total = days.reduce(function (sum, d) {
      return sum + (d.tokens || 0);
    }, 0);
    var cost = days.reduce(function (sum, d) {
      return sum + (d.cost || 0);
    }, 0);
    $('spark-axis').textContent = 'الإجمالي: ' + num(total) + ' توكن · ' + money(cost);
  }

  function renderTopUsers() {
    var users = (state.usage && state.usage.users) || [];
    if (!users.length) {
      $('top-users').innerHTML = '<div class="empty">مفيش بيانات.</div>';
      return;
    }
    var rows = users
      .slice(0, 6)
      .map(function (u) {
        return (
          '<tr><td class="wrap-anywhere">' +
          esc(u.email) +
          '</td><td class="num">' +
          num(u.requests) +
          '</td><td class="num">' +
          num(u.tokens) +
          '</td><td class="num">' +
          money(u.cost) +
          '</td></tr>'
        );
      })
      .join('');
    $('top-users').innerHTML =
      '<table><thead><tr><th>المستخدم</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderTopProviders() {
    var providers = (state.usage && state.usage.providers) || [];
    if (!providers.length) {
      $('top-providers').innerHTML = '<div class="empty">مفيش بيانات.</div>';
      return;
    }
    var rows = providers
      .slice(0, 6)
      .map(function (p) {
        return (
          '<tr><td class="wrap-anywhere">' +
          esc(p.name || p.id) +
          '</td><td class="num">' +
          num(p.requests) +
          '</td><td class="num">' +
          num(p.tokens) +
          '</td><td class="num">' +
          money(p.cost) +
          '</td></tr>'
        );
      })
      .join('');
    $('top-providers').innerHTML =
      '<table><thead><tr><th>المزود</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  // ----------------------------------------------------------------- users

  /** The caps that apply to one account, as the server resolved them. */
  function capFor(u) {
    var cap = u.cap || null;
    var used = u.capUsed || { tokens: 0, cost: 0 };
    var tokensLimit = cap ? Number(cap.tokensPerDay) || 0 : 0;
    var costLimit = cap ? Number(cap.costPerDayUsd) || 0 : 0;
    return { tokensLimit: tokensLimit, costLimit: costLimit, tokensUsed: Number(used.tokens) || 0, costUsed: Number(used.cost) || 0, source: cap ? cap.source : 'none' };
  }

  /** "12,340 / 200,000 توكن · $0.03 / $1" — or the state when there is no cap. */
  function capUsageText(u) {
    var c = capFor(u);
    var parts = [];
    parts.push(c.tokensLimit > 0 ? num(c.tokensUsed) + ' / ' + num(c.tokensLimit) + ' توكن' : num(c.tokensUsed) + ' توكن (بلا حد)');
    parts.push(c.costLimit > 0 ? money(c.costUsed) + ' / ' + money(c.costLimit) : money(c.costUsed) + ' (بلا حد)');
    return parts.join(' · ');
  }

  function renderCapDefaults() {
    var d = state.usageCapDefaults || { tokensPerDay: 0, costPerDayUsd: 0 };
    $('cap-defaults').innerHTML =
      '<form class="limit-form cap-defaults-form" id="cap-defaults-form">' +
      '<div class="row" style="padding:14px 16px 0"><strong>الافتراضي لكل الحسابات</strong>' +
      '<span class="spacer"></span><span class="muted" style="font-size:12px">' +
      (d.updatedAt ? 'آخر تعديل ' + when(d.updatedAt) : 'الافتراضي المدمج') +
      '</span></div>' +
      '<label class="field">توكنز/يوم<input type="number" min="0" name="tokens" value="' +
      (Number(d.tokensPerDay) || 0) +
      '" /><span class="hint">0 = بدون حد</span></label>' +
      '<label class="field">دولار/يوم<input type="number" min="0" step="0.01" name="cost" value="' +
      (Number(d.costPerDayUsd) || 0) +
      '" /><span class="hint">0 = بدون حد</span></label>' +
      '<div class="actions"><button class="btn primary" type="submit">حفظ الافتراضي</button></div>' +
      '<div class="muted" style="padding:0 16px 12px;font-size:12px">الحساب اللي مالهوش حد خاص بيمشي على الرقم ده. حساب المالك مش متأثر إلا لو حددت له حد بنفسه.</div>' +
      '</form>';
  }

  function renderUsers() {
    renderCapDefaults();
    var query = state.userSearch.trim().toLowerCase();
    var users = state.users.filter(function (u) {
      if (!query) return true;
      return (u.email + ' ' + (u.name || '')).toLowerCase().indexOf(query) >= 0;
    });
    $('users-note').textContent = users.length + ' من ' + state.users.length + ' حساب';
    if (!users.length) {
      $('users-table').innerHTML = '<div class="empty">مفيش حسابات مطابقة.</div>';
      return;
    }
    var rows = users
      .map(function (u) {
        var role = u.isOwner ? '<span class="badge ok">المالك</span>' : '<span class="badge">مستخدم</span>';
        var terminal = u.limits && u.limits.terminalAllowed === false ? '<span class="badge off">مقفولة</span>' : '<span class="badge">مفتوحة</span>';
        var limits = u.limits || {};
        var capped = u.capped ? '<span class="badge off">واقف عند الحد</span>' : '';
        var capCell =
          '<td style="min-width:230px"><form class="cap-form" data-user="' +
          esc(u.id) +
          '" data-email="' +
          esc(u.email) +
          '">' +
          '<div class="cap-inputs">' +
          '<input type="number" min="0" name="tokens" placeholder="الافتراضي" value="' +
          (limits.tokensPerDay === null || limits.tokensPerDay === undefined ? '' : limits.tokensPerDay) +
          '" title="توكنز/يوم — فاضي = الافتراضي، 0 = بلا حد" />' +
          '<input type="number" min="0" step="0.01" name="cost" placeholder="الافتراضي" value="' +
          (limits.costPerDayUsd === null || limits.costPerDayUsd === undefined ? '' : limits.costPerDayUsd) +
          '" title="دولار/يوم — فاضي = الافتراضي، 0 = بلا حد" />' +
          '<button class="btn small" type="submit">حفظ</button>' +
          '</div>' +
          '<div class="muted" style="font-size:11.5px;margin-top:4px">' +
          esc(capUsageText(u)) +
          '</div></form></td>';
        return (
          '<tr>' +
          '<td class="wrap-anywhere"><div>' +
          esc(u.email) +
          '</div><div class="muted" style="font-size:12px">' +
          esc(u.name || '') +
          '</div></td>' +
          '<td>' +
          role +
          '</td>' +
          '<td class="num">' +
          when(u.createdAt) +
          '</td>' +
          '<td class="num" title="' +
          esc(when(u.lastSeen)) +
          '">' +
          esc(ago(u.lastSeen)) +
          '</td>' +
          '<td class="num">' +
          num(u.signIns) +
          '</td>' +
          '<td class="num">' +
          num(u.chats) +
          '</td>' +
          '<td class="num">' +
          num(u.messages) +
          '</td>' +
          '<td class="num">' +
          num(u.tokens) +
          '</td>' +
          '<td class="num">' +
          money(u.cost) +
          '</td>' +
          '<td class="num">' +
          bytes(u.bytes) +
          '</td>' +
          '<td class="num">' +
          num(u.requestsToday) +
          '</td>' +
          '<td>' +
          terminal +
          '</td>' +
          capCell +
          '<td style="white-space:nowrap"><button class="btn small" data-action="reset-password" data-id="' +
          esc(u.id) +
          '" data-email="' +
          esc(u.email) +
          '">كلمة مرور جديدة</button> ' +
          '<button class="btn small danger" data-action="signout" data-id="' +
          esc(u.id) +
          '" data-email="' +
          esc(u.email) +
          '">إنهاء جلساته</button> ' +
          '<button class="btn small" data-action="add-provider" data-id="' +
          esc(u.id) +
          '" data-email="' +
          esc(u.email) +
          '">أضف مزود</button> ' +
          (u.isOwner
            ? ''
            : '<button class="btn small danger" data-action="delete-user" data-id="' +
              esc(u.id) +
              '" data-email="' +
              esc(u.email) +
              '">حذف الحساب</button>') +
          '</td>' +
          '</tr>'
        );
      })
      .join('');
    $('users-table').innerHTML =
      '<table><thead><tr><th>المستخدم</th><th>الدور</th><th>أنشئ</th><th>آخر ظهور</th><th>دخول</th><th>محادثات</th><th>رسائل</th><th>توكنز</th><th>تكلفة</th><th>تخزين</th><th>طلبات اليوم</th><th>الطرفية</th><th>حد الاستخدام اليومي (توكنز / $)</th><th></th></tr></thead><tbody>' +
      rows +
      '</tbody></table>';
  }

  // ----------------------------------------------------------------- usage

  function renderUsage() {
    var usage = state.usage || { days: [], users: [], providers: [], models: [], purposes: [] };
    var tokens = (usage.days || []).reduce(function (s, d) {
      return s + (d.tokens || 0);
    }, 0);
    var cost = (usage.days || []).reduce(function (s, d) {
      return s + (d.cost || 0);
    }, 0);
    var requests = (usage.days || []).reduce(function (s, d) {
      return s + (d.requests || 0);
    }, 0);
    var activeDays = (usage.days || []).filter(function (d) {
      return d.requests > 0;
    }).length;
    $('usage-kpis').innerHTML = [
      kpi('طلبات', num(requests), 'في ' + state.usageDays + ' يوم'),
      kpi('توكنز', num(tokens), 'إجمالي المدة'),
      kpi('تكلفة', money(cost), 'من سجل الاستخدام'),
      kpi('أيام فيها نشاط', num(activeDays), 'من ' + state.usageDays),
    ].join('');

    $('usage-days-table').innerHTML = usage.days && usage.days.length
      ? '<table><thead><tr><th>اليوم</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' +
        usage.days
          .slice()
          .reverse()
          .map(function (d) {
            return (
              '<tr><td class="num">' +
              esc(d.date) +
              '</td><td class="num">' +
              num(d.requests) +
              '</td><td class="num">' +
              num(d.tokens) +
              '</td><td class="num">' +
              money(d.cost) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>'
      : '<div class="empty">مفيش استخدام في المدة دي.</div>';

    $('usage-users-table').innerHTML = usage.users && usage.users.length
      ? '<table><thead><tr><th>المستخدم</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' +
        usage.users
          .map(function (u) {
            return (
              '<tr><td class="wrap-anywhere">' +
              esc(u.email) +
              '</td><td class="num">' +
              num(u.requests) +
              '</td><td class="num">' +
              num(u.tokens) +
              '</td><td class="num">' +
              money(u.cost) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>'
      : '<div class="empty">مفيش بيانات.</div>';

    $('usage-providers-table').innerHTML = usage.providers && usage.providers.length
      ? '<table><thead><tr><th>المزود</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' +
        usage.providers
          .map(function (p) {
            return (
              '<tr><td class="wrap-anywhere">' +
              esc(p.name || p.id) +
              '</td><td class="num">' +
              num(p.requests) +
              '</td><td class="num">' +
              num(p.tokens) +
              '</td><td class="num">' +
              money(p.cost) +
              '</td></tr>'
            );
          })
          .join('') +
        '</tbody></table>'
      : '<div class="empty">مفيش بيانات.</div>';

    var modelRows = (usage.models || [])
      .map(function (m) {
        return (
          '<tr><td class="mono">' +
          esc(m.modelId) +
          '</td><td class="muted">' +
          esc(m.providerId) +
          '</td><td class="num">' +
          num(m.requests) +
          '</td><td class="num">' +
          num(m.tokens) +
          '</td><td class="num">' +
          money(m.cost) +
          '</td></tr>'
        );
      })
      .join('');
    var purposeRows = (usage.purposes || [])
      .map(function (p) {
        return (
          '<tr><td>' +
          esc(p.purpose) +
          '</td><td class="num">' +
          num(p.requests) +
          '</td><td class="num">' +
          num(p.tokens) +
          '</td><td class="num">' +
          money(p.cost) +
          '</td></tr>'
        );
      })
      .join('');
    $('usage-models-table').innerHTML =
      '<table><thead><tr><th>الموديل</th><th>المزود</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' +
      (modelRows || '<tr><td colspan="5" class="muted">مفيش بيانات.</td></tr>') +
      '</tbody></table>' +
      '<div style="padding:14px 16px 0"><div class="muted" style="font-size:12px">حسب الغرض</div></div>' +
      '<table><thead><tr><th>الغرض</th><th>طلبات</th><th>توكنز</th><th>تكلفة</th></tr></thead><tbody>' +
      (purposeRows || '<tr><td colspan="4" class="muted">مفيش بيانات.</td></tr>') +
      '</tbody></table>';
  }

  // -------------------------------------------------------------- sessions

  function renderSessions() {
    var terminals = state.sessions.terminals || [];
    if (!terminals.length) {
      $('terminals-table').innerHTML = '<div class="empty">مفيش طرفيات مفتوحة دلوقتي.</div>';
    } else {
      $('terminals-table').innerHTML =
        '<table><thead><tr><th>المستخدم</th><th>الجلسة</th><th>المجلد</th><th>بدأت</th><th>آخر نشاط</th><th>الحالة</th><th></th></tr></thead><tbody>' +
        terminals
          .map(function (t) {
            return (
              '<tr><td class="wrap-anywhere">' +
              esc(t.email) +
              '</td><td class="mono">' +
              esc(t.sessionId) +
              '</td><td class="mono wrap-anywhere">' +
              esc(t.cwd) +
              '</td><td class="num">' +
              when(t.startedAt) +
              '</td><td class="num">' +
              esc(ago(t.lastActivity)) +
              '</td><td>' +
              (t.alive ? '<span class="badge ok">شغالة</span>' : '<span class="badge off">واقفة</span>') +
              '</td><td><button class="btn small danger" data-action="kill-terminal" data-key="' +
              esc(t.key) +
              '">قتل</button></td></tr>'
            );
          })
          .join('') +
        '</tbody></table>';
    }

    var runs = state.sessions.runs || [];
    if (!runs.length) {
      $('runs-table').innerHTML = '<div class="empty">مفيش وكلاء شغالين دلوقتي.</div>';
    } else {
      $('runs-table').innerHTML =
        '<table><thead><tr><th>المستخدم</th><th>المحادثة</th><th>بدأ</th><th>المدة</th><th></th></tr></thead><tbody>' +
        runs
          .map(function (r) {
            return (
              '<tr><td class="wrap-anywhere">' +
              esc(r.email) +
              '</td><td>' +
              esc(r.title) +
              '</td><td class="num">' +
              when(r.startedAt) +
              '</td><td class="num">' +
              esc(ago(r.startedAt).replace('قبل ', '')) +
              '</td><td><button class="btn small danger" data-action="stop-run" data-session="' +
              esc(r.sessionId) +
              '">إيقاف</button></td></tr>'
            );
          })
          .join('') +
        '</tbody></table>';
    }
  }

  // ---------------------------------------------------------------- limits

  function renderRegistration(mode) {
    var el = $('registration-card');
    if (!el) return;
    el.innerHTML =
      '<div class="row" style="padding:14px 16px 0;gap:10px;align-items:center">' +
      '<strong>التسجيل في الموقع</strong>' +
      '<span class="badge ' + (mode === 'open' ? 'ok' : '') + '">' + (mode === 'open' ? 'مفتوح' : 'مقفول') + '</span>' +
      '<span class="spacer"></span>' +
      '<select id="registration-mode"><option value="open"' + (mode === 'open' ? ' selected' : '') + '>مفتوح: أي حد يقدر يعمل حساب</option>' +
      '<option value="closed"' + (mode === 'closed' ? ' selected' : '') + '>مقفول: المالك بس يضيف حسابات</option></select>' +
      '<button class="btn" id="registration-save">حفظ</button>' +
      '</div><div class="hint" style="padding:6px 16px 14px">كل حساب جديد بيتعمل مستخدم عادي، ومش بيشوف لوحة الإدارة ولا أي حاجة فيها.</div>';
    var save = $('registration-save');
    if (save) {
      save.onclick = async function () {
        var value = $('registration-mode').value;
        try {
          var out = await api('/api/admin/registration', { method: 'PUT', body: { mode: value } });
          renderRegistration(out.mode);
        } catch (err) {
          alert(err && err.message ? err.message : 'تعذر الحفظ');
        }
      };
    }
  }

  // The studio's own zero-key option. Off until the owner turns it on; without
  // a key in the environment there is nothing to turn on, and the card says so.
  function renderFreeProvider(info) {
    var el = $('free-provider-card');
    if (!el) return;
    var on = !!info.available;
    var badge = !info.configured
      ? '<span class="badge off">مفيش مفتاح</span>'
      : on
        ? '<span class="badge ok">مفتوح للزوار</span>'
        : '<span class="badge">مقفول</span>';
    var head =
      '<div class="row" style="padding:14px 16px 0;gap:10px;align-items:center">' +
      '<strong>المزوّد المجاني بتاع الاستوديو</strong>' +
      badge +
      '<span class="spacer"></span>' +
      (info.configured
        ? '<label class="row" style="gap:6px;align-items:center"><input type="checkbox" id="free-provider-toggle"' +
          (info.enabled ? ' checked' : '') +
          ' /> مفعّل</label>'
        : '') +
      '</div>';
    var body = !info.configured
      ? '<div class="hint" style="padding:6px 16px 14px">مفيش مفتاح متظبط على السيرفر، فالمزوّد مش ظاهر في القائمة خالص. ظبط <code>AI_AGENT_STUDIO_FREE_PROVIDER_KEY</code> في بيئة السيرفر وأعد التشغيل، وبعدها تقدر تفتحه من هنا.</div>'
      : '<div class="hint" style="padding:6px 16px 14px">' +
        'الزائر بيستخدم مفتاح الاستوديو من غير ما يدخل مفتاح، ومش بيشوفه أبداً. الحد ' +
        esc(String(info.perAccountDaily || 0)) +
        ' رد لكل حساب في اليوم، وسقف الخادم كله ' +
        esc(String(info.serverDaily || 0)) +
        ' رد في اليوم. استُهلك النهاردة: ' +
        esc(String(info.usedToday || 0)) +
        ' (يوم UTC: ' +
        esc(String(info.day || '')) +
        ').' +
        (info.models && info.models.length ? ' الموديلات: ' + esc(info.models.join('، ')) + '.' : '') +
        '</div>';
    el.innerHTML = head + body;
    var toggle = $('free-provider-toggle');
    if (toggle) {
      toggle.onchange = async function () {
        try {
          var out = await api('/api/admin/free-provider', { method: 'PUT', body: { enabled: !!toggle.checked } });
          out.perAccountDaily = info.perAccountDaily;
          out.serverDaily = info.serverDaily;
          out.usedToday = info.usedToday;
          out.day = info.day;
          out.models = info.models;
          renderFreeProvider(out);
        } catch (err) {
          toggle.checked = !toggle.checked;
          alert(err && err.message ? err.message : 'تعذر الحفظ');
        }
      };
    }
  }

  function renderLimits(users) {
    if (!users.length) {
      $('limits-table').innerHTML = '<div class="empty">مفيش حسابات.</div>';
      return;
    }
    var cards = users
      .map(function (u) {
        var l = u.limits || {};
        return (
          '<div class="card" style="margin-bottom:12px">' +
          '<div class="row" style="padding:14px 16px 0">' +
          '<strong class="wrap-anywhere">' +
          esc(u.email) +
          '</strong>' +
          (u.isOwner ? '<span class="badge ok">المالك</span>' : '<span class="badge">مستخدم</span>') +
          '<span class="spacer"></span>' +
          '<span class="muted" style="font-size:12px">' +
          (l.updatedAt ? 'آخر تعديل ' + when(l.updatedAt) : 'الافتراضي') +
          '</span></div>' +
          '<form class="limit-form" data-user="' +
          esc(u.id) +
          '">' +
          '<label class="field">معالج (ثانية/يوم)<input type="number" min="0" name="cpu" value="' +
          Math.round((l.cpuMsPerDay || 0) / 1000) +
          '" /><span class="hint">0 = بدون حد</span></label>' +
          '<label class="field">ذاكرة (ميجا)<input type="number" min="0" name="memory" value="' +
          (l.memoryMb || 0) +
          '" /><span class="hint">0 = بدون حد</span></label>' +
          '<label class="field">قرص (ميجا)<input type="number" min="0" name="disk" value="' +
          (l.diskMb || 0) +
          '" /><span class="hint">0 = بدون حد</span></label>' +
          '<label class="field">طلبات/يوم<input type="number" min="0" name="requests" value="' +
          (l.requestsPerDay || 0) +
          '" /><span class="hint">0 = بدون حد</span></label>' +
          '<label class="field">الطرفية' +
          '<span class="switch"><input type="checkbox" name="terminal" ' +
          (l.terminalAllowed === false ? '' : 'checked') +
          ' /> مسموحة</span></label>' +
          '<div class="actions"><button class="btn primary" type="submit">حفظ</button></div>' +
          '</form></div>'
        );
      })
      .join('');
    $('limits-table').innerHTML = cards;
  }

  // ------------------------------------------------------------------ logs

  async function loadLogs() {
    var params = new URLSearchParams();
    if (state.logFilters.kind) params.set('kind', state.logFilters.kind);
    if (state.logFilters.userId) params.set('userId', state.logFilters.userId);
    if (state.logFilters.q) params.set('q', state.logFilters.q);
    params.set('limit', '200');
    var data = await api('/api/admin/logs?' + params.toString());
    state.logs = data;
    renderLogs();
  }

  function renderLogs() {
    var data = state.logs || { logs: [], kinds: [] };
    var select = $('log-user');
    if (select.options.length <= 1 && state.users.length) {
      state.users.forEach(function (u) {
        var option = document.createElement('option');
        option.value = u.id;
        option.textContent = u.email;
        select.appendChild(option);
      });
    }
    var logs = data.logs || [];
    if (!logs.length) {
      $('logs-table').innerHTML = '<div class="empty">مفيش سجلات مطابقة.</div>';
      return;
    }
    var labels = {
      signin: 'دخول',
      signin_failed: 'دخول فاشل',
      terminal: 'أمر طرفية',
      error: 'خطأ',
      admin: 'إجراء إدارة',
      limit: 'حدود',
      owner_recovery: 'استعادة حساب المالك',
    };
    $('logs-table').innerHTML =
      '<table><thead><tr><th>الوقت</th><th>النوع</th><th>المستخدم</th><th>التفاصيل</th></tr></thead><tbody>' +
      logs
        .map(function (l) {
          var badge = l.kind === 'error' || l.kind === 'signin_failed' ? 'off' : l.kind === 'admin' || l.kind === 'limit' ? 'warn' : '';
          return (
            '<tr><td class="num">' +
            when(l.createdAt) +
            '</td><td><span class="badge ' +
            badge +
            '">' +
            esc(labels[l.kind] || l.kind) +
            '</span></td><td class="wrap-anywhere">' +
            esc(l.email || l.userId || '—') +
            '</td><td class="mono wrap-anywhere">' +
            esc(l.detail) +
            '</td></tr>'
          );
        })
        .join('') +
      '</tbody></table>';
  }

  // ---------------------------------------------------------------- events

  document.getElementById('nav').addEventListener('click', function (event) {
    var button = event.target.closest('button[data-tab]');
    if (!button) return;
    setTab(button.getAttribute('data-tab'));
  });

  $('refresh').addEventListener('click', function () {
    void loadTab(state.tab);
  });

  $('logout').addEventListener('click', async function () {
    try {
      await api('/api/admin/session', { method: 'DELETE' });
    } catch (err) {
      /* the cookie is gone either way */
    }
    window.location.href = '/admin';
  });

  // ---- Create an account ---------------------------------------------------
  // Public signup is closed, so this form is how a person gets in. It posts the
  // same endpoint the API exposes and then reloads the list.
  var createUserForm = $('new-user-form');
  if (createUserForm) {
    createUserForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      var emailEl = $('new-user-email');
      var nameEl = $('new-user-name');
      var passEl = $('new-user-password');
      var btn = $('new-user-create');
      var note = $('new-user-note');
      var email = String(emailEl.value || '').trim();
      var name = String(nameEl.value || '').trim();
      var password = String(passEl.value || '');
      if (!email || password.length < 8) {
        note.textContent = 'اكتب بريد صحيح وكلمة مرور ٨ أحرف على الأقل.';
        return;
      }
      btn.disabled = true;
      note.textContent = 'جاري الإنشاء...';
      try {
        var created = await api('/api/admin/users', {
          method: 'POST',
          body: { email: email, name: name, password: password },
        });
        var user = (created && created.user) || {};
        toast('تم إنشاء حساب ' + (user.email || email));
        emailEl.value = '';
        nameEl.value = '';
        passEl.value = '';
        note.textContent = 'تم إنشاء ' + (user.email || email) + '. ادّيهوله مع كلمة المرور اللي كتبتها.';
        await loadTab('users');
      } catch (err) {
        note.textContent = (err && err.message) ? err.message : 'مش قادر أنشئ الحساب.';
      } finally {
        btn.disabled = false;
      }
    });
  }

  $('user-search').addEventListener('input', function (event) {
    state.userSearch = event.target.value || '';
    renderUsers();
  });

  $('usage-days').addEventListener('change', async function (event) {
    state.usageDays = Number(event.target.value) || 14;
    await loadTab('usage');
  });

  $('log-apply').addEventListener('click', function () {
    state.logFilters.kind = $('log-kind').value;
    state.logFilters.userId = $('log-user').value;
    state.logFilters.q = $('log-search').value.trim();
    void loadLogs().catch(function (err) {
      toast(err.message);
    });
  });

  /**
   * Install a provider on one account. A small form rather than three prompts,
   * because the owner may have to walk somebody through it on a phone.
   */
  function openProviderForm(userId, email) {
    var existing = document.getElementById('provider-modal');
    if (existing) existing.remove();

    var wrap = document.createElement('div');
    wrap.id = 'provider-modal';
    wrap.className = 'adm-modal-backdrop';
    wrap.innerHTML =
      '<form class="adm-modal" autocomplete="off">' +
      '<h3>أضف مزود لـ ' + esc(email) + '</h3>' +
      '<label class="adm-field"><span>الاسم</span>' +
      '<input name="name" required maxlength="80" placeholder="مثال: XingChi" /></label>' +
      '<label class="adm-field"><span>رابط القاعدة</span>' +
      '<input name="baseUrl" required dir="ltr" inputmode="url" placeholder="https://api.example.com/v1" /></label>' +
      '<label class="adm-field"><span>النوع</span>' +
      '<select name="protocol">' +
      '<option value="openai">OpenAI-compatible</option>' +
      '<option value="openai-responses">OpenAI Responses</option>' +
      '<option value="anthropic">Anthropic</option>' +
      '<option value="gemini">Google Gemini</option>' +
      '</select></label>' +
      '<label class="adm-field"><span>مفتاح API (اختياري)</span>' +
      '<input name="apiKey" dir="ltr" type="password" autocomplete="new-password" placeholder="sk-..." /></label>' +
      '<label class="adm-field"><span>معرّف النموذج (اختياري)</span>' +
      '<input name="modelId" dir="ltr" placeholder="gpt-4o-mini" /></label>' +
      '<div class="adm-modal-actions">' +
      '<button type="button" class="btn small" data-close="1">إلغاء</button>' +
      '<button type="submit" class="btn small primary">تركيب المزود</button>' +
      '</div>' +
      '<div class="adm-modal-note" data-note="1"></div>' +
      '</form>';
    document.body.appendChild(wrap);
    // The panel's tables are wider than a phone, so the page itself can be
    // scrolled sideways; lock it while the sheet is open or the sheet ends up
    // half off-screen.
    document.documentElement.classList.add('adm-modal-open');
    var close = function () {
      document.documentElement.classList.remove('adm-modal-open');
      wrap.remove();
    };
    var form = wrap.querySelector('form');
    var note = wrap.querySelector('[data-note]');
    wrap.addEventListener('click', function (event) {
      if (event.target === wrap || event.target.closest('[data-close]')) close();
    });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var submit = form.querySelector('button[type="submit"]');
      submit.disabled = true;
      note.textContent = '';
      var data = new FormData(form);
      try {
        var res = await api('/api/admin/users/' + encodeURIComponent(userId) + '/provider', {
          method: 'POST',
          body: {
            name: String(data.get('name') || '').trim(),
            baseUrl: String(data.get('baseUrl') || '').trim(),
            protocol: String(data.get('protocol') || 'openai'),
            apiKey: String(data.get('apiKey') || ''),
            modelId: String(data.get('modelId') || '').trim(),
          },
        });
        close();
        toast('تركّب المزوّد ' + (res && res.provider ? res.provider.name : '') + ' على ' + email + '.');
        await loadTab('users');
      } catch (err) {
        note.textContent = (err && err.message) || 'مقدرتش أركّب المزود.';
        submit.disabled = false;
      }
    });
    var first = form.querySelector('input[name="name"]');
    if (first) first.focus();
  }

  document.addEventListener('click', async function (event) {
    var button = event.target.closest('button[data-action]');
    if (!button) return;
    var action = button.getAttribute('data-action');
    button.disabled = true;
    try {
      if (action === 'kill-terminal') {
        if (!window.confirm('أقتل الطرفية دي؟ العملية هتتقفل فورًا.')) {
          button.disabled = false;
          return;
        }
        await api('/api/admin/sessions/terminal/kill', { method: 'POST', body: { key: button.getAttribute('data-key') } });
        toast('الطرفية اتقفلت.');
        await loadTab('sessions');
      } else if (action === 'stop-run') {
        await api('/api/admin/sessions/run/stop', { method: 'POST', body: { sessionId: button.getAttribute('data-session') } });
        toast('تم إيقاف التشغيل.');
        await loadTab('sessions');
      } else if (action === 'reset-password') {
        var target = button.getAttribute('data-email');
        var fresh = window.prompt('كلمة المرور الجديدة لـ ' + target + ' (٨ أحرف على الأقل):');
        if (fresh === null) {
          button.disabled = false;
          return;
        }
        if (String(fresh).length < 8) {
          toast('كلمة المرور لازم ٨ أحرف على الأقل.');
          button.disabled = false;
          return;
        }
        var reset = await api('/api/admin/users/' + encodeURIComponent(button.getAttribute('data-id')) + '/password', {
          method: 'POST',
          body: { password: String(fresh) },
        });
        toast('اتغيّرت كلمة مرور ' + (reset && reset.user ? reset.user.email : target) + '، وكل جلساتها القديمة اتقفلت.');
        await loadTab('users');
      } else if (action === 'add-provider') {
        openProviderForm(button.getAttribute('data-id'), button.getAttribute('data-email'));
      } else if (action === 'delete-user') {
        var doomed = button.getAttribute('data-email');
        if (!window.confirm('أحذف حساب ' + doomed + ' وكل اللي بيملكه؟ الإجراء مايترجعش.')) {
          button.disabled = false;
          return;
        }
        await api('/api/admin/users/' + encodeURIComponent(button.getAttribute('data-id')), { method: 'DELETE', body: {} });
        toast('الحساب اتحذف.');
        await loadTab('users');
      } else if (action === 'signout') {
        var email = button.getAttribute('data-email');
        if (!window.confirm('أنهي كل جلسات ' + email + '؟')) {
          button.disabled = false;
          return;
        }
        var res = await api('/api/admin/users/' + encodeURIComponent(button.getAttribute('data-id')) + '/signout', { method: 'POST', body: {} });
        toast('اتقفل ' + (res.revoked || 0) + ' جلسة.');
        await loadTab('users');
      }
    } catch (err) {
      toast(err.message || 'فشل الإجراء');
    } finally {
      button.disabled = false;
    }
  });

  document.addEventListener('submit', async function (event) {
    // The deployment-wide default for the daily caps.
    var defaultsForm = event.target.closest('form.cap-defaults-form');
    if (defaultsForm) {
      event.preventDefault();
      var defaultsSubmit = defaultsForm.querySelector('button[type="submit"]');
      defaultsSubmit.disabled = true;
      try {
        await api('/api/admin/usage-caps', {
          method: 'PUT',
          body: {
            tokensPerDay: Number(defaultsForm.elements.tokens.value || 0),
            costPerDayUsd: Number(defaultsForm.elements.cost.value || 0),
          },
        });
        toast('الافتراضي اتحفظ.');
        await loadTab('users');
      } catch (err) {
        toast(err.message || 'فشل الحفظ');
      } finally {
        defaultsSubmit.disabled = false;
      }
      return;
    }

    // One account's own daily caps: empty follows the default, 0 removes the cap.
    var capForm = event.target.closest('form.cap-form');
    if (capForm) {
      event.preventDefault();
      var capSubmit = capForm.querySelector('button[type="submit"]');
      var capValue = function (input) {
        var raw = String(input.value || '').trim();
        return raw === '' ? null : Number(raw);
      };
      capSubmit.disabled = true;
      try {
        await api('/api/admin/limits/' + encodeURIComponent(capForm.getAttribute('data-user')), {
          method: 'PUT',
          body: {
            tokensPerDay: capValue(capForm.elements.tokens),
            costPerDayUsd: capValue(capForm.elements.cost),
          },
        });
        toast('حد الاستخدام اتحفظ لـ ' + capForm.getAttribute('data-email') + '.');
        await loadTab('users');
      } catch (err) {
        toast(err.message || 'فشل الحفظ');
      } finally {
        capSubmit.disabled = false;
      }
      return;
    }

    var form = event.target.closest('form.limit-form');
    if (!form) return;
    event.preventDefault();
    var userId = form.getAttribute('data-user');
    var data = {
      cpuMsPerDay: Number(form.elements.cpu.value || 0) * 1000,
      memoryMb: Number(form.elements.memory.value || 0),
      diskMb: Number(form.elements.disk.value || 0),
      requestsPerDay: Number(form.elements.requests.value || 0),
      terminalAllowed: form.elements.terminal.checked,
    };
    var submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    try {
      await api('/api/admin/limits/' + encodeURIComponent(userId), { method: 'PUT', body: data });
      toast('الحدود اتحفظت.');
      await loadTab('limits');
    } catch (err) {
      toast(err.message || 'فشل الحفظ');
    } finally {
      submit.disabled = false;
    }
  });

  // ------------------------------------------------------------------ boot

  (async function boot() {
    try {
      var me = await api('/api/admin/session');
      $('who').textContent = me.user.email;
      if (me.version) $('build').textContent = 'v' + me.version;
      var users = await api('/api/admin/users');
      state.users = users.users || [];
    } catch (err) {
      return;
    }
    setTab('overview');
    setInterval(function () {
      if (document.hidden) return;
      if (state.tab === 'overview' || state.tab === 'sessions') void loadTab(state.tab);
    }, 15000);
  })();
})();
