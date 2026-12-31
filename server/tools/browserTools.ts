/**
 * Browser tools: the agent's hands on a real page.
 *
 * Read-only actions (open, read, screenshot) are `read` tools so plan mode can
 * look at a site. Anything that acts on the page (click, type, submit) is a
 * `write` tool and always asks for approval, because a click can spend money or
 * post something as the user.
 *
 * Every call has a timeout inside BrowserService and surfaces its error text to
 * the model, so a broken selector becomes a readable message rather than a hang.
 */
import { toolImage, type AgentTool, type ToolRuntime } from './types';
import type { BrowserService } from '../browser/service';
import fs from 'node:fs';

function need(ctx: ToolRuntime): BrowserService {
  const svc = (ctx as any).browser as BrowserService | undefined;
  if (!svc) throw new Error('The browser is not available on this server.');
  return svc;
}

function str(args: Record<string, any>, key: string, fallback = ''): string {
  const v = args?.[key];
  return typeof v === 'string' ? v : v === undefined || v === null ? fallback : String(v);
}

export function createBrowserTools(browser: BrowserService): AgentTool[] {
  const open: AgentTool = {
    name: 'browser_open',
    description:
      'Open a real web page in the hosted browser and return its title, URL and visible text. Use this before browser_read/browser_click when you need a site the user can see. Read-only: it does not type, submit or buy anything.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL to open, e.g. https://example.com/page.' },
      },
      required: ['url'],
    },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async (args) => ({
      title: 'Open page',
      summary: String(args?.url ?? '').slice(0, 200),
      kind: 'network' as const,
    }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const result = await svc.open(ctx.sessionId, ctx.ownerId ?? null, str(args, 'url'));
      return {
        output: `Opened ${result.url}\nTitle: ${result.title}\n\n${result.text || '(the page has no visible text)'}`,
        data: { url: result.url, title: result.title },
      };
    },
  };

  const read: AgentTool = {
    name: 'browser_read',
    description:
      'Read the visible text of the page currently open in the agent browser. Read-only. Use it after browser_open, or after a click changed the page.',
    parameters: {
      type: 'object',
      properties: {
        max_chars: { type: 'number', description: 'How much text to return (default 8000, max 20000).' },
      },
    },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Read page', summary: 'Read the current page text', kind: 'network' as const }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const limit = Math.min(20_000, Math.max(500, Number(args?.max_chars) || 8000));
      const text = await svc.read(ctx.sessionId, ctx.ownerId ?? null, limit);
      const url = await svc.currentUrl(ctx.sessionId, ctx.ownerId ?? null).catch(() => '');
      return { output: `Page: ${url}\n\n${text || '(no visible text)'}`, data: { url } };
    },
  };

  const screenshot: AgentTool = {
    name: 'browser_screenshot',
    description:
      'Take a PNG screenshot of the page currently open in the agent browser and return it as a picture you can see, plus a link to it. Read-only. Use it to check what the page really shows before you click or type.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Screenshot page', summary: 'Capture the current page', kind: 'network' as const }),
    execute: async (_args, ctx) => {
      const svc = need(ctx);
      const shot = await svc.screenshot(ctx.sessionId, ctx.ownerId ?? null);
      // The PNG is on disk, so the model gets the page as a picture instead of
      // a link it cannot open. A read failure is not fatal: the link still works.
      let image;
      try {
        image = toolImage(fs.readFileSync(shot.file), 'image/png', 'screenshot of the page in the agent browser', shot.url);
      } catch {
        image = undefined;
      }
      return {
        output: `Screenshot saved (${Math.round(shot.bytes / 1024)} KB): ![screenshot](${shot.url})\nOpen it at ${shot.url}`,
        data: { url: shot.url },
        image,
      };
    },
  };

  const click: AgentTool = {
    name: 'browser_click',
    description:
      'Click an element on the current page, by CSS selector or by its visible text. This acts on a live site, so it always asks the user first. Use browser_read to find the text to click.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector, e.g. button[type=submit] or #login.' },
        text: { type: 'string', description: 'Visible text to click when no selector is known, e.g. "Next".' },
      },
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: 'Click on page',
      summary: str(args, 'selector') || str(args, 'text'),
      kind: 'network' as const,
      alwaysAsk: true,
    }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const what = await svc.click(ctx.sessionId, ctx.ownerId ?? null, { selector: str(args, 'selector'), text: str(args, 'text') });
      const url = await svc.currentUrl(ctx.sessionId, ctx.ownerId ?? null).catch(() => '');
      return { output: `Clicked: ${what}\nNow at ${url}`, data: { url } };
    },
  };

  const type: AgentTool = {
    name: 'browser_type',
    description:
      'Type text into a field on the current page and optionally submit the form. This changes a live site, so it always asks the user first. Never type passwords or card numbers: ask the user to do that themselves.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector of the input or textarea.' },
        text: { type: 'string', description: 'Text to type.' },
        submit: { type: 'boolean', description: 'Submit the form after typing (default false).' },
      },
      required: ['selector', 'text'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: args?.submit ? 'Type and submit' : 'Type on page',
      summary: `${str(args, 'selector')} ← ${str(args, 'text').slice(0, 120)}`,
      kind: 'network' as const,
      alwaysAsk: true,
    }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const value = await svc.type(ctx.sessionId, ctx.ownerId ?? null, {
        selector: str(args, 'selector'),
        text: str(args, 'text'),
        submit: !!args?.submit,
      });
      const url = await svc.currentUrl(ctx.sessionId, ctx.ownerId ?? null).catch(() => '');
      return {
        output: `Typed into ${str(args, 'selector')}: "${value}"${args?.submit ? '\nSubmitted the form.' : ''}\nNow at ${url}`,
        data: { url, value },
      };
    },
  };

  const close: AgentTool = {
    name: 'browser_close',
    description: 'Close the agent browser for this chat and free its slot. Use it when you are done with the page.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Close browser', summary: 'Close the agent browser', kind: 'network' as const }),
    execute: async (_args, ctx) => {
      const svc = need(ctx);
      const closed = await svc.close(ctx.sessionId);
      return { output: closed ? 'Browser closed.' : 'No browser was open for this chat.' };
    },
  };

  return [open, read, click, type, screenshot, close];
}
