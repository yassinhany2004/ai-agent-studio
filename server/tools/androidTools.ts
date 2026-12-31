/**
 * Control of the user's Android phone through adb, on the worker that owns it.
 *
 * Same rules as the computer: reading the screen and listing apps are `read`
 * tools; tapping, swiping, typing, pressing keys and launching an app are
 * `write` tools that always ask, and every one of them is refused unless the
 * user has turned input on for that phone. The worker re-checks both on its
 * side, so a stale session cannot touch a phone whose switch is off.
 *
 * The phone is its own device row in the studio, so a tool call can only ever
 * reach the phone the chat is aimed at.
 */
import fs from 'node:fs';
import path from 'node:path';
import { toolImage, type AgentTool, type ToolRuntime } from './types';

export type PhoneJobKind =
  | 'phone_shot'
  | 'phone_tap'
  | 'phone_swipe'
  | 'phone_type'
  | 'phone_keys'
  | 'phone_apps';

export interface PhoneToolDeps {
  run(
    deviceId: string,
    kind: PhoneJobKind,
    payload: Record<string, unknown>,
    opts: { sessionId?: string; callId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; error?: string; image?: string }>;
  inputEnabled(deviceId: string): Promise<boolean>;
  /** 'computer' | 'phone' for a device row, so a computer row cannot be driven by phone tools. */
  kindOf(deviceId: string): Promise<string>;
  /**
   * The phone to drive: the one this chat targets when it is a phone, otherwise
   * the account's own paired phone. A chat created after pairing must still find
   * the phone - re-pairing for every conversation was the bug.
   */
  resolvePhone(ownerId: string | null | undefined, deviceId: string | null | undefined): Promise<string | null>;
}

function str(args: Record<string, any>, key: string): string {
  const v = args?.[key];
  return v === undefined || v === null ? '' : String(v);
}

function num(args: Record<string, any>, key: string): number {
  return Math.round(Number(args?.[key]) || 0);
}

export function createPhoneTools(deps: PhoneToolDeps): AgentTool[] {
  const needPhone = async (ctx: ToolRuntime): Promise<string> => {
    const id = await deps.resolvePhone(ctx.ownerId, ctx.deviceId);
    if (!id) {
      throw new Error('No paired phone on this account yet. Pair one from Settings → Devices, then ask again.');
    }
    return id;
  };
  const needInput = async (ctx: ToolRuntime): Promise<string> => {
    const id = await needPhone(ctx);
    if (!(await deps.inputEnabled(id))) {
      throw new Error('Input control is off for that phone. Turn it on in Settings → Devices, or the agent cannot tap or type on it.');
    }
    return id;
  };

  const screenshot: AgentTool = {
    name: 'phone_screenshot',
    description:
      'Take a screenshot of the paired Android phone and return a link to the PNG. Read-only. Always take one before phone_tap or phone_swipe so you aim at what is really on the screen.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Phone screenshot', summary: 'Capture the paired phone’s screen', kind: 'read' as const }),
    execute: async (_args, ctx) => {
      const deviceId = await needPhone(ctx);
      const result = await deps.run(deviceId, 'phone_shot', {}, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 50_000 });
      if (!result.ok || !result.image) return { output: `Error: ${result.output || 'the phone did not return a screenshot'}` };
      const dir = path.join(ctx.dataDir, 'device-shots');
      fs.mkdirSync(dir, { recursive: true });
      const name = `phone-${deviceId}-${Date.now()}.png`;
      const bytes = Buffer.from(result.image, 'base64');
      fs.writeFileSync(path.join(dir, name), bytes);
      const url = `/api/device/shots/${encodeURIComponent(name)}`;
      return {
        output: `${result.output}\nScreenshot: ${url}`,
        data: { url, bytes: bytes.length },
        image: toolImage(bytes, 'image/png', 'screenshot of the paired phone screen', url),
      };
    },
  };

  const apps: AgentTool = {
    name: 'phone_apps',
    description:
      'List the user-installed apps on the paired Android phone (package names). Read-only. Use it to find the exact package before phone_open_app.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Phone apps', summary: 'List installed apps on the phone', kind: 'read' as const }),
    execute: async (_args, ctx) => {
      const deviceId = await needPhone(ctx);
      const result = await deps.run(deviceId, 'phone_apps', {}, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 40_000 });
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const openApp: AgentTool = {
    name: 'phone_open_app',
    description:
      'Open an app on the paired Android phone by package name (for example com.whatsapp). This acts on the user’s real phone, so it always asks first. Use phone_apps to find the package name.',
    parameters: {
      type: 'object',
      properties: { package: { type: 'string', description: 'Android package name, e.g. com.android.chrome.' } },
      required: ['package'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({ title: 'Open phone app', summary: `open ${str(args, 'package') || 'an app'}`, kind: 'write' as const, alwaysAsk: true }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(deviceId, 'phone_apps', { package: str(args, 'package') }, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 45_000 });
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const tap: AgentTool = {
    name: 'phone_tap',
    description:
      'Tap a point on the paired Android phone, in screen pixels from the phone_screenshot image. This acts on the user’s real phone, so it always asks first. Take a phone_screenshot first and aim at what you see.',
    parameters: {
      type: 'object',
      properties: { x: { type: 'number', description: 'X in pixels.' }, y: { type: 'number', description: 'Y in pixels.' } },
      required: ['x', 'y'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({ title: 'Phone tap', summary: `tap ${num(args, 'x')},${num(args, 'y')} on the phone`, kind: 'write' as const, alwaysAsk: true }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(deviceId, 'phone_tap', { x: num(args, 'x'), y: num(args, 'y') }, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 25_000 });
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const swipe: AgentTool = {
    name: 'phone_swipe',
    description:
      'Swipe on the paired Android phone from one point to another (scroll, dismiss, unlock). This acts on the user’s real phone, so it always asks first.',
    parameters: {
      type: 'object',
      properties: {
        x1: { type: 'number', description: 'Start X.' },
        y1: { type: 'number', description: 'Start Y.' },
        x2: { type: 'number', description: 'End X.' },
        y2: { type: 'number', description: 'End Y.' },
        durationMs: { type: 'number', description: 'Swipe duration in milliseconds (default 300; longer is slower).' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: 'Phone swipe',
      summary: `${num(args, 'x1')},${num(args, 'y1')} → ${num(args, 'x2')},${num(args, 'y2')}`,
      kind: 'write' as const,
      alwaysAsk: true,
    }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(
        deviceId,
        'phone_swipe',
        { x1: num(args, 'x1'), y1: num(args, 'y1'), x2: num(args, 'x2'), y2: num(args, 'y2'), durationMs: Number(args?.durationMs) || 300 },
        { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 30_000 },
      );
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const type: AgentTool = {
    name: 'phone_type',
    description:
      'Type text into the focused field on the paired Android phone. This acts on the user’s real phone, so it always asks first. Tap the field with phone_tap first. ASCII only unless the phone has the ADBKeyboard app installed.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to type.' } },
      required: ['text'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({ title: 'Phone type', summary: `type "${str(args, 'text').slice(0, 80)}" on the phone`, kind: 'write' as const, alwaysAsk: true }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(deviceId, 'phone_type', { text: str(args, 'text') }, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 35_000 });
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const keys: AgentTool = {
    name: 'phone_keys',
    description:
      'Press a hardware key on the paired Android phone: back, home, recent (app switch), enter, power, wake, volumeup, volumedown, or a raw Android keycode. This acts on the user’s real phone, so it always asks first.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'back, home, recent, enter, power, volumeup, volumedown, or a numeric keycode.' } },
      required: ['key'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({ title: 'Phone key', summary: `press ${str(args, 'key') || 'back'} on the phone`, kind: 'write' as const, alwaysAsk: true }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(deviceId, 'phone_keys', { key: str(args, 'key') || 'back' }, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 25_000 });
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  return [screenshot, apps, openApp, tap, swipe, type, keys];
}
