import { useEffect, useState } from 'react';
import { Bell, BellOff, Send } from 'lucide-react';
import { useApp } from '../store';

/**
 * Turns Web Push on for this device. The value is one thing only: a long run
 * that finishes while the app is closed reaches the phone. Everything else about
 * a run is already in the app.
 */

type State = 'loading' | 'unsupported' | 'off' | 'on' | 'blocked' | 'insecure';

/** The manifest key arrives base64url; PushManager wants the raw bytes. */
function keyToBytes(base64: string): Uint8Array {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function NotificationsCard() {
  const lang = useApp((s) => s.lang);
  const pushToast = useApp((s) => s.pushToast);
  const ar = lang === 'ar';
  const [state, setState] = useState<State>('loading');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        if (alive) setState('insecure');
        return;
      }
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        if (alive) setState('unsupported');
        return;
      }
      const registration = await navigator.serviceWorker.ready.catch(() => null);
      if (!registration) {
        if (alive) setState('unsupported');
        return;
      }
      const sub = await registration.pushManager.getSubscription().catch(() => null);
      if (!alive) return;
      if (sub) setState('on');
      else setState(Notification.permission === 'denied' ? 'blocked' : 'off');
    })();
    return () => {
      alive = false;
    };
  }, []);

  const enable = async () => {
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'blocked' : 'off');
        return;
      }
      const res = await fetch('/api/push/key', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('key');
      const { key } = (await res.json()) as { key: string };
      const sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyToBytes(key) as unknown as BufferSource,
      });
      const payload = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      const saved = await fetch('/api/push/subscribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: payload.endpoint, keys: payload.keys }),
      });
      if (!saved.ok) throw new Error('subscribe');
      setState('on');
      pushToast('success', ar ? 'الإشعارات اتشغلت على الجهاز ده.' : 'Notifications are on for this device.');
    } catch {
      pushToast('error', ar ? 'مقدرتش أشغّل الإشعارات. جرّب تاني.' : 'Could not turn notifications on. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      const sub = await registration.pushManager.getSubscription();
      if (sub) {
        await fetch('/api/push/unsubscribe', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => undefined);
        await sub.unsubscribe().catch(() => undefined);
      }
      setState('off');
      pushToast('info', ar ? 'الإشعارات اتقفلت على الجهاز ده.' : 'Notifications are off for this device.');
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/push/test', { method: 'POST', credentials: 'same-origin' });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; sent?: number; total?: number };
      if (body.ok) pushToast('success', ar ? 'اتبعتت إشعار تجريبي.' : 'A test notification was sent.');
      else pushToast('warning', ar ? 'الإشعارات مش مظبوطة على الجهاز ده.' : 'This device did not accept the notification.');
    } finally {
      setBusy(false);
    }
  };

  const title = ar ? 'الإشعارات' : 'Notifications';
  const body = ar
    ? 'لما تشغيل طويل يخلص والتطبيق مقفول، هيوصلك إشعار على الموبايل.'
    : 'When a long run finishes while the app is closed, your phone gets a notification.';
  const note =
    state === 'unsupported'
      ? ar
        ? 'المتصفح ده مش بيدعم الإشعارات. على أندرويد، ثبّت التطبيق من Chrome الأول.'
        : 'This browser does not support notifications. On Android, install the app from Chrome first.'
      : state === 'insecure'
        ? ar
          ? 'الإشعارات محتاجة اتصال آمن (https).'
          : 'Notifications need a secure (https) connection.'
        : state === 'blocked'
          ? ar
            ? 'الإشعارات مرفوضة من إعدادات المتصفح. فعّلها من إعدادات الموقع.'
            : 'Notifications are blocked in the browser. Allow them in the site settings.'
          : '';

  return (
    <section className="settings-card">
      <h2 className="settings-card-title">
        {state === 'on' ? <Bell size={17} /> : <BellOff size={17} />} {title}
      </h2>
      <p className="hint">{body}</p>
      {note ? <p className="hint">{note}</p> : null}
      <div className="row gap-sm" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {state === 'on' ? (
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void test()} disabled={busy}>
              <Send size={14} /> {ar ? 'إشعار تجريبي' : 'Send a test'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void disable()} disabled={busy}>
              <BellOff size={14} /> {ar ? 'اقفل الإشعارات' : 'Turn off'}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void enable()}
            disabled={busy || state === 'loading' || state === 'unsupported' || state === 'insecure'}
          >
            <Bell size={14} /> {ar ? 'شغّل الإشعارات' : 'Turn on notifications'}
          </button>
        )}
      </div>
    </section>
  );
}
