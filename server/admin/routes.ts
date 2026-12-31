import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { AdminLimits, AdminService } from './service';
import { isSecureRequest } from '../privacy';
import type { StudioDB, UserRow } from '../db';
import { hashPassword } from '../accounts';
import type { TerminalService } from '../terminal/service';
import type { AgentRunner } from '../agent/runner';
import type { BackupService } from '../backup/service';
import { UsageCapService } from '../usage/caps';
import type { ProviderService } from '../providers/service';
import type { FreeProviderConfig } from '../config';
import {
  STUDIO_FREE_ENABLED_SETTING,
  studioFreeDay,
  studioFreeLimits,
  studioFreeStatus,
} from '../studioFree';

/**
 * Admin routes.
 *
 * Mounted above the studio's account wall on purpose: this surface has its own
 * sign-in, its own cookie and its own gate. Nothing under /api/admin is
 * reachable with an ordinary account session - the gate resolves the admin
 * cookie and then re-checks that the account still owns the studio, so revoking
 * ownership revokes the panel.
 */

export interface AdminDeps {
  admin: AdminService;
  db: StudioDB;
  terminal: TerminalService;
  runner: AgentRunner;
  distDir: string;
  dataDir: string;
  appVersion: string;
  /** Present when the host wired backups; the panel offers them only then. */
  backup?: BackupService;
  /** Reads the caps that actually apply to an account (own numbers, or the default). */
  caps?: UsageCapService;
  /** Installs a provider on an account from the panel. */
  providers?: ProviderService;
  /** The studio's own zero-key option; its key stays in the environment. */
  freeProvider?: FreeProviderConfig;
}

interface AdminRequest extends Request {
  adminUser?: UserRow;
}

const LOGIN_MAX_FAILURES = 6;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

function pageFile(deps: AdminDeps, name: string): string | null {
  const candidates = [path.join(deps.distDir, 'admin', name), path.join(process.cwd(), 'public', 'admin', name)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function mountAdminRoutes(app: Express, deps: AdminDeps): void {
  const { admin, db, terminal, runner } = deps;
  const failures = new Map<string, { count: number; resetAt: number }>();

  const gate = async (req: AdminRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user = await admin.resolve(req);
      if (!user) {
        // The owner's ordinary app session is an admin session. He signs in
        // once, in the app, and the panel is his - there is no second secret to
        // create or remember. Ownership is read from the account row on every
        // request, so losing it loses the panel too.
        const owner = await admin.appAccount(req);
        if (owner && await admin.isAdminUser(owner)) {
          req.adminUser = owner;
          next();
          return;
        }
        // A signed-in non-admin gets a refusal, not a sign-in form: the server
        // is saying no, not offering a different door.
        const account = owner;
        if (account) {
          res.status(403).json({
            error: {
              code: 'ADMIN_FORBIDDEN',
              message: 'This area belongs to the studio owner.',
              messageAr: 'اللوحة دي للمالك بس. حسابك مش حساب إدارة.',
            },
          });
          return;
        }
        res.status(401).json({
          error: {
            code: 'ADMIN_AUTH_REQUIRED',
            message: 'Sign in with the owner account.',
            messageAr: 'سجّل الدخول بحساب المالك.',
          },
        });
        return;
      }
      req.adminUser = user;
      next();
    } catch (err) {
      next(err);
    }
  };

  /** Mutations need the custom header too: a cross-site form cannot set it. */
  const mutationGuard = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (String(req.headers['x-admin-request'] || '') !== '1') {
      res.status(400).json({
        error: { code: 'ADMIN_BAD_REQUEST', message: 'Missing the admin request header.', messageAr: 'الطلب ناقص ترويسة الإدارة.' },
      });
      return;
    }
    const origin = String(req.headers.origin || '');
    if (origin) {
      try {
        const host = new URL(origin).host;
        const self = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        if (host && self && host !== self) {
          res.status(403).json({
            error: { code: 'ADMIN_CROSS_ORIGIN', message: 'Cross-origin admin request refused.', messageAr: 'طلب إدارة من أصل تاني اترفض.' },
          });
          return;
        }
      } catch {
        res.status(403).json({ error: { code: 'ADMIN_CROSS_ORIGIN', message: 'Bad origin.', messageAr: 'أصل الطلب غير صالح.' } });
        return;
      }
    }
    next();
  };

  const router = express.Router();
  router.use(mutationGuard);

  // ---- Session ------------------------------------------------------------

  router.post('/session', async (req: Request, res: Response) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const bucket = failures.get(ip);
    if (bucket && bucket.resetAt > now && bucket.count >= LOGIN_MAX_FAILURES) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: { code: 'ADMIN_TOO_MANY_ATTEMPTS', message: 'Too many attempts. Wait a few minutes.', messageAr: 'محاولات كتير. استنى دقايق وحاول تاني.' },
      });
      return;
    }
    const result = await admin.login(String(req.body?.email || ''), String(req.body?.password || ''));
    if ('error' in result) {
      failures.set(ip, bucket && bucket.resetAt > now ? { ...bucket, count: bucket.count + 1 } : { count: 1, resetAt: now + LOGIN_WINDOW_MS });
      admin.log('signin_failed', { detail: `admin sign-in failed for ${String(req.body?.email || '').slice(0, 120)}`, meta: { surface: 'admin', reason: result.error } });
      res.status(401).json({
        error: {
          code: result.error === 'not_admin' ? 'ADMIN_FORBIDDEN' : 'ADMIN_BAD_CREDENTIALS',
          message: result.error === 'not_admin' ? 'That account is not the studio owner.' : 'Wrong email or password.',
          messageAr: result.error === 'not_admin' ? 'الحساب ده مش حساب المالك.' : 'البريد أو كلمة المرور غلط.',
        },
      });
      return;
    }
    failures.delete(ip);
    admin.setCookie(res, result.token, isSecureRequest(req));
    admin.log('signin', { userId: result.user.id, actorId: result.user.id, detail: 'admin sign-in', meta: { surface: 'admin' } });
    res.json({ user: { id: result.user.id, email: result.user.email, name: result.user.name } });
  });

  router.get('/session', gate, (req: AdminRequest, res: Response) => {
    const user = req.adminUser!;
    res.json({ user: { id: user.id, email: user.email, name: user.name }, version: deps.appVersion });
  });

  router.delete('/session', gate, async (req: AdminRequest, res: Response) => {
    await admin.logout(req);
    res.setHeader('Set-Cookie', admin.clearCookie(isSecureRequest(req)));
    res.json({ ok: true });
  });

  // ---- Overview -----------------------------------------------------------

  router.get('/overview', gate, async (_req: AdminRequest, res: Response) => {
    const todayStart = Date.now() - 86_400_000;
    const weekStart = Date.now() - 7 * 86_400_000;
    const all = await db.summarize();
    const today = await db.summarize('WHERE created_at >= ?', [todayStart]);
    const week = await db.summarize('WHERE created_at >= ?', [weekStart]);

    const counts = async (sql: string, params: any[] = []): Promise<number> => {
      const row = (await db.sql.prepare(sql).get(...params)) as any;
      return Number(row?.n || 0);
    };

    const users = await admin.userStats();
    const activeToday = users.filter((u) => u.lastSeen && u.lastSeen >= todayStart).length;
    const terminals = terminal.list();
    const runs = runner.activeRuns();

    let dataBytes = 0;
    for (const user of users) dataBytes += user.bytes;

    res.json({
      users: users.length,
      activeToday,
      chats: await counts('SELECT COUNT(*) AS n FROM sessions'),
      messages: await counts('SELECT COUNT(*) AS n FROM messages'),
      providers: await counts('SELECT COUNT(*) AS n FROM providers'),
      models: await counts('SELECT COUNT(*) AS n FROM models'),
      openTerminals: terminals.length,
      activeRuns: runs.length,
      tokensToday: today.totalTokens,
      costToday: today.cost,
      tokensWeek: week.totalTokens,
      costWeek: week.cost,
      tokensAll: all.totalTokens,
      costAll: all.cost,
      requestsToday: today.requests,
      dataBytes,
      dataDir: deps.dataDir,
      store: db.storeLabel,
      version: deps.appVersion,
      node: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      memory: { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed },
    });
  });

  // ---- Users --------------------------------------------------------------

  /**
   * Create an account. With public signup closed, this is how the owner adds a
   * person: the admin panel is the only place that can mint an account.
   */
  router.post('/users', gate, async (req: AdminRequest, res: Response) => {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase().slice(0, 200);
    const password = String(body.password || '');
    const name = String(body.name || '').trim().slice(0, 60);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      res.status(400).json({ error: { code: 'INVALID_EMAIL', message: 'Enter a valid email address.', messageAr: 'أدخل بريداً إلكترونياً صالحاً.' } });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'Use at least 8 characters.', messageAr: 'استخدم 8 أحرف على الأقل.' } });
      return;
    }
    if (await deps.db.getUserByEmail(email)) {
      res.status(409).json({ error: { code: 'EMAIL_TAKEN', message: 'That email is already registered.', messageAr: 'هذا البريد مسجل بالفعل.' } });
      return;
    }
    const user = await deps.db.createUser({
      email,
      name: name || email.split('@')[0],
      passwordHash: hashPassword(password),
    });
    res.status(201).json({ ok: true, user: { id: user.id, email: user.email, name: user.name, isOwner: !!user.is_owner } });
  });

  /**
   * Set a new password for an account. It works for the owner's own account too,
   * which is the way back in when a password is lost. Every session of that
   * account is dropped: a reset that left old sessions alive is not a reset.
   */
  router.post('/users/:id/password', gate, async (req: AdminRequest, res: Response) => {
    const userId = String(req.params.id || '');
    const user = await deps.db.getUserById(userId);
    if (!user) {
      res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', messageAr: 'الحساب مش موجود.' } });
      return;
    }
    const password = String(req.body?.password || '');
    if (password.length < 8) {
      res.status(400).json({ error: { code: 'WEAK_PASSWORD', message: 'Use at least 8 characters.', messageAr: 'استخدم 8 أحرف على الأقل.' } });
      return;
    }
    await deps.db.setUserPassword(user.id, hashPassword(password));
    await deps.db.deleteAuthSessionsForUser(user.id);
    admin.log('admin', {
      userId: user.id,
      actorId: req.adminUser!.id,
      detail: `password reset for ${user.email}`,
      meta: { sessionsDropped: true },
    });
    res.json({ ok: true, user: { id: user.id, email: user.email } });
  });

  /**
   * Install a provider on one account. This is how the owner sets up somebody
   * else - a person who has the account but not the provider - without ever
   * holding their password. The row belongs to the named account from the start
   * and the key is encrypted with the same vault a user-created provider uses,
   * so nothing about it is special except who typed it in.
   */
  router.post('/users/:id/provider', gate, async (req: AdminRequest, res: Response) => {
    const userId = String(req.params.id || '');
    const user = await deps.db.getUserById(userId);
    if (!user) {
      res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', messageAr: 'الحساب مش موجود.' } });
      return;
    }
    if (!deps.providers) {
      res.status(503).json({ error: { code: 'PROVIDERS_UNAVAILABLE', message: 'Providers are not wired on this host.', messageAr: 'تركيب المزوّدين مش متاح هنا.' } });
      return;
    }
    const body = req.body || {};
    const name = String(body.name || '').trim().slice(0, 80);
    const baseUrl = String(body.baseUrl || '').trim().slice(0, 500);
    const protocol = String(body.protocol || 'openai').trim() as 'openai' | 'openai-responses' | 'anthropic' | 'gemini';
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const modelId = String(body.modelId || '').trim().slice(0, 200);
    if (!name) {
      res.status(400).json({ error: { code: 'NAME_REQUIRED', message: 'Provider name is required.', messageAr: 'اسم المزوّد مطلوب.' } });
      return;
    }
    if (!/^https?:\/\/[^\s]+$/i.test(baseUrl)) {
      res.status(400).json({ error: { code: 'BAD_BASE_URL', message: 'Base URL must start with http:// or https://', messageAr: 'رابط القاعدة لازم يبدأ بـ http:// أو https://' } });
      return;
    }
    if (!['openai', 'openai-responses', 'anthropic', 'gemini'].includes(protocol)) {
      res.status(400).json({ error: { code: 'UNSUPPORTED_PROTOCOL', message: 'Unsupported protocol type.', messageAr: 'نوع البروتوكول غير مدعوم.' } });
      return;
    }
    try {
      // ownerId is the account in the URL and nothing else: this route cannot
      // write to another account's rows even if a caller sends a different id.
      const provider = await deps.providers.createProvider({ ownerId: user.id, name, baseUrl, protocol, apiKey });
      let model = null;
      if (modelId) model = await deps.providers.addManualModel(provider.id, modelId, undefined, null);
      admin.log('admin', {
        userId: user.id,
        actorId: req.adminUser!.id,
        detail: `provider "${name}" installed on ${user.email}`,
        meta: { providerId: provider.id, protocol, hasKey: !!apiKey, modelId: modelId || null },
      });
      res.status(201).json({ ok: true, provider, model });
    } catch (err) {
      const code = (err as { code?: string }).code || 'PROVIDER_INSTALL_FAILED';
      const message = err instanceof Error ? err.message : 'Could not install the provider.';
      res.status(400).json({ error: { code, message, messageAr: 'مقدرتش أركّب المزوّد. راجع البيانات.' } });
    }
  });

  router.get('/users', gate, async (_req: AdminRequest, res: Response) => {
    const users = await admin.userStats();
    const usageCapDefaults = await admin.usageCapDefaults();
    const caps = deps.caps;
    const withCaps = [];
    for (const user of users) {
      if (!caps) {
        withCaps.push({ ...user, cap: null, capUsed: null, capped: false });
        continue;
      }
      const cap = await caps.limitsFor(user.id);
      const capUsed = await caps.usedToday(user.id);
      withCaps.push({
        ...user,
        cap,
        capUsed,
        capped:
          (cap.tokensPerDay > 0 && capUsed.tokens >= cap.tokensPerDay) ||
          (cap.costPerDayUsd > 0 && capUsed.cost >= cap.costPerDayUsd),
      });
    }
    res.json({ users: withCaps, usageCapDefaults });
  });

  // ---- Usage caps: the deployment default ---------------------------------

  // Registration: whether a stranger may create an account on the public page.
  // Owner-only like every other admin route; the value lives in the database.
  router.get('/registration', gate, async (_req: AdminRequest, res: Response) => {
    const mode = (await db.getSetting('registration_mode')) === 'closed' ? 'closed' : 'open';
    res.json({ mode });
  });

  router.put('/registration', gate, async (req: AdminRequest, res: Response) => {
    const mode = req.body?.mode === 'closed' ? 'closed' : 'open';
    await db.setSetting('registration_mode', mode);
    res.json({ mode });
  });

  // ---- Studio free provider: the server's own key, offered with no key ------
  //
  // The switch lives in the database, like registration, and is off until the
  // owner turns it on. The key lives in the environment: this surface reports
  // whether one is configured, never the key itself.
  router.get('/free-provider', gate, async (_req: AdminRequest, res: Response) => {
    const status = await studioFreeStatus(db, { freeProvider: deps.freeProvider });
    const limits = studioFreeLimits({ freeProvider: deps.freeProvider });
    const day = studioFreeDay();
    res.json({
      configured: status.configured,
      enabled: status.enabled,
      available: status.available,
      name: deps.freeProvider?.name || '',
      models: deps.freeProvider?.models || [],
      perAccountDaily: limits.perAccountDaily,
      serverDaily: limits.serverDaily,
      usedToday: await db.getStudioFreeDayTotal(day),
      day,
    });
  });

  router.put('/free-provider', gate, async (req: AdminRequest, res: Response) => {
    const raw = req.body?.enabled;
    const enabled = raw === true || raw === 1 || raw === '1' || raw === 'true';
    const status = await studioFreeStatus(db, { freeProvider: deps.freeProvider });
    if (enabled && !status.configured) {
      res.status(400).json({
        error: {
          code: 'FREE_PROVIDER_NO_KEY',
          message: 'No free provider key is configured on this server. Set the environment key first.',
          messageAr: 'مفيش مفتاح مزوّد مجاني متظبط على السيرفر. ظبط متغير البيئة الأول.',
        },
      });
      return;
    }
    await db.setSetting(STUDIO_FREE_ENABLED_SETTING, enabled ? '1' : '0');
    const next = await studioFreeStatus(db, { freeProvider: deps.freeProvider });
    res.json({ configured: next.configured, enabled: next.enabled, available: next.available });
  });

  router.get('/usage-caps', gate, async (_req: AdminRequest, res: Response) => {
    res.json({ defaults: await admin.usageCapDefaults() });
  });

  router.put('/usage-caps', gate, async (req: AdminRequest, res: Response) => {
    const body = req.body || {};
    const defaults = await admin.setUsageCapDefaults(
      { tokensPerDay: body.tokensPerDay, costPerDayUsd: body.costPerDayUsd },
      req.adminUser!.id,
    );
    res.json({ defaults });
  });

  router.post('/users/:id/signout', gate, async (req: AdminRequest, res: Response) => {
    const target = String(req.params.id || '');
    const user = await db.getUserById(target);
    if (!user) {
      res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', messageAr: 'الحساب مش موجود.' } });
      return;
    }
    const revoked = await admin.revokeSessions(target);
    admin.log('admin', {
      userId: target,
      actorId: req.adminUser!.id,
      detail: `sessions revoked for ${user.email} (${revoked} device session(s))`,
    });
    res.json({ ok: true, revoked });
  });

  /** Remove an account and everything it owns. An admin account is never removed here. */
  router.delete('/users/:id', gate, async (req: AdminRequest, res: Response) => {
    const userId = String(req.params.id || '');
    const target = await db.getUserById(userId);
    if (!target) {
      res.status(404).json({ error: { code: 'USER_NOT_FOUND', message: 'No such account.', messageAr: 'الحساب غير موجود.' } });
      return;
    }
    // The allowlist decides who is an admin, not the column: an account that can
    // open this panel can never be deleted from inside it.
    // Two answers, one rule: the allowlist decides who is an admin, and the
    // column is kept as a second lock so an old owner row can never be deleted
    // out from under the panel.
    if (target.is_owner || (await admin.isAdminUser(target))) {
      res.status(400).json({ error: { code: 'OWNER_PROTECTED', message: 'An admin account cannot be deleted.', messageAr: 'حساب الإدارة مايتحذفش.' } });
      return;
    }
    const removed = await db.deleteUser(userId);
    admin.log('admin', {
      userId,
      actorId: req.adminUser!.id,
      detail: `account deleted: ${target.email}`,
      meta: { removed },
    });
    res.json({ ok: removed });
  });

  // ---- Usage and cost -----------------------------------------------------

  router.get('/usage', gate, async (req: AdminRequest, res: Response) => {
    const days = Number(req.query.days || 14);
    res.json(await admin.usage(Number.isFinite(days) ? days : 14));
  });

  // ---- Sessions and terminals --------------------------------------------

  router.get('/sessions', gate, async (_req: AdminRequest, res: Response) => {
    const emails = new Map<string, string>();
    for (const user of await db.listUsers()) emails.set(user.id, user.email);
    const terminals = terminal.list().map((info) => ({
      key: info.key,
      userId: info.ownerId,
      email: info.ownerId ? emails.get(info.ownerId) || info.ownerId : 'shared',
      sessionId: info.sessionId,
      cwd: info.cwd,
      alive: info.alive,
      startedAt: info.startedAt,
      lastActivity: info.lastActivity,
    }));
    const runs: any[] = [];
    for (const run of runner.activeRuns()) {
      const session = await db.getSession(run.sessionId);
      runs.push({
        sessionId: run.sessionId,
        runId: run.runId,
        startedAt: run.startedAt,
        title: session?.title || run.sessionId,
        userId: session?.ownerId || null,
        email: session?.ownerId ? emails.get(session.ownerId) || session.ownerId : 'shared',
      });
    }
    res.json({ terminals, runs });
  });

  router.post('/sessions/terminal/kill', gate, async (req: AdminRequest, res: Response) => {
    const key = String(req.body?.key || '');
    const info = terminal.info(key);
    if (!info) {
      res.status(404).json({ error: { code: 'TERMINAL_NOT_FOUND', message: 'That terminal is not open.', messageAr: 'الطرفية دي مش مفتوحة.' } });
      return;
    }
    terminal.close(key);
    const gone = !terminal.info(key);
    admin.log('admin', {
      userId: info.ownerId,
      actorId: req.adminUser!.id,
      detail: `terminal killed: ${key}`,
      meta: { stopped: gone },
    });
    res.json({ ok: gone, key });
  });

  router.post('/sessions/run/stop', gate, async (req: AdminRequest, res: Response) => {
    const sessionId = String(req.body?.sessionId || '');
    const session = await db.getSession(sessionId);
    if (!session) {
      res.status(404).json({ error: { code: 'SESSION_NOT_FOUND', message: 'Chat not found.', messageAr: 'المحادثة مش موجودة.' } });
      return;
    }
    const stopped = runner.stop(sessionId);
    admin.log('admin', {
      userId: session.ownerId || null,
      actorId: req.adminUser!.id,
      detail: `agent run stopped in ${session.title || sessionId}`,
      meta: { stopped },
    });
    res.json({ ok: stopped });
  });

  // ---- Backups ------------------------------------------------------------

  router.get('/backups', gate, async (_req: AdminRequest, res: Response) => {
    res.json({ backups: deps.backup ? deps.backup.list() : [], enabled: !!deps.backup });
  });

  router.post('/backups', gate, async (req: AdminRequest, res: Response) => {
    if (!deps.backup) {
      res.status(501).json({ error: { code: 'BACKUP_UNAVAILABLE', message: 'Backups are not enabled here.', messageAr: 'النسخ الاحتياطي مش مفعّل هنا.' } });
      return;
    }
    const info = await deps.backup.snapshot();
    admin.log('admin', { userId: req.adminUser!.id, actorId: req.adminUser!.id, detail: `backup taken: ${info.file}`, meta: { rows: info.rows, bytes: info.bytes } });
    res.status(201).json({ ok: true, backup: info });
  });

  // ---- Limits -------------------------------------------------------------

  router.get('/limits', gate, async (_req: AdminRequest, res: Response) => {
    const users = await db.listUsers();
    const out = [];
    for (const user of users) {
      out.push({
        id: user.id,
        email: user.email,
        name: user.name,
        isOwner: await admin.isAdminUser(user),
        limits: await admin.limitsFor(user.id),
      });
    }
    res.json({ users: out, defaults: await admin.usageCapDefaults() });
  });

  router.put('/limits/:userId', gate, async (req: AdminRequest, res: Response) => {
    const userId = String(req.params.userId || '');
    const user = await db.getUserById(userId);
    if (!user) {
      res.status(404).json({ error: { code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.', messageAr: 'الحساب مش موجود.' } });
      return;
    }
    const body = req.body || {};
    const patch: Partial<AdminLimits> = {};
    if (body.cpuMsPerDay !== undefined) patch.cpuMsPerDay = Number(body.cpuMsPerDay);
    if (body.memoryMb !== undefined) patch.memoryMb = Number(body.memoryMb);
    if (body.diskMb !== undefined) patch.diskMb = Number(body.diskMb);
    if (body.requestsPerDay !== undefined) patch.requestsPerDay = Number(body.requestsPerDay);
    if (body.terminalAllowed !== undefined) patch.terminalAllowed = !!body.terminalAllowed;
    // A cap is a number, 0 for "no cap", or null for "follow the default".
    if (body.tokensPerDay !== undefined) {
      patch.tokensPerDay = body.tokensPerDay === null || body.tokensPerDay === '' ? null : Number(body.tokensPerDay);
    }
    if (body.costPerDayUsd !== undefined) {
      patch.costPerDayUsd = body.costPerDayUsd === null || body.costPerDayUsd === '' ? null : Number(body.costPerDayUsd);
    }
    const limits = await admin.setLimits(userId, patch, req.adminUser!.id);
    const cap = deps.caps ? await deps.caps.limitsFor(userId) : null;
    const capUsed = deps.caps ? await deps.caps.usedToday(userId) : null;
    res.json({ limits, cap, capUsed });
  });

  // ---- Logs ---------------------------------------------------------------

  router.get('/logs', gate, async (req: AdminRequest, res: Response) => {
    const logs = await admin.logs({
      kind: req.query.kind ? String(req.query.kind) : undefined,
      userId: req.query.userId ? String(req.query.userId) : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
      limit: Number(req.query.limit || 200),
    });
    res.json({ logs, kinds: await admin.logKinds() });
  });

  app.use('/api/admin', router);

  // ---- Pages --------------------------------------------------------------

  const sendPage = (res: Response, name: string, status = 200): void => {
    const file = pageFile(deps, name);
    if (!file) {
      res.status(status).type('text/plain').send('Admin panel assets are missing from this build.');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).type('text/html').sendFile(file);
  };

  const page = async (req: AdminRequest, res: Response): Promise<void> => {
    const adminUser = await admin.resolve(req);
    if (adminUser) {
      sendPage(res, 'app.html');
      return;
    }
    // The owner's app session opens the panel too, the same way it opens the API.
    const account = await admin.appAccount(req);
    if (account && await admin.isAdminUser(account)) {
      sendPage(res, 'app.html');
      return;
    }
    if (account) {
      sendPage(res, 'denied.html', 403);
      return;
    }
    sendPage(res, 'login.html');
  };

  // The entry path, kept separate on purpose: a device already signed into the
  // studio with an ordinary account can still reach the admin sign-in instead of
  // having to sign out of the app first. It carries no data - only the form.
  app.get('/admin/login', (_req, res) => {
    sendPage(res, 'login.html');
  });
  app.get('/admin', (req, res, next) => {
    void page(req as AdminRequest, res).catch(next);
  });
  app.get('/admin/*', (req, res, next) => {
    if (req.path.includes('.')) return next();
    void page(req as AdminRequest, res).catch(next);
  });
}
