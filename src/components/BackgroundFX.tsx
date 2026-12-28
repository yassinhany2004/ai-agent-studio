import type { Theme } from '../lib/dom';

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

export function BackgroundFX({ theme, mood = 'aurora' }: { theme: Theme; mood?: BgMood }) {
  return (
    <div className={`bg-fx bg-mood-${mood}`} data-bg-theme={theme} aria-hidden="true">
      <div className="bg-base" />
      <div className="bg-field bg-field-a" />
      <div className="bg-field bg-field-b" />
      <div className="bg-dots" />
      <div className="bg-grain" />
      <div className="bg-vignette" />
    </div>
  );
}
