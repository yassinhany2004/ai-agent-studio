import { afterEach, describe, expect, it } from 'vitest';
import { StudioDB } from '../server/db';
import { Vault } from '../server/crypto';
import { ProviderService } from '../server/providers/service';
import { loadFreeProvider, type FreeProviderConfig } from '../server/config';
import {
  STUDIO_FREE_ENABLED_SETTING,
  STUDIO_FREE_PROVIDER_ID,
  consumeStudioFreeReply,
  ensureStudioFreeProvider,
  studioFreeDay,
  studioFreeLimits,
  studioFreeStatus,
} from '../server/studioFree';
import { makeTmpDir, rmrf, openTestDb } from './helpers';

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
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup(free: Partial<FreeProviderConfig> = {}) {
  const dir = makeTmpDir('aias-free-');
  dirs.push(dir);
  const db = await openTestDb(dir);
  dbs.push(db);
  const vault = new Vault(dir, 'a'.repeat(64));
  const config: FreeProviderConfig = {
    key: 'sk-studio-secret-value',
    baseUrl: 'https://api.example.test/v1',
    protocol: 'openai',
    models: ['free-mini'],
    perAccountDaily: 2,
    serverDaily: 3,
    name: 'Free (studio key)',
    ...free,
  };
  const svc = new ProviderService(db, vault, config);
  return { dir, db, vault, config, svc };
}

describe('studio free provider: configuration', () => {
  it('reads the key and limits from the environment, defaulting the rest', () => {
    const cfg = loadFreeProvider({
      AI_AGENT_STUDIO_FREE_PROVIDER_KEY: '  sk-test  ',
      AI_AGENT_STUDIO_FREE_PROVIDER_PER_ACCOUNT_DAILY: '7',
      AI_AGENT_STUDIO_FREE_PROVIDER_SERVER_DAILY: '0',
    } as NodeJS.ProcessEnv);
    expect(cfg.key).toBe('sk-test');
    expect(cfg.baseUrl).toBe('https://api.openai.com/v1');
    expect(cfg.protocol).toBe('openai');
    expect(cfg.models).toEqual(['gpt-4o-mini']);
    expect(cfg.perAccountDaily).toBe(7);
    // A zero ceiling is not a ceiling: it falls back to the default.
    expect(cfg.serverDaily).toBe(200);
  });

  it('does not exist without a key', async () => {
    const { db, svc, config } = await setup({ key: '' });
    const created = await ensureStudioFreeProvider(db, { freeProvider: config });
    expect(created).toBeNull();
    expect(await db.getProviderRow(STUDIO_FREE_PROVIDER_ID)).toBeNull();
    // Even if the row exists from an earlier boot, it is not offered.
    await db.ensureSharedProviderRow({ id: STUDIO_FREE_PROVIDER_ID, name: 'x', baseUrl: 'https://api.example.test/v1', protocol: 'openai' });
    await db.setSetting(STUDIO_FREE_ENABLED_SETTING, '1');
    expect((await svc.listProviders(null)).some((p) => p.id === STUDIO_FREE_PROVIDER_ID)).toBe(false);
    expect((await studioFreeStatus(db, { freeProvider: config })).available).toBe(false);
  });

  it('is created shared, keyless in the database, and hidden until switched on', async () => {
    const { db, svc, config } = await setup();
    const row = await ensureStudioFreeProvider(db, { freeProvider: config });
    expect(row?.id).toBe(STUDIO_FREE_PROVIDER_ID);
    expect(row?.shared).toBe(1);
    // The key never reaches the database.
    expect(row?.api_key_enc).toBe('');
    expect(row?.key_hint).toBe('');
    expect(JSON.stringify(row)).not.toContain('sk-studio-secret-value');

    // Off by default: not in the picker, and its models are not listed.
    expect((await svc.listProviders(null)).some((p) => p.id === STUDIO_FREE_PROVIDER_ID)).toBe(false);
    expect((await svc.listModels(undefined, null)).some((m) => m.providerId === STUDIO_FREE_PROVIDER_ID)).toBe(false);

    // Switched on by the owner: it appears, with no key material in its public shape.
    await db.setSetting(STUDIO_FREE_ENABLED_SETTING, '1');
    const listed = (await svc.listProviders(null)).find((p) => p.id === STUDIO_FREE_PROVIDER_ID)!;
    expect(listed).toBeTruthy();
    expect(listed.name).toBe('Free (studio key)');
    expect(listed.shared).toBe(true);
    expect(listed.hasKey).toBe(true);
    expect(listed.keyHint).toBe('');
    expect(JSON.stringify(listed)).not.toContain('sk-studio-secret-value');
    const models = (await svc.listModels(undefined, null)).filter((m) => m.providerId === STUDIO_FREE_PROVIDER_ID);
    expect(models.map((m) => m.modelId)).toEqual(['free-mini']);
    expect(models[0].toolCalling).toBe(false);
  });

  it('spends the key from the environment, and refuses use while switched off', async () => {
    const { db, svc, config } = await setup();
    await ensureStudioFreeProvider(db, { freeProvider: config });
    const row = (await db.getProviderRow(STUDIO_FREE_PROVIDER_ID))!;
    expect((await svc.resolveConfig(row)).apiKey).toBe('sk-studio-secret-value');
    expect((await svc.resolveConfig(row)).baseUrl).toBe('https://api.example.test/v1');

    await expect(svc.resolveModelForRun(STUDIO_FREE_PROVIDER_ID, 'free-mini', null)).rejects.toThrow(/turned off/i);

    await db.setSetting(STUDIO_FREE_ENABLED_SETTING, '1');
    const resolved = await svc.resolveModelForRun(STUDIO_FREE_PROVIDER_ID, 'free-mini', null);
    expect(resolved.config.apiKey).toBe('sk-studio-secret-value');
  });

  it('cannot be edited, re-pointed, deleted or re-fetched from the panel', async () => {
    const { db, svc, config } = await setup();
    await ensureStudioFreeProvider(db, { freeProvider: config });
    await expect(svc.updateProvider(STUDIO_FREE_PROVIDER_ID, { baseUrl: 'https://evil.test/v1' })).rejects.toThrow(/environment/i);
    await expect(svc.deleteProvider(STUDIO_FREE_PROVIDER_ID)).rejects.toThrow(/environment/i);
    await expect(svc.fetchAndStoreModelsAsync(STUDIO_FREE_PROVIDER_ID)).rejects.toThrow(/environment/i);
    expect((await db.getProviderRow(STUDIO_FREE_PROVIDER_ID))!.base_url).toBe('https://api.example.test/v1');
  });
});

describe('studio free provider: daily allowance', () => {
  it('caps each account, and the server ceiling is the second guard', async () => {
    const { db } = await setup();
    const owner = await db.createUser({ email: 'owner@test.dev', name: 'Owner', passwordHash: 'x', isOwner: true });
    const a = await db.createUser({ email: 'a@test.dev', name: 'A', passwordHash: 'x' });
    const b = await db.createUser({ email: 'b@test.dev', name: 'B', passwordHash: 'x' });
    const limits = studioFreeLimits({ freeProvider: { perAccountDaily: 2, serverDaily: 3 } as FreeProviderConfig });

    expect((await consumeStudioFreeReply(db, a.id, limits)).allowed).toBe(true);
    expect((await consumeStudioFreeReply(db, a.id, limits)).allowed).toBe(true);
    const third = await consumeStudioFreeReply(db, a.id, limits);
    expect(third.allowed).toBe(false);
    expect(third.reason).toBe('account');

    // Another account still gets its own allowance until the server ceiling hits.
    expect((await consumeStudioFreeReply(db, b.id, limits)).allowed).toBe(true);
    const serverCap = await consumeStudioFreeReply(db, b.id, limits);
    expect(serverCap.allowed).toBe(false);
    expect(serverCap.reason).toBe('server');

    // The owner is not capped per account, only by the server ceiling.
    const ownerUse = await consumeStudioFreeReply(db, owner.id, limits);
    expect(ownerUse.allowed).toBe(false);
    expect(ownerUse.reason).toBe('server');
  });

  it('counts in the database, so a restart does not reset the day', async () => {
    const dir = makeTmpDir('aias-free-persist-');
    dirs.push(dir);
    const db = await openTestDb(dir);
    const limits = { perAccountDaily: 1, serverDaily: 10 };
    const day = studioFreeDay();
    await db.addStudioFreeReply('usr_x', day);
    await db.close();

    const again = await openTestDb(dir);
    dbs.push(again);
    expect(await again.getStudioFreeUsed('usr_x', day)).toBe(1);
    expect(await again.getStudioFreeDayTotal(day)).toBe(1);
    const decision = await consumeStudioFreeReply(again, 'usr_x', limits);
    // No account row exists for that id, so it is treated like the local
    // install: the server ceiling still applies and the reply is counted.
    expect(decision.allowed).toBe(true);
    expect(await again.getStudioFreeUsed('usr_x', day)).toBe(2);
  });
});
