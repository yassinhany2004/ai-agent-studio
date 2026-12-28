import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StudioDB } from '../server/db';

export function makeTmpDir(prefix = 'aias-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

export async function waitFor<T>(
  fn: () => T | Promise<T>,
  opts: { timeout?: number; interval?: number; label?: string } = {},
): Promise<NonNullable<T>> {
  const timeout = opts.timeout ?? 8000;
  const interval = opts.interval ?? 25;
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value as NonNullable<T>;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`waitFor timed out${opts.label ? ` (${opts.label})` : ''}${lastErr ? `: ${String((lastErr as Error)?.message || lastErr)}` : ''}`);
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Starts a local HTTP server that records every request. No external network is used. */
export async function startMock(
  handler: (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>,
): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: any = null;
      try {
        json = body ? JSON.parse(body) : null;
      } catch {
        json = null;
      }
      const record: RecordedRequest = {
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        body,
        json,
      };
      requests.push(record);
      Promise.resolve(handler(record, res)).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err?.message || err) } }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('mock server failed to bind');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export function sseWrite(res: http.ServerResponse, payload: unknown, event?: string): void {
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
}

export function sseHeaders(res: http.ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();
}

/** Reads an SSE response body into parsed JSON data frames (stops at `limit`). */
export async function readSse(
  res: Response,
  opts: { limit?: number; until?: (event: any) => boolean; timeoutMs?: number } = {},
): Promise<any[]> {
  const events: any[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  while (true) {
    if (Date.now() > deadline) throw new Error('readSse timed out');
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), Math.max(0, deadline - Date.now())),
      ),
    ]);
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          const parsed = JSON.parse(line.slice(6));
          events.push(parsed);
          if (opts.until?.(parsed)) return events;
          if (opts.limit && events.length >= opts.limit) return events;
        } catch {
          /* ignore malformed frame */
        }
      }
    }
  }
  return events;
}

/** Minimal OpenAI-compatible SSE stream for a plain text answer. */
export function openAiTextStream(res: http.ServerResponse, text: string, usage = { prompt_tokens: 11, completion_tokens: 7 }): void {
  sseHeaders(res);
  sseWrite(res, {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  const mid = Math.max(1, Math.floor(text.length / 2));
  sseWrite(res, { choices: [{ index: 0, delta: { content: text.slice(0, mid) }, finish_reason: null }] });
  sseWrite(res, { choices: [{ index: 0, delta: { content: text.slice(mid) }, finish_reason: null }] });
  sseWrite(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
  sseWrite(res, '[DONE]');
  res.end();
}

/** Minimal OpenAI-compatible SSE stream that emits a single tool call. */
export function openAiToolCallStream(
  res: http.ServerResponse,
  call: { id: string; name: string; arguments: Record<string, any> },
  usage = { prompt_tokens: 20, completion_tokens: 9 },
): void {
  sseHeaders(res);
  const args = JSON.stringify(call.arguments);
  sseWrite(res, {
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }],
        },
        finish_reason: null,
      },
    ],
  });
  const mid = Math.max(1, Math.floor(args.length / 2));
  sseWrite(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, mid) } }] }, finish_reason: null }],
  });
  sseWrite(res, {
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(mid) } }] }, finish_reason: null }],
  });
  sseWrite(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage });
  sseWrite(res, '[DONE]');
  res.end();
}

/**
 * Opens a studio store for a test. Without DATABASE_URL it is a throwaway
 * SQLite file; with one, every store gets its own Postgres schema so test files
 * can run in parallel against a shared database.
 */
export async function openTestDb(dataDir: string): Promise<StudioDB> {
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) return StudioDB.open(dataDir);
  const schema = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return StudioDB.open(dataDir, { databaseUrl, schema, dropSchema: true });
}
