import { DEFAULT_APPEARANCE, normalizeAppearance, type Appearance } from '../../shared/appearance';
import type { Theme } from './dom';

/** Resolve a theme mode against the OS setting. */
export function resolveTheme(mode: Appearance['theme']): Theme {
  // Onyx is a dark palette with its own tokens: the base theme stays dark so
  // every existing dark-mode rule keeps applying, and data-palette switches
  // the token block.
  if (mode === 'onyx') return 'dark';
  if (mode === 'system') {
    try {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }
  return mode;
}

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [139, 116, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(hex: string, target: number, amount: number): string {
  const [r, g, b] = hexToRgb(hex);
  const ch = (v: number) => Math.round(v + (target - v) * amount).toString(16).padStart(2, '0');
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

/**
 * Apply an appearance to the document. CSS variables plus three data
 * attributes, so every option is a paint-level change, never a new code path.
 */
export function applyAppearance(input?: Appearance | null): void {
  const a = normalizeAppearance(input ?? DEFAULT_APPEARANCE);
  const root = document.documentElement;
  const theme = resolveTheme(a.theme);
  root.dataset.theme = theme;
  if (a.theme === 'onyx') root.dataset.palette = 'onyx';
  else delete root.dataset.palette;
  root.dataset.density = a.density;
  root.dataset.backdrop = a.backdrop;
  root.style.colorScheme = theme;
  root.style.setProperty('--accent', a.accent);
  root.style.setProperty('--accent-strong', a.accent);
  root.style.setProperty('--accent-2', mix(a.accent, 255, 0.35));
  root.style.setProperty('--accent-soft', `rgba(${hexToRgb(a.accent).join(', ')}, 0.18)`);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0c130f' : '#f6f1e7');
}
