/**
 * Per-account appearance. Everything here is a CSS variable or a boolean flag:
 * no option introduces a new rendering path.
 */
export type ThemeMode = 'light' | 'dark' | 'system' | 'onyx';
export type Density = 'comfortable' | 'compact';
export type BackdropId =
  | 'off'
  | 'neon-street'
  | 'dusk-rooftop'
  | 'calm-room'
  | 'day-sky'
  /* Legacy CSS moods: still accepted from stored settings so old accounts keep loading. */
  | 'aurora'
  | 'nebula'
  | 'grid'
  | 'ember';

export interface Appearance {
  /** Accent hex, applied to --accent / --accent-strong / --accent-soft. */
  accent: string;
  theme: ThemeMode;
  backdrop: BackdropId;
  /** The three.js layer behind the shell. */
  scene3d: boolean;
  density: Density;
  /** The 3D character widget. */
}

export const ACCENT_CHOICES: Array<{ id: string; hex: string; en: string; ar: string }> = [
  { id: 'ember', hex: '#dc6c30', en: 'Ember', ar: 'جمرة' },
  { id: 'sage', hex: '#82d8bc', en: 'Sage', ar: 'مريمية' },
  { id: 'olive', hex: '#8fbf8a', en: 'Olive', ar: 'زيتوني' },
  { id: 'gold', hex: '#d9b26e', en: 'Gold seed', ar: 'بذرة ذهبية' },
  { id: 'clay', hex: '#c98d6b', en: 'Clay', ar: 'طيني' },
  { id: 'stone', hex: '#a3b4aa', en: 'Stone', ar: 'حجري' },
  { id: 'ocean', hex: '#87cfe8', en: 'Ocean', ar: 'محيطي' },
];

export const BACKDROP_CHOICES: Array<{ id: BackdropId; en: string; ar: string }> = [
  { id: 'off', en: 'No background', ar: 'بلا خلفية' },
  { id: 'neon-street', en: 'Neon street', ar: 'شارع النيون' },
  { id: 'dusk-rooftop', en: 'Dusk rooftop', ar: 'سطح الغروب' },
  { id: 'calm-room', en: 'Calm room', ar: 'غرفة هادئة' },
  { id: 'day-sky', en: 'Day sky', ar: 'سماء النهار' },
];

export const DEFAULT_APPEARANCE: Appearance = {
  accent: '#dc6c30',
  theme: 'light',
  backdrop: 'off',
  scene3d: false,
  density: 'comfortable',
};

const THEMES: ThemeMode[] = ['light', 'dark', 'system', 'onyx'];
const DENSITIES: Density[] = ['comfortable', 'compact'];
const BACKDROPS: BackdropId[] = ['off', 'neon-street', 'dusk-rooftop', 'calm-room', 'day-sky', 'aurora', 'nebula', 'grid', 'ember'];

/** Accepts anything (stored JSON, a request body) and returns a valid shape. */
export function normalizeAppearance(raw: any): Appearance {
  const src = raw && typeof raw === 'object' ? raw : {};
  const accent = typeof src.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.accent) ? src.accent.toLowerCase() : DEFAULT_APPEARANCE.accent;
  return {
    accent,
    theme: THEMES.includes(src.theme) ? src.theme : DEFAULT_APPEARANCE.theme,
    backdrop: BACKDROPS.includes(src.backdrop) ? src.backdrop : DEFAULT_APPEARANCE.backdrop,
    scene3d: typeof src.scene3d === 'boolean' ? src.scene3d : DEFAULT_APPEARANCE.scene3d,
    density: DENSITIES.includes(src.density) ? src.density : DEFAULT_APPEARANCE.density,
  };
}

export function isDefaultAppearance(a: Appearance): boolean {
  return (Object.keys(DEFAULT_APPEARANCE) as Array<keyof Appearance>).every((k) => a[k] === DEFAULT_APPEARANCE[k]);
}
