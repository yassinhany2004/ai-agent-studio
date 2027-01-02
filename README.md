# AI Agent Studio

A local-first, mobile-first AI agent workspace with a **dedicated application reverse-engineering lab**. It runs as an installable PWA (Arabic RTL + English LTR) backed by a local Node.js server, SQLite, and encrypted key storage.

> **Highest-priority capability:** application reverse engineering — inspecting and statically scanning APK / XAPK / APKS / APKM / JAR / AAR / IPA / ZIP / DEX files, extracting metadata, permissions, URLs, endpoints, domains, SDKs, frameworks, risk signals and masked secrets, plus streaming decompilation with `jadx` / `apktool`.

---


## Storage: SQLite by default, Postgres when hosted

The studio keeps everything in a SQLite file under `AI_AGENT_STUDIO_DATA_DIR` (default `./data`).
On a host with an ephemeral disk, set `DATABASE_URL` to a Postgres connection string and every
table moves there instead, so chats, personas, skills, providers and usage survive restarts:

```
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
```

Optional: `AI_AGENT_STUDIO_DB_SCHEMA` keeps the tables in their own Postgres schema.
Uploaded files, session workspaces and skill folders still live on the local disk either way.

### Rendered films

A film the video toolset renders is written to `<dataDir>/videos` and, in the same step, to a
`videos` row in the database (the MP4 as base64, so one schema serves SQLite and Postgres). The
file is the fast path; the row is what keeps a link working after a deploy on a host whose disk
is ephemeral. `GET /api/video/:id.mp4` serves the file while it is still on disk and the stored
bytes when it is not, and the film list merges the two.

### Hosted agent browser (optional)

The agent screen runs at a hosted browser service, not in this container: a headless
Chromium here measured 431 MB idle against a 512 MB instance, so it does not fit.
Set a provider key and the Screen tab turns on; leave it unset and the feature reports
`not_configured` and stays out of the way.

```
SCREEN_BROWSER_PROVIDER=steel          # steel (default) or browserbase
STEEL_API_KEY=...                      # Steel, project-scoped key
BROWSERBASE_API_KEY=...                # only for the browserbase provider
BROWSERBASE_PROJECT_ID=...             # only for the browserbase provider
SCREEN_MAX_SESSION_MINUTES=12          # our own cap, below the plan's session limit
SCREEN_MAX_CONCURRENT=3                # sessions open at once
SCREEN_IDLE_GRACE_SECONDS=60           # keep a session this long after the last viewer leaves
```

Sessions are created on demand when someone opens an agent's screen, closed when the last
viewer leaves or the cap is reached, and released at the provider. The share link is
read-only: it subscribes to frames and never accepts input.

### OpenAI-compatible providers from env

`COARENA_API_KEY`, once set, is usable as an OpenAI-compatible provider at
`https://coarena.ai/api/v1`; inside the terminal the Codex harness can use it through
`OPENAI_BASE_URL` and `OPENAI_API_KEY`.

## Highlights

### Reverse-Engineering Lab (first-class feature)
- **RE Lab page** with upload, workspace path input, inspect, deep scan, saved reports, report viewer and Markdown export.
- **Supported upload types:** `.apk .xapk .apks .apkm .jar .aar .ipa .zip .dex` (max upload size 300 MB).
- **Inspection (`re_inspect_app` / `POST /api/re/inspect`):** file type, size, SHA-256, package name, app label, version name/code, min/target SDK, 26+ permissions, DEX count, ZIP entry count, assets count, native ABIs and libraries, exported components, debuggable / allowBackup / usesCleartextTraffic flags, bundle split info.
- **Deep scan (`re_scan_app` / `POST /api/re/scan`, `/api/re/scan-upload`):** URLs, API endpoints, domains, SDK signatures (Firebase, AdMob, OkHttp, Retrofit, React Native, Flutter, Adjust, AppsFlyer, Sentry, etc.), frameworks, hardening/protector signals, risk signals and **masked** secret findings (Google API keys, AWS keys, private keys, tokens). Raw secret values are never written to reports or returned by the API.
- **Streaming decompilation (`re_decompile_app`):** `jadx` (DEX → Java), `apktool` (resources + smali), or both, streaming terminal output line-by-line into the Live Screen. Requires the tools on `PATH` (or `JADX_BIN`, `APKTOOL_BIN`, `AAPT_BIN`, `KEYTOOL_BIN`).
- **Reports:** saved as JSON + Markdown under `<session-workspace>/re-reports/`; browse, open and delete them from the UI or API. Uploaded files are stored under `<session-workspace>/re-uploads/` with duplicate-name deduplication.
- **RE agent persona & skill:** `builtin-reverse-engineer-en` / `builtin-reverse-engineer-ar` personas and the seeded `apk-re-triage` skill. RE tools are available to the agent in **Plan** and **Build** modes (scan/decompile only in Build mode).
- **Safety:** static analysis and decompilation only. `re_scan_app` is classified as a read tool (it only saves generated report copies under `re-reports/`), `re_inspect_app` is available in Plan and Build modes, `re_scan_app` is Build-mode-only, and `re_decompile_app` is a write-kind Build-mode tool governed by the session/persona approval rules. Destructive or overwriting file actions always require explicit approval.
- **Tool status:** `GET /api/re/tools` reports availability/version of `jadx`, `apktool`, `aapt`, `keytool`, `java` (detection is cached for 60 s and never blocks Settings).

### Multi-provider AI
- **Protocols:** OpenAI-compatible (OpenAI, OpenRouter, Groq, Ollama/LM Studio, etc.), Anthropic Claude, Google Gemini. Each adapter has correct request shape, response parsing, SSE streaming, tool-call encoding/decoding and error mapping.
- **Providers page:** add any provider with name, base URL, API key and protocol; test connection with Arabic + English result messages; auto-fetch `/models` after entering a key, with searchable model picker and manual model-ID entry.
- **Per-model settings:** display name, context window, max output tokens, temperature, max tokens, top-p, streaming, tool calling, input/output price per 1M tokens.
- **Key security:** API keys are encrypted at rest with **AES-256-GCM** (`server/crypto.ts`). The UI/API only ever expose `hasKey` and a masked hint (e.g. `••••••••4321`). Keys are never logged, hardcoded or returned in plaintext.

### Agent workspace
- **Three modes:** `Chat` (no tools), `Plan` (read-only inspection tools), `Build` (full tool set).
- **Tools:** `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `delete_path`, `run_command`, `web_fetch`, `web_search`, `load_skill`, `read_skill_resource`, `re_inspect_app`, `re_scan_app`, `re_decompile_app`.
- **Permission system:** per-persona base permissions, per-session overrides, and an approval gate showing the exact tool/action, arguments and diff/output preview. Destructive actions (`delete_path`, detected destructive shell commands, etc.) always ask and cannot be auto-remembered. “Remember” stores an `allow` override only when the action is not `alwaysAsk`.
- **Workspaces & sessions:** multiple projects and sessions, search, rename, delete, JSON export/import and Markdown export/import. Everything is stored locally in `node:sqlite` (`<dataDir>/studio.db`); there is no telemetry.
- **Safety rails:** path-traversal protection for every file tool and resource read, output-size caps and truncation, command timeouts, SSRF guard for `web_fetch` and skill URL import, HTML-to-text sanitisation, and markdown rendered without raw HTML.

### Skills with mandatory progressive disclosure
- Import skills by **pasting SKILL.md**, **folder files**, **ZIP**, or **URL**; fields include name, description, instructions, version, enabled toggle and optional bundled resources.
- **Progressive disclosure is enforced at the prompt level:** the system prompt only receives the skills index (slug, name, version, description). Full instructions are injected only when a skill is explicitly invoked with `/skill-slug` or auto-selected by the local selector — at most one auto-selected skill per message, and never for skills not allowed by the active persona.
- Bundled resources can be read safely with `read_skill_resource` (path traversal rejected).
- Seeded skills: `apk-re-triage`, `web-app-builder`, `web-design-engineer`, `code-review`.
- Curated web-design skill packs downloaded from public GitHub repositories are bundled under `design-skills/` (with sources and licenses): `web-design-engineer` (ConardLi/garden-skills), `web-design` (xiaopu-ai/web-design), `refactoring-ui` (edisonmbli/refactoring-ui-skill) and `frontend-design` (anthropics/skills). At seed time their `SKILL.md` files are attached to the built-in `web-design-engineer` skill as four `references/*.md` resources, read on demand through `read_skill_resource` (progressive disclosure preserved).

### Plugins

A plugin is a JSON manifest that adds slash commands to the composer, tools the
agent can call, prompt packs, and MCP servers connected while it is enabled. A
tool is declarative — a text template or one HTTPS request — so a plugin never
runs code on the server, and every plugin declares the permissions it needs
before it can be enabled. Install from a file, a link, or the built-in catalog in
**Settings → Plugins**; disabling a plugin removes its commands and tools again.

The format, the permission list and a worked example live in
[`docs/plugins.md`](docs/plugins.md) and [`plugins/hello-world`](plugins/hello-world).

### Token optimization
- Live token estimates per message/session and USD cost from provider usage + model pricing.
- **Automatic compaction:** triggers when the active conversation exceeds **62%** of the conversation budget, folds older messages at a user-message boundary, keeps ~**34%** most recent context and writes a summary into a persistent **memory block** (max 5000 chars). Uses a small utility model when configured, otherwise a deterministic extractive summary — zero extra requests.
- Tool outputs are truncated/summarised with file paths and key lines preserved.
- **Prompt caching:** Anthropic explicit ephemeral `cache_control` breakpoints; OpenAI-compatible and Gemini rely on provider-side automatic/implicit prefix caching.
- **Local exact-match cache** for identical utility requests (`cache_enabled`, with clear-cache action).
- **Smart utility routing:** automatic selection of the cheapest configured “small” model (mini/flash/haiku/small/lite/nano/tiny/Nb) for chat titles and compaction summaries, explicit provider+model choice, or **Off** (local heuristics only).
- **Per-session budget** with 80%/90% warnings and hard stop at 100% (keeps history valid by recording unexecuted tool calls).
- **Usage dashboard:** today, last 7 days, all time, per-provider, per-model, per-purpose and 7-day chart.

### Live Screen
- Split right-hand panel on desktop, tabbed bottom sheet on mobile.
- Real-time status (thinking, calling tool, waiting approval, done/stopped/error), every tool call with arguments and output, streamed terminal lines, file diffs, sandboxed iframe preview for built HTML, timestamped timeline, plus a files tab.
- **Filters** (all / tools / files / terminal), **pause/resume** view (buffers new events), **stop agent**, and **replay** of the persisted session log.
- Only real events and real model deltas are shown — no fabricated hidden reasoning.

### Personas
- CRUD + duplicate + JSON import/export.
- Seeded presets in **English and Arabic**: General Assistant, Senior Developer, Code Reviewer, Teacher, Writer, Data Analyst, plus Reverse Engineer (total 14 built-ins).
- Template variables `{{user_name}}`, `{{language}}`, `{{date}}`.
- Switch persona mid-session without losing conversation history.

### UI/UX & PWA
- **Aurora redesign:** animated cosmic backdrop (drifting aurora blobs, blueprint grid, twinkling canvas particles, shooting stars, grain + vignette) that pauses when hidden and respects `prefers-reduced-motion`.
- **3D AI mascot (“Robo”):** a real Three.js character (glossy pearl head, glowing visor eyes, cheeks, antenna, orbit rings and sparkles) rendered on a transparent canvas. It reacts to the pointer, waves, blinks, hops when poked, and appears large in the chat hero, on the splash screen, and as a minimizable floating companion with bilingual quips. Has a WebGL fallback and pauses off-screen.
- **Glassmorphism design system:** rebuilt tokens with local variable fonts (`Space Grotesk`, `Manrope`, `Cairo` for Arabic — no remote CDN needed), glass sidebar/topbar/composer, gradient borders, glowing primary actions, richer light theme, and restyled cards across every page.
- Dark and light themes, full Arabic (RTL) / English (LTR) switching with a flat typed i18n dictionary.
- Mobile-first layout: bottom navigation, responsive sidebar, composer with attachments, streaming markdown, code blocks with copy buttons, toasts, confirm dialogs, loading skeletons, empty states, accessibility labels.
- Keyboard shortcuts: `Ctrl/Cmd+K` search, `Ctrl+N` new chat, `Ctrl+B` sidebar, `Ctrl+L` live panel, `Alt+1…6` views (Chat, RE Lab, Skills, Personas, Usage, Settings), `?` help, `Esc` close.
- Installable PWA: manifest + icons + service worker that never caches `/api/*` or SSE streams.

---

## Quick start

**Requirements:** Node.js **22.x** (uses the built-in `node:sqlite`; verified on Node v22.23.2) and npm. For reverse-engineering features, install `jadx`, `apktool`, `aapt` (Android build-tools), `keytool` and `java`.

```bash
cd /home/AI-AGENT-STUDIO
npm install

# Development (server on :8787, Vite on :5173 with /api proxy)
npm run dev

# Production build + local server
npm run build
npm start
# → http://127.0.0.1:8787

# Optional: build the signed Android WebView wrapper (no Gradle required;
# requires java 17, keytool, aapt2, python3 + Pillow and the system framework-res)
bash scripts/build_apk.sh
# → android/build/output/ai-agent-studio-1.0.0.apk
```

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_AGENT_STUDIO_DATA_DIR` | `./data` | SQLite database, workspaces, skill files, master key |
| `AI_AGENT_STUDIO_MASTER_KEY` | generated | 32-byte hex/base64 key for AES-256-GCM; otherwise `<dataDir>/master.key` is created with mode `0600` |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | Server bind address |
| `TAVILY_API_KEY` | — | Fallback web-search key (can also be saved in Settings, encrypted) |

First-run flow:
1. **Settings → Providers & Models:** add a provider, paste its key, test connection, fetch models (or add a model ID manually).
2. **Settings → Optimization:** optionally pick a utility provider/model (auto by default).
3. **Chat:** pick a model, choose Chat/Plan/Build, and start. Use the **RE Lab** view for APK work.

---

## Reverse-engineering workflow

1. Open **RE Lab** (`Alt+2`) or the dedicated **Reverse Engineer** persona.
2. Upload an APK/bundle (or type a workspace-relative path), then **Inspect** or **Scan**.
3. Read the report: metadata, permissions, URLs/endpoints, SDKs, frameworks, risk signals and masked secrets; export/copy the generated Markdown.
4. For code, use the **agent** in Build mode (RE tools included) and ask it to decompile with jadx/apktool; terminal output streams live.
5. Saved reports live in the session workspace under `re-reports/` and can be reopened or deleted in the UI.

**Verified on real files (read-only, never copied into the repo):**
- `/home/work/aiseek/base.apk` (84 MB, package `ai.chatbot.ask.chat.deep.seek.assistant.search.free`): detected APK, label “AI Seek”, version `2.9.5-26081987`, minSdk 24 / targetSdk 35, 26 permissions, 8 DEX files, 1769 ZIP entries, 484 assets, allowBackup `true`; deep scan found ~300 URLs, 35 endpoints, 196 domains, 29 SDK signals, 1 secret finding and 5 risk signals (from 111 scanned entries).
- `/home/work/aiseek/split_config.ar.apk`: detected as APK, inspected and scanned successfully.

---

## Architecture

```
shared/        Types, token estimation/pricing, constants
server/
  index.ts     Entry point (config, DB, app, listen)
  app.ts       Express REST + SSE routes, static SPA serving
  db.ts        node:sqlite schema and queries (StudioDB)
  sqlite.ts    createRequire wrapper for the experimental node:sqlite builtin
  crypto.ts    AES-256-GCM vault
  events.ts    EventBus: persisted events with per-session seq + ephemeral deltas
  seed.ts      Built-in personas and skills
  transfer.ts  Session JSON/Markdown export and Markdown import parser
  providers/   openai.ts, anthropic.ts, gemini.ts, sse.ts, service.ts, types.ts, errors.ts
  skills/      parser.ts, engine.ts, selection.ts (progressive disclosure)
  tools/       file, shell, web, skill and RE tools + path safety + output caps
  re/          analyzer.ts (inspect/scan/decompile, reports, tool detection)
  agent/       runner.ts (tool loop, approvals, budget), context.ts, compaction.ts
src/
  App.tsx, main.tsx, i18n.ts, api.ts, store.ts
  pages/       ChatPage, ReLabPage, SkillsPage, PersonasPage, UsagePage, SettingsPage
  components/  LivePanel, FilesPanel, Composer, ApprovalCard, Markdown, Sidebar, ...
  components/  AiMascot3D.tsx (Three.js mascot), BackgroundFX.tsx, MascotWidget.tsx, ...
  lib/         format, live-event reducer, dom/theme helpers
  styles/      index.css (design system), pages.css (views), redesign.css (Aurora glass theme)
design-skills/ Downloaded web-design reference skill packs (sources in SOURCES.md)
public/        manifest.webmanifest, sw.js, icons
tests/         Vitest suites (mocked local servers, synthetic APK, read-only real APKs)
scripts/       smoke.mjs (production build end-to-end smoke test)
```

- **Streaming contract:** `POST /api/sessions/:id/messages` returns `202 {ok, runId, message}`. All streaming goes over one SSE channel `GET /api/sessions/:id/live?after=<seq>`. Persisted events have monotonic per-session `seq`; ephemeral `assistant_delta` frames use `seq: 0` and are never stored. Replay is just the persisted event log.
- **Storage:** SQLite database `<dataDir>/studio.db`, per-session workspaces `<dataDir>/workspaces/...`, skills `<dataDir>/skills/...`.

---

## Testing & verification

```bash
npm run build        # typecheck + vite build + esbuild server bundle
npm test             # 8 Vitest files, 97 tests (local mocks only, no external network)
node scripts/smoke.mjs   # production-build smoke test on a free port with a temp data dir
```

**Latest verification results (2026-12-27):**
- `npm run build` → exit 0. Vite built `dist/index.html`, `dist/assets/index-*.css` (~159 kB, gzip ~31 kB), main `dist/assets/index-*.js` (~810 kB, gzip ~236 kB) and a lazy Three.js chunk `dist/assets/AiMascot3DScene-*.js` (~550 kB, gzip ~138 kB), plus local font subsets; server bundle `dist-server/index.js` (408.2 kB).
- `npm test` → **8 test files passed, 97 tests passed** (tokens, provider adapters, provider service/vault, skills/progressive disclosure, compaction/context/event bus/transfer, RE analyzer on synthetic + real APKs, API routes, agent end-to-end with mocked OpenAI SSE). Test suites use local mock HTTP servers only; the read-only real-APK tests skip automatically if those files are absent.
- `node scripts/smoke.mjs` → passed all checks against the production build (health, SPA fallback, manifest, service worker, personas ≥14, skills ≥4, RE tools, sessions, NO_MODEL validation, key encryption/masking, manual model, permission overrides, JSON/Markdown export, Markdown import, usage dashboard, settings, session delete, clean shutdown).

---

## Honest limitations

- **No live vendor API calls were tested.** There were no real OpenAI/Anthropic/Gemini credentials in the build environment; all adapter behaviour (streaming, tool calls, usage, errors, key scrubbing) is verified against local mock servers that speak each protocol.
- **No browser automation was available.** The UI is verified by TypeScript, production build, API and smoke tests; there are no Playwright/Selenium UI interaction tests or screenshots in this environment.
- **Android wrapper APK:** source and a Gradle-free build script (`scripts/build_apk.sh`, using `aapt2`/D8/apksig) are included and produce a signed WebView wrapper APK at `android/build/output/ai-agent-studio-1.0.0.apk` (git-ignored). It was verified for signature/manifest contents but not installed or UI-tested on a physical device in this environment.
- **Decompilation (`re_decompile_app`)** is implemented and streams `jadx`/`apktool` output, and tool detection is tested, but the full decompile path is not covered by the automated test suite and was not run end-to-end on the 84 MB base APK (time/size).
- **Certificates:** certificate extraction uses `keytool -printcert -jarfile`, which only reads v1 JAR signatures. APKs signed only with APK Signature Scheme v2/v3 (including the tested base APK) legitimately return an empty certificate list; the UI/report does not fabricate a certificate.
- **Skill URL import** is verified with a mocked public fetch plus SSRF rejection tests; real external URLs depend on network access/DNS and private/loopback hosts are blocked by design.
- **Web search** requires a Tavily API key; without one the tool returns a clear configuration error.
- **Utility small-model routing** is wired for chat titles and compaction summaries. Classification is present in the usage taxonomy/UI but no separate classification call is made by the current agent loop.
- **Prompt caching:** Anthropic explicit cache breakpoints are sent; OpenAI-compatible/Gemini rely on the provider's automatic prefix caching rather than custom cache management.
- Arabic copy was reviewed for completeness/keys, but a native-speaker linguistic review is recommended before publishing.

---

## Privacy

Stored chats can be sealed with a passphrase: the key is derived in the browser and never reaches the server, so the database holds ciphertext the server cannot read. Private chats live in memory only. HTTPS is enforced with HSTS, no prompt text reaches a log, and every provider request asks for the strongest retention setting its API offers.

The limit is stated plainly: a hosted model must read the prompt to answer it, so this is not end-to-end encryption of content the provider processes. Full detail in [`docs/privacy.md`](docs/privacy.md).

## License

Licensed under the MIT License. See [LICENSE](LICENSE) for details.

Version 1.0.0. See `CHANGELOG.md` and `PROJECT_TASKS.md` for the build record and `README_AR.md` for the Arabic guide.
