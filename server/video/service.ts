/**
 * The render: spec in, MP4 out.
 *
 * Two native pieces do the work, and both are optional at runtime. `@resvg/resvg-js`
 * rasterises the SVG the renderer emits, and `ffmpeg-static` encodes the frames
 * and muxes the voice. Neither is loaded until the first render, so a host that
 * cannot install them still boots: the video tools report `not_configured`
 * instead of the whole app failing to start.
 *
 * Why not headless Chrome: the hosted instance is 512 MB, and a Chromium here
 * measured 431 MB idle (the same reason the agent browser is hosted elsewhere,
 * see README). resvg renders a 720p frame in about 16 ms at a few megabytes,
 * which fits, and the renderer was written as pure SVG so it could.
 *
 * One render at a time. A second request waits in the queue rather than running
 * beside the first, because two concurrent encodes is how a 512 MB instance
 * dies in the middle of somebody's film.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSpec, totalSeconds, type VideoSpec } from './spec';
import { fontFiles, frameSvg } from './render';
import { synthesize } from '../voice';

const require = createRequire(import.meta.url);

interface ResvgLike {
  new (svg: string, opts: any): { render(): { asPng(): Buffer } };
}

let resvgClass: ResvgLike | null | undefined;
let ffmpegBinary: string | null | undefined;

/** Loaded once, and remembered as missing so a broken install costs one try. */
function loadResvg(): ResvgLike | null {
  if (resvgClass !== undefined) return resvgClass;
  try {
    const mod = require('@resvg/resvg-js') as { Resvg: ResvgLike };
    resvgClass = mod.Resvg;
  } catch {
    resvgClass = null;
  }
  return resvgClass;
}

function loadFfmpeg(): string | null {
  if (ffmpegBinary !== undefined) return ffmpegBinary;
  try {
    const resolved = require('ffmpeg-static') as string | { default?: string } | null;
    const candidate = typeof resolved === 'string' ? resolved : resolved?.default || null;
    ffmpegBinary = candidate && fs.existsSync(candidate) ? candidate : null;
  } catch {
    ffmpegBinary = null;
  }
  return ffmpegBinary;
}

export interface VideoJob {
  id: string;
  title: string;
  url: string;
  file: string;
  width: number;
  height: number;
  fps: number;
  seconds: number;
  frames: number;
  bytes: number;
  createdAt: number;
  voice: boolean;
  scenes: Array<{ text: string; sub: string; seconds: number }>;
  /**
   * Whether this film is in the durable store. A film on this disk alone is
   * playable now and gone at the next deploy, and the list says which is which
   * rather than showing a link that will stop working without warning.
   */
  durable?: boolean;
}

/**
 * Where a finished film is kept so it outlives the process.
 *
 * The disk under dataDir is wiped on every deploy of the hosted instance, and a
 * film whose link somebody was sent an hour ago must not 404 because of that.
 * The database row is the durable copy; the file is the fast path.
 */
export interface VideoStore {
  saveVideo(job: Record<string, any>, data: Buffer): Promise<void>;
  listStoredVideos(limit?: number): Promise<Array<Record<string, any>>>;
  readStoredVideo(id: string): Promise<Buffer | null>;
  deleteStoredVideo(id: string): Promise<void>;
  hasStoredVideo?(id: string): Promise<boolean>;
}

export interface VideoServiceOptions {
  dataDir: string;
  /** Where public/ lives, for the bundled fonts. Defaults to the working directory. */
  appDir?: string;
  /** The durable copy of every film. Without it a film lives only on this disk. */
  store?: VideoStore;
}

function run(command: string, args: string[], onStderr?: (chunk: string) => void): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
      onStderr?.(text);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stderr }));
  });
}

/** Reads a media file's duration from ffmpeg's own banner. */
async function audioSeconds(binary: string, file: string): Promise<number> {
  const { stderr } = await run(binary, ['-i', file]);
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!match) return 0;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/**
 * How many pixels one frame may have on this host.
 *
 * The hosted instance is 512 MB and shares it with the app, the database and
 * whatever the user is doing. A 1080x1920 frame is 2.1 megapixels and the render
 * took the whole site down; 1.1 megapixels (720p in either direction) is the
 * ceiling that has been proven to fit. Raise it with
 * AI_AGENT_STUDIO_VIDEO_MAX_PIXELS on a host with more memory.
 */
function maxPixels(): number {
  const raw = Number(process.env.AI_AGENT_STUDIO_VIDEO_MAX_PIXELS || '');
  return Number.isFinite(raw) && raw > 100_000 ? raw : 1_100_000;
}

export class VideoService {
  private readonly opts: VideoServiceOptions;
  private readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: VideoServiceOptions) {
    this.opts = opts;
    this.dir = path.join(opts.dataDir, 'videos');
  }

  /** What this host can actually do, so a page can say it before a render is attempted. */
  available(): { ok: boolean; reason?: string } {
    if (!loadResvg()) return { ok: false, reason: 'The SVG renderer (@resvg/resvg-js) is not installed on this server.' };
    if (!loadFfmpeg()) return { ok: false, reason: 'ffmpeg-static is not installed on this server.' };
    if (!fontFiles(this.opts.appDir).length) return { ok: false, reason: 'The bundled fonts are missing from public/fonts.' };
    return { ok: true };
  }

  async create(input: Record<string, any>): Promise<VideoJob> {
    const ready = this.available();
    if (!ready.ok) throw new Error(ready.reason || 'Video rendering is not available on this server.');
    const spec = normalizeSpec(input);
    // Refuse a render this host cannot finish, with the number, instead of
    // starting it and taking the site down halfway through.
    const pixels = spec.width * spec.height;
    const ceiling = maxPixels();
    if (pixels > ceiling) {
      throw new Error(
        `A ${spec.width}x${spec.height} frame is ${(pixels / 1e6).toFixed(2)} megapixels; this server renders up to ${(ceiling / 1e6).toFixed(2)}. ` +
          'Use preset "reel" (720x1280) or "landscape" (1280x720), or raise AI_AGENT_STUDIO_VIDEO_MAX_PIXELS on a host with more memory.',
      );
    }
    // One at a time: the queue is the memory guard, not a nicety.
    const job = this.queue.then(() => this.render(spec));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async render(spec: VideoSpec): Promise<VideoJob> {
    const Resvg = loadResvg()!;
    const ffmpeg = loadFfmpeg()!;
    const id = `vid_${crypto.randomBytes(6).toString('hex')}`;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const work = path.join(this.dir, '.work', id);
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    const out = path.join(this.dir, `${id}.mp4`);
    try {
      const fonts = fontFiles(this.opts.appDir);
      const videoSeconds = totalSeconds(spec);
      const frames = Math.max(1, Math.round(videoSeconds * spec.fps));

      // The voice, if the spec asked for one, rendered by the same engine the
      // voice notes use. It is measured before the picture is encoded, because
      // the picture has to be long enough to hold the sentence.
      let audioPath: string | null = null;
      let audioLength = 0;
      if (spec.voice) {
        const speech = await synthesize(spec.voice.text, spec.voice.lang, { dataDir: this.opts.dataDir });
        audioPath = path.join(work, 'voice.mp3');
        fs.writeFileSync(audioPath, speech.buffer, { mode: 0o600 });
        audioLength = await audioSeconds(ffmpeg, audioPath);
      }

      // The picture is never cut short to match the voice: the last frame holds
      // until the sentence is finished.
      const finalSeconds = Math.max(videoSeconds, audioLength > 0 ? audioLength + 0.4 : 0);
      const pad = Math.max(0, finalSeconds - videoSeconds);

      // Frames go straight down a pipe into ffmpeg. A thousand 1080p PNGs on
      // disk is a gigabyte of temporary files on a host whose disk is not ours
      // to fill, and the pipe is faster besides.
      const args = ['-y', '-f', 'image2pipe', '-c:v', 'png', '-framerate', String(spec.fps), '-i', 'pipe:0'];
      if (audioPath) args.push('-i', audioPath);
      // Two threads and a fast preset: the box has one or two cores and the
      // encoder is not the thing to be greedy with.
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23', '-threads', '2', '-movflags', '+faststart');
      if (pad > 0.01) args.push('-vf', `tpad=stop_mode=clone:stop_duration=${pad.toFixed(2)}`);
      if (audioPath) args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100');
      args.push('-t', finalSeconds.toFixed(2), out);

      const encoder = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let encoderError = '';
      encoder.stderr?.on('data', (chunk: Buffer) => {
        encoderError += chunk.toString();
        if (encoderError.length > 20_000) encoderError = encoderError.slice(-10_000);
      });
      const finished = new Promise<number>((resolve, reject) => {
        encoder.on('error', reject);
        encoder.on('close', (code) => resolve(code ?? -1));
      });

      try {
        for (let i = 0; i < frames; i += 1) {
          const svg = frameSvg(spec, i / spec.fps);
          const png = new Resvg(svg, {
            font: { fontFiles: fonts, loadSystemFonts: false, defaultFontFamily: 'Noto Sans Arabic' },
            fitTo: { mode: 'width', value: spec.width },
          })
            .render()
            .asPng();
          // Respect the pipe: a fast renderer that ignores backpressure fills
          // memory with frames ffmpeg has not read yet.
          if (!encoder.stdin.write(png)) {
            await new Promise<void>((resolve) => encoder.stdin.once('drain', () => resolve()));
          }
          if (i % 5 === 0) await new Promise((resolve) => setImmediate(resolve));
        }
        encoder.stdin.end();
      } catch (err) {
        encoder.stdin.destroy();
        throw err;
      }

      const code = await finished;
      if (code !== 0 || !fs.existsSync(out)) {
        throw new Error(`ffmpeg exited ${code}: ${encoderError.split('\n').filter(Boolean).slice(-2).join(' ')}`);
      }

      const bytes = fs.statSync(out).size;
      const job: VideoJob = {
        id,
        title: spec.title || spec.scenes[0].text.slice(0, 40),
        url: `/api/video/${id}.mp4`,
        file: out,
        width: spec.width,
        height: spec.height,
        fps: spec.fps,
        seconds: Number(finalSeconds.toFixed(2)),
        frames,
        bytes,
        createdAt: Date.now(),
        voice: Boolean(spec.voice),
        scenes: spec.scenes.map((scene) => ({ text: scene.text, sub: scene.sub, seconds: scene.seconds })),
      };
      fs.writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify({ job, spec }, null, 2), { mode: 0o600 });
      // Durable copy. A failure here is reported on the job rather than thrown:
      // the film did render, and the caller can still play it off this disk.
      if (this.opts.store) {
        try {
          await this.opts.store.saveVideo(job as unknown as Record<string, any>, fs.readFileSync(out));
        } catch (err: any) {
          (job as any).persistenceError = String(err?.message || err).slice(0, 300);
        }
      }
      job.durable = this.opts.store ? !(job as any).persistenceError : false;
      return job;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  async list(limit = 40): Promise<VideoJob[]> {
    const byId = new Map<string, VideoJob>();
    if (fs.existsSync(this.dir)) {
      for (const name of fs.readdirSync(this.dir).filter((entry) => entry.endsWith('.json'))) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')) as { job?: VideoJob };
          if (parsed.job?.id) byId.set(parsed.job.id, parsed.job);
        } catch {
          /* a half-written index is not worth failing the list over */
        }
      }
    }
    // The store carries the films this disk has forgotten, which after a deploy
    // is all of them.
    if (this.opts.store) {
      try {
        for (const stored of await this.opts.store.listStoredVideos(limit)) {
          const id = String(stored?.id || '');
          if (id && !byId.has(id)) byId.set(id, stored as VideoJob);
        }
      } catch {
        /* the disk list still answers; a store outage is not an empty shelf */
      }
    }
    // Say which films will still be here tomorrow. A film whose row never landed
    // still lists while this process lives, so it has to be marked, not hidden.
    if (this.opts.store) {
      for (const [id, job] of byId) {
        if (typeof job.durable === 'boolean') continue;
        try {
          job.durable = this.opts.store.hasStoredVideo ? await this.opts.store.hasStoredVideo(id) : true;
        } catch {
          /* unknown durability is not a claim of durability */
          job.durable = false;
        }
      }
    }
    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  /** The film's bytes, from this disk when it is still here and from the store when it is not. */
  async bytes(id: string): Promise<Buffer | null> {
    if (!/^vid_[a-f0-9]{12}$/.test(id)) return null;
    const file = path.join(this.dir, `${id}.mp4`);
    if (fs.existsSync(file)) return fs.readFileSync(file);
    if (!this.opts.store) return null;
    try {
      return await this.opts.store.readStoredVideo(id);
    } catch {
      return null;
    }
  }

  pathFor(id: string): string | null {
    if (!/^vid_[a-f0-9]{12}$/.test(id)) return null;
    const file = path.join(this.dir, `${id}.mp4`);
    return fs.existsSync(file) ? file : null;
  }

  async remove(id: string): Promise<boolean> {
    if (!/^vid_[a-f0-9]{12}$/.test(id)) return false;
    const file = path.join(this.dir, `${id}.mp4`);
    const hadFile = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true });
    let hadRow = false;
    if (this.opts.store) {
      try {
        hadRow = Boolean(await this.opts.store.readStoredVideo(id));
        if (hadRow) await this.opts.store.deleteStoredVideo(id);
      } catch {
        /* the disk copy is gone either way */
      }
    }
    return hadFile || hadRow;
  }
}
