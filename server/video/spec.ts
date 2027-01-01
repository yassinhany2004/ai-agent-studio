/**
 * A video is a spec, not a file.
 *
 * The agent writes down what the film says, and the renderer turns it into
 * frames. Keeping the two apart is what makes the output repeatable: the same
 * spec renders the same pixels every time, so a change is a change to the words
 * or the timing, never to a hidden renderer state.
 *
 * The rules encoded here are the craft rules, not arbitrary limits:
 * - One shot says one thing. A headline longer than a breath is a bug in the
 *   script, and the normaliser says so instead of shrinking the type until it
 *   fits.
 * - Every duration is explicit. A scene that holds for a default number of
 *   seconds reads as a slideshow, so the normaliser asks for a real number and
 *   only falls back when it has to.
 * - The film has a length ceiling because it renders on the same 512 MB
 *   instance that serves the app, and a runaway render would take the site down
 *   with it.
 */

export type SceneBackground = 'midnight' | 'ink' | 'paper' | 'mint';

export interface VideoSceneInput {
  /** The one statement of this shot. */
  text: string;
  /** One supporting line, optional. */
  sub?: string;
  /** A small label above the statement. */
  kicker?: string;
  /** A number or one word built large behind the statement, e.g. "300". */
  big?: string;
  /** How long the shot holds, in seconds. */
  seconds?: number;
  /** Named background, or any #rrggbb. */
  bg?: string;
  /** Accent for this shot, or #rrggbb. Defaults to the film accent. */
  accent?: string;
}

export interface VideoSpecInput {
  title?: string;
  /**
   * A frame the agent does not have to remember numbers for. `reel` is the
   * vertical one the promo work settled on (1080x1920), which is what a phone
   * story wants; the model only has to say "reel".
   */
  preset?: 'reel' | 'landscape' | 'square';
  width?: number;
  height?: number;
  fps?: number;
  accent?: string;
  /** A spoken line over the whole film, in the app's speech engine. */
  voice?: { text: string; lang?: string };
  scenes: VideoSceneInput[];
}

export interface VideoScene {
  text: string;
  sub: string;
  kicker: string;
  big: string;
  seconds: number;
  bg: string;
  accent: string;
}

export interface VideoSpec {
  title: string;
  width: number;
  height: number;
  fps: number;
  accent: string;
  voice: { text: string; lang: string } | null;
  scenes: VideoScene[];
}

/** The three frames worth remembering, so a model never has to type pixels. */
export const PRESETS: Record<'reel' | 'landscape' | 'square', { width: number; height: number }> = {
  // 720x1280 rather than 1080x1920: the hosted instance is 512 MB, and a
  // 1080p vertical render took the site down with it. This is the same frame,
  // 2.2x fewer pixels, and a reel is watched on a phone where it still reads.
  reel: { width: 720, height: 1280 },
  landscape: { width: 1920, height: 1080 },
  square: { width: 1080, height: 1080 },
};

/**
 * How long a shot should hold when the model did not say.
 *
 * A model that has not been told will give every scene the same duration, and a
 * film where every shot is 3.0s reads as a slideshow. So the fallback is derived
 * from the words: about 2.2 Arabic words per second, plus air, and never less
 * than a shot needs to be read. It is a better guess than a constant, and a
 * model that does say gets exactly what it asked for.
 */
function suggestedSeconds(text: string, sub: string): number {
  const words = `${text} ${sub}`.trim().split(/\s+/).filter(Boolean).length;
  const speaking = words / 2.2;
  const reading = Math.max(1.8, Math.min(6, 1.2 + speaking * 0.6));
  return Math.round(reading * 10) / 10;
}

const BACKGROUNDS: Record<SceneBackground, string> = {
  midnight: '#0B0F14',
  ink: '#12161B',
  paper: '#F6F3F0',
  mint: '#0E2A23',
};

export const LIMITS = {
  maxScenes: 24,
  minSceneSeconds: 0.8,
  maxSceneSeconds: 12,
  defaultSceneSeconds: 3,
  maxSeconds: 90,
  maxFrames: 900,
  minWidth: 480,
  maxWidth: 1920,
  minHeight: 270,
  maxHeight: 1920,
  minFps: 12,
  maxFps: 30,
  defaultFps: 25,
  /** Beyond this a headline is a paragraph and should be split into two shots. */
  maxHeadlineChars: 64,
};

function isHex(value: string): boolean {
  return /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value);
}

function color(raw: unknown, fallback: string): string {
  const value = String(raw ?? '').trim();
  if (!value) return fallback;
  const named = BACKGROUNDS[value.toLowerCase() as SceneBackground];
  if (named) return named;
  return isHex(value) ? value : fallback;
}

function even(value: number): number {
  const n = Math.round(value);
  return n % 2 === 0 ? n : n - 1;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** Reads a spec from whatever the agent (or a request body) sent. */
export function normalizeSpec(input: VideoSpecInput | Record<string, any>): VideoSpec {
  const raw = (input || {}) as Record<string, any>;
  const scenesIn = Array.isArray(raw.scenes) ? raw.scenes : [];
  if (!scenesIn.length) throw new Error('A video needs at least one scene.');
  if (scenesIn.length > LIMITS.maxScenes) {
    throw new Error(`A video holds at most ${LIMITS.maxScenes} scenes; this one has ${scenesIn.length}. Split it into two films.`);
  }
  const presetName = String(raw.preset ?? '').trim().toLowerCase();
  const preset = presetName && presetName in PRESETS ? PRESETS[presetName as keyof typeof PRESETS] : null;
  const width = even(clamp(Number(raw.width) || preset?.width || 1280, LIMITS.minWidth, LIMITS.maxWidth));
  const height = even(clamp(Number(raw.height) || preset?.height || 720, LIMITS.minHeight, LIMITS.maxHeight));
  const fps = Math.round(clamp(Number(raw.fps) || LIMITS.defaultFps, LIMITS.minFps, LIMITS.maxFps));
  const accent = color(raw.accent, '#3DDC97');
  const scenes: VideoScene[] = scenesIn.map((scene: Record<string, any>, index: number) => {
    const text = String(scene?.text ?? '').trim();
    if (!text) throw new Error(`Scene ${index + 1} has no text. Every shot says one thing.`);
    if (text.length > LIMITS.maxHeadlineChars) {
      throw new Error(
        `Scene ${index + 1} is ${text.length} characters. One shot says one thing: keep the statement under ${LIMITS.maxHeadlineChars} characters and put the rest in sub or a second scene.`,
      );
    }
    const sub = String(scene?.sub ?? '').trim();
    const seconds = clamp(
      Number(scene?.seconds) || suggestedSeconds(text, sub) || LIMITS.defaultSceneSeconds,
      LIMITS.minSceneSeconds,
      LIMITS.maxSceneSeconds,
    );
    return {
      text,
      sub,
      kicker: String(scene?.kicker ?? '').trim(),
      big: String(scene?.big ?? '').trim(),
      seconds,
      bg: color(scene?.bg, BACKGROUNDS.midnight),
      accent: color(scene?.accent, accent),
    };
  });
  const total = scenes.reduce((sum, scene) => sum + scene.seconds, 0);
  if (total > LIMITS.maxSeconds) {
    throw new Error(`The film is ${total.toFixed(1)}s; the ceiling is ${LIMITS.maxSeconds}s.`);
  }
  if (total * fps > LIMITS.maxFrames) {
    throw new Error(`The film would be ${Math.round(total * fps)} frames; the ceiling is ${LIMITS.maxFrames}.`);
  }
  const voiceText = String(raw.voice?.text ?? '').trim();
  return {
    title: String(raw.title ?? '').trim().slice(0, 60),
    width,
    height,
    fps,
    accent,
    voice: voiceText ? { text: voiceText.slice(0, 1200), lang: String(raw.voice?.lang ?? '').trim() || 'ar' } : null,
    scenes,
  };
}

export function totalSeconds(spec: VideoSpec): number {
  return spec.scenes.reduce((sum, scene) => sum + scene.seconds, 0);
}

/** Where a scene starts, in seconds. */
export function sceneStart(spec: VideoSpec, index: number): number {
  let at = 0;
  for (let i = 0; i < index; i += 1) at += spec.scenes[i].seconds;
  return at;
}

/** Which scene is on screen at t, and how far into it. */
export function sceneAt(spec: VideoSpec, t: number): { index: number; local: number } {
  let at = 0;
  for (let i = 0; i < spec.scenes.length; i += 1) {
    const end = at + spec.scenes[i].seconds;
    if (t < end || i === spec.scenes.length - 1) return { index: i, local: Math.max(0, t - at) };
    at = end;
  }
  return { index: 0, local: 0 };
}
