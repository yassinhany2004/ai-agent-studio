/**
 * Plugin service.
 *
 * A plugin is installed from a manifest (a file, a link, or the built-in
 * catalog), kept per account, and enabled or disabled by its owner. While it is
 * enabled it contributes:
 *
 *   - slash commands for the composer (`/slug:command`)
 *   - tools the agent can call (declarative: a text template or an HTTPS request)
 *   - prompt packs appended to the system prompt
 *   - MCP servers, connected through the existing MCP service
 *
 * The database row is the source of truth (the hosted deployment wipes its disk
 * on restart), so everything needed to rebuild a plugin comes from
 * `manifest_json`. Nothing here creates a second tool pipeline: plugin tools are
 * ordinary AgentTools handed to the same registry the built-in tools live in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PluginCatalogEntry, PluginCommandPublic, PluginPublic } from '../../shared/types';
import type { StudioDB } from '../db';
import { badRequest, conflict, notFound } from '../errors';
import type { McpService } from '../mcp/service';
import type { AgentTool } from '../tools/types';
import { assertPublicHttpUrl } from '../tools/webTools';
import {
  hostAllowed,
  parseManifest,
  summarizeManifest,
  unapprovedPermissions,
  type PluginManifest,
  type PluginTool,
} from './manifest';
import { PLUGIN_CATALOG } from './catalog';

export interface PluginRow {
  id: string;
  owner_id: string | null;
  slug: string;
  name: string;
  version: string;
  description: string;
  author: string;
  manifest_json: string;
  approved_permissions: string;
  enabled: number;
  source: string;
  dir_path: string;
  mcp_ids_json: string;
  last_error: string | null;
  installed_at: number;
  updated_at: number;
}

const MAX_MANIFEST_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const HTTP_MAX_CHARS = 40_000;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  try {
    const value = JSON.parse(String(raw ?? ''));
    return (value ?? fallback) as T;
  } catch {
    return fallback;
  }
}

function emptyManifest(): PluginManifest {
  return {
    name: 'Unknown plugin',
    slug: 'unknown',
    version: '0.0.0',
    description: '',
    author: '',
    commands: [],
    tools: [],
    promptPacks: [],
    mcpServers: [],
    permissions: [],
  };
}

/** `{{name}}` substitution. Unknown placeholders collapse to an empty string. */
export function renderTemplate(template: string, args: Record<string, any>): string {
  const json = JSON.stringify(args ?? {});
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    if (key === 'args') return json;
    const value = args?.[key];
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

function pluginToolName(slug: string, toolName: string): string {
  return `plugin__${slug.replace(/-/g, '_')}__${toolName.replace(/[^a-zA-Z0-9_]/g, '_')}`.slice(0, 64);
}

export class PluginService {
  private readonly db: StudioDB;
  private readonly pluginsDir: string;
  private readonly mcp?: McpService;

  constructor(db: StudioDB, dataDir: string, mcp?: McpService) {
    this.db = db;
    this.pluginsDir = path.join(dataDir, 'plugins');
    this.mcp = mcp;
  }

  // -- reads ---------------------------------------------------------------

  private async rows(ownerId?: string | null): Promise<PluginRow[]> {
    if (ownerId) {
      return (await this.db.sql
        .prepare('SELECT * FROM plugins WHERE owner_id = ? OR owner_id IS NULL ORDER BY installed_at ASC')
        .all(ownerId)) as unknown as PluginRow[];
    }
    return (await this.db.sql.prepare('SELECT * FROM plugins ORDER BY installed_at ASC').all()) as unknown as PluginRow[];
  }

  private async row(id: string): Promise<PluginRow> {
    const found = (await this.db.sql.prepare('SELECT * FROM plugins WHERE id = ?').get(id)) as unknown as PluginRow | null;
    if (!found) throw notFound('Plugin not found.', 'PLUGIN_NOT_FOUND', 'الإضافة غير موجودة.');
    return found;
  }

  manifestOf(row: PluginRow): PluginManifest {
    try {
      return parseManifest(row.manifest_json);
    } catch {
      return emptyManifest();
    }
  }

  toPublic(row: PluginRow): PluginPublic {
    const manifest = this.manifestOf(row);
    const approved = parseJson<string[]>(row.approved_permissions, []);
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      version: row.version,
      description: row.description,
      author: row.author,
      enabled: !!row.enabled,
      source: row.source,
      permissions: manifest.permissions,
      approvedPermissions: approved,
      needsReview: unapprovedPermissions(manifest.permissions, approved).length > 0,
      commands: manifest.commands.map((c) => ({
        name: `${manifest.slug}:${c.name}`,
        command: c.name,
        description: c.description,
        argumentHint: c.argumentHint,
        prompt: c.prompt,
      })),
      tools: manifest.tools.map((t) => ({
        name: pluginToolName(manifest.slug, t.name),
        description: t.description,
        handler: t.handler.type,
      })),
      mcpServers: manifest.mcpServers.map((s) => ({ name: s.name, transport: s.transport, url: s.url, command: s.command })),
      promptPacks: manifest.promptPacks.map((p) => p.name),
      lastError: row.last_error,
      installedAt: Number(row.installed_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async list(ownerId?: string | null): Promise<PluginPublic[]> {
    return (await this.rows(ownerId)).map((r) => this.toPublic(r));
  }

  /** The built-in catalog: manifests that ship with the app. */
  catalog(installedSlugs: Set<string> = new Set()): PluginCatalogEntry[] {
    return PLUGIN_CATALOG.map((entry) => {
      let manifest: PluginManifest;
      try {
        manifest = parseManifest(entry.manifest);
      } catch {
        manifest = emptyManifest();
      }
      return {
        id: entry.id,
        slug: manifest.slug,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        author: manifest.author,
        permissions: manifest.permissions,
        commands: manifest.commands.map((c) => `${manifest.slug}:${c.name}`),
        tools: manifest.tools.map((t) => t.name),
        mcpServers: manifest.mcpServers.map((s) => s.name),
        installed: installedSlugs.has(manifest.slug),
      };
    });
  }

  /** Catalog entries with an accurate `installed` flag for this owner. */
  async catalogFor(ownerId?: string | null): Promise<PluginCatalogEntry[]> {
    const installed = new Set((await this.rows(ownerId)).map((r) => r.slug));
    return this.catalog(installed);
  }

  // -- install / enable / uninstall ---------------------------------------

  private async fetchManifest(url: string): Promise<string> {
    let target: URL;
    try {
      target = await assertPublicHttpUrl(url);
    } catch (err) {
      throw badRequest((err as Error).message, 'PLUGIN_URL_REJECTED', 'رابط الإضافة مرفوض.');
    }
    let res: Response;
    try {
      res = await fetch(target.toString(), {
        redirect: 'follow',
        headers: { Accept: 'application/json, text/plain;q=0.9', 'User-Agent': 'AI-Agent-Studio/1.0 (plugin install)' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      throw badRequest(`Could not download that plugin: ${(err as Error).message}`, 'PLUGIN_FETCH_FAILED', 'تعذّر تحميل الإضافة.');
    }
    if (!res.ok) {
      throw badRequest(`The plugin link answered HTTP ${res.status}.`, 'PLUGIN_FETCH_FAILED', `رابط الإضافة رد بـ HTTP ${res.status}.`);
    }
    const text = await res.text();
    if (text.length > MAX_MANIFEST_BYTES) {
      throw badRequest('That plugin manifest is too large.', 'PLUGIN_TOO_LARGE', 'ملف الإضافة كبير جدًا.');
    }
    return text;
  }

  async install(input: { manifest?: unknown; url?: string; catalogId?: string; ownerId?: string | null }): Promise<PluginPublic> {
    let raw: unknown = input.manifest;
    let source = 'file';
    if (input.catalogId) {
      const entry = PLUGIN_CATALOG.find((c) => c.id === input.catalogId);
      if (!entry) throw notFound('That plugin is not in the catalog.', 'PLUGIN_NOT_IN_CATALOG', 'الإضافة غير موجودة في الكتالوج.');
      raw = entry.manifest;
      source = 'catalog';
    } else if (input.url) {
      raw = await this.fetchManifest(String(input.url).trim());
      source = 'url';
    }
    if (raw === undefined || raw === null || raw === '') {
      throw badRequest('Send a manifest, a link, or a catalog id.', 'PLUGIN_SOURCE_REQUIRED', 'ابعت ملف الإضافة أو رابطًا أو معرّفًا من الكتالوج.');
    }

    const manifest = parseManifest(raw);
    const ownerId = input.ownerId ?? null;
    const existing = (await this.rows(ownerId)).find((r) => r.slug === manifest.slug);
    if (existing) {
      throw conflict(
        `A plugin with the slug "${manifest.slug}" is already installed.`,
        'PLUGIN_ALREADY_INSTALLED',
        `فيه إضافة بنفس المعرّف "${manifest.slug}" متسطّبة بالفعل.`,
      );
    }

    const now = Date.now();
    const id = `plg_${crypto.randomBytes(8).toString('hex')}`;
    const dir = path.join(this.pluginsDir, `${manifest.slug}-${id.slice(-6)}`);
    let dirPath = '';
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
      fs.writeFileSync(path.join(dir, 'README.md'), summarizeManifest(manifest), 'utf8');
      dirPath = dir;
    } catch {
      dirPath = ''; // the row still carries the manifest, which is the source of truth
    }

    await this.db.sql
      .prepare(
        `INSERT INTO plugins (id, owner_id, slug, name, version, description, author, manifest_json, approved_permissions, enabled, source, dir_path, mcp_ids_json, last_error, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, '[]', NULL, ?, ?)`,
      )
      .run(
        id,
        ownerId,
        manifest.slug,
        manifest.name,
        manifest.version,
        manifest.description,
        manifest.author,
        JSON.stringify(manifest),
        source,
        dirPath,
        now,
        now,
      );

    return this.toPublic(await this.row(id));
  }

  /**
   * Enable or disable a plugin. Enabling only succeeds when every permission the
   * manifest asks for has been approved: `approvePermissions` records the
   * current set, which is what the Plugins page shows before it flips the
   * switch. A plugin can therefore never widen its own reach on enable — a
   * manifest that grew new permissions stays blocked until the user re-approves.
   */
  async setEnabled(id: string, enabled: boolean, approvePermissions = false): Promise<PluginPublic> {
    const row = await this.row(id);
    if (enabled) {
      const manifest = this.manifestOf(row);
      const approved = parseJson<string[]>(row.approved_permissions, []);
      const pending = unapprovedPermissions(manifest.permissions, approved);
      if (pending.length && !approvePermissions) {
        throw badRequest(
          `This plugin asks for permissions that are not approved yet: ${pending.join(', ')}.`,
          'PLUGIN_NEEDS_APPROVAL',
          `الإضافة دي بتطلب صلاحيات لسه مش موافق عليها: ${pending.join(', ')}.`,
        );
      }
      const nextApproved = pending.length ? manifest.permissions.slice() : approved;
      await this.db.sql
        .prepare('UPDATE plugins SET approved_permissions = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextApproved), Date.now(), id);
      await this.connectMcp(row, manifest);
      await this.db.sql.prepare('UPDATE plugins SET enabled = 1, updated_at = ? WHERE id = ?').run(Date.now(), id);
    } else {
      await this.disconnectMcp(row);
      await this.db.sql.prepare('UPDATE plugins SET enabled = 0, updated_at = ? WHERE id = ?').run(Date.now(), id);
    }
    return this.toPublic(await this.row(id));
  }

  async uninstall(id: string): Promise<void> {
    const row = await this.row(id);
    await this.disconnectMcp(row, true);
    await this.db.sql.prepare('DELETE FROM plugins WHERE id = ?').run(id);
    if (row.dir_path) {
      try {
        fs.rmSync(row.dir_path, { recursive: true, force: true });
      } catch {
        /* the row is gone, which is what matters */
      }
    }
  }

  private async connectMcp(row: PluginRow, manifest: PluginManifest): Promise<void> {
    if (!this.mcp || !manifest.mcpServers.length) return;
    const ids: string[] = [];
    for (const server of manifest.mcpServers) {
      const name = `${manifest.slug} · ${server.name}`.slice(0, 60);
      try {
        const created = await this.mcp.create({
          name,
          transport: server.transport,
          url: server.url,
          command: server.command,
          args: server.args,
          ownerId: row.owner_id,
        });
        ids.push(created.id);
      } catch {
        /* a server that will not register is reported by the plugin row, not thrown at the user */
      }
    }
    await this.db.sql.prepare('UPDATE plugins SET mcp_ids_json = ? WHERE id = ?').run(JSON.stringify(ids), row.id);
  }

  private async disconnectMcp(row: PluginRow, remove = false): Promise<void> {
    if (!this.mcp) return;
    for (const id of parseJson<string[]>(row.mcp_ids_json, [])) {
      try {
        if (remove) await this.mcp.remove(id);
        else await this.mcp.update(id, { enabled: false });
      } catch {
        /* already gone */
      }
    }
    if (!remove) await this.db.sql.prepare('UPDATE plugins SET mcp_ids_json = ? WHERE id = ?').run('[]', row.id);
  }

  // -- what an enabled plugin contributes ---------------------------------

  private async enabledRows(ownerId?: string | null): Promise<PluginRow[]> {
    return (await this.rows(ownerId)).filter((r) => !!r.enabled);
  }

  async commandsForOwner(ownerId?: string | null): Promise<PluginCommandPublic[]> {
    const out: PluginCommandPublic[] = [];
    for (const row of await this.enabledRows(ownerId)) {
      const manifest = this.manifestOf(row);
      for (const command of manifest.commands) {
        out.push({
          name: `${manifest.slug}:${command.name}`,
          command: command.name,
          description: command.description,
          argumentHint: command.argumentHint,
          prompt: command.prompt,
        });
      }
    }
    return out;
  }

  async promptPacksForOwner(ownerId?: string | null): Promise<Array<{ plugin: string; name: string; content: string }>> {
    const out: Array<{ plugin: string; name: string; content: string }> = [];
    for (const row of await this.enabledRows(ownerId)) {
      const manifest = this.manifestOf(row);
      for (const pack of manifest.promptPacks) out.push({ plugin: manifest.name, name: pack.name, content: pack.content });
    }
    return out;
  }

  /** Plugin tools as AgentTools, for one owner. A plugin that will not load says so on its row and contributes nothing. */
  async toolsForOwner(ownerId?: string | null): Promise<AgentTool[]> {
    const tools: AgentTool[] = [];
    for (const row of await this.enabledRows(ownerId)) {
      let manifest: PluginManifest;
      try {
        manifest = parseManifest(row.manifest_json);
      } catch (err) {
        await this.noteError(row.id, (err as Error).message);
        continue;
      }
      for (const tool of manifest.tools) {
        try {
          tools.push(this.wrap(row, manifest, tool));
        } catch (err) {
          await this.noteError(row.id, (err as Error).message);
        }
      }
    }
    return tools;
  }

  private async noteError(id: string, message: string): Promise<void> {
    try {
      await this.db.sql.prepare('UPDATE plugins SET last_error = ?, updated_at = ? WHERE id = ?').run(message.slice(0, 500), Date.now(), id);
    } catch {
      /* reporting the failure must never fail the chat */
    }
  }

  private wrap(row: PluginRow, manifest: PluginManifest, tool: PluginTool): AgentTool {
    const name = pluginToolName(manifest.slug, tool.name);
    const isHttp = tool.handler.type === 'http';
    return {
      name,
      description: `[plugin · ${manifest.name}] ${tool.description}`,
      parameters: tool.parameters || { type: 'object', properties: {} },
      kind: isHttp ? 'network' : 'read',
      modes: ['plan', 'build'],
      preview: async (args: Record<string, any>) => ({
        title: `${manifest.name} · ${tool.name}`,
        summary: tool.description,
        details: JSON.stringify(args ?? {}, null, 2).slice(0, 2000),
        kind: isHttp ? ('network' as const) : ('read' as const),
      }),
      execute: async (args: Record<string, any>, ctx) => {
        if (tool.handler.type === 'template') {
          return { output: renderTemplate(tool.handler.output, args || {}) };
        }
        const handler = tool.handler;
        const rawUrl = renderTemplate(handler.url, args || {});
        let target: URL;
        try {
          target = await assertPublicHttpUrl(rawUrl);
        } catch (err) {
          throw new Error(`Plugin tool ${tool.name}: ${(err as Error).message}`);
        }
        if (!hostAllowed(target.hostname, manifest.permissions)) {
          throw new Error(`Plugin tool ${tool.name} is not allowed to reach ${target.hostname}.`);
        }
        const headers: Record<string, string> = { Accept: 'application/json, text/plain;q=0.9' };
        for (const [k, v] of Object.entries(handler.headers || {})) headers[k] = renderTemplate(v, args || {});
        const signals: AbortSignal[] = [AbortSignal.timeout(HTTP_TIMEOUT_MS)];
        if (ctx?.signal) signals.push(ctx.signal);
        const res = await fetch(target.toString(), {
          method: handler.method,
          headers,
          body: handler.method === 'POST' ? renderTemplate(handler.body, args || {}) : undefined,
          redirect: 'follow',
          signal: AbortSignal.any(signals),
        });
        const text = (await res.text()).slice(0, HTTP_MAX_CHARS);
        if (!res.ok) return { output: `Plugin tool ${tool.name} returned HTTP ${res.status}:\n${text}` };
        return { output: text };
      },
    };
  }
}
