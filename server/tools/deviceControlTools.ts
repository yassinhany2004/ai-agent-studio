/**
 * Local control of the user's own machine: screen, mouse, keyboard, windows.
 *
 * These only exist for a session that targets a paired device. Reading the
 * screen and listing windows are `read` tools; anything that moves the mouse or
 * types is a `write` tool that always asks, and both are refused unless the user
 * has turned input on for that device. The worker enforces the same rule on its
 * side, so a stale session cannot type into a machine whose switch is off.
 */
import fs from 'node:fs';
import path from 'node:path';
import { toolImage, type AgentTool, type ToolRuntime } from './types';
import { createDevicePilotTool } from './devicePilotTool';

export interface DeviceControlDeps {
  run(
    deviceId: string,
    kind: 'screen_shot' | 'mouse' | 'keys' | 'windows' | 'phone_shot' | 'phone_tap' | 'phone_swipe' | 'phone_type' | 'phone_keys' | 'phone_apps',
    payload: Record<string, unknown>,
    opts: { sessionId?: string; callId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; error?: string; image?: string }>;
  inputEnabled(deviceId: string): Promise<boolean>;
  /** 'computer' | 'phone', so the computer tools refuse a phone with a useful message. */
  kindOf(deviceId: string): Promise<string>;
}

function str(args: Record<string, any>, key: string): string {
  const v = args?.[key];
  return v === undefined || v === null ? '' : String(v);
}

export function createDeviceControlTools(deps: DeviceControlDeps): AgentTool[] {
  const needDevice = async (ctx: ToolRuntime): Promise<string> => {
    if (!ctx.deviceId) throw new Error('This chat does not target a paired device. Pick the device in the chat header first.');
    const kind = await deps.kindOf(ctx.deviceId);
    if (kind === 'phone') {
      throw new Error(
        'That device is an Android phone, not a computer. Use phone_screenshot to see its screen, phone_apps to list or open apps, and phone_tap / phone_type to act on it. The device_* tools only drive a paired computer.',
      );
    }
    return ctx.deviceId;
  };
  const needInput = async (ctx: ToolRuntime): Promise<string> => {
    const id = await needDevice(ctx);
    if (!(await deps.inputEnabled(id))) {
      throw new Error('Input control is off for that device. Turn it on in Settings → Devices, or the agent cannot touch the mouse or keyboard.');
    }
    return id;
  };

  const screenshot: AgentTool = {
    name: 'device_screenshot',
    description:
      'Take a screenshot of the paired computer’s whole screen and return it as a picture you can see, plus a link to the PNG. Read-only, and the only way to see what is actually on that machine. Use it before device_mouse or device_keys so you aim at what is really there; coordinates are in real screen pixels, the same pixels the picture is captured in.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'Device screenshot', summary: 'Capture the paired computer’s screen', kind: 'read' as const }),
    execute: async (_args, ctx) => {
      const deviceId = await needDevice(ctx);
      const result = await deps.run(deviceId, 'screen_shot', {}, { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 40_000 });
      if (!result.ok || !result.image) return { output: `Error: ${result.output || 'the device did not return a screenshot'}` };
      const dir = path.join(ctx.dataDir, 'device-shots');
      fs.mkdirSync(dir, { recursive: true });
      const name = `${deviceId}-${Date.now()}.png`;
      const bytes = Buffer.from(result.image, 'base64');
      fs.writeFileSync(path.join(dir, name), bytes);
      const url = `/api/device/shots/${encodeURIComponent(name)}`;
      return {
        output: `${result.output}\n![device screen](${url})\nOpen it at ${url}`,
        data: { url, bytes: bytes.length },
        // The picture itself, so the next turn is aimed rather than guessed.
        image: toolImage(bytes, 'image/png', 'screenshot of the paired computer screen', url),
      };
    },
  };

  const windows: AgentTool = {
    name: 'device_windows',
    description:
      'List the windows open on the paired computer, or focus one by (part of) its title. Listing is read-only; focusing brings an app to the front on the user’s own machine, so it asks first. Use it to find the app the user means before clicking blindly.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"list" (default) or "focus".' },
        name: { type: 'string', description: 'Part of the window title to focus, when action is "focus".' },
      },
    },
    kind: 'read',
    modes: ['plan', 'build'],
    // Focusing is an action on the user's own machine - it takes the screen away
    // from whatever they were doing - so it carries the write kind and the
    // approval that goes with it. Listing windows changes nothing and stays read.
    preview: async (args) =>
      str(args, 'action') === 'focus'
        ? { title: 'Focus a window', summary: `Bring "${str(args, 'name')}" to the front`, kind: 'write' as const }
        : { title: 'Device windows', summary: 'List open windows', kind: 'read' as const },
    execute: async (args, ctx) => {
      const deviceId = await needDevice(ctx);
      const result = await deps.run(
        deviceId,
        'windows',
        { action: str(args, 'action') || 'list', name: str(args, 'name') },
        { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 25_000 },
      );
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const mouse: AgentTool = {
    name: 'device_mouse',
    description:
      'Move, click, double-click, right-click, drag or scroll the mouse on the paired computer, in screen pixels. This acts on the user’s real machine, so it always asks first. Take a device_screenshot first and aim at what you see.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'move, click (default), double, right, drag or scroll.' },
        x: { type: 'number', description: 'Screen X in pixels.' },
        y: { type: 'number', description: 'Screen Y in pixels.' },
        toX: { type: 'number', description: 'Drag target X (action=drag).' },
        toY: { type: 'number', description: 'Drag target Y (action=drag).' },
        amount: { type: 'number', description: 'Scroll notches, negative scrolls up (action=scroll).' },
      },
      required: ['x', 'y'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: `Device mouse: ${str(args, 'action') || 'click'}`,
      summary: `${str(args, 'action') || 'click'} at ${str(args, 'x')},${str(args, 'y')}`,
      kind: 'write' as const,
      alwaysAsk: true,
    }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(
        deviceId,
        'mouse',
        {
          action: str(args, 'action') || 'click',
          x: Number(args?.x) || 0,
          y: Number(args?.y) || 0,
          toX: args?.toX,
          toY: args?.toY,
          amount: args?.amount,
        },
        { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 20_000 },
      );
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  const keys: AgentTool = {
    name: 'device_keys',
    description:
      'Type text or press a key combination on the paired computer (for example combo "ctrl+s" or "alt+tab"). This acts on the user’s real machine, so it always asks first. Click the field with device_mouse first so the text lands in the right place.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type.' },
        combo: { type: 'string', description: 'Key combination, e.g. "ctrl+s", "alt+tab", "Return".' },
      },
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: 'Device keys',
      summary: [str(args, 'text') && `type "${str(args, 'text').slice(0, 80)}"`, str(args, 'combo') && `press ${str(args, 'combo')}`].filter(Boolean).join(' · ') || 'Send keys',
      kind: 'write' as const,
      alwaysAsk: true,
    }),
    execute: async (args, ctx) => {
      const deviceId = await needInput(ctx);
      const result = await deps.run(
        deviceId,
        'keys',
        { text: str(args, 'text'), combo: str(args, 'combo') },
        { sessionId: ctx.sessionId, callId: ctx.callId, signal: ctx.signal, timeoutMs: 30_000 },
      );
      return { output: result.ok ? result.output : `Error: ${result.output}` };
    },
  };

  // Bound, not destructured: these are methods on the device service, and a
  // bare reference would lose the receiver they read their database from.
  const pilot = createDevicePilotTool({
    run: (id, kind, payload, opts) => deps.run(id, kind, payload, opts),
    inputEnabled: (id) => deps.inputEnabled(id),
  });

  return [screenshot, windows, mouse, keys, pilot];
}
