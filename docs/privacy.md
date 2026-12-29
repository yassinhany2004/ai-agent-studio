# Privacy

What this app does with a message, and where the guarantees stop.

## The two halves

**Stored data is locked with a key the server never sees.**
The browser derives a 256-bit AES-GCM key from the user's passphrase with
PBKDF2-SHA-256 (600,000 rounds) and a random 16-byte salt. Every chat string is
sealed in the browser before it is uploaded. The server keeps the salt and one
sealed test string (the "verifier"), which lets the browser tell a right
passphrase from a wrong one and gives an attacker holding the database nothing to
derive the key from. Lose the passphrase and the stored chats are gone: there is
no recovery code, no escrow, and no server-side copy.

**A prompt is readable by the model provider while it is being answered.**
A hosted model has to read the prompt to reply, so this is not end-to-end
encryption of content the provider processes. What the app does instead is ask
every provider for the strongest retention setting its API offers, and send no
metadata beyond what the request needs.

## Transport

- Plain HTTP to any non-loopback host is redirected once with `308` to HTTPS.
  `AI_AGENT_STUDIO_FORCE_HTTPS=0` disables this for local work only.
- `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload` on
  every HTTPS response.
- A Content-Security-Policy with `frame-ancestors 'none'`,
  `object-src 'none'` and `upgrade-insecure-requests`, plus
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a
  `Permissions-Policy` that closes geolocation and payment.
- Session cookies are `HttpOnly`, `SameSite=Strict`, and `Secure` whenever the
  request arrived over HTTPS.
- API responses are `Cache-Control: no-store`, so no proxy or browser cache keeps
  a copy of a chat.

## What is stored, and for how long

| Data | Where | Encrypted | Lifetime |
| --- | --- | --- | --- |
| Chat messages (locked account) | `messages` table | AES-256-GCM, key in the browser | until deleted |
| Chat messages (before the lock) | `messages` table | no | until deleted |
| Chat title | `sessions` table | sealed when the browser sends a sealed title | until deleted |
| Model, persona, token budget, usage counters | `sessions`, `usage_log` | no (not conversation text) | until deleted |
| API keys | `providers.api_key_enc` | AES-256-GCM with the master key | until deleted |
| Private chat content | server process memory | not written anywhere | until the process restarts |
| Live events for a locked chat | broadcast only | never written | — |

The master key for API keys lives in `AI_AGENT_STUDIO_MASTER_KEY` or in
`<dataDir>/master.key` (mode 0600). It is separate from the chat passphrase: a
database dump without either key reveals no keys and no chat text.

## Zero retention per provider

| Provider | What the app sends | What it covers |
| --- | --- | --- |
| OpenAI (Chat Completions, Responses) | `store: false` | OpenAI does not keep the request for its own products. Account-level data controls still apply. |
| OpenAI-compatible gateway | nothing added | An unknown field can make these return `400`, so the flag is only sent to OpenAI itself. |
| Anthropic | nothing added | No per-request switch exists; retention is set by the account agreement. |
| Gemini | nothing added | No per-request switch exists; whether data is used for training is decided by the account and tier. |

No request carries a user id, a metadata object or a trace header.

## Logs

Prompt and reply text never reach a log. The only place an error message is
printed goes through `redactForLog`, which strips API keys, sealed blobs and
control characters and truncates the rest. Nothing logs a request body.

## Private chats

A private chat is a real session to the agent loop, but its messages, events,
title and memory are held in process memory only. Nothing is written to SQLite or
Postgres, so a restart erases it and a database dump cannot contain it. The cost
is stated in the UI: a private chat cannot be searched, exported or reopened.

## What this does not do

- It does not hide the prompt from the provider while the provider answers it.
- It does not encrypt tool output that the agent writes into its workspace on the
  server; a locked chat runs without tools for that reason.
- It does not protect a browser that is already compromised, or a passphrase that
  is weak enough to guess. The 600k-round KDF makes guessing expensive, not
  impossible.
