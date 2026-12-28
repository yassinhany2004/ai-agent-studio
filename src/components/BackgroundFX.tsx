import type { Theme } from '../lib/dom';
import { Background3D } from './Background3D';

/**
 * Backdrop moods. Each one is a different atmosphere rather than a different
 * wallpaper: the app picks a mood from the view the person is in.
 *
 * A flat floor, two very large soft light fields, a fine dot matrix, static
 * grain and a vignette. CSS gradients and one inline SVG only, so it stays
 * sharp at any resolution, ships no image, and moves with compositor
 * transforms instead of a canvas loop. The drift is switched off for
 * prefers-reduced-motion.
 */
export type BgMood = 'aurora' | 'nebula' | 'grid' | 'ember';

const ACCENTS: Record<BgMood, { a: string; b: string }> = {
  aurora: { a: '#6366f1', b: '#22d3ee' },
  nebula: { a: '#a855f7', b: '#ec4899' },
  grid: { a: '#3b82f6', b: '#94a3b8' },
  ember: { a: '#fb923c', b: '#f43f5e' },
};

export function BackgroundFX({
  theme,
  mood = 'aurora',
  enabled = true,
  scene3d = true,
}: {
  theme: Theme;
  mood?: BgMood;
  enabled?: boolean;
  scene3d?: boolean;
}) {
  if (!enabled) return null;
  return (
    <div className={`bg-fx bg-mood-${mood}`} data-bg-theme={theme} aria-hidden="true">
      <div className="bg-base" />
      {scene3d && <Background3D accentA={ACCENTS[mood].a} accentB={ACCENTS[mood].b} />}
      <div className="bg-field bg-field-a" />
      <div className="bg-field bg-field-b" />
      <div className="bg-dots" />
      <div className="bg-grain" />
      <div className="bg-vignette" />
    </div>
  );
}
