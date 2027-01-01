import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SelfService } from '../server/self/service';
import { makeTmpDir, rmrf } from './helpers';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * A throwaway repository standing in for the product: one bare remote, one
 * commit on main, and a data directory for the checkout.
 */
function fixture(token = 'test-token') {
  const root = makeTmpDir('aias-self-');
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  git(['init', '--bare', '-b', 'main', remote], root);
  git(['clone', remote, seed], root);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'checkout', '-b', 'main'], seed);
  fs.mkdirSync(path.join(seed, 'public'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'public', 'index.html'), '<header class="app-header">Nool</header>\n');
  git(['add', '-A'], seed);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], seed);
  git(['push', 'origin', 'HEAD:main'], seed);
  const self = new SelfService({
    dataDir: path.join(root, 'data'),
    appDir: seed,
    env: {
      PATH: process.env.PATH,
      AI_AGENT_STUDIO_SELF_REPO_URL: remote,
      AI_AGENT_STUDIO_SELF_BRANCH: 'main',
      AI_AGENT_STUDIO_SELF_GIT_TOKEN: token,
    } as unknown as NodeJS.ProcessEnv,
  });
  return { root, remote, seed, self };
}

describe('the product working on its own source', () => {
  it('clones the repository, then reads and searches it', async () => {
    const { root, self } = fixture();
    try {
      expect((await self.status()).checkoutExists).toBe(false);
      const synced = await self.sync();
      expect(synced.cloned).toBe(true);
      expect(synced.head).toMatch(/^[0-9a-f]{7,}$/);
      const listing = await self.list('');
      expect(listing.entries).toContain('public/index.html');
      const read = await self.read('public/index.html');
      expect(read.text).toContain('app-header');
      const found = await self.search('app-header');
      expect(found.hits[0]).toContain('public/index.html:1:');
    } finally {
      rmrf(root);
    }
  });

  it('edits a file, shows the diff, and pushes it to the deployed branch', async () => {
    const { root, remote, self } = fixture();
    try {
      await self.sync();
      const written = await self.write('public/index.html', '<header class="app-header fixed">Nool</header>\n');
      expect(written.created).toBe(false);
      expect(written.diff).toContain('+<header class="app-header fixed">Nool</header>');
      const replaced = await self.replace('public/index.html', 'fixed', 'nool');
      expect(replaced.replaced).toBe(1);
      const pending = await self.diff();
      expect(pending.files).toEqual(['public/index.html']);
      const pushed = await self.commitAndPush('Header no longer overlaps on a phone');
      expect(pushed.pushed).toBe(true);
      // The commit really is on the branch the deployment builds from.
      expect(git(['log', '--oneline', '-1', 'main'], remote)).toContain('Header no longer overlaps');
      expect(await self.dirtyPaths()).toEqual([]);
    } finally {
      rmrf(root);
    }
  });

  it('keeps uncommitted work when a sync runs', async () => {
    const { root, self } = fixture();
    try {
      await self.sync();
      await self.write('public/index.html', '<header>changed</header>\n');
      const again = await self.sync();
      expect(again.updated).toBe(false);
      expect(again.dirty).toEqual(['public/index.html']);
      expect(fs.readFileSync(path.join(self.checkoutDir, 'public/index.html'), 'utf8')).toContain('changed');
    } finally {
      rmrf(root);
    }
  });

  it('refuses paths outside the source it owns', async () => {
    const { root, self } = fixture();
    try {
      await self.sync();
      expect(() => self.resolve('../escape.txt')).toThrow(/leave the repository/);
      expect(() => self.resolve('/etc/passwd')).toThrow(/relative to the repository root/);
      expect(() => self.resolve('node_modules/pkg/index.js')).toThrow(/not part of the source/);
      expect(() => self.resolve('.env')).toThrow(/secret file/);
      expect(() => self.resolve('data/studio.sqlite')).toThrow(/not part of the source/);
    } finally {
      rmrf(root);
    }
  });

  it('says exactly what is missing when it cannot push', async () => {
    const { root, self } = fixture('');
    try {
      await self.sync();
      await self.write('public/index.html', '<header>no credential</header>\n');
      expect(self.canPush).toBe(false);
      await expect(self.commitAndPush('needs a token')).rejects.toThrow(/AI_AGENT_STUDIO_SELF_GIT_TOKEN/);
      // The change is still there, so nothing is lost while the credential is fixed.
      expect(await self.dirtyPaths()).toEqual(['public/index.html']);
    } finally {
      rmrf(root);
    }
  });

  it('has nothing to deploy when the checkout is clean', async () => {
    const { root, self } = fixture();
    try {
      await self.sync();
      await expect(self.commitAndPush('nothing')).rejects.toThrow(/nothing to deploy/i);
    } finally {
      rmrf(root);
    }
  });
});
