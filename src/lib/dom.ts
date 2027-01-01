export type Theme = 'dark' | 'light';
type Lang = 'en' | 'ar';

export function detectInitialTheme(): Theme {
  try {
    const saved = localStorage.getItem('aias.theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* ignore */
  }
  return 'dark';
}

export function applyThemeToDocument(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  // Same warm pair the appearance layer uses: a cool browser chrome bar on a
  // paper page was the last navy left in the shell.
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0c130f' : '#f6f1e7');
}

/**
 * The language the studio renders with before it has a session.
 *
 * The dictionaries default to English, so the document direction has to default
 * to English too: the sign-in screen renders long before the account's saved
 * language arrives from the server, and it must not come out right-to-left with
 * English copy in it.
 */
export function detectInitialLang(): Lang {
  try {
    const saved = localStorage.getItem('aias.lang');
    if (saved === 'ar' || saved === 'en') return saved;
  } catch {
    /* ignore */
  }
  // Nothing stored yet (a first visit, or a cleared profile): the studio is
  // Arabic-first for the person who reads Arabic, so the browser decides which
  // language the sign-in screen comes up in. The account's own language takes
  // over the moment the boot payload arrives.
  try {
    const preferred = (navigator.languages && navigator.languages[0]) || navigator.language || '';
    if (preferred.toLowerCase().startsWith('ar')) return 'ar';
  } catch {
    /* ignore */
  }
  return 'en';
}

export function applyLangToDocument(lang: Lang): void {
  const root = document.documentElement;
  root.lang = lang;
  root.dir = lang === 'ar' ? 'rtl' : 'ltr';
}
