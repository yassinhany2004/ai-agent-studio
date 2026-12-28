import fs from 'node:fs';
import path from 'node:path';

export interface SafePath {
  root: string;
  abs: string;
  /** Path relative to workspace root using forward slashes. */
  rel: string;
  exists: boolean;
}

export class SafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafePathError';
  }
}

/**
 * Resolves a user/model supplied path inside a workspace root.
 * Protects against absolute path escapes, `..` traversal and symlink escapes.
 */
export function resolveWorkspacePath(
  workspaceDir: string,
  inputPath: string,
  opts: { allowRoot?: boolean; followSymlink?: boolean } = {},
): SafePath {
  if (typeof inputPath !== 'string' || !inputPath.trim()) throw new SafePathError('Path is required.');
  if (inputPath.includes('\0')) throw new SafePathError('Path contains null bytes.');
  const root = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(root, inputPath);
  const lexicalInside = candidate === root || candidate.startsWith(root + path.sep);
  if (!lexicalInside) throw new SafePathError('Path escapes the workspace folder.');

  if (!opts.allowRoot && candidate === root) throw new SafePathError('Path must point to an item inside the workspace folder.');

  if (fs.existsSync(candidate)) {
    // Resolve symlinks; the real target must stay inside the workspace even for reads.
    const real = fs.realpathSync(candidate);
    if (!(real === root || real.startsWith(root + path.sep))) throw new SafePathError('Path resolves outside the workspace folder.');
    if (!opts.allowRoot && real === root) throw new SafePathError('Path must point to an item inside the workspace folder.');
    return { root, abs: real, rel: toRel(root, real) || '.', exists: true };
  }

  // Target does not exist yet. Ensure the closest existing ancestor is a real directory inside the root
  // (so a symlinked parent directory cannot redirect writes outside the workspace).
  let ancestor = path.dirname(candidate);
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) ancestor = path.dirname(ancestor);
  const realAncestor = fs.realpathSync(ancestor);
  if (!(realAncestor === root || realAncestor.startsWith(root + path.sep))) {
    throw new SafePathError('Path resolves outside the workspace folder.');
  }
  const abs = path.join(realAncestor, path.relative(ancestor, candidate));
  if (!(abs === root || abs.startsWith(root + path.sep))) throw new SafePathError('Path escapes the workspace folder.');
  return { root, abs, rel: toRel(root, abs), exists: false };
}

export function toRel(root: string, abs: string): string {
  const rel = path.relative(root, abs);
  return rel.split(path.sep).join('/');
}

export function insideDir(root: string, target: string): boolean {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

export function safeFileName(name: string, fallback = 'file'): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[\0<>:"|?*]/g, '_').replace(/^\.+/, '').slice(0, 120);
  return base || fallback;
}

export function countFiles(dir: string, max = 200_000): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', '.git'].includes(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* ignore */
        }
        if (files >= max) return { files, bytes };
      }
    }
  }
  return { files, bytes };
}
