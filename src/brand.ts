import type { AboutInfo } from '../shared/types';

/** Fallback branding shown before /api/about resolves (and if the server is offline). */
export const BRAND_FALLBACK: AboutInfo = {
  appName: 'AI Agent Studio',
  version: '1.0.0',
  developer: 'Yassin Hany',
  developerUrl: '',
  year: 2026,
  copyright: '© 2026 Yassin Hany. All rights reserved.',
  license: 'Proprietary — original code and design. Third-party components keep their own licenses.',
  description:
    'Local-first, mobile-first AI agent studio with multi-provider chat, progressive skills, token optimization, Live Screen, an AI Game Arena, Screen Pilot and an Application Reverse-Engineering Lab.',
  stack: ['React 18', 'TypeScript', 'Vite', 'Node.js 22', 'Express', 'SQLite', 'Three.js', 'PWA'],
  credits: [
    { name: 'React', note: 'MIT License', url: 'https://react.dev' },
    { name: 'Three.js', note: 'MIT License', url: 'https://threejs.org' },
    { name: 'Express', note: 'MIT License', url: 'https://expressjs.com' },
    { name: 'Vite', note: 'MIT License', url: 'https://vite.dev' },
    { name: 'web-design-engineer', note: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills' },
    { name: 'web-design', note: 'xiaopu-ai/web-design', url: 'https://github.com/xiaopu-ai/web-design' },
    { name: 'refactoring-ui', note: 'edisonmbli/refactoring-ui-skill', url: 'https://github.com/edisonmbli/refactoring-ui-skill' },
    { name: 'frontend-design', note: 'anthropics/skills', url: 'https://github.com/anthropics/skills' },
    { name: 'Space Grotesk · Manrope · Cairo', note: 'SIL Open Font License 1.1', url: 'https://fontsource.org' },
  ],
};

export function monogramOf(name: string): string {
  const clean = String(name || 'M').trim();
  if (!clean) return 'M';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}
