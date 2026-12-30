/**
 * Hosted agent browser.
 *
 * The free Render instance cannot hold Chromium (measured: 431 MB idle for the
 * browser alone against a 512 MB cap), so the agent's screen runs somewhere
 * else and this service drives it over CDP. The provider is a config value, not
 * a hardcoded vendor: Steel by default, Browserbase still supported, and a
 * self-hosted CDP endpoint later would be a third branch here rather than a
 * rewrite of the routes or the UI.
 *
 * Nothing runs until the provider's key exists. With no key every call answers
 * `{ enabled: false, reason: 'not_configured' }` instead of throwing, so the UI
 * can show one calm line rather than a broken panel.
 */

export interface ScreenConfig {
  provider: 'steel' | 'hyperbrowser' | 'browserbase';
  apiKey: string;
  projectId: string;
  /** Our own cap, shorter than the provider's, so a session never sits to the limit. */
  maxSessionMs: number;
  /** Steel free plan allows 10 concurrent; we keep a smaller working set. */
  maxConcurrent: number;
  /** Grace period after the last viewer leaves, so a refresh does not kill it. */
  idleGraceMs: number;
}

export interface ScreenSession {
  id: string;
  agentId: string;
  ownerId: string;
  provider: string;
  cdpUrl: string;
  liveUrl: string | null;
  startedAt: number;
  expiresAt: number;
  lastViewerAt: number;
  viewers: number;
  status: 'live' | 'expired' | 'closed';
}

export interface ScreenStatus {
  enabled: boolean;
  reason?: string;
  provider: string;
  active: number;
  maxConcurrent: number;
  maxSessionMinutes: number;
}

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function screenConfig(): ScreenConfig {
  const raw = (process.env.SCREEN_BROWSER_PROVIDER || '').trim().toLowerCase();
  // Default order: Steel first, Hyperbrowser as the backup, Browserbase last.
  let provider: 'steel' | 'hyperbrowser' | 'browserbase';
  if (raw === 'hyperbrowser') provider = 'hyperbrowser';
  else if (raw === 'browserbase') provider = 'browserbase';
  else if (raw === 'steel') provider = 'steel';
  else if ((process.env.STEEL_API_KEY || '').trim()) provider = 'steel';
  else if ((process.env.HYPERBROWSER_API_KEY || '').trim()) provider = 'hyperbrowser';
  else provider = 'steel';
  const keyEnv =
    provider === 'steel' ? process.env.STEEL_API_KEY : provider === 'hyperbrowser' ? process.env.HYPERBROWSER_API_KEY : process.env.BROWSERBASE_API_KEY;
  const apiKey = keyEnv || '';
  return {
    provider,
    apiKey: apiKey.trim(),
    projectId: (process.env.BROWSERBASE_PROJECT_ID || '').trim(),
    maxSessionMs: envInt('SCREEN_MAX_SESSION_MINUTES', 12) * 60_000,
    maxConcurrent: envInt('SCREEN_MAX_CONCURRENT', 3),
    idleGraceMs: envInt('SCREEN_IDLE_GRACE_SECONDS', 60) * 1000,
  };
}

interface ProviderSession {
  id: string;
  cdpUrl: string;
  liveUrl: string | null;
}

async function steelCreate(cfg: ScreenConfig): Promise<ProviderSession> {
  const mod = (await import('steel-sdk')) as { default: new (opts: { apiKey: string }) => any };
  const client = new mod.default({ apiKey: cfg.apiKey });
  const session = await client.sessions.create();
  const cdpUrl = String(session?.websocketUrl ?? '');
  if (!cdpUrl) throw new Error('Steel returned no CDP url.');
  return {
    id: String(session?.id ?? ''),
    cdpUrl,
    liveUrl: typeof session?.sessionViewerUrl === 'string' ? session.sessionViewerUrl : null,
  };
}

async function steelRelease(cfg: ScreenConfig, id: string): Promise<void> {
  const mod = (await import('steel-sdk')) as { default: new (opts: { apiKey: string }) => any };
  const client = new mod.default({ apiKey: cfg.apiKey });
  await client.sessions.release(id);
}

async function hyperbrowserCreate(cfg: ScreenConfig): Promise<ProviderSession> {
  const res = await fetch('https://api.hyperbrowser.ai/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey },
    body: JSON.stringify({}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Browser provider refused the session (HTTP ${res.status}).`);
  const id = String(body.id ?? '');
  const cdpUrl = String(body.wsEndpoint ?? '');
  if (!id || !cdpUrl) throw new Error('Hyperbrowser returned no session.');
  return { id, cdpUrl, liveUrl: typeof body.liveUrl === 'string' ? body.liveUrl : null };
}

async function hyperbrowserRelease(cfg: ScreenConfig, id: string): Promise<void> {
  await fetch(`https://api.hyperbrowser.ai/api/session/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'x-api-key': cfg.apiKey },
  });
}

async function browserbaseCreate(cfg: ScreenConfig): Promise<ProviderSession> {
  const res = await fetch('https://api.browserbase.com/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-BB-API-Key': cfg.apiKey },
    body: JSON.stringify(cfg.projectId ? { projectId: cfg.projectId } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Browser provider refused the session (HTTP ${res.status}).`);
  const id = String(body.id ?? '');
  if (!id) throw new Error('Browser provider returned no session id.');
  return {
    id,
    cdpUrl: `wss://connect.browserbase.com?apiKey=${encodeURIComponent(cfg.apiKey)}&sessionId=${encodeURIComponent(id)}`,
    liveUrl: typeof body.sessionUrl === 'string' ? body.sessionUrl : null,
  };
}

async function browserbaseRelease(cfg: ScreenConfig, id: string): Promise<void> {
  await fetch(`https://api.browserbase.com/v1/sessions/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-BB-API-Key': cfg.apiKey },
    body: JSON.stringify({ status: 'REQUEST_RELEASE' }),
  });
}

export class ScreenService {
  private sessions = new Map<string, ScreenSession>();
  /** Told whether an agent is still working; see setBusyCheck. */
  private busy: ((agentId: string) => Promise<boolean>) | null = null;

  status(): ScreenStatus {
    const cfg = screenConfig();
    this.sweep();
    return {
      enabled: cfg.apiKey.length > 0,
      reason: cfg.apiKey.length > 0 ? undefined : 'not_configured',
      provider: cfg.provider,
      active: this.activeCount(),
      maxConcurrent: cfg.maxConcurrent,
      maxSessionMinutes: Math.round(cfg.maxSessionMs / 60_000),
    };
  }

  private activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.status === 'live') n++;
    return n;
  }

  private requireConfig(): ScreenConfig {
    const cfg = screenConfig();
    if (!cfg.apiKey) {
      const err = new Error('The agent screen is not configured yet.') as Error & { code?: string };
      err.code = 'SCREEN_NOT_CONFIGURED';
      throw err;
    }
    return cfg;
  }

  list(ownerId: string): ScreenSession[] {
    this.sweep();
    return [...this.sessions.values()].filter((s) => s.ownerId === ownerId);
  }

  get(agentId: string): ScreenSession | null {
    this.sweep();
    const s = this.sessions.get(agentId);
    return s && s.status === 'live' ? s : null;
  }

  /** Create the session for an agent on first viewer, never at boot. */
  async open(ownerId: string, agentId: string): Promise<ScreenSession> {
    const cfg = this.requireConfig();
    const existing = this.get(agentId);
    if (existing) return existing;
    if (this.activeCount() >= cfg.maxConcurrent) {
      const err = new Error(
        `All ${cfg.maxConcurrent} browser slots are in use. Close another agent's screen first.`,
      ) as Error & { code?: string };
      err.code = 'SCREEN_CONCURRENCY_LIMIT';
      throw err;
    }

    const created =
      cfg.provider === 'steel'
        ? await steelCreate(cfg)
        : cfg.provider === 'hyperbrowser'
          ? await hyperbrowserCreate(cfg)
          : await browserbaseCreate(cfg);
    const now = Date.now();
    const session: ScreenSession = {
      id: created.id,
      agentId,
      ownerId,
      provider: cfg.provider,
      cdpUrl: created.cdpUrl,
      liveUrl: created.liveUrl,
      startedAt: now,
      expiresAt: now + cfg.maxSessionMs,
      lastViewerAt: now,
      viewers: 0,
      status: 'live',
    };
    this.sessions.set(agentId, session);
    return session;
  }

  /** A viewer attached: the idle timer resets. */
  touch(agentId: string): void {
    const s = this.sessions.get(agentId);
    if (!s) return;
    s.viewers += 1;
    s.lastViewerAt = Date.now();
  }

  /** A viewer left: the session survives a short grace period, then dies. */
  release(agentId: string): void {
    const s = this.sessions.get(agentId);
    if (!s) return;
    s.viewers = Math.max(0, s.viewers - 1);
    s.lastViewerAt = Date.now();
  }

  async close(agentId: string): Promise<void> {
    const s = this.sessions.get(agentId);
    if (!s) return;
    s.status = 'closed';
    this.sessions.delete(agentId);
    const cfg = screenConfig();
    if (!cfg.apiKey) return;
    try {
      if (cfg.provider === 'steel') await steelRelease(cfg, s.id);
      else if (cfg.provider === 'hyperbrowser') await hyperbrowserRelease(cfg, s.id);
      else await browserbaseRelease(cfg, s.id);
    } catch {
      // The provider releases sessions on its own timeout; a failed close is not fatal.
    }
  }

  /**
   * A session may also belong to an agent that is still working: while it is,
   * the browser is not idle just because nobody is watching. Wired by the
   * agents routes; absent, the sweep behaves exactly as before.
   */
  setBusyCheck(fn: (agentId: string) => Promise<boolean>): void {
    this.busy = fn;
  }

  /** Expire sessions at our cap and reap idle ones, so none outlives its viewers. */
  async sweep(): Promise<void> {
    const cfg = screenConfig();
    const now = Date.now();
    for (const [agentId, s] of this.sessions) {
      const expired = now >= s.expiresAt;
      const working = this.busy ? await this.busy(agentId).catch(() => false) : false;
      const idle = !working && s.viewers === 0 && now - s.lastViewerAt > cfg.idleGraceMs;
      if (expired) s.status = 'expired';
      if (expired || idle) void this.close(agentId);
    }
  }
}
