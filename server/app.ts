import { createRequire } from 'node:module';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, DEFAULT_TOKEN_BUDGET, type AppConfig } from './config';
import { StudioDB, DEFAULT_PROJECT_ID, type ModelRow } from './db';
import { Vault, maskSecret } from './crypto';
import { describeStorage, isSealedText, logEvent, redactForLog, transportSecurity } from './privacy';
import { EventBus } from './events';
import { ProviderService } from './providers/service';
import { McpService } from './mcp/service';
import { PluginService } from './plugins/service';
import { TerminalService } from './terminal/service';
import { TerminalCredentials } from './terminal/credentials';
import { AgentService } from './agents/service';
import { ScreenService } from './screen/service';
import { CdpClient } from './screen/cdp';
import { ScreenHub } from './screen/hub';
import { PairService } from './pair/service';
import { mountPairRoutes } from './pair/routes';
import type { VoiceOptions } from './voice';
import { normalizeAppearance } from '../shared/appearance';
import { SkillEngine } from './skills/engine';
import { ReAnalyzer, buildInspectionMarkdown, buildReportMarkdown } from './re/analyzer';
import { createToolRegistry } from './tools';
import { SubAgentOrchestrator } from './agents/subagents';
import { DeviceService } from './devices/service';
import { AgentRunner } from './agent/runner';
import { HttpError, badRequest, conflict, errorResponseBody, notFound } from './errors';
import { setDeviceRunner } from './tools/deviceBridge';
import { SupportService } from './support/service';
import { BrowserService, screenKey } from './browser/service';
import { ScheduleService, ScheduleTicker } from './schedule/service';
import { AutonomyLoop, AutonomyService, mountAutonomyRoutes } from './autonomy/service';
import { SUPPORT_AMOUNTS_NOTE, SUPPORT_PURPOSE, visibleSupportMethods } from '../shared/support';
import { seedOwnerPersona, seedPersonas, seedSkills } from './seed';
import { resolveWorkspacePath, safeFileName, toRel } from './tools/fsSafe';
import { assertPublicHttpUrl } from './tools/webTools';
import { buildSessionExport, parseImportedMarkdown, renderSessionMarkdown } from './transfer';
import { estimateMessageTokens } from '../shared/tokens';
import { clampNumber } from '../shared/tokens';
import { MAX_SYSTEM_PROMPT_CHARS } from '../shared/constants';
import { AuthService } from './accounts';
import { AdminService } from './admin/service';
import { mountAdminRoutes } from './admin/routes';
import { GameService, planScreenPilot } from './games/service';
import type {
  AboutInfo,
  AgentMode,
  Attachment,
  ChatMessage,
  LiveEvent,
  ModelPatch,
  PendingApproval,
  PersonaInput,
  PersonaPublic,
  PilotPlanRequest,
  Protocol,
  ReScanReport,
  ReToolStatus,
  SessionPublic,
  SettingsPublic,
  SkillImportFile,
  SkillPublic,
  StoredMessage,
  TokenUsage,
  ToolPermissions,
} from '../shared/types';
import { DEFAULT_TOOL_PERMISSIONS } from '../shared/types';

export interface AppServices {
  config: AppConfig;
  db: StudioDB;
  vault: Vault;
  bus: EventBus;
  providers: ProviderService;
  skills: SkillEngine;
  analyzer: ReAnalyzer;
  tools: ReturnType<typeof createToolRegistry>;
  runner: AgentRunner;
  games: GameService;
  app: express.Express;
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

function ah(fn: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * The transcript a locked chat sends with each turn: the browser decrypted it
 * and the server keeps it only for the length of the run. Bounded so a client
 * cannot use the field as unbounded storage.
 */
function sanitizeLockedHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  let total = 0;
  for (const item of raw.slice(-200)) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as any).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = typeof (item as any).content === 'string' ? String((item as any).content) : '';
    if (!content || content.length > 100_000) continue;
    total += content.length;
    if (total > 2_000_000) break;
    out.push({ role, content, attachments: [] } as ChatMessage);
  }
  return out;
}

function asString(value: unknown, max = 10_000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function isSafeBaseName(base: string): boolean {
  return /^[A-Za-z0-9._-]{1,180}$/.test(base) && !base.includes('..');
}

const IMAGE_DATAURL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/;

function sanitizeAttachments(raw: unknown): Attachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('attachments must be an array.', 'INVALID_ATTACHMENT');
  if (raw.length > 8) throw badRequest('Too many attachments (max 8).', 'TOO_MANY_ATTACHMENTS');
  const out: Attachment[] = [];
  let imageCount = 0;
  let textTotal = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw badRequest('Invalid attachment.', 'INVALID_ATTACHMENT');
    const obj = item as Record<string, any>;
    const name = safeFileName(String(obj.name || 'file'), 'file').slice(0, 120);
    if (obj.type === 'image') {
      if (imageCount >= 4) throw badRequest('Too many image attachments (max 4).', 'TOO_MANY_ATTACHMENTS');
      const dataUrl = typeof obj.dataUrl === 'string' ? obj.dataUrl.trim() : '';
      const m = IMAGE_DATAURL_RE.exec(dataUrl);
      if (!m) {
        throw badRequest(`Unsupported or invalid image attachment "${name}". Use PNG, JPEG, WebP or GIF images.`, 'INVALID_IMAGE');
      }
      const b64 = m[2].replace(/\s+/g, '');
      const size = Math.floor((b64.length * 3) / 4);
      if (size > 5 * 1024 * 1024) throw badRequest(`Image "${name}" is too large (max 5 MB).`, 'IMAGE_TOO_LARGE', `الصورة "${name}" كبيرة جداً (الحد 5 ميجابايت).`);
      const mime = m[1] === 'jpg' ? 'image/jpeg' : `image/${m[1]}`;
      out.push({ type: 'image', name, mime, size, dataUrl: `data:${mime};base64,${b64}` });
      imageCount++;
    } else if (obj.type === 'text') {
      const text = typeof obj.text === 'string' ? obj.text : '';
      if (!text.trim()) throw badRequest(`Text attachment "${name}" is empty.`, 'INVALID_ATTACHMENT');
      if (text.length > 60_000) throw badRequest(`Text attachment "${name}" is too large (max 60,000 characters).`, 'TEXT_TOO_LARGE', `المرفق النصي "${name}" كبير جداً (الحد 60,000 حرف).`);
      textTotal += text.length;
      if (textTotal > 120_000) throw badRequest('Total text attachment size is too large (max 120,000 characters).', 'TEXT_TOO_LARGE', 'إجمالي حجم المرفقات النصية كبير جداً (الحد 120,000 حرف).');
      const mime = typeof obj.mime === 'string' && obj.mime.trim() ? obj.mime.trim().slice(0, 80) : 'text/plain';
      out.push({ type: 'text', name, mime, size: Buffer.byteLength(text, 'utf8'), text });
    } else {
      throw badRequest('Attachment type must be "image" or "text".', 'INVALID_ATTACHMENT');
    }
  }
  return out;
}

function zipToImportFiles(zip: AdmZip): SkillImportFile[] {
  const files: SkillImportFile[] = [];
  let total = 0;
  let count = 0;
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (count >= 300) throw badRequest('Too many files in skill package (max 300).', 'SKILL_TOO_MANY_FILES');
    const rawName = entry.entryName.replace(/\\/g, '/');
    if (!rawName || rawName.startsWith('/') || rawName.includes('\0')) continue;
    if (rawName.split('/').some((seg) => seg === '..' || seg === '.')) continue;
    if (rawName.startsWith('__MACOSX/') || rawName.endsWith('.DS_Store')) continue;
    const data = entry.getData();
    if (data.length > 5 * 1024 * 1024) throw badRequest(`File "${rawName}" is too large (max 5 MB).`, 'SKILL_FILE_TOO_LARGE');
    total += data.length;
    if (total > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB uncompressed).', 'SKILL_PACKAGE_TOO_LARGE');
    const isText = !data.includes(0);
    files.push({ path: rawName, content: isText ? data.toString('utf8') : data.toString('base64'), encoding: isText ? 'utf8' : 'base64' });
    count++;
  }
  return files;
}

const RE_UPLOAD_EXTS = new Set(['.apk', '.xapk', '.apks', '.apkm', '.jar', '.aar', '.ipa', '.zip', '.dex']);

const PREVIEW_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export async function createApp(overrides: Partial<AppConfig> = {}): Promise<AppServices> {
  const config = loadConfig(process.env, overrides);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const tmpUploadDir = path.join(config.dataDir, 'tmp', 'uploads');
  fs.mkdirSync(tmpUploadDir, { recursive: true, mode: 0o700 });

  const db = await StudioDB.open(config.dataDir, {
    databaseUrl: config.databaseUrl,
    schema: config.databaseSchema,
  });
  const vault = new Vault(config.dataDir, config.masterKey);
  const bus = new EventBus(db);
  const providers = new ProviderService(db, vault);
  const mcp = new McpService(db);
  const plugins = new PluginService(db, config.dataDir, mcp);
  const terminal = new TerminalService(config.dataDir);
  const terminalCreds = new TerminalCredentials(db, vault);
  const agents = new AgentService(db, config.dataDir);
  const screen = new ScreenService();
  const screenClients = new Map<string, CdpClient>();
  // One adaptive capture per chat, shared by every viewer: the desktop panel and
  // any phone paired to the chat draw the same frames, each at its own rate.
  const screenHub = new ScreenHub();
  const pair = new PairService();
  const skills = new SkillEngine(db, config.dataDir);
  const analyzer = new ReAnalyzer(config.dataDir);
  const browser = new BrowserService({
    screen,
    dataDir: config.dataDir,
    emit: (sessionId, type, data) => {
      void bus.emit(sessionId, type as any, data);
    },
  });
  const schedules = new ScheduleService(db);
  await schedules.migrate();
  const devices = new DeviceService(db);
  setDeviceRunner(devices);
  // SubAgents: the main agent fans work out to parallel workers. The registry
  // needs the tool, the tool needs the orchestrator, and the orchestrator needs
  // the runner - so the callback resolves the orchestrator on first use.
  let subAgents: SubAgentOrchestrator | null = null;
  const tools = createToolRegistry({
    skills,
    analyzer,
    terminal,
    browser,
    schedules,
    devices,
    subAgents: (input) => {
      if (!subAgents) throw new Error('Sub-agents are not available on this instance.');
      return subAgents.runBatch(input);
    },
  });
  const runner = new AgentRunner({ db, bus, providers, skills, tools, vault, config, mcp, plugins, browser, schedules });
  subAgents = new SubAgentOrchestrator({ db, bus, runner, config });
  // Scheduled wakes fire from here, not from a browser tab: the prompt is added
  // to the session as a message and a normal run starts, so the answer lands in
  // the conversation the user already has open.
  const scheduleTicker = new ScheduleTicker(schedules, async (row) => {
    const session = await db.getSession(row.session_id);
    if (!session) return;
    const content = `[Scheduled wake] ${row.prompt}`;
    const message = await db.addMessage({
      sessionId: row.session_id,
      role: 'user',
      content,
      attachments: [],
      tokensEst: estimateMessageTokens({ role: 'user', content, attachments: [] }),
    });
    await bus.emit(row.session_id, 'user_message', {
      messageId: message.id,
      content,
      attachments: [],
      model: { providerId: session.providerId, modelId: session.modelId },
      scheduled: true,
    });
    await runner.startRun(row.session_id, {});
  });
  scheduleTicker.start();
  setInterval(() => browser.sweep(), 60_000).unref?.();
  const games = new GameService({ db, providers });
  // The admin surface owns its own sign-in, its own routes and its own tables.
  // It is created before the account service so every sign-in can be recorded
  // in the admin log from the first request.
  const admin = new AdminService(db, config.dataDir);
  await admin.migrate();
  const auth = new AuthService(db, {
    accessCode: config.accessCode,
    secureCookies: config.nodeEnv === 'production',
    audit: (kind, entry) => admin.log(kind, entry),
  });
  const support = new SupportService(db);
  await support.migrate();
  await devices.migrate();

  // Autonomous mode: a loop the app owns, so a run keeps going after the tab
  // closes and picks itself up again after a deploy.
  const autonomy = new AutonomyService(db, runner, bus);
  await autonomy.migrate();
  const autonomyLoop = new AutonomyLoop(autonomy);
  autonomyLoop.start();

  // Defaults / seeds -----------------------------------------------------------
  if (!await db.getSetting('language')) await db.setSetting('language', 'ar');
  if (!await db.getSetting('user_name')) await db.setSetting('user_name', 'User');
  if (!await db.getSetting('cache_enabled')) await db.setSetting('cache_enabled', 'true');
  await seedPersonas(db);
  await seedOwnerPersona(db);
  await seedSkills(db, skills, config.dataDir);

  const app = express();
  app.disable('x-powered-by');
  if (config.nodeEnv === 'production') app.set('trust proxy', 1);
  // HTTPS only, HSTS, CSP, no-store on API responses. See server/privacy.ts.
  app.use(transportSecurity(config));
  app.use(express.json({ limit: '30mb' }));

  // ---- Admin surface ---------------------------------------------------------
  // Mounted above the studio's account wall: /api/admin has its own cookie and
  // its own gate, and /admin serves a separate page. A normal account session
  // gets 403 here, from the server, not a hidden menu item.
  mountAdminRoutes(app, {
    admin,
    db,
    terminal,
    runner,
    distDir: config.distDir,
    dataDir: config.dataDir,
    appVersion: config.appVersion,
  });

  // ---- Pairing a browser to one chat: the web companion ----------------------
  // Registered here, above the /api account wall, because a phone or another
  // computer authorises with the pairing code and never holds the account
  // cookie. Everything the companion can do is a callback below, so the rules
  // the desktop routes apply - a locked account, a running agent, a chat with
  // no model - are applied once, in one place, for both surfaces.
  const pairVoice: VoiceOptions = { dataDir: config.dataDir };
  const pairSettings = (ownerId: string) => {
    const scoped = !!ownerId && ownerId !== 'owner';
    return {
      get: async (key: string) => (scoped ? db.getUserSetting(ownerId, key) : db.getSetting(key)),
    };
  };
  const pairLocked = async (ownerId: string): Promise<boolean> => {
    const scope = pairSettings(ownerId);
    const enabled = (await scope.get('privacy_lock_enabled')) === '1';
    const salt = (await scope.get('privacy_lock_salt')) || '';
    const verifier = (await scope.get('privacy_lock_verifier')) || '';
    return enabled && !!salt && !!verifier;
  };
  mountPairRoutes(app, {
    pair,
    hub: screenHub,
    bus,
    browser,
    keyFor: (sessionId) => screenKey(sessionId),
    sessionInfo: async (sessionId) => {
      const session = await db.getSession(sessionId);
      return session ? { id: session.id, title: session.title, active: runner.isRunning(session.id) } : null;
    },
    distDir: config.distDir,
    voice: pairVoice,
    // The conversation on the phone. A locked account hands back "locked"
    // instead of ciphertext: the key lives in the browser on the computer, so a
    // paired phone has no way to read or write that chat, and pretending
    // otherwise would show it a wall of base64.
    history: async (sessionId, ownerId) => {
      const session = await db.getSession(sessionId);
      if (!session) return { ok: false, error: 'session_gone', messages: [] };
      if (await pairLocked(session.ownerId ?? ownerId)) return { ok: true, locked: true, messages: [] };
      const rows = await db.getMessages(sessionId);
      const messages = rows
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .filter((m) => !isSealedText(m.content))
        .filter((m) => !!String(m.content || '').trim())
        .slice(-100)
        .map((m) => ({
          id: m.id,
          role: m.role,
          content: String(m.content || '').slice(0, 8000),
          at: m.createdAt,
          ...(m.name ? { name: m.name } : {}),
        }));
      return { ok: true, locked: false, messages };
    },
    say: async (sessionId, ownerId, contentRaw) => {
      const session = await db.getSession(sessionId);
      if (!session) return { ok: false, error: 'session_gone' };
      if (runner.isRunning(session.id)) return { ok: false, error: 'run_active' };
      const content = String(contentRaw || '').replace(/\r\n/g, '\n').slice(0, 20_000);
      if (!content.trim()) return { ok: false, error: 'empty' };
      if (await pairLocked(session.ownerId ?? ownerId)) return { ok: false, error: 'locked' };
      let providerId = session.providerId;
      let modelId = session.modelId;
      let usable = false;
      const runOwner = session.ownerId ?? ownerId;
      if (providerId && modelId) {
        try {
          await providers.resolveModelForRun(providerId, modelId, runOwner);
          usable = true;
        } catch {
          usable = false;
        }
      }
      if (!usable) {
        const persona = await db.getPersona(session.personaId) || null;
        const def = await resolveDefaultModelForPersona(persona, runOwner);
        if (!def) return { ok: false, error: 'no_model' };
        await db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'user',
        content,
        attachments: [],
        tokensEst: estimateMessageTokens({ role: 'user', content, attachments: [] }),
      });
      await bus.emit(session.id, 'user_message', {
        messageId: message.id,
        content,
        attachments: [],
        model: { providerId, modelId },
        from: 'companion',
      });
      const { runId } = await runner.startRun(session.id, {});
      return { ok: true, messageId: message.id, runId };
    },
    stop: (sessionId) => runner.stop(sessionId),
    approvals: (sessionId) => runner.getPendingApprovals(sessionId),
    decide: (sessionId, approvalId, approve) => runner.resolveApproval(sessionId, approvalId, { approved: approve, remember: false }),
  });

  // ---------------------------------------------------------------------------
  // Public metadata, access gate & auth routes
  // ---------------------------------------------------------------------------

  app.get('/api/about', (_req, res) => {
    const year = new Date().getFullYear();
    const developer = config.developerName;
    const about: AboutInfo = {
      appName: 'AI Agent Studio',
      version: config.appVersion,
      developer,
      developerUrl: config.developerUrl,
      year,
      copyright: `© ${year} ${developer}. All rights reserved.`,
      license: 'MIT License — see the LICENSE file. Third-party components keep their own licenses.',
      description:
        'Local-first, mobile-first AI agent studio with multi-provider chat, progressive skills, token optimization, Live Screen, an AI Game Arena, Screen Pilot and an Application Reverse-Engineering Lab.',
      stack: ['React 18', 'TypeScript', 'Vite', 'Node.js 22', 'Express', 'SQLite', 'Three.js', 'PWA'],
      credits: [
        { name: 'React', note: 'MIT License', url: 'https://react.dev' },
        { name: 'Three.js', note: 'MIT License', url: 'https://threejs.org' },
        { name: 'Express', note: 'MIT License', url: 'https://expressjs.com' },
        { name: 'Vite', note: 'MIT License', url: 'https://vite.dev' },
        { name: 'web-design-engineer', note: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills' },
        { name: 'web-design', note: 'xiaopu-ai/web-design', url: 'https://github.com/xiaopu-ai/web-design' },
        { name: 'refactoring-ui', note: 'edisonmbli/refactoring-ui-skill', url: 'https://github.com/edisonmbli/refactoring-ui-skill' },
        { name: 'frontend-design', note: 'anthropics/skills', url: 'https://github.com/anthropics/skills' },
        { name: 'Space Grotesk · Manrope · Cairo', note: 'SIL Open Font License 1.1', url: 'https://fontsource.org' },
      ],
    };
    res.json(about);
  });

  app.get('/api/auth/status', ah(async (req, res) => {
    res.json(await auth.status(req));
  }));
  app.post('/api/auth/signup', ah(async (req, res) => {
    await auth.signup(req, res);
  }));
  app.post('/api/auth/login', ah(async (req, res) => {
    await auth.login(req, res);
  }));
  app.post('/api/auth/logout', ah(async (req, res) => {
    await auth.logout(req, res);
  }));

  // Owner recovery for whoever operates this deployment: the owner's email plus
  // the deployment access code sets a new owner password. It grants no session
  // and no admin cookie, and it is dark unless switched on, either with
  // AI_AGENT_STUDIO_OWNER_RECOVERY=1 or with the build flag below.
  const recoveryAttempts = new Map<string, { count: number; resetAt: number }>();
  app.post('/api/auth/recover-owner', ah(async (req, res) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const bucket = recoveryAttempts.get(ip);
    if (bucket && bucket.resetAt > now && bucket.count >= 5) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again shortly.', messageAr: 'محاولات كثيرة. حاول بعد قليل.' } });
      return;
    }
    const result = await auth.recoverOwner({
      email: String(req.body?.email || ''),
      code: String(req.body?.code || ''),
      password: String(req.body?.password || ''),
      ip,
    });
    if ('error' in result) {
      if (result.error === 'disabled') {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.', messageAr: 'غير موجود.' } });
        return;
      }
      if (result.error === 'weak') {
        res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'Use at least 8 characters.', messageAr: 'استخدم 8 أحرف على الأقل.' } });
        return;
      }
      recoveryAttempts.set(ip, bucket && bucket.resetAt > now ? { ...bucket, count: bucket.count + 1 } : { count: 1, resetAt: now + 10 * 60 * 1000 });
      res.status(401).json({ error: { code: 'RECOVERY_REFUSED', message: 'Wrong deployment code or account.', messageAr: 'رمز النشر أو الحساب غير صحيح.' } });
      return;
    }
    recoveryAttempts.delete(ip);
    res.json({ ok: true });
  }));
  // ---------------------------------------------------------------------------
  // Paired local devices — the worker side authenticates with its own token, so
  // these routes sit above the account wall. Nothing here is reachable without a
  // paired worker holding a live stream.
  // ---------------------------------------------------------------------------

  function deviceToken(req: Request): string {
    const header = String(req.headers.authorization || '');
    const m = /^Bearer\s+(.+)$/i.exec(header);
    return m ? m[1].trim() : '';
  }

  async function requireDevice(req: Request): Promise<{ id: string; ownerId: string }> {
    const row = await devices.byToken(deviceToken(req));
    if (!row) throw new HttpError(401, 'UNAUTHORIZED_DEVICE', 'This device is not paired or was disconnected.', 'الجهاز ده مش مربوط أو ات disconnected.');
    return { id: row.id, ownerId: row.owner_id };
  }

  app.post('/api/device/pair', ah(async (req, res) => {
    const body = req.body || {};
    const paired = await devices.pair({ code: String(body.code || ''), name: body.name, platform: body.platform });
    if (!paired) {
      res.status(400).json({ error: { code: 'PAIR_FAILED', message: 'That pairing code is wrong or expired. Generate a new one in Settings → Devices.', messageAr: 'كود الربط غلط أو انتهت صلاحيته. اعمل كود جديد من الإعدادات ← الأجهزة.' } });
      return;
    }
    res.json({ deviceId: paired.deviceId, token: paired.token, name: paired.name });
  }));

  app.get('/api/device/stream', ah(async (req, res) => {
    const device = await requireDevice(req);
    devices.openStream(device.id, res);
  }));

  app.post('/api/device/jobs/:id/result', ah(async (req, res) => {
    const device = await requireDevice(req);
    const body = req.body || {};
    const accepted = await devices.submitResult(device.id, req.params.id, {
      ok: body.ok !== false,
      output: String(body.output || ''),
      exitCode: typeof body.exitCode === 'number' ? body.exitCode : null,
      error: body.error ? String(body.error) : undefined,
      image: typeof body.image === 'string' ? body.image : undefined,
    });
    res.json({ ok: accepted });
  }));

  // A phone the worker paired over adb becomes its own device row, owned by the
  // same account, so the chat can target it separately from the computer.
  app.post('/api/device/phones', ah(async (req, res) => {
    const device = await requireDevice(req);
    const body = req.body || {};
    const serial = String(body.serial || '').trim();
    if (!serial) throw new HttpError(400, 'BAD_REQUEST', 'A phone registration needs its adb serial.', 'تسجيل الموبايل محتاج رقم السيريال بتاع adb.');
    const phone = await devices.registerPhone({ parentId: device.id, ownerId: device.ownerId, name: String(body.name || '').slice(0, 80), serial });
    res.json({ device: phone });
  }));

  // The worker script itself, so the start command is one line with no repo clone.
  app.get('/api/device/worker.mjs', (_req, res) => {
    const file = path.join(process.cwd(), 'scripts', 'device-worker.mjs');
    if (!fs.existsSync(file)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Worker script is missing from this build.' } });
      return;
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(file);
  });

  // Support page: public read so the page works for anyone with the link.
  // Only methods the owner actually filled in are exposed, and the wall below
  // is names only - no totals, no counts.
  app.get('/api/support', ah(async (_req, res) => {
    res.json({
      methods: visibleSupportMethods(),
      purpose: SUPPORT_PURPOSE,
      amountsNote: SUPPORT_AMOUNTS_NOTE,
      supporters: await support.list(),
    });
  }));

  // Everything below /api (except the public routes above) needs a signed-in
  // account, or the legacy access code while it is still configured.
  app.use('/api', auth.middleware());

  // Per-account daily budget. Only the requests that do work are metered - a
  // chat turn and a terminal command - so a page that polls does not spend it.
  // The owner is never metered: locking the operator out of his own studio is
  // the one thing an admin panel must not do.
  const METERED = [/^\/api\/sessions\/[^/]+\/messages$/, /^\/api\/sessions\/[^/]+\/runs$/, /^\/api\/terminal\/run$/];
  app.use('/api', ah(async (req, res, next) => {
    const userId = req.auth?.userId;
    if (!userId || req.auth?.user?.isOwner) return next();
    // Inside a mounted middleware req.path is relative to /api, so the match
    // runs against the original URL instead.
    const fullPath = req.originalUrl.split('?')[0];
    const metered = req.method === 'POST' && METERED.some((re) => re.test(fullPath));
    if (!metered) return next();
    const limits = await admin.limitsFor(userId);
    const used = admin.noteRequest(userId);
    if (limits.requestsPerDay > 0 && used > limits.requestsPerDay) {
      throw new HttpError(
        429,
        'DAILY_REQUEST_LIMIT',
        `Daily request limit reached (${limits.requestsPerDay}).`,
        `وصلت لحد الطلبات اليومي (${limits.requestsPerDay}). جرّب بكرة أو كلّم الإدارة.`,
      );
    }
    next();
  }));

  mountAutonomyRoutes(app, autonomy);

  app.get('/api/devices', ah(async (req, res) => {
    res.json({ devices: await devices.list(req.auth!.user!.id) });
  }));

  // Pairing an Android phone from the site: the account owner types the address
  // and code the phone shows, and the worker runs adb. No terminal needed.
  app.post('/api/devices/:id/phone/pair', ah(async (req, res) => {
    const userId = req.auth!.user!.id;
    if (!(await devices.owns(userId, req.params.id))) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    const body = req.body || {};
    const address = String(body.address || '').trim();
    const code = String(body.code || '').trim();
    if (!/^[^\s:]+:\d{2,5}$/.test(address)) throw new HttpError(400, 'BAD_ADDRESS', 'The pairing address looks like 192.168.1.20:37123.', 'عنوان الإقران شكله زي 192.168.1.20:37123.');
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'BAD_CODE', 'The pairing code is the 6 digits on the phone.', 'كود الإقران هو الست أرقام اللي على الموبايل.');
    const result = await devices.run(req.params.id, 'phone_pair', { address, code }, { timeoutMs: 95_000 });
    res.json({ ok: result.ok, output: result.output });
  }));

  app.post('/api/devices/:id/phone/connect', ah(async (req, res) => {
    const userId = req.auth!.user!.id;
    if (!(await devices.owns(userId, req.params.id))) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    const body = req.body || {};
    const address = String(body.address || '').trim();
    if (!/^[^\s:]+:\d{2,5}$/.test(address)) throw new HttpError(400, 'BAD_ADDRESS', 'The connect address looks like 192.168.1.20:40001.', 'عنوان الاتصال شكله زي 192.168.1.20:40001.');
    const result = await devices.run(req.params.id, 'phone_connect', { address }, { timeoutMs: 65_000 });
    res.json({ ok: result.ok, output: result.output, devices: await devices.list(userId) });
  }));

  app.post('/api/devices/pairing-code', ah(async (req, res) => {
    res.json(await devices.createPairingCode(req.auth!.user!.id));
  }));

  app.delete('/api/devices/:id', ah(async (req, res) => {
    const revoked = await devices.revoke(req.auth!.user!.id, req.params.id);
    if (!revoked) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    res.json({ ok: true });
  }));

  // Thank-you wall admin: the owner adds and hides names. There is deliberately
  // no public write path, so nobody can post arbitrary text on the page.
  function requireOwner(req: Request): void {
    if (!req.auth?.user?.isOwner) throw new HttpError(403, 'FORBIDDEN', 'Only the owner can manage the support wall.', 'الصفحة دي للمالك بس.');
  }

  app.get('/api/support/admin', ah(async (req, res) => {
    requireOwner(req);
    res.json({ supporters: await support.list(true) });
  }));

  // Local input control: the switch, the hard stop, and the screenshots the
  // device tools take.
  app.patch('/api/devices/:id', ah(async (req, res) => {
    const inputEnabled = !!(req.body || {}).inputEnabled;
    const ok = await devices.setInputEnabled(req.auth!.user!.id, req.params.id, inputEnabled);
    if (!ok) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    res.json({ ok: true, inputEnabled });
  }));

  app.post('/api/devices/:id/panic', ah(async (req, res) => {
    const reason = String((req.body || {}).reason || 'stopped from the studio');
    const ok = await devices.panic(req.auth!.user!.id, req.params.id, reason);
    if (!ok) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    // Stop any run that was driving that device, so nothing else fires.
    for (const session of await db.listSessions(undefined, req.auth!.user!.id)) {
      if (session.deviceId === req.params.id && runner.isRunning(session.id)) runner.stop(session.id);
    }
    res.json({ ok: true });
  }));

  app.get('/api/device/shots/:name', ah(async (req, res) => {
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9._-]+\.png$/.test(name)) throw badRequest('Bad screenshot name.', 'VALIDATION_ERROR');
    const file = path.join(config.dataDir, 'device-shots', name);
    if (!fs.existsSync(file)) throw notFound('Screenshot not found.', 'NOT_FOUND');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(file);
  }));

  app.post('/api/support/supporters', ah(async (req, res) => {
    requireOwner(req);
    const name = String((req.body || {}).name || '').trim();
    if (!name) throw badRequest('A donor name is required.', 'VALIDATION_ERROR');
    if (name.length > 60) throw badRequest('Keep the name under 60 characters.', 'VALIDATION_ERROR');
    const note = String((req.body || {}).note || '');
    res.json({ supporter: await support.add(name, note) });
  }));

  app.patch('/api/support/supporters/:id', ah(async (req, res) => {
    requireOwner(req);
    const hidden = !!(req.body || {}).hidden;
    const ok = await support.setHidden(req.params.id, hidden);
    if (!ok) throw notFound('Supporter not found.', 'SUPPORTER_NOT_FOUND');
    res.json({ ok: true });
  }));

  app.delete('/api/support/supporters/:id', ah(async (req, res) => {
    requireOwner(req);
    const ok = await support.remove(req.params.id);
    if (!ok) throw notFound('Supporter not found.', 'SUPPORTER_NOT_FOUND');
    res.json({ ok: true });
  }));

  // ---- Agent schedules (set by the agent, visible and cancellable here) -----
  app.get('/api/sessions/:id/schedules', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    res.json({ schedules: await schedules.list(session.id, true) });
  }));

  app.delete('/api/sessions/:id/schedules/:scheduleId', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const ok = await schedules.cancel(session.id, req.params.scheduleId);
    if (!ok) throw notFound('Schedule not found.', 'SCHEDULE_NOT_FOUND');
    res.json({ ok: true });
  }));

  // ---- The agent's live screen for a chat ---------------------------------
  // The Screen panel and the browser tools share one provider session per chat
  // (key "chat:<sessionId>"), so watching the agent work never costs a second
  // Steel slot. These routes are that shared view.
  app.get('/api/sessions/:id/screen', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    res.json({ status: screen.status(), browser: browser.info(session.id) });
  }));

  app.get('/api/sessions/:id/screen/stream', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const key = screenKey(session.id);
    const live = browser.client(session.id);
    if (!live) {
      res.status(409).json({
        error: {
          code: 'SCREEN_NOT_OPEN',
          message: 'The agent has no browser open in this chat yet.',
          messageAr: 'الوكيل مش فاتح متصفح في الشات ده لسه.',
        },
      });
      return;
    }
    const info = browser.info(session.id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ url: info.url, title: info.title })}\n\n`);
    // The profile is the viewer's own request; the hub picks the encoding every
    // viewer on this chat can draw and paces each one separately.
    const detach = screenHub.attach(key, live, res, typeof req.query.profile === 'string' ? req.query.profile : '');
    const ping = setInterval(() => {
      try {
        res.write('event: ping\ndata: {}\n\n');
      } catch {
        /* the socket is gone */
      }
    }, 20_000);
    const cleanup = () => {
      clearInterval(ping);
      detach();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }));

  // A phone that may watch (and optionally drive) this chat for a few hours.
  app.post('/api/sessions/:id/pair', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const ownerId = req.auth?.userId || 'owner';
    const grant = pair.create(session.id, ownerId, !!req.body?.control);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
    res.status(201).json({
      code: grant.code,
      url: `${proto}://${host}/p/${grant.code}`,
      control: grant.control,
      expiresAt: grant.expiresAt,
    });
  }));

  app.post('/api/sessions/:id/screen/input', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const client = browser.client(session.id);
    if (!client) throw conflict('The agent has no browser open in this chat.', 'SCREEN_NOT_OPEN');
    const body = req.body || {};
    const kind = String(body.type || '');
    if (kind === 'click') await client.mouse('mousePressed', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'release') await client.mouse('mouseReleased', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'move') await client.mouse('mouseMoved', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'text') await client.key(String(body.text ?? ''));
    else if (kind === 'key') await client.keyDown(String(body.key || 'Enter'), String(body.code || 'Enter'), Number(body.vk) || 13);
    else throw badRequest('Unknown input type.', 'SCREEN_BAD_INPUT');
    res.json({ ok: true });
  }));

  app.post('/api/sessions/:id/screen/close', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const key = screenKey(session.id);
    screenHub.shutdown(key);
    pair.revokeSession(session.id);
    screenClients.get(key)?.close();
    screenClients.delete(key);
    const closed = await browser.close(session.id);
    res.json({ ok: true, closed });
  }));

  // Screenshots the agent's browser tool took, for this account only.
  app.get('/api/browser/shots/:name', ah(async (req, res) => {
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9._-]+\.png$/.test(name)) throw badRequest('Bad screenshot name.', 'VALIDATION_ERROR');
    const ownerId = req.auth?.user?.isOwner ? null : req.auth?.userId || '';
    const sessionId = name.split('-').slice(0, 1)[0];
    if (ownerId) {
      const session = await db.getSession(sessionId, ownerId);
      if (!session) throw notFound('Screenshot not found.', 'NOT_FOUND');
    }
    const file = path.join(config.dataDir, 'browser-shots', name);
    if (!fs.existsSync(file)) throw notFound('Screenshot not found.', 'NOT_FOUND');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(file);
  }));

  app.get('/api/invites', ah(async (req, res) => {
    await auth.listInvites(req, res);
  }));
  app.post('/api/invites', ah(async (req, res) => {
    await auth.createInvite(req, res);
  }));
  app.delete('/api/invites/:code', ah(async (req, res) => {
    await auth.revokeInvite(req, res);
  }));
  app.get('/api/accounts', ah(async (req, res) => {
    await auth.listUsers(req, res);
  }));
  app.delete('/api/accounts/:id', ah(async (req, res) => {
    await auth.removeUser(req, res);
  }));

  // ---------------------------------------------------------------------------
  // Privacy: locked storage, transport facts and the honest status page
  // ---------------------------------------------------------------------------

  /**
   * The account's lock state. When a lock exists the browser holds the only key:
   * the server keeps a random salt and a sealed test string, which is enough to
   * tell a right passphrase from a wrong one in the browser and useless for
   * reading anything. There is no passphrase, no key and no recovery code here.
   */
  async function lockState(req: Request): Promise<{ locked: boolean; salt: string; verifier: string; since: number | null }> {
    const scope = settingsScope(req);
    const enabled = (await scope.get('privacy_lock_enabled')) === '1';
    const salt = (await scope.get('privacy_lock_salt')) || '';
    const verifier = (await scope.get('privacy_lock_verifier')) || '';
    const sinceRaw = await scope.get('privacy_lock_since');
    return { locked: enabled && !!salt && !!verifier, salt, verifier, since: sinceRaw ? Number(sinceRaw) || null : null };
  }

  app.get('/api/privacy/status', ah(async (req, res) => {
    const state = await lockState(req);
    const scope = settingsScope(req);
    const providers = await db.listProviderRows(ownerFilter(req));
    const rows = await db.listSessions(undefined, ownerFilter(req));
    let sealedMessages = 0;
    let plainMessages = 0;
    for (const row of rows.slice(0, 50)) {
      const messages = await db.getMessages(row.id);
      for (const m of messages) {
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        if (isSealedText(m.content)) sealedMessages += 1;
        else if (m.content) plainMessages += 1;
      }
    }
    res.json({
      locked: state.locked,
      since: state.since,
      salt: state.salt,
      verifier: state.verifier,
      kdf: { name: 'PBKDF2-SHA-256', iterations: 600000, saltBytes: 16 },
      cipher: 'AES-256-GCM',
      transport: {
        httpsForced: config.forceHttps,
        hsts: config.forceHttps,
        secureCookies: config.nodeEnv === 'production',
        sameSite: 'Strict',
      },
      storage: {
        engine: db.storeLabel,
        sealedMessages,
        plainMessages,
        privateChatsInMemory: db.privateSessions.ids().length,
        keyLocation: 'browser only (passphrase-derived, never sent)',
        saltLocation: 'account settings row on the server',
      },
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        host: (() => {
          try {
            return new URL(p.base_url).host;
          } catch {
            return p.base_url;
          }
        })(),
        protocol: p.protocol,
        zeroRetentionFlag:
          p.protocol === 'openai-responses' || /api\.openai\.com/i.test(p.base_url)
            ? 'store=false on every request'
            : 'not offered by this API',
      })),
      note: 'The model provider reads the prompt while it answers. Nothing stored here can be read without the passphrase.',
      utilityProviderId: await scope.get('utility_provider_id'),
    });
  }));

  app.post('/api/privacy/lock', ah(async (req, res) => {
    const salt = String(req.body?.salt || '').trim();
    const verifier = String(req.body?.verifier || '').trim();
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(salt)) throw badRequest('A lock needs a 16-byte base64url salt.', 'BAD_SALT');
    if (!isSealedText(verifier)) throw badRequest('A lock needs the sealed verifier produced by the browser.', 'BAD_VERIFIER');
    const scope = settingsScope(req);
    await scope.set('privacy_lock_salt', salt);
    await scope.set('privacy_lock_verifier', verifier);
    await scope.set('privacy_lock_since', String(Date.now()));
    await scope.set('privacy_lock_enabled', '1');
    res.json({ ok: true, locked: true });
  }));

  app.delete('/api/privacy/lock', ah(async (req, res) => {
    const scope = settingsScope(req);
    await scope.set('privacy_lock_enabled', '0');
    await scope.set('privacy_lock_salt', null);
    await scope.set('privacy_lock_verifier', null);
    await scope.set('privacy_lock_since', null);
    res.json({ ok: true, locked: false, warning: 'Chats that were already sealed stay sealed; without their passphrase they cannot be read again.' });
  }));

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  let reStatusCache: { at: number; tools: ReToolStatus[] } | null = null;
  async function getReToolsStatus(force = false): Promise<ReToolStatus[]> {
    if (!force && reStatusCache && Date.now() - reStatusCache.at < 60_000) return reStatusCache.tools;
    const list = await analyzer.getToolStatus();
    reStatusCache = { at: Date.now(), tools: list };
    return list;
  }

  async function getSettingsPublic(req?: Request): Promise<SettingsPublic> {
    const scope = settingsScope(req);
    const utilPid = await scope.get('utility_provider_id');
    const utilMid = await scope.get('utility_model_id');
    let utilityProviderId: string | null = null;
    let utilityModelId: string | null = null;
    if (utilPid === 'off') {
      utilityProviderId = 'off';
    } else if (utilPid && utilMid && await ownsProvider(utilPid, req) && await db.getModelByProviderModel(utilPid, utilMid)) {
      utilityProviderId = utilPid;
      utilityModelId = utilMid;
    }
    const defPid = await scope.get('default_provider_id');
    const defMid = await scope.get('default_model_id');
    let defaultProviderId: string | null = null;
    let defaultModelId: string | null = null;
    if (defPid && defMid && await ownsProvider(defPid, req) && await db.getModelByProviderModel(defPid, defMid)) {
      defaultProviderId = defPid;
      defaultModelId = defMid;
    }
    const enc = await scope.get('web_search_key_enc');
    const cache = await db.getCacheStats();
    // Tool detection launches JVM-based tools (jadx/apktool/keytool) and can
    // take several seconds; never block settings endpoints on it. Kick off
    // detection in the background and return whatever is cached so far.
    if (!reStatusCache) void getReToolsStatus().catch(() => {});
    return {
      userName: (await scope.get('user_name')) || 'User',
      language: (await scope.get('language')) === 'ar' ? 'ar' : 'en',
      autoApproveTools: (await scope.get('auto_approve_tools')) === 'true',
      utilityProviderId,
      utilityModelId,
      defaultProviderId,
      defaultModelId,
      hasWebSearchKey: !!enc,
      webSearchKeyHint: (await scope.get('web_search_key_hint')) || '',
      cacheEnabled: cache.enabled,
      cacheEntries: cache.entries,
      dataDir: config.dataDir,
      version: config.appVersion,
      reTools: reStatusCache?.tools ?? [],
    };
  }

  function currentUserId(req: Request): string | null {
    return req.auth?.userId || null;
  }

  /**
   * Which owner's rows a request may see. The admin (first account) sees the
   * whole workspace; every other account only ever sees its own rows, and that
   * filter runs in SQL, not in the browser.
   */
  function ownerFilter(req: Request): string | null {
    const auth = req.auth;
    if (!auth) return null;
    if (auth.user?.isOwner) return null;
    return auth.userId;
  }

  /** True when this request's account may use that provider (the owner may use any). */
  async function ownsProvider(providerId: string, req?: Request): Promise<boolean> {
    const row = await db.getProviderRow(providerId);
    if (!row) return false;
    const owner = req ? ownerFilter(req) : null;
    return !owner || row.owner_id === owner;
  }

  /** Settings live per account; the legacy access-code mode keeps the global ones. */
  function settingsScope(req?: Request) {
    const userId = req ? currentUserId(req) : null;
    return {
      userId,
      get: async (key: string) => (userId ? db.getUserSetting(userId, key) : db.getSetting(key)),
      set: async (key: string, value: string | null) => (userId ? db.setUserSetting(userId, key, value) : db.setSetting(key, value)),
    };
  }

  async function getSessionOr404(id: string, req?: Request): Promise<SessionPublic> {
    const session = await db.getSession(id, req ? ownerFilter(req) : null);
    if (!session) throw notFound('Session not found.', 'SESSION_NOT_FOUND', 'الجلسة غير موجودة.');
    return session;
  }

  async function decorateSession(session: SessionPublic): Promise<SessionPublic & { active: boolean; pendingApprovals: PendingApproval[] }> {
    return {
      ...session,
      active: runner.isRunning(session.id),
      pendingApprovals: await runner.getPendingApprovals(session.id),
    };
  }

  async function pickDefaultModel(ownerId?: string | null): Promise<{ providerId: string; modelId: string } | null> {
    const models = await db.listModelsForOwner(ownerId);
    if (!models.length) return null;
    const sorted = [...models].sort(
      (a, b) => b.tool_calling - a.tool_calling || a.input_price - b.input_price || a.created_at - b.created_at,
    );
    return { providerId: sorted[0].provider_id, modelId: sorted[0].model_id };
  }

  async function resolveDefaultModelForPersona(persona: PersonaPublic | null, ownerId?: string | null): Promise<{ providerId: string; modelId: string } | null> {
    if (persona?.defaultProviderId && persona?.defaultModelId) {
      const m = await db.getModelByProviderModel(persona.defaultProviderId, persona.defaultModelId);
      // A persona may name a provider this account cannot use; fall through to
      // one of its own instead of running on someone else's key.
      if (m) {
        const prov = await db.getProviderRow(m.provider_id);
        if (prov && (!ownerId || prov.owner_id === ownerId)) return { providerId: m.provider_id, modelId: m.model_id };
      }
    }
    return await pickDefaultModel(ownerId);
  }

  async function sanitizePersonaPayload(body: any, partial: boolean): Promise<Partial<PersonaInput>> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid request body.');
    const out: Partial<PersonaInput> = {};
    if (!partial || body.name !== undefined) {
      const name = String(body.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Persona name is required.', 'NAME_REQUIRED', 'اسم الشخصية مطلوب.');
      out.name = name;
    }
    if (!partial || body.avatar !== undefined) out.avatar = String(body.avatar ?? '').trim().slice(0, 16) || '🤖';
    if (!partial || body.description !== undefined) out.description = String(body.description ?? '').trim().slice(0, 500);
    if (!partial || body.systemPrompt !== undefined) {
      const sp = String(body.systemPrompt ?? '').trim();
      // Count characters the way the person writing them counts them: one Arabic
      // letter or one emoji is one character, not two UTF-16 units and not two
      // UTF-8 bytes. The old check measured UTF-16 units against a 20,000 wall,
      // which a long pasted prompt hit only at save time, with no warning first.
      const spChars = [...sp].length;
      if (spChars > MAX_SYSTEM_PROMPT_CHARS) {
        const max = MAX_SYSTEM_PROMPT_CHARS.toLocaleString('en-US');
        const got = spChars.toLocaleString('en-US');
        throw badRequest(
          `System prompt is too long (max ${max} characters; this one is ${got}).`,
          'SYSTEM_PROMPT_TOO_LONG',
          `موجّه النظام طويل جداً (الحد ${max} حرف، وموجّهك ${got}). اختصره ثم احفظ.`,
        );
      }
      out.systemPrompt = sp;
    }
    if (body.temperature !== undefined) out.temperature = clampNumber(body.temperature, 0, 2, 0.7);
    else if (!partial) out.temperature = 0.7;
    if (!partial || body.language !== undefined) {
      out.language = body.language === 'en' || body.language === 'ar' || body.language === 'auto' ? body.language : 'auto';
    }
    if (!partial || body.enabledSkills !== undefined) {
      if (body.enabledSkills !== undefined && !Array.isArray(body.enabledSkills)) {
        throw badRequest('enabledSkills must be an array of skill slugs.', 'VALIDATION_ERROR');
      }
      out.enabledSkills = Array.isArray(body.enabledSkills)
        ? ([...new Set(body.enabledSkills.filter((s: any) => typeof s === 'string' && s.trim()).map((s: string) => s.trim().slice(0, 80)))] as string[]).slice(0, 100)
        : [];
    }
    if (body.toolPermissions !== undefined) {
      if (!body.toolPermissions || typeof body.toolPermissions !== 'object' || Array.isArray(body.toolPermissions)) {
        throw badRequest('toolPermissions must be an object.', 'VALIDATION_ERROR');
      }
      const perms: Partial<ToolPermissions> = {};
      for (const kind of ['read', 'write', 'shell', 'network'] as const) {
        const v = (body.toolPermissions as any)[kind];
        if (v === undefined) continue;
        if (v !== 'allow' && v !== 'ask' && v !== 'deny') {
          throw badRequest(`Invalid permission value for "${kind}".`, 'VALIDATION_ERROR');
        }
        perms[kind] = v;
      }
      out.toolPermissions = perms;
    } else if (!partial) {
      out.toolPermissions = { ...DEFAULT_TOOL_PERMISSIONS };
    }
    if ('defaultProviderId' in body || 'defaultModelId' in body) {
      const pid = body.defaultProviderId ? String(body.defaultProviderId) : null;
      const mid = body.defaultModelId ? String(body.defaultModelId) : null;
      if ((pid && !mid) || (!pid && mid)) throw badRequest('Set both a default provider and a default model, or neither.', 'VALIDATION_ERROR');
      if (pid && mid && !await db.getModelByProviderModel(pid, mid)) {
        throw badRequest('The selected default model is not configured for that provider.', 'MODEL_NOT_FOUND');
      }
      out.defaultProviderId = pid;
      out.defaultModelId = mid;
    } else if (!partial) {
      out.defaultProviderId = null;
      out.defaultModelId = null;
    }
    return out;
  }

  async function resolveReWorkspace(sessionId?: string): Promise<string> {
    if (sessionId) {
      const s = await db.getSession(sessionId);
      if (!s) throw notFound('Session not found.', 'SESSION_NOT_FOUND', 'الجلسة غير موجودة.');
      fs.mkdirSync(s.workspaceDir, { recursive: true });
      return s.workspaceDir;
    }
    const dir = path.join(config.dataDir, 're-workspace');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function saveReReport(workspaceDir: string, report: ReScanReport): { base: string; paths: { json: string; markdown: string } } {
    const reportsDir = path.join(workspaceDir, 're-reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const baseName = report.file.replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'app';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    let stem = `${baseName}-${stamp}`;
    let i = 2;
    while (fs.existsSync(path.join(reportsDir, `${stem}.json`)) && i < 500) stem = `${baseName}-${stamp}-${i++}`;
    const markdown = report.markdown || buildReportMarkdown(report);
    const { markdown: _omit, ...jsonReport } = report;
    void _omit;
    fs.writeFileSync(path.join(reportsDir, `${stem}.json`), JSON.stringify(jsonReport, null, 2), 'utf8');
    fs.writeFileSync(path.join(reportsDir, `${stem}.md`), markdown, 'utf8');
    return { base: stem, paths: { json: `re-reports/${stem}.json`, markdown: `re-reports/${stem}.md` } };
  }

  function listReReports(workspaceDir: string) {
    const reportsDir = path.join(workspaceDir, 're-reports');
    if (!fs.existsSync(reportsDir)) return [];
    const entries = fs
      .readdirSync(reportsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return { f, mtime: fs.statSync(path.join(reportsDir, f)).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Array<{ f: string; mtime: number }>;
    entries.sort((a, b) => b.mtime - a.mtime);
    const out: any[] = [];
    for (const { f } of entries.slice(0, 100)) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(reportsDir, f), 'utf8')) as ReScanReport;
        out.push({
          base: f.slice(0, -5),
          name: r.file,
          scannedAt: r.scannedAt,
          packageName: r.inspection?.packageName || null,
          appLabel: r.inspection?.appLabel || null,
          versionName: r.inspection?.versionName || null,
          size: r.inspection?.size || 0,
          workspacePath: r.workspacePath || null,
          counts: {
            urls: r.urls?.length || 0,
            endpoints: r.endpoints?.length || 0,
            domains: r.domains?.length || 0,
            sdks: r.sdks?.length || 0,
            secrets: r.secrets?.length || 0,
            risks: r.riskSignals?.length || 0,
            nativeLibs: r.inspection?.nativeLibs?.length || 0,
          },
        });
      } catch {
        /* skip corrupt report */
      }
    }
    return out;
  }

  async function importSkillFromUrl(rawUrl: string): Promise<SkillPublic> {
    let url: URL;
    try {
      url = await assertPublicHttpUrl(rawUrl);
    } catch (err) {
      throw badRequest((err as Error).message, 'INVALID_URL', 'رابط المهارة غير صالح أو محظور.');
    }
    let res: globalThis.Response;
    try {
      res = await fetch(url.toString(), {
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
        headers: { 'User-Agent': 'AI-Agent-Studio/1.0 (skill import)' },
      });
    } catch (err) {
      throw badRequest(`Could not fetch URL: ${(err as Error).message}`, 'SKILL_FETCH_FAILED', 'تعذّر جلب رابط المهارة.');
    }
    if (!res.ok) throw badRequest(`Fetching the skill failed with HTTP ${res.status}.`, 'SKILL_FETCH_FAILED', `فشل جلب المهارة (HTTP ${res.status}).`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB).', 'SKILL_PACKAGE_TOO_LARGE');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB).', 'SKILL_PACKAGE_TOO_LARGE');
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isZip = ct.includes('zip') || /\.zip$/i.test(url.pathname) || (buf[0] === 0x50 && buf[1] === 0x4b && buf.length > 4);
    if (isZip) {
      let zip: AdmZip;
      try {
        zip = new AdmZip(buf);
      } catch {
        throw badRequest('The URL did not return a valid ZIP file.', 'INVALID_ZIP');
      }
      const files = zipToImportFiles(zip);
      try {
        return await skills.importFiles(files, 'url');
      } catch (err) {
        throw badRequest((err as Error).message, 'INVALID_SKILL');
      }
    }
    const text = buf.toString('utf8');
    if (!text.trim()) throw badRequest('The URL returned an empty response.', 'SKILL_FETCH_FAILED');
    try {
      return await skills.createFromContent(text, 'url');
    } catch (err) {
      throw badRequest(`The URL did not return a valid SKILL.md file: ${(err as Error).message}`, 'INVALID_SKILL_MD');
    }
  }

  // ---------------------------------------------------------------------------
  // Health & providers
  // ---------------------------------------------------------------------------

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: config.appVersion, dataDir: config.dataDir, activeRuns: runner.activeCount() });
  });

  // ---------------------------------------------------------------------------
  // Game Arena & Screen Pilot
  // ---------------------------------------------------------------------------

  app.get('/api/games/catalog', (_req, res) => {
    res.json({ games: games.catalog() });
  });

  app.post(
    '/api/games',
    ah(async (req, res) => {
      const body = req.body || {};
      const game = await games.create({
        type: typeof body.type === 'string' ? body.type : '',
        mode: typeof body.mode === 'string' ? body.mode : 'human-vs-ai',
        providerId: typeof body.providerId === 'string' ? body.providerId : null,
        modelId: typeof body.modelId === 'string' ? body.modelId : null,
      });
      res.status(201).json(game);
    }),
  );

  app.get(
    '/api/games/:id',
    ah(async (req, res) => {
      res.json(games.get(req.params.id));
    }),
  );

  app.post(
    '/api/games/:id/move',
    ah(async (req, res) => {
      res.json(await games.humanMove(req.params.id, req.body?.move));
    }),
  );

  app.post(
    '/api/games/:id/ai-move',
    ah(async (req, res) => {
      const body = req.body || {};
      res.json(
        await games.aiMove(req.params.id, {
          providerId: typeof body.providerId === 'string' ? body.providerId : null,
          modelId: typeof body.modelId === 'string' ? body.modelId : null,
        }),
      );
    }),
  );

  app.post(
    '/api/games/:id/reset',
    ah(async (req, res) => {
      res.json(await games.reset(req.params.id));
    }),
  );

  app.delete(
    '/api/games/:id',
    ah(async (req, res) => {
      await games.delete(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/pilot/plan',
    ah(async (req, res) => {
      const body = req.body || {};
      const payload: PilotPlanRequest = {
        goal: typeof body.goal === 'string' ? body.goal : '',
        frame: typeof body.frame === 'string' ? body.frame : '',
        screen: body.screen && typeof body.screen === 'object' ? body.screen : undefined,
        platform: body.platform === 'android' ? 'android' : 'browser',
        history: Array.isArray(body.history) ? body.history : [],
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        allowActions: body.allowActions !== false,
      };
      const result = await planScreenPilot({ db, providers }, payload, (pref) => games.pickModel(pref));
      res.json(result);
    }),
  );

  // ---- Per-account appearance -------------------------------------------
  app.get(
    '/api/appearance',
    ah(async (req, res) => {
      const userId = req.auth?.userId ?? '';
      if (!userId) {
        res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.', messageAr: 'سجّل الدخول للمتابعة.' } });
        return;
      }
      const raw = await db.getUserSetting(userId, 'appearance');
      let parsed: any = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      res.json(normalizeAppearance(parsed));
    }),
  );

  app.put(
    '/api/appearance',
    ah(async (req, res) => {
      const userId = req.auth?.userId ?? '';
      if (!userId) {
        res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.', messageAr: 'سجّل الدخول للمتابعة.' } });
        return;
      }
      const next = normalizeAppearance(req.body);
      await db.setUserSetting(userId, 'appearance', JSON.stringify(next));
      res.json(next);
    }),
  );

  // ---- Agents -------------------------------------------------------------
  app.get(
    '/api/agents',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.list(owner));
    }),
  );

  app.post(
    '/api/agents',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const body = req.body || {};
      res.status(201).json(
        await agents.create({
          ownerId: owner,
          name: String(body.name ?? ''),
          glyph: typeof body.glyph === 'string' ? body.glyph : undefined,
          harness: body.harness,
          personaId: typeof body.personaId === 'string' ? body.personaId : null,
        }),
      );
    }),
  );

  app.patch(
    '/api/agents/:id',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const body = req.body || {};
      res.json(
        await agents.update(owner, req.params.id, {
          name: body.name,
          glyph: body.glyph,
          harness: body.harness,
          unrestricted: body.unrestricted,
        }),
      );
    }),
  );

  app.delete(
    '/api/agents/:id',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.remove(owner, req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/memory',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.memory(owner, req.params.id));
    }),
  );

  app.post(
    '/api/agents/:id/memory',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.addMemory(owner, req.params.id, String(req.body?.kind ?? 'note'), String(req.body?.content ?? ''));
      res.status(201).json({ ok: true });
    }),
  );

  // ---- Hosted agent screen ------------------------------------------------
  app.get(
    '/api/screen/status',
    ah(async (_req, res) => {
      res.json(screen.status());
    }),
  );

  app.get(
    '/api/agents/:id/screen',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      res.json({ status: screen.status(), session: screen.get(req.params.id) });
    }),
  );

  app.post(
    '/api/agents/:id/screen/open',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const session = await screen.open(owner, req.params.id);
      res.status(201).json(session);
    }),
  );

  app.post(
    '/api/agents/:id/screen/close',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      screenHub.shutdown(req.params.id);
      screenClients.get(req.params.id)?.close();
      screenClients.delete(req.params.id);
      await screen.close(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/agents/:id/screen/input',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const client = screenClients.get(req.params.id);
      if (!client) {
        res.status(409).json({ error: { code: 'SCREEN_NOT_STREAMING', message: 'Open the screen first.' } });
        return;
      }
      const body = req.body || {};
      const kind = String(body.type || '');
      if (kind === 'click') await client.mouse('mousePressed', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'release') await client.mouse('mouseReleased', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'move') await client.mouse('mouseMoved', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'text') await client.key(String(body.text ?? ''));
      else if (kind === 'key') await client.keyDown(String(body.key || 'Enter'), String(body.code || 'Enter'), Number(body.vk) || 13);
      else if (kind === 'goto') await client.navigate(String(body.url || 'about:blank'));
      else {
        res.status(400).json({ error: { code: 'SCREEN_BAD_INPUT', message: 'Unknown input type.' } });
        return;
      }
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/screen/stream',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const agentId = req.params.id;
      const session = await screen.open(owner, agentId);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ sessionId: session.id, liveUrl: session.liveUrl, expiresAt: session.expiresAt })}\n\n`);

      let client = screenClients.get(agentId);
      try {
        if (!client) {
          client = await CdpClient.connect(session.cdpUrl);
          await client.attachToPage();
          screenClients.set(agentId, client);
        }
        screen.touch(agentId);
      } catch (err) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: (err as Error).message })}\n\n`);
        res.end();
        return;
      }
      const detach = screenHub.attach(agentId, client, res, typeof req.query.profile === 'string' ? req.query.profile : '');

      const ping = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 20_000);
      const cleanup = () => {
        clearInterval(ping);
        detach();
        screen.release(agentId);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
  );

  app.get(
    '/api/agents/:id/projects',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.projects(owner, req.params.id));
    }),
  );

  app.post(
    '/api/agents/:id/projects',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.joinProject(owner, req.params.id, String(req.body?.projectId ?? ''), String(req.body?.branch ?? ''));
      res.status(201).json({ ok: true });
    }),
  );

  app.delete(
    '/api/agents/:id/projects/:projectId',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.leaveProject(owner, req.params.id, req.params.projectId);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/agents/:id/projects/:projectId/lock',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.lock(owner, req.params.id, req.params.projectId, String(req.body?.path ?? '')));
    }),
  );

  app.delete(
    '/api/agents/:id/projects/:projectId/lock',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.unlock(owner, req.params.id, req.params.projectId);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/runs',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.runs(owner, req.params.id));
    }),
  );

  app.get(
    '/api/agents/:id/runs/:runId/steps',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.steps(owner, req.params.id, req.params.runId));
    }),
  );

  // ---- Terminal sessions -------------------------------------------------
  const termOwner = (req: Request): string | null => req.auth?.userId ?? null;

  /**
   * Admin limits reach the terminal here: a closed terminal, or a workspace past
   * its disk quota, is refused at the route, not hidden in the UI.
   */
  async function assertTerminalAllowed(req: Request): Promise<string | null> {
    const owner = termOwner(req);
    if (!owner || req.auth?.user?.isOwner) return owner;
    const limits = await admin.limitsFor(owner);
    if (!limits.terminalAllowed) {
      throw new HttpError(403, 'TERMINAL_DISABLED', 'The terminal is turned off for this account.', 'الطرفية مقفولة على الحساب ده من الإدارة.');
    }
    if (limits.diskMb > 0 && (await admin.workspaceBytes(owner)) > limits.diskMb * 1024 * 1024) {
      throw new HttpError(413, 'DISK_LIMIT', `This workspace is over its ${limits.diskMb} MB quota.`, `مساحة الشغل عدّت الحد (${limits.diskMb} ميجا).`);
    }
    return owner;
  }

  app.post(
    '/api/terminal/open',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      if (!sessionId) throw badRequest('sessionId is required.', 'VALIDATION_ERROR');
      const owner = await assertTerminalAllowed(req);
      const ws = terminal.workspaceFor(owner, sessionId);
      // Put back any stored harness credentials before the shell starts.
      await terminalCreds.restore(owner, path.join(ws, '.home'));
      const info = terminal.open(owner, sessionId);
      // The jail is part of the answer, not a secret of the server: the Terminal
      // view shows it, and a fallback has to be visible rather than assumed.
      res.json({ ...info, sandbox: terminal.sandboxStatus(ws) });
    }),
  );

  app.get('/api/terminal/sessions', (req, res) => {
    const owner = termOwner(req);
    res.json(terminal.list().filter((s) => (owner ? s.ownerId === owner : true)));
  });

  app.get('/api/terminal/stream', ah(async (req, res) => {
    const sessionId = String(req.query.sessionId ?? '');
    if (!sessionId) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'sessionId is required.' } });
      return;
    }
    const owner = await assertTerminalAllowed(req);
    const info = terminal.open(owner, sessionId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const backlog = terminal.backlog(info.key);
    if (backlog) send('backlog', { data: backlog });
    send('ready', { key: info.key, cwd: info.cwd });
    const unsubscribe = terminal.subscribe(
      info.key,
      (chunk) => send('chunk', chunk),
      (code) => {
        send('exit', { code });
        res.end();
      },
    );
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  }));

  app.post(
    '/api/terminal/input',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const data = String(req.body?.data ?? '');
      if (!sessionId || !data) throw badRequest('sessionId and data are required.', 'VALIDATION_ERROR');
      const info = terminal.open(await assertTerminalAllowed(req), sessionId);
      terminal.write(info.key, data);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/terminal/run',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const command = String(req.body?.command ?? '');
      let approved = !!req.body?.approved;
      if (!sessionId || !command.trim()) throw badRequest('sessionId and command are required.', 'VALIDATION_ERROR');
      // An agent marked Unrestricted runs without stopping for approval. The
      // workspace boundary and the scrubbed environment stay exactly as they
      // are: no prompts is not the same as no isolation. Every automatic run is
      // written to that agent's memory so the change is visible after the fact.
      const actingAgent = String(req.body?.agentId ?? '');
      if (!approved && actingAgent) {
        try {
          const agent = await agents.get(termOwner(req) ?? '', actingAgent);
          if (agent.unrestricted) {
            approved = true;
            void agents.addMemory(termOwner(req) ?? '', actingAgent, 'audit', `Unrestricted run: ${command.slice(0, 200)}`);
          }
        } catch {
          // Unknown or foreign agent: fall back to the normal gate.
        }
      }
      const runOwner = await assertTerminalAllowed(req);
      const info = terminal.open(runOwner, sessionId);
      const verdict = terminal.submit(info.key, command, approved);
      // The admin log keeps every command an account ran, who ran it and
      // whether the approval gate let it through. The text is redacted by the
      // log itself, so a pasted key never lands in the panel.
      admin.log('terminal', {
        userId: runOwner,
        detail: command,
        meta: { sessionId, approved, accepted: verdict.accepted, needsApproval: verdict.needsApproval },
      });
      // A device-code login finishes asynchronously: snapshot the token files
      // a little after the command so a restart does not force a new login.
      const owner = termOwner(req);
      const home = path.join(info.cwd, '.home');
      for (const delay of [15_000, 45_000]) {
        const timer = setTimeout(() => {
          void terminalCreds.save(owner, home).catch(() => undefined);
        }, delay);
        timer.unref?.();
      }
      res.json(verdict);
    }),
  );

  app.post(
    '/api/terminal/resize',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const cols = Number(req.body?.cols ?? 0);
      const rows = Number(req.body?.rows ?? 0);
      if (!sessionId) throw badRequest('sessionId is required.', 'VALIDATION_ERROR');
      const info = terminal.open(termOwner(req), sessionId);
      terminal.resize(info.key, cols, rows);
      res.json({ ok: true, cols, rows });
    }),
  );

  app.post(
    '/api/terminal/close',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const info = terminal.open(termOwner(req), sessionId);
      terminal.close(info.key);
      res.json({ ok: true });
    }),
  );

  // ---- Terminal harness health ------------------------------------------
  // Answers the one question the terminal work depends on: can this instance
  // build and spawn a real PTY?
  app.get(
    '/api/terminal/health',
    ah(async (_req, res) => {
      const out: Record<string, any> = { node: process.version, platform: process.platform, arch: process.arch, sandbox: terminal.sandboxStatus() };
      try {
        const require = createRequire(import.meta.url);
        const pty = require('node-pty');
        const proc = pty.spawn('/bin/sh', ['-lc', 'echo PTY_OK; tty'], { cols: 80, rows: 24 });
        let data = '';
        proc.onData((d: string) => {
          data += d;
        });
        const exited = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          proc.onExit(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
        res.json({ ...out, pty: true, spawned: exited, output: data.trim().slice(0, 160) });
      } catch (err) {
        res.json({ ...out, pty: false, error: (err as Error).message });
      }
    }),
  );

  // ---- MCP servers -------------------------------------------------------
  app.get('/api/mcp/servers', async (req, res) => {
    res.json(await mcp.list(ownerFilter(req)));
  });

  app.post(
    '/api/mcp/servers',
    ah(async (req, res) => {
      const body = req.body || {};
      const server = await mcp.create({
        name: String(body.name ?? ''),
        transport: body.transport === 'stdio' ? 'stdio' : 'http',
        url: typeof body.url === 'string' ? body.url : '',
        command: typeof body.command === 'string' ? body.command : '',
        args: Array.isArray(body.args) ? body.args.map((a: any) => String(a)) : [],
        env: body.env && typeof body.env === 'object' ? body.env : {},
        ownerId: req.auth?.userId ?? null,
      });
      res.status(201).json(server);
    }),
  );

  app.patch(
    '/api/mcp/servers/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      res.json(
        await mcp.update(req.params.id, {
          name: body.name,
          url: body.url,
          command: body.command,
          enabled: body.enabled,
          args: Array.isArray(body.args) ? body.args.map((a: any) => String(a)) : undefined,
          env: body.env && typeof body.env === 'object' ? body.env : undefined,
        }),
      );
    }),
  );

  app.delete(
    '/api/mcp/servers/:id',
    ah(async (req, res) => {
      await mcp.remove(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/mcp/servers/:id/sync',
    ah(async (req, res) => {
      res.json(await mcp.sync(req.params.id));
    }),
  );

  app.post(
    '/api/mcp/servers/:id/call',
    ah(async (req, res) => {
      const body = req.body || {};
      const result = await mcp.callTool(req.params.id, String(body.tool ?? ''), body.arguments && typeof body.arguments === 'object' ? body.arguments : {});
      res.json(result);
    }),
  );

  // ---- Plugins -----------------------------------------------------------
  // A plugin adds commands, tools, prompt packs and MCP servers to one account.
  // Installing never runs code and never grants anything: a fresh install is
  // disabled, and enabling it records exactly the permissions the user saw.
  app.get('/api/plugins', async (req, res) => {
    res.json(await plugins.list(ownerFilter(req)));
  });

  app.get(
    '/api/plugins/catalog',
    ah(async (req, res) => {
      res.json(await plugins.catalogFor(ownerFilter(req)));
    }),
  );

  app.post(
    '/api/plugins',
    ah(async (req, res) => {
      const body = req.body || {};
      const plugin = await plugins.install({
        manifest: body.manifest,
        url: typeof body.url === 'string' ? body.url : undefined,
        catalogId: typeof body.catalogId === 'string' ? body.catalogId : undefined,
        ownerId: req.auth?.userId ?? null,
      });
      res.status(201).json(plugin);
    }),
  );

  app.patch(
    '/api/plugins/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      if (typeof body.enabled !== 'boolean') {
        throw badRequest('Send { enabled: true | false }.', 'PLUGIN_PATCH_INVALID', 'ابعت { enabled: true | false }.');
      }
      res.json(await plugins.setEnabled(req.params.id, body.enabled, body.approvePermissions === true));
    }),
  );

  app.delete(
    '/api/plugins/:id',
    ah(async (req, res) => {
      await plugins.uninstall(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get('/api/providers', async (_req, res) => {
    res.json(await providers.listProviders(ownerFilter(_req)));
  });

  app.post(
    '/api/providers',
    ah(async (req, res) => {
      const body = req.body || {};
      const provider = await providers.createProvider({
        ownerId: currentUserId(req),
        name: String(body.name ?? ''),
        baseUrl: String(body.baseUrl ?? ''),
        protocol: String(body.protocol ?? '') as Protocol,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      });
      res.status(201).json(provider);
    }),
  );

  app.patch(
    '/api/providers/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const patch: any = {};
      if (body.name !== undefined) patch.name = String(body.name);
      if (body.baseUrl !== undefined) patch.baseUrl = String(body.baseUrl);
      if (body.protocol !== undefined) patch.protocol = String(body.protocol);
      if (body.apiKey !== undefined) patch.apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      patch.fetchModels = !!body.fetchModels;
      const result = await providers.updateProvider(req.params.id, patch, ownerFilter(req));
      res.json(result);
    }),
  );

  app.delete(
    '/api/providers/:id',
    ah(async (req, res) => {
      await providers.deleteProvider(req.params.id, ownerFilter(req));
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/providers/test',
    ah(async (req, res) => {
      const body = req.body || {};
      const result = await providers.testProviderConfig({
        name: typeof body.name === 'string' ? body.name : 'test',
        baseUrl: String(body.baseUrl ?? ''),
        protocol: String(body.protocol ?? '') as Protocol,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      });
      res.json(result);
    }),
  );

  app.post(
    '/api/providers/:id/test',
    ah(async (req, res) => {
      const result = await providers.testExistingProvider(req.params.id, ownerFilter(req));
      res.json(result);
    }),
  );

  app.post(
    '/api/providers/:id/models/fetch',
    ah(async (req, res) => {
      const result = await providers.fetchAndStoreModelsAsync(req.params.id, ownerFilter(req));
      res.json(result);
    }),
  );

  // ---------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------

  app.get('/api/models', async (req, res) => {
    const providerId = typeof req.query.providerId === 'string' && req.query.providerId ? req.query.providerId : undefined;
    res.json(await providers.listModels(providerId, ownerFilter(req)));
  });

  app.post(
    '/api/models',
    ah(async (req, res) => {
      const body = req.body || {};
      const providerId = String(body.providerId ?? '');
      const modelId = String(body.modelId ?? '');
      if (!providerId) throw badRequest('providerId is required.', 'VALIDATION_ERROR');
      const model = await providers.addManualModel(providerId, modelId, typeof body.displayName === 'string' ? body.displayName : undefined, ownerFilter(req));
      res.status(201).json(model);
    }),
  );

  app.patch(
    '/api/models/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const allowed: Array<keyof ModelPatch> = [
        'displayName',
        'contextWindow',
        'maxOutputTokens',
        'temperature',
        'maxTokens',
        'topP',
        'streaming',
        'toolCalling',
        'inputPrice',
        'outputPrice',
      ];
      const patch: Record<string, any> = {};
      for (const key of allowed) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      res.json(await providers.updateModel(req.params.id, patch as ModelPatch, ownerFilter(req)));
    }),
  );

  app.delete(
    '/api/models/:id',
    ah(async (req, res) => {
      await providers.deleteModel(req.params.id, ownerFilter(req));
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  app.get('/api/projects', async (_req, res) => {
    res.json(await db.listProjects(ownerFilter(_req)));
  });

  app.post(
    '/api/projects',
    ah(async (req, res) => {
      const name = String(req.body?.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Project name is required.', 'VALIDATION_ERROR', 'اسم المشروع مطلوب.');
      res.status(201).json(await db.createProject(name, currentUserId(req)));
    }),
  );

  app.patch(
    '/api/projects/:id',
    ah(async (req, res) => {
      const name = String(req.body?.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Project name is required.', 'VALIDATION_ERROR');
      const updated = await db.updateProject(req.params.id, name, ownerFilter(req));
      if (!updated) throw notFound('Project not found.', 'PROJECT_NOT_FOUND');
      res.json(updated);
    }),
  );

  app.delete(
    '/api/projects/:id',
    ah(async (req, res) => {
      const owner = ownerFilter(req);
      const project = await db.getProject(req.params.id, owner);
      if (!project) throw notFound('Project not found.', 'PROJECT_NOT_FOUND');
      if (project.isDefault) throw badRequest('The default project cannot be deleted.', 'DEFAULT_PROJECT');
      for (const s of await db.listSessions(undefined, owner)) {
        if (s.projectId === project.id) runner.stop(s.id);
      }
      await db.deleteProject(project.id, owner);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  app.get('/api/sessions', async (req, res) => {
    const query = typeof req.query.query === 'string' ? req.query.query : undefined;
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    let list: SessionPublic[] = await db.listSessions(query, ownerFilter(req));
    if (projectId) list = list.filter((s) => s.projectId === projectId);
    res.json(await Promise.all(list.map((s) => decorateSession(s))));
  });

  app.post(
    '/api/sessions',
    ah(async (req, res) => {
      const body = req.body || {};
      const owner = ownerFilter(req);
      const projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : await db.getDefaultProjectId(owner);
      if (!await db.getProject(projectId, owner)) throw badRequest('Project not found.', 'PROJECT_NOT_FOUND');
      let persona = typeof body.personaId === 'string' && body.personaId ? await db.getPersona(body.personaId) : null;
      if (!persona) {
        // An account can name its own default persona; everyone else keeps the
        // general assistant. This is how the owner's persona becomes the default
        // for his new chats without changing the app for anyone else.
        let preferred = '';
        try {
          preferred = (await db.getSetting(`default_persona_id:${String(owner)}`)) || '';
        } catch {
          preferred = '';
        }
        if (preferred) persona = await db.getPersona(preferred);
      }
      if (!persona) persona = (await db.getPersona('builtin-general-en')) || (await db.listPersonas())[0] || null;
      if (!persona && typeof body.personaId === 'string' && body.personaId && !await db.getPersona('builtin-general-en')) {
        throw badRequest('Persona not found.', 'PERSONA_NOT_FOUND');
      }
      const personaId = persona?.id || 'builtin-general-en';
      const mode: AgentMode = body.mode === 'chat' || body.mode === 'plan' || body.mode === 'build' ? body.mode : 'build';
      let providerId: string | null = null;
      let modelId: string | null = null;
      if (body.providerId || body.modelId) {
        if (!body.providerId || !body.modelId) throw badRequest('Set both providerId and modelId.', 'VALIDATION_ERROR');
        try {
          const r = await providers.resolveModelForRun(String(body.providerId), String(body.modelId), ownerFilter(req));
          providerId = r.provider.id;
          modelId = r.model.model_id;
        } catch {
          throw badRequest('The selected model is not configured for that provider.', 'MODEL_NOT_FOUND');
        }
      } else {
        // The account's primary provider comes first: one setting decides what
        // a new chat starts on, ahead of any persona default.
        const primaryScope = settingsScope(req);
        const primaryPid = await primaryScope.get('default_provider_id');
        const primaryMid = await primaryScope.get('default_model_id');
        if (primaryPid && primaryMid) {
          try {
            const r = await providers.resolveModelForRun(primaryPid, primaryMid, ownerFilter(req));
            providerId = r.provider.id;
            modelId = r.model.model_id;
          } catch {
            /* the saved primary provider is gone; fall back below */
          }
        }
        if (!providerId) {
          const def = await resolveDefaultModelForPersona(persona, ownerFilter(req));
          if (def) {
            providerId = def.providerId;
            modelId = def.modelId;
          }
        }
      }
      let workspaceDir: string | undefined;
      if (body.workspaceDir !== undefined && body.workspaceDir !== null && body.workspaceDir !== '') {
        if (typeof body.workspaceDir !== 'string' || !path.isAbsolute(body.workspaceDir)) {
          throw badRequest('workspaceDir must be an absolute path.', 'VALIDATION_ERROR');
        }
        workspaceDir = path.resolve(body.workspaceDir);
      }
      const tokenBudget = Math.round(clampNumber(body.tokenBudget, 1000, 50_000_000, DEFAULT_TOKEN_BUDGET));
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
      const session = await db.createSession({
        ownerId: currentUserId(req),
        projectId,
        title,
        mode,
        personaId,
        providerId,
        modelId,
        workspaceDir,
        tokenBudget,
        private: body.private === true,
      });
      res.status(201).json(await decorateSession(session));
    }),
  );

  app.get(
    '/api/sessions/:id',
    ah(async (req, res) => {
      res.json(await decorateSession(await getSessionOr404(req.params.id, req)));
    }),
  );

  app.patch(
    '/api/sessions/:id',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const body = req.body || {};
      const patch: Parameters<StudioDB['updateSessionRow']>[1] = {};
      let personaChanged: { personaId: string; name: string; previousPersonaId: string } | null = null;
      if (body.title !== undefined) patch.title = String(body.title ?? '').trim().slice(0, 160);
      if (body.projectId !== undefined) {
        const pid = String(body.projectId);
        if (!await db.getProject(pid)) throw badRequest('Project not found.', 'PROJECT_NOT_FOUND');
        patch.projectId = pid;
      }
      if (body.mode !== undefined) {
        if (body.mode !== 'chat' && body.mode !== 'plan' && body.mode !== 'build') {
          throw badRequest('mode must be "chat", "plan" or "build".', 'VALIDATION_ERROR');
        }
        patch.mode = body.mode;
      }
      if (body.personaId !== undefined) {
        const persona = await db.getPersona(String(body.personaId));
        if (!persona) throw badRequest('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
        patch.personaId = persona.id;
        if (persona.id !== session.personaId) {
          personaChanged = { personaId: persona.id, name: persona.name, previousPersonaId: session.personaId };
        }
      }
      if (body.providerId !== undefined || body.modelId !== undefined) {
        const pid = 'providerId' in body ? (body.providerId ? String(body.providerId) : null) : session.providerId;
        const mid = 'modelId' in body ? (body.modelId ? String(body.modelId) : null) : session.modelId;
        if ((pid && !mid) || (!pid && mid)) throw badRequest('Set both providerId and modelId, or clear both.', 'VALIDATION_ERROR');
        if (pid && mid) {
          try {
            await providers.resolveModelForRun(pid, mid, ownerFilter(req));
          } catch {
            throw badRequest('The selected model is not configured for that provider.', 'MODEL_NOT_FOUND');
          }
        }
        patch.providerId = pid;
        patch.modelId = mid;
      }
      if (body.deviceId !== undefined) {
        const nextDevice = body.deviceId ? String(body.deviceId) : null;
        if (nextDevice) {
          const owned = (await devices.list(session.ownerId ?? '')).some((d) => d.id === nextDevice);
          if (!owned) throw badRequest('That device is not paired to this account.', 'DEVICE_NOT_FOUND');
        }
        patch.deviceId = nextDevice;
      }
      if (body.tokenBudget !== undefined) {
        patch.tokenBudget = Math.round(clampNumber(body.tokenBudget, 1000, 50_000_000, session.tokenBudget));
      }
      if (body.permissionsOverride !== undefined) {
        const src = body.permissionsOverride;
        if (!src || typeof src !== 'object' || Array.isArray(src)) {
          throw badRequest('permissionsOverride must be an object.', 'VALIDATION_ERROR');
        }
        const clean: Record<string, string> = {};
        for (const kind of ['read', 'write', 'shell', 'network'] as const) {
          const v = (src as any)[kind];
          if (v === undefined || v === 'ask') continue;
          if (v !== 'allow' && v !== 'deny') throw badRequest(`Invalid permission value for "${kind}".`, 'VALIDATION_ERROR');
          clean[kind] = v;
        }
        patch.permissionsOverride = clean;
      }
      const updated = await db.updateSessionRow(session.id, patch);
      if (!updated) throw notFound('Session not found.', 'SESSION_NOT_FOUND');
      if (personaChanged) {
        await bus.emit(session.id, 'persona_changed', personaChanged);
      }
      res.json(await decorateSession(updated));
    }),
  );

  app.delete(
    '/api/sessions/:id',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      runner.stop(req.params.id);
      await db.deleteSession(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/sessions/:id/messages',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      res.json(await db.getMessages(req.params.id));
    }),
  );

  app.post(
    '/api/sessions/:id/messages',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      if (runner.isRunning(session.id)) {
        throw conflict('The agent is still running for this session. Wait for it to finish or stop it first.', 'RUN_ACTIVE', 'الوكيل ما زال يعمل في هذه الجلسة. انتظر انتهاءه أو أوقفه أولاً.');
      }
      const body = req.body || {};
      const content = typeof body.content === 'string' ? body.content.replace(/\r\n/g, '\n') : '';
      if (content.length > 100_000) {
        throw badRequest('Message is too long (max 100,000 characters).', 'MESSAGE_TOO_LONG', 'الرسالة طويلة جداً (الحد 100,000 حرف).');
      }
      const attachments = sanitizeAttachments(body.attachments);
      if (!content.trim() && attachments.length === 0) {
        throw badRequest('Message content or an attachment is required.', 'EMPTY_MESSAGE', 'اكتب رسالة أو أرفق ملفاً.');
      }

      const isLocalRun = body.local === true;
      // Ensure the session has a usable model before starting a run.
      let providerId = session.providerId;
      let modelId = session.modelId;
      let modelUsable = isLocalRun;
      if (providerId && modelId) {
        try {
          await providers.resolveModelForRun(providerId, modelId, ownerFilter(req));
          modelUsable = true;
        } catch {
          modelUsable = false;
        }
      }
      if (!modelUsable) {
        const persona = await db.getPersona(session.personaId) || null;
        const def = await resolveDefaultModelForPersona(persona, ownerFilter(req));
        if (!def) {
          throw badRequest(
            'No AI model is configured. Open Settings → Providers, add a provider (e.g. OpenAI, Anthropic, Gemini or any OpenAI-compatible endpoint), fetch its models, then try again.',
            'NO_MODEL',
            'لا يوجد نموذج ذكاء اصطناعي مُعدّ. افتح الإعدادات ← المزوّدون وأضف مزوّداً وجلب النماذج ثم أعد المحاولة.',
          );
        }
        await db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }

      // A locked account never stores prompt text: the browser sends the sealed
      // copy that goes to disk and the plaintext only for this one run.
      const lock = await lockState(req);
      const contentCipher = typeof body.contentCipher === 'string' ? body.contentCipher.trim() : '';
      if (lock.locked && !isSealedText(contentCipher)) {
        throw badRequest(
          'This account is locked. Messages must arrive sealed by the browser.',
          'SEALED_REQUIRED',
          'الحساب مقفول. الرسالة لازم توصل مشفرة من المتصفح.',
        );
      }
      const history = lock.locked ? sanitizeLockedHistory(body.history) : undefined;
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'user',
        content: lock.locked ? contentCipher : content,
        attachments,
        tokensEst: estimateMessageTokens({ role: 'user', content, attachments }),
      });
      const attachmentMeta = attachments.map((a) => ({ type: a.type, name: a.name, mime: a.mime, size: a.size }));
      await bus.emit(session.id, 'user_message', {
        messageId: message.id,
        content,
        attachments: attachmentMeta,
        model: { providerId, modelId },
      }, { ephemeral: lock.locked });
      // The built-in local model runs in the browser, so the server only stores
      // the message and hands it back; no server-side run starts.
      if (body.local === true) {
        res.status(202).json({ ok: true, local: true, message });
        return;
      }
      const language = body.language === 'ar' || body.language === 'en' ? body.language : undefined;
      const { runId } = await runner.startRun(session.id, { language, history, locked: lock.locked });
      res.status(202).json({ ok: true, runId, message });
    }),
  );

  app.post(
    '/api/sessions/:id/local-reply',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const content = typeof req.body?.content === 'string' ? String(req.body.content).replace(/\r\n/g, '\n') : '';
      if (!content.trim()) throw badRequest('Reply content is required.', 'EMPTY_REPLY', 'محتوى الرد مطلوب.');
      if (content.length > 200_000) throw badRequest('Reply is too long.', 'REPLY_TOO_LONG', 'الرد طويل جداً.');
      const model = typeof req.body?.model === 'string' ? String(req.body.model).slice(0, 120) : 'local';
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'assistant',
        content,
        name: model,
        meta: { local: true, model },
      });
      await bus.emit(session.id, 'assistant_message', { messageId: message.id, role: 'assistant', content, local: true, model });
      res.status(201).json({ ok: true, message });
    }),
  );

  /**
   * Locked chats only: the browser seals the assistant reply it just streamed and
   * posts the ciphertext here, so the stored row is readable only with the key.
   * If the tab closes before this call, the reply is not stored at all - there is
   * no plaintext copy on the server to fall back to.
   */
  app.post(
    '/api/sessions/:id/seal',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const lock = await lockState(req);
      if (!lock.locked) throw badRequest('Sealing is only used on a locked account.', 'NOT_LOCKED', 'الحساب مش مقفول.');
      const body = req.body || {};
      const role = body.role === 'assistant' || body.role === 'user' ? body.role : null;
      if (!role) throw badRequest('Seal a message with role "assistant" or "user".', 'BAD_SEAL_ROLE');
      const cipher = typeof body.cipher === 'string' ? body.cipher.trim() : '';
      if (!isSealedText(cipher)) throw badRequest('cipher must be a sealed string produced by the browser.', 'BAD_CIPHER');
      const message = await db.addMessage({
        sessionId: session.id,
        role,
        content: cipher,
        tokensEst: Number(body.tokensEst) || 0,
        usage: body.usage && typeof body.usage === 'object' ? body.usage : null,
        meta: { sealed: true, ...(body.meta && typeof body.meta === 'object' ? body.meta : {}) },
      });
      res.status(201).json({ ok: true, message });
    }),
  );

  app.get(
    '/api/sessions/:id/live',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const sessionId = req.params.id;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write('retry: 3000\n\n');
      const rawAfter = (typeof req.query.after === 'string' ? req.query.after : req.header('last-event-id')) || '0';
      const after = Math.max(0, Number(rawAfter) || 0);
      let closed = false;
      const send = (event: LiveEvent) => {
        if (closed || res.writableEnded) return;
        try {
          const idLine = !event.ephemeral && event.seq > 0 ? `id: ${event.seq}\n` : '';
          res.write(`${idLine}data: ${JSON.stringify(event)}\n\n`);
        } catch {
          /* client went away */
        }
      };
      const unsubscribe = await bus.subscribe(sessionId, after, send);
      const heartbeat = setInterval(() => {
        if (closed || res.writableEnded) return;
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 15_000);
      req.on('close', () => {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      });
    }),
  );

  app.get(
    '/api/sessions/:id/events',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const after = Math.max(0, Number(req.query.after || 0) || 0);
      const limit = Math.min(5000, Math.max(1, Number(req.query.limit || 2000) || 2000));
      const events = await db.getEvents(req.params.id, after, limit);
      const lastSeq = events.length ? events[events.length - 1].seq : after;
      res.json({
        events,
        lastSeq,
        active: runner.isRunning(req.params.id),
        pendingApprovals: await runner.getPendingApprovals(req.params.id),
      });
    }),
  );

  app.get(
    '/api/sessions/:id/approvals',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      res.json(await runner.getPendingApprovals(req.params.id));
    }),
  );

  app.post(
    '/api/sessions/:id/approvals/:approvalId',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const decision = req.body?.decision;
      if (decision !== 'approve' && decision !== 'deny') {
        throw badRequest('decision must be "approve" or "deny".', 'VALIDATION_ERROR');
      }
      const resolved = await runner.resolveApproval(req.params.id, req.params.approvalId, {
        approved: decision === 'approve',
        remember: !!req.body?.remember,
      });
      if (!resolved) throw notFound('Approval request not found or already resolved.', 'APPROVAL_NOT_FOUND');
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/sessions/:id/stop',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const stopped = runner.stop(req.params.id);
      res.json({ ok: true, stopped });
    }),
  );

  // ---- Export / import --------------------------------------------------

  app.get(
    '/api/sessions/:id/export',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const messages = await db.getMessages(session.id);
      const format = req.query.format === 'md' || req.query.format === 'markdown' ? 'md' : 'json';
      if (format === 'md') {
        const persona = await db.getPersona(session.personaId);
        let modelLabel: string | undefined;
        if (session.providerId && session.modelId) {
          const prov = await db.getProviderRow(session.providerId);
          modelLabel = `${prov?.name || session.providerId} / ${session.modelId}`;
        }
        const md = renderSessionMarkdown(session, messages, { personaName: persona?.name, modelLabel });
        const filename = `ai-agent-studio-${session.id}.md`;
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(md);
        return;
      }
      const includeEvents = req.query.includeEvents === '1' || req.query.includeEvents === 'true';
      const payload = buildSessionExport(session, messages, {
        includeEvents,
        events: includeEvents ? await db.getEvents(session.id, 0, 5000) : undefined,
      });
      const filename = `ai-agent-studio-${session.id}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(payload, null, 2));
    }),
  );

  app.post(
    '/api/sessions/import',
    ah(async (req, res) => {
      const body = req.body || {};
      const rawContent = typeof body.content === 'string' ? body.content : typeof body.text === 'string' ? body.text : '';
      const declaredFormat = body.format === 'json' || body.format === 'markdown' ? body.format : undefined;
      if (!rawContent.trim()) throw badRequest('Import content is empty.', 'EMPTY_IMPORT', 'محتوى الاستيراد فارغ.');

      let importedTitle = '';
      let importedMode: AgentMode = 'build';
      let importedPersonaId: string | null = null;
      let importedProviderId: string | null = null;
      let importedModelId: string | null = null;
      let importedBudget: number | undefined;
      let importedMemory = '';
      let importedCompacted = 0;
      let importedOverride: Record<string, string> = {};
      const toInsert: Array<Partial<StoredMessage> & { role: ChatMessage['role']; content: string }> = [];

      const looksJson = declaredFormat === 'json' || (!declaredFormat && rawContent.trim().startsWith('{'));
      if (looksJson) {
        let parsed: any;
        try {
          parsed = JSON.parse(rawContent);
        } catch (err) {
          throw badRequest(`Invalid JSON file: ${(err as Error).message}`, 'INVALID_IMPORT', 'ملف JSON غير صالح.');
        }
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) {
          throw badRequest('Import JSON must contain a "messages" array (exported from AI Agent Studio).', 'INVALID_IMPORT', 'ملف الاستيراد يجب أن يحتوي على مصفوفة "messages".');
        }
        if (parsed.messages.length > 5000) throw badRequest('Too many messages to import (max 5000).', 'IMPORT_TOO_LARGE');
        const s = parsed.session && typeof parsed.session === 'object' ? parsed.session : {};
        importedTitle = typeof s.title === 'string' ? s.title.trim().slice(0, 160) : '';
        importedMode = s.mode === 'chat' || s.mode === 'plan' || s.mode === 'build' ? s.mode : 'build';
        importedPersonaId = typeof s.personaId === 'string' && await db.getPersona(s.personaId) ? s.personaId : null;
        if (typeof s.providerId === 'string' && typeof s.modelId === 'string') {
          try {
            const r = await providers.resolveModelForRun(s.providerId, s.modelId, ownerFilter(req));
            importedProviderId = r.provider.id;
            importedModelId = r.model.model_id;
          } catch {
            importedProviderId = null;
            importedModelId = null;
          }
        }
        importedBudget = s.tokenBudget !== undefined ? Math.round(clampNumber(s.tokenBudget, 1000, 50_000_000, DEFAULT_TOKEN_BUDGET)) : undefined;
        importedMemory = typeof s.memory === 'string' ? s.memory.slice(0, 20_000) : '';
        importedOverride = s.permissionsOverride && typeof s.permissionsOverride === 'object' ? s.permissionsOverride : {};
        for (const m of parsed.messages) {
          if (!m || typeof m !== 'object') continue;
          const role = m.role;
          if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
          let content = typeof m.content === 'string' ? m.content.slice(0, 300_000) : '';
          let attachments: Attachment[] = [];
          if (role === 'user' && Array.isArray(m.attachments) && m.attachments.length) {
            try {
              attachments = sanitizeAttachments(m.attachments);
            } catch {
              attachments = [];
            }
          }
          const item: any = { role, content: content || '' };
          if (attachments.length) item.attachments = attachments;
          if (role === 'assistant' && Array.isArray(m.toolCalls)) {
            const calls = m.toolCalls
              .filter((c: any) => c && typeof c.name === 'string')
              .slice(0, 50)
              .map((c: any, i: number) => ({
                id: typeof c.id === 'string' && c.id ? c.id.slice(0, 120) : `call_${i}`,
                name: c.name.slice(0, 120),
                arguments: typeof c.arguments === 'string' ? c.arguments.slice(0, 200_000) : '{}',
              }));
            if (calls.length) item.toolCalls = calls;
          }
          if (role === 'tool') {
            item.name = typeof m.name === 'string' ? m.name.slice(0, 120) : 'tool';
            item.toolCallId = typeof m.toolCallId === 'string' ? m.toolCallId.slice(0, 120) : '';
            if (!item.toolCallId) {
              // A tool row without a tool_call_id would break provider APIs; skip it.
              continue;
            }
          }
          toInsert.push(item);
        }
        importedCompacted = 0;
      } else {
        const parsedMd = parseImportedMarkdown(rawContent);
        importedTitle = (parsedMd.title || '').trim().slice(0, 160);
        for (const m of parsedMd.messages.slice(0, 5000)) toInsert.push({ role: m.role, content: m.content.slice(0, 300_000) });
        if (!toInsert.length) {
          throw badRequest(
            'No conversation messages were found in the Markdown file. Use the export format with "## User" and "## Assistant" sections.',
            'INVALID_IMPORT',
            'لم يتم العثور على رسائل في ملف Markdown. استخدم صيغة التصدير بعناوين "## User" و"## Assistant".',
          );
        }
      }

      const persona = importedPersonaId ? await db.getPersona(importedPersonaId) : await db.getPersona('builtin-general-en');
      if (!importedProviderId || !importedModelId) {
        const def = await resolveDefaultModelForPersona(persona || null, ownerFilter(req));
        if (def) {
          importedProviderId = def.providerId;
          importedModelId = def.modelId;
        }
      }
      const session = await db.createSession({
        ownerId: currentUserId(req),
        title: importedTitle,
        mode: importedMode,
        personaId: importedPersonaId || 'builtin-general-en',
        providerId: importedProviderId,
        modelId: importedModelId,
        tokenBudget: importedBudget,
      });
      if (importedMemory) await db.updateSessionRow(session.id, { memory: importedMemory, compactedCount: Math.max(0, Math.min(importedCompacted, toInsert.length)) });
      if (importedOverride && typeof importedOverride === 'object') {
        const clean: Record<string, string> = {};
        for (const kind of ['read', 'write', 'shell', 'network'] as const) {
          const v = importedOverride[kind];
          if (v === 'allow' || v === 'deny') clean[kind] = v;
        }
        if (Object.keys(clean).length) await db.updateSessionRow(session.id, { permissionsOverride: clean });
      }
      const baseTime = Date.now() - toInsert.length;
      toInsert.forEach(async (m, i) => {
        await db.addMessage({
          sessionId: session.id,
          role: m.role,
          content: m.content,
          attachments: m.attachments,
          toolCalls: m.toolCalls,
          toolCallId: m.toolCallId,
          name: m.name,
          tokensEst: estimateMessageTokens({ role: m.role, content: m.content, attachments: m.attachments, toolCalls: m.toolCalls }),
          createdAt: baseTime + i,
        });
      });
      res.status(201).json({ ok: true, session: await decorateSession(await getSessionOr404(session.id, req)), importedMessages: toInsert.length });
    }),
  );

  // ---- Workspace files & preview ---------------------------------------

  app.get(
    '/api/sessions/:id/files',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      fs.mkdirSync(session.workspaceDir, { recursive: true });
      const relInput = typeof req.query.path === 'string' ? req.query.path : '';
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput || '.', { allowRoot: true, followSymlink: false } as any);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists) throw notFound('Folder not found.', 'FOLDER_NOT_FOUND');
      if (!fs.statSync(p.abs).isDirectory()) throw badRequest('The requested path is not a folder.', 'NOT_A_FOLDER');
      let dirents: fs.Dirent[] = [];
      try {
        dirents = fs.readdirSync(p.abs, { withFileTypes: true });
      } catch {
        dirents = [];
      }
      const entries = dirents.slice(0, 1500).map((entry) => {
        const full = path.join(p.abs, entry.name);
        let size = 0;
        let mtime = 0;
        try {
          const st = fs.lstatSync(full);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {
          /* ignore */
        }
        return {
          name: entry.name,
          path: toRel(p.root, full),
          type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'symlink' : 'file',
          size,
          mtime,
        };
      });
      entries.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
      res.json({ path: p.rel === '.' ? '' : p.rel, workspace: p.root, entries, total: dirents.length });
    }),
  );

  app.get(
    '/api/sessions/:id/files/content',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      fs.mkdirSync(session.workspaceDir, { recursive: true });
      const relInput = typeof req.query.path === 'string' ? req.query.path : '';
      if (!relInput) throw badRequest('path is required.', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists) throw notFound('File not found.', 'FILE_NOT_FOUND');
      const stat = fs.statSync(p.abs);
      if (!stat.isFile()) throw badRequest('Not a file.', 'NOT_A_FILE');
      if (stat.size > 512 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', 'File is too large to preview (max 512 KB).', 'الملف كبير جداً للعرض (الحد 512 كيلوبايت).');
      const buf = fs.readFileSync(p.abs);
      if (buf.subarray(0, 8192).includes(0)) throw new HttpError(415, 'FILE_BINARY', 'Binary files cannot be previewed as text.', 'لا يمكن عرض الملفات الثنائية كنص.');
      res.json({ path: p.rel, content: buf.toString('utf8'), size: stat.size, mtime: stat.mtimeMs });
    }),
  );

  app.get(
    '/api/sessions/:id/preview/*',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const relInput = (req.params as any)[0] || '';
      if (!relInput) throw badRequest('path is required.', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const stat = fs.statSync(p.abs);
      if (stat.size > 25 * 1024 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', 'File is too large to serve (max 25 MB).');
      const ext = path.extname(p.abs).toLowerCase();
      res.setHeader('Content-Type', PREVIEW_MIME[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.send(fs.readFileSync(p.abs));
    }),
  );

  // ---------------------------------------------------------------------------
  // Personas
  // ---------------------------------------------------------------------------

  app.get('/api/personas', async (_req, res) => {
    res.json(await db.listPersonas());
  });

  app.get('/api/personas/export', async (req, res) => {
    const all = await db.listPersonas();
    const only = typeof req.query.id === 'string' && req.query.id ? all.filter((p: PersonaPublic) => p.id === req.query.id) : all;
    const payload = { format: 'ai-agent-studio-personas', version: 1, exportedAt: Date.now(), personas: only };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ai-agent-studio-personas.json"');
    res.send(JSON.stringify(payload, null, 2));
  });

  app.post(
    '/api/personas',
    ah(async (req, res) => {
      const input = (await sanitizePersonaPayload(req.body, false)) as PersonaInput;
      const created = await db.createPersona(input);
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/personas/import',
    ah(async (req, res) => {
      const body = req.body;
      let list: any[] = [];
      if (Array.isArray(body)) list = body;
      else if (body && Array.isArray(body.personas)) list = body.personas;
      else if (body && typeof body === 'object' && body.name !== undefined) list = [body];
      if (!list.length) throw badRequest('No personas found to import. Provide a personas export JSON.', 'INVALID_IMPORT', 'لا توجد شخصيات للاستيراد.');
      if (list.length > 100) throw badRequest('Too many personas to import (max 100).', 'IMPORT_TOO_LARGE');
      const created: PersonaPublic[] = [];
      const errors: string[] = [];
      for (const item of list) {
        try {
          const input = (await sanitizePersonaPayload(item, false)) as PersonaInput;
          created.push(await db.createPersona(input));
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Invalid persona';
          if (errors.length < 10) errors.push(`${typeof item?.name === 'string' ? item.name : 'persona'}: ${msg}`);
        }
      }
      if (!created.length) throw badRequest(`No valid personas found. ${errors.join('; ')}`, 'INVALID_IMPORT', 'لم يتم العثور على شخصيات صالحة.');
      res.status(201).json({ ok: true, created, errors });
    }),
  );

  app.post(
    '/api/personas/:id/duplicate',
    ah(async (req, res) => {
      const src = await db.getPersona(req.params.id);
      if (!src) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      const name = `${src.name} (copy)`.slice(0, 80);
      const created = await db.createPersona({
        name,
        avatar: src.avatar,
        description: src.description,
        systemPrompt: src.systemPrompt,
        defaultProviderId: src.defaultProviderId,
        defaultModelId: src.defaultModelId,
        temperature: src.temperature,
        enabledSkills: [...src.enabledSkills],
        toolPermissions: { ...src.toolPermissions },
        language: src.language,
      });
      res.status(201).json(created);
    }),
  );

  app.patch(
    '/api/personas/:id',
    ah(async (req, res) => {
      const existing = await db.getPersona(req.params.id);
      if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      const patch = await sanitizePersonaPayload(req.body, true);
      const updated = await db.updatePersona(req.params.id, patch);
      // Record that a human edited this persona. Built-in text is refreshed by
      // the seed on deploy, and this marker is what stops that refresh from
      // throwing away an edit made in the UI.
      await db.setSetting(`persona_user_edited:${req.params.id}`, String(Date.now()));
      res.json(updated);
    }),
  );

  app.delete(
    '/api/personas/:id',
    ah(async (req, res) => {
      const existing = await db.getPersona(req.params.id);
      if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      if (existing.isBuiltin) {
        throw badRequest('Built-in personas cannot be deleted. Duplicate one and edit the copy instead.', 'BUILTIN_PERSONA', 'لا يمكن حذف الشخصيات المدمجة. انسخها وعدّل النسخة بدلاً من ذلك.');
      }
      await db.deletePersona(req.params.id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Skills
  // ---------------------------------------------------------------------------

  const uploadZip = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  const uploadRe = multer({ dest: tmpUploadDir, limits: { fileSize: 300 * 1024 * 1024, files: 1 } });

  app.get('/api/skills', async (_req, res) => {
    res.json(await skills.listSkills());
  });

  app.post(
    '/api/skills',
    ah(async (req, res) => {
      const body = req.body || {};
      const hasContent = typeof body.content === 'string' && body.content.trim().length > 0;
      const hasFiles = Array.isArray(body.files) && body.files.length > 0;
      const hasUrl = typeof body.url === 'string' && body.url.trim().length > 0;
      const modes = [hasContent, hasFiles, hasUrl].filter(Boolean).length;
      if (modes !== 1) {
        throw badRequest('Provide exactly one of: "content" (SKILL.md text), "files" (folder import) or "url".', 'VALIDATION_ERROR', 'قدّم أحد الخيارات فقط: محتوى SKILL.md أو ملفات مجلد أو رابط.');
      }
      let created: SkillPublic;
      if (hasUrl) {
        created = await importSkillFromUrl(body.url.trim());
      } else if (hasFiles) {
        try {
          created = await skills.importFiles(body.files as SkillImportFile[], 'folder');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw badRequest((err as Error).message, 'INVALID_SKILL', 'ملفات المهارة غير صالحة.');
        }
      } else {
        try {
          created = await skills.createFromContent(body.content, 'paste');
        } catch (err) {
          throw badRequest((err as Error).message, 'INVALID_SKILL_MD', 'محتوى SKILL.md غير صالح.');
        }
      }
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/skills/import-zip',
    uploadZip.single('file'),
    ah(async (req, res) => {
      const file = req.file;
      if (!file) throw badRequest('No ZIP file uploaded (field name must be "file").', 'FILE_REQUIRED', 'لم يتم رفع ملف ZIP.');
      let zip: AdmZip;
      try {
        zip = new AdmZip(file.buffer);
      } catch {
        throw badRequest('The uploaded file is not a valid ZIP archive.', 'INVALID_ZIP', 'الملف المرفوع ليس أرشيف ZIP صالحاً.');
      }
      const files = zipToImportFiles(zip);
      try {
        const created = await skills.importFiles(files, 'zip');
        res.status(201).json(created);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw badRequest((err as Error).message, 'INVALID_SKILL', 'حزمة المهارة غير صالحة.');
      }
    }),
  );

  app.get(
    '/api/skills/:id/resource',
    ah(async (req, res) => {
      const row = await db.getSkillRow(req.params.id);
      if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
      const rel = typeof req.query.path === 'string' ? req.query.path : '';
      try {
        const resource = await skills.readResource(row.slug, rel);
        res.json(resource);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw badRequest((err as Error).message, 'INVALID_PATH');
      }
    }),
  );

  app.patch(
    '/api/skills/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const patch: any = {};
      if (body.name !== undefined) patch.name = String(body.name);
      if (body.description !== undefined) patch.description = String(body.description);
      if (body.version !== undefined) patch.version = String(body.version);
      if (body.instructions !== undefined) patch.instructions = String(body.instructions);
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be a boolean.', 'VALIDATION_ERROR');
        patch.enabled = body.enabled;
      }
      if (body.source !== undefined) patch.source = String(body.source).slice(0, 400);
      res.json(await skills.updateSkill(req.params.id, patch));
    }),
  );

  app.delete(
    '/api/skills/:id',
    ah(async (req, res) => {
      await skills.deleteSkill(req.params.id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  app.get(
    '/api/settings',
    ah(async (req, res) => {
      res.json(await getSettingsPublic(req));
    }),
  );

  app.patch(
    '/api/settings',
    ah(async (req, res) => {
      const body = req.body || {};
      const scope = settingsScope(req);
      if (body.userName !== undefined) {
        await scope.set('user_name', String(body.userName ?? '').trim().slice(0, 60) || 'User');
      }
      if (body.language !== undefined) {
        if (body.language !== 'en' && body.language !== 'ar') throw badRequest('language must be "en" or "ar".', 'VALIDATION_ERROR');
        await scope.set('language', body.language);
      }
      if (body.cacheEnabled !== undefined) {
        await scope.set('cache_enabled', body.cacheEnabled ? 'true' : 'false');
      }
      if (body.autoApproveTools !== undefined) {
        await scope.set('auto_approve_tools', body.autoApproveTools ? 'true' : 'false');
      }
      if ('webSearchApiKey' in body) {
        const raw = typeof body.webSearchApiKey === 'string' ? body.webSearchApiKey.trim() : '';
        if (raw) {
          await scope.set('web_search_key_enc', vault.encrypt(raw));
          await scope.set('web_search_key_hint', maskSecret(raw));
        } else {
          await scope.set('web_search_key_enc', null);
          await scope.set('web_search_key_hint', null);
        }
      }
      if ('utilityProviderId' in body || 'utilityModelId' in body) {
        const curPid = await scope.get('utility_provider_id');
        const curMid = await scope.get('utility_model_id');
        const nextPid = 'utilityProviderId' in body ? (body.utilityProviderId ? String(body.utilityProviderId) : null) : curPid;
        const nextMid = 'utilityModelId' in body ? (body.utilityModelId ? String(body.utilityModelId) : null) : curMid;
        if (nextPid === 'off') {
          await scope.set('utility_provider_id', 'off');
          await scope.set('utility_model_id', null);
        } else if (nextPid && nextMid) {
          if (!await db.getProviderRow(nextPid)) throw badRequest('Utility provider not found.', 'PROVIDER_NOT_FOUND');
          if (!await db.getModelByProviderModel(nextPid, nextMid)) {
            throw badRequest('The utility model is not configured for the selected provider.', 'UTILITY_MODEL_NOT_FOUND');
          }
          await scope.set('utility_provider_id', nextPid);
          await scope.set('utility_model_id', nextMid);
        } else if (!nextPid && !nextMid) {
          await scope.set('utility_provider_id', null);
          await scope.set('utility_model_id', null);
        } else {
          throw badRequest('Select both a utility provider and a utility model, or clear both.', 'VALIDATION_ERROR');
        }
      }
      if ('defaultProviderId' in body || 'defaultModelId' in body) {
        const curPid = await scope.get('default_provider_id');
        const curMid = await scope.get('default_model_id');
        const nextPid = 'defaultProviderId' in body ? (body.defaultProviderId ? String(body.defaultProviderId) : null) : curPid;
        const nextMid = 'defaultModelId' in body ? (body.defaultModelId ? String(body.defaultModelId) : null) : curMid;
        if (!nextPid && !nextMid) {
          await scope.set('default_provider_id', null);
          await scope.set('default_model_id', null);
        } else if (nextPid && nextMid) {
          if (!await db.getProviderRow(nextPid)) throw badRequest('Primary provider not found.', 'PROVIDER_NOT_FOUND');
          if (!await db.getModelByProviderModel(nextPid, nextMid)) {
            throw badRequest('The primary model is not configured for the selected provider.', 'DEFAULT_MODEL_NOT_FOUND');
          }
          await scope.set('default_provider_id', nextPid);
          await scope.set('default_model_id', nextMid);
        } else {
          throw badRequest('Select both a primary provider and a primary model, or clear both.', 'VALIDATION_ERROR');
        }
      }
      res.json(await getSettingsPublic(req));
    }),
  );

  app.post(
    '/api/settings/cache/clear',
    ah(async (_req, res) => {
      await db.clearCache();
      res.json({ ok: true, cacheEntries: (await db.getCacheStats()).entries });
    }),
  );

  // ---------------------------------------------------------------------------
  // Usage dashboard
  // ---------------------------------------------------------------------------

  app.get(
    '/api/usage/dashboard',
    ah(async (req, res) => {
      // tzOffset = JavaScript Date#getTimezoneOffset() (minutes UTC-minus-local).
      const tzOffset = Number.isFinite(Number(req.query.tzOffset)) ? clampNumber(req.query.tzOffset, -840, 840, 0) : 0;
      res.json(await db.getUsageDashboard(tzOffset));
    }),
  );

  // ---------------------------------------------------------------------------
  // Reverse-engineering lab
  // ---------------------------------------------------------------------------

  app.get(
    '/api/re/tools',
    ah(async (_req, res) => {
      res.json({ tools: await getReToolsStatus() });
    }),
  );

  app.post(
    '/api/re/inspect',
    ah(async (req, res) => {
      const body = req.body || {};
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const relInput = typeof body.path === 'string' ? body.path.trim() : '';
      if (!relInput) throw badRequest('path is required (a file inside the workspace, e.g. "re-uploads/app.apk").', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const inspection = await analyzer.inspectFile(p.abs);
      res.json({ ok: true, inspection, markdown: buildInspectionMarkdown(inspection), workspaceDir, path: p.rel });
    }),
  );

  app.post(
    '/api/re/scan',
    ah(async (req, res) => {
      const body = req.body || {};
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const relInput = typeof body.path === 'string' ? body.path.trim() : '';
      if (!relInput) throw badRequest('path is required (a file inside the workspace, e.g. "re-uploads/app.apk").', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const report = await analyzer.scanFile(p.abs);
      report.workspacePath = p.rel;
      report.markdown = buildReportMarkdown(report);
      const saved = saveReReport(workspaceDir, report);
      res.json({ ok: true, report, markdown: report.markdown, reportBase: saved.base, reportPaths: saved.paths, workspaceDir });
    }),
  );

  app.post(
    '/api/re/scan-upload',
    uploadRe.single('file'),
    ah(async (req, res) => {
      const file = (req as any).file as Express.Multer.File | undefined;
      const cleanup = () => {
        if (file?.path) {
          try {
            fs.rmSync(file.path, { force: true });
          } catch {
            /* ignore */
          }
        }
      };
      try {
        if (!file) throw badRequest('No file uploaded (multipart field name must be "file").', 'FILE_REQUIRED', 'لم يتم رفع أي ملف.');
        const sessionId = typeof req.body?.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : undefined;
        const workspaceDir = await resolveReWorkspace(sessionId);
        const original = file.originalname || 'upload.apk';
        const ext = path.extname(original).toLowerCase();
        if (!RE_UPLOAD_EXTS.has(ext)) {
          throw badRequest(
            `Unsupported file type "${ext || 'unknown'}". Supported: ${[...RE_UPLOAD_EXTS].join(', ')}`,
            'UNSUPPORTED_FILE_TYPE',
            'نوع الملف غير مدعوم. الأنواع المدعومة: APK, XAPK, APKS, APKM, JAR, AAR, IPA, ZIP, DEX.',
          );
        }
        const uploadsDir = path.join(workspaceDir, 're-uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });
        const baseName = safeFileName(original, `upload${ext}`);
        const stem = baseName.toLowerCase().endsWith(ext) ? baseName.slice(0, -ext.length) || 'upload' : baseName;
        let target = path.join(uploadsDir, `${stem}${ext}`);
        let i = 2;
        while (fs.existsSync(target) && i < 1000) target = path.join(uploadsDir, `${stem}-${i++}${ext}`);
        try {
          fs.renameSync(file.path, target);
        } catch {
          fs.copyFileSync(file.path, target);
          cleanup();
        }
        const uploadedRel = `re-uploads/${path.basename(target)}`;
        let report: ReScanReport;
        try {
          report = await analyzer.scanFile(target);
        } catch (err) {
          throw badRequest(`Could not analyze the uploaded file: ${(err as Error).message}`, 'RE_SCAN_FAILED', 'تعذّر تحليل الملف المرفوع.');
        }
        report.workspacePath = uploadedRel;
        report.markdown = buildReportMarkdown(report);
        const saved = saveReReport(workspaceDir, report);
        res.status(201).json({
          ok: true,
          uploadedPath: uploadedRel,
          workspaceDir,
          report,
          markdown: report.markdown,
          reportBase: saved.base,
          reportPaths: saved.paths,
        });
      } finally {
        cleanup();
      }
    }),
  );

  app.get(
    '/api/re/reports',
    ah(async (req, res) => {
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      res.json({ reports: listReReports(workspaceDir), workspaceDir });
    }),
  );

  app.get(
    '/api/re/reports/:base',
    ah(async (req, res) => {
      const base = req.params.base;
      if (!isSafeBaseName(base)) throw badRequest('Invalid report name.', 'VALIDATION_ERROR');
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const jsonPath = path.join(workspaceDir, 're-reports', `${base}.json`);
      if (!fs.existsSync(jsonPath)) throw notFound('Report not found.', 'REPORT_NOT_FOUND', 'التقرير غير موجود.');
      let report: ReScanReport;
      try {
        report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        throw badRequest('The report file is unreadable or corrupt.', 'REPORT_CORRUPT');
      }
      const mdPath = path.join(workspaceDir, 're-reports', `${base}.md`);
      const markdown = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : buildReportMarkdown(report);
      res.json({ ok: true, base, report, markdown, workspaceDir });
    }),
  );

  app.delete(
    '/api/re/reports/:base',
    ah(async (req, res) => {
      const base = req.params.base;
      if (!isSafeBaseName(base)) throw badRequest('Invalid report name.', 'VALIDATION_ERROR');
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const jsonPath = path.join(workspaceDir, 're-reports', `${base}.json`);
      const mdPath = path.join(workspaceDir, 're-reports', `${base}.md`);
      if (!fs.existsSync(jsonPath) && !fs.existsSync(mdPath)) throw notFound('Report not found.', 'REPORT_NOT_FOUND');
      fs.rmSync(jsonPath, { force: true });
      fs.rmSync(mdPath, { force: true });
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Unknown API routes, static frontend, error handler
  // ---------------------------------------------------------------------------

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API endpoint not found.' } });
  });

  // Android verifies the Trusted Web Activity against this exact path, without
  // credentials and without following a redirect. express.static ignores
  // dot-directories by default, so it is served explicitly here.
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(
      JSON.stringify([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.aiagentstudio.twa',
            sha256_cert_fingerprints: [
              '06:09:0B:34:73:A1:D9:45:66:14:21:30:1D:2E:C2:B6:EC:45:74:2F:CE:6D:DA:46:D2:28:93:4C:ED:55:8D:91',
            ],
          },
        },
      ]),
    );
  });

  if (fs.existsSync(config.distDir)) {
    // Serve the pre-compressed sibling when the client accepts gzip. On a phone
    // this is the difference between ~1 MB and ~350 KB of blocking assets.
    const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt']);
    const MIME: Record<string, string> = {
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json',
      '.txt': 'text/plain; charset=utf-8',
    };
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const ext = path.extname(req.path).toLowerCase();
      if (!COMPRESSIBLE.has(ext)) return next();
      if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
      const rel = decodeURIComponent(req.path.replace(/^\/+/, ''));
      if (!rel || rel.includes('..')) return next();
      const plain = path.join(config.distDir, rel);
      if (!plain.startsWith(config.distDir)) return next();
      const gz = `${plain}.gz`;
      if (!fs.existsSync(gz)) return next();
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
      res.setHeader('Vary', 'Accept-Encoding');
      const normalized = plain.replace(/\\/g, '/');
      if (normalized.endsWith('/index.html') || normalized.endsWith('/sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (normalized.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      res.sendFile(gz);
    });
    app.use(
      express.static(config.distDir, {
        index: false,
        maxAge: '1h',
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.endsWith('/sw.js') || normalized.endsWith('/manifest.webmanifest') || normalized.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (normalized.includes('/assets/')) {
            // Vite hashes every filename under /assets/, so it is safe to cache forever.
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexFile = path.join(config.distDir, 'index.html');
      if (!fs.existsSync(indexFile)) return next();
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, DEFAULT_TOKEN_BUDGET, type AppConfig } from './config';
import { StudioDB, DEFAULT_PROJECT_ID, type ModelRow } from './db';
import { Vault, maskSecret } from './crypto';
import { describeStorage, isSealedText, logEvent, redactForLog, transportSecurity } from './privacy';
import { EventBus } from './events';
import { ProviderService } from './providers/service';
import { McpService } from './mcp/service';
import { PluginService } from './plugins/service';
import { TerminalService } from './terminal/service';
import { TerminalCredentials } from './terminal/credentials';
import { AgentService } from './agents/service';
import { ScreenService } from './screen/service';
import { CdpClient } from './screen/cdp';
import { ScreenHub } from './screen/hub';
import { PairService } from './pair/service';
import { mountPairRoutes } from './pair/routes';
import type { VoiceOptions } from './voice';
import { normalizeAppearance } from '../shared/appearance';
import { SkillEngine } from './skills/engine';
import { ReAnalyzer, buildInspectionMarkdown, buildReportMarkdown } from './re/analyzer';
import { createToolRegistry } from './tools';
import { SubAgentOrchestrator } from './agents/subagents';
import { DeviceService } from './devices/service';
import { AgentRunner } from './agent/runner';
import { HttpError, badRequest, conflict, errorResponseBody, notFound } from './errors';
import { setDeviceRunner } from './tools/deviceBridge';
import { SupportService } from './support/service';
import { BrowserService, screenKey } from './browser/service';
import { ScheduleService, ScheduleTicker } from './schedule/service';
import { AutonomyLoop, AutonomyService, mountAutonomyRoutes } from './autonomy/service';
import { SUPPORT_AMOUNTS_NOTE, SUPPORT_PURPOSE, visibleSupportMethods } from '../shared/support';
import { seedOwnerPersona, seedPersonas, seedSkills } from './seed';
import { resolveWorkspacePath, safeFileName, toRel } from './tools/fsSafe';
import { assertPublicHttpUrl } from './tools/webTools';
import { buildSessionExport, parseImportedMarkdown, renderSessionMarkdown } from './transfer';
import { estimateMessageTokens } from '../shared/tokens';
import { clampNumber } from '../shared/tokens';
import { MAX_SYSTEM_PROMPT_CHARS } from '../shared/constants';
import { AuthService } from './accounts';
import { AdminService } from './admin/service';
import { mountAdminRoutes } from './admin/routes';
import { GameService, planScreenPilot } from './games/service';
import type {
  AboutInfo,
  AgentMode,
  Attachment,
  ChatMessage,
  LiveEvent,
  ModelPatch,
  PendingApproval,
  PersonaInput,
  PersonaPublic,
  PilotPlanRequest,
  Protocol,
  ReScanReport,
  ReToolStatus,
  SessionPublic,
  SettingsPublic,
  SkillImportFile,
  SkillPublic,
  StoredMessage,
  TokenUsage,
  ToolPermissions,
} from '../shared/types';
import { DEFAULT_TOOL_PERMISSIONS } from '../shared/types';

export interface AppServices {
  config: AppConfig;
  db: StudioDB;
  vault: Vault;
  bus: EventBus;
  providers: ProviderService;
  skills: SkillEngine;
  analyzer: ReAnalyzer;
  tools: ReturnType<typeof createToolRegistry>;
  runner: AgentRunner;
  games: GameService;
  app: express.Express;
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown;

function ah(fn: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * The transcript a locked chat sends with each turn: the browser decrypted it
 * and the server keeps it only for the length of the run. Bounded so a client
 * cannot use the field as unbounded storage.
 */
function sanitizeLockedHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  let total = 0;
  for (const item of raw.slice(-200)) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as any).role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = typeof (item as any).content === 'string' ? String((item as any).content) : '';
    if (!content || content.length > 100_000) continue;
    total += content.length;
    if (total > 2_000_000) break;
    out.push({ role, content, attachments: [] } as ChatMessage);
  }
  return out;
}

function asString(value: unknown, max = 10_000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function isSafeBaseName(base: string): boolean {
  return /^[A-Za-z0-9._-]{1,180}$/.test(base) && !base.includes('..');
}

const IMAGE_DATAURL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/;

function sanitizeAttachments(raw: unknown): Attachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('attachments must be an array.', 'INVALID_ATTACHMENT');
  if (raw.length > 8) throw badRequest('Too many attachments (max 8).', 'TOO_MANY_ATTACHMENTS');
  const out: Attachment[] = [];
  let imageCount = 0;
  let textTotal = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw badRequest('Invalid attachment.', 'INVALID_ATTACHMENT');
    const obj = item as Record<string, any>;
    const name = safeFileName(String(obj.name || 'file'), 'file').slice(0, 120);
    if (obj.type === 'image') {
      if (imageCount >= 4) throw badRequest('Too many image attachments (max 4).', 'TOO_MANY_ATTACHMENTS');
      const dataUrl = typeof obj.dataUrl === 'string' ? obj.dataUrl.trim() : '';
      const m = IMAGE_DATAURL_RE.exec(dataUrl);
      if (!m) {
        throw badRequest(`Unsupported or invalid image attachment "${name}". Use PNG, JPEG, WebP or GIF images.`, 'INVALID_IMAGE');
      }
      const b64 = m[2].replace(/\s+/g, '');
      const size = Math.floor((b64.length * 3) / 4);
      if (size > 5 * 1024 * 1024) throw badRequest(`Image "${name}" is too large (max 5 MB).`, 'IMAGE_TOO_LARGE', `الصورة "${name}" كبيرة جداً (الحد 5 ميجابايت).`);
      const mime = m[1] === 'jpg' ? 'image/jpeg' : `image/${m[1]}`;
      out.push({ type: 'image', name, mime, size, dataUrl: `data:${mime};base64,${b64}` });
      imageCount++;
    } else if (obj.type === 'text') {
      const text = typeof obj.text === 'string' ? obj.text : '';
      if (!text.trim()) throw badRequest(`Text attachment "${name}" is empty.`, 'INVALID_ATTACHMENT');
      if (text.length > 60_000) throw badRequest(`Text attachment "${name}" is too large (max 60,000 characters).`, 'TEXT_TOO_LARGE', `المرفق النصي "${name}" كبير جداً (الحد 60,000 حرف).`);
      textTotal += text.length;
      if (textTotal > 120_000) throw badRequest('Total text attachment size is too large (max 120,000 characters).', 'TEXT_TOO_LARGE', 'إجمالي حجم المرفقات النصية كبير جداً (الحد 120,000 حرف).');
      const mime = typeof obj.mime === 'string' && obj.mime.trim() ? obj.mime.trim().slice(0, 80) : 'text/plain';
      out.push({ type: 'text', name, mime, size: Buffer.byteLength(text, 'utf8'), text });
    } else {
      throw badRequest('Attachment type must be "image" or "text".', 'INVALID_ATTACHMENT');
    }
  }
  return out;
}

function zipToImportFiles(zip: AdmZip): SkillImportFile[] {
  const files: SkillImportFile[] = [];
  let total = 0;
  let count = 0;
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    if (count >= 300) throw badRequest('Too many files in skill package (max 300).', 'SKILL_TOO_MANY_FILES');
    const rawName = entry.entryName.replace(/\\/g, '/');
    if (!rawName || rawName.startsWith('/') || rawName.includes('\0')) continue;
    if (rawName.split('/').some((seg) => seg === '..' || seg === '.')) continue;
    if (rawName.startsWith('__MACOSX/') || rawName.endsWith('.DS_Store')) continue;
    const data = entry.getData();
    if (data.length > 5 * 1024 * 1024) throw badRequest(`File "${rawName}" is too large (max 5 MB).`, 'SKILL_FILE_TOO_LARGE');
    total += data.length;
    if (total > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB uncompressed).', 'SKILL_PACKAGE_TOO_LARGE');
    const isText = !data.includes(0);
    files.push({ path: rawName, content: isText ? data.toString('utf8') : data.toString('base64'), encoding: isText ? 'utf8' : 'base64' });
    count++;
  }
  return files;
}

const RE_UPLOAD_EXTS = new Set(['.apk', '.xapk', '.apks', '.apkm', '.jar', '.aar', '.ipa', '.zip', '.dex']);

const PREVIEW_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export async function createApp(overrides: Partial<AppConfig> = {}): Promise<AppServices> {
  const config = loadConfig(process.env, overrides);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const tmpUploadDir = path.join(config.dataDir, 'tmp', 'uploads');
  fs.mkdirSync(tmpUploadDir, { recursive: true, mode: 0o700 });

  const db = await StudioDB.open(config.dataDir, {
    databaseUrl: config.databaseUrl,
    schema: config.databaseSchema,
  });
  const vault = new Vault(config.dataDir, config.masterKey);
  const bus = new EventBus(db);
  const providers = new ProviderService(db, vault);
  const mcp = new McpService(db);
  const plugins = new PluginService(db, config.dataDir, mcp);
  const terminal = new TerminalService(config.dataDir);
  const terminalCreds = new TerminalCredentials(db, vault);
  const agents = new AgentService(db, config.dataDir);
  const screen = new ScreenService();
  const screenClients = new Map<string, CdpClient>();
  // One adaptive capture per chat, shared by every viewer: the desktop panel and
  // any phone paired to the chat draw the same frames, each at its own rate.
  const screenHub = new ScreenHub();
  const pair = new PairService();
  const skills = new SkillEngine(db, config.dataDir);
  const analyzer = new ReAnalyzer(config.dataDir);
  const browser = new BrowserService({
    screen,
    dataDir: config.dataDir,
    emit: (sessionId, type, data) => {
      void bus.emit(sessionId, type as any, data);
    },
  });
  const schedules = new ScheduleService(db);
  await schedules.migrate();
  const devices = new DeviceService(db);
  setDeviceRunner(devices);
  // SubAgents: the main agent fans work out to parallel workers. The registry
  // needs the tool, the tool needs the orchestrator, and the orchestrator needs
  // the runner - so the callback resolves the orchestrator on first use.
  let subAgents: SubAgentOrchestrator | null = null;
  const tools = createToolRegistry({
    skills,
    analyzer,
    terminal,
    browser,
    schedules,
    devices,
    subAgents: (input) => {
      if (!subAgents) throw new Error('Sub-agents are not available on this instance.');
      return subAgents.runBatch(input);
    },
  });
  const runner = new AgentRunner({ db, bus, providers, skills, tools, vault, config, mcp, plugins, browser, schedules });
  subAgents = new SubAgentOrchestrator({ db, bus, runner, config });
  // Scheduled wakes fire from here, not from a browser tab: the prompt is added
  // to the session as a message and a normal run starts, so the answer lands in
  // the conversation the user already has open.
  const scheduleTicker = new ScheduleTicker(schedules, async (row) => {
    const session = await db.getSession(row.session_id);
    if (!session) return;
    const content = `[Scheduled wake] ${row.prompt}`;
    const message = await db.addMessage({
      sessionId: row.session_id,
      role: 'user',
      content,
      attachments: [],
      tokensEst: estimateMessageTokens({ role: 'user', content, attachments: [] }),
    });
    await bus.emit(row.session_id, 'user_message', {
      messageId: message.id,
      content,
      attachments: [],
      model: { providerId: session.providerId, modelId: session.modelId },
      scheduled: true,
    });
    await runner.startRun(row.session_id, {});
  });
  scheduleTicker.start();
  setInterval(() => browser.sweep(), 60_000).unref?.();
  const games = new GameService({ db, providers });
  // The admin surface owns its own sign-in, its own routes and its own tables.
  // It is created before the account service so every sign-in can be recorded
  // in the admin log from the first request.
  const admin = new AdminService(db, config.dataDir);
  await admin.migrate();
  const auth = new AuthService(db, {
    accessCode: config.accessCode,
    secureCookies: config.nodeEnv === 'production',
    audit: (kind, entry) => admin.log(kind, entry),
  });
  const support = new SupportService(db);
  await support.migrate();
  await devices.migrate();

  // Autonomous mode: a loop the app owns, so a run keeps going after the tab
  // closes and picks itself up again after a deploy.
  const autonomy = new AutonomyService(db, runner, bus);
  await autonomy.migrate();
  const autonomyLoop = new AutonomyLoop(autonomy);
  autonomyLoop.start();

  // Defaults / seeds -----------------------------------------------------------
  if (!await db.getSetting('language')) await db.setSetting('language', 'ar');
  if (!await db.getSetting('user_name')) await db.setSetting('user_name', 'User');
  if (!await db.getSetting('cache_enabled')) await db.setSetting('cache_enabled', 'true');
  await seedPersonas(db);
  await seedOwnerPersona(db);
  await seedSkills(db, skills, config.dataDir);

  const app = express();
  app.disable('x-powered-by');
  if (config.nodeEnv === 'production') app.set('trust proxy', 1);
  // HTTPS only, HSTS, CSP, no-store on API responses. See server/privacy.ts.
  app.use(transportSecurity(config));
  app.use(express.json({ limit: '30mb' }));

  // ---- Admin surface ---------------------------------------------------------
  // Mounted above the studio's account wall: /api/admin has its own cookie and
  // its own gate, and /admin serves a separate page. A normal account session
  // gets 403 here, from the server, not a hidden menu item.
  mountAdminRoutes(app, {
    admin,
    db,
    terminal,
    runner,
    distDir: config.distDir,
    dataDir: config.dataDir,
    appVersion: config.appVersion,
  });

  // ---- Pairing a browser to one chat: the web companion ----------------------
  // Registered here, above the /api account wall, because a phone or another
  // computer authorises with the pairing code and never holds the account
  // cookie. Everything the companion can do is a callback below, so the rules
  // the desktop routes apply - a locked account, a running agent, a chat with
  // no model - are applied once, in one place, for both surfaces.
  const pairVoice: VoiceOptions = { dataDir: config.dataDir };
  const pairSettings = (ownerId: string) => {
    const scoped = !!ownerId && ownerId !== 'owner';
    return {
      get: async (key: string) => (scoped ? db.getUserSetting(ownerId, key) : db.getSetting(key)),
    };
  };
  const pairLocked = async (ownerId: string): Promise<boolean> => {
    const scope = pairSettings(ownerId);
    const enabled = (await scope.get('privacy_lock_enabled')) === '1';
    const salt = (await scope.get('privacy_lock_salt')) || '';
    const verifier = (await scope.get('privacy_lock_verifier')) || '';
    return enabled && !!salt && !!verifier;
  };
  mountPairRoutes(app, {
    pair,
    hub: screenHub,
    bus,
    browser,
    keyFor: (sessionId) => screenKey(sessionId),
    sessionInfo: async (sessionId) => {
      const session = await db.getSession(sessionId);
      return session ? { id: session.id, title: session.title, active: runner.isRunning(session.id) } : null;
    },
    distDir: config.distDir,
    voice: pairVoice,
    // The conversation on the phone. A locked account hands back "locked"
    // instead of ciphertext: the key lives in the browser on the computer, so a
    // paired phone has no way to read or write that chat, and pretending
    // otherwise would show it a wall of base64.
    history: async (sessionId, ownerId) => {
      const session = await db.getSession(sessionId);
      if (!session) return { ok: false, error: 'session_gone', messages: [] };
      if (await pairLocked(session.ownerId ?? ownerId)) return { ok: true, locked: true, messages: [] };
      const rows = await db.getMessages(sessionId);
      const messages = rows
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .filter((m) => !isSealedText(m.content))
        .filter((m) => !!String(m.content || '').trim())
        .slice(-100)
        .map((m) => ({
          id: m.id,
          role: m.role,
          content: String(m.content || '').slice(0, 8000),
          at: m.createdAt,
          ...(m.name ? { name: m.name } : {}),
        }));
      return { ok: true, locked: false, messages };
    },
    say: async (sessionId, ownerId, contentRaw) => {
      const session = await db.getSession(sessionId);
      if (!session) return { ok: false, error: 'session_gone' };
      if (runner.isRunning(session.id)) return { ok: false, error: 'run_active' };
      const content = String(contentRaw || '').replace(/\r\n/g, '\n').slice(0, 20_000);
      if (!content.trim()) return { ok: false, error: 'empty' };
      if (await pairLocked(session.ownerId ?? ownerId)) return { ok: false, error: 'locked' };
      let providerId = session.providerId;
      let modelId = session.modelId;
      let usable = false;
      const runOwner = session.ownerId ?? ownerId;
      if (providerId && modelId) {
        try {
          await providers.resolveModelForRun(providerId, modelId, runOwner);
          usable = true;
        } catch {
          usable = false;
        }
      }
      if (!usable) {
        const persona = await db.getPersona(session.personaId) || null;
        const def = await resolveDefaultModelForPersona(persona, runOwner);
        if (!def) return { ok: false, error: 'no_model' };
        await db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'user',
        content,
        attachments: [],
        tokensEst: estimateMessageTokens({ role: 'user', content, attachments: [] }),
      });
      await bus.emit(session.id, 'user_message', {
        messageId: message.id,
        content,
        attachments: [],
        model: { providerId, modelId },
        from: 'companion',
      });
      const { runId } = await runner.startRun(session.id, {});
      return { ok: true, messageId: message.id, runId };
    },
    stop: (sessionId) => runner.stop(sessionId),
    approvals: (sessionId) => runner.getPendingApprovals(sessionId),
    decide: (sessionId, approvalId, approve) => runner.resolveApproval(sessionId, approvalId, { approved: approve, remember: false }),
  });

  // ---------------------------------------------------------------------------
  // Public metadata, access gate & auth routes
  // ---------------------------------------------------------------------------

  app.get('/api/about', (_req, res) => {
    const year = new Date().getFullYear();
    const developer = config.developerName;
    const about: AboutInfo = {
      appName: 'AI Agent Studio',
      version: config.appVersion,
      developer,
      developerUrl: config.developerUrl,
      year,
      copyright: `© ${year} ${developer}. All rights reserved.`,
      license: 'MIT License — see the LICENSE file. Third-party components keep their own licenses.',
      description:
        'Local-first, mobile-first AI agent studio with multi-provider chat, progressive skills, token optimization, Live Screen, an AI Game Arena, Screen Pilot and an Application Reverse-Engineering Lab.',
      stack: ['React 18', 'TypeScript', 'Vite', 'Node.js 22', 'Express', 'SQLite', 'Three.js', 'PWA'],
      credits: [
        { name: 'React', note: 'MIT License', url: 'https://react.dev' },
        { name: 'Three.js', note: 'MIT License', url: 'https://threejs.org' },
        { name: 'Express', note: 'MIT License', url: 'https://expressjs.com' },
        { name: 'Vite', note: 'MIT License', url: 'https://vite.dev' },
        { name: 'web-design-engineer', note: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills' },
        { name: 'web-design', note: 'xiaopu-ai/web-design', url: 'https://github.com/xiaopu-ai/web-design' },
        { name: 'refactoring-ui', note: 'edisonmbli/refactoring-ui-skill', url: 'https://github.com/edisonmbli/refactoring-ui-skill' },
        { name: 'frontend-design', note: 'anthropics/skills', url: 'https://github.com/anthropics/skills' },
        { name: 'Space Grotesk · Manrope · Cairo', note: 'SIL Open Font License 1.1', url: 'https://fontsource.org' },
      ],
    };
    res.json(about);
  });

  app.get('/api/auth/status', ah(async (req, res) => {
    res.json(await auth.status(req));
  }));
  app.post('/api/auth/signup', ah(async (req, res) => {
    await auth.signup(req, res);
  }));
  app.post('/api/auth/login', ah(async (req, res) => {
    await auth.login(req, res);
  }));
  app.post('/api/auth/logout', ah(async (req, res) => {
    await auth.logout(req, res);
  }));

  // Owner recovery for whoever operates this deployment: the owner's email plus
  // the deployment access code sets a new owner password. It grants no session
  // and no admin cookie, and it is dark unless switched on, either with
  // AI_AGENT_STUDIO_OWNER_RECOVERY=1 or with the build flag below.
  const recoveryAttempts = new Map<string, { count: number; resetAt: number }>();
  app.post('/api/auth/recover-owner', ah(async (req, res) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const bucket = recoveryAttempts.get(ip);
    if (bucket && bucket.resetAt > now && bucket.count >= 5) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      res.status(429).json({ error: { code: 'TOO_MANY_ATTEMPTS', message: 'Too many attempts. Try again shortly.', messageAr: 'محاولات كثيرة. حاول بعد قليل.' } });
      return;
    }
    const result = await auth.recoverOwner({
      email: String(req.body?.email || ''),
      code: String(req.body?.code || ''),
      password: String(req.body?.password || ''),
      ip,
    });
    if ('error' in result) {
      if (result.error === 'disabled') {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.', messageAr: 'غير موجود.' } });
        return;
      }
      if (result.error === 'weak') {
        res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'Use at least 8 characters.', messageAr: 'استخدم 8 أحرف على الأقل.' } });
        return;
      }
      recoveryAttempts.set(ip, bucket && bucket.resetAt > now ? { ...bucket, count: bucket.count + 1 } : { count: 1, resetAt: now + 10 * 60 * 1000 });
      res.status(401).json({ error: { code: 'RECOVERY_REFUSED', message: 'Wrong deployment code or account.', messageAr: 'رمز النشر أو الحساب غير صحيح.' } });
      return;
    }
    recoveryAttempts.delete(ip);
    res.json({ ok: true });
  }));
  // ---------------------------------------------------------------------------
  // Paired local devices — the worker side authenticates with its own token, so
  // these routes sit above the account wall. Nothing here is reachable without a
  // paired worker holding a live stream.
  // ---------------------------------------------------------------------------

  function deviceToken(req: Request): string {
    const header = String(req.headers.authorization || '');
    const m = /^Bearer\s+(.+)$/i.exec(header);
    return m ? m[1].trim() : '';
  }

  async function requireDevice(req: Request): Promise<{ id: string; ownerId: string }> {
    const row = await devices.byToken(deviceToken(req));
    if (!row) throw new HttpError(401, 'UNAUTHORIZED_DEVICE', 'This device is not paired or was disconnected.', 'الجهاز ده مش مربوط أو ات disconnected.');
    return { id: row.id, ownerId: row.owner_id };
  }

  app.post('/api/device/pair', ah(async (req, res) => {
    const body = req.body || {};
    const paired = await devices.pair({ code: String(body.code || ''), name: body.name, platform: body.platform });
    if (!paired) {
      res.status(400).json({ error: { code: 'PAIR_FAILED', message: 'That pairing code is wrong or expired. Generate a new one in Settings → Devices.', messageAr: 'كود الربط غلط أو انتهت صلاحيته. اعمل كود جديد من الإعدادات ← الأجهزة.' } });
      return;
    }
    res.json({ deviceId: paired.deviceId, token: paired.token, name: paired.name });
  }));

  app.get('/api/device/stream', ah(async (req, res) => {
    const device = await requireDevice(req);
    devices.openStream(device.id, res);
  }));

  app.post('/api/device/jobs/:id/result', ah(async (req, res) => {
    const device = await requireDevice(req);
    const body = req.body || {};
    const accepted = await devices.submitResult(device.id, req.params.id, {
      ok: body.ok !== false,
      output: String(body.output || ''),
      exitCode: typeof body.exitCode === 'number' ? body.exitCode : null,
      error: body.error ? String(body.error) : undefined,
      image: typeof body.image === 'string' ? body.image : undefined,
    });
    res.json({ ok: accepted });
  }));

  // A phone the worker paired over adb becomes its own device row, owned by the
  // same account, so the chat can target it separately from the computer.
  app.post('/api/device/phones', ah(async (req, res) => {
    const device = await requireDevice(req);
    const body = req.body || {};
    const serial = String(body.serial || '').trim();
    if (!serial) throw new HttpError(400, 'BAD_REQUEST', 'A phone registration needs its adb serial.', 'تسجيل الموبايل محتاج رقم السيريال بتاع adb.');
    const phone = await devices.registerPhone({ parentId: device.id, ownerId: device.ownerId, name: String(body.name || '').slice(0, 80), serial });
    res.json({ device: phone });
  }));

  // The worker script itself, so the start command is one line with no repo clone.
  app.get('/api/device/worker.mjs', (_req, res) => {
    const file = path.join(process.cwd(), 'scripts', 'device-worker.mjs');
    if (!fs.existsSync(file)) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Worker script is missing from this build.' } });
      return;
    }
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(file);
  });

  // Support page: public read so the page works for anyone with the link.
  // Only methods the owner actually filled in are exposed, and the wall below
  // is names only - no totals, no counts.
  app.get('/api/support', ah(async (_req, res) => {
    res.json({
      methods: visibleSupportMethods(),
      purpose: SUPPORT_PURPOSE,
      amountsNote: SUPPORT_AMOUNTS_NOTE,
      supporters: await support.list(),
    });
  }));

  // Everything below /api (except the public routes above) needs a signed-in
  // account, or the legacy access code while it is still configured.
  app.use('/api', auth.middleware());

  // Per-account daily budget. Only the requests that do work are metered - a
  // chat turn and a terminal command - so a page that polls does not spend it.
  // The owner is never metered: locking the operator out of his own studio is
  // the one thing an admin panel must not do.
  const METERED = [/^\/api\/sessions\/[^/]+\/messages$/, /^\/api\/sessions\/[^/]+\/runs$/, /^\/api\/terminal\/run$/];
  app.use('/api', ah(async (req, res, next) => {
    const userId = req.auth?.userId;
    if (!userId || req.auth?.user?.isOwner) return next();
    // Inside a mounted middleware req.path is relative to /api, so the match
    // runs against the original URL instead.
    const fullPath = req.originalUrl.split('?')[0];
    const metered = req.method === 'POST' && METERED.some((re) => re.test(fullPath));
    if (!metered) return next();
    const limits = await admin.limitsFor(userId);
    const used = admin.noteRequest(userId);
    if (limits.requestsPerDay > 0 && used > limits.requestsPerDay) {
      throw new HttpError(
        429,
        'DAILY_REQUEST_LIMIT',
        `Daily request limit reached (${limits.requestsPerDay}).`,
        `وصلت لحد الطلبات اليومي (${limits.requestsPerDay}). جرّب بكرة أو كلّم الإدارة.`,
      );
    }
    next();
  }));

  mountAutonomyRoutes(app, autonomy);

  app.get('/api/devices', ah(async (req, res) => {
    res.json({ devices: await devices.list(req.auth!.user!.id) });
  }));

  // Pairing an Android phone from the site: the account owner types the address
  // and code the phone shows, and the worker runs adb. No terminal needed.
  app.post('/api/devices/:id/phone/pair', ah(async (req, res) => {
    const userId = req.auth!.user!.id;
    if (!(await devices.owns(userId, req.params.id))) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    const body = req.body || {};
    const address = String(body.address || '').trim();
    const code = String(body.code || '').trim();
    if (!/^[^\s:]+:\d{2,5}$/.test(address)) throw new HttpError(400, 'BAD_ADDRESS', 'The pairing address looks like 192.168.1.20:37123.', 'عنوان الإقران شكله زي 192.168.1.20:37123.');
    if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'BAD_CODE', 'The pairing code is the 6 digits on the phone.', 'كود الإقران هو الست أرقام اللي على الموبايل.');
    const result = await devices.run(req.params.id, 'phone_pair', { address, code }, { timeoutMs: 95_000 });
    res.json({ ok: result.ok, output: result.output });
  }));

  app.post('/api/devices/:id/phone/connect', ah(async (req, res) => {
    const userId = req.auth!.user!.id;
    if (!(await devices.owns(userId, req.params.id))) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    const body = req.body || {};
    const address = String(body.address || '').trim();
    if (!/^[^\s:]+:\d{2,5}$/.test(address)) throw new HttpError(400, 'BAD_ADDRESS', 'The connect address looks like 192.168.1.20:40001.', 'عنوان الاتصال شكله زي 192.168.1.20:40001.');
    const result = await devices.run(req.params.id, 'phone_connect', { address }, { timeoutMs: 65_000 });
    res.json({ ok: result.ok, output: result.output, devices: await devices.list(userId) });
  }));

  app.post('/api/devices/pairing-code', ah(async (req, res) => {
    res.json(await devices.createPairingCode(req.auth!.user!.id));
  }));

  app.delete('/api/devices/:id', ah(async (req, res) => {
    const revoked = await devices.revoke(req.auth!.user!.id, req.params.id);
    if (!revoked) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    res.json({ ok: true });
  }));

  // Thank-you wall admin: the owner adds and hides names. There is deliberately
  // no public write path, so nobody can post arbitrary text on the page.
  function requireOwner(req: Request): void {
    if (!req.auth?.user?.isOwner) throw new HttpError(403, 'FORBIDDEN', 'Only the owner can manage the support wall.', 'الصفحة دي للمالك بس.');
  }

  app.get('/api/support/admin', ah(async (req, res) => {
    requireOwner(req);
    res.json({ supporters: await support.list(true) });
  }));

  // Local input control: the switch, the hard stop, and the screenshots the
  // device tools take.
  app.patch('/api/devices/:id', ah(async (req, res) => {
    const inputEnabled = !!(req.body || {}).inputEnabled;
    const ok = await devices.setInputEnabled(req.auth!.user!.id, req.params.id, inputEnabled);
    if (!ok) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    res.json({ ok: true, inputEnabled });
  }));

  app.post('/api/devices/:id/panic', ah(async (req, res) => {
    const reason = String((req.body || {}).reason || 'stopped from the studio');
    const ok = await devices.panic(req.auth!.user!.id, req.params.id, reason);
    if (!ok) throw notFound('Device not found.', 'DEVICE_NOT_FOUND');
    // Stop any run that was driving that device, so nothing else fires.
    for (const session of await db.listSessions(undefined, req.auth!.user!.id)) {
      if (session.deviceId === req.params.id && runner.isRunning(session.id)) runner.stop(session.id);
    }
    res.json({ ok: true });
  }));

  app.get('/api/device/shots/:name', ah(async (req, res) => {
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9._-]+\.png$/.test(name)) throw badRequest('Bad screenshot name.', 'VALIDATION_ERROR');
    const file = path.join(config.dataDir, 'device-shots', name);
    if (!fs.existsSync(file)) throw notFound('Screenshot not found.', 'NOT_FOUND');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(file);
  }));

  app.post('/api/support/supporters', ah(async (req, res) => {
    requireOwner(req);
    const name = String((req.body || {}).name || '').trim();
    if (!name) throw badRequest('A donor name is required.', 'VALIDATION_ERROR');
    if (name.length > 60) throw badRequest('Keep the name under 60 characters.', 'VALIDATION_ERROR');
    const note = String((req.body || {}).note || '');
    res.json({ supporter: await support.add(name, note) });
  }));

  app.patch('/api/support/supporters/:id', ah(async (req, res) => {
    requireOwner(req);
    const hidden = !!(req.body || {}).hidden;
    const ok = await support.setHidden(req.params.id, hidden);
    if (!ok) throw notFound('Supporter not found.', 'SUPPORTER_NOT_FOUND');
    res.json({ ok: true });
  }));

  app.delete('/api/support/supporters/:id', ah(async (req, res) => {
    requireOwner(req);
    const ok = await support.remove(req.params.id);
    if (!ok) throw notFound('Supporter not found.', 'SUPPORTER_NOT_FOUND');
    res.json({ ok: true });
  }));

  // ---- Agent schedules (set by the agent, visible and cancellable here) -----
  app.get('/api/sessions/:id/schedules', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    res.json({ schedules: await schedules.list(session.id, true) });
  }));

  app.delete('/api/sessions/:id/schedules/:scheduleId', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const ok = await schedules.cancel(session.id, req.params.scheduleId);
    if (!ok) throw notFound('Schedule not found.', 'SCHEDULE_NOT_FOUND');
    res.json({ ok: true });
  }));

  // ---- The agent's live screen for a chat ---------------------------------
  // The Screen panel and the browser tools share one provider session per chat
  // (key "chat:<sessionId>"), so watching the agent work never costs a second
  // Steel slot. These routes are that shared view.
  app.get('/api/sessions/:id/screen', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    res.json({ status: screen.status(), browser: browser.info(session.id) });
  }));

  app.get('/api/sessions/:id/screen/stream', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const key = screenKey(session.id);
    const live = browser.client(session.id);
    if (!live) {
      res.status(409).json({
        error: {
          code: 'SCREEN_NOT_OPEN',
          message: 'The agent has no browser open in this chat yet.',
          messageAr: 'الوكيل مش فاتح متصفح في الشات ده لسه.',
        },
      });
      return;
    }
    const info = browser.info(session.id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ url: info.url, title: info.title })}\n\n`);
    // The profile is the viewer's own request; the hub picks the encoding every
    // viewer on this chat can draw and paces each one separately.
    const detach = screenHub.attach(key, live, res, typeof req.query.profile === 'string' ? req.query.profile : '');
    const ping = setInterval(() => {
      try {
        res.write('event: ping\ndata: {}\n\n');
      } catch {
        /* the socket is gone */
      }
    }, 20_000);
    const cleanup = () => {
      clearInterval(ping);
      detach();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }));

  // A phone that may watch (and optionally drive) this chat for a few hours.
  app.post('/api/sessions/:id/pair', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const ownerId = req.auth?.userId || 'owner';
    const grant = pair.create(session.id, ownerId, !!req.body?.control);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
    res.status(201).json({
      code: grant.code,
      url: `${proto}://${host}/p/${grant.code}`,
      control: grant.control,
      expiresAt: grant.expiresAt,
    });
  }));

  app.post('/api/sessions/:id/screen/input', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const client = browser.client(session.id);
    if (!client) throw conflict('The agent has no browser open in this chat.', 'SCREEN_NOT_OPEN');
    const body = req.body || {};
    const kind = String(body.type || '');
    if (kind === 'click') await client.mouse('mousePressed', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'release') await client.mouse('mouseReleased', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'move') await client.mouse('mouseMoved', Number(body.x) || 0, Number(body.y) || 0);
    else if (kind === 'text') await client.key(String(body.text ?? ''));
    else if (kind === 'key') await client.keyDown(String(body.key || 'Enter'), String(body.code || 'Enter'), Number(body.vk) || 13);
    else throw badRequest('Unknown input type.', 'SCREEN_BAD_INPUT');
    res.json({ ok: true });
  }));

  app.post('/api/sessions/:id/screen/close', ah(async (req, res) => {
    const session = await getSessionOr404(req.params.id, req);
    const key = screenKey(session.id);
    screenHub.shutdown(key);
    pair.revokeSession(session.id);
    screenClients.get(key)?.close();
    screenClients.delete(key);
    const closed = await browser.close(session.id);
    res.json({ ok: true, closed });
  }));

  // Screenshots the agent's browser tool took, for this account only.
  app.get('/api/browser/shots/:name', ah(async (req, res) => {
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9._-]+\.png$/.test(name)) throw badRequest('Bad screenshot name.', 'VALIDATION_ERROR');
    const ownerId = req.auth?.user?.isOwner ? null : req.auth?.userId || '';
    const sessionId = name.split('-').slice(0, 1)[0];
    if (ownerId) {
      const session = await db.getSession(sessionId, ownerId);
      if (!session) throw notFound('Screenshot not found.', 'NOT_FOUND');
    }
    const file = path.join(config.dataDir, 'browser-shots', name);
    if (!fs.existsSync(file)) throw notFound('Screenshot not found.', 'NOT_FOUND');
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(file);
  }));

  app.get('/api/invites', ah(async (req, res) => {
    await auth.listInvites(req, res);
  }));
  app.post('/api/invites', ah(async (req, res) => {
    await auth.createInvite(req, res);
  }));
  app.delete('/api/invites/:code', ah(async (req, res) => {
    await auth.revokeInvite(req, res);
  }));
  app.get('/api/accounts', ah(async (req, res) => {
    await auth.listUsers(req, res);
  }));
  app.delete('/api/accounts/:id', ah(async (req, res) => {
    await auth.removeUser(req, res);
  }));

  // ---------------------------------------------------------------------------
  // Privacy: locked storage, transport facts and the honest status page
  // ---------------------------------------------------------------------------

  /**
   * The account's lock state. When a lock exists the browser holds the only key:
   * the server keeps a random salt and a sealed test string, which is enough to
   * tell a right passphrase from a wrong one in the browser and useless for
   * reading anything. There is no passphrase, no key and no recovery code here.
   */
  async function lockState(req: Request): Promise<{ locked: boolean; salt: string; verifier: string; since: number | null }> {
    const scope = settingsScope(req);
    const enabled = (await scope.get('privacy_lock_enabled')) === '1';
    const salt = (await scope.get('privacy_lock_salt')) || '';
    const verifier = (await scope.get('privacy_lock_verifier')) || '';
    const sinceRaw = await scope.get('privacy_lock_since');
    return { locked: enabled && !!salt && !!verifier, salt, verifier, since: sinceRaw ? Number(sinceRaw) || null : null };
  }

  app.get('/api/privacy/status', ah(async (req, res) => {
    const state = await lockState(req);
    const scope = settingsScope(req);
    const providers = await db.listProviderRows(ownerFilter(req));
    const rows = await db.listSessions(undefined, ownerFilter(req));
    let sealedMessages = 0;
    let plainMessages = 0;
    for (const row of rows.slice(0, 50)) {
      const messages = await db.getMessages(row.id);
      for (const m of messages) {
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        if (isSealedText(m.content)) sealedMessages += 1;
        else if (m.content) plainMessages += 1;
      }
    }
    res.json({
      locked: state.locked,
      since: state.since,
      salt: state.salt,
      verifier: state.verifier,
      kdf: { name: 'PBKDF2-SHA-256', iterations: 600000, saltBytes: 16 },
      cipher: 'AES-256-GCM',
      transport: {
        httpsForced: config.forceHttps,
        hsts: config.forceHttps,
        secureCookies: config.nodeEnv === 'production',
        sameSite: 'Strict',
      },
      storage: {
        engine: db.storeLabel,
        sealedMessages,
        plainMessages,
        privateChatsInMemory: db.privateSessions.ids().length,
        keyLocation: 'browser only (passphrase-derived, never sent)',
        saltLocation: 'account settings row on the server',
      },
      providers: providers.map((p) => ({
        id: p.id,
        name: p.name,
        host: (() => {
          try {
            return new URL(p.base_url).host;
          } catch {
            return p.base_url;
          }
        })(),
        protocol: p.protocol,
        zeroRetentionFlag:
          p.protocol === 'openai-responses' || /api\.openai\.com/i.test(p.base_url)
            ? 'store=false on every request'
            : 'not offered by this API',
      })),
      note: 'The model provider reads the prompt while it answers. Nothing stored here can be read without the passphrase.',
      utilityProviderId: await scope.get('utility_provider_id'),
    });
  }));

  app.post('/api/privacy/lock', ah(async (req, res) => {
    const salt = String(req.body?.salt || '').trim();
    const verifier = String(req.body?.verifier || '').trim();
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(salt)) throw badRequest('A lock needs a 16-byte base64url salt.', 'BAD_SALT');
    if (!isSealedText(verifier)) throw badRequest('A lock needs the sealed verifier produced by the browser.', 'BAD_VERIFIER');
    const scope = settingsScope(req);
    await scope.set('privacy_lock_salt', salt);
    await scope.set('privacy_lock_verifier', verifier);
    await scope.set('privacy_lock_since', String(Date.now()));
    await scope.set('privacy_lock_enabled', '1');
    res.json({ ok: true, locked: true });
  }));

  app.delete('/api/privacy/lock', ah(async (req, res) => {
    const scope = settingsScope(req);
    await scope.set('privacy_lock_enabled', '0');
    await scope.set('privacy_lock_salt', null);
    await scope.set('privacy_lock_verifier', null);
    await scope.set('privacy_lock_since', null);
    res.json({ ok: true, locked: false, warning: 'Chats that were already sealed stay sealed; without their passphrase they cannot be read again.' });
  }));

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  let reStatusCache: { at: number; tools: ReToolStatus[] } | null = null;
  async function getReToolsStatus(force = false): Promise<ReToolStatus[]> {
    if (!force && reStatusCache && Date.now() - reStatusCache.at < 60_000) return reStatusCache.tools;
    const list = await analyzer.getToolStatus();
    reStatusCache = { at: Date.now(), tools: list };
    return list;
  }

  async function getSettingsPublic(req?: Request): Promise<SettingsPublic> {
    const scope = settingsScope(req);
    const utilPid = await scope.get('utility_provider_id');
    const utilMid = await scope.get('utility_model_id');
    let utilityProviderId: string | null = null;
    let utilityModelId: string | null = null;
    if (utilPid === 'off') {
      utilityProviderId = 'off';
    } else if (utilPid && utilMid && await ownsProvider(utilPid, req) && await db.getModelByProviderModel(utilPid, utilMid)) {
      utilityProviderId = utilPid;
      utilityModelId = utilMid;
    }
    const defPid = await scope.get('default_provider_id');
    const defMid = await scope.get('default_model_id');
    let defaultProviderId: string | null = null;
    let defaultModelId: string | null = null;
    if (defPid && defMid && await ownsProvider(defPid, req) && await db.getModelByProviderModel(defPid, defMid)) {
      defaultProviderId = defPid;
      defaultModelId = defMid;
    }
    const enc = await scope.get('web_search_key_enc');
    const cache = await db.getCacheStats();
    // Tool detection launches JVM-based tools (jadx/apktool/keytool) and can
    // take several seconds; never block settings endpoints on it. Kick off
    // detection in the background and return whatever is cached so far.
    if (!reStatusCache) void getReToolsStatus().catch(() => {});
    return {
      userName: (await scope.get('user_name')) || 'User',
      language: (await scope.get('language')) === 'ar' ? 'ar' : 'en',
      autoApproveTools: (await scope.get('auto_approve_tools')) === 'true',
      utilityProviderId,
      utilityModelId,
      defaultProviderId,
      defaultModelId,
      hasWebSearchKey: !!enc,
      webSearchKeyHint: (await scope.get('web_search_key_hint')) || '',
      cacheEnabled: cache.enabled,
      cacheEntries: cache.entries,
      dataDir: config.dataDir,
      version: config.appVersion,
      reTools: reStatusCache?.tools ?? [],
    };
  }

  function currentUserId(req: Request): string | null {
    return req.auth?.userId || null;
  }

  /**
   * Which owner's rows a request may see. The admin (first account) sees the
   * whole workspace; every other account only ever sees its own rows, and that
   * filter runs in SQL, not in the browser.
   */
  function ownerFilter(req: Request): string | null {
    const auth = req.auth;
    if (!auth) return null;
    if (auth.user?.isOwner) return null;
    return auth.userId;
  }

  /** True when this request's account may use that provider (the owner may use any). */
  async function ownsProvider(providerId: string, req?: Request): Promise<boolean> {
    const row = await db.getProviderRow(providerId);
    if (!row) return false;
    const owner = req ? ownerFilter(req) : null;
    return !owner || row.owner_id === owner;
  }

  /** Settings live per account; the legacy access-code mode keeps the global ones. */
  function settingsScope(req?: Request) {
    const userId = req ? currentUserId(req) : null;
    return {
      userId,
      get: async (key: string) => (userId ? db.getUserSetting(userId, key) : db.getSetting(key)),
      set: async (key: string, value: string | null) => (userId ? db.setUserSetting(userId, key, value) : db.setSetting(key, value)),
    };
  }

  async function getSessionOr404(id: string, req?: Request): Promise<SessionPublic> {
    const session = await db.getSession(id, req ? ownerFilter(req) : null);
    if (!session) throw notFound('Session not found.', 'SESSION_NOT_FOUND', 'الجلسة غير موجودة.');
    return session;
  }

  async function decorateSession(session: SessionPublic): Promise<SessionPublic & { active: boolean; pendingApprovals: PendingApproval[] }> {
    return {
      ...session,
      active: runner.isRunning(session.id),
      pendingApprovals: await runner.getPendingApprovals(session.id),
    };
  }

  async function pickDefaultModel(ownerId?: string | null): Promise<{ providerId: string; modelId: string } | null> {
    const models = await db.listModelsForOwner(ownerId);
    if (!models.length) return null;
    const sorted = [...models].sort(
      (a, b) => b.tool_calling - a.tool_calling || a.input_price - b.input_price || a.created_at - b.created_at,
    );
    return { providerId: sorted[0].provider_id, modelId: sorted[0].model_id };
  }

  async function resolveDefaultModelForPersona(persona: PersonaPublic | null, ownerId?: string | null): Promise<{ providerId: string; modelId: string } | null> {
    if (persona?.defaultProviderId && persona?.defaultModelId) {
      const m = await db.getModelByProviderModel(persona.defaultProviderId, persona.defaultModelId);
      // A persona may name a provider this account cannot use; fall through to
      // one of its own instead of running on someone else's key.
      if (m) {
        const prov = await db.getProviderRow(m.provider_id);
        if (prov && (!ownerId || prov.owner_id === ownerId)) return { providerId: m.provider_id, modelId: m.model_id };
      }
    }
    return await pickDefaultModel(ownerId);
  }

  async function sanitizePersonaPayload(body: any, partial: boolean): Promise<Partial<PersonaInput>> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid request body.');
    const out: Partial<PersonaInput> = {};
    if (!partial || body.name !== undefined) {
      const name = String(body.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Persona name is required.', 'NAME_REQUIRED', 'اسم الشخصية مطلوب.');
      out.name = name;
    }
    if (!partial || body.avatar !== undefined) out.avatar = String(body.avatar ?? '').trim().slice(0, 16) || '🤖';
    if (!partial || body.description !== undefined) out.description = String(body.description ?? '').trim().slice(0, 500);
    if (!partial || body.systemPrompt !== undefined) {
      const sp = String(body.systemPrompt ?? '').trim();
      // Count characters the way the person writing them counts them: one Arabic
      // letter or one emoji is one character, not two UTF-16 units and not two
      // UTF-8 bytes. The old check measured UTF-16 units against a 20,000 wall,
      // which a long pasted prompt hit only at save time, with no warning first.
      const spChars = [...sp].length;
      if (spChars > MAX_SYSTEM_PROMPT_CHARS) {
        const max = MAX_SYSTEM_PROMPT_CHARS.toLocaleString('en-US');
        const got = spChars.toLocaleString('en-US');
        throw badRequest(
          `System prompt is too long (max ${max} characters; this one is ${got}).`,
          'SYSTEM_PROMPT_TOO_LONG',
          `موجّه النظام طويل جداً (الحد ${max} حرف، وموجّهك ${got}). اختصره ثم احفظ.`,
        );
      }
      out.systemPrompt = sp;
    }
    if (body.temperature !== undefined) out.temperature = clampNumber(body.temperature, 0, 2, 0.7);
    else if (!partial) out.temperature = 0.7;
    if (!partial || body.language !== undefined) {
      out.language = body.language === 'en' || body.language === 'ar' || body.language === 'auto' ? body.language : 'auto';
    }
    if (!partial || body.enabledSkills !== undefined) {
      if (body.enabledSkills !== undefined && !Array.isArray(body.enabledSkills)) {
        throw badRequest('enabledSkills must be an array of skill slugs.', 'VALIDATION_ERROR');
      }
      out.enabledSkills = Array.isArray(body.enabledSkills)
        ? ([...new Set(body.enabledSkills.filter((s: any) => typeof s === 'string' && s.trim()).map((s: string) => s.trim().slice(0, 80)))] as string[]).slice(0, 100)
        : [];
    }
    if (body.toolPermissions !== undefined) {
      if (!body.toolPermissions || typeof body.toolPermissions !== 'object' || Array.isArray(body.toolPermissions)) {
        throw badRequest('toolPermissions must be an object.', 'VALIDATION_ERROR');
      }
      const perms: Partial<ToolPermissions> = {};
      for (const kind of ['read', 'write', 'shell', 'network'] as const) {
        const v = (body.toolPermissions as any)[kind];
        if (v === undefined) continue;
        if (v !== 'allow' && v !== 'ask' && v !== 'deny') {
          throw badRequest(`Invalid permission value for "${kind}".`, 'VALIDATION_ERROR');
        }
        perms[kind] = v;
      }
      out.toolPermissions = perms;
    } else if (!partial) {
      out.toolPermissions = { ...DEFAULT_TOOL_PERMISSIONS };
    }
    if ('defaultProviderId' in body || 'defaultModelId' in body) {
      const pid = body.defaultProviderId ? String(body.defaultProviderId) : null;
      const mid = body.defaultModelId ? String(body.defaultModelId) : null;
      if ((pid && !mid) || (!pid && mid)) throw badRequest('Set both a default provider and a default model, or neither.', 'VALIDATION_ERROR');
      if (pid && mid && !await db.getModelByProviderModel(pid, mid)) {
        throw badRequest('The selected default model is not configured for that provider.', 'MODEL_NOT_FOUND');
      }
      out.defaultProviderId = pid;
      out.defaultModelId = mid;
    } else if (!partial) {
      out.defaultProviderId = null;
      out.defaultModelId = null;
    }
    return out;
  }

  async function resolveReWorkspace(sessionId?: string): Promise<string> {
    if (sessionId) {
      const s = await db.getSession(sessionId);
      if (!s) throw notFound('Session not found.', 'SESSION_NOT_FOUND', 'الجلسة غير موجودة.');
      fs.mkdirSync(s.workspaceDir, { recursive: true });
      return s.workspaceDir;
    }
    const dir = path.join(config.dataDir, 're-workspace');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function saveReReport(workspaceDir: string, report: ReScanReport): { base: string; paths: { json: string; markdown: string } } {
    const reportsDir = path.join(workspaceDir, 're-reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    const baseName = report.file.replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'app';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    let stem = `${baseName}-${stamp}`;
    let i = 2;
    while (fs.existsSync(path.join(reportsDir, `${stem}.json`)) && i < 500) stem = `${baseName}-${stamp}-${i++}`;
    const markdown = report.markdown || buildReportMarkdown(report);
    const { markdown: _omit, ...jsonReport } = report;
    void _omit;
    fs.writeFileSync(path.join(reportsDir, `${stem}.json`), JSON.stringify(jsonReport, null, 2), 'utf8');
    fs.writeFileSync(path.join(reportsDir, `${stem}.md`), markdown, 'utf8');
    return { base: stem, paths: { json: `re-reports/${stem}.json`, markdown: `re-reports/${stem}.md` } };
  }

  function listReReports(workspaceDir: string) {
    const reportsDir = path.join(workspaceDir, 're-reports');
    if (!fs.existsSync(reportsDir)) return [];
    const entries = fs
      .readdirSync(reportsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return { f, mtime: fs.statSync(path.join(reportsDir, f)).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean) as Array<{ f: string; mtime: number }>;
    entries.sort((a, b) => b.mtime - a.mtime);
    const out: any[] = [];
    for (const { f } of entries.slice(0, 100)) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(reportsDir, f), 'utf8')) as ReScanReport;
        out.push({
          base: f.slice(0, -5),
          name: r.file,
          scannedAt: r.scannedAt,
          packageName: r.inspection?.packageName || null,
          appLabel: r.inspection?.appLabel || null,
          versionName: r.inspection?.versionName || null,
          size: r.inspection?.size || 0,
          workspacePath: r.workspacePath || null,
          counts: {
            urls: r.urls?.length || 0,
            endpoints: r.endpoints?.length || 0,
            domains: r.domains?.length || 0,
            sdks: r.sdks?.length || 0,
            secrets: r.secrets?.length || 0,
            risks: r.riskSignals?.length || 0,
            nativeLibs: r.inspection?.nativeLibs?.length || 0,
          },
        });
      } catch {
        /* skip corrupt report */
      }
    }
    return out;
  }

  async function importSkillFromUrl(rawUrl: string): Promise<SkillPublic> {
    let url: URL;
    try {
      url = await assertPublicHttpUrl(rawUrl);
    } catch (err) {
      throw badRequest((err as Error).message, 'INVALID_URL', 'رابط المهارة غير صالح أو محظور.');
    }
    let res: globalThis.Response;
    try {
      res = await fetch(url.toString(), {
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
        headers: { 'User-Agent': 'AI-Agent-Studio/1.0 (skill import)' },
      });
    } catch (err) {
      throw badRequest(`Could not fetch URL: ${(err as Error).message}`, 'SKILL_FETCH_FAILED', 'تعذّر جلب رابط المهارة.');
    }
    if (!res.ok) throw badRequest(`Fetching the skill failed with HTTP ${res.status}.`, 'SKILL_FETCH_FAILED', `فشل جلب المهارة (HTTP ${res.status}).`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB).', 'SKILL_PACKAGE_TOO_LARGE');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 10 * 1024 * 1024) throw badRequest('Skill package is too large (max 10 MB).', 'SKILL_PACKAGE_TOO_LARGE');
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isZip = ct.includes('zip') || /\.zip$/i.test(url.pathname) || (buf[0] === 0x50 && buf[1] === 0x4b && buf.length > 4);
    if (isZip) {
      let zip: AdmZip;
      try {
        zip = new AdmZip(buf);
      } catch {
        throw badRequest('The URL did not return a valid ZIP file.', 'INVALID_ZIP');
      }
      const files = zipToImportFiles(zip);
      try {
        return await skills.importFiles(files, 'url');
      } catch (err) {
        throw badRequest((err as Error).message, 'INVALID_SKILL');
      }
    }
    const text = buf.toString('utf8');
    if (!text.trim()) throw badRequest('The URL returned an empty response.', 'SKILL_FETCH_FAILED');
    try {
      return await skills.createFromContent(text, 'url');
    } catch (err) {
      throw badRequest(`The URL did not return a valid SKILL.md file: ${(err as Error).message}`, 'INVALID_SKILL_MD');
    }
  }

  // ---------------------------------------------------------------------------
  // Health & providers
  // ---------------------------------------------------------------------------

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version: config.appVersion, dataDir: config.dataDir, activeRuns: runner.activeCount() });
  });

  // ---------------------------------------------------------------------------
  // Game Arena & Screen Pilot
  // ---------------------------------------------------------------------------

  app.get('/api/games/catalog', (_req, res) => {
    res.json({ games: games.catalog() });
  });

  app.post(
    '/api/games',
    ah(async (req, res) => {
      const body = req.body || {};
      const game = await games.create({
        type: typeof body.type === 'string' ? body.type : '',
        mode: typeof body.mode === 'string' ? body.mode : 'human-vs-ai',
        providerId: typeof body.providerId === 'string' ? body.providerId : null,
        modelId: typeof body.modelId === 'string' ? body.modelId : null,
      });
      res.status(201).json(game);
    }),
  );

  app.get(
    '/api/games/:id',
    ah(async (req, res) => {
      res.json(games.get(req.params.id));
    }),
  );

  app.post(
    '/api/games/:id/move',
    ah(async (req, res) => {
      res.json(await games.humanMove(req.params.id, req.body?.move));
    }),
  );

  app.post(
    '/api/games/:id/ai-move',
    ah(async (req, res) => {
      const body = req.body || {};
      res.json(
        await games.aiMove(req.params.id, {
          providerId: typeof body.providerId === 'string' ? body.providerId : null,
          modelId: typeof body.modelId === 'string' ? body.modelId : null,
        }),
      );
    }),
  );

  app.post(
    '/api/games/:id/reset',
    ah(async (req, res) => {
      res.json(await games.reset(req.params.id));
    }),
  );

  app.delete(
    '/api/games/:id',
    ah(async (req, res) => {
      await games.delete(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/pilot/plan',
    ah(async (req, res) => {
      const body = req.body || {};
      const payload: PilotPlanRequest = {
        goal: typeof body.goal === 'string' ? body.goal : '',
        frame: typeof body.frame === 'string' ? body.frame : '',
        screen: body.screen && typeof body.screen === 'object' ? body.screen : undefined,
        platform: body.platform === 'android' ? 'android' : 'browser',
        history: Array.isArray(body.history) ? body.history : [],
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
        allowActions: body.allowActions !== false,
      };
      const result = await planScreenPilot({ db, providers }, payload, (pref) => games.pickModel(pref));
      res.json(result);
    }),
  );

  // ---- Per-account appearance -------------------------------------------
  app.get(
    '/api/appearance',
    ah(async (req, res) => {
      const userId = req.auth?.userId ?? '';
      if (!userId) {
        res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.', messageAr: 'سجّل الدخول للمتابعة.' } });
        return;
      }
      const raw = await db.getUserSetting(userId, 'appearance');
      let parsed: any = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      res.json(normalizeAppearance(parsed));
    }),
  );

  app.put(
    '/api/appearance',
    ah(async (req, res) => {
      const userId = req.auth?.userId ?? '';
      if (!userId) {
        res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.', messageAr: 'سجّل الدخول للمتابعة.' } });
        return;
      }
      const next = normalizeAppearance(req.body);
      await db.setUserSetting(userId, 'appearance', JSON.stringify(next));
      res.json(next);
    }),
  );

  // ---- Agents -------------------------------------------------------------
  app.get(
    '/api/agents',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.list(owner));
    }),
  );

  app.post(
    '/api/agents',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const body = req.body || {};
      res.status(201).json(
        await agents.create({
          ownerId: owner,
          name: String(body.name ?? ''),
          glyph: typeof body.glyph === 'string' ? body.glyph : undefined,
          harness: body.harness,
          personaId: typeof body.personaId === 'string' ? body.personaId : null,
        }),
      );
    }),
  );

  app.patch(
    '/api/agents/:id',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      const body = req.body || {};
      res.json(
        await agents.update(owner, req.params.id, {
          name: body.name,
          glyph: body.glyph,
          harness: body.harness,
          unrestricted: body.unrestricted,
        }),
      );
    }),
  );

  app.delete(
    '/api/agents/:id',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.remove(owner, req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/memory',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.memory(owner, req.params.id));
    }),
  );

  app.post(
    '/api/agents/:id/memory',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.addMemory(owner, req.params.id, String(req.body?.kind ?? 'note'), String(req.body?.content ?? ''));
      res.status(201).json({ ok: true });
    }),
  );

  // ---- Hosted agent screen ------------------------------------------------
  app.get(
    '/api/screen/status',
    ah(async (_req, res) => {
      res.json(screen.status());
    }),
  );

  app.get(
    '/api/agents/:id/screen',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      res.json({ status: screen.status(), session: screen.get(req.params.id) });
    }),
  );

  app.post(
    '/api/agents/:id/screen/open',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const session = await screen.open(owner, req.params.id);
      res.status(201).json(session);
    }),
  );

  app.post(
    '/api/agents/:id/screen/close',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      screenHub.shutdown(req.params.id);
      screenClients.get(req.params.id)?.close();
      screenClients.delete(req.params.id);
      await screen.close(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/agents/:id/screen/input',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const client = screenClients.get(req.params.id);
      if (!client) {
        res.status(409).json({ error: { code: 'SCREEN_NOT_STREAMING', message: 'Open the screen first.' } });
        return;
      }
      const body = req.body || {};
      const kind = String(body.type || '');
      if (kind === 'click') await client.mouse('mousePressed', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'release') await client.mouse('mouseReleased', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'move') await client.mouse('mouseMoved', Number(body.x) || 0, Number(body.y) || 0);
      else if (kind === 'text') await client.key(String(body.text ?? ''));
      else if (kind === 'key') await client.keyDown(String(body.key || 'Enter'), String(body.code || 'Enter'), Number(body.vk) || 13);
      else if (kind === 'goto') await client.navigate(String(body.url || 'about:blank'));
      else {
        res.status(400).json({ error: { code: 'SCREEN_BAD_INPUT', message: 'Unknown input type.' } });
        return;
      }
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/screen/stream',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.get(owner, req.params.id);
      const agentId = req.params.id;
      const session = await screen.open(owner, agentId);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ sessionId: session.id, liveUrl: session.liveUrl, expiresAt: session.expiresAt })}\n\n`);

      let client = screenClients.get(agentId);
      try {
        if (!client) {
          client = await CdpClient.connect(session.cdpUrl);
          await client.attachToPage();
          screenClients.set(agentId, client);
        }
        screen.touch(agentId);
      } catch (err) {
        res.write(`event: error\ndata: ${JSON.stringify({ message: (err as Error).message })}\n\n`);
        res.end();
        return;
      }
      const detach = screenHub.attach(agentId, client, res, typeof req.query.profile === 'string' ? req.query.profile : '');

      const ping = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 20_000);
      const cleanup = () => {
        clearInterval(ping);
        detach();
        screen.release(agentId);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
    }),
  );

  app.get(
    '/api/agents/:id/projects',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.projects(owner, req.params.id));
    }),
  );

  app.post(
    '/api/agents/:id/projects',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.joinProject(owner, req.params.id, String(req.body?.projectId ?? ''), String(req.body?.branch ?? ''));
      res.status(201).json({ ok: true });
    }),
  );

  app.delete(
    '/api/agents/:id/projects/:projectId',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.leaveProject(owner, req.params.id, req.params.projectId);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/agents/:id/projects/:projectId/lock',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.lock(owner, req.params.id, req.params.projectId, String(req.body?.path ?? '')));
    }),
  );

  app.delete(
    '/api/agents/:id/projects/:projectId/lock',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      await agents.unlock(owner, req.params.id, req.params.projectId);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/agents/:id/runs',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.runs(owner, req.params.id));
    }),
  );

  app.get(
    '/api/agents/:id/runs/:runId/steps',
    ah(async (req, res) => {
      const owner = termOwner(req);
      if (!owner) throw badRequest('Sign in first.', 'AUTH_REQUIRED');
      res.json(await agents.steps(owner, req.params.id, req.params.runId));
    }),
  );

  // ---- Terminal sessions -------------------------------------------------
  const termOwner = (req: Request): string | null => req.auth?.userId ?? null;

  /**
   * Admin limits reach the terminal here: a closed terminal, or a workspace past
   * its disk quota, is refused at the route, not hidden in the UI.
   */
  async function assertTerminalAllowed(req: Request): Promise<string | null> {
    const owner = termOwner(req);
    if (!owner || req.auth?.user?.isOwner) return owner;
    const limits = await admin.limitsFor(owner);
    if (!limits.terminalAllowed) {
      throw new HttpError(403, 'TERMINAL_DISABLED', 'The terminal is turned off for this account.', 'الطرفية مقفولة على الحساب ده من الإدارة.');
    }
    if (limits.diskMb > 0 && (await admin.workspaceBytes(owner)) > limits.diskMb * 1024 * 1024) {
      throw new HttpError(413, 'DISK_LIMIT', `This workspace is over its ${limits.diskMb} MB quota.`, `مساحة الشغل عدّت الحد (${limits.diskMb} ميجا).`);
    }
    return owner;
  }

  app.post(
    '/api/terminal/open',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      if (!sessionId) throw badRequest('sessionId is required.', 'VALIDATION_ERROR');
      const owner = await assertTerminalAllowed(req);
      const ws = terminal.workspaceFor(owner, sessionId);
      // Put back any stored harness credentials before the shell starts.
      await terminalCreds.restore(owner, path.join(ws, '.home'));
      const info = terminal.open(owner, sessionId);
      // The jail is part of the answer, not a secret of the server: the Terminal
      // view shows it, and a fallback has to be visible rather than assumed.
      res.json({ ...info, sandbox: terminal.sandboxStatus(ws) });
    }),
  );

  app.get('/api/terminal/sessions', (req, res) => {
    const owner = termOwner(req);
    res.json(terminal.list().filter((s) => (owner ? s.ownerId === owner : true)));
  });

  app.get('/api/terminal/stream', ah(async (req, res) => {
    const sessionId = String(req.query.sessionId ?? '');
    if (!sessionId) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'sessionId is required.' } });
      return;
    }
    const owner = await assertTerminalAllowed(req);
    const info = terminal.open(owner, sessionId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const backlog = terminal.backlog(info.key);
    if (backlog) send('backlog', { data: backlog });
    send('ready', { key: info.key, cwd: info.cwd });
    const unsubscribe = terminal.subscribe(
      info.key,
      (chunk) => send('chunk', chunk),
      (code) => {
        send('exit', { code });
        res.end();
      },
    );
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  }));

  app.post(
    '/api/terminal/input',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const data = String(req.body?.data ?? '');
      if (!sessionId || !data) throw badRequest('sessionId and data are required.', 'VALIDATION_ERROR');
      const info = terminal.open(await assertTerminalAllowed(req), sessionId);
      terminal.write(info.key, data);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/terminal/run',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const command = String(req.body?.command ?? '');
      let approved = !!req.body?.approved;
      if (!sessionId || !command.trim()) throw badRequest('sessionId and command are required.', 'VALIDATION_ERROR');
      // An agent marked Unrestricted runs without stopping for approval. The
      // workspace boundary and the scrubbed environment stay exactly as they
      // are: no prompts is not the same as no isolation. Every automatic run is
      // written to that agent's memory so the change is visible after the fact.
      const actingAgent = String(req.body?.agentId ?? '');
      if (!approved && actingAgent) {
        try {
          const agent = await agents.get(termOwner(req) ?? '', actingAgent);
          if (agent.unrestricted) {
            approved = true;
            void agents.addMemory(termOwner(req) ?? '', actingAgent, 'audit', `Unrestricted run: ${command.slice(0, 200)}`);
          }
        } catch {
          // Unknown or foreign agent: fall back to the normal gate.
        }
      }
      const runOwner = await assertTerminalAllowed(req);
      const info = terminal.open(runOwner, sessionId);
      const verdict = terminal.submit(info.key, command, approved);
      // The admin log keeps every command an account ran, who ran it and
      // whether the approval gate let it through. The text is redacted by the
      // log itself, so a pasted key never lands in the panel.
      admin.log('terminal', {
        userId: runOwner,
        detail: command,
        meta: { sessionId, approved, accepted: verdict.accepted, needsApproval: verdict.needsApproval },
      });
      // A device-code login finishes asynchronously: snapshot the token files
      // a little after the command so a restart does not force a new login.
      const owner = termOwner(req);
      const home = path.join(info.cwd, '.home');
      for (const delay of [15_000, 45_000]) {
        const timer = setTimeout(() => {
          void terminalCreds.save(owner, home).catch(() => undefined);
        }, delay);
        timer.unref?.();
      }
      res.json(verdict);
    }),
  );

  app.post(
    '/api/terminal/resize',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const cols = Number(req.body?.cols ?? 0);
      const rows = Number(req.body?.rows ?? 0);
      if (!sessionId) throw badRequest('sessionId is required.', 'VALIDATION_ERROR');
      const info = terminal.open(termOwner(req), sessionId);
      terminal.resize(info.key, cols, rows);
      res.json({ ok: true, cols, rows });
    }),
  );

  app.post(
    '/api/terminal/close',
    ah(async (req, res) => {
      const sessionId = String(req.body?.sessionId ?? '');
      const info = terminal.open(termOwner(req), sessionId);
      terminal.close(info.key);
      res.json({ ok: true });
    }),
  );

  // ---- Terminal harness health ------------------------------------------
  // Answers the one question the terminal work depends on: can this instance
  // build and spawn a real PTY?
  app.get(
    '/api/terminal/health',
    ah(async (_req, res) => {
      const out: Record<string, any> = { node: process.version, platform: process.platform, arch: process.arch, sandbox: terminal.sandboxStatus() };
      try {
        const require = createRequire(import.meta.url);
        const pty = require('node-pty');
        const proc = pty.spawn('/bin/sh', ['-lc', 'echo PTY_OK; tty'], { cols: 80, rows: 24 });
        let data = '';
        proc.onData((d: string) => {
          data += d;
        });
        const exited = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 5000);
          proc.onExit(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
        res.json({ ...out, pty: true, spawned: exited, output: data.trim().slice(0, 160) });
      } catch (err) {
        res.json({ ...out, pty: false, error: (err as Error).message });
      }
    }),
  );

  // ---- MCP servers -------------------------------------------------------
  app.get('/api/mcp/servers', async (req, res) => {
    res.json(await mcp.list(ownerFilter(req)));
  });

  app.post(
    '/api/mcp/servers',
    ah(async (req, res) => {
      const body = req.body || {};
      const server = await mcp.create({
        name: String(body.name ?? ''),
        transport: body.transport === 'stdio' ? 'stdio' : 'http',
        url: typeof body.url === 'string' ? body.url : '',
        command: typeof body.command === 'string' ? body.command : '',
        args: Array.isArray(body.args) ? body.args.map((a: any) => String(a)) : [],
        env: body.env && typeof body.env === 'object' ? body.env : {},
        ownerId: req.auth?.userId ?? null,
      });
      res.status(201).json(server);
    }),
  );

  app.patch(
    '/api/mcp/servers/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      res.json(
        await mcp.update(req.params.id, {
          name: body.name,
          url: body.url,
          command: body.command,
          enabled: body.enabled,
          args: Array.isArray(body.args) ? body.args.map((a: any) => String(a)) : undefined,
          env: body.env && typeof body.env === 'object' ? body.env : undefined,
        }),
      );
    }),
  );

  app.delete(
    '/api/mcp/servers/:id',
    ah(async (req, res) => {
      await mcp.remove(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/mcp/servers/:id/sync',
    ah(async (req, res) => {
      res.json(await mcp.sync(req.params.id));
    }),
  );

  app.post(
    '/api/mcp/servers/:id/call',
    ah(async (req, res) => {
      const body = req.body || {};
      const result = await mcp.callTool(req.params.id, String(body.tool ?? ''), body.arguments && typeof body.arguments === 'object' ? body.arguments : {});
      res.json(result);
    }),
  );

  // ---- Plugins -----------------------------------------------------------
  // A plugin adds commands, tools, prompt packs and MCP servers to one account.
  // Installing never runs code and never grants anything: a fresh install is
  // disabled, and enabling it records exactly the permissions the user saw.
  app.get('/api/plugins', async (req, res) => {
    res.json(await plugins.list(ownerFilter(req)));
  });

  app.get(
    '/api/plugins/catalog',
    ah(async (req, res) => {
      res.json(await plugins.catalogFor(ownerFilter(req)));
    }),
  );

  app.post(
    '/api/plugins',
    ah(async (req, res) => {
      const body = req.body || {};
      const plugin = await plugins.install({
        manifest: body.manifest,
        url: typeof body.url === 'string' ? body.url : undefined,
        catalogId: typeof body.catalogId === 'string' ? body.catalogId : undefined,
        ownerId: req.auth?.userId ?? null,
      });
      res.status(201).json(plugin);
    }),
  );

  app.patch(
    '/api/plugins/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      if (typeof body.enabled !== 'boolean') {
        throw badRequest('Send { enabled: true | false }.', 'PLUGIN_PATCH_INVALID', 'ابعت { enabled: true | false }.');
      }
      res.json(await plugins.setEnabled(req.params.id, body.enabled, body.approvePermissions === true));
    }),
  );

  app.delete(
    '/api/plugins/:id',
    ah(async (req, res) => {
      await plugins.uninstall(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get('/api/providers', async (_req, res) => {
    res.json(await providers.listProviders(ownerFilter(_req)));
  });

  app.post(
    '/api/providers',
    ah(async (req, res) => {
      const body = req.body || {};
      const provider = await providers.createProvider({
        ownerId: currentUserId(req),
        name: String(body.name ?? ''),
        baseUrl: String(body.baseUrl ?? ''),
        protocol: String(body.protocol ?? '') as Protocol,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      });
      res.status(201).json(provider);
    }),
  );

  app.patch(
    '/api/providers/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const patch: any = {};
      if (body.name !== undefined) patch.name = String(body.name);
      if (body.baseUrl !== undefined) patch.baseUrl = String(body.baseUrl);
      if (body.protocol !== undefined) patch.protocol = String(body.protocol);
      if (body.apiKey !== undefined) patch.apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      patch.fetchModels = !!body.fetchModels;
      const result = await providers.updateProvider(req.params.id, patch, ownerFilter(req));
      res.json(result);
    }),
  );

  app.delete(
    '/api/providers/:id',
    ah(async (req, res) => {
      await providers.deleteProvider(req.params.id, ownerFilter(req));
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/providers/test',
    ah(async (req, res) => {
      const body = req.body || {};
      const result = await providers.testProviderConfig({
        name: typeof body.name === 'string' ? body.name : 'test',
        baseUrl: String(body.baseUrl ?? ''),
        protocol: String(body.protocol ?? '') as Protocol,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : '',
      });
      res.json(result);
    }),
  );

  app.post(
    '/api/providers/:id/test',
    ah(async (req, res) => {
      const result = await providers.testExistingProvider(req.params.id, ownerFilter(req));
      res.json(result);
    }),
  );

  app.post(
    '/api/providers/:id/models/fetch',
    ah(async (req, res) => {
      const result = await providers.fetchAndStoreModelsAsync(req.params.id, ownerFilter(req));
      res.json(result);
    }),
  );

  // ---------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------

  app.get('/api/models', async (req, res) => {
    const providerId = typeof req.query.providerId === 'string' && req.query.providerId ? req.query.providerId : undefined;
    res.json(await providers.listModels(providerId, ownerFilter(req)));
  });

  app.post(
    '/api/models',
    ah(async (req, res) => {
      const body = req.body || {};
      const providerId = String(body.providerId ?? '');
      const modelId = String(body.modelId ?? '');
      if (!providerId) throw badRequest('providerId is required.', 'VALIDATION_ERROR');
      const model = await providers.addManualModel(providerId, modelId, typeof body.displayName === 'string' ? body.displayName : undefined, ownerFilter(req));
      res.status(201).json(model);
    }),
  );

  app.patch(
    '/api/models/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const allowed: Array<keyof ModelPatch> = [
        'displayName',
        'contextWindow',
        'maxOutputTokens',
        'temperature',
        'maxTokens',
        'topP',
        'streaming',
        'toolCalling',
        'inputPrice',
        'outputPrice',
      ];
      const patch: Record<string, any> = {};
      for (const key of allowed) {
        if (body[key] !== undefined) patch[key] = body[key];
      }
      res.json(await providers.updateModel(req.params.id, patch as ModelPatch, ownerFilter(req)));
    }),
  );

  app.delete(
    '/api/models/:id',
    ah(async (req, res) => {
      await providers.deleteModel(req.params.id, ownerFilter(req));
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  app.get('/api/projects', async (_req, res) => {
    res.json(await db.listProjects(ownerFilter(_req)));
  });

  app.post(
    '/api/projects',
    ah(async (req, res) => {
      const name = String(req.body?.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Project name is required.', 'VALIDATION_ERROR', 'اسم المشروع مطلوب.');
      res.status(201).json(await db.createProject(name, currentUserId(req)));
    }),
  );

  app.patch(
    '/api/projects/:id',
    ah(async (req, res) => {
      const name = String(req.body?.name ?? '').trim().slice(0, 80);
      if (!name) throw badRequest('Project name is required.', 'VALIDATION_ERROR');
      const updated = await db.updateProject(req.params.id, name, ownerFilter(req));
      if (!updated) throw notFound('Project not found.', 'PROJECT_NOT_FOUND');
      res.json(updated);
    }),
  );

  app.delete(
    '/api/projects/:id',
    ah(async (req, res) => {
      const owner = ownerFilter(req);
      const project = await db.getProject(req.params.id, owner);
      if (!project) throw notFound('Project not found.', 'PROJECT_NOT_FOUND');
      if (project.isDefault) throw badRequest('The default project cannot be deleted.', 'DEFAULT_PROJECT');
      for (const s of await db.listSessions(undefined, owner)) {
        if (s.projectId === project.id) runner.stop(s.id);
      }
      await db.deleteProject(project.id, owner);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  app.get('/api/sessions', async (req, res) => {
    const query = typeof req.query.query === 'string' ? req.query.query : undefined;
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    let list: SessionPublic[] = await db.listSessions(query, ownerFilter(req));
    if (projectId) list = list.filter((s) => s.projectId === projectId);
    res.json(await Promise.all(list.map((s) => decorateSession(s))));
  });

  app.post(
    '/api/sessions',
    ah(async (req, res) => {
      const body = req.body || {};
      const owner = ownerFilter(req);
      const projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : await db.getDefaultProjectId(owner);
      if (!await db.getProject(projectId, owner)) throw badRequest('Project not found.', 'PROJECT_NOT_FOUND');
      let persona = typeof body.personaId === 'string' && body.personaId ? await db.getPersona(body.personaId) : null;
      if (!persona) {
        // An account can name its own default persona; everyone else keeps the
        // general assistant. This is how the owner's persona becomes the default
        // for his new chats without changing the app for anyone else.
        let preferred = '';
        try {
          preferred = (await db.getSetting(`default_persona_id:${String(owner)}`)) || '';
        } catch {
          preferred = '';
        }
        if (preferred) persona = await db.getPersona(preferred);
      }
      if (!persona) persona = (await db.getPersona('builtin-general-en')) || (await db.listPersonas())[0] || null;
      if (!persona && typeof body.personaId === 'string' && body.personaId && !await db.getPersona('builtin-general-en')) {
        throw badRequest('Persona not found.', 'PERSONA_NOT_FOUND');
      }
      const personaId = persona?.id || 'builtin-general-en';
      const mode: AgentMode = body.mode === 'chat' || body.mode === 'plan' || body.mode === 'build' ? body.mode : 'build';
      let providerId: string | null = null;
      let modelId: string | null = null;
      if (body.providerId || body.modelId) {
        if (!body.providerId || !body.modelId) throw badRequest('Set both providerId and modelId.', 'VALIDATION_ERROR');
        try {
          const r = await providers.resolveModelForRun(String(body.providerId), String(body.modelId), ownerFilter(req));
          providerId = r.provider.id;
          modelId = r.model.model_id;
        } catch {
          throw badRequest('The selected model is not configured for that provider.', 'MODEL_NOT_FOUND');
        }
      } else {
        // The account's primary provider comes first: one setting decides what
        // a new chat starts on, ahead of any persona default.
        const primaryScope = settingsScope(req);
        const primaryPid = await primaryScope.get('default_provider_id');
        const primaryMid = await primaryScope.get('default_model_id');
        if (primaryPid && primaryMid) {
          try {
            const r = await providers.resolveModelForRun(primaryPid, primaryMid, ownerFilter(req));
            providerId = r.provider.id;
            modelId = r.model.model_id;
          } catch {
            /* the saved primary provider is gone; fall back below */
          }
        }
        if (!providerId) {
          const def = await resolveDefaultModelForPersona(persona, ownerFilter(req));
          if (def) {
            providerId = def.providerId;
            modelId = def.modelId;
          }
        }
      }
      let workspaceDir: string | undefined;
      if (body.workspaceDir !== undefined && body.workspaceDir !== null && body.workspaceDir !== '') {
        if (typeof body.workspaceDir !== 'string' || !path.isAbsolute(body.workspaceDir)) {
          throw badRequest('workspaceDir must be an absolute path.', 'VALIDATION_ERROR');
        }
        workspaceDir = path.resolve(body.workspaceDir);
      }
      const tokenBudget = Math.round(clampNumber(body.tokenBudget, 1000, 50_000_000, DEFAULT_TOKEN_BUDGET));
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
      const session = await db.createSession({
        ownerId: currentUserId(req),
        projectId,
        title,
        mode,
        personaId,
        providerId,
        modelId,
        workspaceDir,
        tokenBudget,
        private: body.private === true,
      });
      res.status(201).json(await decorateSession(session));
    }),
  );

  app.get(
    '/api/sessions/:id',
    ah(async (req, res) => {
      res.json(await decorateSession(await getSessionOr404(req.params.id, req)));
    }),
  );

  app.patch(
    '/api/sessions/:id',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const body = req.body || {};
      const patch: Parameters<StudioDB['updateSessionRow']>[1] = {};
      let personaChanged: { personaId: string; name: string; previousPersonaId: string } | null = null;
      if (body.title !== undefined) patch.title = String(body.title ?? '').trim().slice(0, 160);
      if (body.projectId !== undefined) {
        const pid = String(body.projectId);
        if (!await db.getProject(pid)) throw badRequest('Project not found.', 'PROJECT_NOT_FOUND');
        patch.projectId = pid;
      }
      if (body.mode !== undefined) {
        if (body.mode !== 'chat' && body.mode !== 'plan' && body.mode !== 'build') {
          throw badRequest('mode must be "chat", "plan" or "build".', 'VALIDATION_ERROR');
        }
        patch.mode = body.mode;
      }
      if (body.personaId !== undefined) {
        const persona = await db.getPersona(String(body.personaId));
        if (!persona) throw badRequest('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
        patch.personaId = persona.id;
        if (persona.id !== session.personaId) {
          personaChanged = { personaId: persona.id, name: persona.name, previousPersonaId: session.personaId };
        }
      }
      if (body.providerId !== undefined || body.modelId !== undefined) {
        const pid = 'providerId' in body ? (body.providerId ? String(body.providerId) : null) : session.providerId;
        const mid = 'modelId' in body ? (body.modelId ? String(body.modelId) : null) : session.modelId;
        if ((pid && !mid) || (!pid && mid)) throw badRequest('Set both providerId and modelId, or clear both.', 'VALIDATION_ERROR');
        if (pid && mid) {
          try {
            await providers.resolveModelForRun(pid, mid, ownerFilter(req));
          } catch {
            throw badRequest('The selected model is not configured for that provider.', 'MODEL_NOT_FOUND');
          }
        }
        patch.providerId = pid;
        patch.modelId = mid;
      }
      if (body.deviceId !== undefined) {
        const nextDevice = body.deviceId ? String(body.deviceId) : null;
        if (nextDevice) {
          const owned = (await devices.list(session.ownerId ?? '')).some((d) => d.id === nextDevice);
          if (!owned) throw badRequest('That device is not paired to this account.', 'DEVICE_NOT_FOUND');
        }
        patch.deviceId = nextDevice;
      }
      if (body.tokenBudget !== undefined) {
        patch.tokenBudget = Math.round(clampNumber(body.tokenBudget, 1000, 50_000_000, session.tokenBudget));
      }
      if (body.permissionsOverride !== undefined) {
        const src = body.permissionsOverride;
        if (!src || typeof src !== 'object' || Array.isArray(src)) {
          throw badRequest('permissionsOverride must be an object.', 'VALIDATION_ERROR');
        }
        const clean: Record<string, string> = {};
        for (const kind of ['read', 'write', 'shell', 'network'] as const) {
          const v = (src as any)[kind];
          if (v === undefined || v === 'ask') continue;
          if (v !== 'allow' && v !== 'deny') throw badRequest(`Invalid permission value for "${kind}".`, 'VALIDATION_ERROR');
          clean[kind] = v;
        }
        patch.permissionsOverride = clean;
      }
      const updated = await db.updateSessionRow(session.id, patch);
      if (!updated) throw notFound('Session not found.', 'SESSION_NOT_FOUND');
      if (personaChanged) {
        await bus.emit(session.id, 'persona_changed', personaChanged);
      }
      res.json(await decorateSession(updated));
    }),
  );

  app.delete(
    '/api/sessions/:id',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      runner.stop(req.params.id);
      await db.deleteSession(req.params.id);
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/sessions/:id/messages',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      res.json(await db.getMessages(req.params.id));
    }),
  );

  app.post(
    '/api/sessions/:id/messages',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      if (runner.isRunning(session.id)) {
        throw conflict('The agent is still running for this session. Wait for it to finish or stop it first.', 'RUN_ACTIVE', 'الوكيل ما زال يعمل في هذه الجلسة. انتظر انتهاءه أو أوقفه أولاً.');
      }
      const body = req.body || {};
      const content = typeof body.content === 'string' ? body.content.replace(/\r\n/g, '\n') : '';
      if (content.length > 100_000) {
        throw badRequest('Message is too long (max 100,000 characters).', 'MESSAGE_TOO_LONG', 'الرسالة طويلة جداً (الحد 100,000 حرف).');
      }
      const attachments = sanitizeAttachments(body.attachments);
      if (!content.trim() && attachments.length === 0) {
        throw badRequest('Message content or an attachment is required.', 'EMPTY_MESSAGE', 'اكتب رسالة أو أرفق ملفاً.');
      }

      const isLocalRun = body.local === true;
      // Ensure the session has a usable model before starting a run.
      let providerId = session.providerId;
      let modelId = session.modelId;
      let modelUsable = isLocalRun;
      if (providerId && modelId) {
        try {
          await providers.resolveModelForRun(providerId, modelId, ownerFilter(req));
          modelUsable = true;
        } catch {
          modelUsable = false;
        }
      }
      if (!modelUsable) {
        const persona = await db.getPersona(session.personaId) || null;
        const def = await resolveDefaultModelForPersona(persona, ownerFilter(req));
        if (!def) {
          throw badRequest(
            'No AI model is configured. Open Settings → Providers, add a provider (e.g. OpenAI, Anthropic, Gemini or any OpenAI-compatible endpoint), fetch its models, then try again.',
            'NO_MODEL',
            'لا يوجد نموذج ذكاء اصطناعي مُعدّ. افتح الإعدادات ← المزوّدون وأضف مزوّداً وجلب النماذج ثم أعد المحاولة.',
          );
        }
        await db.updateSessionRow(session.id, { providerId: def.providerId, modelId: def.modelId });
        providerId = def.providerId;
        modelId = def.modelId;
      }

      // A locked account never stores prompt text: the browser sends the sealed
      // copy that goes to disk and the plaintext only for this one run.
      const lock = await lockState(req);
      const contentCipher = typeof body.contentCipher === 'string' ? body.contentCipher.trim() : '';
      if (lock.locked && !isSealedText(contentCipher)) {
        throw badRequest(
          'This account is locked. Messages must arrive sealed by the browser.',
          'SEALED_REQUIRED',
          'الحساب مقفول. الرسالة لازم توصل مشفرة من المتصفح.',
        );
      }
      const history = lock.locked ? sanitizeLockedHistory(body.history) : undefined;
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'user',
        content: lock.locked ? contentCipher : content,
        attachments,
        tokensEst: estimateMessageTokens({ role: 'user', content, attachments }),
      });
      const attachmentMeta = attachments.map((a) => ({ type: a.type, name: a.name, mime: a.mime, size: a.size }));
      await bus.emit(session.id, 'user_message', {
        messageId: message.id,
        content,
        attachments: attachmentMeta,
        model: { providerId, modelId },
      }, { ephemeral: lock.locked });
      // The built-in local model runs in the browser, so the server only stores
      // the message and hands it back; no server-side run starts.
      if (body.local === true) {
        res.status(202).json({ ok: true, local: true, message });
        return;
      }
      const language = body.language === 'ar' || body.language === 'en' ? body.language : undefined;
      const { runId } = await runner.startRun(session.id, { language, history, locked: lock.locked });
      res.status(202).json({ ok: true, runId, message });
    }),
  );

  app.post(
    '/api/sessions/:id/local-reply',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const content = typeof req.body?.content === 'string' ? String(req.body.content).replace(/\r\n/g, '\n') : '';
      if (!content.trim()) throw badRequest('Reply content is required.', 'EMPTY_REPLY', 'محتوى الرد مطلوب.');
      if (content.length > 200_000) throw badRequest('Reply is too long.', 'REPLY_TOO_LONG', 'الرد طويل جداً.');
      const model = typeof req.body?.model === 'string' ? String(req.body.model).slice(0, 120) : 'local';
      const message = await db.addMessage({
        sessionId: session.id,
        role: 'assistant',
        content,
        name: model,
        meta: { local: true, model },
      });
      await bus.emit(session.id, 'assistant_message', { messageId: message.id, role: 'assistant', content, local: true, model });
      res.status(201).json({ ok: true, message });
    }),
  );

  /**
   * Locked chats only: the browser seals the assistant reply it just streamed and
   * posts the ciphertext here, so the stored row is readable only with the key.
   * If the tab closes before this call, the reply is not stored at all - there is
   * no plaintext copy on the server to fall back to.
   */
  app.post(
    '/api/sessions/:id/seal',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const lock = await lockState(req);
      if (!lock.locked) throw badRequest('Sealing is only used on a locked account.', 'NOT_LOCKED', 'الحساب مش مقفول.');
      const body = req.body || {};
      const role = body.role === 'assistant' || body.role === 'user' ? body.role : null;
      if (!role) throw badRequest('Seal a message with role "assistant" or "user".', 'BAD_SEAL_ROLE');
      const cipher = typeof body.cipher === 'string' ? body.cipher.trim() : '';
      if (!isSealedText(cipher)) throw badRequest('cipher must be a sealed string produced by the browser.', 'BAD_CIPHER');
      const message = await db.addMessage({
        sessionId: session.id,
        role,
        content: cipher,
        tokensEst: Number(body.tokensEst) || 0,
        usage: body.usage && typeof body.usage === 'object' ? body.usage : null,
        meta: { sealed: true, ...(body.meta && typeof body.meta === 'object' ? body.meta : {}) },
      });
      res.status(201).json({ ok: true, message });
    }),
  );

  app.get(
    '/api/sessions/:id/live',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const sessionId = req.params.id;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write('retry: 3000\n\n');
      const rawAfter = (typeof req.query.after === 'string' ? req.query.after : req.header('last-event-id')) || '0';
      const after = Math.max(0, Number(rawAfter) || 0);
      let closed = false;
      const send = (event: LiveEvent) => {
        if (closed || res.writableEnded) return;
        try {
          const idLine = !event.ephemeral && event.seq > 0 ? `id: ${event.seq}\n` : '';
          res.write(`${idLine}data: ${JSON.stringify(event)}\n\n`);
        } catch {
          /* client went away */
        }
      };
      const unsubscribe = await bus.subscribe(sessionId, after, send);
      const heartbeat = setInterval(() => {
        if (closed || res.writableEnded) return;
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 15_000);
      req.on('close', () => {
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      });
    }),
  );

  app.get(
    '/api/sessions/:id/events',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const after = Math.max(0, Number(req.query.after || 0) || 0);
      const limit = Math.min(5000, Math.max(1, Number(req.query.limit || 2000) || 2000));
      const events = await db.getEvents(req.params.id, after, limit);
      const lastSeq = events.length ? events[events.length - 1].seq : after;
      res.json({
        events,
        lastSeq,
        active: runner.isRunning(req.params.id),
        pendingApprovals: await runner.getPendingApprovals(req.params.id),
      });
    }),
  );

  app.get(
    '/api/sessions/:id/approvals',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      res.json(await runner.getPendingApprovals(req.params.id));
    }),
  );

  app.post(
    '/api/sessions/:id/approvals/:approvalId',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const decision = req.body?.decision;
      if (decision !== 'approve' && decision !== 'deny') {
        throw badRequest('decision must be "approve" or "deny".', 'VALIDATION_ERROR');
      }
      const resolved = await runner.resolveApproval(req.params.id, req.params.approvalId, {
        approved: decision === 'approve',
        remember: !!req.body?.remember,
      });
      if (!resolved) throw notFound('Approval request not found or already resolved.', 'APPROVAL_NOT_FOUND');
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/sessions/:id/stop',
    ah(async (req, res) => {
      await getSessionOr404(req.params.id, req);
      const stopped = runner.stop(req.params.id);
      res.json({ ok: true, stopped });
    }),
  );

  // ---- Export / import --------------------------------------------------

  app.get(
    '/api/sessions/:id/export',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const messages = await db.getMessages(session.id);
      const format = req.query.format === 'md' || req.query.format === 'markdown' ? 'md' : 'json';
      if (format === 'md') {
        const persona = await db.getPersona(session.personaId);
        let modelLabel: string | undefined;
        if (session.providerId && session.modelId) {
          const prov = await db.getProviderRow(session.providerId);
          modelLabel = `${prov?.name || session.providerId} / ${session.modelId}`;
        }
        const md = renderSessionMarkdown(session, messages, { personaName: persona?.name, modelLabel });
        const filename = `ai-agent-studio-${session.id}.md`;
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(md);
        return;
      }
      const includeEvents = req.query.includeEvents === '1' || req.query.includeEvents === 'true';
      const payload = buildSessionExport(session, messages, {
        includeEvents,
        events: includeEvents ? await db.getEvents(session.id, 0, 5000) : undefined,
      });
      const filename = `ai-agent-studio-${session.id}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(payload, null, 2));
    }),
  );

  app.post(
    '/api/sessions/import',
    ah(async (req, res) => {
      const body = req.body || {};
      const rawContent = typeof body.content === 'string' ? body.content : typeof body.text === 'string' ? body.text : '';
      const declaredFormat = body.format === 'json' || body.format === 'markdown' ? body.format : undefined;
      if (!rawContent.trim()) throw badRequest('Import content is empty.', 'EMPTY_IMPORT', 'محتوى الاستيراد فارغ.');

      let importedTitle = '';
      let importedMode: AgentMode = 'build';
      let importedPersonaId: string | null = null;
      let importedProviderId: string | null = null;
      let importedModelId: string | null = null;
      let importedBudget: number | undefined;
      let importedMemory = '';
      let importedCompacted = 0;
      let importedOverride: Record<string, string> = {};
      const toInsert: Array<Partial<StoredMessage> & { role: ChatMessage['role']; content: string }> = [];

      const looksJson = declaredFormat === 'json' || (!declaredFormat && rawContent.trim().startsWith('{'));
      if (looksJson) {
        let parsed: any;
        try {
          parsed = JSON.parse(rawContent);
        } catch (err) {
          throw badRequest(`Invalid JSON file: ${(err as Error).message}`, 'INVALID_IMPORT', 'ملف JSON غير صالح.');
        }
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) {
          throw badRequest('Import JSON must contain a "messages" array (exported from AI Agent Studio).', 'INVALID_IMPORT', 'ملف الاستيراد يجب أن يحتوي على مصفوفة "messages".');
        }
        if (parsed.messages.length > 5000) throw badRequest('Too many messages to import (max 5000).', 'IMPORT_TOO_LARGE');
        const s = parsed.session && typeof parsed.session === 'object' ? parsed.session : {};
        importedTitle = typeof s.title === 'string' ? s.title.trim().slice(0, 160) : '';
        importedMode = s.mode === 'chat' || s.mode === 'plan' || s.mode === 'build' ? s.mode : 'build';
        importedPersonaId = typeof s.personaId === 'string' && await db.getPersona(s.personaId) ? s.personaId : null;
        if (typeof s.providerId === 'string' && typeof s.modelId === 'string') {
          try {
            const r = await providers.resolveModelForRun(s.providerId, s.modelId, ownerFilter(req));
            importedProviderId = r.provider.id;
            importedModelId = r.model.model_id;
          } catch {
            importedProviderId = null;
            importedModelId = null;
          }
        }
        importedBudget = s.tokenBudget !== undefined ? Math.round(clampNumber(s.tokenBudget, 1000, 50_000_000, DEFAULT_TOKEN_BUDGET)) : undefined;
        importedMemory = typeof s.memory === 'string' ? s.memory.slice(0, 20_000) : '';
        importedOverride = s.permissionsOverride && typeof s.permissionsOverride === 'object' ? s.permissionsOverride : {};
        for (const m of parsed.messages) {
          if (!m || typeof m !== 'object') continue;
          const role = m.role;
          if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
          let content = typeof m.content === 'string' ? m.content.slice(0, 300_000) : '';
          let attachments: Attachment[] = [];
          if (role === 'user' && Array.isArray(m.attachments) && m.attachments.length) {
            try {
              attachments = sanitizeAttachments(m.attachments);
            } catch {
              attachments = [];
            }
          }
          const item: any = { role, content: content || '' };
          if (attachments.length) item.attachments = attachments;
          if (role === 'assistant' && Array.isArray(m.toolCalls)) {
            const calls = m.toolCalls
              .filter((c: any) => c && typeof c.name === 'string')
              .slice(0, 50)
              .map((c: any, i: number) => ({
                id: typeof c.id === 'string' && c.id ? c.id.slice(0, 120) : `call_${i}`,
                name: c.name.slice(0, 120),
                arguments: typeof c.arguments === 'string' ? c.arguments.slice(0, 200_000) : '{}',
              }));
            if (calls.length) item.toolCalls = calls;
          }
          if (role === 'tool') {
            item.name = typeof m.name === 'string' ? m.name.slice(0, 120) : 'tool';
            item.toolCallId = typeof m.toolCallId === 'string' ? m.toolCallId.slice(0, 120) : '';
            if (!item.toolCallId) {
              // A tool row without a tool_call_id would break provider APIs; skip it.
              continue;
            }
          }
          toInsert.push(item);
        }
        importedCompacted = 0;
      } else {
        const parsedMd = parseImportedMarkdown(rawContent);
        importedTitle = (parsedMd.title || '').trim().slice(0, 160);
        for (const m of parsedMd.messages.slice(0, 5000)) toInsert.push({ role: m.role, content: m.content.slice(0, 300_000) });
        if (!toInsert.length) {
          throw badRequest(
            'No conversation messages were found in the Markdown file. Use the export format with "## User" and "## Assistant" sections.',
            'INVALID_IMPORT',
            'لم يتم العثور على رسائل في ملف Markdown. استخدم صيغة التصدير بعناوين "## User" و"## Assistant".',
          );
        }
      }

      const persona = importedPersonaId ? await db.getPersona(importedPersonaId) : await db.getPersona('builtin-general-en');
      if (!importedProviderId || !importedModelId) {
        const def = await resolveDefaultModelForPersona(persona || null, ownerFilter(req));
        if (def) {
          importedProviderId = def.providerId;
          importedModelId = def.modelId;
        }
      }
      const session = await db.createSession({
        ownerId: currentUserId(req),
        title: importedTitle,
        mode: importedMode,
        personaId: importedPersonaId || 'builtin-general-en',
        providerId: importedProviderId,
        modelId: importedModelId,
        tokenBudget: importedBudget,
      });
      if (importedMemory) await db.updateSessionRow(session.id, { memory: importedMemory, compactedCount: Math.max(0, Math.min(importedCompacted, toInsert.length)) });
      if (importedOverride && typeof importedOverride === 'object') {
        const clean: Record<string, string> = {};
        for (const kind of ['read', 'write', 'shell', 'network'] as const) {
          const v = importedOverride[kind];
          if (v === 'allow' || v === 'deny') clean[kind] = v;
        }
        if (Object.keys(clean).length) await db.updateSessionRow(session.id, { permissionsOverride: clean });
      }
      const baseTime = Date.now() - toInsert.length;
      toInsert.forEach(async (m, i) => {
        await db.addMessage({
          sessionId: session.id,
          role: m.role,
          content: m.content,
          attachments: m.attachments,
          toolCalls: m.toolCalls,
          toolCallId: m.toolCallId,
          name: m.name,
          tokensEst: estimateMessageTokens({ role: m.role, content: m.content, attachments: m.attachments, toolCalls: m.toolCalls }),
          createdAt: baseTime + i,
        });
      });
      res.status(201).json({ ok: true, session: await decorateSession(await getSessionOr404(session.id, req)), importedMessages: toInsert.length });
    }),
  );

  // ---- Workspace files & preview ---------------------------------------

  app.get(
    '/api/sessions/:id/files',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      fs.mkdirSync(session.workspaceDir, { recursive: true });
      const relInput = typeof req.query.path === 'string' ? req.query.path : '';
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput || '.', { allowRoot: true, followSymlink: false } as any);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists) throw notFound('Folder not found.', 'FOLDER_NOT_FOUND');
      if (!fs.statSync(p.abs).isDirectory()) throw badRequest('The requested path is not a folder.', 'NOT_A_FOLDER');
      let dirents: fs.Dirent[] = [];
      try {
        dirents = fs.readdirSync(p.abs, { withFileTypes: true });
      } catch {
        dirents = [];
      }
      const entries = dirents.slice(0, 1500).map((entry) => {
        const full = path.join(p.abs, entry.name);
        let size = 0;
        let mtime = 0;
        try {
          const st = fs.lstatSync(full);
          size = st.size;
          mtime = st.mtimeMs;
        } catch {
          /* ignore */
        }
        return {
          name: entry.name,
          path: toRel(p.root, full),
          type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'symlink' : 'file',
          size,
          mtime,
        };
      });
      entries.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name));
      res.json({ path: p.rel === '.' ? '' : p.rel, workspace: p.root, entries, total: dirents.length });
    }),
  );

  app.get(
    '/api/sessions/:id/files/content',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      fs.mkdirSync(session.workspaceDir, { recursive: true });
      const relInput = typeof req.query.path === 'string' ? req.query.path : '';
      if (!relInput) throw badRequest('path is required.', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists) throw notFound('File not found.', 'FILE_NOT_FOUND');
      const stat = fs.statSync(p.abs);
      if (!stat.isFile()) throw badRequest('Not a file.', 'NOT_A_FILE');
      if (stat.size > 512 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', 'File is too large to preview (max 512 KB).', 'الملف كبير جداً للعرض (الحد 512 كيلوبايت).');
      const buf = fs.readFileSync(p.abs);
      if (buf.subarray(0, 8192).includes(0)) throw new HttpError(415, 'FILE_BINARY', 'Binary files cannot be previewed as text.', 'لا يمكن عرض الملفات الثنائية كنص.');
      res.json({ path: p.rel, content: buf.toString('utf8'), size: stat.size, mtime: stat.mtimeMs });
    }),
  );

  app.get(
    '/api/sessions/:id/preview/*',
    ah(async (req, res) => {
      const session = await getSessionOr404(req.params.id, req);
      const relInput = (req.params as any)[0] || '';
      if (!relInput) throw badRequest('path is required.', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(session.workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const stat = fs.statSync(p.abs);
      if (stat.size > 25 * 1024 * 1024) throw new HttpError(413, 'FILE_TOO_LARGE', 'File is too large to serve (max 25 MB).');
      const ext = path.extname(p.abs).toLowerCase();
      res.setHeader('Content-Type', PREVIEW_MIME[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.send(fs.readFileSync(p.abs));
    }),
  );

  // ---------------------------------------------------------------------------
  // Personas
  // ---------------------------------------------------------------------------

  app.get('/api/personas', async (_req, res) => {
    res.json(await db.listPersonas());
  });

  app.get('/api/personas/export', async (req, res) => {
    const all = await db.listPersonas();
    const only = typeof req.query.id === 'string' && req.query.id ? all.filter((p: PersonaPublic) => p.id === req.query.id) : all;
    const payload = { format: 'ai-agent-studio-personas', version: 1, exportedAt: Date.now(), personas: only };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ai-agent-studio-personas.json"');
    res.send(JSON.stringify(payload, null, 2));
  });

  app.post(
    '/api/personas',
    ah(async (req, res) => {
      const input = (await sanitizePersonaPayload(req.body, false)) as PersonaInput;
      const created = await db.createPersona(input);
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/personas/import',
    ah(async (req, res) => {
      const body = req.body;
      let list: any[] = [];
      if (Array.isArray(body)) list = body;
      else if (body && Array.isArray(body.personas)) list = body.personas;
      else if (body && typeof body === 'object' && body.name !== undefined) list = [body];
      if (!list.length) throw badRequest('No personas found to import. Provide a personas export JSON.', 'INVALID_IMPORT', 'لا توجد شخصيات للاستيراد.');
      if (list.length > 100) throw badRequest('Too many personas to import (max 100).', 'IMPORT_TOO_LARGE');
      const created: PersonaPublic[] = [];
      const errors: string[] = [];
      for (const item of list) {
        try {
          const input = (await sanitizePersonaPayload(item, false)) as PersonaInput;
          created.push(await db.createPersona(input));
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Invalid persona';
          if (errors.length < 10) errors.push(`${typeof item?.name === 'string' ? item.name : 'persona'}: ${msg}`);
        }
      }
      if (!created.length) throw badRequest(`No valid personas found. ${errors.join('; ')}`, 'INVALID_IMPORT', 'لم يتم العثور على شخصيات صالحة.');
      res.status(201).json({ ok: true, created, errors });
    }),
  );

  app.post(
    '/api/personas/:id/duplicate',
    ah(async (req, res) => {
      const src = await db.getPersona(req.params.id);
      if (!src) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      const name = `${src.name} (copy)`.slice(0, 80);
      const created = await db.createPersona({
        name,
        avatar: src.avatar,
        description: src.description,
        systemPrompt: src.systemPrompt,
        defaultProviderId: src.defaultProviderId,
        defaultModelId: src.defaultModelId,
        temperature: src.temperature,
        enabledSkills: [...src.enabledSkills],
        toolPermissions: { ...src.toolPermissions },
        language: src.language,
      });
      res.status(201).json(created);
    }),
  );

  app.patch(
    '/api/personas/:id',
    ah(async (req, res) => {
      const existing = await db.getPersona(req.params.id);
      if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      const patch = await sanitizePersonaPayload(req.body, true);
      const updated = await db.updatePersona(req.params.id, patch);
      // Record that a human edited this persona. Built-in text is refreshed by
      // the seed on deploy, and this marker is what stops that refresh from
      // throwing away an edit made in the UI.
      await db.setSetting(`persona_user_edited:${req.params.id}`, String(Date.now()));
      res.json(updated);
    }),
  );

  app.delete(
    '/api/personas/:id',
    ah(async (req, res) => {
      const existing = await db.getPersona(req.params.id);
      if (!existing) throw notFound('Persona not found.', 'PERSONA_NOT_FOUND', 'الشخصية غير موجودة.');
      if (existing.isBuiltin) {
        throw badRequest('Built-in personas cannot be deleted. Duplicate one and edit the copy instead.', 'BUILTIN_PERSONA', 'لا يمكن حذف الشخصيات المدمجة. انسخها وعدّل النسخة بدلاً من ذلك.');
      }
      await db.deletePersona(req.params.id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Skills
  // ---------------------------------------------------------------------------

  const uploadZip = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  const uploadRe = multer({ dest: tmpUploadDir, limits: { fileSize: 300 * 1024 * 1024, files: 1 } });

  app.get('/api/skills', async (_req, res) => {
    res.json(await skills.listSkills());
  });

  app.post(
    '/api/skills',
    ah(async (req, res) => {
      const body = req.body || {};
      const hasContent = typeof body.content === 'string' && body.content.trim().length > 0;
      const hasFiles = Array.isArray(body.files) && body.files.length > 0;
      const hasUrl = typeof body.url === 'string' && body.url.trim().length > 0;
      const modes = [hasContent, hasFiles, hasUrl].filter(Boolean).length;
      if (modes !== 1) {
        throw badRequest('Provide exactly one of: "content" (SKILL.md text), "files" (folder import) or "url".', 'VALIDATION_ERROR', 'قدّم أحد الخيارات فقط: محتوى SKILL.md أو ملفات مجلد أو رابط.');
      }
      let created: SkillPublic;
      if (hasUrl) {
        created = await importSkillFromUrl(body.url.trim());
      } else if (hasFiles) {
        try {
          created = await skills.importFiles(body.files as SkillImportFile[], 'folder');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw badRequest((err as Error).message, 'INVALID_SKILL', 'ملفات المهارة غير صالحة.');
        }
      } else {
        try {
          created = await skills.createFromContent(body.content, 'paste');
        } catch (err) {
          throw badRequest((err as Error).message, 'INVALID_SKILL_MD', 'محتوى SKILL.md غير صالح.');
        }
      }
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/skills/import-zip',
    uploadZip.single('file'),
    ah(async (req, res) => {
      const file = req.file;
      if (!file) throw badRequest('No ZIP file uploaded (field name must be "file").', 'FILE_REQUIRED', 'لم يتم رفع ملف ZIP.');
      let zip: AdmZip;
      try {
        zip = new AdmZip(file.buffer);
      } catch {
        throw badRequest('The uploaded file is not a valid ZIP archive.', 'INVALID_ZIP', 'الملف المرفوع ليس أرشيف ZIP صالحاً.');
      }
      const files = zipToImportFiles(zip);
      try {
        const created = await skills.importFiles(files, 'zip');
        res.status(201).json(created);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw badRequest((err as Error).message, 'INVALID_SKILL', 'حزمة المهارة غير صالحة.');
      }
    }),
  );

  app.get(
    '/api/skills/:id/resource',
    ah(async (req, res) => {
      const row = await db.getSkillRow(req.params.id);
      if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
      const rel = typeof req.query.path === 'string' ? req.query.path : '';
      try {
        const resource = await skills.readResource(row.slug, rel);
        res.json(resource);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw badRequest((err as Error).message, 'INVALID_PATH');
      }
    }),
  );

  app.patch(
    '/api/skills/:id',
    ah(async (req, res) => {
      const body = req.body || {};
      const patch: any = {};
      if (body.name !== undefined) patch.name = String(body.name);
      if (body.description !== undefined) patch.description = String(body.description);
      if (body.version !== undefined) patch.version = String(body.version);
      if (body.instructions !== undefined) patch.instructions = String(body.instructions);
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw badRequest('enabled must be a boolean.', 'VALIDATION_ERROR');
        patch.enabled = body.enabled;
      }
      if (body.source !== undefined) patch.source = String(body.source).slice(0, 400);
      res.json(await skills.updateSkill(req.params.id, patch));
    }),
  );

  app.delete(
    '/api/skills/:id',
    ah(async (req, res) => {
      await skills.deleteSkill(req.params.id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  app.get(
    '/api/settings',
    ah(async (req, res) => {
      res.json(await getSettingsPublic(req));
    }),
  );

  app.patch(
    '/api/settings',
    ah(async (req, res) => {
      const body = req.body || {};
      const scope = settingsScope(req);
      if (body.userName !== undefined) {
        await scope.set('user_name', String(body.userName ?? '').trim().slice(0, 60) || 'User');
      }
      if (body.language !== undefined) {
        if (body.language !== 'en' && body.language !== 'ar') throw badRequest('language must be "en" or "ar".', 'VALIDATION_ERROR');
        await scope.set('language', body.language);
      }
      if (body.cacheEnabled !== undefined) {
        await scope.set('cache_enabled', body.cacheEnabled ? 'true' : 'false');
      }
      if (body.autoApproveTools !== undefined) {
        await scope.set('auto_approve_tools', body.autoApproveTools ? 'true' : 'false');
      }
      if ('webSearchApiKey' in body) {
        const raw = typeof body.webSearchApiKey === 'string' ? body.webSearchApiKey.trim() : '';
        if (raw) {
          await scope.set('web_search_key_enc', vault.encrypt(raw));
          await scope.set('web_search_key_hint', maskSecret(raw));
        } else {
          await scope.set('web_search_key_enc', null);
          await scope.set('web_search_key_hint', null);
        }
      }
      if ('utilityProviderId' in body || 'utilityModelId' in body) {
        const curPid = await scope.get('utility_provider_id');
        const curMid = await scope.get('utility_model_id');
        const nextPid = 'utilityProviderId' in body ? (body.utilityProviderId ? String(body.utilityProviderId) : null) : curPid;
        const nextMid = 'utilityModelId' in body ? (body.utilityModelId ? String(body.utilityModelId) : null) : curMid;
        if (nextPid === 'off') {
          await scope.set('utility_provider_id', 'off');
          await scope.set('utility_model_id', null);
        } else if (nextPid && nextMid) {
          if (!await db.getProviderRow(nextPid)) throw badRequest('Utility provider not found.', 'PROVIDER_NOT_FOUND');
          if (!await db.getModelByProviderModel(nextPid, nextMid)) {
            throw badRequest('The utility model is not configured for the selected provider.', 'UTILITY_MODEL_NOT_FOUND');
          }
          await scope.set('utility_provider_id', nextPid);
          await scope.set('utility_model_id', nextMid);
        } else if (!nextPid && !nextMid) {
          await scope.set('utility_provider_id', null);
          await scope.set('utility_model_id', null);
        } else {
          throw badRequest('Select both a utility provider and a utility model, or clear both.', 'VALIDATION_ERROR');
        }
      }
      if ('defaultProviderId' in body || 'defaultModelId' in body) {
        const curPid = await scope.get('default_provider_id');
        const curMid = await scope.get('default_model_id');
        const nextPid = 'defaultProviderId' in body ? (body.defaultProviderId ? String(body.defaultProviderId) : null) : curPid;
        const nextMid = 'defaultModelId' in body ? (body.defaultModelId ? String(body.defaultModelId) : null) : curMid;
        if (!nextPid && !nextMid) {
          await scope.set('default_provider_id', null);
          await scope.set('default_model_id', null);
        } else if (nextPid && nextMid) {
          if (!await db.getProviderRow(nextPid)) throw badRequest('Primary provider not found.', 'PROVIDER_NOT_FOUND');
          if (!await db.getModelByProviderModel(nextPid, nextMid)) {
            throw badRequest('The primary model is not configured for the selected provider.', 'DEFAULT_MODEL_NOT_FOUND');
          }
          await scope.set('default_provider_id', nextPid);
          await scope.set('default_model_id', nextMid);
        } else {
          throw badRequest('Select both a primary provider and a primary model, or clear both.', 'VALIDATION_ERROR');
        }
      }
      res.json(await getSettingsPublic(req));
    }),
  );

  app.post(
    '/api/settings/cache/clear',
    ah(async (_req, res) => {
      await db.clearCache();
      res.json({ ok: true, cacheEntries: (await db.getCacheStats()).entries });
    }),
  );

  // ---------------------------------------------------------------------------
  // Usage dashboard
  // ---------------------------------------------------------------------------

  app.get(
    '/api/usage/dashboard',
    ah(async (req, res) => {
      // tzOffset = JavaScript Date#getTimezoneOffset() (minutes UTC-minus-local).
      const tzOffset = Number.isFinite(Number(req.query.tzOffset)) ? clampNumber(req.query.tzOffset, -840, 840, 0) : 0;
      res.json(await db.getUsageDashboard(tzOffset));
    }),
  );

  // ---------------------------------------------------------------------------
  // Reverse-engineering lab
  // ---------------------------------------------------------------------------

  app.get(
    '/api/re/tools',
    ah(async (_req, res) => {
      res.json({ tools: await getReToolsStatus() });
    }),
  );

  app.post(
    '/api/re/inspect',
    ah(async (req, res) => {
      const body = req.body || {};
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const relInput = typeof body.path === 'string' ? body.path.trim() : '';
      if (!relInput) throw badRequest('path is required (a file inside the workspace, e.g. "re-uploads/app.apk").', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const inspection = await analyzer.inspectFile(p.abs);
      res.json({ ok: true, inspection, markdown: buildInspectionMarkdown(inspection), workspaceDir, path: p.rel });
    }),
  );

  app.post(
    '/api/re/scan',
    ah(async (req, res) => {
      const body = req.body || {};
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const relInput = typeof body.path === 'string' ? body.path.trim() : '';
      if (!relInput) throw badRequest('path is required (a file inside the workspace, e.g. "re-uploads/app.apk").', 'VALIDATION_ERROR');
      let p;
      try {
        p = resolveWorkspacePath(workspaceDir, relInput);
      } catch (err) {
        throw badRequest((err as Error).message, 'PATH_TRAVERSAL', 'مسار غير صالح.');
      }
      if (!p.exists || !fs.statSync(p.abs).isFile()) throw notFound('File not found in workspace.', 'FILE_NOT_FOUND');
      const report = await analyzer.scanFile(p.abs);
      report.workspacePath = p.rel;
      report.markdown = buildReportMarkdown(report);
      const saved = saveReReport(workspaceDir, report);
      res.json({ ok: true, report, markdown: report.markdown, reportBase: saved.base, reportPaths: saved.paths, workspaceDir });
    }),
  );

  app.post(
    '/api/re/scan-upload',
    uploadRe.single('file'),
    ah(async (req, res) => {
      const file = (req as any).file as Express.Multer.File | undefined;
      const cleanup = () => {
        if (file?.path) {
          try {
            fs.rmSync(file.path, { force: true });
          } catch {
            /* ignore */
          }
        }
      };
      try {
        if (!file) throw badRequest('No file uploaded (multipart field name must be "file").', 'FILE_REQUIRED', 'لم يتم رفع أي ملف.');
        const sessionId = typeof req.body?.sessionId === 'string' && req.body.sessionId ? req.body.sessionId : undefined;
        const workspaceDir = await resolveReWorkspace(sessionId);
        const original = file.originalname || 'upload.apk';
        const ext = path.extname(original).toLowerCase();
        if (!RE_UPLOAD_EXTS.has(ext)) {
          throw badRequest(
            `Unsupported file type "${ext || 'unknown'}". Supported: ${[...RE_UPLOAD_EXTS].join(', ')}`,
            'UNSUPPORTED_FILE_TYPE',
            'نوع الملف غير مدعوم. الأنواع المدعومة: APK, XAPK, APKS, APKM, JAR, AAR, IPA, ZIP, DEX.',
          );
        }
        const uploadsDir = path.join(workspaceDir, 're-uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });
        const baseName = safeFileName(original, `upload${ext}`);
        const stem = baseName.toLowerCase().endsWith(ext) ? baseName.slice(0, -ext.length) || 'upload' : baseName;
        let target = path.join(uploadsDir, `${stem}${ext}`);
        let i = 2;
        while (fs.existsSync(target) && i < 1000) target = path.join(uploadsDir, `${stem}-${i++}${ext}`);
        try {
          fs.renameSync(file.path, target);
        } catch {
          fs.copyFileSync(file.path, target);
          cleanup();
        }
        const uploadedRel = `re-uploads/${path.basename(target)}`;
        let report: ReScanReport;
        try {
          report = await analyzer.scanFile(target);
        } catch (err) {
          throw badRequest(`Could not analyze the uploaded file: ${(err as Error).message}`, 'RE_SCAN_FAILED', 'تعذّر تحليل الملف المرفوع.');
        }
        report.workspacePath = uploadedRel;
        report.markdown = buildReportMarkdown(report);
        const saved = saveReReport(workspaceDir, report);
        res.status(201).json({
          ok: true,
          uploadedPath: uploadedRel,
          workspaceDir,
          report,
          markdown: report.markdown,
          reportBase: saved.base,
          reportPaths: saved.paths,
        });
      } finally {
        cleanup();
      }
    }),
  );

  app.get(
    '/api/re/reports',
    ah(async (req, res) => {
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      res.json({ reports: listReReports(workspaceDir), workspaceDir });
    }),
  );

  app.get(
    '/api/re/reports/:base',
    ah(async (req, res) => {
      const base = req.params.base;
      if (!isSafeBaseName(base)) throw badRequest('Invalid report name.', 'VALIDATION_ERROR');
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const jsonPath = path.join(workspaceDir, 're-reports', `${base}.json`);
      if (!fs.existsSync(jsonPath)) throw notFound('Report not found.', 'REPORT_NOT_FOUND', 'التقرير غير موجود.');
      let report: ReScanReport;
      try {
        report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        throw badRequest('The report file is unreadable or corrupt.', 'REPORT_CORRUPT');
      }
      const mdPath = path.join(workspaceDir, 're-reports', `${base}.md`);
      const markdown = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : buildReportMarkdown(report);
      res.json({ ok: true, base, report, markdown, workspaceDir });
    }),
  );

  app.delete(
    '/api/re/reports/:base',
    ah(async (req, res) => {
      const base = req.params.base;
      if (!isSafeBaseName(base)) throw badRequest('Invalid report name.', 'VALIDATION_ERROR');
      const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId ? req.query.sessionId : undefined;
      const workspaceDir = await resolveReWorkspace(sessionId);
      const jsonPath = path.join(workspaceDir, 're-reports', `${base}.json`);
      const mdPath = path.join(workspaceDir, 're-reports', `${base}.md`);
      if (!fs.existsSync(jsonPath) && !fs.existsSync(mdPath)) throw notFound('Report not found.', 'REPORT_NOT_FOUND');
      fs.rmSync(jsonPath, { force: true });
      fs.rmSync(mdPath, { force: true });
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------------------
  // Unknown API routes, static frontend, error handler
  // ---------------------------------------------------------------------------

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API endpoint not found.' } });
  });

  // Android verifies the Trusted Web Activity against this exact path, without
  // credentials and without following a redirect. express.static ignores
  // dot-directories by default, so it is served explicitly here.
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(
      JSON.stringify([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'com.aiagentstudio.twa',
            sha256_cert_fingerprints: [
              '06:09:0B:34:73:A1:D9:45:66:14:21:30:1D:2E:C2:B6:EC:45:74:2F:CE:6D:DA:46:D2:28:93:4C:ED:55:8D:91',
            ],
          },
        },
      ]),
    );
  });

  if (fs.existsSync(config.distDir)) {
    // Serve the pre-compressed sibling when the client accepts gzip. On a phone
    // this is the difference between ~1 MB and ~350 KB of blocking assets.
    const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt']);
    const MIME: Record<string, string> = {
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json',
      '.txt': 'text/plain; charset=utf-8',
    };
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const ext = path.extname(req.path).toLowerCase();
      if (!COMPRESSIBLE.has(ext)) return next();
      if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
      const rel = decodeURIComponent(req.path.replace(/^\/+/, ''));
      if (!rel || rel.includes('..')) return next();
      const plain = path.join(config.distDir, rel);
      if (!plain.startsWith(config.distDir)) return next();
      const gz = `${plain}.gz`;
      if (!fs.existsSync(gz)) return next();
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
      res.setHeader('Vary', 'Accept-Encoding');
      const normalized = plain.replace(/\\/g, '/');
      if (normalized.endsWith('/index.html') || normalized.endsWith('/sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (normalized.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      res.sendFile(gz);
    });
    app.use(
      express.static(config.distDir, {
        index: false,
        maxAge: '1h',
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.endsWith('/sw.js') || normalized.endsWith('/manifest.webmanifest') || normalized.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (normalized.includes('/assets/')) {
            // Vite hashes every filename under /assets/, so it is safe to cache forever.
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexFile = path.join(config.distDir, 'index.html');
      if (!fs.existsSync(indexFile)) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexFile);
    });
  }

  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      res.status(status).json({
        error: {
          code: err.code || 'UPLOAD_ERROR',
          message:
            err.code === 'LIMIT_FILE_SIZE'
              ? 'The uploaded file is too large.'
              : `Upload error: ${err.message}`,
          messageAr: err.code === 'LIMIT_FILE_SIZE' ? 'الملف المرفوع كبير جداً.' : 'خطأ في رفع الملف.',
        },
      });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.', messageAr: 'حجم الطلب كبير جداً.' } });
      return;
    }
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.', messageAr: 'صيغة JSON في الطلب غير صالحة.' } });
      return;
    }
    const { status, body } = errorResponseBody(err);
    if (status >= 500) {
      // Internal details stay in the server log; never include request bodies or keys.
      logEvent('error', 'api', err);
      admin.log('error', {
        userId: req.auth?.userId ?? null,
        detail: `${req.method} ${req.path}: ${(err as Error)?.message || String(err)}`,
        meta: { status },
      });
    }
    res.status(status).json(body);
  });

  return { config, db, vault, bus, providers, skills, analyzer, tools, runner, games, app };
}
