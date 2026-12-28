/**
 * Per-account appearance. Everything here is a CSS variable or a boolean flag:
 * no option introduces a new rendering path.
 */
export type ThemeMode = 'light' | 'dark' | 'system';
export type Density = 'comfortable' | 'compact';
export type BackdropId = 'aurora' | 'nebula' | 'grid' | 'ember' | 'off';

export interface Appearance {
  /** Accent hex, applied to --accent / --accent-strong / --accent-soft. */
  accent: string;
  theme: ThemeMode;
  backdrop: BackdropId;
  /** The three.js layer behind the shell. */
  scene3d: boolean;
  density: Density;
  /** The 3D character widget. */
  character3d: boolean;
}

export const ACCENT_CHOICES: Array<{ id: string; hex: string; en: string; ar: string }> = [
  { id: 'violet', hex: '#8b74ff', en: 'Violet', ar: 'بنفسجي' },
  { id: 'cyan', hex: '#22d3ee', en: 'Cyan', ar: 'سماوي' },
  { id: 'emerald', hex: '#10b981', en: 'Emerald', ar: 'زمردي' },
  { id: 'amber', hex: '#f59e0b', en: 'Amber', ar: 'عنبري' },
  { id: 'rose', hex: '#f43f5e', en: 'Rose', ar: 'وردي' },
  { id: 'blue', hex: '#3b82f6', en: 'Blue', ar: 'أزرق' },
];

export const BACKDROP_CHOICES: Array<{ id: BackdropId; en: string; ar: string }> = [
  { id: 'aurora', en: 'Aurora', ar: 'الشفق' },
  { id: 'nebula', en: 'Nebula', ar: 'سديم' },
  { id: 'grid', en: 'Grid', ar: 'شبكة' },
  { id: 'ember', en: 'Ember', ar: 'جمر' },
  { id: 'off', en: 'Off', ar: 'إيقاف' },
];

export const DEFAULT_APPEARANCE: Appearance = {
  accent: '#8b74ff',
  theme: 'dark',
  backdrop: 'aurora',
  scene3d: true,
  density: 'comfortable',
  character3d: true,
};

const THEMES: ThemeMode[] = ['light', 'dark', 'system'];
const DENSITIES: Density[] = ['comfortable', 'compact'];
const BACKDROPS: BackdropId[] = ['aurora', 'nebula', 'grid', 'ember', 'off'];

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
    character3d: typeof src.character3d === 'boolean' ? src.character3d : DEFAULT_APPEARANCE.character3d,
  };
}

export function isDefaultAppearance(a: Appearance): boolean {
  return (Object.keys(DEFAULT_APPEARANCE) as Array<keyof Appearance>).every((k) => a[k] === DEFAULT_APPEARANCE[k]);
}
