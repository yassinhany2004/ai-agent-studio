import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { resolveWorkspacePath, insideDir, toRel } from './fsSafe';
import { ToolError, type AgentTool, type ToolPreview, type ToolRuntime } from './types';
import { runOnDevice } from './deviceBridge';

const IGNORED_DIRS = new Set(['node_modules', '.git', '.studio', 'dist', 'dist-server', '.next', '.cache']);
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 600 * 1024;
const MAX_READ_BYTES = 5 * 1024 * 1024;

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function strArg(args: Record<string, any>, key: string, required = true): string {
  const v = args?.[key];
  if (typeof v !== 'string') {
    if (required) throw new ToolError(`Missing required string argument "${key}".`);
    return '';
  }
  return v;
}

function intArg(args: Record<string, any>, key: string, fallback: number, min: number, max: number): number {
  const n = Number(args?.[key]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function truncateDiff(diff: string, max = 14_000): string {
  if (diff.length <= max) return diff;
  const head = diff.slice(0, Math.floor(max * 0.7));
  const tail = diff.slice(-Math.floor(max * 0.25));
  return `${head}\n… [diff truncated for display: ${diff.length} chars total] …\n${tail}`;
}

function makeDiff(rel: string, before: string, after: string, existed: boolean): string {
  try {
    const patch = createTwoFilesPatch(rel, rel, before, after, existed ? 'before' : '/dev/null', 'after', { context: 3 });
    return truncateDiff(patch);
  } catch {
    return '';
  }
}

function looksBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function readText(abs: string, maxBytes: number): string {
  const stat = fs.statSync(abs);
  if (stat.size > maxBytes) throw new ToolError(`File is too large (${humanSize(stat.size)}; limit ${humanSize(maxBytes)}).`);
  const buf = fs.readFileSync(abs);
  if (looksBinary(buf)) throw new ToolError('File appears to be binary and cannot be read as text.');
  return buf.toString('utf8');
}

function ensureUnderRoot(root: string, target: string): void {
  if (!insideDir(root, target)) throw new ToolError('Resolved path escapes the workspace folder.');
  const dir = fs.existsSync(target) ? target : path.dirname(target);
  if (fs.existsSync(dir)) {
    const realDir = fs.realpathSync(dir);
    if (!insideDir(root, realDir)) throw new ToolError('Resolved path escapes the workspace folder.');
  }
}

function emitPreviewIfHtml(rel: string, ctx: ToolRuntime): void {
  if (/\.(html?|svg)$/i.test(rel)) ctx.emit('preview', { callId: ctx.callId, path: rel });
}

function listOutput(root: string, dirAbs: string, recursive: boolean, maxDepth: number): { lines: string[]; truncated: boolean; entries: number } {
  const lines: string[] = [];
  let truncated = false;
  const maxEntries = 400;
  const walk = (dir: string, depth: number) => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      lines.push(`! ${toRel(root, dir)}: ${(err as Error).message}`);
      return;
    }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= maxEntries) {
        truncated = true;
        return;
      }
      const full = path.join(dir, entry.name);
      const rel = toRel(root, full);
      if (entry.isSymbolicLink()) {
        lines.push(`l ${rel}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        lines.push(`d ${rel}/`);
        if (recursive && depth < maxDepth) walk(full, depth + 1);
      } else if (entry.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          /* ignore */
        }
        lines.push(`f ${rel} (${humanSize(size)})`);
      }
    }
  };
  walk(dirAbs, 1);
  return { lines, truncated, entries: lines.length };
}

export const listFilesTool: AgentTool = {
  name: 'list_files',
  description:
    'List files and folders inside the session workspace (or the paired device when this chat targets one). Read-only. Use it before reading or editing so you know what exists; use terminal_run only when you need to run something, not to look around.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Folder relative to the workspace root. Defaults to ".".' },
      recursive: { type: 'boolean', description: 'List subfolders recursively (default false).' },
      max_depth: { type: 'integer', description: 'Maximum recursion depth (1-6, default 2).' },
    },
  },
  kind: 'read',
  modes: ['plan', 'build'],
  async preview(args) {
    return { title: 'List files', summary: `List ${args?.recursive ? 'files recursively' : 'files'} in "${args?.path || '.'}"` };
  },
  async execute(args, ctx) {
    if (ctx.deviceId) {
      return await runOnDevice(ctx, 'file_list', { path: strArg(args, 'path', false) || '.', recursive: !!args?.recursive });
    }
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path', false) || '.', { allowRoot: true });
    if (!p.exists) throw new ToolError(`Folder not found: ${p.rel || '.'}`);
    if (!fs.statSync(p.abs).isDirectory()) throw new ToolError(`Not a folder: ${p.rel}`);
    const recursive = !!args?.recursive;
    const maxDepth = intArg(args, 'max_depth', 2, 1, 6);
    const { lines, truncated, entries } = listOutput(p.root, p.abs, recursive, maxDepth);
    let out = `Workspace: ${p.root}\nFolder: ${p.rel || '.'}\n${lines.join('\n') || '(empty folder)'}`;
    if (truncated) out += `\n… listing truncated at ${entries} entries. Narrow the path or disable recursion.`;
    return { output: out };
  },
};

export const readFileTool: AgentTool = {
  name: 'read_file',
  description:
    'Read a UTF-8 text file with line numbers, from the session workspace or the paired device when this chat targets one. Read-only, and the right tool for looking at a file: do not shell out with cat. Supports start_line/end_line (1-based, max 400 lines per call).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      start_line: { type: 'integer', description: 'First line to return (1-based).' },
      end_line: { type: 'integer', description: 'Last line to return (inclusive).' },
    },
    required: ['path'],
  },
  kind: 'read',
  modes: ['plan', 'build'],
  async preview(args) {
    const start = args?.start_line ? ` from line ${args.start_line}` : '';
    return { title: 'Read file', summary: `Read "${args?.path || ''}"${start}` };
  },
  async execute(args, ctx) {
    if (ctx.deviceId) {
      return await runOnDevice(ctx, 'file_read', { path: strArg(args, 'path') });
    }
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (!p.exists) throw new ToolError(`File not found: ${p.rel}`);
    if (fs.statSync(p.abs).isDirectory()) throw new ToolError(`"${p.rel}" is a directory, not a file.`);
    const text = readText(p.abs, MAX_READ_BYTES);
    const allLines = text.split(/\r?\n/);
    const start = intArg(args, 'start_line', 1, 1, Math.max(1, allLines.length));
    let end = intArg(args, 'end_line', Math.min(allLines.length, start + MAX_READ_LINES - 1), start, allLines.length);
    if (end - start + 1 > MAX_READ_LINES) end = start + MAX_READ_LINES - 1;
    const slice = allLines.slice(start - 1, end);
    const width = String(allLines.length).length;
    const lines = slice.map((line, i) => `${String(start + i).padStart(width, ' ')}| ${line.length > 2000 ? `${line.slice(0, 2000)}…` : line}`);
    let out = `File: ${p.rel} (${allLines.length} lines, ${humanSize(fs.statSync(p.abs).size)})\n` + lines.join('\n');
    if (start > 1 || end < allLines.length) out += `\n… showing lines ${start}-${end} of ${allLines.length}.`;
    return { output: out };
  },
};

export const writeFileTool: AgentTool = {
  name: 'write_file',
  description:
    'Create or overwrite a file in the workspace (or on the paired device when this chat targets one). Creating a file is non-destructive; overwriting asks for approval and shows a diff. HTML files update the Live preview. Use edit_file for a small change to a big file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      content: { type: 'string', description: 'Full file content to write.' },
    },
    required: ['path', 'content'],
  },
  kind: 'write',
  modes: ['build'],
  async preview(args, ctx): Promise<ToolPreview> {
    const content = strArg(args, 'content');
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) throw new ToolError(`Content is too large (max ${humanSize(MAX_WRITE_BYTES)}).`);
    if (ctx.deviceId) {
      return { title: 'Write file on device', summary: `Write ${humanSize(Buffer.byteLength(content, 'utf8'))} to "${strArg(args, 'path')}" on the paired device`, kind: 'write' as const, alwaysAsk: true };
    }
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (p.exists && fs.statSync(p.abs).isDirectory()) throw new ToolError(`"${p.rel}" is a directory; choose a file path.`);
    const existed = p.exists;
    const before = existed ? (() => {
      try {
        return readText(p.abs, 2 * 1024 * 1024);
      } catch {
        return '';
      }
    })() : '';
    const newLines = content.split('\n').length;
    const oldBytes = existed ? fs.statSync(p.abs).size : 0;
    const diff = makeDiff(p.rel, before, content, existed);
    if (existed) {
      return {
        title: 'Overwrite file',
        summary: `Overwrite existing file "${p.rel}" (${humanSize(oldBytes)} → ${humanSize(Buffer.byteLength(content, 'utf8'))}, ${newLines} lines). This is destructive and always requires approval.`,
        details: `Target: ${p.abs}\nOld size: ${oldBytes} bytes\nNew size: ${Buffer.byteLength(content, 'utf8')} bytes`,
        diff,
        kind: 'destructive',
        alwaysAsk: true,
        canRemember: false,
      };
    }
    return {
      title: 'Create file',
      summary: `Create new file "${p.rel}" (${humanSize(Buffer.byteLength(content, 'utf8'))}, ${newLines} lines).`,
      details: `Target: ${p.abs}`,
      diff,
      kind: 'write',
      alwaysAsk: false,
      canRemember: true,
    };
  },
  async execute(args, ctx) {
    const content = strArg(args, 'content');
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) throw new ToolError(`Content is too large (max ${humanSize(MAX_WRITE_BYTES)}).`);
    if (ctx.deviceId) {
      return await runOnDevice(ctx, 'file_write', { path: strArg(args, 'path'), content });
    }
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    const existed = p.exists;
    if (existed && fs.statSync(p.abs).isDirectory()) throw new ToolError(`"${p.rel}" is a directory.`);
    const before = existed ? (() => {
      try {
        return readText(p.abs, 2 * 1024 * 1024);
      } catch {
        return '';
      }
    })() : '';
    fs.mkdirSync(path.dirname(p.abs), { recursive: true });
    ensureUnderRoot(p.root, p.abs);
    if (fs.existsSync(p.abs) && fs.lstatSync(p.abs).isSymbolicLink()) {
      const real = fs.realpathSync(p.abs);
      if (!insideDir(p.root, real)) throw new ToolError('Refusing to write through a symlink outside the workspace.');
    }
    fs.writeFileSync(p.abs, content, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    const diff = makeDiff(p.rel, before, content, existed);
    ctx.emit('file_diff', {
      callId: ctx.callId,
      path: p.rel,
      created: !existed,
      diff,
      before: existed ? before.slice(0, 20_000) : null,
      after: content.slice(0, 20_000),
      bytes,
    });
    emitPreviewIfHtml(p.rel, ctx);
    return { output: `${existed ? 'Overwrote' : 'Created'} ${p.rel} (${bytes} bytes, ${content.split('\n').length} lines).` };
  },
};

export const editFileTool: AgentTool = {
  name: 'edit_file',
  description:
    'Edit an existing text file by replacing an exact text snippet. By default old_text must occur exactly once; set replace_all=true to replace every occurrence. A unified diff is shown before approval.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the workspace root.' },
      old_text: { type: 'string', description: 'Exact existing text to find.' },
      new_text: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
    },
    required: ['path', 'old_text', 'new_text'],
  },
  kind: 'write',
  modes: ['build'],
  async preview(args, ctx): Promise<ToolPreview> {
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (!p.exists || !fs.statSync(p.abs).isFile()) throw new ToolError(`File not found: ${p.rel}`);
    const oldText = strArg(args, 'old_text');
    const newText = strArg(args, 'new_text');
    if (!oldText) throw new ToolError('old_text cannot be empty.');
    const content = readText(p.abs, MAX_READ_BYTES);
    const { count, next } = applyReplacement(content, oldText, newText, !!args?.replace_all);
    if (count === 0) throw new ToolError(`old_text was not found in ${p.rel}. Read the file again and copy the exact text.`);
    const diff = makeDiff(p.rel, content, next, true);
    return {
      title: 'Edit file',
      summary: `Edit "${p.rel}": replace ${count} occurrence${count === 1 ? '' : 's'} (${oldText.length} chars → ${newText.length} chars).`,
      details: `Target: ${p.abs}\nOccurrences replaced: ${count}`,
      diff,
      kind: 'write',
      alwaysAsk: false,
      canRemember: true,
    };
  },
  async execute(args, ctx) {
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (!p.exists || !fs.statSync(p.abs).isFile()) throw new ToolError(`File not found: ${p.rel}`);
    const oldText = strArg(args, 'old_text');
    const newText = strArg(args, 'new_text');
    if (!oldText) throw new ToolError('old_text cannot be empty.');
    const content = readText(p.abs, MAX_READ_BYTES);
    const { count, next } = applyReplacement(content, oldText, newText, !!args?.replace_all);
    if (count === 0) throw new ToolError(`old_text was not found in ${p.rel}.`);
    ensureUnderRoot(p.root, p.abs);
    fs.writeFileSync(p.abs, next, 'utf8');
    const diff = makeDiff(p.rel, content, next, true);
    ctx.emit('file_diff', {
      callId: ctx.callId,
      path: p.rel,
      created: false,
      edited: true,
      diff,
      before: content.slice(0, 20_000),
      after: next.slice(0, 20_000),
      bytes: Buffer.byteLength(next, 'utf8'),
    });
    emitPreviewIfHtml(p.rel, ctx);
    return { output: `Edited ${p.rel}: replaced ${count} occurrence${count === 1 ? '' : 's'}.` };
  },
};

function applyReplacement(content: string, oldText: string, newText: string, replaceAll: boolean): { count: number; next: string } {
  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) return { count: 0, next: content };
  if (occurrences > 1 && !replaceAll) {
    throw new ToolError(`old_text occurs ${occurrences} times. Provide more surrounding context or set replace_all=true.`);
  }
  const next = replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, () => newText);
  return { count: replaceAll ? occurrences : 1, next };
}

export const deletePathTool: AgentTool = {
  name: 'delete_path',
  description:
    'Delete a file or directory inside the workspace. This is destructive and ALWAYS requires explicit user approval showing exactly what will be removed.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File or directory path relative to the workspace root (not the root itself).' },
      recursive: { type: 'boolean', description: 'Required to delete a non-empty directory.' },
    },
    required: ['path'],
  },
  kind: 'destructive',
  modes: ['build'],
  async preview(args, ctx): Promise<ToolPreview> {
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (!p.exists) throw new ToolError(`Path not found: ${p.rel}`);
    const stat = fs.statSync(p.abs);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(p.abs);
      const recursive = !!args?.recursive;
      if (entries.length > 0 && !recursive) {
        throw new ToolError(`Directory "${p.rel}" is not empty. Set recursive=true to delete it and everything inside.`);
      }
      let listing = '';
      if (recursive) {
        listing = fs
          .readdirSync(p.abs, { withFileTypes: true })
          .slice(0, 50)
          .map((e) => `${e.isDirectory() ? 'd' : 'f'} ${p.rel}/${e.name}`)
          .join('\n');
      }
      return {
        title: 'Delete directory',
        summary: `Permanently delete directory "${p.rel}"${recursive ? ' and ALL of its contents' : ' (empty)'}. This cannot be undone.`,
        details: `Target: ${p.abs}${listing ? `\nTop-level contents:\n${listing}` : ''}`,
        kind: 'destructive',
        alwaysAsk: true,
        canRemember: false,
      };
    }
    let before = '';
    try {
      before = readText(p.abs, 128 * 1024);
    } catch {
      before = '';
    }
    return {
      title: 'Delete file',
      summary: `Permanently delete file "${p.rel}" (${humanSize(stat.size)}). This cannot be undone.`,
      details: `Target: ${p.abs}`,
      diff: before ? makeDiff(p.rel, before, '', true) : undefined,
      kind: 'destructive',
      alwaysAsk: true,
      canRemember: false,
    };
  },
  async execute(args, ctx) {
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path'));
    if (!p.exists) throw new ToolError(`Path not found: ${p.rel}`);
    const stat = fs.lstatSync(p.abs);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(p.abs);
      return { output: `Deleted symlink ${p.rel}.` };
    }
    if (stat.isDirectory()) {
      if (!args?.recursive && fs.readdirSync(p.abs).length > 0) throw new ToolError('Directory is not empty; recursive=true is required.');
      fs.rmSync(p.abs, { recursive: true, force: false });
      ctx.emit('file_diff', { callId: ctx.callId, path: p.rel, deleted: true, diff: `--- ${p.rel}\n+++ /dev/null\n(directory deleted${args?.recursive ? ' recursively' : ''})` });
      return { output: `Deleted directory ${p.rel}.` };
    }
    let before = '';
    try {
      before = readText(p.abs, 128 * 1024);
    } catch {
      /* binary */
    }
    fs.unlinkSync(p.abs);
    ctx.emit('file_diff', { callId: ctx.callId, path: p.rel, deleted: true, diff: before ? makeDiff(p.rel, before, '', true) : `--- ${p.rel}\n+++ /dev/null\n(file deleted)` });
    return { output: `Deleted file ${p.rel}.` };
  },
};

function globToRegex(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('\\^$+?.()|{}[]'.includes(c)) out += `\\${c}`;
    else out += c;
  }
  return new RegExp(`^${out}$`, 'i');
}

export const searchFilesTool: AgentTool = {
  name: 'search_files',
  description:
    'Search text files in the workspace for a literal string or regular expression. Skips node_modules/.git and binary files. Returns path:line matches. Read-only.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Text or regular expression to search for.' },
      path: { type: 'string', description: 'Subfolder to search (defaults to workspace root).' },
      glob: { type: 'string', description: 'Optional filename glob, e.g. "*.java" or "**/*.xml".' },
      regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
      case_sensitive: { type: 'boolean', description: 'Case-sensitive search (default false).' },
      max_results: { type: 'integer', description: 'Maximum matches (1-200, default 80).' },
    },
    required: ['query'],
  },
  kind: 'read',
  modes: ['plan', 'build'],
  async preview(args) {
    return {
      title: 'Search files',
      summary: `Search ${args?.path ? `"${args.path}"` : 'the workspace'} for ${args?.regex ? 'regex' : 'text'} "${args?.query || ''}"${args?.glob ? ` in ${args.glob}` : ''}`,
    };
  },
  async execute(args, ctx) {
    const query = strArg(args, 'query');
    if (!query) throw new ToolError('Search query cannot be empty.');
    const useRegex = !!args?.regex;
    const caseSensitive = !!args?.case_sensitive;
    let re: RegExp;
    try {
      re = new RegExp(useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'g' : 'gi');
    } catch (err) {
      throw new ToolError(`Invalid regular expression: ${(err as Error).message}`);
    }
    const p = resolveWorkspacePath(ctx.workspaceDir, strArg(args, 'path', false) || '.', { allowRoot: true });
    if (!p.exists) throw new ToolError(`Search path not found: ${p.rel || '.'}`);
    const globRe = args?.glob ? globToRegex(String(args.glob)) : null;
    const maxResults = intArg(args, 'max_results', 80, 1, 200);
    const results: string[] = [];
    let filesScanned = 0;
    let bytesScanned = 0;
    let truncated = false;
    const maxFiles = 4000;
    const maxBytes = 30 * 1024 * 1024;

    const visit = (file: string): boolean => {
      const rel = toRel(p.root, file);
      if (globRe && !globRe.test(path.basename(file)) && !globRe.test(rel)) return false;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(file);
      } catch {
        return false;
      }
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return false;
      let buf: Buffer;
      try {
        buf = fs.readFileSync(file);
      } catch {
        return false;
      }
      if (looksBinary(buf)) return false;
      filesScanned++;
      bytesScanned += buf.length;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) {
          const snippet = lines[i].trim().slice(0, 400);
          results.push(`${rel}:${i + 1}: ${snippet}`);
          if (results.length >= maxResults) {
            truncated = true;
            return true;
          }
        }
      }
      return bytesScanned > maxBytes || filesScanned >= maxFiles;
    };

    if (fs.statSync(p.abs).isFile()) {
      visit(p.abs);
    } else {
      const stack = [p.abs];
      while (stack.length && !truncated) {
        const dir = stack.pop()!;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_DIRS.has(entry.name)) stack.push(full);
          } else if (entry.isFile()) {
            if (visit(full)) {
              truncated = true;
              break;
            }
          }
        }
      }
    }
    let out = results.length ? results.join('\n') : 'No matches found.';
    if (truncated) out += `\n… search stopped early (${results.length} matches, ${filesScanned} files scanned). Narrow the path or glob.`;
    else out += `\n(${results.length} match${results.length === 1 ? '' : 'es'} in ${filesScanned} files scanned)`;
    if (bytesScanned > maxBytes) out += '\n… byte scan limit reached.';
    return { output: out };
  },
};
