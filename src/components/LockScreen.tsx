import { useState } from 'react';
import { ArrowRight, Eye, EyeOff, KeyRound, Languages, Loader2, Lock, ShieldCheck } from 'lucide-react';
import { useApp } from '../store';
import { makeT } from '../i18n';
import { BrandMark } from './BrandCredit';
import { cx } from '../lib/format';

/**
 * Access-code screen shown only when the server was started with
 * AI_AGENT_STUDIO_ACCESS_CODE (recommended for public hosting). Each device
 * signs in with its own HttpOnly cookie.
 */
export function LockScreen() {
  const t = useApp((s) => s.t);
  const about = useApp((s) => s.about);
  const authBusy = useApp((s) => s.authBusy);
  const unlock = useApp((s) => s.unlock);
  const lang = useApp((s) => s.lang);
  const [code, setCode] = useState('');
  const [show, setShow] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || authBusy) return;
    const ok = await unlock(code);
    if (!ok) setCode('');
  };

  return (
    <div className="lock-screen">
      <div className="lock-card">
        <div className="lock-glow" aria-hidden="true" />
        <div className="lock-head">
          <BrandMark size="lg" />
          <span className="lock-badge">
            <ShieldCheck size={13} /> {t('lock.secureBadge')}
          </span>
        </div>
        <h1 className="lock-title">{t('lock.title')}</h1>
        <p className="lock-subtitle">{t('lock.subtitle')}</p>
        <form className="lock-form" onSubmit={(e) => void submit(e)}>
          <label className="lock-label" htmlFor="lock-code">
            {t('lock.codeLabel')}
          </label>
          <div className="lock-input-wrap">
            <Lock size={17} className="lock-input-icon" />
            <input
              id="lock-code"
              type={show ? 'text' : 'password'}
              className="lock-input"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder={t('lock.placeholder')}
              autoComplete="current-password"
              autoFocus
              dir="ltr"
              disabled={authBusy}
            />
            <button
              type="button"
              className="lock-eye"
              onClick={() => setShow((v) => !v)}
              aria-label={show ? t('lock.hide') : t('lock.show')}
            >
              {show ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          <button type="submit" className={cx('btn btn-primary lock-submit')} disabled={authBusy || !code.trim()}>
            {authBusy ? <Loader2 size={16} className="spin" /> : <KeyRound size={16} />}
            {authBusy ? t('lock.unlocking') : t('lock.unlock')}
            {!authBusy && <ArrowRight size={16} className="lock-arrow" />}
          </button>
        </form>
        <div className="lock-hint">{t('lock.hint')}</div>
        <div className="lock-foot">
          <span>{about.copyright}</span>
          <span className="lock-foot-sep">•</span>
          <span className="lock-dev">
            {about.developer}
            <button
              type="button"
              className="lock-lang"
              onClick={() => {
                // Language toggle before settings are loaded: flip local UI state only.
                const s = useApp.getState();
                const next = s.lang === 'ar' ? 'en' : 'ar';
                useApp.setState({ lang: next, t: makeT(next) });
              }}
              title={t('top.langSwitch')}
            >
              <Languages size={13} /> {lang === 'ar' ? 'EN' : 'ع'}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
