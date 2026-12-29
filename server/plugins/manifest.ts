/**
 * Plugin manifests.
 *
 * A plugin is a package described by one JSON manifest: identity, the slash
 * commands and tools it adds, optional MCP servers, prompt packs and the
 * permissions it needs. Nothing in a manifest runs code — a tool is either a
 * text template or a plain HTTPS request — so installing a plugin cannot
 * execute arbitrary code in the server process.
 */
import { badRequest } from '../errors';

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const PERMISSION_RE = /^(network:[a-z0-9*][a-z0-9.*-]{0,80}|filesystem:read|filesystem:write|mcp|clipboard)$/;

export interface PluginCommand {
  name: string;
  description: string;
  /** Prompt template; `{{arguments}}` (or `$ARGUMENTS`) is replaced by what the user typed after the command. */
  prompt: string;
  argumentHint: string;
}

export interface PluginToolHandlerTemplate {
  type: 'template';
  output: string;
}

export interface PluginToolHandlerHttp {
  type: 'http';
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type PluginToolHandler = PluginToolHandlerTemplate | PluginToolHandlerHttp;

export interface PluginTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  handler: PluginToolHandler;
}

export interface PluginPromptPack {
  name: string;
  content: string;
}

export interface PluginMcpServer {
  name: string;
  transport: 'http' | 'stdio';
  url: string;
  command: string;
  args: string[];
}

export interface PluginManifest {
  name: string;
  slug: string;
  version: string;
  description: string;
  author: string;
  commands: PluginCommand[];
  tools: PluginTool[];
  promptPacks: PluginPromptPack[];
  mcpServers: PluginMcpServer[];
  permissions: string[];
}

export function slugifyPluginName(input: string, fallback = 'plugin'): string {
  const slug = String(input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48);
  return slug || fallback;
}

function fail(message: string, messageAr: string): never {
  throw badRequest(message, 'INVALID_PLUGIN_MANIFEST', messageAr);
}

function text(value: unknown, field: string, max: number, required = false): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    if (required) fail(`Plugin manifest: "${field}" is required.`, `ملف الإضافة: الحقل "${field}" مطلوب.`);
    return '';
  }
  if (raw.length > max) {
    fail(`Plugin manifest: "${field}" is too long (max ${max} characters).`, `ملف الإضافة: الحقل "${field}" أطول من الحد (${max} حرفًا).`);
  }
  return raw;
}

function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function name(value: unknown, field: string): string {
  const raw = text(value, field, 48, true);
  if (!NAME_RE.test(raw)) {
    fail(
      `Plugin manifest: "${field}" must be 1-48 letters, digits, dot, dash or underscore, and start with a letter or digit.`,
      `ملف الإضافة: "${field}" لازم يكون من ١-٤٨ حرفًا أو رقمًا أو . أو - أو _ ويبدأ بحرف أو رقم.`,
    );
  }
  return raw;
}

/** Does a manifest's permission list cover a host? `network:*` covers everything, `network:*.example.com` covers its subdomains. */
export function hostAllowed(host: string, permissions: string[]): boolean {
  const target = String(host || '').toLowerCase();
  if (!target) return false;
  for (const perm of permissions) {
    if (!perm.startsWith('network:')) continue;
    const pattern = perm.slice('network:'.length).toLowerCase();
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      if (target === base || target.endsWith(`.${base}`)) return true;
      continue;
    }
    if (target === pattern) return true;
  }
  return false;
}

/** Permissions the manifest asks for that were never approved for this install. */
export function unapprovedPermissions(manifest: string[], approved: string[]): string[] {
  const have = new Set(approved);
  return manifest.filter((p) => !have.has(p));
}

function parseCommand(raw: any, index: number): PluginCommand {
  const field = `commands[${index}]`;
  return {
    name: name(raw?.name, `${field}.name`),
    description: text(raw?.description, `${field}.description`, 300),
    prompt: text(raw?.prompt, `${field}.prompt`, 8000, true),
    argumentHint: text(raw?.argumentHint ?? raw?.argument_hint, `${field}.argumentHint`, 80),
  };
}

function parseTool(raw: any, index: number, permissions: string[]): PluginTool {
  const field = `tools[${index}]`;
  const toolName = name(raw?.name, `${field}.name`);
  const description = text(raw?.description, `${field}.description`, 600, true);
  const parameters =
    raw?.parameters && typeof raw.parameters === 'object' && !Array.isArray(raw.parameters)
      ? (raw.parameters as Record<string, any>)
      : { type: 'object', properties: {} };
  const handler = raw?.handler;
  const type = String(handler?.type || '');
  if (type === 'template') {
    return {
      name: toolName,
      description,
      parameters,
      handler: { type: 'template', output: text(handler?.output, `${field}.handler.output`, 8000, true) },
    };
  }
  if (type === 'http') {
    const rawUrl = text(handler?.url, `${field}.handler.url`, 2000, true);
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.replace(/\{\{[^}]+\}\}/g, 'x'));
    } catch {
      fail(`Plugin manifest: "${field}.handler.url" is not a valid URL.`, `ملف الإضافة: رابط الأداة "${field}.handler.url" غير صالح.`);
    }
    if (parsed.protocol !== 'https:') {
      fail(`Plugin manifest: "${field}.handler.url" must use https.`, `ملف الإضافة: رابط الأداة لازم يكون https.`);
    }
    if (!hostAllowed(parsed.hostname, permissions)) {
      fail(
        `Plugin manifest: tool "${toolName}" calls ${parsed.hostname} but the plugin does not request the "network:${parsed.hostname}" permission.`,
        `ملف الإضافة: الأداة "${toolName}" بتتصل بـ ${parsed.hostname} من غير ما تطلب صلاحية "network:${parsed.hostname}".`,
      );
    }
    const headers: Record<string, string> = {};
    if (handler?.headers && typeof handler.headers === 'object' && !Array.isArray(handler.headers)) {
      for (const [k, v] of Object.entries(handler.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[String(k).slice(0, 80)] = v.slice(0, 2000);
      }
    }
    const method = String(handler?.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
    return {
      name: toolName,
      description,
      parameters,
      handler: { type: 'http', method, url: rawUrl, headers, body: text(handler?.body, `${field}.handler.body`, 8000) },
    };
  }
  fail(
    `Plugin manifest: "${field}.handler.type" must be "template" or "http".`,
    `ملف الإضافة: نوع منفّذ الأداة "${field}.handler.type" لازم يكون "template" أو "http".`,
  );
}

function parseMcpServer(raw: any, index: number, permissions: string[]): PluginMcpServer {
  const field = `mcpServers[${index}]`;
  const serverName = text(raw?.name, `${field}.name`, 60, true);
  const transport = String(raw?.transport || 'http') === 'stdio' ? 'stdio' : 'http';
  if (!permissions.includes('mcp')) {
    fail(
      `Plugin manifest: MCP server "${serverName}" needs the "mcp" permission.`,
      `ملف الإضافة: سيرفر MCP "${serverName}" محتاج صلاحية "mcp".`,
    );
  }
  if (transport === 'http') {
    const rawUrl = text(raw?.url, `${field}.url`, 2000, true);
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      fail(`Plugin manifest: "${field}.url" is not a valid URL.`, `ملف الإضافة: رابط سيرفر MCP غير صالح.`);
    }
    if (parsed.protocol !== 'https:') {
      fail(`Plugin manifest: MCP server URLs must use https.`, `ملف الإضافة: روابط سيرفرات MCP لازم تكون https.`);
    }
    if (!hostAllowed(parsed.hostname, permissions)) {
      fail(
        `Plugin manifest: MCP server "${serverName}" connects to ${parsed.hostname} without the "network:${parsed.hostname}" permission.`,
        `ملف الإضافة: سيرفر MCP "${serverName}" بيتصل بـ ${parsed.hostname} من غير صلاحية الشبكة.`,
      );
    }
    return { name: serverName, transport, url: rawUrl, command: '', args: [] };
  }
  return {
    name: serverName,
    transport,
    url: '',
    command: text(raw?.command, `${field}.command`, 400, true),
    args: list(raw?.args).slice(0, 20).map((a) => String(a).slice(0, 200)),
  };
}

/** Validate and normalize one manifest (object or JSON text). Throws a bilingual 400 on anything invalid. */
export function parseManifest(raw: unknown): PluginManifest {
  let input: any = raw;
  if (typeof raw === 'string') {
    try {
      input = JSON.parse(raw);
    } catch (err) {
      fail(`Plugin manifest is not valid JSON: ${(err as Error).message}`, 'ملف الإضافة ليس JSON صالحًا.');
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('Plugin manifest must be a JSON object.', 'ملف الإضافة لازم يكون كائن JSON.');
  }

  const pluginName = text(input.name, 'name', 80, true);
  const slugSource = typeof input.slug === 'string' && input.slug.trim() ? input.slug : pluginName;
  const slug = slugifyPluginName(slugSource);
  if (!slug) fail('Plugin manifest: "name" must produce a usable slug.', 'ملف الإضافة: الاسم لازم ينتج معرّفًا صالحًا.');

  const permissions: string[] = [];
  for (const entry of list(input.permissions).slice(0, 20)) {
    const perm = String(entry || '').trim().toLowerCase();
    if (!perm) continue;
    if (!PERMISSION_RE.test(perm)) {
      fail(
        `Plugin manifest: "${perm}" is not a known permission. Use network:<host>, filesystem:read, filesystem:write, mcp or clipboard.`,
        `ملف الإضافة: الصلاحية "${perm}" غير معروفة. استخدم network:<host> أو filesystem:read أو filesystem:write أو mcp أو clipboard.`,
      );
    }
    if (!permissions.includes(perm)) permissions.push(perm);
  }

  const commands = list(input.commands).slice(0, 30).map((c, i) => parseCommand(c, i));
  const seenCommands = new Set<string>();
  for (const cmd of commands) {
    if (seenCommands.has(cmd.name)) {
      fail(`Plugin manifest: duplicate command "${cmd.name}".`, `ملف الإضافة: الأمر "${cmd.name}" مكرر.`);
    }
    seenCommands.add(cmd.name);
  }

  const tools = list(input.tools).slice(0, 20).map((t, i) => parseTool(t, i, permissions));
  const seenTools = new Set<string>();
  for (const tool of tools) {
    if (seenTools.has(tool.name)) {
      fail(`Plugin manifest: duplicate tool "${tool.name}".`, `ملف الإضافة: الأداة "${tool.name}" مكررة.`);
    }
    seenTools.add(tool.name);
  }

  const promptPacks = list(input.promptPacks)
    .slice(0, 10)
    .map((pack: any, i: number) => ({
      name: text(pack?.name, `promptPacks[${i}].name`, 80, true),
      content: text(pack?.content, `promptPacks[${i}].content`, 8000, true),
    }));

  const mcpServers = list(input.mcpServers).slice(0, 5).map((s, i) => parseMcpServer(s, i, permissions));

  return {
    name: pluginName,
    slug,
    version: text(input.version, 'version', 32) || '1.0.0',
    description: text(input.description, 'description', 600),
    author: text(input.author, 'author', 120),
    commands,
    tools,
    promptPacks,
    mcpServers,
    permissions,
  };
}

/** Human-readable summary written next to the stored manifest. */
export function summarizeManifest(manifest: PluginManifest): string {
  const lines = [
    `# ${manifest.name}`,
    '',
    manifest.description || 'No description provided.',
    '',
    `- Version: ${manifest.version}`,
    `- Author: ${manifest.author || 'unknown'}`,
    `- Slug: ${manifest.slug}`,
    '',
    '## Permissions',
    manifest.permissions.length ? manifest.permissions.map((p) => `- \`${p}\``).join('\n') : '- none',
    '',
    '## Commands',
    manifest.commands.length ? manifest.commands.map((c) => `- \`/${manifest.slug}:${c.name}\` — ${c.description || c.prompt.slice(0, 80)}`).join('\n') : '- none',
    '',
    '## Tools',
    manifest.tools.length ? manifest.tools.map((t) => `- \`${t.name}\` — ${t.description}`).join('\n') : '- none',
    '',
    '## MCP servers',
    manifest.mcpServers.length ? manifest.mcpServers.map((s) => `- \`${s.name}\` (${s.transport})`).join('\n') : '- none',
    '',
  ];
  return lines.join('\n');
}
