import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Eye, FolderCode, Laptop, Sparkles } from 'lucide-react';
import { useApp } from '../store';

const WELCOME_KEY = 'aias.welcomed';

/**
 * First run: a brand-new account lands on one screen that says what this is and
 * offers one obvious first action, instead of an empty chat and a wall of
 * sidebar items. It disappears for good once a session exists.
 */
export function WelcomeScreen({ onDone }: { onDone: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const newChat = useApp((s) => s.newChat);
  const setView = useApp((s) => s.setView);
  const Forward = lang === 'ar' ? ArrowLeft : ArrowRight;

  useEffect(() => {
    const el = document.querySelector('.chat-scroll');
    if (el) el.scrollTop = 0;
    const id = window.setTimeout(() => {
      const again = document.querySelector('.chat-scroll');
      if (again) again.scrollTop = 0;
    }, 120);
    return () => window.clearTimeout(id);
  }, []);

  const rows = [
    { icon: Laptop, title: t('welcome.row1.title'), body: t('welcome.row1.body') },
    { icon: Eye, title: t('welcome.row2.title'), body: t('welcome.row2.body') },
    { icon: FolderCode, title: t('welcome.row3.title'), body: t('welcome.row3.body') },
  ];

  const remember = () => {
    try {
      localStorage.setItem(WELCOME_KEY, '1');
    } catch {
      /* private mode */
    }
  };

  return (
    <div className="welcome-screen">
      <div className="welcome-inner">
        <p className="welcome-kicker">
          <Sparkles size={13} />
          {t('welcome.kicker')}
        </p>
        <h1 className="welcome-title">{t('welcome.title')}</h1>
        <p className="welcome-sub">{t('welcome.sub')}</p>
        <ul className="welcome-rows">
          {rows.map(({ icon: Icon, title, body }) => (
            <li key={title} className="welcome-row">
              <span className="welcome-row-icon">
                <Icon size={16} />
              </span>
              <span className="welcome-row-text">
                <strong>{title}</strong>
                <span>{body}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className="welcome-actions">
          <button
            type="button"
            className="btn btn-primary welcome-cta"
            onClick={async () => {
              remember();
              onDone();
              await newChat();
            }}
          >
            {t('welcome.cta')}
            <Forward size={16} />
          </button>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              remember();
              onDone();
              setView('pilot');
            }}
          >
            {t('welcome.secondary')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Shows the first-run screen only for an account that has no sessions yet. */
export function FirstRunGate({ children }: { children: ReactNode }) {
  const booted = useApp((s) => s.booted);
  const sessionCount = useApp((s) => s.sessions.length);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    try {
      setDismissed(localStorage.getItem(WELCOME_KEY) === '1');
    } catch {
      /* private mode */
    }
  }, []);

  if (!booted || dismissed || sessionCount > 0) return <>{children}</>;
  return <WelcomeScreen onDone={() => setDismissed(true)} />;
}
