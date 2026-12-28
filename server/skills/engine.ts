import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { SkillImportFile, SkillPublic } from '../../shared/types';
import type { SkillRow, StudioDB } from '../db';
import { toSkillPublic } from '../db';
import { badRequest, notFound } from '../errors';
import { buildSkillMarkdown, parseSkillMarkdown, slugifySkillName, type ParsedSkill } from './parser';

const MAX_ZIP_FILES = 300;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

function normalizeRel(input: string): string | null {
  const raw = String(input || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw || raw.includes('\0')) return null;
  const parts = raw.split('/').filter((p) => p.length > 0);
  if (!parts.length) return null;
  for (const part of parts) {
    if (part === '.' || part === '..') return null;
    if (/^[a-zA-Z]:$/.test(part)) return null;
  }
  return parts.join('/');
}

function listResources(filesDir: string, rel = '', depth = 0): string[] {
  if (depth > 6 || !fs.existsSync(filesDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(filesDir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listResources(path.join(filesDir, entry.name), childRel, depth + 1));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out;
}

function decodeFile(file: SkillImportFile): Buffer {
  if (file.encoding === 'base64') return Buffer.from(file.content || '', 'base64');
  return Buffer.from(file.content || '', 'utf8');
}

export class SkillEngine {
  private readonly db: StudioDB;
  private readonly skillsDir: string;

  constructor(db: StudioDB, dataDir: string) {
    this.db = db;
    this.skillsDir = path.join(dataDir, 'skills');
    fs.mkdirSync(this.skillsDir, { recursive: true });
  }

  private resourcesFor(row: SkillRow): string[] {
    return listResources(path.join(row.dir_path, 'files'));
  }

  toPublic(row: SkillRow): SkillPublic {
    return toSkillPublic(row, this.resourcesFor(row));
  }

  async listSkills(): Promise<SkillPublic[]> {
    return (await this.db.listSkillRows()).map((row) => this.toPublic(row));
  }

  async getSkill(id: string): Promise<SkillPublic> {
    const row = await this.db.getSkillRow(id);
    if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
    return this.toPublic(row);
  }

  async getEnabledSkills(): Promise<SkillPublic[]> {
    return (await this.listSkills()).filter((s) => s.enabled);
  }

  async getSkillBySlug(slug: string): Promise<SkillPublic | null> {
    const row = await this.db.getSkillRowBySlug(slug);
    return row ? this.toPublic(row) : null;
  }

  /**
   * Attach bundled text resources to an existing skill without overwriting
   * files the user already has on disk. Used by seeding for built-in skills.
   */
  async attachResources(slug: string, files: Array<{ path: string; content: string }>): Promise<string[]> {
    const row = await this.db.getSkillRowBySlug(slug);
    if (!row) return [];
    const filesDir = path.resolve(row.dir_path, 'files');
    for (const file of files) {
      const clean = normalizeRel(file.path);
      if (!clean) continue;
      const target = path.resolve(filesDir, clean);
      if (!target.startsWith(filesDir + path.sep)) continue;
      if (fs.existsSync(target)) continue;
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, file.content, 'utf8');
      } catch {
        /* seeding resources is best-effort */
      }
    }
    return this.resourcesFor(row);
  }

  private async allocateSlug(base: string): Promise<string> {
    const baseSlug = slugifySkillName(base);
    let slug = baseSlug;
    let i = 2;
    while (await this.db.getSkillRowBySlug(slug)) {
      slug = `${baseSlug}-${i++}`;
      if (i > 1000) throw badRequest('Could not allocate a unique skill name.', 'SKILL_NAME_CONFLICT');
    }
    return slug;
  }

  private writeSkillFiles(dirPath: string, skillMd: string, files: SkillImportFile[], rootPrefix: string): void {
    fs.mkdirSync(path.join(dirPath, 'files'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dirPath, 'SKILL.md'), skillMd, 'utf8');
    for (const file of files) {
      if (!file.path) continue;
      let rel = file.path;
      if (rootPrefix) {
        if (rel === rootPrefix) continue;
        if (!rel.startsWith(`${rootPrefix}/`)) continue;
        rel = rel.slice(rootPrefix.length + 1);
      }
      if (rel.toLowerCase() === 'skill.md') continue;
      const clean = normalizeRel(rel);
      if (!clean) continue;
      const target = path.join(dirPath, 'files', clean);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, decodeFile(file));
    }
  }

  async createFromContent(content: string, source = 'paste', opts: { skipIfSlugExists?: boolean } = {}): Promise<SkillPublic> {
    const parsed = parseSkillMarkdown(content);
    if (opts.skipIfSlugExists) {
      const existing = await this.db.getSkillRowBySlug(parsed.slug);
      if (existing) return this.toPublic(existing);
    }
    parsed.slug = opts.skipIfSlugExists ? parsed.slug : await this.allocateSlug(parsed.slug);
    const id = `skl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const dirPath = path.join(this.skillsDir, id);
    const md = buildSkillMarkdown(parsed);
    try {
      this.writeSkillFiles(dirPath, md, [], '');
      const row = await this.db.createSkill({
        id,
        slug: parsed.slug,
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        instructions: parsed.instructions,
        source,
        dirPath,
      });
      return this.toPublic(row);
    } catch (err) {
      fs.rmSync(dirPath, { recursive: true, force: true });
      throw err;
    }
  }

  async importFiles(inputFiles: SkillImportFile[], source = 'zip'): Promise<SkillPublic> {
    if (!Array.isArray(inputFiles) || inputFiles.length === 0) {
      throw badRequest('No skill files were provided.', 'SKILL_FILES_REQUIRED', 'لم يتم توفير ملفات للمهارة.');
    }
    if (inputFiles.length > MAX_ZIP_FILES) {
      throw badRequest(`Too many files in skill package (max ${MAX_ZIP_FILES}).`, 'SKILL_TOO_MANY_FILES', 'عدد ملفات المهارة كبير جداً.');
    }
    let files: SkillImportFile[] = [];
    let total = 0;
    for (const f of inputFiles) {
      const rel = normalizeRel(f.path);
      if (!rel) continue;
      if (rel.startsWith('__MACOSX/') || rel.endsWith('.DS_Store')) continue;
      const buf = decodeFile(f);
      if (buf.length > MAX_FILE_BYTES) throw badRequest(`File "${rel}" is too large (max 5 MB).`, 'SKILL_FILE_TOO_LARGE');
      total += buf.length;
      if (total > MAX_TOTAL_BYTES) throw badRequest('Skill package is too large (max 10 MB uncompressed).', 'SKILL_PACKAGE_TOO_LARGE');
      files.push({ path: rel, content: f.encoding === 'base64' ? buf.toString('base64') : f.content, encoding: f.encoding });
    }
    if (!files.length) throw badRequest('No valid files were provided.', 'SKILL_FILES_REQUIRED');

    // Strip a single shared top-level folder (e.g. my-skill/SKILL.md).
    const firstSegments = new Set(files.map((f) => f.path.split('/')[0]));
    if (firstSegments.size === 1 && files.every((f) => f.path.includes('/'))) {
      const prefix = [...firstSegments][0];
      files = files.map((f) => ({ ...f, path: f.path.slice(prefix.length + 1) }));
    }

    const skillMdCandidates = files
      .filter((f) => path.posix.basename(f.path).toLowerCase() === 'skill.md')
      .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
    if (!skillMdCandidates.length) {
      throw badRequest('The imported package does not contain a SKILL.md file.', 'SKILL_MD_MISSING', 'الحزمة المستوردة لا تحتوي على ملف SKILL.md.');
    }
    const skillMdFile = skillMdCandidates[0];
    const rootPrefix = path.posix.dirname(skillMdFile.path) === '.' ? '' : path.posix.dirname(skillMdFile.path);
    const content = decodeFile(skillMdFile).toString('utf8');
    const parsed: ParsedSkill = parseSkillMarkdown(content, path.posix.basename(rootPrefix) || undefined);
    parsed.slug = await this.allocateSlug(parsed.slug);

    const id = `skl_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const dirPath = path.join(this.skillsDir, id);
    const md = buildSkillMarkdown(parsed);
    try {
      this.writeSkillFiles(dirPath, md, files, rootPrefix);
      const row = await this.db.createSkill({
        id,
        slug: parsed.slug,
        name: parsed.name,
        description: parsed.description,
        version: parsed.version,
        instructions: parsed.instructions,
        source,
        dirPath,
      });
      return this.toPublic(row);
    } catch (err) {
      fs.rmSync(dirPath, { recursive: true, force: true });
      throw err;
    }
  }

  async updateSkill(
    id: string,
    patch: { name?: string; description?: string; version?: string; instructions?: string; enabled?: boolean; source?: string },
  ): Promise<SkillPublic> {
    const row = await this.db.getSkillRow(id);
    if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
    const clean: typeof patch = { ...patch };
    if (clean.name !== undefined) {
      clean.name = String(clean.name).trim().slice(0, 120);
      if (!clean.name) throw badRequest('Skill name cannot be empty.', 'VALIDATION_ERROR', 'لا يمكن أن يكون اسم المهارة فارغاً.');
    }
    if (clean.description !== undefined) clean.description = String(clean.description).trim().slice(0, 1200);
    if (clean.version !== undefined) clean.version = String(clean.version).trim().slice(0, 32) || '1.0.0';
    if (clean.instructions !== undefined) {
      clean.instructions = String(clean.instructions).trim();
      if (!clean.instructions) throw badRequest('Skill instructions cannot be empty.', 'VALIDATION_ERROR', 'لا يمكن أن تكون تعليمات المهارة فارغة.');
    }
    const updated = (await this.db.updateSkill(id, clean))!;
    // Keep the on-disk SKILL.md in sync with edits made in the UI.
    if (clean.name !== undefined || clean.description !== undefined || clean.version !== undefined || clean.instructions !== undefined) {
      try {
        const md = buildSkillMarkdown({
          name: updated.name,
          slug: updated.slug,
          description: updated.description,
          version: updated.version,
          instructions: updated.instructions,
        });
        fs.writeFileSync(path.join(updated.dir_path, 'SKILL.md'), md, 'utf8');
      } catch {
        /* DB remains source of truth */
      }
    }
    return this.toPublic(updated);
  }

  async deleteSkill(id: string): Promise<void> {
    const row = await this.db.getSkillRow(id);
    if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
    await this.db.deleteSkill(id);
    try {
      const resolved = path.resolve(row.dir_path);
      if (resolved.startsWith(path.resolve(this.skillsDir) + path.sep)) fs.rmSync(resolved, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  async readResource(slug: string, relPath: string): Promise<{ path: string; content: string }> {
    const row = await this.db.getSkillRowBySlug(slug);
    if (!row) throw notFound('Skill not found.', 'SKILL_NOT_FOUND', 'المهارة غير موجودة.');
    const clean = normalizeRel(relPath);
    if (!clean) throw badRequest('Invalid resource path.', 'INVALID_PATH', 'مسار المورد غير صالح.');
    const filesDir = path.resolve(row.dir_path, 'files');
    const target = path.resolve(filesDir, clean);
    if (!(target === filesDir || target.startsWith(filesDir + path.sep))) {
      throw badRequest('Resource path escapes the skill folder.', 'PATH_TRAVERSAL', 'مسار المورد يخرج عن مجلد المهارة.');
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      throw notFound('Skill resource not found.', 'RESOURCE_NOT_FOUND', 'مورد المهارة غير موجود.');
    }
    const real = fs.realpathSync(target);
    const realRoot = fs.realpathSync(filesDir);
    if (!real.startsWith(realRoot + path.sep)) throw badRequest('Invalid resource path.', 'PATH_TRAVERSAL');
    const stat = fs.statSync(real);
    if (stat.size > 512 * 1024) throw badRequest('Skill resource is too large to read (max 512 KB).', 'RESOURCE_TOO_LARGE');
    const buf = fs.readFileSync(real);
    if (buf.includes(0)) throw badRequest('Binary resources cannot be displayed as text.', 'RESOURCE_BINARY');
    return { path: clean, content: buf.toString('utf8') };
  }
}
