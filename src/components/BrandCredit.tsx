import { Code2, ExternalLink, Heart, Layers, ShieldCheck, Sparkles } from 'lucide-react';
import { useApp } from '../store';
import { Modal } from './Modal';
import { cx } from '../lib/format';

/** Glowing monogram seal used across the splash, sidebar and About dialog. */
export function BrandMark({ size = 'md', className }: { size?: 'sm' | 'md' | 'lg'; className?: string }) {
  const about = useApp((s) => s.about);
  return (
    <span className={cx('brand-mark', `brand-mark-${size}`, className)} aria-hidden="true">
      <span className="brand-mark-core">
        {/* The same mark as the tab and the manifest, not a second logo. */}
        <img src="/icons/favicon.svg" alt="" width={20} height={20} />
      </span>
    </span>
  );
}

/** Subtle "Crafted by" pill for the splash screen and chat hero. */
export function BrandCredit({ className }: { className?: string }) {
  const about = useApp((s) => s.about);
  const t = useApp((s) => s.t);
  return (
    <div className={cx('brand-credit', className)}>
      <span className="brand-credit-glow" />
      <BrandMark size="sm" />
      <span className="brand-credit-text">
        <span className="brand-credit-label">{t('brand.crafted')}</span>
        <span className="brand-credit-name">{about.developer}</span>
      </span>
      <span className="brand-credit-sep" />
      <span className="brand-credit-year">© {about.year}</span>
    </div>
  );
}

/** High-design signature card pinned to the bottom of the sidebar. */
export function SidebarSignature() {
  const about = useApp((s) => s.about);
  const t = useApp((s) => s.t);
  const setAboutOpen = useApp((s) => s.setAboutOpen);
  return (
    <button
      type="button"
      className="dev-signature hide-collapsed"
      onClick={() => setAboutOpen(true)}
      title={t('brand.aboutTitle')}
    >
      <span className="dev-signature-shine" aria-hidden="true" />
      <BrandMark size="sm" />
      <span className="dev-signature-copy">
        <span className="dev-signature-name">{about.developer}</span>
        <span className="dev-signature-role">{t('brand.role')}</span>
      </span>
      <span className="dev-signature-copy-right">
        <span className="dev-signature-copyright">© {about.year}</span>
        <span className="dev-signature-version">v{about.version}</span>
      </span>
    </button>
  );
}

/** Compact seal shown when the sidebar is collapsed. */
export function SidebarSignatureMini() {
  const about = useApp((s) => s.about);
  const t = useApp((s) => s.t);
  const setAboutOpen = useApp((s) => s.setAboutOpen);
  return (
    <button
      type="button"
      className="dev-signature-mini"
      onClick={() => setAboutOpen(true)}
      title={`${about.developer} · ${t('brand.aboutTitle')}`}
      aria-label={t('brand.aboutTitle')}
    >
      <BrandMark size="sm" />
    </button>
  );
}

export function AboutModal() {
  const open = useApp((s) => s.aboutOpen);
  const setAboutOpen = useApp((s) => s.setAboutOpen);
  const about = useApp((s) => s.about);
  const t = useApp((s) => s.t);
  if (!open) return null;
  return (
    <Modal
      title={t('brand.aboutTitle')}
      subtitle={t('brand.aboutSubtitle')}
      onClose={() => setAboutOpen(false)}
      size="lg"
      className="about-modal"
    >
      <div className="about-hero">
        <div className="about-hero-aurora" aria-hidden="true" />
        <div className="about-hero-grid" aria-hidden="true" />
        <div className="about-hero-main">
          <BrandMark size="lg" />
          <div className="about-hero-copy">
            <span className="about-kicker">
              <Sparkles size={13} /> {t('brand.signatureEdition')}
            </span>
            <h3 className="about-app-name">{about.appName}</h3>
            <p className="about-tagline">{t('appTagline')}</p>
          </div>
        </div>
        <div className="about-hero-credit">
          <span className="about-credit-label">{t('brand.designedBy')}</span>
          {about.developerUrl ? (
            <a className="about-credit-name" href={about.developerUrl} target="_blank" rel="noreferrer noopener">
              {about.developer} <ExternalLink size={14} />
            </a>
          ) : (
            <span className="about-credit-name">{about.developer}</span>
          )}
          <span className="about-credit-role">{t('brand.role')}</span>
        </div>
        <span className="about-version-chip">v{about.version}</span>
      </div>

      <div className="about-block">
        <div className="about-block-title">
          <ShieldCheck size={16} /> {t('brand.copyrightTitle')}
        </div>
        <div className="about-copyright-card">
          <strong>{about.copyright}</strong>
          <p>{about.license}</p>
          <p className="about-copyright-note">{t('brand.copyrightNote')}</p>
        </div>
      </div>

      <div className="about-grid">
        <div className="about-block">
          <div className="about-block-title">
            <Layers size={16} /> {t('brand.stack')}
          </div>
          <div className="about-chips">
            {about.stack.map((item) => (
              <span key={item} className="about-chip">
                {item}
              </span>
            ))}
          </div>
        </div>
        <div className="about-block">
          <div className="about-block-title">
            <Code2 size={16} /> {t('brand.aboutFeatures')}
          </div>
          <p className="about-feature-copy">{t('brand.featuresList')}</p>
        </div>
      </div>

      <div className="about-block">
        <div className="about-block-title">
          <Heart size={16} /> {t('brand.credits')}
        </div>
        <div className="about-credits">
          {about.credits.map((credit) => (
            <div key={credit.name} className="about-credit-row">
              <span className="about-credit-dot" />
              <span className="about-credit-item">{credit.name}</span>
              <span className="about-credit-note">{credit.note}</span>
              {credit.url && (
                <a href={credit.url} target="_blank" rel="noreferrer noopener" className="about-credit-link" aria-label={credit.name}>
                  <ExternalLink size={13} />
                </a>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="about-foot">
        <span>{t('brand.madeWith')}</span>
        <span className="about-foot-dot">•</span>
        <span>{about.copyright}</span>
      </div>
    </Modal>
  );
}
