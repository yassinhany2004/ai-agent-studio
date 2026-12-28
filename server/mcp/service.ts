/**
 * MCP (Model Context Protocol) support.
 *
 * A server is a config entry - a name plus either a streamable-HTTP URL or a
 * stdio command. The service connects on demand, caches the tool inventory in
 * the row, and hands the agent one AgentTool per remote tool so an external
 * MCP server becomes just another tool the model can call.
 */
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { StudioDB } from '../db';
import { badRequest, notFound } from '../errors';
import type { AgentTool } from '../tools/types';

export interface McpServerRow {
  id: string;
  owner_id: string | null;
  name: string;
  transport: 'http' | 'stdio';
  url: string;
  command: string;
  args_json: string;
  env_json: string;
  enabled: number;
  tools_json: string;
  last_sync_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
}

export interface McpServerPublic {
  id: string;
  name: string;
  transport: 'http' | 'stdio';
  url: string;
  command: string;
  enabled: boolean;
  tools: McpToolInfo[];
  lastSyncAt: number | null;
  lastError: string | null;
  connected: boolean;
}

const CALL_TIMEOUT_MS = 25_000;

function slug(raw: string): string {
  return String(raw || 'server')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'server';
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    const v = JSON.parse(raw || '');
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export function toMcpPublic(row: McpServerRow, connected: boolean): McpServerPublic {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    url: row.url,
    command: row.command,
    enabled: !!row.enabled,
    tools: parseJson<McpToolInfo[]>(row.tools_json, []),
    lastSyncAt: row.last_sync_at,
    lastError: row.last_error,
    connected,
  };
}

export class McpService {
  private readonly db: StudioDB;
  private readonly clients = new Map<string, Client>();

  constructor(db: StudioDB) {
    this.db = db;
  }

  async list(ownerId?: string | null): Promise<McpServerPublic[]> {
    const rows = (ownerId
      ? await this.db.sql.prepare('SELECT * FROM mcp_servers WHERE owner_id = ? OR owner_id IS NULL ORDER BY created_at ASC').all(ownerId)
      : await this.db.sql.prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC').all()) as unknown as McpServerRow[];
    return rows.map((r) => toMcpPublic(r, this.clients.has(r.id)));
  }

  async get(id: string): Promise<McpServerRow> {
    const row = (await this.db.sql.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id)) as unknown as McpServerRow | undefined;
    if (!row) throw notFound('MCP server not found.', 'MCP_NOT_FOUND', 'سيرفر MCP غير موجود.');
    return row;
  }

  async create(input: {
    name: string;
    transport: 'http' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    ownerId?: string | null;
  }): Promise<McpServerPublic> {
    const name = String(input.name || '').trim();
    if (!name) throw badRequest('Server name is required.', 'NAME_REQUIRED', 'اسم السيرفر مطلوب.');
    const transport = input.transport === 'stdio' ? 'stdio' : 'http';
    const url = String(input.url || '').trim();
    const command = String(input.command || '').trim();
    if (transport === 'http' && !/^https?:\/\//.test(url)) {
      throw badRequest('Server URL must start with http:// or https://.', 'INVALID_URL', 'رابط السيرفر يجب أن يبدأ بـ http أو https.');
    }
    if (transport === 'stdio' && !command) {
      throw badRequest('A stdio server needs a command.', 'COMMAND_REQUIRED', 'سيرفر stdio يحتاج أمر تشغيل.');
    }
    const now = Date.now();
    const id = `mcp_${crypto.randomBytes(8).toString('hex')}`;
    await this.db.sql
      .prepare(
        `INSERT INTO mcp_servers (id, owner_id, name, transport, url, command, args_json, env_json, enabled, tools_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, '[]', ?, ?)`,
      )
      .run(id, input.ownerId || null, name, transport, url, command, JSON.stringify(input.args || []), JSON.stringify(input.env || {}), now, now);
    return toMcpPublic(await this.get(id), false);
  }

  async update(id: string, patch: Partial<{ name: string; url: string; command: string; enabled: boolean; args: string[]; env: Record<string, string> }>): Promise<McpServerPublic> {
    const row = await this.get(id);
    const next = {
      name: patch.name !== undefined ? String(patch.name).trim() || row.name : row.name,
      url: patch.url !== undefined ? String(patch.url).trim() : row.url,
      command: patch.command !== undefined ? String(patch.command).trim() : row.command,
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
      args_json: patch.args !== undefined ? JSON.stringify(patch.args) : row.args_json,
      env_json: patch.env !== undefined ? JSON.stringify(patch.env) : row.env_json,
    };
    await this.db.sql
      .prepare('UPDATE mcp_servers SET name = ?, url = ?, command = ?, enabled = ?, args_json = ?, env_json = ?, updated_at = ? WHERE id = ?')
      .run(next.name, next.url, next.command, next.enabled, next.args_json, next.env_json, Date.now(), id);
    if (!next.enabled) await this.disconnect(id);
    return toMcpPublic(await this.get(id), this.clients.has(id));
  }

  async remove(id: string): Promise<void> {
    await this.disconnect(id);
    await this.db.sql.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  }

  async disconnect(id: string): Promise<void> {
    const client = this.clients.get(id);
    this.clients.delete(id);
    if (client) {
      try {
        await client.close();
      } catch {
        /* the transport is going away anyway */
      }
    }
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.clients.keys()]) await this.disconnect(id);
  }

  private async connect(row: McpServerRow): Promise<Client> {
    const existing = this.clients.get(row.id);
    if (existing) return existing;
    const client = new Client({ name: 'ai-agent-studio', version: '1.0.0' }, { capabilities: {} });
    if (row.transport === 'stdio') {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
      Object.assign(env, parseJson<Record<string, string>>(row.env_json, {}));
      const transport = new StdioClientTransport({
        command: row.command,
        args: parseJson<string[]>(row.args_json, []),
        env,
      });
      await withTimeout(client.connect(transport), CALL_TIMEOUT_MS, 'MCP stdio connect');
    } else {
      const transport = new StreamableHTTPClientTransport(new URL(row.url));
      await withTimeout(client.connect(transport), CALL_TIMEOUT_MS, 'MCP http connect');
    }
    this.clients.set(row.id, client);
    return client;
  }

  /** Connect, list the server's tools, cache them on the row. */
  async sync(id: string): Promise<McpServerPublic> {
    const row = await this.get(id);
    try {
      const client = await this.connect(row);
      const listed = await withTimeout(client.listTools(), CALL_TIMEOUT_MS, 'MCP tools/list');
      const tools: McpToolInfo[] = (listed.tools || []).map((t: any) => ({
        name: String(t.name || ''),
        description: String(t.description || ''),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      }));
      await this.db.sql
        .prepare('UPDATE mcp_servers SET tools_json = ?, last_sync_at = ?, last_error = NULL, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(tools), Date.now(), Date.now(), id);
      return toMcpPublic(await this.get(id), true);
    } catch (err) {
      const message = (err as Error).message || 'MCP sync failed.';
      await this.db.sql.prepare('UPDATE mcp_servers SET last_error = ?, updated_at = ? WHERE id = ?').run(message.slice(0, 500), Date.now(), id);
      await this.disconnect(id);
      throw badRequest(`MCP server did not answer: ${message}`, 'MCP_SYNC_FAILED', `سيرفر MCP لم يستجب: ${message}`);
    }
  }

  /** Call one tool on one server and return its text output. */
  async callTool(id: string, toolName: string, args: Record<string, any>): Promise<{ output: string; isError: boolean }> {
    const row = await this.get(id);
    const client = await this.connect(row);
    const result: any = await withTimeout(client.callTool({ name: toolName, arguments: args || {} }), CALL_TIMEOUT_MS, 'MCP tools/call');
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
      .map((p: any) => {
        if (p?.type === 'text') return String(p.text ?? '');
        if (p?.type === 'resource' && p.resource?.text) return String(p.resource.text);
        return `[${p?.type || 'content'}]`;
      })
      .filter(Boolean)
      .join('\n');
    return { output: text || JSON.stringify(result?.structuredContent ?? result ?? {}), isError: !!result?.isError };
  }

  /** Every enabled server's tools as AgentTools, for one owner. */
  async toolsForOwner(ownerId?: string | null): Promise<AgentTool[]> {
    const rows = (ownerId
      ? await this.db.sql.prepare('SELECT * FROM mcp_servers WHERE enabled = 1 AND (owner_id = ? OR owner_id IS NULL) ORDER BY created_at ASC').all(ownerId)
      : await this.db.sql.prepare('SELECT * FROM mcp_servers WHERE enabled = 1 ORDER BY created_at ASC').all()) as unknown as McpServerRow[];
    const tools: AgentTool[] = [];
    for (const row of rows) {
      const cached = parseJson<McpToolInfo[]>(row.tools_json, []);
      let inventory = cached;
      if (!inventory.length) {
        try {
          inventory = parseJson<McpToolInfo[]>((await this.sync(row.id), (await this.get(row.id)).tools_json), []);
        } catch {
          continue; // a server that will not answer contributes no tools, and says so on its row
        }
      }
      for (const tool of inventory) tools.push(this.wrap(row, tool));
    }
    return tools;
  }

  private wrap(row: McpServerRow, tool: McpToolInfo): AgentTool {
    const serverSlug = slug(row.name);
    return {
      name: `mcp__${serverSlug}__${slug(tool.name)}`.slice(0, 64),
      description: `[MCP · ${row.name}] ${tool.description || tool.name}`,
      parameters: tool.inputSchema || { type: 'object', properties: {} },
      kind: 'network',
      modes: ['plan', 'build'],
      preview: async (args: Record<string, any>) => ({
        title: `${row.name} · ${tool.name}`,
        summary: `Call the MCP tool ${tool.name} on ${row.name}.`,
        details: JSON.stringify(args ?? {}, null, 2).slice(0, 2000),
        kind: 'network' as const,
      }),
      execute: async (args: Record<string, any>) => {
        const res = await this.callTool(row.id, tool.name, args || {});
        return { output: res.isError ? `MCP tool reported an error:\n${res.output}` : res.output };
      },
    };
  }
}
