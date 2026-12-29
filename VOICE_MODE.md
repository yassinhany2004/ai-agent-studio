# Voice mode

Talk to AI Agent Studio, let the agent work, hear the answer. Modelled on OpenAI's
Skydive voice mode: interruption is the point, not an extra.

## What it is

- **Mic in the composer.** Speaking streams words into the composer as they are
  said. The line is committed as soon as the instruction is clear - on the
  recogniser's final result, or after 700 ms of the partial text no longer
  changing - so the agent starts before the sentence is over.
- **Reply out loud.** The assistant's reply is read in Arabic: the browser's own
  Arabic voice when the device has one, otherwise a server-generated clip.
- **Barge-in.** While the reply plays, the microphone stays open. Real speech
  energy (echo-cancelled) or a new recogniser result stops playback immediately
  and returns to listening. That is what makes it feel like a conversation.
- **Two modes.** Press-to-talk (hold the mic, one utterance) and hands-free
  (continuous listening, reconnects itself when the recogniser ends a session).
  The state is always visible: بسمعك / بينفّذ / بيرد بصوت.
- **One pipeline.** A live microphone, the recorder fallback and an uploaded
  audio file all end up at the same commit function, so a recording can test the
  whole loop without a device.

## Pieces

| Piece | File |
| --- | --- |
| Speech in/out, barge-in, latency metrics | `src/lib/voiceClient.ts` |
| Composer control and state panel | `src/components/VoiceBar.tsx` |
| Server: transcribe, synthesize, clips, health | `server/voice.ts` |
| End-to-end test without a device | `scripts/voice-selftest.mjs` |

Routes (authenticated like the rest of `/api`):

- `POST /api/voice/transcribe` `{ audio: base64 PCM16 16 kHz mono, lang }` -> `{ text, alternatives, ms }`
- `POST /api/voice/tts` `{ text, lang }` -> `{ url, downloadUrl, bytes, chunks, ms }`
- `GET  /api/voice/clips/<file>.mp3` (add `?download=1` for a saved file)
- `GET  /api/voice/health` -> whether the speech engines answer from this host

## Engines, and why these

- **Recognition:** the browser's Web Speech recogniser first (free, instant
  partials). Recording fallback and uploaded files use Google's speech endpoint
  server-side - the same engine behind Chrome's recogniser - so Arabic works
  without a paid transcription provider.
- **Synthesis:** the browser's Arabic voice when installed; otherwise Google
  Translate speech through the server, chunked at 180 characters and
  concatenated into one MP3, with a second provider as fallback.
- **Full duplex realtime audio is not available** on the current providers. This
  is low-latency turn-taking with interruption, not simultaneous speech.

## Measured (server side, 2026-12-29)

| Step | Input | Result |
| --- | --- | --- |
| Transcribe | 4.8 s Arabic recording | text in 679 ms |
| Synthesize | 38 chars | 38 KB MP3 in 187 ms |
| Synthesize | 212 chars (2 chunks) | 225 KB MP3, 28.2 s, in 644 ms |

## Test without a phone

```bash
node --experimental-strip-types scripts/voice-selftest.mjs speak "نص عربي" ar /tmp/reply.mp3
ffmpeg -i /tmp/reply.mp3 -ac 1 -ar 16000 -f s16le /tmp/reply.pcm
node --experimental-strip-types scripts/voice-selftest.mjs hear /tmp/reply.pcm ar
```
