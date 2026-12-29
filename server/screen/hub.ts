/**
 * One adaptive screencast, several viewers.
 *
 * Chrome emits one JPEG per painted frame from Page.startScreencast and waits
 * for Page.screencastFrameAck before it sends the next one. The first version of
 * this panel acked the moment a frame arrived and wrote every frame straight
 * into the SSE response, so the capture rate was "as fast as Chrome can paint"
 * and a phone that could not keep up had no way to slow it down: frames piled
 * up in the socket buffer, the picture fell seconds behind, and the tab looked
 * frozen. This hub turns the ack into the throttle and lets several viewers
 * share a single capture.
 *
 * Design:
 * - One capture per chat. Chrome encodes a single stream, so the encoding is the
 *   smallest profile any attached viewer asked for: a weak phone and a strong
 *   one on the same chat both get something they can actually draw.
 * - Per-viewer frame rate. A viewer that cannot keep up receives fewer frames;
 *   it never receives a backlog, and nothing is buffered on its behalf.
 * - Backpressure. When res.write() returns false the viewer is marked blocked
 *   and frames are dropped until 'drain', instead of growing memory.
 * - Acks are paced to the fastest attached viewer, so the capture rate stays
 *   bounded however fast the page repaints.
 * - A stats event every few seconds tells each viewer its measured frame rate
 *   and bitrate, which is what the client uses to step its own profile.
 */
import type { Response } from 'express';
import type { CdpClient } from './cdp';

export interface ViewerProfile {
  name: 'low' | 'medium' | 'high';
  width: number;
  height: number;
  quality: number;
  fps: number;
}

/**
 * Three steps, not a continuum: the point is a phone that works, not a
 * bitrate ladder. low is a 3G phone, medium is a normal phone on wifi,
 * high is a desktop panel.
 */
export const VIEWER_PROFILES: Record<string, ViewerProfile> = {
  low: { name: 'low', width: 640, height: 400, quality: 40, fps: 4 },
  medium: { name: 'medium', width: 960, height: 600, quality: 52, fps: 8 },
  high: { name: 'high', width: 1280, height: 800, quality: 62, fps: 12 },
};

const RANK: Record<string, number> = { low: 1, medium: 2, high: 3 };

export function resolveProfile(name: unknown): ViewerProfile {
  const key = String(name || '').trim().toLowerCase();
  return VIEWER_PROFILES[key] || VIEWER_PROFILES.medium;
}

interface Viewer {
  id: string;
  res: Response;
  profile: ViewerProfile;
  fps: number;
  lastSentAt: number;
  writable: boolean;
  framesSent: number;
  framesDropped: number;
  windowStart: number;
  windowFrames: number;
  windowBytes: number;
  startedAt: number;
}

interface Channel {
  key: string;
  cdp: CdpClient;
  viewers: Map<string, Viewer>;
  encoding: ViewerProfile | null;
  started: boolean;
  lastAckAt: number;
  ackTimer: NodeJS.Timeout | null;
  statsTimer: NodeJS.Timeout | null;
}

export interface HubStats {
  key: string;
  viewers: number;
  encoding: string;
}

export class ScreenHub {
  private channels = new Map<string, Channel>();
  private seq = 0;

  viewerCount(key: string): number {
    return this.channels.get(key)?.viewers.size || 0;
  }

  stats(): HubStats[] {
    return [...this.channels.values()].map((c) => ({ key: c.key, viewers: c.viewers.size, encoding: c.encoding?.name || 'none' }));
  }

  /**
   * Attach an SSE response as a viewer of `key`. The caller has already written
   * its own headers and ready event. Returns a detach function.
   */
  attach(key: string, cdp: CdpClient, res: Response, profileName?: string): () => void {
    let channel = this.channels.get(key);
    if (!channel) {
      const created: Channel = {
        key,
        cdp,
        viewers: new Map(),
        encoding: null,
        started: false,
        lastAckAt: 0,
        ackTimer: null,
        statsTimer: null,
      };
      this.channels.set(key, created);
      channel = created;
      cdp.on('__closed', () => {
        // Only tear down if this channel is still the live one for the key: a
        // chat can open a new browser after the old one closed.
        if (this.channels.get(key) === created) this.shutdown(key, 'The agent closed the browser.');
      });
    }
    const profile = resolveProfile(profileName);
    const viewer: Viewer = {
      id: `v${++this.seq}`,
      res,
      profile,
      fps: profile.fps,
      lastSentAt: 0,
      writable: true,
      framesSent: 0,
      framesDropped: 0,
      windowStart: Date.now(),
      windowFrames: 0,
      windowBytes: 0,
      startedAt: Date.now(),
    };
    channel.viewers.set(viewer.id, viewer);
    res.on('drain', () => {
      viewer.writable = true;
    });
    this.send(channel, viewer, 'hello', {
      viewer: viewer.id,
      profile: profile.name,
      fps: profile.fps,
      viewers: channel.viewers.size,
      encoding: channel.encoding?.name || profile.name,
    });
    this.ensureStats(channel);
    void this.ensureEncoding(channel).catch((err) => {
      this.send(channel!, viewer, 'error', { message: (err as Error).message || 'The screen could not start.' });
      this.detach(key, viewer.id);
    });
    return () => this.detach(key, viewer.id);
  }

  detach(key: string, viewerId: string): void {
    const channel = this.channels.get(key);
    if (!channel) return;
    const viewer = channel.viewers.get(viewerId);
    if (!viewer) return;
    channel.viewers.delete(viewerId);
    try {
      viewer.res.end();
    } catch {
      /* the socket is already gone */
    }
    if (channel.viewers.size === 0) {
      this.shutdown(key);
      return;
    }
    // The smallest viewer left may have been the one holding the encoding down:
    // re-encode for whoever is still watching.
    void this.ensureEncoding(channel).catch(() => undefined);
  }

  /** End every viewer of a chat and stop the capture. Safe to call twice. */
  shutdown(key: string, reason?: string): void {
    const channel = this.channels.get(key);
    if (!channel) return;
    this.channels.delete(key);
    if (channel.ackTimer) clearTimeout(channel.ackTimer);
    if (channel.statsTimer) clearInterval(channel.statsTimer);
    for (const viewer of [...channel.viewers.values()]) {
      if (reason) this.send(channel, viewer, 'closed', { reason });
      try {
        viewer.res.end();
      } catch {
        /* ignore */
      }
    }
    channel.viewers.clear();
    void channel.cdp.send('Page.stopScreencast').catch(() => undefined);
  }

  private targetEncoding(channel: Channel): ViewerProfile {
    let chosen = VIEWER_PROFILES.high;
    for (const viewer of channel.viewers.values()) {
      if ((RANK[viewer.profile.name] || 2) < (RANK[chosen.name] || 3)) chosen = viewer.profile;
    }
    return chosen;
  }

  private async ensureEncoding(channel: Channel): Promise<void> {
    const target = this.targetEncoding(channel);
    if (channel.started && channel.encoding && channel.encoding.name === target.name) return;
    channel.encoding = target;
    channel.started = true;
    await channel.cdp.startScreencast(
      (frame, ack) => this.onFrame(channel, frame, ack),
      { width: target.width, height: target.height, quality: target.quality },
    );
  }

  private onFrame(channel: Channel, frame: { data: string; width: number; height: number }, ack: () => void): void {
    const now = Date.now();
    for (const viewer of [...channel.viewers.values()]) {
      const interval = 1000 / Math.max(1, viewer.fps);
      if (!viewer.writable || now - viewer.lastSentAt < interval - 10) {
        viewer.framesDropped += 1;
        continue;
      }
      viewer.lastSentAt = now;
      viewer.framesSent += 1;
      viewer.windowFrames += 1;
      viewer.windowBytes += frame.data.length;
      this.send(channel, viewer, 'frame', { d: frame.data, w: frame.width, h: frame.height, t: now });
    }
    this.scheduleAck(channel, ack);
  }

  /**
   * Ack on a timer instead of immediately: Chrome sends the next frame only
   * after this ack, so the timer is the real frame-rate control.
   */
  private scheduleAck(channel: Channel, ack: () => void): void {
    let fps = 1;
    for (const viewer of channel.viewers.values()) fps = Math.max(fps, viewer.fps);
    const wait = Math.max(0, Math.round(1000 / fps) - (Date.now() - channel.lastAckAt));
    if (channel.ackTimer) clearTimeout(channel.ackTimer);
    channel.ackTimer = setTimeout(() => {
      channel.ackTimer = null;
      channel.lastAckAt = Date.now();
      ack();
    }, wait);
    channel.ackTimer.unref?.();
  }

  private ensureStats(channel: Channel): void {
    if (channel.statsTimer) return;
    channel.statsTimer = setInterval(() => {
      const now = Date.now();
      for (const viewer of [...channel.viewers.values()]) {
        const secs = Math.max(1, (now - viewer.windowStart) / 1000);
        const fps = Math.round((viewer.windowFrames / secs) * 10) / 10;
        // base64 carries 3 bytes per 4 characters.
        const kbps = Math.round((viewer.windowBytes * 0.75) / 1024 / secs);
        viewer.windowStart = now;
        viewer.windowFrames = 0;
        viewer.windowBytes = 0;
        this.send(channel, viewer, 'stats', {
          fps,
          kbps,
          profile: viewer.profile.name,
          encoding: channel.encoding?.name || 'none',
          viewers: channel.viewers.size,
          dropped: viewer.framesDropped,
        });
      }
    }, 4000);
    channel.statsTimer.unref?.();
  }

  private send(channel: Channel, viewer: Viewer, event: string, data: Record<string, unknown>): void {
    if (!channel.viewers.has(viewer.id)) return;
    let payload: string;
    try {
      payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    } catch {
      return;
    }
    try {
      const ok = viewer.res.write(payload);
      if (!ok) viewer.writable = false;
    } catch {
      this.detach(channel.key, viewer.id);
    }
  }
}
