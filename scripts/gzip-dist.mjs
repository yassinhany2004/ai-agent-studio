/**
 * Pre-compress the built assets so a phone downloads ~1/3 of the bytes.
 * Express serves the .gz sibling when the client accepts gzip; nothing is
 * compressed per request, so this costs no CPU at runtime.
 */
import { readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = process.argv[2] || 'dist';
const EXTS = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt']);
let files = 0;
let before = 0;
let after = 0;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (!EXTS.has(extname(name)) || name.endsWith('.gz')) continue;
    const raw = readFileSync(full);
    if (raw.length < 1024) continue;
    const gz = gzipSync(raw, { level: 9 });
    writeFileSync(`${full}.gz`, gz);
    files += 1;
    before += raw.length;
    after += gz.length;
  }
}

walk(root);
const kb = (n) => Math.round(n / 1024);
console.log(`gzip-dist: ${files} files, ${kb(before)} KB -> ${kb(after)} KB`);
