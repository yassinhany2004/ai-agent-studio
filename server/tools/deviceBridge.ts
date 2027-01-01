/**
 * Routes tool execution to a paired local device.
 *
 * When a session targets a device (sessions.device_id), terminal and file tools
 * are executed on that machine by the worker the user is running there, instead
 * of in the server-side workspace. The bridge keeps the tools free of a hard
 * dependency on the device service.
 */
import type { ToolRuntime } from './types';

export interface DeviceRunner {
  run(
    deviceId: string,
    kind: 'terminal' | 'file_read' | 'file_write' | 'file_list',
    payload: Record<string, unknown>,
    opts: { sessionId?: string; callId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; error?: string }>;
  isOnline(deviceId: string): boolean;
}

let runner: DeviceRunner | null = null;

export function setDeviceRunner(next: DeviceRunner | null): void {
  runner = next;
}

export function deviceTarget(ctx: ToolRuntime): string | null {
  return ctx.deviceId || null;
}

/** Runs a job on the session's paired device. Throws a readable ToolError-ish message on failure. */
export async function runOnDevice(
  ctx: ToolRuntime,
  kind: 'terminal' | 'file_read' | 'file_write' | 'file_list',
  payload: Record<string, unknown>,
  opts: { timeoutMs?: number } = {},
): Promise<{ output: string; data?: any }> {
  const deviceId = ctx.deviceId;
  if (!deviceId) throw new Error('No paired device is targeted by this session.');
  if (!runner) throw new Error('Device support is not available on this server.');
  const result = await runner.run(deviceId, kind, payload, {
    sessionId: ctx.sessionId,
    callId: ctx.callId,
    timeoutMs: opts.timeoutMs,
    signal: ctx.signal,
  });
  if (!result.ok) {
    // The device service knows which half is offline (a phone and the computer
    // that owns it are different failures, and a live device on the account is
    // reached even when the chat still names an older row). Its own sentence
    // beats the generic one this bridge used to paste over it.
    const reason = result.error === 'ABORTED'
      ? 'Stopped by the user.'
      : result.output || (result.error === 'DEVICE_OFFLINE'
        ? 'The paired device is not connected. Start the worker on that machine and try again.'
        : 'The device job failed.');
    return { output: `Error: ${reason}` };
  }
  return { output: result.output || '(no output)' };
}
