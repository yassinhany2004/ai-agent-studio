/**
 * The tools that let the agent inside the product change the product.
 *
 * Before these, the agent could inspect and edit one chat workspace and nothing
 * else: the app's own source was out of reach, so "the header overlaps on my
 * phone" could only be fixed by someone outside, by hand. These three tools give
 * that request a real route from inside the product:
 *
 *   self_source  read the code this app runs (and keep the checkout current)
 *   self_edit    change a file in that checkout, with a diff of what changed
 *   self_deploy  commit it, push it, and let the host build it
 *
 * They are limited to the deployment owner: the account the product belongs to,
 * whose sessions carry no ownerId. Anyone else in the product keeps the ordinary
 * workspace tools.
 */
import type { AgentTool, ToolPreview, ToolRuntime } from './types';
import { ToolError } from './types';
import type { SelfService } from '../self/service';

const ACTIONS_READ = ['status', 'sync', 'list', 'read', 'search', 'diff'] as const;
const ACTIONS_EDIT = ['write', 'replace', 'delete', 'discard'] as const;

/** The owner is the account with no ownerId: the deployment's own user. */
function assertOwner(ctx: ToolRuntime): void {
  if (ctx.ownerId) {
    throw new ToolError('The product\'s own source belongs to the account that owns this deployment. This chat cannot change it.');
  }
}

function str(args: Record<string, any>, key: string, fallback = ''): string {
  const value = args?.[key];
  return typeof value === 'string' ? value : fallback;
}

function num(args: Record<string, any>, key: string, fallback: number, min: number, max: number): number {
  const value = Number(args?.[key]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function requireStr(args: Record<string, any>, key: string): string {
  const value = str(args, key).trim();
  if (!value) throw new ToolError(`"${key}" is required.`);
  return value;
}

const STATUS_HINT = 'If the checkout does not exist yet, action "sync" creates it.';

export function createSelfTools(deps: { self: SelfService }): AgentTool[] {
  const self = deps.self;

  const sourceTool: AgentTool = {
    name: 'self_source',
    description:
      'Read the source code of the product you are running inside - this website and server, not a chat workspace. '
      + 'Use it whenever the user asks to change how the site itself looks or behaves: the header, a page, a button, an endpoint, a bug in the product. '
      + `Actions: "status" (checkout, branch, pending changes, whether a deploy credential exists), "sync" (clone or refresh the checkout), `
      + `"list" (a directory), "read" (a file), "search" (regex over the tree), "diff" (what is about to ship). ${STATUS_HINT}`,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS_READ as unknown as string[], description: 'What to read. Defaults to "status".' },
        path: { type: 'string', description: 'Path relative to the repository root, for "list", "read" and "search".' },
        pattern: { type: 'string', description: 'Regular expression for "search".' },
        depth: { type: 'integer', description: 'Directory depth for "list" (1-6, default 2).' },
        start_line: { type: 'integer', description: 'First line for "read" (default 1).' },
        max_lines: { type: 'integer', description: 'Lines to return for "read" (default 400).' },
      },
      required: ['action'],
    },
    kind: 'read',
    modes: ['plan', 'build'],
    async preview(args, ctx): Promise<ToolPreview> {
      assertOwner(ctx);
      const action = str(args, 'action', 'status') || 'status';
      const where = str(args, 'path').trim();
      const what = action === 'search' ? ` for ${str(args, 'pattern').trim() || '…'}` : where ? ` in ${where}` : '';
      return {
        title: `Read the product source (${action})`,
        summary: `Read this deployment's own repository${what}.`,
        details: `Repository: ${self.repoUrl} (${self.branch})\nCheckout: ${self.checkoutDir}`,
        kind: 'read',
      };
    },
    async execute(args, ctx) {
      assertOwner(ctx);
      const action = (str(args, 'action', 'status') || 'status').trim();
      if (action === 'status') {
        const status = await self.status();
        const lines = [
          `Repository: ${status.repoUrl} (branch ${status.branch})`,
          `Checkout: ${status.checkoutDir}${status.checkoutExists ? '' : ' — not created yet, action "sync" clones it'}`,
          status.head ? `HEAD: ${status.head}` : '',
          status.dirty.length ? `Uncommitted changes (${status.dirty.length}): ${status.dirty.slice(0, 20).join(', ')}` : 'Working tree is clean.',
          status.canPush
            ? 'Deploy credential: configured.'
            : 'Deploy credential: NOT configured. Reading and editing work; self_deploy cannot push until the owner sets AI_AGENT_STUDIO_SELF_GIT_TOKEN in the deployment environment.',
          status.deployHook ? 'Deploy hook: configured.' : 'Deploy hook: none (the push itself triggers the build).',
          status.publicUrl ? `Public URL: ${status.publicUrl}` : '',
        ].filter(Boolean);
        return { output: lines.join('\n'), data: status };
      }
      if (action === 'sync') {
        const result = await self.sync();
        return {
          output: `${result.note}\nHEAD: ${result.head}${result.dirty.length ? `\nUncommitted: ${result.dirty.join(', ')}` : ''}`,
          data: result,
        };
      }
      if (action === 'list') {
        const { entries, truncated } = await self.list(str(args, 'path', ''), num(args, 'depth', 2, 1, 6));
        return {
          output: entries.length ? `${entries.join('\n')}${truncated ? '\n… [more entries not shown]' : ''}` : '(empty)',
          data: { entries, truncated },
        };
      }
      if (action === 'read') {
        const file = await self.read(requireStr(args, 'path'), num(args, 'start_line', 1, 1, 100_000), num(args, 'max_lines', 400, 1, 2000));
        return {
          output: `${file.rel} (${file.lines} lines${file.truncated ? ', showing part of it' : ''})\n\n${file.text}`,
          data: file,
        };
      }
      if (action === 'search') {
        const result = await self.search(requireStr(args, 'pattern'), str(args, 'path', ''));
        return {
          output: result.hits.length
            ? `${result.hits.length} match(es) in ${result.scanned} file(s)${result.truncated ? ' (list capped)' : ''}\n${result.hits.join('\n')}`
            : `No match in ${result.scanned} file(s).`,
          data: result,
        };
      }
      if (action === 'diff') {
        const result = await self.diff();
        return {
          output: result.files.length ? `${result.files.length} file(s) changed\n\n${result.diff}` : 'No changes in the checkout.',
          data: result,
        };
      }
      throw new ToolError(`Unknown action "${action}". Use one of: ${ACTIONS_READ.join(', ')}.`);
    },
  };

  const editTool: AgentTool = {
    name: 'self_edit',
    description:
      'Change a file in this product\'s own source, then ship it with self_deploy. '
      + 'Actions: "write" (whole file, creating it if needed), "replace" (swap one exact piece of text - safer for a small change), '
      + '"delete" (remove a file), "discard" (throw away all uncommitted changes). Every edit returns the diff it produced. '
      + 'Read the file with self_source first, and copy existing text exactly for "replace".',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS_EDIT as unknown as string[], description: 'What to change.' },
        path: { type: 'string', description: 'Path relative to the repository root.' },
        content: { type: 'string', description: 'Full file contents for "write".' },
        find: { type: 'string', description: 'Exact existing text to replace, for "replace".' },
        replace_with: { type: 'string', description: 'Replacement text, for "replace". Use an empty string to delete the found text.' },
        all: { type: 'boolean', description: 'For "replace": replace every occurrence (default false).' },
      },
      required: ['action'],
    },
    kind: 'write',
    modes: ['build'],
    async preview(args, ctx): Promise<ToolPreview> {
      assertOwner(ctx);
      const action = str(args, 'action', '').trim();
      const file = str(args, 'path').trim();
      if (action === 'discard') {
        return {
          title: 'Discard uncommitted source changes',
          summary: 'Throw away every uncommitted change in the product checkout.',
          kind: 'destructive',
        };
      }
      if (!file) throw new ToolError('"path" is required.');
      const label = action === 'delete' ? 'Delete' : action === 'replace' ? 'Edit' : 'Write';
      return {
        title: `${label} ${file}`,
        summary: `${label} a file in the product's own source: ${file}.`,
        details: `Checkout: ${self.checkoutDir}`,
        kind: 'write',
      };
    },
    async execute(args, ctx) {
      assertOwner(ctx);
      const action = (str(args, 'action', '') || '').trim();
      if (action === 'write') {
        const file = requireStr(args, 'path');
        const result = await self.write(file, str(args, 'content', ''));
        return {
          output: `${result.created ? 'Created' : 'Wrote'} ${result.rel} (${result.bytes} bytes).\n\n${result.diff}\n\nShip it with self_deploy.`,
          data: result,
        };
      }
      if (action === 'replace') {
        const file = requireStr(args, 'path');
        const result = await self.replace(file, str(args, 'find', ''), str(args, 'replace_with', ''), args?.all === true);
        return {
          output: `Replaced ${result.replaced} occurrence(s) in ${result.rel}.\n\n${result.diff}\n\nShip it with self_deploy.`,
          data: result,
        };
      }
      if (action === 'delete') {
        const result = await self.remove(requireStr(args, 'path'));
        return { output: `Deleted ${result.rel}.\n\n${result.diff}\n\nShip it with self_deploy.`, data: result };
      }
      if (action === 'discard') {
        const result = await self.reset();
        return {
          output: `Discarded ${result.discarded.length} change(s): ${result.discarded.join(', ') || '(none)'}. HEAD is ${result.head}.`,
          data: result,
        };
      }
      throw new ToolError(`Unknown action "${action}". Use one of: ${ACTIONS_EDIT.join(', ')}.`);
    },
  };

  const deployTool: AgentTool = {
    name: 'self_deploy',
    description:
      'Ship the changes in the product checkout: commit them, push them to the branch the deployment builds from, and let the host rebuild. '
      + 'This restarts the site, so it announces the restart in the chat first. '
      + 'Call it only after the change is verified with self_source (read the file back or check the diff), and never to "see if it works" - '
      + 'a failed build takes the site down until the next commit.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit subject: what changed and why, in one line.' },
        wait_seconds: {
          type: 'integer',
          description: 'How long to wait after announcing the restart before pushing (0-60, default 20), so the announcement is seen first.',
        },
      },
      required: ['message'],
    },
    kind: 'write',
    modes: ['build'],
    async preview(args, ctx): Promise<ToolPreview> {
      assertOwner(ctx);
      const message = str(args, 'message').trim() || 'Fix from inside the product';
      const dirty = await self.dirtyPaths();
      return {
        title: 'Deploy the product from inside the product',
        summary: `Commit and push "${message}" to ${self.branch}, which restarts the site.`,
        details: `${dirty.length} file(s) changed: ${dirty.slice(0, 15).join(', ') || '(none)'}\nRepository: ${self.repoUrl}\nCredential: ${self.canPush ? 'configured' : 'MISSING'}`,
        kind: 'write',
      };
    },
    async execute(args, ctx) {
      assertOwner(ctx);
      const message = str(args, 'message').trim() || 'Fix from inside the product';
      const waitSeconds = num(args, 'wait_seconds', 20, 0, 60);
      const files = await self.dirtyPaths();
      if (!files.length) {
        throw new ToolError('Nothing to deploy: the checkout has no changes. Make the change with self_edit first.');
      }
      // Announce before the restart, never as a question: the owner asked the
      // product not to ask him to confirm anything.
      const announceEn =
        `Shipping the fix now: ${message}. The site rebuilds and restarts, so open tabs reconnect in a few minutes. Nothing in this chat is lost.`;
      const announceAr =
        `بنشر التعديل دلوقتي: ${message}. الموقع هيعيد البناء ويشتغل من جديد، فالصفحات المفتوحة هترجع خلال دقايق. مفيش حاجة في الشات هتضيع.`;
      try {
        ctx.emit('notice', {
          code: 'SELF_DEPLOY',
          messageEn: announceEn,
          messageAr: announceAr,
          files,
          waitSeconds,
        });
      } catch {
        /* the announcement is best effort; the deploy still goes */
      }
      if (waitSeconds > 0) await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
      const result = await self.commitAndPush(message);
      const hook = await self.triggerDeployHook();
      const lines = [
        `Pushed ${result.commit.slice(0, 7)} to ${result.branch}.`,
        `Files: ${result.files.join(', ')}`,
        hook.called ? hook.detail : 'The host builds on push; no separate deploy hook was needed.',
        `Commit: ${result.commitUrl}`,
        self.publicUrl ? `The new build appears at ${self.publicUrl} in a few minutes.` : '',
        'Verify the result on the live site before telling the user it is fixed.',
      ].filter(Boolean);
      return { output: lines.join('\n'), data: { ...result, hook } };
    },
  };

  return [sourceTool, editTool, deployTool];
}
