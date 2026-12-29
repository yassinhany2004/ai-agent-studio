import { afterEach, describe, expect, it } from 'vitest';
import { StudioDB } from '../server/db';
import { PluginService, renderTemplate } from '../server/plugins/service';
import { hostAllowed, parseManifest, unapprovedPermissions } from '../server/plugins/manifest';
import { expandPluginCommand } from '../server/agent/context';
import { makeTmpDir, openTestDb, rmrf } from './helpers';

const dirs: string[] = [];
const dbs: StudioDB[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) {
    try {
      await db.close();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmrf(dir);
});

async function setup() {
  const dir = makeTmpDir('aias-plugin-');
  dirs.push(dir);
  const db = await openTestDb(dir);
  dbs.push(db);
  return { dir, db, plugins: new PluginService(db, dir) };
}

const MANIFEST = {
  name: 'Test Plugin',
  slug: 'test-plugin',
  version: '1.2.3',
  description: 'Fixture plugin.',
  author: 'tests',
  permissions: [],
  commands: [{ name: 'echo', description: 'Echo the arguments.', argumentHint: 'text', prompt: 'Repeat exactly: {{arguments}}' }],
  tools: [
    {
      name: 'shout',
      description: 'Upper-case a word.',
      parameters: { type: 'object', properties: { word: { type: 'string' } } },
      handler: { type: 'template', output: '{{word}}!' },
    },
  ],
  promptPacks: [{ name: 'style', content: 'Be brief.' }],
  mcpServers: [],
};

describe('plugin manifests', () => {
  it('normalizes a valid manifest', () => {
    const manifest = parseManifest(MANIFEST);
    expect(manifest.slug).toBe('test-plugin');
    expect(manifest.commands[0].name).toBe('echo');
    expect(manifest.tools[0].handler.type).toBe('template');
  });

  it('rejects an http tool whose host is not declared', () => {
    expect(() =>
      parseManifest({
        ...MANIFEST,
        tools: [{ name: 'fetch', description: 'Fetch.', parameters: { type: 'object' }, handler: { type: 'http', url: 'https://api.example.com/x' } }],
      }),
    ).toThrow(/network:api\.example\.com/);
  });

  it('rejects plain http and unknown permissions', () => {
    expect(() => parseManifest({ ...MANIFEST, permissions: ['root'] })).toThrow(/not a known permission/);
    expect(() =>
      parseManifest({
        ...MANIFEST,
        permissions: ['network:api.example.com'],
        tools: [{ name: 'fetch', description: 'Fetch.', parameters: { type: 'object' }, handler: { type: 'http', url: 'http://api.example.com/x' } }],
      }),
    ).toThrow(/https/);
  });

  it('matches hosts against permission patterns', () => {
    expect(hostAllowed('api.example.com', ['network:api.example.com'])).toBe(true);
    expect(hostAllowed('evil.example.com', ['network:api.example.com'])).toBe(false);
    expect(hostAllowed('a.example.com', ['network:*.example.com'])).toBe(true);
    expect(hostAllowed('anything.test', ['network:*'])).toBe(true);
    expect(unapprovedPermissions(['network:x'], ['network:x', 'mcp'])).toEqual([]);
    expect(unapprovedPermissions(['mcp'], [])).toEqual(['mcp']);
  });
});

describe('plugin lifecycle', () => {
  it('installs disabled, needs approval to enable, contributes tools only while enabled', async () => {
    const { plugins } = await setup();
    const installed = await plugins.install({ manifest: MANIFEST });
    expect(installed.enabled).toBe(false);
    expect(installed.slug).toBe('test-plugin');
    expect(await plugins.toolsForOwner(null)).toEqual([]);
    expect(await plugins.commandsForOwner(null)).toEqual([]);

    const enabled = await plugins.setEnabled(installed.id, true);
    expect(enabled.enabled).toBe(true);
    expect(enabled.needsReview).toBe(false);

    const tools = await plugins.toolsForOwner(null);
    expect(tools.map((t) => t.name)).toEqual(['plugin__test_plugin__shout']);
    const result = await tools[0].execute({ word: 'hi' }, { signal: new AbortController().signal } as any);
    expect(result.output).toBe('hi!');

    const commands = await plugins.commandsForOwner(null);
    expect(commands.map((c) => c.name)).toEqual(['test-plugin:echo']);
    expect((await plugins.promptPacksForOwner(null)).map((p) => p.name)).toEqual(['style']);

    await plugins.setEnabled(installed.id, false);
    expect(await plugins.toolsForOwner(null)).toEqual([]);
    expect(await plugins.commandsForOwner(null)).toEqual([]);
  });

  it('refuses to enable a plugin whose permissions were never approved', async () => {
    const { plugins } = await setup();
    const installed = await plugins.install({ catalogId: 'web-status' });
    await expect(plugins.setEnabled(installed.id, true)).rejects.toThrow(/not approved yet/);
    const approved = await plugins.setEnabled(installed.id, true, true);
    expect(approved.enabled).toBe(true);
    expect(approved.needsReview).toBe(false);
    expect(approved.approvedPermissions).toEqual(approved.permissions);
  });

  it('does not let a manifest widen its own permissions on a later enable', async () => {
    const { plugins, db } = await setup();
    const installed = await plugins.install({ manifest: MANIFEST });
    await plugins.setEnabled(installed.id, true);

    // Simulate a tampered row: the stored manifest now asks for the network.
    const widened = { ...MANIFEST, permissions: ['network:api.example.com'] };
    await db.sql.prepare('UPDATE plugins SET manifest_json = ? WHERE id = ?').run(JSON.stringify(widened), installed.id);

    const listed = (await plugins.list(null))[0];
    expect(listed.needsReview).toBe(true);
    await expect(plugins.setEnabled(installed.id, true)).rejects.toThrow(/not approved yet/);
  });

  it('reports a broken manifest without breaking the tool list', async () => {
    const { plugins, db } = await setup();
    const installed = await plugins.install({ manifest: MANIFEST });
    await plugins.setEnabled(installed.id, true);
    await db.sql.prepare('UPDATE plugins SET manifest_json = ? WHERE id = ?').run('{not json', installed.id);

    expect(await plugins.toolsForOwner(null)).toEqual([]);
    const row = (await plugins.list(null))[0];
    expect(row.lastError).toBeTruthy();
  });

  it('uninstalls cleanly and refuses duplicates', async () => {
    const { plugins } = await setup();
    const installed = await plugins.install({ manifest: MANIFEST });
    await expect(plugins.install({ manifest: MANIFEST })).rejects.toThrow(/already installed/);
    await plugins.uninstall(installed.id);
    expect(await plugins.list(null)).toEqual([]);
    // The slug is free again after a clean uninstall.
    const again = await plugins.install({ manifest: MANIFEST });
    expect(again.slug).toBe('test-plugin');
  });
});

describe('plugin commands and templates', () => {
  it('expands a slash command with its arguments', () => {
    const commands = [
      { name: 'test-plugin:echo', command: 'echo', description: '', argumentHint: 'text', prompt: 'Repeat exactly: {{arguments}}' },
    ];
    expect(expandPluginCommand('/test-plugin:echo hello there', commands)).toEqual({
      text: 'Repeat exactly: hello there',
      command: commands[0],
    });
    // Not a command: untouched.
    expect(expandPluginCommand('hello there', commands).command).toBeNull();
    expect(expandPluginCommand('/test-plugin:missing x', commands).command).toBeNull();
  });

  it('renders templates and drops unknown placeholders', () => {
    expect(renderTemplate('{{a}}/{{b}}/{{c}}', { a: 'x', b: 2 })).toBe('x/2/');
    expect(renderTemplate('{{args}}', { a: 1 })).toBe('{"a":1}');
  });
});
