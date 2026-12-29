/**
 * Voice loop self-test: proves both directions of server/voice.ts without the UI.
 *
 *   node --experimental-strip-types scripts/voice-selftest.mjs speak "<text>" [lang] [outFile]
 *   node --experimental-strip-types scripts/voice-selftest.mjs hear  <pcmFile> [lang]
 *
 * `speak` writes an MP3 of the sentence (this is the "spoken reply saved as an
 * audio file" path). `hear` sends 16 kHz mono int16 PCM - exactly what the
 * browser produces after decoding an uploaded recording - through the same
 * transcription endpoint the microphone path uses.
 */
import fs from 'node:fs';
import path from 'node:path';
import { speak, transcribePcm, chunkText, normalizeLang } from '../server/voice.ts';

const [mode, arg, lang, out] = process.argv.slice(2);
const dataDir = process.env.VOICE_DATA_DIR || path.join(process.cwd(), 'data');

if (mode === 'speak') {
  if (!arg) {
    console.error('usage: speak "<text>" [lang] [outFile]');
    process.exit(2);
  }
  const started = Date.now();
  const result = await speak(arg, lang || 'ar', { dataDir });
  const target = out || path.join('/tmp', path.basename(result.file));
  fs.copyFileSync(path.join(dataDir, 'voice-clips', result.file), target);
  console.log(
    JSON.stringify(
      {
        ok: true,
        engine: result.engine,
        lang: normalizeLang(lang || 'ar'),
        chunks: result.chunks,
        chars: arg.length,
        chunkSizes: chunkText(arg).map((c) => c.length),
        bytes: result.bytes,
        synthMs: result.ms,
        totalMs: Date.now() - started,
        file: target,
        url: result.url,
        downloadUrl: result.downloadUrl,
      },
      null,
      2,
    ),
  );
} else if (mode === 'hear') {
  if (!arg) {
    console.error('usage: hear <pcmFile> [lang]');
    process.exit(2);
  }
  const pcm = fs.readFileSync(arg);
  const started = Date.now();
  const result = await transcribePcm(pcm, lang || 'ar', { dataDir });
  console.log(
    JSON.stringify(
      {
        ok: true,
        engine: result.engine,
        lang: result.lang,
        seconds: +(pcm.length / 32000).toFixed(2),
        text: result.text,
        alternatives: result.alternatives,
        sttMs: result.ms,
        wallMs: Date.now() - started,
      },
      null,
      2,
    ),
  );
} else {
  console.error('usage: speak|hear ...');
  process.exit(2);
}
