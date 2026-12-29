# Plugins

A plugin is a package with a JSON manifest. It adds slash commands to the
composer, tools the agent can call, prompt packs that ride along in the system
prompt, and MCP servers that get connected while the plugin is enabled.

Nothing in a manifest executes code. A tool is either a text template or a plain
HTTPS request, so installing a plugin cannot run arbitrary code on the server.
That is also why the permission list matters: it is the whole reach a plugin has.

## Where plugins live in the app

- **Settings → Plugins** lists what is installed, what is available, and what each
  plugin will be allowed to do before you enable it.
- A fresh install is **disabled**. Enabling it records the exact permissions you
  saw on the card; if a later version of the manifest asks for more, the plugin
  stops and asks again instead of quietly widening its reach.
- Disabling a plugin removes its commands from the composer and its tools from
  the agent on the next message. Uninstalling also removes any MCP server it
  connected.

## Manifest

```json
{
  "name": "Hello World",
  "slug": "hello-world",
  "version": "1.0.0",
  "description": "One command, one tool, no permissions.",
  "author": "AI Agent Studio",
  "permissions": [],
  "commands": [
    {
      "name": "hello",
      "description": "Greet someone.",
      "argumentHint": "name",
      "prompt": "Say hello to {{arguments}} in one short sentence."
    }
  ],
  "tools": [
    {
      "name": "greet",
      "description": "Render a greeting for a name.",
      "parameters": {
        "type": "object",
        "properties": { "name": { "type": "string" } },
        "required": ["name"]
      },
      "handler": { "type": "template", "output": "Hello {{name}}!" }
    }
  ],
  "promptPacks": [
    { "name": "house-style", "content": "Answer in two sentences." }
  ],
  "mcpServers": []
}
```

### Fields

| Field | Required | Notes |
| --- | --- | --- |
| `name` | yes | Display name, up to 80 characters. |
| `slug` | no | Stable id used in command names. Derived from `name` when omitted. Lowercase letters, digits and dashes. |
| `version` | no | Defaults to `1.0.0`. |
| `description` | no | Shown on the plugin card. |
| `author` | no | Shown on the plugin card. |
| `permissions` | no | See below. |
| `commands` | no | Up to 30. Each becomes `/<slug>:<command>` in the composer. |
| `tools` | no | Up to 20. Each becomes a tool the agent can call. |
| `promptPacks` | no | Up to 10. Appended to the system prompt while enabled. |
| `mcpServers` | no | Up to 5. Connected through the existing MCP service on enable. |

### Commands

```json
{ "name": "repo", "description": "Summarise a repository.", "argumentHint": "owner/repo", "prompt": "Use the repo tool with repo=\"{{arguments}}\"." }
```

The composer inserts `/<slug>:<command>`. When the message is sent, the model
receives the expanded `prompt` with `{{arguments}}` (or `$ARGUMENTS`) replaced by
what the user typed after the command. If the template has no placeholder and the
user typed something, the arguments are appended on their own line.

### Tools

A tool needs a `name`, a `description`, a JSON-Schema `parameters` object and a
`handler` of one of two kinds:

```json
{ "type": "template", "output": "Hello {{name}}! The time here is {{now}}." }
```

`template` renders locally: `{{arg}}` is replaced by the argument of that name,
`{{args}}` by the whole argument object as JSON. It never leaves the server.

```json
{
  "type": "http",
  "method": "GET",
  "url": "https://api.github.com/repos/{{repo}}",
  "headers": { "Accept": "application/vnd.github+json" },
  "body": ""
}
```

`http` performs one HTTPS request. The host must be covered by a
`network:<host>` permission or the manifest is rejected. Placeholders are filled
from the arguments before the request is made; redirects are followed; the
response is capped at 40,000 characters and the request times out after 15
seconds. An HTTP error is returned to the model as text, not thrown at the chat.

Tools are registered in the same tool registry as the built-in ones, so they are
subject to the same approval policy, appear in the same tool list, and disappear
when the plugin is disabled.

### MCP servers

```json
{ "name": "deepwiki", "transport": "http", "url": "https://mcp.deepwiki.com/mcp" }
```

`transport` is `http` (an https URL) or `stdio` (a `command` plus optional
`args`). Declaring any MCP server requires the `mcp` permission, and an `http`
server's host must also be covered by `network:<host>`. Servers are created when
the plugin is enabled and disabled with it.

### Permissions

| Permission | What it allows |
| --- | --- |
| `network:<host>` | A tool or MCP server may call that host. `network:*` allows every host; `network:*.example.com` allows subdomains. |
| `filesystem:read` | Declares that the plugin reads workspace files (shown as a warning; plugin tools themselves never touch the filesystem). |
| `filesystem:write` | Same, for writing. |
| `mcp` | The plugin may connect MCP servers. |
| `clipboard` | Declares clipboard use (shown as a warning). |

Anything else is rejected at install time. A tool or MCP server that reaches a
host the manifest did not declare is a manifest error, so a plugin cannot ship a
tool that quietly calls somewhere else.

## Installing

Three routes, all from **Settings → Plugins**:

1. **From file** — pick a `.json` manifest.
2. **From link** — the server downloads the manifest (public HTTPS hosts only).
3. **From the catalog** — the plugins that ship with the app (`server/plugins/catalog.ts`,
   with the same format mirrored in `plugins/`).

`POST /api/plugins` with `{ manifest }`, `{ url }` or `{ catalogId }` does the same
over the API. `PATCH /api/plugins/:id` with `{ enabled, approvePermissions }`
toggles a plugin, and `DELETE /api/plugins/:id` removes it.

## A plugin that fails to load

If a manifest is corrupt, or a tool cannot be built, the failure is written to
the plugin's row and shown on its card. The chat keeps working: that plugin
contributes no tools, and nothing else in the run is affected.
