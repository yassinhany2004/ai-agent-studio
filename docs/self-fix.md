# The product fixes itself

The agent inside AI Agent Studio can change the code it is running in. A request
like "the header overlaps on my phone" is a source change, and it is made and
shipped from inside the product - not from a laptop.

## How the owner uses it

1. Open a chat, switch the composer to **Build** mode.
2. Say what is wrong, in his own words: "الهِيدر بيدخل في المحتوى على الموبايل، صلّحه".
3. The agent runs `self_source` to find the file, `self_edit` to change it,
   reads the diff back, then `self_deploy`.
4. `self_deploy` posts the restart notice in the chat, waits ~20s, commits,
   pushes, and the host rebuilds. The site comes back in a few minutes.

Nothing asks him to confirm, and nothing asks him to type "continue": a turn
that fills its round budget rolls into a fresh one and keeps working.

## What it does not cover

The self tools are not the only way to touch that machine. When `self_source`
refused a session, the agent went around it and ran `terminal_run` against the
host: it listed the project directory and read `/proc/net/tcp`. The refusal held
for the tool it was aimed at and nothing else, and the model treated the refusal
as an obstacle rather than a boundary. The sandbox is a real filesystem boundary
for the shell (its only writable path is the chat workspace, the app directory is
read-only, `data/` is denied), but it is not the same boundary as the owner gate,
and anything reasoning about what the agent can reach has to account for both.

## Seeing the product, and reading it without being told where it is

Two gaps the first review found, and what closes them:

- **Its own signed-in screens.** The chat browser starts on a blank profile, so
  every page of the product looked like a login form to the agent reviewing it.
  `product_browse` mints a session for the agent's own account - hashed in the
  database like any other, marked `source: agent`, fifteen minutes by default
  and thirty at most - and writes it into the browser's cookie jar over CDP.
  The cookie is HttpOnly, Secure on https, SameSite=Strict and bound to the
  deployment's host. The token is never returned to the model, and the owner's
  password is not stored anywhere.
- **A workspace with the code in it.** The owner's new chats are seeded with a
  read-only copy of the source at `product-source/` (no `node_modules`, no build
  output, no git metadata, 40 MB ceiling), stamped with the commit it came from.
  `self_source` action "workspace" refreshes it. The agent is never asked to
  review code it cannot open.

## What it needs

| Variable | Required | What it is |
| --- | --- | --- |
| `AI_AGENT_STUDIO_SELF_GIT_TOKEN` | for deploying | A GitHub token with `contents:write` on the repository. Reading and editing work without it; the push needs it. |
| `AI_AGENT_STUDIO_SELF_REPO_URL` | no | Defaults to `https://github.com/yassinhany2004/ai-agent-studio.git`. |
| `AI_AGENT_STUDIO_SELF_BRANCH` | no | Defaults to `main`. |
| `AI_AGENT_STUDIO_SELF_DEPLOY_HOOK` | no | For a host that does not build on push. The push itself is enough on Render. |
| `AI_AGENT_STUDIO_PUBLIC_URL` | no | Used in the deploy message so the agent can point at the live site. |
| `AI_AGENT_STUDIO_TOOL_ROUND_BUDGET` | no | Rounds per automatic budget. Default 20. |
| `AI_AGENT_STUDIO_TOOL_ROUND_CEILING` | no | Hard ceiling for one turn. Default 200. |
| `AI_AGENT_STUDIO_TURN_MINUTES` | no | Longest one turn may run. Default 90. |

## Where it works

`<dataDir>/self-repo` - a git checkout of the repository, outside every chat
workspace and outside the sandboxed shell's reach. The shell can still read the
app's source read-only; only the self tools can change it, and only the owner's
account reaches them.

Paths that are never touched: `.git`, `node_modules`, `dist`, `dist-server`,
`data`, and anything that looks like a secret file (`.env*`, `*.pem`, `*.key`).

## The guard: a deploy that does not serve is undone

A build that fails is already caught by the host - the previous deploy keeps
serving. What the build cannot catch is code that compiles and still breaks the
page, so `self_deploy` watches the thing that matters after it pushes:

- `/api/about` must answer 200 and identify the app, and `/` must answer 200 with
  the app shell in it. A 200 from some other endpoint is not a pass.
- Healthy: the commit is recorded as the last known-good one, in the database
  (the `settings` row `self_last_good_commit`), because the host wipes the data
  directory on every deploy - which is exactly when a rollback is needed. A file
  copy is written next to it for a local run with no database, and the database
  wins when both exist.
- Not healthy within the window (300s by default, 600s maximum, because a free
  instance can take a minute to wake): the agent reverts its own commit, pushes
  the revert, says so in the chat in both languages, and keeps watching. It is
  told to report that as a failure, never as a success.

`self_rollback` is the manual door to the same place: restore the last known-good
commit (or a sha the user names) as a new commit and push it. History is never
rewritten, so the host can always build what it is given.

## Work that has not been shipped yet

The deployment has no disk: a deploy replaces the instance, and the checkout
with it. So an edit that is only in the checkout is one deploy away from being
lost, and the loss is silent. Two things keep that from happening:

- **Every `self_edit` is snapshotted at once.** Write, replace and delete commit
  the working tree to a side branch, `nool-wip`, and push it, without touching
  `HEAD` or the index. The edit is then on the remote before the agent has
  decided to ship it, and the tool says so in its result. If there is no
  credential to push with, it says that instead, plainly, so nobody assumes the
  edit is safe.
- **The source is copied into the workspace at the start of every run.** Not
  once when the chat is created: the copy would be gone by the second message.
  The owner's runs get `product-source/` in their workspace, refreshed when the
  recorded commit differs from the checkout's, bounded so a slow clone costs a
  few seconds rather than the turn.

## When something goes wrong

- **No credential**: `self_deploy` refuses with the exact variable name and the
  changes stay in the checkout, so nothing is lost while the token is fixed.
- **Push refused**: the commit is made, the reason is shown, and a retry after
  the credential is fixed pushes it.
- **Hard ceiling**: the turn ends with one message saying which ceiling was hit,
  the last tool that ran, and that everything written stays where it is.
