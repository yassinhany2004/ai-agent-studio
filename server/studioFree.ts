import type { FreeProviderConfig } from './config';
import type { ProviderRow, StudioDB } from './db';
import type { Protocol } from '../shared/types';

/**
 * The studio's shared free option.
 *
 * The app can offer one provider that needs no key from the visitor: the server
 * spends its own key, from the environment, on a provider row every account may
 * use. Three things keep that from becoming a hole in the owner's wallet:
 *
 *  - the owner has to switch it on in the admin panel (the row does not even
 *    appear in the picker until then), and the switch is read on every call;
 *  - each account gets a small daily allowance, counted per UTC day in the
 *    database so a restart does not hand out a second one;
 *  - the whole server has a daily ceiling, so a spike cannot drain the key.
 *
 * The key itself lives only in memory, read from the environment on every use.
 * It is never stored in the provider row, never returned by an endpoint and
 * never written to a log.
 */

/** The reserved id of the studio's own provider row. */
export const STUDIO_FREE_PROVIDER_ID = 'studio-free';
/** Admin setting holding the owner's on/off switch. Absent means off. */
export const STUDIO_FREE_ENABLED_SETTING = 'free_provider_enabled';
/** Replies one account may spend per UTC day by default. */
export const STUDIO_FREE_PER_ACCOUNT_DAILY = 20;
/** Replies the whole server may spend per UTC day by default. */
export const STUDIO_FREE_SERVER_DAILY = 200;

export function isStudioFreeProvider(provider: { id?: string | null } | null | undefined): boolean {
  return provider?.id === STUDIO_FREE_PROVIDER_ID;
}

/** A key and somewhere to spend it: without both there is no free option. */
export function studioFreeConfigured(config: { freeProvider?: FreeProviderConfig } | null | undefined): boolean {
  const free = config?.freeProvider;
  return !!free && free.key.trim().length > 0 && free.baseUrl.trim().length > 0;
}

export interface StudioFreeLimits {
  perAccountDaily: number;
  serverDaily: number;
}

export function studioFreeLimits(config: { freeProvider?: FreeProviderConfig } | null | undefined): StudioFreeLimits {
  return {
    perAccountDaily: Math.max(1, Math.round(config?.freeProvider?.perAccountDaily || STUDIO_FREE_PER_ACCOUNT_DAILY)),
    serverDaily: Math.max(1, Math.round(config?.freeProvider?.serverDaily || STUDIO_FREE_SERVER_DAILY)),
  };
}

export interface StudioFreeStatus {
  /** A key is configured on the server. */
  configured: boolean;
  /** The owner switched it on. */
  enabled: boolean;
  /** Configured and switched on: the picker may show it. */
  available: boolean;
}

export async function studioFreeStatus(
  db: StudioDB,
  config: { freeProvider?: FreeProviderConfig } | null | undefined,
): Promise<StudioFreeStatus> {
  const configured = studioFreeConfigured(config);
  const enabled = (await db.getSetting(STUDIO_FREE_ENABLED_SETTING)) === '1';
  return { configured, enabled, available: configured && enabled };
}

/** The counting day: UTC, the same boundary the rest of the free paths use. */
export function studioFreeDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface StudioFreeDecision {
  allowed: boolean;
  /** Which cap refused the reply: this account's, or the server's ceiling. */
  reason: 'account' | 'server' | null;
  used: number;
  limit: number;
}

/**
 * Counts one reply against the account and the day, or refuses it.
 *
 * The owner's own account and a single-user install (no account on the
 * session) are not capped per account: they still count towards the server
 * ceiling, which is the guard that protects the key.
 */
export async function consumeStudioFreeReply(
  db: StudioDB,
  userId: string | null,
  limits: StudioFreeLimits,
  now = Date.now(),
): Promise<StudioFreeDecision> {
  const day = studioFreeDay(now);
  const accountId = userId || 'local';
  const used = await db.getStudioFreeUsed(accountId, day);
  const user = userId ? await db.getUserById(userId) : null;
  const cappedPerAccount = !!user && !user.is_owner;

  if (cappedPerAccount && used >= limits.perAccountDaily) {
    return { allowed: false, reason: 'account', used, limit: limits.perAccountDaily };
  }
  const dayTotal = await db.getStudioFreeDayTotal(day);
  if (dayTotal >= limits.serverDaily) {
    return { allowed: false, reason: 'server', used: dayTotal, limit: limits.serverDaily };
  }
  await db.addStudioFreeReply(accountId, day);
  return { allowed: true, reason: null, used: used + 1, limit: limits.perAccountDaily };
}

/**
 * Makes the provider row and its models match the environment.
 *
 * Runs on every boot and is safe to repeat: the row keeps its reserved id, so
 * a model already selected in a chat still resolves. With no key configured
 * nothing is created - the option simply does not exist, rather than existing
 * and failing on the first message.
 */
export async function ensureStudioFreeProvider(
  db: StudioDB,
  config: { freeProvider?: FreeProviderConfig } | null | undefined,
): Promise<ProviderRow | null> {
  if (!studioFreeConfigured(config)) return null;
  const free = config!.freeProvider!;
  const row = await db.ensureSharedProviderRow({
    id: STUDIO_FREE_PROVIDER_ID,
    name: free.name,
    baseUrl: free.baseUrl,
    protocol: free.protocol as Protocol,
  });
  for (const modelId of free.models) {
    const model = await db.addManualModel(STUDIO_FREE_PROVIDER_ID, modelId, `${free.name} - ${modelId}`);
    // The free option runs without agent tools (it is a taste of the app, and
    // tools are what a shared key cannot afford), so its models advertise none.
    if (model.tool_calling) {
      await db.updateModel(model.id, { toolCalling: false });
    }
  }
  return row;
}
