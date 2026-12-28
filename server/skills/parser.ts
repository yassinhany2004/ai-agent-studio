import yaml from 'js-yaml';

export interface ParsedSkill {
  name: string;
  slug: string;
  description: string;
  version: string;
  instructions: string;
}

export function slugifySkillName(input: string, fallback = 'skill'): string {
  let slug = String(input || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 56);
  if (!slug) slug = `${fallback}-${Math.random().toString(36).slice(2, 6)}`;
  return slug;
}

export function parseSkillMarkdown(content: string, fallbackName?: string): ParsedSkill {
  const raw = String(content || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let meta: Record<string, any> = {};
  let body = raw;

  const fm = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(raw);
  if (fm) {
    try {
      const parsed = yaml.load(fm[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, any>;
    } catch (err) {
      throw new Error(`Invalid YAML frontmatter in SKILL.md: ${(err as Error).message}`);
    }
    body = raw.slice(fm[0].length);
  }

  const lines = body.split('\n');
  let heading = '';
  if (lines[0] && /^#\s+/.test(lines[0].trim())) {
    heading = lines[0].trim().replace(/^#\s+/, '').trim();
  }

  // First meaningful paragraph that is not a heading/code fence/list marker.
  let paragraph = '';
  if (!meta.description) {
    const paragraphLines: string[] = [];
    let started = false;
    for (const line of lines) {
      const t = line.trim();
      if (!started) {
        if (!t || t.startsWith('#') || t.startsWith('```')) continue;
        started = true;
        paragraphLines.push(t);
      } else {
        if (!t) break;
        paragraphLines.push(t);
      }
    }
    paragraph = paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
  }

  const name = String(meta.name || heading || fallbackName || '').trim();
  if (!name) throw new Error('SKILL.md must define a name (frontmatter "name" or a top-level heading).');
  if (name.length > 120) throw new Error('Skill name is too long (max 120 characters).');

  const description = String(meta.description || paragraph || 'No description provided.').replace(/\s+/g, ' ').trim();
  if (description.length > 1200) throw new Error('Skill description is too long (max 1200 characters).');

  // Strip a leading H1 only when it is just the skill title (same as the
  // resolved name). Keeping it would duplicate the heading when the skill is
  // rebuilt via buildSkillMarkdown() (which writes `# name` itself).
  const instructions = heading && heading === name ? body.replace(/^#\s+[^\n]*\n?/, '').trim() : body.trim();
  if (!instructions) throw new Error('SKILL.md has no instructions.');

  let version = String(meta.version ?? '1.0.0').trim() || '1.0.0';
  if (version.length > 32) version = version.slice(0, 32);

  const slug = slugifySkillName(String(meta.slug || name));

  return { name, slug, description, version, instructions };
}

export function buildSkillMarkdown(skill: ParsedSkill): string {
  const fm = yaml.dump({ name: skill.name, description: skill.description, version: skill.version }, { lineWidth: 120 }).trim();
  return `---\n${fm}\n---\n\n# ${skill.name}\n\n${skill.instructions}\n`;
}
