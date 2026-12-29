import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, Smartphone, Unlink } from 'lucide-react';
import { useApp } from '../store';
import { cx } from '../lib/format';
import {
  deviceToken,
  forgetDevice,
  hasNativeApp,
  pairedDeviceId,
  pairDevice,
  startDeviceLink,
  type DeviceLinkState,
} from '../lib/deviceLink';

/**
 * One-time pairing for the Android app.
 *
 * Pair once with the six-digit code from Settings → Devices; the token stays on
 * the phone and the link reconnects on its own after a restart or a dropped
 * network. This card is also the honest place to say that the link lives in the
 * page, so it runs while the app is open.
 */
export function PhonePairCard() {
  const t = useApp((s) => s.t);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [state, setState] = useState<DeviceLinkState>({
    status: deviceToken() ? 'reconnecting' : 'idle',
    deviceId: pairedDeviceId(),
  });
  const inApp = hasNativeApp();
  const paired = !!deviceToken();

  useEffect(() => {
    if (!paired || !inApp) return;
    const stop = startDeviceLink((next) => setState(next));
    return stop;
  }, [paired, inApp]);

  const pair = async () => {
    setBusy(true);
    setError('');
    const res = await pairDevice(code, 'My phone');
    setBusy(false);
    if (!res.ok) {
      setError(res.error || t('phone.pairFailed'));
      return;
    }
    setCode('');
    setState({ status: 'connected', deviceId: pairedDeviceId() });
  };

  const statusLabel =
    state.status === 'connected'
      ? t('phone.status.connected')
      : state.status === 'reconnecting'
        ? t('phone.status.reconnecting')
        : state.status === 'error'
          ? t('phone.status.error')
          : t('phone.status.idle');

  return (
    <section className="glass-card phone-pair-card">
      <div className="phone-pair-head">
        <Smartphone size={16} />
        <div className="phone-pair-title">
          <strong>{t('phone.pairTitle')}</strong>
          <small>{t('phone.pairSubtitle')}</small>
        </div>
        <span className={cx('phone-pair-badge', `st-${state.status}`)}>
          <span className="conn-dot on" /> {statusLabel}
        </span>
      </div>

      {!inApp ? (
        <p className="phone-pair-note">{t('phone.pairNeedsApp')}</p>
      ) : paired ? (
        <div className="phone-pair-row">
          <span className="phone-pair-id" dir="ltr">
            {state.deviceId || pairedDeviceId()}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              forgetDevice();
              setState({ status: 'idle', deviceId: '' });
            }}
          >
            <Unlink size={13} /> {t('phone.unpair')}
          </button>
        </div>
      ) : (
        <div className="phone-pair-row">
          <input
            className="input phone-pair-input"
            dir="ltr"
            inputMode="numeric"
            maxLength={6}
            placeholder="123456"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            aria-label={t('phone.codeLabel')}
          />
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void pair()} disabled={busy || code.length !== 6}>
            {busy ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />} {t('phone.pair')}
          </button>
        </div>
      )}

      {error && <p className="phone-pair-error">{error}</p>}
      {inApp && paired && <p className="phone-pair-note">{t('phone.pairForegroundNote')}</p>}
    </section>
  );
}
