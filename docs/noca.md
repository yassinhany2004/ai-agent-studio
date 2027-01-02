# NOCA, and what of it belongs here

NVIDIA's [NOCA](https://github.com/NVIDIA/NOCA) (Apache-2.0) is a toolkit for
researching secure computer use: a Go CLI provisions a target VM, starts HTTPS
services on it for computer, browser and terminal, creates an
[OpenShell](https://github.com/NVIDIA/OpenShell) sandbox on the operator's host,
and runs a Python agent (Pydantic AI) inside that sandbox. The agent plans,
executes through profiles (`computer_use`, `browser_use`, `terminal_use`) and
assesses its own result against the task requirements.

This note is what we took, what we did not, and why - written after reading the
repository's README, `docs/architecture.md`, `docs/cli-protocol-spec.md`,
`docs/controllers.md`, `docs/router-guardrails.md` and
`agent/docs/architecture.md`.

## What ported, and where it lives now

| NOCA idea | What it is there | What it is here |
| --- | --- | --- |
| **Approval before anything that changes the target** | Every non-read computer action, every command not known to be read-only, every browser call and every MCP tool call waits for a human. `--approve-tools` pre-approves a whole task; a recovered task drops it. An approval covers the exact action and arguments proposed. | The tool loop already gates `write`, `shell` and `destructive` kinds behind `approval_request`, and the decision is per call, not per tool name. See `server/agent/runner.ts` (the permission and approval section). |
| **A recorded trail you can inspect afterwards** | Task state and execution events are persisted; `noca task events --after SEQ` reads them incrementally, and traces are published for research. | `server/agents/actions.ts`: one durable row per tool call - what was proposed (arguments digested, secrets redacted), the decision and who made it, and the outcome. `GET /api/agents/:id/actions` reads it. The Live Screen was already the live view; this is the part that survives the tab. |
| **Incremental event polling** | Events are read by sequence number, so a watcher resumes from the last one it saw. | The event bus already persists per session and the SSE stream replays from a cursor; the action trail uses the same idea with `created_at` ordering and a limit. |
| **Profiles rather than one god-tool** | Separate tool sets per profile, and browser steps cannot run commands. | The Studio's tools are already split by kind and mode (`read`/`write`/`shell`/`network`/`destructive`, `chat`/`plan`/`build`), and a persona can deny a whole kind. |
| **Per-model compatibility settings** | `schema_compatibility = "tagged_unions"`, `coordinate_scale` (pixels or grid), `omit_tool_patterns` for providers that reject regexes, `constrained_planner_schema`, and separate models per role. | Partly: the provider adapters already handle OpenAI-compatible, Anthropic and Gemini shapes and retry without unsupported schema features where needed. The coordinate-scale idea does not apply yet - nothing here returns screenshot coordinates to a model - and it is the piece to take if the Studio ever gets a click-by-coordinate tool. |
| **Router keeps credentials out of the agent** | A local router holds provider keys and the sandbox reaches it over a fixed endpoint. | Already the case in a different form: keys live encrypted in the vault and never enter a prompt or a tool result. |

## What cannot port, and why

- **The sandbox.** NOCA's security story rests on OpenShell: a Docker-backed
  sandbox with filesystem and network policy, plus a Landlock write guard for
  commands the agent runs on its own side. The hosted Studio is a single 512 MB
  container. There is no room for a nested sandbox, and a sandbox that is not
  really isolated is worse than none, because it invites trust it cannot keep.
- **The target VM.** NOCA provisions a machine (Multipass or SSH) and runs three
  FastAPI controllers on it. The Studio already has the equivalent in a lighter
  form: a paired device worker and a hosted browser. That is the honest
  substitute - a target that already exists, driven through the tools that
  exist.
- **The Go CLI, the OpenShell gateway and the VM lifecycle.** These are an
  operator's tooling for running experiments across many machines. Porting them
  would be porting a lab, not a feature.

## What it would cost to run properly

A faithful NOCA deployment is: one machine for the sandbox host (Docker, the
OpenShell gateway, the router) and one target machine per experiment, with the
agent container pulled from `ghcr.io/nvidia/noca`. In practice that is a 2-4 GB
host plus a VM, and it earns its keep only if the point is running many
computer-use experiments with isolation between them. On a paid single instance
(2 GB, a background worker) the Studio could hold a real browser session and a
queue, but not a sandbox boundary.

## What was built instead

The part a user can feel: computer and browser control that asks before it acts
and leaves a record. The approval gate existed; the record did not. `agent_actions`
closes that gap, and the `computer-use-with-approvals` skill describes the
practice - read before acting, one action at a time, an approval covers exactly
what was shown, never retry what may have succeeded.
