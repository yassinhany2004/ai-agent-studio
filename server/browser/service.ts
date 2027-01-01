/**
 * The agent's hands on a real browser.
 *
 * The Render instance cannot host Chromium, so the page lives on the existing
 * hosted browser provider (Steel by default, via ScreenService) and this service
 * drives it over CDP. One browser per chat session, opened on the first
 * browser_* call and closed explicitly or after the idle timeout.
 *
 * Everything here returns plain data: title, text, url, a screenshot path. Tools
 * turn that into output; approvals are the runner's job, not this service's.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient } from '../screen/cdp';
import type { ScreenService } from '../screen/service';

export interface BrowserTarget {
  url: string;
  title: string;
}

interface LiveBrowser {
  sessionId: string;
  ownerId: string;
  cdp: CdpClient;
  createdAt: number;
  lastUsedAt: number;
  shots: number;
  url: string;
  title: string;
}

/** The Screen panel and the browser tools must share ONE provider session per
 *  chat, or the free plan's 3 slots get eaten by the same conversation. Both
 *  sides address it by this key. */
export function screenKey(sessionId: string): string {
  return `chat:${sessionId}`;
}

const NAV_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 20_000;
const IDLE_CLOSE_MS = 8 * 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function evalExpr(cdp: CdpClient, expression: string): Promise<any> {
  return cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
}

export class BrowserService {
  private live = new Map<string, LiveBrowser>();

  constructor(private deps: { screen: ScreenService; dataDir: string; emit?: (sessionId: string, type: string, data: Record<string, any>) => void }) {}

  private notify(sessionId: string, type: string, data: Record<string, any>): void {
    try {
      this.deps.emit?.(sessionId, type, data);
    } catch {
      /* a dead bus must never fail a tool call */
    }
  }

  /** What the Screen panel needs to know about this chat's browser. */
  info(sessionId: string): { open: boolean; url: string; title: string } {
    const entry = this.live.get(sessionId);
    return entry ? { open: true, url: entry.url, title: entry.title } : { open: false, url: '', title: '' };
  }

  /** The live CDP client, for the panel's take-over input. */
  client(sessionId: string): CdpClient | null {
    return this.live.get(sessionId)?.cdp ?? null;
  }

  /** True when a browser provider key exists at all. */
  available(): boolean {
    return this.deps.screen.status().enabled;
  }

  private async ensure(sessionId: string, ownerId: string | null): Promise<LiveBrowser> {
    const existing = this.live.get(sessionId);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (!this.available()) {
      throw new Error('No browser provider is configured on this server (STEEL_API_KEY is missing).');
    }
    const screen = await withTimeout(
      this.deps.screen.open(ownerId || 'shared', screenKey(sessionId)),
      45_000,
      'The browser provider took too long to start a session.',
    );
    const cdp = await CdpClient.connect(screen.cdpUrl, 20_000);
    await cdp.attachToPage();
    await cdp.send('Page.enable').catch(() => undefined);
    await cdp.send('Runtime.enable').catch(() => undefined);
    const entry: LiveBrowser = {
      sessionId,
      ownerId: ownerId || 'shared',
      cdp,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      shots: 0,
      url: '',
      title: '',
    };
    this.live.set(sessionId, entry);
    return entry;
  }

  private async waitForLoad(cdp: CdpClient, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await evalExpr(cdp, 'document.readyState');
        const state = res?.result?.value;
        if (state === 'complete' || state === 'interactive') return;
      } catch {
        /* page may be mid-navigation */
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  async open(sessionId: string, ownerId: string | null, url: string): Promise<BrowserTarget & { text: string }> {
    const target = String(url || '').trim();
    if (!target) throw new Error('browser_open needs a url.');
    const full = /^https?:\/\//i.test(target) ? target : `https://${target}`;
    const browser = await this.ensure(sessionId, ownerId);
    await withTimeout(browser.cdp.send('Page.navigate', { url: full }), NAV_TIMEOUT_MS, `The page did not start loading within ${NAV_TIMEOUT_MS / 1000}s.`);
    await this.waitForLoad(browser.cdp);
    const title = await evalExpr(browser.cdp, 'document.title').then((r) => String(r?.result?.value ?? '')).catch(() => '');
    const currentUrl = (await this.currentUrl(sessionId, ownerId).catch(() => '')) || full;
    browser.url = currentUrl;
    browser.title = title || currentUrl;
    // Tell the UI a page is live so the Screen panel can attach by itself.
    this.notify(sessionId, 'browser_active', { url: browser.url, title: browser.title });
    const text = await this.read(sessionId, ownerId, 4000).catch(() => '');
    return { url: currentUrl, title: browser.title, text };
  }

  /**
   * Put a cookie in this chat's browser before the next navigation. The value
   * is passed straight to CDP and never returned, logged or shown to the model:
   * the caller (the product's own self tools) mints it server-side for the
   * agent's own account.
   */
  async signInWithCookie(
    sessionId: string,
    ownerId: string | null,
    cookie: { name: string; value: string; domain: string; path?: string; httpOnly?: boolean; secure?: boolean; sameSite?: string; expires?: number },
  ): Promise<boolean> {
    const browser = await this.ensure(sessionId, ownerId);
    await browser.cdp.send('Network.enable').catch(() => undefined);
    const res = await withTimeout(
      browser.cdp.send('Network.setCookie', {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        httpOnly: cookie.httpOnly !== false,
        secure: cookie.secure !== false,
        sameSite: cookie.sameSite || 'Strict',
        ...(cookie.expires ? { expires: cookie.expires } : {}),
      }),
      CALL_TIMEOUT_MS,
      'Setting the session cookie timed out.',
    );
    return !!(res as { success?: boolean })?.success;
  }

  /** Run an expression in the page and return its value, for checks like /api/auth/status. */
  async evaluate(sessionId: string, ownerId: string | null, expression: string): Promise<any> {
    const browser = await this.ensure(sessionId, ownerId);
    const res = await withTimeout(evalExpr(browser.cdp, expression), CALL_TIMEOUT_MS, 'Evaluating in the page timed out.');
    return res?.result?.value ?? null;
  }

  async read(sessionId: string, ownerId: string | null, limit = 8000): Promise<string> {
    const browser = await this.ensure(sessionId, ownerId);
    const res = await withTimeout(
      evalExpr(browser.cdp, 'document.body ? document.body.innerText : ""'),
      CALL_TIMEOUT_MS,
      'Reading the page timed out.',
    );
    const text = String(res?.result?.value ?? '').replace(/\n{3,}/g, '\n\n').trim();
    return text.length > limit ? `${text.slice(0, limit)}\n… (page text truncated at ${limit} characters)` : text;
  }

  async currentUrl(sessionId: string, ownerId: string | null): Promise<string> {
    const browser = await this.ensure(sessionId, ownerId);
    const res = await evalExpr(browser.cdp, 'location.href').catch(() => null);
    return String(res?.result?.value ?? '');
  }

  async screenshot(sessionId: string, ownerId: string | null): Promise<{ file: string; url: string; bytes: number }> {
    const browser = await this.ensure(sessionId, ownerId);
    const res = await withTimeout(
      browser.cdp.send('Page.captureScreenshot', { format: 'png' }),
      CALL_TIMEOUT_MS,
      'The screenshot timed out.',
    );
    const base64 = String(res?.data ?? '');
    if (!base64) throw new Error('The browser returned an empty screenshot.');
    const dir = path.join(this.deps.dataDir, 'browser-shots');
    fs.mkdirSync(dir, { recursive: true });
    browser.shots += 1;
    const name = `${sessionId}-${Date.now()}.png`;
    const file = path.join(dir, name);
    const bytes = Buffer.from(base64, 'base64');
    fs.writeFileSync(file, bytes);
    return { file, url: `/api/browser/shots/${encodeURIComponent(name)}`, bytes: bytes.length };
  }

  async click(sessionId: string, ownerId: string | null, target: { selector?: string; text?: string }): Promise<string> {
    const browser = await this.ensure(sessionId, ownerId);
    const selector = String(target.selector || '').trim();
    const text = String(target.text || '').trim();
    if (!selector && !text) throw new Error('browser_click needs a selector or a text to look for.');
    const script = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return { ok:false, reason:'selector not found' }; el.scrollIntoView({block:'center'}); el.click(); return { ok:true, what: (el.innerText||el.value||el.tagName||'').slice(0,120) }; })()`
      : `(() => { const wanted = ${JSON.stringify(text.toLowerCase())};
           const nodes = Array.from(document.querySelectorAll('a,button,[role=button],input[type=submit],summary,li,span,div'));
           const hit = nodes.find(n => (n.innerText||n.value||'').trim().toLowerCase() === wanted)
             || nodes.find(n => ((n.innerText||n.value||'').trim().toLowerCase().includes(wanted)) && n.offsetParent !== null);
           if (!hit) return { ok:false, reason:'no element with that text' };
           hit.scrollIntoView({block:'center'}); hit.click();
           return { ok:true, what: (hit.innerText||hit.value||hit.tagName||'').slice(0,120) }; })()`;
    const res = await withTimeout(evalExpr(browser.cdp, script), CALL_TIMEOUT_MS, 'The click timed out.');
    const value = res?.result?.value || {};
    if (!value.ok) throw new Error(`Could not click: ${value.reason || 'unknown reason'}.`);
    await this.waitForLoad(browser.cdp, 8000);
    return String(value.what || 'element');
  }

  async type(
    sessionId: string,
    ownerId: string | null,
    input: { selector: string; text: string; submit?: boolean },
  ): Promise<string> {
    const browser = await this.ensure(sessionId, ownerId);
    const selector = String(input.selector || '').trim();
    if (!selector) throw new Error('browser_type needs a selector.');
    const text = String(input.text ?? '');
    const script = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { ok:false, reason:'selector not found' };
      el.scrollIntoView({block:'center'});
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${JSON.stringify(text)}); else el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok:true, value: el.value };
    })()`;
    const res = await withTimeout(evalExpr(browser.cdp, script), CALL_TIMEOUT_MS, 'Typing timed out.');
    const value = res?.result?.value || {};
    if (!value.ok) throw new Error(`Could not type: ${value.reason || 'unknown reason'}.`);
    if (input.submit) {
      const submitScript = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const form = el && el.form;
        if (form) { if (form.requestSubmit) form.requestSubmit(); else form.submit(); return { ok:true, how:'form' }; }
        el && el.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', code:'Enter', keyCode:13, which:13, bubbles:true }));
        return { ok:true, how:'enter' };
      })()`;
      await withTimeout(evalExpr(browser.cdp, submitScript), CALL_TIMEOUT_MS, 'Submitting timed out.');
      await this.waitForLoad(browser.cdp, 10_000);
    }
    return String(value.value ?? text);
  }

  async close(sessionId: string): Promise<boolean> {
    const entry = this.live.get(sessionId);
    if (!entry) return false;
    this.live.delete(sessionId);
    try {
      entry.cdp.close();
    } catch {
      /* already gone */
    }
    try {
      await this.deps.screen.close(screenKey(sessionId));
    } catch {
      /* the provider reaps it on its own timeout */
    }
    this.notify(sessionId, 'browser_closed', {});
    return true;
  }

  /** Close browsers nobody touched for a while, and anything past the provider cap. */
  sweep(): void {
    const now = Date.now();
    for (const [sessionId, entry] of this.live) {
      if (now - entry.lastUsedAt > IDLE_CLOSE_MS) void this.close(sessionId);
    }
  }

  activeCount(): number {
    return this.live.size;
  }
}
