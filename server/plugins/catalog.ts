/**
 * The plugins that ship with AI Agent Studio.
 *
 * They are ordinary manifests — the same format an outside plugin uses — so the
 * catalog is also the reference implementation: `hello-world` shows a command, a
 * tool and a prompt pack with no permissions, and `web-status` shows what a
 * plugin that reaches the network and connects an MCP server has to declare.
 */

export interface CatalogEntry {
  id: string;
  manifest: Record<string, unknown>;
}

export const PLUGIN_CATALOG: CatalogEntry[] = [
  {
    id: 'hello-world',
    manifest: {
      name: 'Hello World',
      slug: 'hello-world',
      version: '1.0.0',
      description: 'The smallest useful plugin: one slash command, one tool and one prompt pack, and no permissions at all.',
      author: 'AI Agent Studio',
      permissions: [],
      commands: [
        {
          name: 'hello',
          description: 'Greet someone and show that a plugin command reached the model.',
          argumentHint: 'name',
          prompt:
            'Say hello to {{arguments}} in one short sentence, then add one line explaining that this message came from the Hello World plugin command `/hello-world:hello`, which the user typed in the composer.',
        },
      ],
      tools: [
        {
          name: 'greet',
          description: 'Render a greeting for a name. Runs locally from the plugin manifest; it never leaves the server.',
          parameters: {
            type: 'object',
            properties: { name: { type: 'string', description: 'Who to greet.' } },
            required: ['name'],
          },
          handler: {
            type: 'template',
            output: 'Hello {{name}}! This line was produced by the Hello World plugin tool, not by the model.',
          },
        },
      ],
      promptPacks: [
        {
          name: 'plugin-tour',
          content:
            'A plugin is a JSON manifest that adds commands, tools, prompt packs and MCP servers to this workspace. Enabled plugins are listed in Settings → Plugins, and each one shows exactly which permissions it holds.',
        },
      ],
      mcpServers: [],
    },
  },
  {
    id: 'web-status',
    manifest: {
      name: 'Web Status',
      slug: 'web-status',
      version: '1.0.0',
      description: 'Example plugin that reaches one HTTPS host and attaches one MCP server — it exists to show the permission warnings a plugin must declare.',
      author: 'AI Agent Studio',
      permissions: ['network:api.github.com', 'network:mcp.deepwiki.com', 'mcp'],
      commands: [
        {
          name: 'repo',
          description: 'Ask the agent to summarise a GitHub repository using the plugin tool.',
          argumentHint: 'owner/repo',
          prompt:
            'Use the web_status_repo tool with repo="{{arguments}}" and then summarise the answer in two lines. If the tool fails, say exactly what it returned.',
        },
      ],
      tools: [
        {
          name: 'repo',
          description: 'Read public metadata for one GitHub repository (name, description, stars, language).',
          parameters: {
            type: 'object',
            properties: { repo: { type: 'string', description: 'Repository as owner/name.' } },
            required: ['repo'],
          },
          handler: { type: 'http', method: 'GET', url: 'https://api.github.com/repos/{{repo}}', headers: {}, body: '' },
        },
      ],
      promptPacks: [],
      mcpServers: [
        {
          name: 'deepwiki',
          transport: 'http',
          url: 'https://mcp.deepwiki.com/mcp',
        },
      ],
    },
  },
];
