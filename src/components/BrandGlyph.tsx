import { useId, type SVGProps } from 'react';

export type GlyphName =
  | 'mark'
  | 'ring'
  | 'disc'
  | 'puzzle'
  | 'spark'
  | 'robot'
  | 'code'
  | 'search'
  | 'teach'
  | 'pen'
  | 'chart'
  | 'tools';

interface BrandGlyphProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name?: GlyphName;
  size?: number;
}

/**
 * The studio's own icon set. Every glyph is drawn on the same 24px grid with a
 * 1.6 stroke, rounded joins and a violet-to-cyan accent, so they read as one
 * family instead of borrowed emoji. Icons are inline SVG: they stay sharp at
 * any pixel density and inherit the current text colour where that reads
 * better than the gradient.
 */
export function BrandGlyph({ name = 'mark', size = 24, className, ...rest }: BrandGlyphProps) {
  const id = useId().replace(/:/g, '');
  const gradient = `brandglyph-${id}`;
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    className,
    'aria-hidden': true as const,
    ...rest,
  };

  const defs = (
    <defs>
      <linearGradient id={gradient} x1="3" y1="2" x2="21" y2="22" gradientUnits="userSpaceOnUse">
        {/* One accent: every glyph used to carry its own violet-to-cyan
            gradient, which put a second and third accent on every screen that
            showed an avatar. currentColor keeps the shape, drops the hues. */}
        <stop stopColor="currentColor" />
        <stop offset="0.55" stopColor="currentColor" />
        <stop offset="1" stopColor="currentColor" />
      </linearGradient>
    </defs>
  );

  if (name === 'mark') {
    return (
      <svg {...common}>
        {defs}
        <rect x="3.4" y="6.6" width="17.2" height="13" rx="4.6" stroke={`url(#${gradient})`} strokeWidth="1.6" />
        <path d="M12 3.2v3.4" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="12" cy="2.6" r="1.15" fill="#22d3ee" />
        <circle cx="8.9" cy="12.6" r="1.5" fill={`url(#${gradient})`} />
        <circle cx="15.1" cy="12.6" r="1.5" fill={`url(#${gradient})`} />
        <path d="M9.4 16.4c.8.8 1.6 1.1 2.6 1.1s1.8-.3 2.6-1.1" stroke="#22d3ee" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }

  if (name === 'ring') {
    return (
      <svg {...common}>
        {defs}
        <rect x="3.2" y="3.2" width="17.6" height="17.6" rx="5" stroke={`url(#${gradient})`} strokeWidth="1.5" opacity="0.55" />
        <circle cx="12" cy="12" r="4.4" stroke={`url(#${gradient})`} strokeWidth="1.9" />
        <path d="M12 3.4v3.2M12 17.4v3.2M3.4 12h3.2M17.4 12h3.2" stroke="#22d3ee" strokeWidth="1.3" strokeLinecap="round" opacity="0.7" />
      </svg>
    );
  }

  if (name === 'disc') {
    return (
      <svg {...common}>
        {defs}
        <circle cx="12" cy="12" r="8.8" stroke={`url(#${gradient})`} strokeWidth="1.6" />
        <circle cx="12" cy="12" r="4.6" fill={`url(#${gradient})`} opacity="0.9" />
        <circle cx="12" cy="12" r="1.7" fill="#0b1020" />
        <path d="M12 3.2v2.4M12 18.4v2.4" stroke="#22d3ee" strokeWidth="1.3" strokeLinecap="round" opacity="0.75" />
      </svg>
    );
  }

  if (name === 'puzzle') {
    return (
      <svg {...common}>
        {defs}
        <rect x="3.4" y="3.4" width="7.4" height="7.4" rx="2.4" stroke={`url(#${gradient})`} strokeWidth="1.6" />
        <rect x="13.2" y="3.4" width="7.4" height="7.4" rx="2.4" stroke={`url(#${gradient})`} strokeWidth="1.6" opacity="0.7" />
        <rect x="3.4" y="13.2" width="7.4" height="7.4" rx="2.4" stroke={`url(#${gradient})`} strokeWidth="1.6" opacity="0.7" />
        <rect x="13.2" y="13.2" width="7.4" height="7.4" rx="2.4" fill={`url(#${gradient})`} opacity="0.9" />
      </svg>
    );
  }

  if (name === 'robot') {
    return (
      <svg {...common}>
        {defs}
        <rect x="4.2" y="7.4" width="15.6" height="12.2" rx="4.2" stroke={`url(#${gradient})`} strokeWidth="1.6" />
        <path d="M12 3.6v3.6" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="12" cy="3.1" r="1.15" fill="#22d3ee" />
        <circle cx="9" cy="12.6" r="1.45" fill={`url(#${gradient})`} />
        <circle cx="15" cy="12.6" r="1.45" fill={`url(#${gradient})`} />
        <path d="M9.6 16.4c.7.7 1.5 1 2.4 1s1.7-.3 2.4-1" stroke="#22d3ee" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M4.4 12.4H2.6M21.4 12.4h-1.8" stroke={`url(#${gradient})`} strokeWidth="1.4" strokeLinecap="round" opacity="0.8" />
      </svg>
    );
  }

  if (name === 'code') {
    return (
      <svg {...common}>
        {defs}
        <rect x="3.2" y="4.4" width="17.6" height="15.2" rx="3.6" stroke={`url(#${gradient})`} strokeWidth="1.5" opacity="0.75" />
        <path d="M9.6 9.2 6.6 12l3 2.8M14.4 9.2l3 2.8-3 2.8" stroke={`url(#${gradient})`} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M12.6 8.4 11.4 15.6" stroke="#22d3ee" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }

  if (name === 'search') {
    return (
      <svg {...common}>
        {defs}
        <circle cx="10.8" cy="10.8" r="6.2" stroke={`url(#${gradient})`} strokeWidth="1.7" />
        <path d="M15.4 15.4 20.2 20.2" stroke={`url(#${gradient})`} strokeWidth="1.9" strokeLinecap="round" />
        <path d="M8.4 10.8h4.8M10.8 8.4v4.8" stroke="#22d3ee" strokeWidth="1.3" strokeLinecap="round" opacity="0.85" />
      </svg>
    );
  }

  if (name === 'teach') {
    return (
      <svg {...common}>
        {defs}
        <path d="M3.2 8.6 12 4.4l8.8 4.2L12 12.8 3.2 8.6Z" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M7.4 10.9v4.2c0 1.6 2.1 2.8 4.6 2.8s4.6-1.2 4.6-2.8v-4.2" stroke={`url(#${gradient})`} strokeWidth="1.5" strokeLinecap="round" opacity="0.85" />
        <path d="M20.8 8.6v5.2" stroke="#22d3ee" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }

  if (name === 'pen') {
    return (
      <svg {...common}>
        {defs}
        <path d="M5 19.2l1-4.2L15.4 5.6a2.3 2.3 0 0 1 3.2 3.2L9.2 18.2 5 19.2Z" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M14.4 6.8 17.2 9.6" stroke="#22d3ee" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M4.6 21.2h5.2" stroke={`url(#${gradient})`} strokeWidth="1.5" strokeLinecap="round" opacity="0.7" />
      </svg>
    );
  }

  if (name === 'chart') {
    return (
      <svg {...common}>
        {defs}
        <path d="M4 19.6h16" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinecap="round" opacity="0.8" />
        <rect x="5.4" y="12.4" width="3.4" height="6.2" rx="1.2" stroke={`url(#${gradient})`} strokeWidth="1.5" />
        <rect x="10.4" y="8.6" width="3.4" height="10" rx="1.2" stroke={`url(#${gradient})`} strokeWidth="1.5" opacity="0.85" />
        <rect x="15.4" y="5" width="3.4" height="13.6" rx="1.2" fill={`url(#${gradient})`} opacity="0.9" />
      </svg>
    );
  }

  if (name === 'tools') {
    return (
      <svg {...common}>
        {defs}
        <path d="M14.6 4.6a4.2 4.2 0 0 1 5.4 5.4l-2.6-2.6-2.8 2.8-2.6-2.6 2.6-3Z" stroke={`url(#${gradient})`} strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M12.4 7.8 4.6 15.6a2.1 2.1 0 1 0 3 3l7.8-7.8" stroke={`url(#${gradient})`} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="6.1" cy="17.1" r="1" fill="#22d3ee" />
      </svg>
    );
  }

  return (
    <svg {...common}>
      {defs}
      <path
        d="M12 2.8c.5 3.4 1.6 5.3 3.3 6.2 1.3.7 2.9 1 5.9 1.2-3 .3-4.6.6-5.9 1.3-1.7.9-2.8 2.8-3.3 6.2-.5-3.4-1.6-5.3-3.3-6.2-1.3-.7-2.9-1-5.9-1.3 3-.2 4.6-.5 5.9-1.2 1.7-.9 2.8-2.8 3.3-6.2Z"
        fill={`url(#${gradient})`}
        opacity="0.95"
      />
      <circle cx="18.6" cy="18.4" r="1.5" fill="#22d3ee" />
    </svg>
  );
}

/** Persona avatars are stored as emoji; render the drawn equivalent instead. */
const AVATAR_GLYPHS: Record<string, GlyphName> = {
  '🤖': 'robot',
  '👨‍💻': 'code',
  '👩‍💻': 'code',
  '💻': 'code',
  '🔍': 'search',
  '👩‍🏫': 'teach',
  '👨‍🏫': 'teach',
  '🎓': 'teach',
  '✍️': 'pen',
  '✍': 'pen',
  '📝': 'pen',
  '📊': 'chart',
  '📈': 'chart',
  '🛠️': 'tools',
  '🛠': 'tools',
  '🧰': 'tools',
  '⚙️': 'tools',
  '✨': 'spark',
  '⭐': 'spark',
  '🧩': 'puzzle',
  '⭕': 'ring',
  '🔴': 'disc',
};

export function glyphForAvatar(avatar: string | null | undefined): GlyphName {
  const key = String(avatar || '').trim();
  return AVATAR_GLYPHS[key] || 'mark';
}

/** True when the stored avatar is one of the emoji this set draws itself. */
export function isDrawnAvatar(avatar: string | null | undefined): boolean {
  return !!AVATAR_GLYPHS[String(avatar || '').trim()];
}
