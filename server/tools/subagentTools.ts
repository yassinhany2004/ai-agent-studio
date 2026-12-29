/**
 * The `spawn_subagents` tool: the main agent's way to fan work out.
 *
 * It is a normal tool, so it shows up in the activity timeline, obeys the same
 * permission rules, and returns one tool result. What it returns is the merged
 * picture of every worker: its state, its answer, what it cost, and how long the
 * fan-out took against doing the same slices one after another.
 */
import type { SubAgentBatchInput } from '../agents/subagents';
import type { SubAgentBatchView } from '../../shared/types';
import { SUBAGENT_DEFAULT_CONCURRENCY, SUBAGENT_MAX_CONCURRENCY, SUBAGENT_MAX_TASKS } from '../agents/subagents';
import { ToolError, type AgentTool, type ToolResult, type ToolRuntime } from './types';

export interface SubAgentToolDeps {
  run: (input: SubAgentBatchInput) => Promise<SubAgentBatchView>;
}

function summarise(batch: SubAgentBatchView): string {
  const lines: string[] = [];
  const done = batch.items.filter((i) => i.state === 'done').length;
  const failed = batch.items.filter((i) => i.state === 'failed' || i.state === 'timeout' || i.state === 'stopped').length;
  lines.push(
    `${batch.items.length} sub-agents ran with a cap of ${batch.concurrency}. ${done} finished, ${failed} did not. ` +
      `Wall clock ${Math.round((batch.wallMs || 0) / 100) / 10}s; one after another they took ${Math.round((batch.sequentialMs || 0) / 100) / 10}s in total. ` +
      `Cost ${(batch.usage?.cost || 0).toFixed(4)} (${batch.usage?.totalTokens || 0} tokens).`,
  );
  for (const item of batch.items) {
    lines.push('');
    lines.push(`### ${item.index + 1}. ${item.label} — ${item.state}${item.durationMs ? ` in ${Math.round(item.durationMs / 100) / 10}s` : ''}${item.steps ? `, ${item.steps} tool call${item.steps === 1 ? '' : 's'}` : ''}`);
    lines.push(`Task: ${item.task}`);
    if (item.result) lines.push(`Result:\n${item.result}`);
    if (item.error) lines.push(`Note: ${item.error}`);
  }
  lines.push('');
  lines.push('Now merge these into the user-facing answer. Do not paste them raw; reconcile overlaps and say what each slice found.');
  return lines.join('\n');
}

export function createSubAgentTools(deps: SubAgentToolDeps): AgentTool[] {
  const spawn: AgentTool = {
    name: 'spawn_subagents',
    description:
      'Split a task into independent slices and run them in parallel as sub-agents, then get their results back to merge. ' +
      'Each sub-agent gets its own context and its own tool set, works at the same time as the others, and returns a result. ' +
      'Use it when a request has parts that do not depend on each other (compare several options, research several sources, check several files or apps), ' +
      'so the work finishes in about the time of the slowest slice instead of the sum. Do not use it for one sequential job, or for slices that need each other\'s answers. ' +
      'You stay the decision maker: you write the slices, you merge what comes back.',
    kind: 'network',
    modes: ['build', 'plan'],
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: SUBAGENT_MAX_TASKS,
          description: 'The slices to run in parallel. Each one is a self-contained instruction with everything that worker needs to know.',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string', description: 'Exactly what this sub-agent should do, and what to return.' },
              label: { type: 'string', description: 'Two or three words naming the slice, shown in the UI.' },
              tools: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional: only these tools. Leave empty to let the worker use the normal set for the mode.',
              },
            },
            required: ['task'],
          },
        },
        concurrency: {
          type: 'integer',
          minimum: 1,
          maximum: SUBAGENT_MAX_CONCURRENCY,
          description: `How many workers may run at once (default ${SUBAGENT_DEFAULT_CONCURRENCY}).`,
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 5,
          maximum: 600,
          description: 'Per-worker limit. A worker that hits it is stopped and reported as timed out; the others keep going.',
        },
      },
      required: ['tasks'],
    },
    async preview(args) {
      const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
      const lines = tasks.slice(0, SUBAGENT_MAX_TASKS).map((t: any, i: number) => `${i + 1}. ${String(t?.label || '').trim() || `#${i + 1}`}: ${String(t?.task || '').slice(0, 160)}`);
      return {
        title: `Fan out ${tasks.length} sub-agent${tasks.length === 1 ? '' : 's'}`,
        summary: tasks.length ? `Running in parallel, cap ${Math.min(Number(args?.concurrency) || SUBAGENT_DEFAULT_CONCURRENCY, tasks.length)}.` : 'No slices given.',
        details: lines.join('\n'),
        kind: 'network',
      };
    },
    async execute(args, ctx: ToolRuntime): Promise<ToolResult> {
      const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
      if (!tasks.length) throw new ToolError('spawn_subagents needs a non-empty "tasks" array.');
      const timeoutSeconds = Number(args?.timeout_seconds);
      const batch = await deps.run({
        parentSessionId: ctx.sessionId,
        parentRunId: ctx.runId,
        tasks: tasks.map((t: any) => ({ task: String(t?.task || ''), label: String(t?.label || ''), tools: Array.isArray(t?.tools) ? t.tools.map(String) : undefined })),
        concurrency: Number(args?.concurrency) || undefined,
        timeoutMs: Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? Math.round(timeoutSeconds * 1000) : undefined,
        signal: ctx.signal,
      });
      return {
        output: summarise(batch),
        data: {
          batchId: batch.batchId,
          wallMs: batch.wallMs,
          sequentialMs: batch.sequentialMs,
          concurrency: batch.concurrency,
          usage: batch.usage,
          items: batch.items.map((i) => ({ index: i.index, label: i.label, state: i.state, durationMs: i.durationMs, steps: i.steps, usage: i.usage, error: i.error })),
        },
      };
    },
  };
  return [spawn];
}
