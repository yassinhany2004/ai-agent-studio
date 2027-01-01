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
import { isDeploymentOwner, type OwnerLookup } from '../self/owner';
import { agentCookie, describeSignedIn, SESSION_COOKIE_NAME, type MintedAgentSession } from '../self/browse';

const ACTIONS_READ = ['status', 'sync', 'list', 'read', 'search', 'diff', 'workspace'] as const;
const ACTIONS_EDIT = ['write', 'replace', 'delete', 'discard'] as const;

/**
 * The deployment owner, resolved from the session's account. A session stores
 * the id of the account that made it, owner included, so the answer comes from
 * the account row - not from the session looking special.
 */
export type IsOwner = (ownerId: string | null) => Promise<boolean>;

async function assertOwner(ctx: ToolRuntime, isOwner: IsOwner): Promise<void> {
  if (await isOwner(ctx.ownerId ?? null)) return;
  throw new ToolError(
    'This chat is not the account that owns this deployment, so it cannot change the product\'s own source. '
    + 'The owner can: sign in as the deployment owner and ask again. Ordinary workspace tools still work here.',
  );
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

/** One line about whether the edit is safe from the next deploy. */
function snapshotNote(snap: { pushed: boolean; branch: string; detail: string } | null): string {
  if (!snap) return 'This edit is not snapshotted: a deploy before self_deploy will erase it.';
  return snap.pushed
    ? `Snapshot pushed to ${snap.branch}, so a deploy before you ship this will not lose it.`
    : `Not snapshotted: ${snap.detail}`;
}

function requireStr(args: Record<string, any>, key: string): string {
  const value = str(args, key).trim();
  if (!value) throw new ToolError(`"${key}" is required.`);
  return value;
}

const STATUS_HINT = 'If the checkout does not exist yet, action "sync" creates it.';

export interface SelfBrowser {
  open(sessionId: string, ownerId: string | null, url: string): Promise<{ url: string; title: string; text: string }>;
  read(sessionId: string, ownerId: string | null, limit?: number): Promise<string>;
  evaluate(sessionId: string, ownerId: string | null, expression: string): Promise<any>;
  signInWithCookie(
    sessionId: string,
    ownerId: string | null,
    cookie: { name: string; value: string; domain: string; path?: string; httpOnly?: boolean; secure?: boolean; sameSite?: string; expires?: number },
  ): Promise<boolean>;
}

export function createSelfTools(deps: {
  self: SelfService;
  isOwner?: IsOwner;
  ownerLookup?: OwnerLookup;
  adminEmails?: string[];
  /** The chat's own browser, for looking at the running product. */
  browser?: SelfBrowser;
  /** Mints a short-lived session for the agent's own account. */
  mintSession?: (userId: string) => Promise<MintedAgentSession>;
}): AgentTool[] {
  const self = deps.self;
  // Without a lookup the only safe answer for an identified account is "no":
  // a deployment with no accounts at all still passes, so local use is unchanged.
  const isOwner: IsOwner = deps.isOwner
    ?? ((ownerId: string | null) => isDeploymentOwner({ ownerId, lookup: deps.ownerLookup, adminEmails: deps.adminEmails }));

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
      await assertOwner(ctx, isOwner);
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
      await assertOwner(ctx, isOwner);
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
      if (action === 'workspace') {
        const seeded = await self.seedWorkspace(ctx.workspaceDir);
        return {
          output: `${seeded.note}\nSource at ${seeded.dir}${seeded.head ? ` (commit ${seeded.head.slice(0, 7)})` : ''}. Read it with the ordinary file tools.`,
          data: seeded,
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
      await assertOwner(ctx, isOwner);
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
      await assertOwner(ctx, isOwner);
      const action = (str(args, 'action', '') || '').trim();
      if (action === 'write') {
        const file = requireStr(args, 'path');
        const result = await self.write(file, str(args, 'content', ''));
        const snap = await self.snapshotWork().catch(() => null);
        return {
          output: `${result.created ? 'Created' : 'Wrote'} ${result.rel} (${result.bytes} bytes).\n\n${result.diff}\n\n${snapshotNote(snap)}\n\nShip it with self_deploy.`,
          data: { ...result, snapshot: snap },
        };
      }
      if (action === 'replace') {
        const file = requireStr(args, 'path');
        const result = await self.replace(file, str(args, 'find', ''), str(args, 'replace_with', ''), args?.all === true);
        const snap = await self.snapshotWork().catch(() => null);
        return {
          output: `Replaced ${result.replaced} occurrence(s) in ${result.rel}.\n\n${result.diff}\n\n${snapshotNote(snap)}\n\nShip it with self_deploy.`,
          data: { ...result, snapshot: snap },
        };
      }
      if (action === 'delete') {
        const result = await self.remove(requireStr(args, 'path'));
        const snap = await self.snapshotWork().catch(() => null);
        return { output: `Deleted ${result.rel}.\n\n${result.diff}\n\n${snapshotNote(snap)}\n\nShip it with self_deploy.`, data: { ...result, snapshot: snap } };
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
      + 'This restarts the site, so it announces the restart in the chat first, then watches the live site until it answers with the app shell. '
      + 'If the site does not come back, it reverts its own commit and says so loudly - a deploy that compiles and still breaks the page is undone, not left for someone to notice. '
      + 'Call it only after the change is verified with self_source (read the file back or check the diff).',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit subject: what changed and why, in one line.' },
        wait_seconds: {
          type: 'integer',
          description: 'How long to wait after announcing the restart before pushing (0-60, default 20), so the announcement is seen first.',
        },
        health_timeout_seconds: {
          type: 'integer',
          description: 'How long to watch the live site for after the push before calling the deploy broken (60-600, default 300). A free instance can take a minute to wake.',
        },
      },
      required: ['message'],
    },
    kind: 'write',
    modes: ['build'],
    async preview(args, ctx): Promise<ToolPreview> {
      await assertOwner(ctx, isOwner);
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
      await assertOwner(ctx, isOwner);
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
      const healthSeconds = num(args, 'health_timeout_seconds', 300, 60, 600);
      const result = await self.commitAndPush(message);
      const hook = await self.triggerDeployHook();
      const head = [
        `Pushed ${result.commit.slice(0, 7)} to ${result.branch}.`,
        `Files: ${result.files.join(', ')}`,
        hook.called ? hook.detail : 'The host builds on push; no separate deploy hook was needed.',
        `Commit: ${result.commitUrl}`,
      ].filter(Boolean);

      // Watch the live site, because "the build passed" is not "the site works".
      const health = await self.waitForHealthy({ timeoutMs: healthSeconds * 1000 });
      if (health.ok) {
        await self.recordGood(result.commit);
        head.push(
          `Live: the site answered after ${Math.round(health.waitedMs / 1000)}s (${health.report.checked.join('; ')}).`,
          `${health.report.detail} This is the last known-good commit; self_rollback returns here.`,
        );
        return { output: head.join('\n'), data: { ...result, hook, health: health.report, live: true } };
      }

      // It compiled and it did not serve. Undo it, loudly.
      const reason = `the live site did not come back healthy within ${healthSeconds}s (${health.report.detail})`;
      const rollbackEn =
        `Rolling back: the deploy of ${result.commit.slice(0, 7)} built but the site did not come back (${health.report.detail}). `
        + 'I am reverting my own commit now, so the previous version serves again.';
      const rollbackAr =
        `برجّع التعديل: النسخة اللي نشرتها (${result.commit.slice(0, 7)}) اتبنت بس الموقع مرجعش شغّال (${health.report.detail}). `
        + 'بألغي الكوميت دلوقتي، فالنسخة اللي قبله هي اللي هتشتغل تاني.';
      try {
        ctx.emit('notice', {
          code: 'SELF_ROLLBACK',
          reason,
          commit: result.commit,
          checks: health.report.checked,
          messageEn: rollbackEn,
          messageAr: rollbackAr,
        });
      } catch {
        /* the announcement is best effort; the revert still goes */
      }
      let revert: { commit: string; reverted: string } | null = null;
      let revertError = '';
      let after: { ok: boolean; report: { detail: string; checked: string[] }; waitedMs: number } | null = null;
      try {
        revert = await self.revertCommit(result.commit, reason);
        after = await self.waitForHealthy({ timeoutMs: 240_000 });
      } catch (err) {
        revertError = (err as Error)?.message || 'the revert failed';
      }
      const lines = [
        ...head,
        `BROKEN: ${reason}.`,
        `Checks: ${health.report.checked.join('; ')}`,
        revert
          ? `Reverted in ${revert.commit.slice(0, 7)}, so the previous version is the one being built again.`
          : `The revert did not go through: ${revertError}. The broken commit is still the newest one on ${result.branch}; a human needs to revert it.`,
        after
          ? after.ok
            ? `After the revert the site answered again (${after.report.detail}).`
            : `After the revert the site still does not answer (${after.report.detail}). This is now a real outage, not a bad deploy.`
          : '',
        'Tell the user plainly that the change was undone and the site is back on the previous version. Do not describe it as a success.',
      ].filter(Boolean);
      return {
        output: lines.join('\n'),
        data: { ...result, hook, health: health.report, live: false, rolledBack: !!revert, revert, after: after?.report ?? null },
      };
    },
  };

  /**
   * The agent's eyes on its own product. Opens a page on this deployment with a
   * session the app mints for the agent's own account, so a signed-in screen is
   * a signed-in screen and not a login form. The token is written into the
   * browser by the server and never appears in the output.
   */
  const browseTool: AgentTool = {
    name: 'product_browse',
    description:
      'Open a page of this product, as the owner, in the chat browser - the signed-in app, not a login screen. '
      + 'Use it to see what the product actually looks like and to check a change after deploying it. '
      + 'The session is minted for this chat, lasts minutes, and cannot be read out of the page. '
      + 'Give a path like "/" or "/chat" (the deployment URL is added for you).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path on this deployment, e.g. "/" or "/settings". Defaults to "/".' },
        signed_in: { type: 'boolean', description: 'Mint a session and sign in first (default true).' },
      },
      required: [],
    },
    kind: 'network',
    modes: ['plan', 'build'],
    async preview(args, ctx): Promise<ToolPreview> {
      await assertOwner(ctx, isOwner);
      const target = str(args, 'path', '/') || '/';
      return {
        title: `Look at the product: ${target}`,
        summary: `Open ${self.publicUrl || 'this deployment'}${target} in the chat browser${args?.signed_in === false ? '' : ', signed in as the owner'}.`,
        kind: 'network',
      };
    },
    async execute(args, ctx) {
      await assertOwner(ctx, isOwner);
      if (!deps.browser) throw new ToolError('No browser provider is configured on this server, so the product cannot be opened here.');
      if (!deps.mintSession) throw new ToolError('This deployment cannot mint a session for the agent, so only public pages are reachable.');
      const base = String(self.publicUrl || '').trim();
      if (!base) throw new ToolError('No public URL is configured for this deployment (AI_AGENT_STUDIO_PUBLIC_URL), so there is no address to open.');
      const ownerId = ctx.ownerId ?? null;
      if (!ownerId) throw new ToolError('This deployment has no accounts, so there is no session to sign in with. Use browser_open for public pages.');
      const signedIn = args?.signed_in !== false;
      let note = 'Opened signed out.';
      if (signedIn) {
        const session = await deps.mintSession(ownerId);
        const cookie = agentCookie(base, SESSION_COOKIE_NAME, session);
        const ok = await deps.browser.signInWithCookie(ctx.sessionId, ownerId, cookie);
        note = ok
          ? `Signed in with a session minted for this chat; it expires in ${Math.max(1, Math.round((session.expiresAt - Date.now()) / 60000))} minutes.`
          : 'The browser refused the session cookie, so this page may be signed out.';
      }
      const target = new URL(str(args, 'path', '/') || '/', base.endsWith('/') ? base : `${base}/`).toString();
      const page = await deps.browser.open(ctx.sessionId, ownerId, target);
      const status = await deps.browser
        .evaluate(ctx.sessionId, ownerId, "fetch('/api/auth/status',{credentials:'same-origin'}).then(r=>r.json()).catch(()=>null)")
        .catch(() => null);
      const who = describeSignedIn(status);
      return {
        output: [
          `${page.title || target}`,
          page.url,
          note,
          `Session: ${who}.`,
          '',
          page.text || '(the page rendered nothing to read)',
        ].join('\n'),
        data: { url: page.url, title: page.title, signedIn: who, note },
      };
    },
  };

  const rollbackTool: AgentTool = {
    name: 'self_rollback',
    description:
      'Put the product back on the last commit the live site was seen serving. Use it when a deploy broke something the probe did not catch, '
      + 'when the site is visibly wrong after a change, or when the user says "go back". It commits the restored tree as a new commit and pushes it, '
      + 'so history is never rewritten, then watches the site until it answers again.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'A commit sha to go back to. Defaults to the recorded last known-good commit.' },
        reason: { type: 'string', description: 'One line on why, for the commit message and the report.' },
        health_timeout_seconds: {
          type: 'integer',
          description: 'How long to watch the site afterwards (60-600, default 300).',
        },
      },
      required: [],
    },
    kind: 'write',
    modes: ['build'],
    async preview(args, ctx): Promise<ToolPreview> {
      await assertOwner(ctx, isOwner);
      const target = str(args, 'to').trim();
      const good = await self.lastGood();
      return {
        title: 'Roll the product back',
        summary: target
          ? `Restore the tree at ${target.slice(0, 7)} as a new commit and deploy it.`
          : good
            ? `Restore the last known-good commit ${good.sha.slice(0, 7)} as a new commit and deploy it.`
            : 'No known-good commit recorded yet: pass a sha to roll back to.',
        details: `Repository: ${self.repoUrl} (${self.branch})`,
        kind: 'write',
      };
    },
    async execute(args, ctx) {
      await assertOwner(ctx, isOwner);
      const asked = str(args, 'to').trim();
      const good = await self.lastGood();
      const target = asked || good?.sha || '';
      if (!target) {
        throw new ToolError(
          'No known-good commit is recorded yet and no sha was given, so there is nothing to roll back to. '
          + 'A commit becomes known-good the first time a deploy passes the live check. Pass "to" with a sha from self_source action "status" or the commit list.',
        );
      }
      const reason = str(args, 'reason').trim() || 'the user asked to go back';
      const healthSeconds = num(args, 'health_timeout_seconds', 300, 60, 600);
      const announceEn = `Rolling the product back to ${target.slice(0, 7)}: ${reason}. The site rebuilds and restarts; I will say when it answers again.`;
      const announceAr = `برجّع المنتج للنسخة ${target.slice(0, 7)}: ${reason}. الموقع هيعيد البناء ويشتغل من جديد، وهقولك لما يرجع يشتغل.`;
      try {
        ctx.emit('notice', { code: 'SELF_ROLLBACK_START', target, reason, messageEn: announceEn, messageAr: announceAr });
      } catch {
        /* best effort */
      }
      const result = await self.restoreTo(target, `rollback: back to ${target.slice(0, 7)} - ${reason}`);
      const health = await self.waitForHealthy({ timeoutMs: healthSeconds * 1000 });
      if (health.ok) await self.recordGood(result.commit);
      const lines = [
        `Restored the tree at ${target.slice(0, 7)} as commit ${result.commit.slice(0, 7)} and pushed it to ${self.branch}.`,
        result.files.length ? `Files changed: ${result.files.slice(0, 20).join(', ')}` : 'No files differed, so the tree was already there.',
        health.ok
          ? `Live again after ${Math.round(health.waitedMs / 1000)}s (${health.report.detail}).`
          : `The site still does not answer after ${Math.round(health.waitedMs / 1000)}s (${health.report.detail}). This is an outage, not a bad deploy: tell the user plainly and say a human needs to look.`,
      ];
      return { output: lines.join('\n'), data: { ...result, health: health.report, live: health.ok } };
    },
  };

  return [sourceTool, editTool, deployTool, rollbackTool, browseTool];
}
