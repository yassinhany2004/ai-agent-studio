# Changelog

All notable changes to AI Agent Studio.

## [Unreleased] — 2027-01-02

### Added
- **Films outlive the disk they were rendered on:** every finished film is written to a `videos` row as well as to `<dataDir>/videos`. The hosted instance has an ephemeral filesystem, so a link sent to somebody used to 404 after the next deploy; now the list merges the disk and the store, `GET /api/video/:id.mp4` falls back to the stored bytes, and deleting a film removes both copies.

## [Unreleased] — 2026-12-29

### Added
- **星驰API公益站 (Xingchi) provider:** a Responses-only preset for the community relay at api.xingchiapi.com, with its base URL, its per-model client identity (`opencode/2.5.0`, and `codex_cli_rs/0.178.0` for gpt-*/codex-*), and a GPT model list. The gateway admits known coding clients only and refuses anything else with `403 client_not_allowed`, which the new per-provider headers carry. Claude models are deliberately not prefilled: this gateway only lets them through when the instructions open with the Claude Code preamble, and the studio does not claim to be another client.
- **Plugins system:** install from a file, a link or the built-in catalog; enable, disable and uninstall per account. A plugin contributes slash commands in the composer, tools in the existing tool registry, prompt packs and MCP servers. Manifests are declarative (templates or one HTTPS request), permissions are approved before enabling and re-checked on every enable, a disabled plugin's tools and commands disappear, and a plugin that fails to load reports it on its own card without breaking the chat. See `docs/plugins.md` and `plugins/hello-world`.
- **Locked chats (client-side key):** the browser derives a 256-bit AES-GCM key from a passphrase with PBKDF2-SHA-256 (600k rounds) and seals every stored chat string before upload. The server keeps only a random salt and a sealed verifier, so a database dump alone reveals no chat text. Endpoints: `GET /api/privacy/status`, `POST|DELETE /api/privacy/lock`, `POST /api/sessions/:id/seal`. Losing the passphrase means the sealed chats are unreadable, by design.
- **Private chats:** memory-only sessions (`server/privateStore.ts`) with no message row, no event row, no title and no session row; erased by a restart. Entry point in the sidebar, badge in the top bar.
- **Settings → Privacy:** lock controls, live storage facts from the running server, per-provider retention behaviour, and an Arabic statement of what is stored, where, for how long and what the provider sees. `docs/privacy.md` carries the same text in English.

### Changed
- **Transport:** one middleware (`server/privacy.ts`) now redirects plain HTTP to HTTPS with `308`, sends HSTS with preload, a CSP with `frame-ancestors 'none'` and `upgrade-insecure-requests`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and `Cache-Control: no-store` on every `/api/*` response. Session cookies are `Secure` over HTTPS and `SameSite=Strict` everywhere.
- **Logging:** the internal-error log line now passes through `redactForLog`, which strips keys, sealed blobs and control characters and truncates. No log line takes a request body.
- **Zero retention:** OpenAI requests carry `store: false` (Chat Completions and Responses); the flag is not sent to third-party OpenAI-compatible gateways, which can reject unknown fields. Anthropic and Gemini have no per-request switch and their bodies stay minimal, with no metadata or user identifier.

## [Unreleased] — 2026-12-27

### Added
- **Aurora visual redesign:** animated cosmic backdrop (`BackgroundFX`) with drifting aurora blobs, blueprint grid, twinkling canvas particles, shooting stars, vignette and grain; pauses when the tab is hidden and respects `prefers-reduced-motion`.
- **3D AI mascot (“Robo”):** Three.js character (`AiMascot3D` + lazily loaded scene) with glossy head, visor eyes, cheeks, smile, antenna orb, orbit rings and sparkles; pointer tracking, blinking, waving and poke-hop reactions. Integrated into the chat hero, splash screen and a minimizable floating companion (`MascotWidget`) with English/Arabic quips. Includes off-screen pause, reduced-motion still render and WebGL fallback.
- **Glass design system (`src/styles/redesign.css`):** refreshed tokens for dark and light themes, glass sidebar/topbar/composer/panels, gradient borders, glowing primary buttons and restyled cards across Skills, Personas, Usage, Settings, RE Lab and Live Screen.
- **Local variable fonts:** `Space Grotesk` (display), `Manrope` (body) and `Cairo` (Arabic RTL) bundled from `@fontsource-variable` — no remote CDN required, offline-friendly PWA.
- **Downloaded web-design skill packs** under `design-skills/` with `SOURCES.md` attribution: `web-design-engineer`, `web-design`, `refactoring-ui` and `frontend-design`; new seeded built-in skill `web-design-engineer` guides agents to use them.
- **Native Android WebView wrapper source + `scripts/build_apk.sh`** (aapt2/D8/apksig, no Gradle) producing a signed APK with an offline fallback screen.

### Changed
- Service worker cache bumped to `aias-v2`.
- Theme-color meta updated to match the deeper midnight background.
- Added `three` dependency; Three.js scene split into its own lazy chunk so the main bundle stays lighter.

### Fixed
- React error #185 in the sidebar: `selectVisibleSessions` returned a fresh array from a Zustand v5 selector on every render; replaced with `filterSessions` + `useMemo`.
- Built-in skill seeding now writes the canonical `slug` into generated frontmatter, so slugs stay `apk-re-triage`, `web-app-builder`, `web-design-engineer` and `code-review` instead of deriving display names; legacy auto-generated duplicates (`apk-reverse-engineering-triage*`, `structured-code-review*`) are cleaned up on boot. This also makes seeded persona skill allowlists resolve correctly.

## [1.0.0] — 2026-12-27

### Added
- **Reverse-Engineering Lab (priority feature):**
  - Static analyzer for APK, XAPK, APKS, APKM, JAR, AAR, IPA, ZIP and DEX: metadata, permissions, DEX/assets/native libs, URLs, endpoints, domains, SDK/framework signatures, risk signals, and masked secrets.
  - Report persistence (JSON + Markdown) under `<workspace>/re-reports/`, report list/open/delete, upload storage with deduplication.
  - Agent tools `re_inspect_app`, `re_scan_app` and streaming `re_decompile_app` (jadx/apktool), plus RE Lab REST routes (`/api/re/tools`, `/api/re/inspect`, `/api/re/scan`, `/api/re/scan-upload`, `/api/re/reports`).
  - Reverse Engineer personas (EN/AR) and seeded `apk-re-triage` skill.
- **Providers:** OpenAI-compatible, Anthropic Claude and Google Gemini adapters with streaming, tool calls, usage, error mapping and key redaction; provider CRUD, connection test in English + Arabic, `/models` auto-fetch, manual model IDs, per-model parameters and pricing.
- **Encrypted vault:** AES-256-GCM key storage, masked hints only, master key from env or `data/master.key` (0600).
- **Agent:** Chat / Plan / Build modes, tool loop, session approvals with remember (except always-ask/destructive), permission overrides, budget warnings and hard stop, stop endpoint.
- **Skills:** paste / folder / ZIP / URL imports, bundled resources, progressive-disclosure index and on-demand full instructions, `/slug` invocation and local auto-selection.
- **Token optimization:** live estimates, cost usage, automatic compaction into a persistent memory block, tool output caps, prompt caching for Anthropic, local utility cache, smart utility-model routing, usage dashboard.
- **Live Screen:** SSE channel with persisted/replayable events, streaming deltas, tool calls/results, terminal lines, diffs, sandboxed HTML preview, filters, pause/resume and replay.
- **Personas:** 14 built-in EN/AR personas, CRUD/duplicate/import/export, template variables, mid-session switching.
- **Frontend:** React + Zustand UI with dark/light themes, full Arabic RTL and English LTR, responsive mobile-first layout, keyboard shortcuts, sanitized markdown, copy buttons, attachments, skeletons, toasts and PWA manifest/service worker/icons.
- **Persistence & transfer:** local SQLite storage, projects and sessions, session JSON export/import and Markdown export/import.
- **Tests & tooling:** 8 Vitest suites (97 tests) using local mock servers and read-only real-APK fixtures; production smoke test script; docs in English and Arabic.

### Fixed during verification
- Loaded `node:sqlite` through `createRequire` so Vitest can run on Node 22 where Vite does not list it as a builtin.
- Propagated caller abort signals to the full streaming response body in `providerFetch`, so stopping a run cancels a pending stream read immediately.
- Removed duplicate H1 from parsed skill instructions on `buildSkillMarkdown` round-trips.
- Included skill names (not only slugs/descriptions) in the skills index.
- Cached APK inspection results and skipped `keytool` for archives without v1 JAR signature entries.
- Kept settings endpoints non-blocking by returning cached RE tool status and refreshing tool detection asynchronously.
