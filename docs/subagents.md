# SubAgents

One main agent that splits a task across parallel workers.

The main agent stays the decision maker. It writes the slices, the workers
execute their own slice and nothing else, and the main agent merges the results
into one answer.

## What a fan-out is

```
main run (the chat you are in)
  └── spawn_subagents { tasks: [A, B, C], concurrency: 3, timeout_seconds: 120 }
        ├── worker A → own session, own context, own tool set ─┐
        ├── worker B → own session, own context, own tool set ─┼─ all at the same time
        └── worker C → own session, own context, own tool set ─┘
  ← one tool result with every worker's state, answer, tokens and cost
```

## How it is built

| Piece | File | What it does |
| --- | --- | --- |
| `spawn_subagents` tool | `server/tools/subagentTools.ts` | The only entry point. Validates the slices, calls the orchestrator, formats the merged tool result. |
| Orchestrator | `server/agents/subagents.ts` | Concurrency pool, per-worker timeout, cost accounting, `subagent` events. |
| Runner support | `server/agent/runner.ts` | `RunOptions.subAgent` narrows the tool set, adds the sub-agent instructions, and refuses any tool outside the slice. |
| Events | `shared/types.ts` (`subagent`) | One event per change: the plan, each worker's state, the finished batch. |
| UI | `src/components/SubAgentPanel.tsx` | The list of workers with task, state, time, cost and result. |

There is no second runner. A worker is `AgentRunner.startRun` on a child
session, so it gets the same provider routing, tool permissions, compaction,
usage ledger and event stream as a normal chat.

## The guarantees

- **Provider-agnostic.** Nothing in the layer names a provider or model: a
  worker inherits the session's provider and model, so adding a provider later
  changes nothing here.
- **Concurrency cap.** Default 3, maximum 6 per fan-out, and at most 8 workers
  running across the whole instance.
- **Per-worker timeout.** Default 120 s, maximum 600 s. A worker that hits it is
  stopped and reported as `timeout`; the others keep running.
- **A failure stays local.** A worker that errors reports `failed` and the batch
  still returns the rest.
- **Cost is visible.** Each worker's tokens and cost are summed into the batch
  and shown in the panel, in the tool result, and in the usage ledger - the
  child sessions are marked `sub_agent = 1` so their spend is counted but they
  never appear as chats in the sidebar.
- **No hidden approval waits.** A worker cannot wait for a person, so an
  approval request inside a sub-agent is denied with a reason and the worker
  adapts instead of parking the batch.
- **Stopping the main run stops the workers.**

## When the main agent should use it

Good: "compare three options", "check these five files", "research these four
vendors", anything whose parts do not need each other's answers.

Bad: one sequential job, or slices that depend on each other's output.

## Watching it

The `subagent` events drive a panel above the composer: one card per fan-out,
one row per worker with its task, state (`queued`, `running`, `done`, `failed`,
`timeout`, `stopped`), duration, tool calls, cost and its result. The card also
shows wall-clock time against the sum of the workers' own durations, which is
what the same work would have cost one after another.
