import type { LiveEvent } from '../../shared/types';
import type { StudioDB } from '../db';
import type { EventBus } from '../events';
import { encryptPayload, generateVapid, vapidHeader, type PushTarget, type VapidPair } from './crypto';

/**
 * Web Push for finished runs.
 *
 * The point is the case the app cannot cover by itself: a long run that ends
 * while the tab is closed. A run that someone is watching is not announced -
 * the live event stream already shows it - so the only pushes sent are for runs
 * that outlived the last open tab.
 *
 * VAPID keys are generated once and kept in the settings table, so a deployment
 * needs no extra configuration. AI_AGENT_STUDIO_PUSH_SUBJECT sets the contact
 * the push service is told about; it must be a mailto: or https: URL.
 */

const PUSH_TTL_SECONDS = 24 * 60 * 60;
/** Shorter than this is a reply, not a job worth a notification. */
const MIN_NOTIFY_DURATION_MS = 10_000;
/** One notification per chat per minute, however many events settle it. */
const NOTIFY_DEBOUNCE_MS = 60_000;

export interface PushPayload {
  title: string;
  body: string;
  /** Where the notification opens, relative to the app root. */
  url?: string;
  tag?: string;
}

export interface PushServiceDeps {
  db: StudioDB;
  bus: EventBus;
  subject?: string;
  log?: (line: string) => void;
}

export class PushService {
  private readonly db: StudioDB;
  private readonly bus: EventBus;
  private readonly subject: string;
  private readonly log?: (line: string) => void;
  private pair: VapidPair | null = null;
  private loading: Promise<VapidPair> | null = null;
  private readonly lastSentAt = new Map<string, number>();

  constructor(deps: PushServiceDeps) {
    this.db = deps.db;
    this.bus = deps.bus;
    this.subject = (deps.subject || '').trim() || 'mailto:ai-agent-studio@localhost';
    this.log = deps.log;
  }

  /** The VAPID pair, generated and stored on first use. */
  async keys(): Promise<VapidPair> {
    if (this.pair) return this.pair;
    if (!this.loading) {
      this.loading = (async () => {
        const publicKey = await this.db.getSetting('push_vapid_public');
        const privateJwk = await this.db.getSetting('push_vapid_private');
        if (publicKey && privateJwk) {
          this.pair = { publicKey, privateJwk, subject: this.subject };
          return this.pair;
        }
        const created = generateVapid(this.subject);
        await this.db.setSetting('push_vapid_public', created.publicKey);
        await this.db.setSetting('push_vapid_private', created.privateJwk);
        this.pair = created;
        return created;
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  /** The key a browser subscribes with. */
  async publicKey(): Promise<string> {
    return (await this.keys()).publicKey;
  }

  async subscribe(ownerId: string | null, target: PushTarget): Promise<void> {
    await this.db.savePushSubscription({ ...target, userId: ownerId });
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.db.deletePushSubscription(endpoint);
  }

  async subscriptionCount(ownerId: string | null): Promise<number> {
    return (await this.db.listPushSubscriptions(ownerId)).length;
  }

  /** Sends one message to one browser. A dead subscription is dropped. */
  async send(target: PushTarget, payload: PushPayload): Promise<boolean> {
    try {
      const pair = await this.keys();
      const body = encryptPayload(Buffer.from(JSON.stringify(payload), 'utf8'), target);
      const res = await fetch(target.endpoint, {
        method: 'POST',
        headers: {
          Authorization: vapidHeader(target.endpoint, pair),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(PUSH_TTL_SECONDS),
          Urgency: 'normal',
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404 || res.status === 410) {
        // The browser threw the subscription away; keeping it only wastes sends.
        await this.db.deletePushSubscription(target.endpoint);
        return false;
      }
      return res.ok;
    } catch (err) {
      this.log?.(`push send failed: ${String((err as Error)?.message || err)}`);
      return false;
    }
  }

  /**
   * Announces a run that ended while nobody was watching. Called for every
   * run_finished event; it decides for itself whether the user is away.
   */
  async notifyRunFinished(event: LiveEvent): Promise<void> {
    const sessionId = event.sessionId;
    // Someone has the chat open: the result is already on their screen.
    if (this.bus.subscriberCount(sessionId) > 0) return;
    if (Number(event.data?.durationMs || 0) < MIN_NOTIFY_DURATION_MS) return;
    const last = this.lastSentAt.get(sessionId) || 0;
    if (Date.now() - last < NOTIFY_DEBOUNCE_MS) return;

    const session = await this.db.getSession(sessionId).catch(() => null);
    if (!session) return;
    const ownerId = session.ownerId ?? null;
    const subs = await this.db.listPushSubscriptions(ownerId);
    if (!subs.length) return;

    const status = String(event.data?.status || 'done');
    const arabic = (await this.db.getSetting('language').catch(() => null)) === 'ar';
    const title = session.title || 'AI Agent Studio';
    const payload: PushPayload = status === 'done'
      ? {
          title: arabic ? 'خلص التشغيل' : 'Run finished',
          body: arabic ? `«${title}» خلص. افتح النتيجة.` : `"${title}" is done. Open the result.`,
          url: `/app?session=${encodeURIComponent(sessionId)}`,
          tag: `run-${sessionId}`,
        }
      : {
          title: arabic ? 'التشغيل وقف' : 'Run stopped',
          body: arabic ? `«${title}» وقف: ${status}.` : `"${title}" ended: ${status}.`,
          url: `/app?session=${encodeURIComponent(sessionId)}`,
          tag: `run-${sessionId}`,
        };

    this.lastSentAt.set(sessionId, Date.now());
    const results = await Promise.all(
      subs.map((sub) =>
        this.send({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload).catch(() => false),
      ),
    );
    this.log?.(`push run_finished session=${sessionId} sent=${results.filter(Boolean).length}/${subs.length}`);
  }
}
