import { afterEach, describe, expect, it } from 'vitest';
import AdmZip from 'adm-zip';
import { StudioDB } from '../server/db';
import { SkillEngine } from '../server/skills/engine';
import { buildSkillMarkdown, parseSkillMarkdown, slugifySkillName } from '../server/skills/parser';
import {
  autoSelectSkill,
  buildSkillsIndex,
  extractExplicitSkillSlugs,
  renderLoadedSkill,
} from '../server/skills/selection';
import { selectSkillsForMessage } from '../server/agent/context';
import { makeTmpDir, rmrf, openTestDb } from './helpers';
import type { SkillImportFile, SkillPublic } from '../shared/types';

const dirs: string[] = [];
const dbs: StudioDB[] = [];
afterEach(async () => {
  for (const db of dbs.splice(0)) {
    try {
      await db.close();
    } catch {
      /* ignore */
    }
  }
  for (const d of dirs.splice(0)) rmrf(d);
});

async function setup() {
  const dir = makeTmpDir('aias-skill-');
  dirs.push(dir);
  const db = await openTestDb(dir);
  dbs.push(db);
  return { dir, db, engine: new SkillEngine(db, dir) };
}

const SKILL_MD = `---
name: Android Reverse Engineering
description: Inspect APK files, decompile DEX and extract endpoints.
version: 1.2.0
---

# Android Reverse Engineering

## Steps
1. Inspect the manifest.
2. Decompile with jadx.
`;

describe('SKILL.md parser', () => {
  it('parses YAML frontmatter, heading and instructions', async () => {
    const parsed = parseSkillMarkdown(SKILL_MD);
    expect(parsed.name).toBe('Android Reverse Engineering');
    expect(parsed.slug).toBe('android-reverse-engineering');
    expect(parsed.description).toBe('Inspect APK files, decompile DEX and extract endpoints.');
    expect(parsed.version).toBe('1.2.0');
    expect(parsed.instructions).toContain('1. Inspect the manifest.');
    expect(parsed.instructions).not.toContain('description:');
  });

  it('falls back to the first heading and paragraph when frontmatter is missing', async () => {
    const parsed = parseSkillMarkdown('# Release Notes\n\nGenerate changelogs from git history.\n\n## Details\nBe concise.');
    expect(parsed.name).toBe('Release Notes');
    expect(parsed.slug).toBe('release-notes');
    expect(parsed.description).toBe('Generate changelogs from git history.');
    expect(parsed.version).toBe('1.0.0');
    expect(parsed.instructions).toContain('Be concise.');
  });

  it('uses the fallback name and rejects empty content', async () => {
    const parsed = parseSkillMarkdown('Just some instructions without any heading.', 'Folder Skill');
    expect(parsed.name).toBe('Folder Skill');
    expect(parsed.slug).toBe('folder-skill');
    expect(() => parseSkillMarkdown('   ')).toThrow();
  });

  it('throws on invalid YAML frontmatter', async () => {
    expect(() => parseSkillMarkdown('---\nname: [unterminated\n---\nbody')).toThrow(/YAML/);
  });

  it('round-trips through buildSkillMarkdown', async () => {
    const parsed = parseSkillMarkdown(SKILL_MD);
    const rebuilt = parseSkillMarkdown(buildSkillMarkdown(parsed));
    expect(rebuilt.name).toBe(parsed.name);
    expect(rebuilt.slug).toBe(parsed.slug);
    expect(rebuilt.description).toBe(parsed.description);
    expect(rebuilt.version).toBe(parsed.version);
    expect(rebuilt.instructions).toBe(parsed.instructions);
  });

  it('slugifies names safely', async () => {
    expect(slugifySkillName('Hello, World!! 2')).toBe('hello-world-2');
    expect(slugifySkillName('✨✨', 'fallback')).toMatch(/^fallback-[a-z0-9]{4}$/);
    expect(slugifySkillName('a'.repeat(100)).length).toBeLessThanOrEqual(56);
  });
});

describe('SkillEngine (progressive disclosure storage)', () => {
  it('creates skills from pasted SKILL.md and resolves slug collisions', async () => {
    const { engine } = await setup();
    const first = await engine.createFromContent(SKILL_MD, 'paste');
    expect(first.slug).toBe('android-reverse-engineering');
    expect(first.enabled).toBe(true);
    expect(first.version).toBe('1.2.0');
    expect(first.resources).toEqual([]);
    expect(first.instructions).toContain('Decompile with jadx');
    const second = await engine.createFromContent(SKILL_MD, 'paste');
    expect(first.slug).not.toBe(second.slug);
    expect(second.slug.startsWith('android-reverse-engineering-')).toBe(true);
    // skipIfSlugExists returns the existing row instead of duplicating (used for seeding).
    const third = await engine.createFromContent(SKILL_MD, 'paste', { skipIfSlugExists: true });
    expect(third.id).toBe(first.id);
    expect(await engine.listSkills()).toHaveLength(2);
  });

  it('imports folder/ZIP files with bundled resources and reads them safely', async () => {
    const { engine } = await setup();
    const files: SkillImportFile[] = [
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'scripts/check.py', content: 'print("hello")\n' },
      { path: 'references/endpoints.md', content: '# Endpoints\n- /api/v1\n' },
    ];
    const skill = await engine.importFiles(files, 'zip');
    expect(skill.slug).toBe('android-reverse-engineering');
    expect(skill.resources.sort()).toEqual(['references/endpoints.md', 'scripts/check.py']);
    expect((await engine.readResource(skill.slug, 'scripts/check.py')).content).toBe('print("hello")\n');
    expect((await engine.readResource(skill.slug, 'references/endpoints.md')).content).toContain('/api/v1');
    await expect(engine.readResource(skill.slug, '../../etc/passwd')).rejects.toThrow();
    await expect(engine.readResource(skill.slug, 'missing.txt')).rejects.toThrow();
    await expect(engine.readResource('no-such-skill', 'SKILL.md')).rejects.toThrow();
  });

  it('rejects archives without a SKILL.md', async () => {
    const { engine } = await setup();
    await expect(engine.importFiles([{ path: 'readme.txt', content: 'hello' }], 'zip')).rejects.toThrow(/SKILL\.md/i);
    await expect(engine.importFiles([], 'zip')).rejects.toThrow();
  });

  it('accepts a ZIP archive through the helper path (AdmZip files list shape)', async () => {
    const zip = new AdmZip();
    zip.addFile('my-skill/SKILL.md', Buffer.from('# Zip Skill\n\nExtract API endpoints from web bundles.\n'));
    zip.addFile('my-skill/notes/extra.txt', Buffer.from('extra resource'));
    const files = zip.getEntries().filter((e) => !e.isDirectory).map((e) => ({ path: e.entryName, content: e.getData().toString('utf8') }));
    const { engine } = await setup();
    const skill = await engine.importFiles(files, 'zip');
    expect(skill.name).toBe('Zip Skill');
    expect(skill.slug).toBe('zip-skill');
    expect(skill.resources).toEqual(['notes/extra.txt']);
  });

  it('toggles enabled state, updates fields, duplicates resources and deletes', async () => {
    const { engine } = await setup();
    const skill = await engine.importFiles(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        { path: 'ref/a.txt', content: 'A' },
      ],
      'zip',
    );
    const disabled = await engine.updateSkill(skill.id, { enabled: false, description: 'Updated description' });
    expect(disabled.enabled).toBe(false);
    expect(disabled.description).toBe('Updated description');
    expect((await engine.getEnabledSkills()).some((s) => s.id === skill.id)).toBe(false);
    await engine.updateSkill(skill.id, { enabled: true });
    expect((await engine.getEnabledSkills()).some((s) => s.id === skill.id)).toBe(true);
    await engine.deleteSkill(skill.id);
    expect(await engine.getSkillBySlug(skill.slug)).toBeNull();
    await expect(engine.getSkill('skl_missing')).rejects.toThrow();
    await expect(engine.deleteSkill(skill.id)).rejects.toThrow();
  });

  it('imports SKILL.md from a URL-parsed payload (creates from content)', async () => {
    const { engine } = await setup();
    const skill = await engine.createFromContent(SKILL_MD, 'url');
    expect(skill.source).toBe('url');
  });
});

function fakeSkill(partial: Partial<SkillPublic> & { slug: string; name: string }): SkillPublic {
  return {
    id: `skl_${partial.slug}`,
    slug: partial.slug,
    name: partial.name,
    description: partial.description ?? '',
    version: '1.0.0',
    instructions: partial.instructions ?? `FULL INSTRUCTIONS FOR ${partial.slug}`,
    enabled: partial.enabled ?? true,
    source: 'test',
    resources: partial.resources ?? [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('progressive skill disclosure (index vs full instructions)', () => {
  const skills: SkillPublic[] = [
    fakeSkill({ slug: 'apk-re', name: 'APK Reverse Engineering', description: 'Inspect APK, decompile DEX, extract endpoints and SDKs.' }),
    fakeSkill({ slug: 'code-review', name: 'Code Review', description: 'Review pull requests for bugs, security and style issues.' }),
    fakeSkill({ slug: 'disabled-one', name: 'Disabled Skill', description: 'Should never be indexed or selected.', enabled: false }),
  ];

  it('the index contains only names/slugs/descriptions, never full instructions', async () => {
    const index = buildSkillsIndex(skills);
    expect(index).toContain('`apk-re`');
    expect(index).toContain('APK Reverse Engineering');
    expect(index).toContain('Inspect APK, decompile DEX');
    expect(index).toContain('Code Review');
    expect(index).not.toContain('FULL INSTRUCTIONS FOR');
    expect(index).not.toContain('disabled-one');
  });

  it('extracts explicit /slug invocations only for known skills', async () => {
    expect(extractExplicitSkillSlugs('Please /apk-re this file and /nope ignore', skills)).toEqual(['apk-re']);
    expect(extractExplicitSkillSlugs('/code-review /apk-re', skills)).toEqual(['code-review', 'apk-re']);
    expect(extractExplicitSkillSlugs('a/b is not a skill', skills)).toEqual([]);
  });

  it('auto-selects at most one relevant enabled skill and avoids ambiguous ties', async () => {
    expect(autoSelectSkill('Decompile this APK and extract endpoints', skills)).toBe('apk-re');
    expect(autoSelectSkill('Please review my pull request for security bugs', skills)).toBe('code-review');
    expect(autoSelectSkill('what is the weather today', skills)).toBeNull();
    expect(autoSelectSkill('disabled skill please', skills)).toBeNull();
    // Tie between both skills -> no selection.
    expect(autoSelectSkill('apk review', skills)).toBeNull();
  });

  it('explicit invocation wins over auto-selection and duplicates are ignored', async () => {
    const sel = selectSkillsForMessage('Review /apk-re the reverse engineering SDK list', skills, []);
    expect(sel).toHaveLength(1);
    expect(sel[0].reason).toBe('explicit');
    expect(sel[0].skill.slug).toBe('apk-re');
    const empty = selectSkillsForMessage('nothing relevant here', skills, []);
    expect(empty).toHaveLength(0);
    const already = selectSkillsForMessage('Decompile this APK', skills, ['apk-re']);
    expect(already).toHaveLength(0);
    const auto = selectSkillsForMessage('Decompile this APK', skills, []);
    expect(auto).toHaveLength(1);
    expect(auto[0]).toMatchObject({ reason: 'auto', skill: { slug: 'apk-re' } });
  });

  it('only renders full instructions once the skill is loaded', async () => {
    const rendered = renderLoadedSkill(skills[0]);
    expect(rendered).toContain('FULL INSTRUCTIONS FOR apk-re');
    expect(rendered).toContain('### Skill: APK Reverse Engineering');
  });
});
