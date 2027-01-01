import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useApp } from '../store';
import { NoolMark } from './NoolMark';

/**
 * The public face: what someone sees before they have an account.
 *
 * One headline, one sentence, one action. The point it has to make in a glance
 * is that this is an agent that finishes work rather than a chat window, so the
 * page says what it does and then gets out of the way.
 *
 * No entrance animation on the mark: it is drawn once, still, and the only
 * motion on the page is the button answering a pointer.
 */
export function LandingPage({ onStart }: { onStart: () => void }) {
  const t = useApp((s) => s.t);
  const lang = useApp((s) => s.lang);
  const Arrow = lang === 'ar' ? ArrowLeft : ArrowRight;

  return (
    <div className="lp">
      <header className="lp-top">
        <NoolMark size={30} className="lp-mark" />
        <span className="lp-word">{t('appName')}</span>
      </header>

      <main className="lp-main">
        <h1 className="lp-head">{t('landing.headline')}</h1>
        <p className="lp-sub">{t('landing.sub')}</p>
        <button type="button" className="lp-cta" onClick={onStart}>
          <span>{t('landing.cta')}</span>
          <Arrow size={18} />
        </button>
      </main>

      <footer className="lp-foot">
        <span className="lp-foot-dot" aria-hidden="true" />
        {t('landing.note')}
      </footer>
    </div>
  );
}
