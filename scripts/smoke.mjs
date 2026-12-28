#!/usr/bin/env node
/**
 * Production smoke test: boots the bundled server (dist-server/index.js) against a
 * throw-away data directory, exercises the built frontend + key API endpoints and
 * shuts down cleanly. No network access or API keys required.
 *
 * Usage: npm run build && npm run smoke
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = path.join(root, 'dist-server', 'index.js');
const distIndex = path.join(root, 'dist', 'index.html');

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}

function assert(cond, msg) {
  if (!cond) fail(msg);
  console.log(`✓ ${msg}`);
}

if (!fs.existsSync(serverEntry)) fail('dist-server/index.js is missing — run `npm run build` first.');
if (!fs.existsSync(distIndex)) fail('dist/index.html is missing — run `npm run build` first.');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aias-smoke-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const logs = [];
const child = spawn(process.execPath, [serverEntry], {
  cwd: root,
  env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', AI_AGENT_STUDIO_DATA_DIR: dataDir, NODE_ENV: 'production' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (d) => logs.push(String(d)));
child.stderr.on('data', (d) => logs.push(String(d)));
let exited = null;
child.on('exit', (code, signal) => {
  exited = { code, signal };
});

async function waitForHealth(timeoutMs = 40_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (exited) fail(`server exited early (${JSON.stringify(exited)}):\n${logs.join('')}`);
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return await res.json();
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  fail(`server did not become healthy in ${timeoutMs}ms:\n${logs.join('')}`);
}

async function get(pathname) {
  return fetch(`${base}${pathname}`, { signal: AbortSignal.timeout(15_000) });
}

async function json(pathname, init) {
  const res = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
    signal: AbortSignal.timeout(20_000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    /* ignore */
  }
  return { status: res.status, body };
}

try {
  const health = await waitForHealth();
  assert(health.ok === true && typeof health.version === 'string', `health endpoint (version ${health.version})`);

  const html = await get('/');
  const htmlText = await html.text();
  assert(html.status === 200 && htmlText.includes('<div id="root">') && htmlText.includes('/assets/'), 'built index.html is served at /');

  const spa = await get('/re');
  assert(spa.status === 200 && (await spa.text()).includes('<div id="root">'), 'SPA fallback serves index.html for /re');

  const manifestRes = await get('/manifest.webmanifest');
  const manifest = await manifestRes.json();
  assert(manifestRes.status === 200 && manifest.display === 'standalone' && Array.isArray(manifest.icons) && manifest.icons.length >= 2, 'PWA manifest is valid');

  for (const p of ['/sw.js', '/icons/favicon.svg', '/icons/icon-192.png', '/icons/icon-512.png']) {
    const r = await get(p);
    assert(r.status === 200, `static asset ${p}`);
  }

  const personas = await json('/api/personas');
  assert(personas.status === 200 && Array.isArray(personas.body) && personas.body.length >= 14, `personas seeded (${personas.body?.length})`);
  assert(personas.body.some((p) => p.id.startsWith('builtin-reverse-engineer')), 'Reverse Engineer persona is seeded');

  const skills = await json('/api/skills');
  assert(skills.status === 200 && Array.isArray(skills.body) && skills.body.length >= 3, `skills seeded (${skills.body?.length})`);

  const tools = await json('/api/re/tools');
  assert(tools.status === 200 && Array.isArray(tools.body?.tools) && tools.body.tools.length === 5, 'RE tools status endpoint');

  const session = await json('/api/sessions', { method: 'POST', body: JSON.stringify({ mode: 'build' }) });
  assert(session.status === 201 && typeof session.body?.id === 'string', 'create session');
  const sid = session.body.id;

  const noModel = await json(`/api/sessions/${sid}/messages`, { method: 'POST', body: JSON.stringify({ content: 'hello' }) });
  assert(noModel.status === 400 && noModel.body?.error?.code === 'NO_MODEL', 'chat without a configured model returns NO_MODEL');

  const provider = await json('/api/providers', { method: 'POST', body: JSON.stringify({ name: 'Smoke', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-smoke-secret-12345678' }) });
  assert(provider.status === 201 && provider.body?.hasKey === true && !JSON.stringify(provider.body).includes('sk-smoke-secret'), 'provider created with encrypted key (not returned)');
  const pid = provider.body.id;
  const model = await json('/api/models', { method: 'POST', body: JSON.stringify({ providerId: pid, modelId: 'smoke-model' }) });
  assert(model.status === 201 && model.body?.modelId === 'smoke-model', 'manual model added');

  const patched = await json(`/api/sessions/${sid}`, { method: 'PATCH', body: JSON.stringify({ permissionsOverride: { write: 'allow', shell: 'ask', bogus: 'allow' } }) });
  assert(patched.status === 200 && patched.body?.permissionsOverride?.write === 'allow' && !('shell' in patched.body.permissionsOverride), 'permissions override is cleaned on PATCH');

  const exported = await get(`/api/sessions/${sid}/export?format=json&includeEvents=1`);
  const exportBody = await exported.json();
  assert(exported.status === 200 && Array.isArray(exportBody.messages) && exportBody.format === 'ai-agent-studio-session' && exportBody.session?.tokenBudget >= 1000, 'session JSON export');

  const md = await get(`/api/sessions/${sid}/export?format=md`);
  assert(md.status === 200 && (await md.text()).includes('# '), 'session Markdown export');

  const imported = await json('/api/sessions/import', { method: 'POST', body: JSON.stringify({ format: 'markdown', content: '# Imported chat\n\n## User\nHi\n\n## Assistant\nHello!' }) });
  assert(imported.status === 201 && imported.body?.importedMessages === 2, 'Markdown import');

  const usage = await json('/api/usage/dashboard?tzOffset=0');
  assert(usage.status === 200 && usage.body?.today && Array.isArray(usage.body?.byDay), 'usage dashboard');

  const settings = await json('/api/settings', { method: 'PATCH', body: JSON.stringify({ language: 'ar', userName: 'Smoke Tester', utilityProviderId: 'off' }) });
  assert(settings.status === 200 && settings.body?.language === 'ar' && settings.body?.utilityProviderId === 'off', 'settings PATCH (language, utility off)');
  const settings2 = await json('/api/settings', { method: 'PATCH', body: JSON.stringify({ utilityProviderId: null, utilityModelId: null, language: 'en' }) });
  assert(settings2.status === 200 && settings2.body?.utilityProviderId === null && settings2.body?.language === 'en', 'settings PATCH reset utility to auto');

  const del = await json(`/api/sessions/${sid}`, { method: 'DELETE' });
  assert(del.status === 200, 'session delete');

  console.log('\nSmoke test passed.');
} catch (err) {
  console.error(String(err?.message || err));
  console.error('--- server log ---\n' + logs.join(''));
  process.exitCode = 1;
} finally {
  if (!exited) {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
