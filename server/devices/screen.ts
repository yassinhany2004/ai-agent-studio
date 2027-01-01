/**
 * The phone's own screen, for the studio's Live Screen panel.
 *
 * The Android app mirrors the display with MediaProjection and posts one small
 * JPEG at a time; this hub keeps the newest frame per device and hands it to
 * every panel watching that device. It is deliberately not the browser screencast
 * hub next door: that one is built around Chrome's frame acks, and a phone has no
 * ack to pace. Here the phone paces itself - it asks how many panels are watching
 * and slows down when the answer is none - so this side only has to drop a frame
 * a viewer cannot take instead of buffering it.
 *
 * A frame is a snapshot, not a stream: a panel that joins late gets the last
 * picture immediately, and a phone that goes quiet for a few seconds is reported
 * as not sharing instead of leaving a frozen image that looks live.
 */
import type { Response } from 'express';

export interface PhoneFrame {
  /** base64 JPEG, no data: prefix. */
  d: string;
  w: number;
  h: number;
  at: number;
}

export interface PhoneScreenStatus {
  sharing: boolean;
  viewers: number;
  frames: number;
  lastFrameAt: number;
  width: number;
  height: number;
  /** Frames a second the phone is currently managing. */
  fps: number;
}

/** No frame for this long means the phone stopped sharing, not that it is slow. */
const STALE_MS = 8000;
const STATS_MS = 3000;
/** A phone that sends faster than this is misconfigured; extra frames are dropped. */
const MAX_FPS = 12;

interface Viewer {
  id: string;
  res: Response;
  writable: boolean;
  sent: number;
  dropped: number;
  windowStart: number;
  windowFrames: number;
  windowBytes: number;
  lastSentAt: number;
}

export class PhoneScreenHub {
  private latest = new Map<string, PhoneFrame>();
  private viewers = new Map<string, Map<string, Viewer>>();
  private totals = new Map<string, number>();
  /** The last gap between two frames, so the panel can say how fast it is going. */
  private gap = new Map<string, number>();
  private statsTimer: NodeJS.Timeout | null = null;
  private seq = 0;

  /** Store a frame and fan it out. Returns how many panels are watching. */
  push(deviceId: string, frame: PhoneFrame): { viewers: number; accepted: boolean } {
    const set = this.viewers.get(deviceId);
    const previous = this.latest.get(deviceId);
    const gap = previous ? frame.at - previous.at : 0;
    const tooFast = gap > 0 && gap < Math.floor(1000 / MAX_FPS);
    if (gap > 0) this.gap.set(deviceId, gap);
    this.latest.set(deviceId, frame);
    this.totals.set(deviceId, (this.totals.get(deviceId) || 0) + 1);
    if (!set || set.size === 0) return { viewers: 0, accepted: true };
    if (tooFast) return { viewers: set.size, accepted: false };
    const payload = `event: frame\ndata: ${JSON.stringify({ d: frame.d, w: frame.w, h: frame.h, at: frame.at })}\n\n`;
    for (const viewer of set.values()) {
      if (!viewer.writable) {
        viewer.dropped += 1;
        continue;
      }
      try {
        // write() false means the socket buffer is full: mark it blocked and drop
        // frames until it drains, so a slow panel never builds a backlog.
        viewer.writable = viewer.res.write(payload);
        viewer.sent += 1;
        viewer.windowFrames += 1;
        viewer.windowBytes += payload.length;
        viewer.lastSentAt = Date.now();
      } catch {
        this.detachViewer(deviceId, viewer.id);
      }
    }
    return { viewers: set.size, accepted: true };
  }

  /**
   * Attach an SSE response as a viewer. The caller has already written its own
   * headers. Returns a detach function.
   */
  attach(deviceId: string, res: Response): () => void {
    let set = this.viewers.get(deviceId);
    if (!set) {
      set = new Map<string, Viewer>();
      this.viewers.set(deviceId, set);
    }
    const id = `v${++this.seq}`;
    const viewer: Viewer = {
      id,
      res,
      writable: true,
      sent: 0,
      dropped: 0,
      windowStart: Date.now(),
      windowFrames: 0,
      windowBytes: 0,
      lastSentAt: 0,
    };
    set.set(id, viewer);
    res.on('close', () => this.detachViewer(deviceId, id));
    // A panel that opens after the phone started still sees something at once.
    const last = this.latest.get(deviceId);
    if (last && Date.now() - last.at < STALE_MS) {
      try {
        res.write(`event: frame\ndata: ${JSON.stringify({ d: last.d, w: last.w, h: last.h, at: last.at })}\n\n`);
      } catch {
        /* the viewer left already */
      }
    }
    this.startStats();
    return () => this.detachViewer(deviceId, id);
  }

  status(deviceId: string): PhoneScreenStatus {
    const frame = this.latest.get(deviceId);
    const set = this.viewers.get(deviceId);
    const fresh = !!frame && Date.now() - frame.at < STALE_MS;
    return {
      sharing: fresh,
      viewers: set?.size || 0,
      frames: this.totals.get(deviceId) || 0,
      lastFrameAt: frame?.at || 0,
      width: frame?.w || 0,
      height: frame?.h || 0,
      fps: this.measuredFps(deviceId),
    };
  }

  /** Forget a device's frames: it unpaired or asked to stop. */
  clear(deviceId: string): void {
    this.latest.delete(deviceId);
    this.totals.delete(deviceId);
    this.gap.delete(deviceId);
  }

  private measuredFps(deviceId: string): number {
    const gap = this.gap.get(deviceId) || 0;
    if (gap <= 0) return 0;
    return Math.round((1000 / gap) * 10) / 10;
  }

  private detachViewer(deviceId: string, viewerId: string): void {
    const set = this.viewers.get(deviceId);
    if (!set) return;
    set.delete(viewerId);
    if (set.size === 0) this.viewers.delete(deviceId);
    if (this.viewers.size === 0 && this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  private startStats(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      const now = Date.now();
      for (const [deviceId, set] of this.viewers) {
        for (const viewer of set.values()) {
          const seconds = Math.max(0.5, (now - viewer.windowStart) / 1000);
          const fps = Math.round((viewer.windowFrames / seconds) * 10) / 10;
          const kbps = Math.round((viewer.windowBytes * 8) / seconds / 1000);
          try {
            viewer.res.write(
              `event: stats\ndata: ${JSON.stringify({ fps, kbps, viewers: set.size, dropped: viewer.dropped, frames: viewer.sent })}\n\n`,
            );
          } catch {
            this.detachViewer(deviceId, viewer.id);
          }
          viewer.windowStart = now;
          viewer.windowFrames = 0;
          viewer.windowBytes = 0;
        }
      }
      if (this.viewers.size === 0 && this.statsTimer) {
        clearInterval(this.statsTimer);
        this.statsTimer = null;
      }
    }, STATS_MS);
    // Never hold the process open just for a stats tick.
    this.statsTimer.unref?.();
  }
}
