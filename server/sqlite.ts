import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

// `node:sqlite` is still flagged experimental in Node 22 and is missing from
// Vite's hard-coded builtin list, which makes Vitest try to resolve it as an
// npm package. Loading it through createRequire keeps every consumer (tsx,
// Vitest, esbuild bundle) working on the same native builtin.
const nodeRequire = createRequire(import.meta.url);
const sqlite = nodeRequire('node:sqlite') as typeof import('node:sqlite');

export const DatabaseSync: typeof DatabaseSyncType = sqlite.DatabaseSync;
export type DatabaseSync = DatabaseSyncType;
