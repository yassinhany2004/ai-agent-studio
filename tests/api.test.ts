import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppServices } from '../server/app';
import { makeTmpDir, rmrf, startMock, type MockServer } from './helpers';

const dirs: string[] = [];
const servers: MockServer[] = [];
const closers: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    try {
      await closers.pop()!();
    } catch {
      /* ignore */
    }
  }
  while (servers.length) await servers.pop()!.close();
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup(): Promise<AppServices> {
  const dir = makeTmpDir('aias-api-');
  dirs.push(dir);
  const databaseSchema = process.env.DATABASE_URL ? `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` : undefined;
  const app = await createApp({ dataDir: path.join(dir, 'data'), masterKey: 'd'.repeat(64), distDir: path.join(dir, 'dist'), databaseSchema });
  closers.push(() => app.db.close());
  return app;
}

function syntheticApkBuffer(): Buffer {
  const zip = new AdmZip();
  zip.addFile('AndroidManifest.xml', Buffer.from('<manifest package="com.example.api" />'));
  zip.addFile('classes.dex', Buffer.from('https://api.example.com/v2/items okhttp3/OkHttpClient androidx/work/Worker'));
  zip.addFile('assets/config.json', Buffer.from('{"url":"https://api.example.com/v2/items","key":"' + 'AIza' + 'SyA1234567890abcdefghijklmnopqrstuvw' + '"}'));
  zip.addFile('lib/arm64-v8a/libdemo.so', Buffer.from('ELF'));
  return zip.toBuffer();
}

describe('API: health, errors, security headers', () => {
  it('returns health info, JSON 404 for unknown API routes and no-store-less security headers', async () => {
    const app = await setup();
    const health = await request(app.app).get('/api/health').expect(200);
    expect(health.body).toMatchObject({ ok: true, version: '1.0.0', activeRuns: 0 });
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['referrer-policy']).toBe('no-referrer');
    const nf = await request(app.app).get('/api/does-not-exist').expect(404);
    expect(nf.body.error.code).toBe('NOT_FOUND');
    const bad = await request(app.app).post('/api/providers').send({}).expect(400);
    expect(bad.body.error).toMatchObject({ code: 'NAME_REQUIRED' });
    expect(typeof bad.body.error.message).toBe('string');
    expect(typeof bad.body.error.messageAr).toBe('string');
  });
});

describe('API: providers & models', () => {
  it('creates, tests, fetches models, updates and deletes providers without exposing keys', async () => {
    const app = await setup();
    const secret = 'sk-api-secret-key-987654321';
    const srv = await startMock((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'api-small-mini' }, { id: 'api-large-pro' }] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    servers.push(srv);

    const invalid = await request(app.app)
      .post('/api/providers')
      .send({ name: 'Bad', protocol: 'openai', baseUrl: 'notaurl', apiKey: secret })
      .expect(400);
    expect(invalid.body.error.code).toBe('INVALID_BASE_URL');
    expect(JSON.stringify(invalid.body)).not.toContain(secret);

    const created = await request(app.app)
      .post('/api/providers')
      .send({ name: 'API Mock', protocol: 'openai', baseUrl: `${srv.url}/v1/`, apiKey: secret })
      .expect(201);
    expect(created.body).toMatchObject({ name: 'API Mock', protocol: 'openai', baseUrl: `${srv.url}/v1`, hasKey: true, keyHint: '••••••••4321' });
    expect(JSON.stringify(created.body)).not.toContain(secret);
    const pid = created.body.id;

    const listed = await request(app.app).get('/api/providers').expect(200);
    expect(listed.body).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    expect(listed.body[0].apiKeyEnc).toBeUndefined();

    const test = await request(app.app).post(`/api/providers/${pid}/test`).expect(200);
    expect(test.body.ok).toBe(true);
    expect(test.body.messageEn).toContain('2 models');
    expect(test.body.messageAr).toContain('نموذج');
    expect(JSON.stringify(test.body)).not.toContain(secret);

    const fetched = await request(app.app).post(`/api/providers/${pid}/models/fetch`).expect(200);
    expect(fetched.body.ok).toBe(true);
    expect(fetched.body.models.map((m: any) => m.modelId).sort()).toEqual(['api-large-pro', 'api-small-mini']);

    const models = await request(app.app).get(`/api/models?providerId=${pid}`).expect(200);
    expect(models.body).toHaveLength(2);
    const modelId = models.body[0].id;
    const patched = await request(app.app)
      .patch(`/api/models/${modelId}`)
      .send({ displayName: 'Renamed', temperature: 0.9, maxTokens: 1234, streaming: false, inputPrice: 1.25, outputPrice: 5 })
      .expect(200);
    expect(patched.body).toMatchObject({ displayName: 'Renamed', temperature: 0.9, maxTokens: 1234, streaming: false, inputPrice: 1.25, outputPrice: 5 });

    const manual = await request(app.app).post('/api/models').send({ providerId: pid, modelId: 'manual-model', displayName: 'Manual' }).expect(201);
    expect(manual.body.modelId).toBe('manual-model');
    const badModel = await request(app.app).post('/api/models').send({ providerId: pid, modelId: '' }).expect(400);
    expect(badModel.body.error.code).toBe('MODEL_ID_REQUIRED');
    await request(app.app).delete(`/api/models/${manual.body.id}`).expect(200);
    await request(app.app).delete(`/api/providers/${pid}`).expect(200);
    await request(app.app).get('/api/providers').expect(200).expect([]);
    await request(app.app).post(`/api/providers/${pid}/test`).expect(404);
  });

  it('provider config test endpoint validates input and reports failures with Arabic + English messages', async () => {
    const app = await setup();
    const bad = await request(app.app)
      .post('/api/providers/test')
      .send({ name: 'X', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-123456789' })
      .expect(200);
    expect(bad.body.ok).toBe(false);
    expect(bad.body.messageEn.length).toBeGreaterThan(3);
    expect(bad.body.messageAr.length).toBeGreaterThan(3);
    expect(JSON.stringify(bad.body)).not.toContain('sk-test-123456789');
    const noKey = await request(app.app)
      .post('/api/providers/test')
      .send({ name: 'Claude', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: '' })
      .expect(200);
    expect(noKey.body.ok).toBe(false);
  });
});

describe('API: settings & usage', () => {
  it('patches general settings, validates language, supports utility opt-out and clears cache', async () => {
    const app = await setup();
    const initial = await request(app.app).get('/api/settings').expect(200);
    expect(initial.body).toMatchObject({ language: 'en', userName: 'User', cacheEnabled: true, utilityProviderId: null, utilityModelId: null });
    const patched = await request(app.app).patch('/api/settings').send({ userName: '  Nour  ', language: 'ar' }).expect(200);
    expect(patched.body).toMatchObject({ userName: 'Nour', language: 'ar' });
    const bad = await request(app.app).patch('/api/settings').send({ language: 'fr' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const off = await request(app.app).patch('/api/settings').send({ utilityProviderId: 'off', utilityModelId: null }).expect(200);
    expect(off.body).toMatchObject({ utilityProviderId: 'off', utilityModelId: null });
    const auto = await request(app.app).patch('/api/settings').send({ utilityProviderId: null, utilityModelId: null }).expect(200);
    expect(auto.body).toMatchObject({ utilityProviderId: null, utilityModelId: null });
    const cleared = await request(app.app).post('/api/settings/cache/clear').expect(200);
    expect(cleared.body).toMatchObject({ ok: true, cacheEntries: 0 });
    const dash = await request(app.app).get('/api/usage/dashboard?tzOffset=0').expect(200);
    expect(dash.body).toHaveProperty('today');
    expect(dash.body).toHaveProperty('week');
    expect(dash.body).toHaveProperty('allTime');
    expect(Array.isArray(dash.body.byDay)).toBe(true);
    expect(Array.isArray(dash.body.byProvider)).toBe(true);
    expect(Array.isArray(dash.body.byModel)).toBe(true);
    expect(Array.isArray(dash.body.byPurpose)).toBe(true);
  });
});

describe('API: personas', () => {
  it('seeds the required EN + AR presets and Reverse Engineer personas', async () => {
    const app = await setup();
    const res = await request(app.app).get('/api/personas').expect(200);
    const list = res.body;
    expect(list.length).toBeGreaterThanOrEqual(14);
    const ids = list.map((p: any) => p.id);
    for (const key of ['general', 'developer', 'reviewer', 'teacher', 'writer', 'analyst']) {
      expect(ids).toContain(`builtin-${key}-en`);
      expect(ids).toContain(`builtin-${key}-ar`);
    }
    expect(ids).toContain('builtin-reverse-engineer-en');
    expect(ids).toContain('builtin-reverse-engineer-ar');
    const arGeneral = list.find((p: any) => p.id === 'builtin-general-ar');
    expect(arGeneral.language).toBe('ar');
    expect(arGeneral.systemPrompt).toContain('{{user_name}}');
    const re = list.find((p: any) => p.id === 'builtin-reverse-engineer-en');
    expect(re.enabledSkills).toEqual(expect.arrayContaining(['apk-re-triage']));
    expect(re.toolPermissions.read).toBe('allow');
    expect(re.systemPrompt.length).toBeGreaterThan(200);
  });

  it('supports CRUD, duplicate, export and import for personas', async () => {
    const app = await setup();
    const created = await request(app.app)
      .post('/api/personas')
      .send({
        name: 'Security Auditor',
        avatar: '🛡️',
        description: 'Audits code for vulnerabilities',
        systemPrompt: 'You are a security auditor helping {{user_name}}.',
        temperature: 0.1,
        enabledSkills: ['apk-re-triage'],
        toolPermissions: { read: 'allow', write: 'deny', shell: 'deny', network: 'allow' },
        language: 'en',
      })
      .expect(201);
    expect(created.body).toMatchObject({ name: 'Security Auditor', isBuiltin: false, avatar: '🛡️', temperature: 0.1 });
    expect(created.body.toolPermissions.write).toBe('deny');
    expect(created.body.enabledSkills).toEqual(['apk-re-triage']);
    const id = created.body.id;

    const patched = await request(app.app).patch(`/api/personas/${id}`).send({ name: 'AppSec Auditor', temperature: 0.25 }).expect(200);
    expect(patched.body).toMatchObject({ name: 'AppSec Auditor', temperature: 0.25 });

    const dup = await request(app.app).post(`/api/personas/${id}/duplicate`).expect(201);
    expect(dup.body.name).toBe('AppSec Auditor (copy)');
    expect(dup.body.id).not.toBe(id);
    expect(dup.body.systemPrompt).toBe(created.body.systemPrompt);

    const exported = await request(app.app).get(`/api/personas/export?id=${id}`).expect(200);
    expect(exported.headers['content-disposition']).toContain('attachment');
    expect(exported.body.format).toBe('ai-agent-studio-personas');
    expect(exported.body.personas).toHaveLength(1);
    // supertest parses JSON even with attachment header when content-type is JSON.
    const payload = typeof exported.body === 'string' ? JSON.parse(exported.text ?? exported.body) : exported.body;
    const imported = await request(app.app)
      .post('/api/personas/import')
      .send({ format: 'ai-agent-studio-personas', version: 1, personas: [{ ...payload.personas[0], name: 'Imported Auditor' }] })
      .expect(201);
    expect(imported.body.ok).toBe(true);
    expect(imported.body.created).toHaveLength(1);
    expect(imported.body.created[0].name).toBe('Imported Auditor');

    const badImport = await request(app.app).post('/api/personas/import').send({ personas: [] }).expect(400);
    expect(badImport.body.error.code).toBe('INVALID_IMPORT');
    const missing = await request(app.app).patch('/api/personas/per_missing').send({ name: 'x' }).expect(404);
    expect(missing.body.error.code).toBe('PERSONA_NOT_FOUND');
    const builtinDel = await request(app.app).delete('/api/personas/builtin-general-en').expect(400);
    expect(builtinDel.body.error.code).toBe('BUILTIN_PERSONA');
    await request(app.app).delete(`/api/personas/${id}`).expect(200);
    await request(app.app).delete(`/api/personas/${dup.body.id}`).expect(200);
    await request(app.app).delete(`/api/personas/${imported.body.created[0].id}`).expect(200);
    const emptyName = await request(app.app).post('/api/personas').send({ name: '' }).expect(400);
    expect(emptyName.body.error.code).toBeTruthy();
  });
});

describe('API: skills', () => {
  const SKILL = `---\nname: API Test Skill\ndescription: A skill created in API tests.\nversion: 2.0.0\n---\n\n# API Test Skill\n\nFollow these steps carefully.\n`;

  it('imports skills via paste, folder files and ZIP, and rejects invalid payloads', async () => {
    const app = await setup();
    const seeded = await request(app.app).get('/api/skills').expect(200);
    expect(seeded.body.length).toBeGreaterThanOrEqual(3);
    for (const s of seeded.body) {
      expect(s).toHaveProperty('slug');
      expect(s).toHaveProperty('instructions');
      expect(s).toHaveProperty('enabled');
    }

    const pasted = await request(app.app).post('/api/skills').send({ content: SKILL }).expect(201);
    expect(pasted.body).toMatchObject({ name: 'API Test Skill', slug: 'api-test-skill', version: '2.0.0', enabled: true, source: 'paste' });
    expect(pasted.body.instructions).toContain('Follow these steps carefully.');
    const id = pasted.body.id;

    const disabled = await request(app.app).patch(`/api/skills/${id}`).send({ enabled: false, description: 'Updated' }).expect(200);
    expect(disabled.body).toMatchObject({ enabled: false, description: 'Updated' });
    const badEnabled = await request(app.app).patch(`/api/skills/${id}`).send({ enabled: 'yes' }).expect(400);
    expect(badEnabled.body.error.code).toBe('VALIDATION_ERROR');

    const folder = await request(app.app)
      .post('/api/skills')
      .send({
        files: [
          { path: 'SKILL.md', content: '---\nname: Folder Skill\ndescription: Imported from a folder.\n---\n\nFolder instructions.' },
          { path: 'references/guide.md', content: 'Guide resource text' },
        ],
      })
      .expect(201);
    expect(folder.body).toMatchObject({ slug: 'folder-skill', source: 'folder' });
    expect(folder.body.resources).toEqual(['references/guide.md']);
    const res = await request(app.app).get(`/api/skills/${folder.body.id}/resource`).query({ path: 'references/guide.md' }).expect(200);
    expect(res.body.content).toBe('Guide resource text');
    const traversal = await request(app.app).get(`/api/skills/${folder.body.id}/resource`).query({ path: '../../master.key' }).expect(400);
    expect(traversal.body.error.code).toBe('INVALID_PATH');
    const traversal2 = await request(app.app).get(`/api/skills/${folder.body.id}/resource`).query({ path: 'references/../../secret' }).expect(400);
    expect(traversal2.body.error.code).toBe('INVALID_PATH');

    const zip = new AdmZip();
    zip.addFile('zipped/SKILL.md', Buffer.from('---\nname: Zipped Skill\ndescription: From archive.\n---\n\nZip instructions.'));
    zip.addFile('zipped/scripts/run.sh', Buffer.from('echo hi'));
    const zipped = await request(app.app)
      .post('/api/skills/import-zip')
      .attach('file', zip.toBuffer(), 'zipped-skill.zip')
      .expect(201);
    expect(zipped.body).toMatchObject({ slug: 'zipped-skill', source: 'zip' });
    expect(zipped.body.resources).toEqual(['scripts/run.sh']);

    const noSkillMd = new AdmZip();
    noSkillMd.addFile('readme.txt', Buffer.from('nothing here'));
    const badZip = await request(app.app).post('/api/skills/import-zip').attach('file', noSkillMd.toBuffer(), 'bad.zip').expect(400);
    expect(badZip.body.error.code).toBe('SKILL_MD_MISSING');
    const noFile = await request(app.app).post('/api/skills/import-zip').expect(400);
    expect(noFile.body.error.code).toBe('FILE_REQUIRED');

    const none = await request(app.app).post('/api/skills').send({}).expect(400);
    expect(none.body.error.code).toBe('VALIDATION_ERROR');
    const both = await request(app.app).post('/api/skills').send({ content: SKILL, url: 'https://example.com/SKILL.md' }).expect(400);
    expect(both.body.error.code).toBe('VALIDATION_ERROR');
    const badUrl = await request(app.app).post('/api/skills').send({ url: 'http://127.0.0.1:9/SKILL.md' }).expect(400);
    expect(badUrl.body.error.code).toBeTruthy();

    await request(app.app).delete(`/api/skills/${id}`).expect(200);
    await request(app.app).delete(`/api/skills/${folder.body.id}`).expect(200);
    await request(app.app).delete(`/api/skills/${zipped.body.id}`).expect(200);
    await request(app.app).delete(`/api/skills/${id}`).expect(404);
  });

  it('imports a SKILL.md from a public URL and blocks local/private hosts (SSRF guard)', async () => {
    const app = await setup();
    // Loopback/private hosts are rejected before any network request is made.
    const blockedLocal = await request(app.app).post('/api/skills').send({ url: 'http://127.0.0.1/SKILL.md' }).expect(400);
    expect(blockedLocal.body.error.code).toBe('INVALID_URL');
    const blockedLocalhost = await request(app.app).post('/api/skills').send({ url: 'http://localhost:8787/SKILL.md' }).expect(400);
    expect(blockedLocalhost.body.error.code).toBe('INVALID_URL');
    const badProto = await request(app.app).post('/api/skills').send({ url: 'file:///etc/passwd' }).expect(400);
    expect(badProto.body.error.code).toBe('INVALID_URL');

    // A public IP literal passes the guard without DNS; global fetch is mocked
    // so the test stays offline and deterministic.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('---\nname: URL Skill\ndescription: Fetched from a URL.\n---\n\nURL instructions here.', {
        status: 200,
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      }),
    );
    try {
      const created = await request(app.app).post('/api/skills').send({ url: 'https://93.184.216.34/SKILL.md' }).expect(201);
      expect(created.body).toMatchObject({ slug: 'url-skill', source: 'url' });
      expect(created.body.instructions).toContain('URL instructions here.');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchSpy.mock.calls[0] as [string, any];
      expect(String(calledUrl)).toBe('https://93.184.216.34/SKILL.md');
      expect(init.headers['User-Agent']).toContain('AI-Agent-Studio');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('API: projects & sessions', () => {
  it('creates projects, renames them, and filters/searches sessions', async () => {
    const app = await setup();
    const projects = await request(app.app).get('/api/projects').expect(200);
    expect(projects.body.some((p: any) => p.id === 'prj_default')).toBe(true);
    const prj = await request(app.app).post('/api/projects').send({ name: 'Mobile App' }).expect(201);
    expect(prj.body).toMatchObject({ name: 'Mobile App', isDefault: false });
    const renamed = await request(app.app).patch(`/api/projects/${prj.body.id}`).send({ name: 'Mobile App v2' }).expect(200);
    expect(renamed.body.name).toBe('Mobile App v2');

    const s1 = await request(app.app).post('/api/sessions').send({ projectId: prj.body.id, title: 'Reverse the banking APK', mode: 'build' }).expect(201);
    expect(s1.body).toMatchObject({ projectId: prj.body.id, title: 'Reverse the banking APK', mode: 'build', active: false });
    expect(Array.isArray(s1.body.messages)).toBe(false);
    const s2 = await request(app.app).post('/api/sessions').send({ title: 'Unrelated chat', mode: 'chat' }).expect(201);
    const byProject = await request(app.app).get(`/api/sessions?projectId=${prj.body.id}`).expect(200);
    expect(byProject.body.map((s: any) => s.id)).toEqual([s1.body.id]);
    const search = await request(app.app).get('/api/sessions').query({ query: 'banking' }).expect(200);
    expect(search.body.map((s: any) => s.id)).toEqual([s1.body.id]);
    const all = await request(app.app).get('/api/sessions').expect(200);
    expect(all.body.map((s: any) => s.id).sort()).toEqual([s1.body.id, s2.body.id].sort());

    const patched = await request(app.app).patch(`/api/sessions/${s2.body.id}`).send({ title: 'Renamed chat', mode: 'plan' }).expect(200);
    expect(patched.body).toMatchObject({ title: 'Renamed chat', mode: 'plan' });
    const badPersona = await request(app.app).patch(`/api/sessions/${s2.body.id}`).send({ personaId: 'nope' }).expect(400);
    expect(badPersona.body.error.code).toBeTruthy();
    const lockBusy = await request(app.app).post(`/api/sessions/${s2.body.id}/messages`).send({ content: '' }).expect(400);
    expect(lockBusy.body.error.code).toBe('EMPTY_MESSAGE');
    const badAtt = await request(app.app)
      .post(`/api/sessions/${s2.body.id}/messages`)
      .send({ content: 'hi', attachments: [{ type: 'video', name: 'x.mp4' }] })
      .expect(400);
    expect(badAtt.body.error.code).toBe('INVALID_ATTACHMENT');
    await request(app.app).delete(`/api/sessions/${s2.body.id}`).expect(200);
    await request(app.app).get(`/api/sessions/${s2.body.id}`).expect(404);
    await request(app.app).delete(`/api/sessions/${s1.body.id}`).expect(200);
    await request(app.app).delete(`/api/projects/${prj.body.id}`).expect(200);
  });
});

describe('API: RE Lab upload / scan / reports', () => {
  it('uploads an APK, scans it, saves reports, deduplicates names, and deletes reports', async () => {
    const app = await setup();
    const session = await request(app.app).post('/api/sessions').send({ title: 'RE upload session', mode: 'build' }).expect(201);
    const sid = session.body.id as string;
    const apk = syntheticApkBuffer();

    const up = await request(app.app)
      .post('/api/re/scan-upload')
      .field('sessionId', sid)
      .attach('file', apk, 'sample.apk')
      .expect(201);
    expect(up.body.ok).toBe(true);
    expect(up.body.uploadedPath).toBe('re-uploads/sample.apk');
    expect(up.body.report).toMatchObject({ file: 'sample.apk', workspacePath: 're-uploads/sample.apk' });
    expect(up.body.report.endpoints).toContain('https://api.example.com/v2/items');
    expect(up.body.report.sdks.map((s: any) => s.id)).toEqual(expect.arrayContaining(['okhttp', 'workmanager']));
    expect(up.body.report.secrets.length).toBeGreaterThan(0);
    expect(JSON.stringify(up.body)).not.toContain('AIzaSyA1234567890abcdefghijklmnopqrstuvw');
    expect(typeof up.body.reportBase).toBe('string');
    expect(up.body.reportPaths.json).toContain('re-reports/');
    // The uploaded file really exists inside the session workspace and can be re-scanned by path.
    const ws = up.body.workspaceDir as string;
    expect(fs.existsSync(path.join(ws, 're-uploads', 'sample.apk'))).toBe(true);
    expect(fs.existsSync(path.join(ws, up.body.reportPaths.json))).toBe(true);
    expect(fs.existsSync(path.join(ws, up.body.reportPaths.markdown))).toBe(true);

    // Uploading the same file name again deduplicates instead of overwriting.
    const up2 = await request(app.app).post('/api/re/scan-upload').field('sessionId', sid).attach('file', apk, 'sample.apk').expect(201);
    expect(up2.body.uploadedPath).toBe('re-uploads/sample-2.apk');

    const list = await request(app.app).get('/api/re/reports').query({ sessionId: sid }).expect(200);
    expect(list.body.reports.length).toBe(2);
    expect(list.body.reports.map((r: any) => r.base)).toEqual(expect.arrayContaining([up.body.reportBase, up2.body.reportBase]));

    const one = await request(app.app).get(`/api/re/reports/${up.body.reportBase}`).query({ sessionId: sid }).expect(200);
    expect(one.body.report.endpoints).toContain('https://api.example.com/v2/items');
    expect(one.body.markdown).toContain('https://api.example.com/v2/items');

    const byPath = await request(app.app).post('/api/re/scan').send({ sessionId: sid, path: 're-uploads/sample.apk' }).expect(200);
    expect(byPath.body.ok).toBe(true);
    expect(byPath.body.report.workspacePath).toBe('re-uploads/sample.apk');

    const inspect = await request(app.app).post('/api/re/inspect').send({ sessionId: sid, path: 're-uploads/sample.apk' }).expect(200);
    expect(inspect.body.ok).toBe(true);
    expect(inspect.body.inspection.dexCount).toBe(1);
    expect(inspect.body.markdown.length).toBeGreaterThan(50);

    await request(app.app).delete(`/api/re/reports/${up.body.reportBase}`).query({ sessionId: sid }).expect(200);
    await request(app.app).get(`/api/re/reports/${up.body.reportBase}`).query({ sessionId: sid }).expect(404);
    await request(app.app).delete(`/api/re/reports/${up2.body.reportBase}`).query({ sessionId: sid }).expect(200);
    await request(app.app).delete(`/api/re/reports/${up2.body.reportBase}`).query({ sessionId: sid }).expect(404);
  });

  it('validates upload types, missing files and path traversal', async () => {
    const app = await setup();
    const session = await request(app.app).post('/api/sessions').send({ title: 'RE validation', mode: 'build' }).expect(201);
    const sid = session.body.id as string;

    const wrongExt = await request(app.app).post('/api/re/scan-upload').field('sessionId', sid).attach('file', Buffer.from('MZ'), 'malware.exe').expect(400);
    expect(wrongExt.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
    const noFile = await request(app.app).post('/api/re/scan-upload').field('sessionId', sid).expect(400);
    expect(noFile.body.error.code).toBe('FILE_REQUIRED');
    const empty = await request(app.app).post('/api/re/scan').send({ sessionId: sid, path: '' }).expect(400);
    expect(empty.body.error.code).toBe('VALIDATION_ERROR');
    const traversal = await request(app.app).post('/api/re/scan').send({ sessionId: sid, path: '../../etc/passwd' }).expect(400);
    expect(traversal.body.error.code).toBe('PATH_TRAVERSAL');
    const inspectTraversal = await request(app.app).post('/api/re/inspect').send({ sessionId: sid, path: '../outside.apk' }).expect(400);
    expect(inspectTraversal.body.error.code).toBe('PATH_TRAVERSAL');
    const notFound = await request(app.app).post('/api/re/scan').send({ sessionId: sid, path: 're-uploads/none.apk' }).expect(404);
    expect(notFound.body.error.code).toBe('FILE_NOT_FOUND');
    const badBase = await request(app.app).get('/api/re/reports/not%20a%20base').query({ sessionId: sid }).expect(400);
    expect(badBase.body.error.code).toBe('VALIDATION_ERROR');
    const tools = await request(app.app).get('/api/re/tools').expect(200);
    expect(tools.body.tools).toHaveLength(5);
  });
});
