import { useId } from 'react';

/**
 * The Nool mark — the woven N: two warp threads and an ember weft that passes
 * behind the left warp and in front of the right one.
 *
 * Drawn on the same 1024 grid as the icon set, so the in-app mark, the favicon
 * and the launcher icon are the same drawing at different sizes.
 *
 * `animated` plays the assembly once on mount: the left warp drops in, the
 * right warp rises, then the weft slides in and locks. It never loops. With
 * `prefers-reduced-motion: reduce` the component renders the final frame and
 * no animation nodes at all.
 */

const S1 = 300;
const S2 = 724;
const SW = 100;
const WW = 88;
const TOP = 186;
const BOT = 838;
const D = 'M 300 206 L 728 818';

const EASE = '0.16 0.84 0.24 1;0.34 0 0.2 1';

export interface NoolMarkProps {
  size?: number;
  animated?: boolean;
  className?: string;
  title?: string;
}

export function NoolMark({ size = 32, animated = false, className, title }: NoolMarkProps) {
  const uid = useId().replace(/[:]/g, '');
  const gBg = `nool-bg-${uid}`;
  const gGlow = `nool-glow-${uid}`;
  const gCream = `nool-cream-${uid}`;
  const gEmber = `nool-ember-${uid}`;
  const cRight = `nool-right-${uid}`;
  const cWeft = `nool-weft-${uid}`;

  const reduce =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const run = animated && !reduce;

  const weft = (clip?: string) => (
    <path
      d={D}
      stroke={`url(#${gEmber})`}
      strokeWidth={WW}
      strokeLinecap="round"
      fill="none"
      clipPath={clip ? `url(#${clip})` : undefined}
    />
  );

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1024 1024"
      className={className}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      style={{ display: 'block' }}
    >
      <defs>
        <linearGradient id={gBg} x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0" stopColor="#1C1512" />
          <stop offset="0.55" stopColor="#15100D" />
          <stop offset="1" stopColor="#0F0B09" />
        </linearGradient>
        <radialGradient id={gGlow} cx="0.72" cy="0.24" r="0.56">
          <stop offset="0" stopColor="#E2703A" stopOpacity="0.28" />
          <stop offset="0.5" stopColor="#D2622B" stopOpacity="0.07" />
          <stop offset="1" stopColor="#D2622B" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={gCream} gradientUnits="userSpaceOnUse" x1="220" y1="160" x2="820" y2="880">
          <stop offset="0" stopColor="#FEFCFA" />
          <stop offset="0.55" stopColor="#F4EEE7" />
          <stop offset="1" stopColor="#E2D8CD" />
        </linearGradient>
        <linearGradient id={gEmber} gradientUnits="userSpaceOnUse" x1="220" y1="160" x2="820" y2="880">
          <stop offset="0" stopColor="#FCA468" />
          <stop offset="0.45" stopColor="#E2703A" />
          <stop offset="1" stopColor="#C4571F" />
        </linearGradient>
        <clipPath id={cRight}>
          <rect x={S2 - SW / 2 - 2} y={TOP - 60} width={SW + 4} height={BOT - TOP + 120} />
        </clipPath>
        <clipPath id={cWeft}>
          <rect x={S1 - SW / 2} y="0" width={S2 - S1 + SW} height="1024" />
        </clipPath>
      </defs>

      <rect width="1024" height="1024" fill={`url(#${gBg})`} />
      <rect width="1024" height="1024" fill={`url(#${gGlow})`} />

      {run ? (
        <>
          <g opacity="0">
            <animate attributeName="opacity" values="0;1" dur="0.22s" begin="0.34s" fill="freeze" />
            <g>
              <animateTransform
                attributeName="transform"
                type="translate"
                values="-470 250; 16 -8; 0 0"
                keyTimes="0;0.76;1"
                dur="0.66s"
                begin="0.34s"
                fill="freeze"
                calcMode="spline"
                keySplines={EASE}
              />
            </g>
            <g clipPath={`url(#${cWeft})`}>{weft()}</g>
          </g>

          <g opacity="0">
            <animate attributeName="opacity" values="0;1" dur="0.2s" begin="0s" fill="freeze" />
            <g>
              <animateTransform
                attributeName="transform"
                type="translate"
                values="0 -330; 0 14; 0 0"
                keyTimes="0;0.72;1"
                dur="0.62s"
                begin="0s"
                fill="freeze"
                calcMode="spline"
                keySplines={EASE}
              />
            </g>
            <path
              d={`M ${S1} ${TOP} V ${BOT}`}
              stroke={`url(#${gCream})`}
              strokeWidth={SW}
              strokeLinecap="round"
              fill="none"
            />
          </g>

          <g opacity="0">
            <animate attributeName="opacity" values="0;1" dur="0.2s" begin="0.1s" fill="freeze" />
            <g>
              <animateTransform
                attributeName="transform"
                type="translate"
                values="0 330; 0 -12; 0 0"
                keyTimes="0;0.72;1"
                dur="0.62s"
                begin="0.1s"
                fill="freeze"
                calcMode="spline"
                keySplines={EASE}
              />
            </g>
            <path
              d={`M ${S2} ${TOP} V ${BOT}`}
              stroke={`url(#${gCream})`}
              strokeWidth={SW}
              strokeLinecap="round"
              fill="none"
            />
          </g>

          <g opacity="0">
            <animate attributeName="opacity" values="0;1" dur="0.22s" begin="0.34s" fill="freeze" />
            <g>
              <animateTransform
                attributeName="transform"
                type="translate"
                values="-470 250; 16 -8; 0 0"
                keyTimes="0;0.76;1"
                dur="0.66s"
                begin="0.34s"
                fill="freeze"
                calcMode="spline"
                keySplines={EASE}
              />
            </g>
            <g clipPath={`url(#${cRight})`}>
              <g clipPath={`url(#${cWeft})`}>{weft()}</g>
            </g>
          </g>
        </>
      ) : (
        <>
          <g clipPath={`url(#${cWeft})`}>{weft()}</g>
          <path
            d={`M ${S1} ${TOP} V ${BOT}`}
            stroke={`url(#${gCream})`}
            strokeWidth={SW}
            strokeLinecap="round"
            fill="none"
          />
          <path
            d={`M ${S2} ${TOP} V ${BOT}`}
            stroke={`url(#${gCream})`}
            strokeWidth={SW}
            strokeLinecap="round"
            fill="none"
          />
          <g clipPath={`url(#${cRight})`}>
            <g clipPath={`url(#${cWeft})`}>{weft()}</g>
          </g>
        </>
      )}
    </svg>
  );
}
