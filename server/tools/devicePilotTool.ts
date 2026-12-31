/**
 * A short computer-use loop inside one tool call.
 *
 * The problem this solves is cost, not capability. Acting on a machine means
 * click, look, decide, click, and every one of those decisions used to cost a
 * full planning turn: the model wrote a call, the loop ran it, the whole
 * conversation went back up, and it decided again. Ten clicks was ten turns.
 *
 * Here the model plans a short sequence once, from one screenshot, and this tool
 * runs it: each step acts, takes a screenshot, and asks the cheap utility model
 * one question - did what this step expected actually happen? The sequence stops
 * at the first step that fails its check, so a wrong click does not become eight
 * wrong clicks, and the model gets the final screen as a picture either way.
 *
 * It is deliberately bounded: eight steps, one screenshot each, and a hard time
 * budget. This is the pilot, not an autopilot.
 */
import fs from 'node:fs';
import path from 'node:path';
import { toolImage, type AgentTool, type ToolRuntime, type ToolResultImage } from './types';

export interface DevicePilotDeps {
  run(
    deviceId: string,
    kind: 'screen_shot' | 'mouse' | 'keys' | 'windows',
    payload: Record<string, unknown>,
    opts: { sessionId?: string; callId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; error?: string; image?: string }>;
  inputEnabled(deviceId: string): Promise<boolean>;
}

/** Hard cap on steps in one call. About eight is the point where a wrong plan is worth re-planning. */
export const MAX_PILOT_STEPS = 8;
/** Whole-call budget, so a slow machine cannot hold a run hostage. */
const PILOT_BUDGET_MS = 150_000;

type PilotAction = 'click' | 'double' | 'right' | 'move' | 'drag' | 'scroll' | 'type' | 'keys' | 'focus' | 'wait';

interface PilotStep {
  action: PilotAction;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  amount?: number;
  text?: string;
  combo?: string;
  window?: string;
  waitMs?: number;
  /** What this step should achieve, in one line. The checker answers this after the screenshot. */
  expect?: string;
}

function str(args: Record<string, any>, key: string): string {
  const v = args?.[key];
  return v === undefined || v === null ? '' : String(v);
}

function num(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse the planner's step list, keeping only steps this tool can actually run. */
export function parsePilotSteps(raw: unknown): PilotStep[] {
  if (!Array.isArray(raw)) return [];
  const out: PilotStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const s = item as Record<string, any>;
    const action = String(s.action || 'click').toLowerCase() as PilotAction;
    if (!['click', 'double', 'right', 'move', 'drag', 'scroll', 'type', 'keys', 'focus', 'wait'].includes(action)) continue;
    out.push({
      action,
      x: num(s.x),
      y: num(s.y),
      toX: num(s.toX),
      toY: num(s.toY),
      amount: num(s.amount),
      text: typeof s.text === 'string' ? s.text : undefined,
      combo: typeof s.combo === 'string' ? s.combo : undefined,
      window: typeof s.window === 'string' ? s.window : undefined,
      waitMs: num(s.waitMs),
      expect: typeof s.expect === 'string' ? s.expect : undefined,
    });
  }
  return out;
}

/** One readable line per step, for the approval card and the report. */
export function describeStep(step: PilotStep): string {
  switch (step.action) {
    case 'click':
    case 'double':
    case 'right':
    case 'move':
      return `${step.action} at ${step.x ?? 0},${step.y ?? 0}`;
    case 'drag':
      return `drag ${step.x ?? 0},${step.y ?? 0} → ${step.toX ?? step.x ?? 0},${step.toY ?? step.y ?? 0}`;
    case 'scroll':
      return `scroll ${step.amount ?? 3} at ${step.x ?? 0},${step.y ?? 0}`;
    case 'type':
      return `type "${(step.text || '').slice(0, 60)}"`;
    case 'keys':
      return `press ${step.combo || 'keys'}`;
    case 'focus':
      return `focus window "${step.window || ''}"`;
    case 'wait':
      return `wait ${step.waitMs ?? 1000}ms`;
    default:
      return step.action;
  }
}

export function createDevicePilotTool(deps: DevicePilotDeps): AgentTool {
  const needDevice = (ctx: ToolRuntime): string => {
    if (!ctx.deviceId) throw new Error('This chat does not target a paired device. Pick the device in the chat header first.');
    return ctx.deviceId;
  };

  const pilot: AgentTool = {
    name: 'device_pilot',
    description:
      'Run a short planned sequence on the paired computer in ONE call: each step acts, takes a screenshot, and a cheap checker answers whether that step\'s "expect" really happened. '
      + `Plan the whole sequence from a single device_screenshot, then send it here instead of one tool call per click. Capped at ${MAX_PILOT_STEPS} steps, and it stops at the first step that fails its check, so the last screenshot shows what went wrong. `
      + 'Coordinates are real screen pixels. Give each step an "expect" so a wrong click is caught immediately.',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'What the whole sequence should achieve, in one line. Used by the checker.' },
        steps: {
          type: 'array',
          description: `Up to ${MAX_PILOT_STEPS} steps, in order.`,
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                description: 'click (default), double, right, move, drag, scroll, type, keys, focus or wait.',
              },
              x: { type: 'number', description: 'Screen X in pixels.' },
              y: { type: 'number', description: 'Screen Y in pixels.' },
              toX: { type: 'number', description: 'Drag target X.' },
              toY: { type: 'number', description: 'Drag target Y.' },
              amount: { type: 'number', description: 'Scroll notches; negative scrolls up.' },
              text: { type: 'string', description: 'Text to type (action=type).' },
              combo: { type: 'string', description: 'Key combination such as "ctrl+s" (action=keys).' },
              window: { type: 'string', description: 'Part of a window title (action=focus).' },
              waitMs: { type: 'number', description: 'Milliseconds to wait (action=wait).' },
              expect: { type: 'string', description: 'What should be true after this step, e.g. "the Save dialog is open".' },
            },
          },
        },
      },
      required: ['steps'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => {
      const steps = parsePilotSteps(args?.steps).slice(0, MAX_PILOT_STEPS);
      const goal = str(args, 'goal');
      const lines = steps.map((s, i) => `${i + 1}. ${describeStep(s)}${s.expect ? ` — expect: ${s.expect}` : ''}`);
      return {
        title: `Device pilot: ${steps.length} step${steps.length === 1 ? '' : 's'}`,
        summary: [goal, `${steps.length} step${steps.length === 1 ? '' : 's'} on the paired computer`].filter(Boolean).join(' · '),
        details: lines.join('\n') || 'No valid steps.',
        kind: 'write' as const,
        alwaysAsk: true,
      };
    },
    execute: async (args, ctx) => {
      const deviceId = needDevice(ctx);
      if (!(await deps.inputEnabled(deviceId))) {
        throw new Error('Input control is off for that device. Turn it on in Settings → Devices, or the agent cannot touch the mouse or keyboard.');
      }
      const goal = str(args, 'goal');
      const planned = parsePilotSteps(args?.steps);
      if (!planned.length) return { output: 'Error: device_pilot needs at least one valid step.' };
      const steps = planned.slice(0, MAX_PILOT_STEPS);
      const skipped = planned.length - steps.length;
      const started = Date.now();
      const opts = { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal };
      const dir = path.join(ctx.dataDir, 'device-shots');
      fs.mkdirSync(dir, { recursive: true });

      const log: string[] = [];
      const results: Array<{ index: number; step: string; ok: boolean; expect?: string; check?: string; checkOk?: boolean }> = [];
      let lastShot: ToolResultImage | undefined;
      let stopped = '';
      let stepsRun = 0;

      const shoot = async (label: string): Promise<ToolResultImage | undefined> => {
        const shot = await deps.run(deviceId, 'screen_shot', {}, { ...opts, timeoutMs: 40_000 });
        if (!shot.ok || !shot.image) return undefined;
        const bytes = Buffer.from(shot.image, 'base64');
        const name = `pilot-${deviceId}-${Date.now()}-${label.replace(/[^a-z0-9]+/gi, '')}.png`;
        fs.writeFileSync(path.join(dir, name), bytes);
        const url = `/api/device/shots/${encodeURIComponent(name)}`;
        return toolImage(bytes, 'image/png', `screen after ${label}`, url);
      };

      for (let i = 0; i < steps.length; i++) {
        if (ctx.signal.aborted) {
          stopped = 'the run was stopped';
          break;
        }
        if (Date.now() - started > PILOT_BUDGET_MS) {
          stopped = `the ${Math.round(PILOT_BUDGET_MS / 1000)}s budget for this sequence ran out`;
          break;
        }
        const step = steps[i];
        const label = `${i + 1}. ${describeStep(step)}`;
        let actionResult: { ok: boolean; output: string } = { ok: true, output: '' };

        if (step.action === 'wait') {
          const ms = Math.max(50, Math.min(15_000, step.waitMs ?? 1000));
          await new Promise((r) => setTimeout(r, ms));
          actionResult = { ok: true, output: `waited ${ms}ms` };
        } else if (step.action === 'focus') {
          const res = await deps.run(deviceId, 'windows', { action: 'focus', name: step.window || '' }, { ...opts, timeoutMs: 25_000 });
          actionResult = { ok: res.ok, output: res.output };
        } else if (step.action === 'type' || step.action === 'keys') {
          const res = await deps.run(
            deviceId,
            'keys',
            { text: step.text || '', combo: step.combo || '' },
            { ...opts, timeoutMs: 30_000 },
          );
          actionResult = { ok: res.ok, output: res.output };
        } else {
          const res = await deps.run(
            deviceId,
            'mouse',
            {
              action: step.action,
              x: step.x ?? 0,
              y: step.y ?? 0,
              toX: step.toX,
              toY: step.toY,
              amount: step.amount,
            },
            { ...opts, timeoutMs: 20_000 },
          );
          actionResult = { ok: res.ok, output: res.output };
        }
        stepsRun = i + 1;

        // A short beat so the screen has painted before the shot is taken: a
        // screenshot of the frame before the click reads as "nothing happened".
        await new Promise((r) => setTimeout(r, step.action === 'wait' ? 0 : 450));
        const shot = await shoot(label);
        if (shot) lastShot = shot;

        if (!actionResult.ok) {
          log.push(`${label} — failed: ${actionResult.output}`);
          results.push({ index: i, step: describeStep(step), ok: false, expect: step.expect });
          stopped = `step ${i + 1} could not run (${actionResult.output})`;
          ctx.emit('pilot_step', { index: i, step: describeStep(step), ok: false, imageUrl: shot?.url });
          break;
        }

        let checkText: string | undefined;
        let checkOk: boolean | undefined;
        if (step.expect && ctx.check) {
          const verdict = await ctx.check({
            question: `Step ${i + 1} of a computer-use task was just done: ${describeStep(step)}.\nIt was expected to result in: ${step.expect}.\nLook at the screenshot and answer YES or NO on the first line, then one short sentence on what you actually see.`,
            context: goal ? `The whole task: ${goal}` : undefined,
            imageDataUrl: shot?.dataUrl,
          });
          if (verdict) {
            checkText = verdict.answer;
            checkOk = verdict.yes;
            if (!verdict.yes) {
              log.push(`${label} — check failed: ${verdict.answer}`);
              results.push({ index: i, step: describeStep(step), ok: true, expect: step.expect, check: verdict.answer, checkOk: false });
              stopped = `step ${i + 1} did not do what it was meant to: ${step.expect}`;
              ctx.emit('pilot_step', { index: i, step: describeStep(step), ok: false, check: verdict.answer, imageUrl: shot?.url });
              break;
            }
          } else {
            checkText = 'no checker model available, so this step was not verified';
          }
        }

        log.push(`${label} — ok${checkText ? ` · ${checkText}` : ''}`);
        results.push({ index: i, step: describeStep(step), ok: true, expect: step.expect, check: checkText, checkOk });
        ctx.emit('pilot_step', { index: i, step: describeStep(step), ok: true, check: checkText, imageUrl: shot?.url });
      }

      const done = stepsRun === steps.length && !stopped;
      const head = [
        `Ran ${stepsRun} of ${steps.length} step${steps.length === 1 ? '' : 's'}${stopped ? `; stopped because ${stopped}` : ''}.`,
        goal ? `Goal: ${goal}` : '',
        skipped > 0 ? `${skipped} extra step${skipped === 1 ? '' : 's'} were not sent: this tool runs at most ${MAX_PILOT_STEPS}.` : '',
      ].filter(Boolean);
      const body = log.map((l) => `- ${l}`).join('\n');
      const tail = lastShot?.url
        ? `Final screen: ${lastShot.url}\n${done ? 'Every step reported success. Look at the picture to confirm the end state before you finish.' : 'Look at the final screenshot before deciding the next move.'}`
        : 'No screenshot came back from the device, so the outcome is unconfirmed.';
      return {
        output: [...head, body, tail].filter(Boolean).join('\n'),
        data: { steps: results, stopped: stopped || undefined, ran: stepsRun, planned: steps.length },
        image: lastShot,
      };
    },
  };

  return pilot;
}
