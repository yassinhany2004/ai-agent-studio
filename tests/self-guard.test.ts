import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SelfService } from '../server/self/service';
import { makeTmpDir, rmrf } from './helpers';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** A stand-in for the live site: the two checks the probe makes. */
function fakeSite() {
  const state = { shell: true };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/about') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ appName: 'AI Agent Studio', version: '1.0.0' }));
      return;
    }
    res.writeHead(state.shell ? 200 : 500, { 'content-type': 'text/html' });
    res.end(state.shell ? '<!doctype html><html><body><div id="root"></div><script src="/boot-guard.js"></script></body></html>' : 'boom');
  });
  return { state, server };
}

describe('the guard around a self-deploy', () => {
  let root = '';
  let remote = '';
  let self: SelfService;
  let site: ReturnType<typeof fakeSite>;
  let port = 0;

  beforeAll(async () => {
    site = fakeSite();
    await new Promise<void>((resolve) => site.server.listen(0, '127.0.0.1', resolve));
    port = (site.server.address() as { port: number }).port;

    root = makeTmpDir('aias-guard-');
    remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    git(['init', '--bare', '-b', 'main', remote], root);
    git(['clone', remote, seed], root);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-b', 'main'], seed);
    fs.writeFileSync(path.join(seed, 'index.html'), 'v1\n');
    git(['add', '-A'], seed);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'v1'], seed);
    git(['push', 'origin', 'HEAD:main'], seed);

    self = new SelfService({
      dataDir: path.join(root, 'data'),
      appDir: seed,
      env: {
        PATH: process.env.PATH,
        AI_AGENT_STUDIO_SELF_REPO_URL: remote,
        AI_AGENT_STUDIO_SELF_BRANCH: 'main',
        AI_AGENT_STUDIO_SELF_GIT_TOKEN: 'test-token',
        AI_AGENT_STUDIO_PUBLIC_URL: `http://127.0.0.1:${port}`,
      } as unknown as NodeJS.ProcessEnv,
    });
    await self.sync();
  });

  afterAll(() => {
    site?.server.close();
    if (root) rmrf(root);
  });

  it('passes only when the API identifies the app and the page carries the shell', async () => {
    site.state.shell = true;
    const ok = await self.healthCheck();
    expect(ok.ok).toBe(true);
    expect(ok.checked.join(' ')).toContain('/api/about');
    expect(ok.checked.join(' ')).toContain('/ -> 200');
  });

  it('fails when the page answers but the shell is missing', async () => {
    site.state.shell = false;
    const broken = await self.healthCheck();
    expect(broken.ok).toBe(false);
    expect(broken.detail).toMatch(/500|shell/);
    site.state.shell = true;
  });

  it('treats a deployment with no public URL as nothing to probe, not a failure', async () => {
    const blind = new SelfService({ dataDir: path.join(root, 'blind'), env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect((await blind.healthCheck()).ok).toBe(true);
  });

  it('records the last known-good commit so it survives the process', async () => {
    const head = await self.head();
    await self.recordGood(head);
    expect((await self.lastGood())?.sha).toBe(head);
    const fresh = new SelfService({ dataDir: path.join(root, 'data'), env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect((await fresh.lastGood())?.sha).toBe(head);
  });

  it('reverts a bad commit on the deployed branch', async () => {
    fs.writeFileSync(path.join(self.checkoutDir, 'index.html'), 'v2 broken\n');
    const bad = await self.commitAndPush('v2');
    expect(git(['show', 'main:index.html'], remote).trim()).toBe('v2 broken');
    const revert = await self.revertCommit(bad.commit, 'the site did not come back');
    expect(git(['show', 'main:index.html'], remote).trim()).toBe('v1');
    expect(revert.commit).not.toBe(bad.commit);
  });

  it('rolls back to a known commit without rewriting history', async () => {
    const good = (await self.lastGood())?.sha || '';
    fs.writeFileSync(path.join(self.checkoutDir, 'index.html'), 'v3 also broken\n');
    await self.commitAndPush('v3');
    const back = await self.restoreTo(good, 'rollback: back to the good one');
    expect(git(['show', 'main:index.html'], remote).trim()).toBe('v1');
    expect(back.files).toEqual(['index.html']);
    // The bad commit stays in history: the rollback is a new commit on top.
    expect(git(['log', '--oneline', 'main'], remote)).toContain('v3');
  });
});
