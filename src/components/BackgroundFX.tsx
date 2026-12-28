import type { Theme } from '../lib/dom';

/**
 * Backdrop moods. Each one is a different atmosphere rather than a different
 * wallpaper: the app picks a mood from the view the person is in.
 *
 * Everything here is drawn with CSS gradients and animated with transforms, so
 * it stays sharp at any resolution (including 4K) and costs one compositor
 * layer per band instead of a full-screen image or a canvas repaint loop.
 */
export type BgMood = 'aurora' | 'nebula' | 'grid' | 'ember';

export function BackgroundFX({ theme, mood = 'aurora' }: { theme: Theme; mood?: BgMood }) {
  return (
    <div className={`bg-fx bg-mood-${mood}`} data-bg-theme={theme} aria-hidden="true">
      <div className="bg-base" />
      <div className="bg-ribbons">
        <span className="bg-ribbon bg-ribbon-a" />
        <span className="bg-ribbon bg-ribbon-b" />
        <span className="bg-ribbon bg-ribbon-c" />
      </div>
      <div className="bg-stars" />
      <div className="bg-grid" />
      <div className="bg-scan" />
      <div className="bg-vignette" />
    </div>
  );
}
