import fs from 'node:fs';
import path from 'node:path';
import type { ReAnalyzer } from '../re/analyzer';
import { buildInspectionMarkdown, buildReportMarkdown } from '../re/analyzer';
import { resolveWorkspacePath } from './fsSafe';
import { ToolError, type AgentTool } from './types';

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function uniqueDir(base: string): string {
  if (!fs.existsSync(base)) return base;
  let i = 2;
  while (fs.existsSync(`${base}-${i}`) && i < 500) i++;
  return `${base}-${i}`;
}

function uniqueFile(dir: string, stem: string, ext: string): string {
  let candidate = path.join(dir, `${stem}${ext}`);
  let i = 2;
  while (fs.existsSync(candidate) && i < 500) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    i++;
  }
  return candidate;
}

function resolveInputFile(workspaceDir: string, rawPath: string): { root: string; abs: string; rel: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new ToolError('path is required (relative to the workspace root, e.g. "re-uploads/app.apk" or "app.apk").');
  }
  let p;
  try {
    p = resolveWorkspacePath(workspaceDir, rawPath.trim());
  } catch (err) {
    throw new ToolError((err as Error).message);
  }
  if (!p.exists) throw new ToolError(`File not found in workspace: ${rawPath}`);
  if (!fs.statSync(p.abs).isFile()) throw new ToolError(`Not a file: ${rawPath}`);
  return { root: p.root, abs: p.abs, rel: p.rel };
}

export function createReTools(analyzer: ReAnalyzer): AgentTool[] {
  const inspectTool: AgentTool = {
    name: 're_inspect_app',
    description:
      'Inspect metadata of an app package inside the workspace (APK, XAPK, APKS, APKM, JAR, AAR, IPA): package name, version, SDK levels, permissions, exported components, debuggable/allowBackup/cleartext flags, certificates, native ABIs and libraries. Read-only; does not decompile.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Package file path relative to the workspace root, e.g. "re-uploads/app.apk".' },
      },
      required: ['path'],
    },
    kind: 'read',
    modes: ['plan', 'build'],
    async preview(args) {
      return { title: 'Inspect app package', summary: `Inspect metadata of "${args?.path || ''}" (no decompilation).` };
    },
    async execute(args, ctx) {
      const file = resolveInputFile(ctx.workspaceDir, String(args?.path || ''));
      let inspection;
      try {
        inspection = await analyzer.inspectFile(file.abs);
      } catch (err) {
        throw new ToolError(`Inspection failed: ${(err as Error).message}`);
      }
      const md = buildInspectionMarkdown(inspection);
      const flags: string[] = [];
      if (inspection.debuggable) flags.push('debuggable');
      if (inspection.exportedComponents.length) flags.push(`${inspection.exportedComponents.length} exported components`);
      return {
        output: `${md}\n\nFile in workspace: \`${file.rel}\`${flags.length ? `\nQuick flags: ${flags.join(', ')}` : ''}\nNext: run \`re_scan_app\` for endpoints, SDKs, secrets and risk signals.`,
        data: { inspection, workspacePath: file.rel },
      };
    },
  };

  const scanTool: AgentTool = {
    name: 're_scan_app',
    description:
      'Run a full static triage scan of an app package inside the workspace: URLs, API endpoints, domains, embedded SDK/framework signatures, native libraries, packer indicators, masked hardcoded-secret candidates and risk signals. Writes JSON + Markdown reports to "re-reports/" in the workspace and returns a compact summary.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Package file path relative to the workspace root, e.g. "re-uploads/app.apk".' },
      },
      required: ['path'],
    },
    kind: 'read',
    modes: ['build'],
    async preview(args) {
      return {
        title: 'Static scan app package',
        summary: `Scan "${args?.path || ''}" for endpoints, SDKs, secrets and risk signals. Saves reports under re-reports/.`,
      };
    },
    async execute(args, ctx) {
      const file = resolveInputFile(ctx.workspaceDir, String(args?.path || ''));
      let report;
      try {
        report = await analyzer.scanFile(file.abs);
      } catch (err) {
        throw new ToolError(`Scan failed: ${(err as Error).message}`);
      }
      report.workspacePath = file.rel;
      const markdown = buildReportMarkdown(report, { compact: true });
      report.markdown = markdown;

      const reportsDir = path.join(ctx.workspaceDir, 're-reports');
      fs.mkdirSync(reportsDir, { recursive: true });
      const base = path.basename(file.rel).replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'app';
      const stem = `${base}-${stamp()}`;
      const jsonAbs = uniqueFile(reportsDir, stem, '.json');
      const mdAbs = uniqueFile(reportsDir, stem, '.md');
      fs.writeFileSync(jsonAbs, JSON.stringify(report, null, 2), 'utf8');
      fs.writeFileSync(mdAbs, markdown, 'utf8');
      const jsonRel = path.relative(ctx.workspaceDir, jsonAbs).split(path.sep).join('/');
      const mdRel = path.relative(ctx.workspaceDir, mdAbs).split(path.sep).join('/');

      const output = `${markdown}\n\n---\nReports saved in workspace:\n- Markdown (full lists): \`${mdRel}\`\n- JSON (machine-readable): \`${jsonRel}\`\nUse read_file on the Markdown report when you need the complete URL/domain lists. Findings are leads, not proof — validate them in decompiled code.`;
      return { output, data: { reportBase: stem, reportPaths: { json: jsonRel, markdown: mdRel } } };
    },
  };

  const decompileTool: AgentTool = {
    name: 're_decompile_app',
    description:
      'Decompile an Android package inside the workspace: jadx produces Java source, apktool decodes resources, AndroidManifest.xml and smali. Output is written to a new folder under "re-decompiled/" in the workspace and progress is streamed to the terminal. May take from seconds to a few minutes depending on package size.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'APK/XAPK/APKS/JAR/AAR path relative to the workspace root.' },
        engine: { type: 'string', enum: ['jadx', 'apktool', 'both'], description: 'Decompiler to run (default "both").' },
        timeout_seconds: { type: 'integer', description: 'Timeout per engine in seconds (20-600, default 300).' },
      },
      required: ['path'],
    },
    kind: 'write',
    modes: ['build'],
    async preview(args, ctx) {
      const engine = ['jadx', 'apktool', 'both'].includes(String(args?.engine)) ? String(args.engine) : 'both';
      const file = resolveInputFile(ctx.workspaceDir, String(args?.path || ''));
      return {
        title: 'Decompile app package',
        summary: `Run ${engine === 'both' ? 'jadx + apktool' : engine} on "${file.rel}" and write sources/resources into a new folder under "re-decompiled/".`,
        details: `Input: ${file.abs}\nEngines: ${engine}\nOutput base: ${path.join(ctx.workspaceDir, 're-decompiled')}\nProgress is streamed to the Live terminal. Existing files in the workspace are not modified.`,
        kind: 'write',
        alwaysAsk: false,
        canRemember: true,
      };
    },
    async execute(args, ctx) {
      const engineArg = String(args?.engine || 'both');
      const engine = (['jadx', 'apktool', 'both'].includes(engineArg) ? engineArg : 'both') as 'jadx' | 'apktool' | 'both';
      const timeoutSeconds = Math.min(600, Math.max(20, Number(args?.timeout_seconds) || 300));
      const file = resolveInputFile(ctx.workspaceDir, String(args?.path || ''));
      const rootBase = path.join(ctx.workspaceDir, 're-decompiled');
      fs.mkdirSync(rootBase, { recursive: true });
      const base = path.basename(file.rel).replace(/\.[A-Za-z0-9]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 50) || 'app';
      const outputDir = uniqueDir(path.join(rootBase, `${base}-${stamp()}`));
      const relOut = path.relative(ctx.workspaceDir, outputDir).split(path.sep).join('/');

      ctx.emit('terminal_output', {
        callId: ctx.callId,
        stream: 'system',
        line: `$ decompile ${file.rel} (${engine}) → ${relOut}`,
      });
      let result;
      try {
        result = await analyzer.decompile(file.abs, {
          engine,
          outputDir,
          timeoutMs: timeoutSeconds * 1000,
          signal: ctx.signal,
          onLine: (line) => ctx.emit('terminal_output', { callId: ctx.callId, stream: 'stdout', line: line.length > 2000 ? `${line.slice(0, 2000)}…` : line }),
        });
      } catch (err) {
        throw new ToolError(`Decompilation failed: ${(err as Error).message}`);
      }
      const lines: string[] = [`Decompilation output folder: \`${relOut}\``];
      let anyOk = false;
      for (const e of result.engines) {
        if (e.ok) anyOk = true;
        const relEngine = path.relative(ctx.workspaceDir, e.outputDir).split(path.sep).join('/');
        lines.push(
          `- **${e.engine}**: ${e.ok ? 'OK' : 'FAILED'} — ${e.files} files, ${(e.bytes / 1024 / 1024).toFixed(1)} MB, ${(e.durationMs / 1000).toFixed(1)}s${e.error ? ` — ${e.error}` : ''}\n  Folder: \`${relEngine}\``,
        );
        if (!e.ok && e.outputTail) {
          lines.push(`  Last output:\n\`\`\`\n${e.outputTail.split('\n').slice(-8).join('\n')}\n\`\`\``);
        }
      }
      lines.push(
        anyOk
          ? '\nNext steps: use search_files (e.g. query "https?://" with regex=true, or "Retrofit", "baseUrl", "api_key") and read_file on interesting sources. apktool output includes AndroidManifest.xml and res/.'
          : '\nNo engine completed successfully. Read the errors above; the package may be protected, corrupt, or the tool may be missing.',
      );
      return {
        output: lines.join('\n'),
        data: { outputDir: relOut, engines: result.engines.map((e) => ({ engine: e.engine, ok: e.ok, files: e.files, bytes: e.bytes, durationMs: e.durationMs, error: e.error })) },
      };
    },
  };

  return [inspectTool, scanTool, decompileTool];
}
