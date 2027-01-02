/**
 * Every frame is a function of time.
 *
 * This is the technique the code-to-video tools are built on (HyperFrames'
 * seekable timeline, Remotion's clamped `interpolate`): nothing here reads a
 * clock, holds state between frames, or depends on the previous frame having
 * been drawn. Frame 400 is the same picture whether it was rendered after frame
 * 399 or on its own, which is what makes the render repeatable and a bug
 * fixable by looking at one number.
 *
 * The motion follows the same three rules the promo work established:
 * - an entrance is eased, never linear, and its duration is chosen per element
 *   (0.4s for a label, 0.7s for a number that lands);
 * - a shot says one thing, so the headline is sized to the words instead of the
 *   words being crammed into a fixed box;
 * - a cut is a cut: scenes crossfade for a third of a second, and the eye is
 *   given a new composition rather than a slide.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { VideoScene, VideoSpec } from './spec';
import { sceneStart, totalSeconds } from './spec';

/** How long a boundary dissolve runs. Short enough to read as a cut. */
const DISSOLVE = 0.34;

const ARABIC = /[\u0600-\u06FF\u0750-\u077F]/;

function hasArabic(text: string): boolean {
  return ARABIC.test(text);
}

export function escapeXml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 0 → 1, decelerating hard. The default for anything that arrives. */
export function outQuint(x: number): number {
  const t = Math.min(1, Math.max(0, x));
  return 1 - Math.pow(1 - t, 5);
}

/** 0 → 1 with a small overshoot, for a number or a pill that lands. */
export function outBack(x: number, overshoot = 1.6): number {
  const t = Math.min(1, Math.max(0, x));
  const s = overshoot;
  const u = t - 1;
  return 1 + (s + 1) * u * u * u + s * u * u;
}

/** 0 → 1 in, 1 → 0 out, for the ends of the film. */
function ramp(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Breaks a line into lines that fit, by estimated advance width.
 *
 * There is no text layout engine here on purpose: the renderer is a pure SVG
 * emitter, so wrapping is an estimate. It is a generous estimate (0.54em per
 * character, which is wide for Arabic and close for Latin) because a line that
 * is a little short looks composed, and a line that overflows looks broken.
 */
export function wrapText(text: string, maxChars: number): string[] {
  const limit = Math.max(4, Math.floor(maxChars));
  const words = String(text).trim().split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= limit || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export interface HeadlineFit {
  lines: string[];
  size: number;
  lineHeight: number;
}

/** Sizes the statement to the words, inside the safe area it has to live in. */
export function fitHeadline(text: string, opts: { width: number; height: number; maxHeight: number; maxSize?: number }): HeadlineFit {
  const safeWidth = opts.width - 2 * Math.round(opts.width * 0.085);
  const lineHeight = 1.18;
  let size = Math.round(opts.maxSize ?? opts.height * 0.125);
  const floor = Math.round(opts.height * 0.038);
  let lines = [text];
  while (size > floor) {
    const maxChars = Math.max(4, Math.floor(safeWidth / (size * 0.54)));
    lines = wrapText(text, maxChars);
    // Two things have to be true: the block fits the height it is given, and
    // every line fits the width. The second one is the one that catches Arabic,
    // where a single long word cannot be broken and an estimate based on the
    // whole string will happily let it run off the frame.
    const widest = lines.reduce((max, line) => Math.max(max, line.length), 0);
    const fitsHeight = lines.length * size * lineHeight <= opts.maxHeight && lines.length <= 4;
    const fitsWidth = widest * size * 0.54 <= safeWidth;
    if (fitsHeight && fitsWidth) break;
    size -= 2;
  }
  return { lines, size, lineHeight };
}

function light(bg: string): boolean {
  const hex = bg.replace('#', '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.6;
}

interface Ink {
  text: string;
  muted: string;
  grid: string;
  rule: string;
}

function inkFor(bg: string): Ink {
  return light(bg)
    ? { text: '#1C1612', muted: 'rgba(28,22,18,0.56)', grid: 'rgba(28,22,18,0.10)', rule: 'rgba(28,22,18,0.14)' }
    : { text: '#F4F6F5', muted: 'rgba(244,246,245,0.58)', grid: 'rgba(255,255,255,0.13)', rule: 'rgba(255,255,255,0.16)' };
}

/**
 * One shot, at a local time. The background is part of the group so a dissolve
 * between two shots dissolves the whole frame, not the words on top of it.
 */
function sceneGroup(scene: VideoScene, local: number, spec: VideoSpec, index: number): string {
  const { width, height } = spec;
  const ink = inkFor(scene.bg);
  const id = `s${index}`;
  const parts: string[] = [];

  // Background: the colour, a dot grid that fades out at the edges, and a slow
  // drift so a held shot is never a dead frame.
  parts.push(`<rect width="${width}" height="${height}" fill="${scene.bg}"/>`);
  const drift = (local * 5) % 32;
  parts.push(
    `<defs><pattern id="${id}grid" width="32" height="32" patternUnits="userSpaceOnUse" patternTransform="translate(${drift.toFixed(2)},${drift.toFixed(2)})"><circle cx="1.5" cy="1.5" r="1.5" fill="${ink.grid}"/></pattern>` +
      `<radialGradient id="${id}fade" cx="50%" cy="46%" r="62%"><stop offset="0%" stop-color="#fff" stop-opacity="0.9"/><stop offset="100%" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
      `<mask id="${id}mask"><rect width="${width}" height="${height}" fill="url(#${id}fade)"/></mask></defs>` +
      `<rect width="${width}" height="${height}" fill="url(#${id}grid)" mask="url(#${id}mask)"/>`,
  );

  const cx = width / 2;
  const safeWidth = width - 2 * Math.round(width * 0.085);
  const hasSub = Boolean(scene.sub);
  const hasKicker = Boolean(scene.kicker);
  const hasBig = Boolean(scene.big);

  // The block sits a little above the optical centre; a frame centred exactly
  // reads as slightly low once the progress bar is there.
  const blockCentre = height * (hasSub ? 0.44 : 0.47);

  const kickerSize = Math.round(height * 0.033);
  // The big element is for a number or one short word. A model will happily put
  // a whole word there, and a 187px word runs off the frame and lands on the
  // headline, so the size is clamped to the width it has to live in.
  const bigMax = Math.round(height * 0.26);
  const bigFit = scene.big
    ? Math.floor(safeWidth / (Math.max(1, scene.big.length) * 0.62))
    : bigMax;
  const bigSize = Math.max(Math.round(height * 0.1), Math.min(bigMax, bigFit));
  const subSize = Math.max(18, Math.round(height * 0.042));
  const headlineMax = height * (hasBig ? 0.3 : hasSub ? 0.34 : 0.42);
  const fit = fitHeadline(scene.text, { width, height, maxHeight: headlineMax, maxSize: hasBig ? Math.round(height * 0.105) : undefined });

  // The vertical stack, measured so the whole block stays centred on the
  // optical centre. The number is its own element above the statement rather
  // than a watermark behind it: type over type reads as a mistake, and a number
  // that lands on its own line is the point of the shot.
  const headlineBlock = fit.lines.length * fit.size * fit.lineHeight;
  const kickerBlock = hasKicker ? kickerSize * 2.2 : 0;
  const bigBlock = hasBig ? bigSize * 1.18 : 0;
  const subBlock = hasSub ? subSize * 2.1 : 0;
  const totalBlock = kickerBlock + bigBlock + headlineBlock + subBlock;
  let cursor = blockCentre - totalBlock / 2;

  if (hasKicker) {
    const p = outQuint(local / 0.45);
    const spacing = hasArabic(scene.kicker) ? 'normal' : '0.14em';
    parts.push(
      `<g opacity="${p.toFixed(3)}" transform="translate(0,${((1 - p) * 14).toFixed(2)})">` +
        `<text x="${cx}" y="${(cursor + kickerSize).toFixed(2)}" text-anchor="middle" font-family="Noto Sans Arabic" font-size="${kickerSize}" font-weight="600" letter-spacing="${spacing}" fill="${ink.muted}">${escapeXml(scene.kicker)}</text></g>`,
    );
    const rp = outQuint((local - 0.1) / 0.5);
    const ruleWidth = 46 * rp;
    parts.push(
      `<rect x="${(cx - ruleWidth / 2).toFixed(2)}" y="${(cursor + kickerSize + 12).toFixed(2)}" width="${ruleWidth.toFixed(2)}" height="2" rx="1" fill="${scene.accent}" opacity="0.9"/>`,
    );
    cursor += kickerBlock;
  }

  if (hasBig) {
    const p = outBack((local - 0.06) / 0.68, 1.5);
    const baseline = cursor + bigSize * 0.94;
    parts.push(
      `<g opacity="${Math.min(1, Math.max(0, p)).toFixed(3)}" transform="translate(${cx},${(baseline - bigSize * 0.35).toFixed(2)}) scale(${Math.max(0.55, p).toFixed(4)}) translate(${-cx},${(-(baseline - bigSize * 0.35)).toFixed(2)})">` +
        `<text x="${cx}" y="${baseline.toFixed(2)}" text-anchor="middle" font-family="Noto Sans Arabic" font-size="${bigSize}" font-weight="700" fill="${scene.accent}">${escapeXml(scene.big)}</text></g>`,
    );
    cursor += bigBlock;
  }

  fit.lines.forEach((line, lineIndex) => {
    const p = outQuint((local - 0.08 - lineIndex * 0.09) / 0.6);
    const baseline = cursor + fit.size * (0.82 + lineIndex * fit.lineHeight);
    parts.push(
      `<g opacity="${p.toFixed(3)}" transform="translate(0,${((1 - p) * 26).toFixed(2)})">` +
        `<text x="${cx}" y="${baseline.toFixed(2)}" text-anchor="middle" font-family="Noto Sans Arabic" font-size="${fit.size}" font-weight="700" fill="${ink.text}">${escapeXml(line)}</text></g>`,
    );
  });
  cursor += headlineBlock;

  if (hasSub) {
    const p = outQuint((local - 0.3) / 0.55);
    const subFit = wrapText(scene.sub, Math.max(8, Math.floor(safeWidth / (subSize * 0.56)))).slice(0, 3);
    subFit.forEach((line, i) => {
      parts.push(
        `<g opacity="${p.toFixed(3)}" transform="translate(0,${((1 - p) * 18).toFixed(2)})">` +
          `<text x="${cx}" y="${(cursor + subSize * (1.0 + i * 1.35)).toFixed(2)}" text-anchor="middle" font-family="Noto Sans Arabic" font-size="${subSize}" fill="${ink.muted}">${escapeXml(line)}</text></g>`,
      );
    });
  }

  return `<g>${parts.join('')}</g>`;
}

/**
 * The whole frame at time t, as SVG.
 *
 * Pure: same spec and same t, same string. The encoder calls it once per frame
 * and never in a different order, but a test can call it in any order and get
 * the same answer, which is the point.
 */
export function frameSvg(spec: VideoSpec, t: number): string {
  const total = totalSeconds(spec);
  const time = Math.min(Math.max(0, t), Math.max(0, total - 0.0001));
  const layers: string[] = [];

  // Find the shot on screen, and whether a dissolve is in progress.
  let start = 0;
  for (let i = 0; i < spec.scenes.length; i += 1) {
    const end = start + spec.scenes[i].seconds;
    const isLast = i === spec.scenes.length - 1;
    if (time < end || isLast) {
      const local = time - start;
      const inDissolve = i > 0 && local < DISSOLVE;
      if (inDissolve) {
        const p = outQuint(local / DISSOLVE);
        layers.push(`<g opacity="${(1 - p).toFixed(3)}">${sceneGroup(spec.scenes[i - 1], spec.scenes[i - 1].seconds, spec, i - 1)}</g>`);
        layers.push(`<g opacity="${p.toFixed(3)}">${sceneGroup(spec.scenes[i], local, spec, i)}</g>`);
      } else {
        layers.push(sceneGroup(spec.scenes[i], local, spec, i));
      }
      break;
    }
    start = end;
  }

  // The film's own ends: in over a third of a second, out over the last half.
  const fadeIn = ramp(time / 0.3);
  const fadeOut = ramp((total - time) / 0.5);
  const edge = Math.min(fadeIn, fadeOut);

  const ink = inkFor(spec.scenes[0].bg);
  const progress = total > 0 ? Math.min(1, time / total) : 1;
  const barHeight = 3;
  const overlays: string[] = [];
  if (spec.title) {
    overlays.push(
      `<text x="${Math.round(spec.width * 0.085)}" y="${spec.height - Math.round(spec.height * 0.055)}" font-family="Noto Sans Arabic" font-size="${Math.round(spec.height * 0.022)}" fill="${ink.muted}" opacity="0.55">${escapeXml(spec.title)}</text>`,
    );
  }
  if (total > 4) {
    overlays.push(
      `<rect x="0" y="${spec.height - barHeight}" width="${(spec.width * progress).toFixed(2)}" height="${barHeight}" fill="${spec.accent}" opacity="0.85"/>`,
    );
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${spec.width}" height="${spec.height}" viewBox="0 0 ${spec.width} ${spec.height}">` +
    `<g opacity="${edge.toFixed(3)}">${layers.join('')}</g>` +
    (edge >= 1 ? overlays.join('') : '') +
    `</svg>`
  );
}

/** The font files the renderer draws with, in the order it prefers them. */
export function fontFiles(appDir: string = process.cwd()): string[] {
  const dir = path.join(appDir, 'public', 'fonts');
  const wanted = ['NotoSansArabic-Regular.ttf', 'NotoSansArabic-Bold.ttf', 'NotoSans-Regular.ttf', 'NotoSans-Bold.ttf'];
  return wanted.map((name) => path.join(dir, name)).filter((file) => fs.existsSync(file));
}
