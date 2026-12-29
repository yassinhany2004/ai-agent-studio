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

// One accent, two tones of it. Every mood used to be its own hue pair
// (indigo/cyan, violet/pink, blue/slate, orange/rose), which is what put four
// competing accents behind every screen. The moods now differ by light
// placement only, never by hue.
const ACCENTS: Record<BgMood, { a: string; b: string }> = {
  aurora: { a: '#7FA98C', b: '#4E6F5C' },
  nebula: { a: '#7FA98C', b: '#4E6F5C' },
  grid: { a: '#7FA98C', b: '#4E6F5C' },
  ember: { a: '#7FA98C', b: '#4E6F5C' },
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
