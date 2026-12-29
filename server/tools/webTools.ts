import dns from 'node:dns/promises';
import net from 'node:net';
import { ToolError, type AgentTool } from './types';

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIp(mapped);
  }
  return false;
}

export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError('Invalid URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new ToolError('Only http:// and https:// URLs are allowed.');
  if (url.username || url.password) throw new ToolError('URLs with embedded credentials are not allowed.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === 'metadata.google.internal') {
    throw new ToolError('Requests to local or internal hosts are blocked by the web_fetch security policy.');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new ToolError('Requests to private or loopback IP addresses are blocked.');
    return url;
  }
  try {
    const records = await Promise.race([
      dns.lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS lookup timed out')), 4000)),
    ]);
    if (records.some((r) => isPrivateIp(r.address))) {
      throw new ToolError('The hostname resolves to a private or loopback address; request blocked.');
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`Could not resolve hostname "${host}": ${(err as Error).message}`);
  }
  return url;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const code = parseInt(d, 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    });
}

export function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';
  let text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|canvas)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|br|pre|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');
  text = decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, i, arr) => line.length > 0 || (i > 0 && arr[i - 1].length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

async function readBodyCapped(res: Response, maxBytes = 600 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (total >= maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
    }
    out += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return out;
}

export const webFetchTool: AgentTool = {
  name: 'web_fetch',
  description:
    'Fetch one public http(s) URL and return its readable text (HTML stripped). Blocks localhost, private networks and metadata endpoints. Read-only and cheap: use it when you only need the words on a page. When the page needs clicking, typing, a login or a screenshot, use browser_open instead.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Public http(s) URL to fetch.' },
      max_chars: { type: 'integer', description: 'Maximum characters of extracted text to return (1000-30000, default 12000).' },
    },
    required: ['url'],
  },
  kind: 'network',
  modes: ['plan', 'build'],
  async preview(args) {
    return { title: 'Fetch URL', summary: `Fetch and extract text from ${args?.url || ''}` };
  },
  async execute(args, ctx) {
    const raw = typeof args?.url === 'string' ? args.url.trim() : '';
    const url = await assertPublicHttpUrl(raw);
    const maxChars = Math.min(30_000, Math.max(1000, Number(args?.max_chars) || 12000));
    const signals = [AbortSignal.timeout(25_000)];
    if (ctx.signal) signals.push(ctx.signal);
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent': 'AI-Agent-Studio/1.0 (local research assistant)',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
        },
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (ctx.signal.aborted) throw new ToolError('Request aborted.');
      throw new ToolError(`Fetch failed: ${(err as Error).message}`);
    }
    // Validate the final URL after redirects too.
    try {
      const finalUrl = new URL(res.url);
      const host = finalUrl.hostname.replace(/^\[|\]$/g, '');
      if (finalUrl.protocol !== 'http:' && finalUrl.protocol !== 'https:') throw new Error('bad protocol');
      if (net.isIP(host) ? isPrivateIp(host) : host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) {
        throw new ToolError('Redirected to a private or local address; request blocked.');
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
    }
    if (!res.ok) throw new ToolError(`HTTP ${res.status} ${res.statusText} while fetching ${url.toString()}`);
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!/text\/|json|xml|javascript|html/.test(contentType) && contentType) {
      throw new ToolError(`Unsupported content type "${contentType}". Only text/HTML/JSON responses are supported.`);
    }
    const body = await readBodyCapped(res);
    let title = '';
    let text = body;
    if (contentType.includes('html') || /<html[\s>]/i.test(body.slice(0, 1000))) {
      const converted = htmlToText(body);
      title = converted.title;
      text = converted.text;
    } else if (contentType.includes('json')) {
      try {
        text = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        /* keep raw */
      }
    }
    let truncated = false;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    const header = [`URL: ${url.toString()}`, res.url !== url.toString() ? `Final URL: ${res.url}` : '', title ? `Title: ${title}` : '']
      .filter(Boolean)
      .join('\n');
    return { output: `${header}\n\n${text}${truncated ? `\n\n… [content truncated to ${maxChars} chars]` : ''}` };
  },
};

export const webSearchTool: AgentTool = {
  name: 'web_search',
  description:
    'Search the web using Tavily (needs a Tavily key in Settings). Returns titles, URLs and snippets. Read-only. Use it to find the URL, then web_fetch for the text or browser_open when you need to interact with the page.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query.' },
      max_results: { type: 'integer', description: 'Number of results (1-10, default 5).' },
    },
    required: ['query'],
  },
  kind: 'network',
  modes: ['plan', 'build'],
  async preview(args) {
    return { title: 'Web search', summary: `Search the web for "${args?.query || ''}"` };
  },
  async execute(args, ctx) {
    const query = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!query) throw new ToolError('query is required.');
    const key = ctx.webSearchKey || process.env.TAVILY_API_KEY || '';
    if (!key) {
      throw new ToolError('Web search is not configured. Add a Tavily API key in Settings > General & Tools, or use web_fetch with a known URL.');
    }
    const maxResults = Math.min(10, Math.max(1, Number(args?.max_results) || 5));
    let res: Response;
    try {
      res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: key, query, max_results: maxResults, search_depth: 'basic', include_answer: false }),
        signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
      });
    } catch (err) {
      if (ctx.signal.aborted) throw new ToolError('Search aborted.');
      throw new ToolError(`Web search failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new ToolError('Tavily rejected the API key (HTTP 401/403). Check the key in Settings.');
      if (res.status === 429) throw new ToolError('Tavily rate limit exceeded (HTTP 429). Try again later.');
      throw new ToolError(`Web search failed with HTTP ${res.status}.`);
    }
    const json: any = await res.json().catch(() => null);
    const results = Array.isArray(json?.results) ? json.results : [];
    if (!results.length) return { output: `No search results for "${query}".` };
    const lines = results.slice(0, maxResults).map((r: any, i: number) => {
      const snippet = String(r.content || '').replace(/\s+/g, ' ').slice(0, 500);
      return `${i + 1}. ${r.title || '(untitled)'}\n   ${r.url || ''}\n   ${snippet}`;
    });
    return { output: `Search results for "${query}":\n\n${lines.join('\n\n')}` };
  },
};
