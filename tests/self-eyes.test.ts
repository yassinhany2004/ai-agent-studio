import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SelfService } from '../server/self/service';
import { SESSION_COOKIE_NAME, agentCookie, describeSignedIn, mintAgentSession } from '../server/self/browse';
import { makeTmpDir, rmrf } from './helpers';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

describe('the agent can see its own product', () => {
  it('mints a short-lived session that is stored hashed and marked as the agent', async () => {
    const created: Array<{ tokenHash: string; userId: string; expiresAt: number; source?: string }> = [];
    const store = { createAuthSession: async (input: any) => void created.push(input) };
    const session = await mintAgentSession(store, 'usr_owner');
    expect(created).toHaveLength(1);
    expect(created[0].source).toBe('agent');
    expect(created[0].userId).toBe('usr_owner');
    expect(created[0].expiresAt - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000);
    // The raw token never lands in the database, only its hash.
    expect(created[0].tokenHash).toBe(crypto.createHash('sha256').update(session.token).digest('hex'));
    expect(JSON.stringify(created[0])).not.toContain(session.token);
  });

  it('caps a longer lifetime instead of trusting the caller', async () => {
    const created: Array<{ expiresAt: number }> = [];
    await mintAgentSession({ createAuthSession: async (input: any) => void created.push(input) }, 'usr_owner', 99 * 60_000);
    expect(created[0].expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60_000 + 1000);
  });

  it('binds the cookie to the host, HttpOnly, Secure only over https', async () => {
    const session = await mintAgentSession({ createAuthSession: async () => undefined }, 'usr_owner');
    const cookie = agentCookie('https://ai-agent-studio.example.test/', SESSION_COOKIE_NAME, session);
    expect(cookie.name).toBe('aias_session');
    expect(cookie.domain).toBe('ai-agent-studio.example.test');
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.secure).toBe(true);
    expect(cookie.sameSite).toBe('Strict');
    expect(agentCookie('http://127.0.0.1:8787', SESSION_COOKIE_NAME, session).secure).toBe(false);
  });

  it('reports who the page is signed in as', () => {
    expect(describeSignedIn({ user: { email: 'yisne555@gmail.com', isOwner: true } })).toBe('signed in as yisne555@gmail.com (the owner)');
    expect(describeSignedIn(null)).toBe('not signed in');
  });

  it('puts the source in the workspace, without node_modules, once per commit', async () => {
    const root = makeTmpDir('aias-eyes-');
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    git(['init', '--bare', '-b', 'main', remote], root);
    git(['clone', remote, seed], root);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-b', 'main'], seed);
    fs.mkdirSync(path.join(seed, 'server'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'server', 'app.ts'), 'export const app = 1;\n');
    fs.mkdirSync(path.join(seed, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'node_modules', 'x', 'big.js'), 'noise\n');
    git(['add', '-A'], seed);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'v1'], seed);
    git(['push', 'origin', 'HEAD:main'], seed);

    const self = new SelfService({
      dataDir: path.join(root, 'data'),
      appDir: seed,
      env: {
        PATH: process.env.PATH,
        AI_AGENT_STUDIO_SELF_REPO_URL: remote,
        AI_AGENT_STUDIO_SELF_BRANCH: 'main',
      } as unknown as NodeJS.ProcessEnv,
    });
    const workspace = path.join(root, 'workspace');
    const first = await self.seedWorkspace(workspace);
    expect(first.seeded).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'product-source', 'server', 'app.ts'))).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'product-source', 'node_modules'))).toBe(false);
    const again = await self.seedWorkspace(workspace);
    expect(again.seeded).toBe(false);
    rmrf(root);
  });
});
