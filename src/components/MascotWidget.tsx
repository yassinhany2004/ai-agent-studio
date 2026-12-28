import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useApp } from '../store';
import { AiMascot3D } from './AiMascot3D';
import { BrandGlyph } from './BrandGlyph';

const QUIPS: Record<'en' | 'ar', string[]> = {
  en: [
    'Hi! I’m Robo, your studio buddy',
    'Click me — I do a little happy hop!',
    'I promise I won’t break the layout again',
    'Try /web-design-engineer for a polished page.',
    '3D, animated, and 100% powered by local magic',
  ],
  ar: [
    'أهلاً! أنا روبو، صاحبك في الاستوديو',
    'دوس عليّا — هعمل نطة فرح!',
    'أوعدك مش هخرّب الديزاين تاني',
    'جرّب /web-design-engineer لو عايز صفحة تجنّن.',
    'ثلاثي الأبعاد ومتحرّك، وبسحر محلي ١٠٠٪',
  ],
};

export function MascotWidget() {
  const lang = useApp((s) => s.lang);
  // Keep the companion compact on phones so it never crowds the page; open
  // the full bubble by default only on wider screens.
  // Closed by default so the companion never covers the page; once he opens it
  // we remember that choice for this device.
  const [open, setOpen] = useState(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem('aias.mascot.open') === '1';
    } catch {
      return false;
    }
  });
  const [index, setIndex] = useState(0);
  const lines = QUIPS[lang === 'ar' ? 'ar' : 'en'];
  const quip = lines[index % lines.length];

  useEffect(() => {
    try {
      window.localStorage.setItem('aias.mascot.open', open ? '1' : '0');
    } catch {
      /* storage may be unavailable */
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setIndex((i) => i + 1), 11000);
    return () => window.clearInterval(timer);
  }, [open]);

  if (!open) {
    return (
      <button
        type="button"
        className="mascot-launcher"
        onClick={() => setOpen(true)}
        aria-label={lang === 'ar' ? 'افتح المساعد روبو' : 'Open Robo assistant'}
        title={lang === 'ar' ? 'روبو' : 'Robo'}
      >
        <span className="mascot-launcher-orb">
          <BrandGlyph name="spark" size={17} />
        </span>
        <span className="mascot-launcher-label">Robo</span>
      </button>
    );
  }

  return (
    <aside className="mascot-widget" aria-label={lang === 'ar' ? 'المساعد روبو' : 'Robo assistant'}>
      <button
        type="button"
        className="mascot-widget-close"
        onClick={() => setOpen(false)}
        aria-label={lang === 'ar' ? 'تصغير المساعد' : 'Minimize assistant'}
        title={lang === 'ar' ? 'تصغير' : 'Minimize'}
      >
        <X size={14} />
      </button>
      <div className="mascot-widget-bubble" aria-live="polite">
        <span>{quip}</span>
      </div>
      <div className="mascot-widget-stage">
        <div className="mascot-widget-glow" />
        <AiMascot3D
          variant="robot"
          size={112}
          interactive
          onPoke={() => setIndex((i) => i + 1)}
          className="mascot-widget-canvas"
        />
      </div>
    </aside>
  );
}
