/**
 * Schedule tools: the agent sets its own wake.
 *
 * A schedule is a prompt plus a time. When it fires, the prompt is injected into
 * this same conversation as a message and a normal run starts, so the answer
 * lands where the user is already looking. Rows live in Postgres and a server
 * ticker fires them, which means the browser tab does not need to be open.
 */
import type { AgentTool, ToolRuntime } from './types';
import type { ScheduleService } from '../schedule/service';

function need(ctx: ToolRuntime): ScheduleService {
  const svc = (ctx as any).schedules as ScheduleService | undefined;
  if (!svc) throw new Error('Scheduling is not available on this server.');
  return svc;
}

function describe(ts: number): string {
  return new Date(ts).toLocaleString('en-GB', { timeZone: 'UTC', hour12: false }) + ' UTC';
}

export function createScheduleTools(schedules: ScheduleService): AgentTool[] {
  const create: AgentTool = {
    name: 'schedule_wake',
    description:
      'Schedule this conversation to wake itself later. Give in_minutes for a one-shot ("in 30 minutes") or every_minutes for a repeating check (minimum 5). When it fires, your prompt is added to this chat as a message and you run again, so write the prompt as an instruction to yourself. The result lands in this conversation even if the user closed the tab.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to do when it wakes, written as an instruction to yourself.' },
        in_minutes: { type: 'number', description: 'Fire once, this many minutes from now.' },
        every_minutes: { type: 'number', description: 'Repeat every N minutes (minimum 5). Leave empty for one-shot.' },
      },
      required: ['prompt'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({
      title: 'Schedule a wake',
      summary: `${args?.every_minutes ? `every ${args.every_minutes} min` : `in ${args?.in_minutes ?? 10} min`}: ${String(args?.prompt ?? '').slice(0, 160)}`,
      kind: 'write' as const,
    }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const every = Number(args?.every_minutes) || 0;
      const row = await svc.create({
        sessionId: ctx.sessionId,
        ownerId: ctx.ownerId ?? null,
        prompt: String(args?.prompt ?? ''),
        inMinutes: Number(args?.in_minutes) || (every > 0 ? every : 10),
        intervalMinutes: every,
      });
      return {
        output: `Scheduled ${row.kind === 'cadence' ? `every ${row.intervalMinutes} minutes` : 'once'} for ${describe(row.nextFireAt)} (id ${row.id}). The result will appear in this chat.`,
        data: row,
      };
    },
  };

  const list: AgentTool = {
    name: 'schedule_list',
    description: 'List the schedules set in this conversation, with when each one fires next.',
    parameters: { type: 'object', properties: {} },
    kind: 'read',
    modes: ['plan', 'build'],
    preview: async () => ({ title: 'List schedules', summary: 'Show this chat’s schedules' }),
    execute: async (_args, ctx) => {
      const svc = need(ctx);
      const rows = await svc.list(ctx.sessionId);
      if (!rows.length) return { output: 'No schedules in this conversation.' };
      return {
        output: rows
          .map((r) => `${r.id} · ${r.kind === 'cadence' ? `every ${r.intervalMinutes} min` : 'once'} · next ${describe(r.nextFireAt)} · ${r.prompt.slice(0, 120)}`)
          .join('\n'),
        data: rows,
      };
    },
  };

  const cancel: AgentTool = {
    name: 'schedule_cancel',
    description: 'Cancel one schedule in this conversation by its id (from schedule_list).',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Schedule id, e.g. sch_ab12cd34ef56.' } },
      required: ['id'],
    },
    kind: 'write',
    modes: ['build'],
    preview: async (args) => ({ title: 'Cancel schedule', summary: String(args?.id ?? ''), kind: 'write' as const }),
    execute: async (args, ctx) => {
      const svc = need(ctx);
      const ok = await svc.cancel(ctx.sessionId, String(args?.id ?? ''));
      return { output: ok ? 'Schedule cancelled.' : 'No schedule with that id in this conversation.' };
    },
  };

  return [create, list, cancel];
}
