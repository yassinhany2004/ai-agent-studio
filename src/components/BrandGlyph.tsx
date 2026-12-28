import { useId, type SVGProps } from 'react';

export type GlyphName = 'mark' | 'ring' | 'disc' | 'puzzle' | 'spark';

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
        <stop stopColor="#a48fff" />
        <stop offset="0.55" stopColor="#8b74ff" />
        <stop offset="1" stopColor="#22d3ee" />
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
