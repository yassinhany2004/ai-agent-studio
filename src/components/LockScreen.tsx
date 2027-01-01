import { useState } from 'react';
import { ArrowLeft, ArrowRight, Eye, EyeOff, KeyRound, Loader2, LogIn, Mail, User, UserPlus } from 'lucide-react';
import { useApp } from '../store';
import { BrandMark } from './BrandCredit';
import { cx } from '../lib/format';

type Mode = 'login' | 'signup' | 'code';

/**
 * Sign-in screen for hosted deployments.
 *
 * Registration is open: anyone can create an account with an email and a
 * password, and the first account on a fresh deployment becomes the admin. The
 * legacy access code still works while it is configured.
 */
export function LockScreen({ onBack }: { onBack?: () => void } = {}) {
  const t = useApp((s) => s.t);
  const about = useApp((s) => s.about);
  const auth = useApp((s) => s.auth);
  const authBusy = useApp((s) => s.authBusy);
  const unlock = useApp((s) => s.unlock);
  const loginAccount = useApp((s) => s.loginAccount);
  const signupAccount = useApp((s) => s.signupAccount);

  const setupMode = auth.mode === 'setup';
  const [mode, setMode] = useState<Mode>(setupMode ? 'signup' : 'login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [show, setShow] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authBusy) return;
    if (mode === 'code') {
      if (!code.trim()) return;
      const ok = await unlock(code);
      if (!ok) setCode('');
      return;
    }
    if (mode === 'signup') {
      if (!email.trim() || password.length < 8) return;
      await signupAccount({ email: email.trim(), password, name: name.trim() });
      return;
    }
    if (!email.trim() || !password) return;
    await loginAccount(email.trim(), password);
  };

  const title = mode === 'signup' ? (setupMode ? t('auth.createAdmin') : t('auth.createAccount')) : mode === 'code' ? t('lock.title') : t('auth.signIn');
  const subtitle =
    mode === 'signup'
      ? setupMode
        ? t('auth.createAdminHint')
        : t('auth.signupHint')
      : mode === 'code'
        ? t('lock.subtitle')
        : t('auth.signInHint');

  return (
    <div className="lock-screen">
      {onBack && (
        <button type="button" className="lock-back" onClick={onBack}>
          <ArrowLeft size={15} className="lock-back-arrow" />
          {t('landing.back')}
        </button>
      )}
      <div className="lock-card">
        <div className="lock-glow" aria-hidden="true" />
        <div className="lock-head">
          <BrandMark size="lg" />
          <span className="lock-badge">{setupMode ? t('auth.firstRun') : t('auth.accountsBadge')}</span>
        </div>
        <h1 className="lock-title">{title}</h1>
        <p className="lock-subtitle">{subtitle}</p>

        <form className="lock-form" onSubmit={(e) => void submit(e)}>
          {mode !== 'code' && (
            <>
              {mode === 'signup' && (
                <div className="lock-input-wrap">
                  <User size={17} className="lock-input-icon" />
                  <input
                    type="text"
                    className="lock-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t('auth.name')}
                    autoComplete="name"
                    disabled={authBusy}
                  />
                </div>
              )}
              <div className="lock-input-wrap">
                <Mail size={17} className="lock-input-icon" />
                <input
                  type="email"
                  className="lock-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t('auth.email')}
                  autoComplete="email"
                  autoFocus
                  dir="ltr"
                  disabled={authBusy}
                />
              </div>
              <div className="lock-input-wrap">
                <KeyRound size={17} className="lock-input-icon" />
                <input
                  type={show ? 'text' : 'password'}
                  className="lock-input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === 'signup' ? t('auth.passwordNew') : t('auth.password')}
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  dir="ltr"
                  disabled={authBusy}
                />
                {/* This toggle reveals the account password, not the access
                    code, so it must not borrow the access-code labels. */}
                <button type="button" className="lock-eye" onClick={() => setShow((v) => !v)} aria-label={show ? t('lock.hidePassword') : t('lock.showPassword')}>
                  {show ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </>
          )}

          {mode === 'code' && (
            <div className="lock-input-wrap">
              <KeyRound size={17} className="lock-input-icon" />
              <input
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
              <button type="button" className="lock-eye" onClick={() => setShow((v) => !v)} aria-label={show ? t('lock.hide') : t('lock.show')}>
                {show ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          )}

          <button
            type="submit"
            className={cx('btn btn-primary lock-submit')}
            disabled={authBusy || (mode === 'code' ? !code.trim() : !email.trim() || !password)}
          >
            {authBusy ? <Loader2 size={16} className="spin" /> : mode === 'signup' ? <UserPlus size={16} /> : <LogIn size={16} />}
            {authBusy ? t('auth.working') : mode === 'signup' ? t('auth.create') : mode === 'code' ? t('lock.unlock') : t('auth.signIn')}
            {!authBusy && <ArrowRight size={16} className="lock-arrow" />}
          </button>
        </form>

        <div className="lock-hint">
          {mode === 'login' && !setupMode && auth.canSignUp !== false && (
            <button type="button" className="lock-link" onClick={() => setMode('signup')}>
              {t('auth.noAccount')}
            </button>
          )}
          {mode === 'login' && !setupMode && auth.canSignUp === false && (
            <span className="lock-link">{t('auth.signupClosed')}</span>
          )}
          {mode === 'signup' && !setupMode && (
            <button type="button" className="lock-link" onClick={() => setMode('login')}>
              {t('auth.haveAccount')}
            </button>
          )}
          {auth.accessCodeEnabled && mode !== 'code' && (
            <button type="button" className="lock-link" onClick={() => setMode('code')}>
              {t('auth.useAccessCode')}
            </button>
          )}
          {auth.accessCodeEnabled && mode === 'code' && (
            <button type="button" className="lock-link" onClick={() => setMode('login')}>
              {t('auth.useAccount')}
            </button>
          )}
        </div>

      </div>

      {/* The rights line belongs to the page, not to the sign-in card: inside the
          card it read as part of the form. */}
      <footer className="lock-page-foot">
        {t('brand.footer', { year: String(about.year || new Date().getFullYear()), developer: about.developer })}
      </footer>
    </div>
  );
}
