import type { SkillPublic } from '../../shared/types';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'you', 'are', 'was', 'were', 'have', 'has', 'had',
  'will', 'would', 'can', 'could', 'should', 'about', 'when', 'what', 'which', 'where', 'how', 'why', 'not', 'but', 'all',
  'any', 'use', 'using', 'used', 'skill', 'please', 'help', 'make', 'made', 'need', 'want', 'then', 'than', 'them', 'they',
  'our', 'out', 'also', 'more', 'most', 'some', 'such', 'only', 'other', 'over', 'under', 'between', 'each', 'very', 'just',
  'في', 'من', 'على', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'أن', 'إن', 'كان', 'كانت', 'أو', 'ثم', 'كل',
  'بعد', 'قبل', 'حيث', 'كما', 'لي', 'لك', 'لدي', 'هو', 'هي', 'هناك', 'حول', 'دون', 'عند', 'قد', 'لم', 'لن', 'ما', 'لا',
]);

function tokenize(text: string): string[] {
  const lower = String(text || '').toLowerCase();
  const words = lower.match(/[a-z0-9][a-z0-9_-]{2,}|[\u0600-\u06FF]{3,}/g) || [];
  return [...new Set(words.filter((w) => w.length >= 3 && !STOP_WORDS.has(w)))];
}

/** Finds explicit /skill-name invocations in user text. Only known skill slugs match. */
export function extractExplicitSkillSlugs(text: string, skills: SkillPublic[]): string[] {
  const bySlug = new Map(skills.map((s) => [s.slug.toLowerCase(), s.slug]));
  const out: string[] = [];
  const regex = /(^|[\s(])\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,62})\b/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(String(text || '')))) {
    const slug = bySlug.get(m[2].toLowerCase());
    if (slug && !out.includes(slug)) out.push(slug);
  }
  return out;
}

/**
 * Cheap local auto-selection based on skill names/descriptions. It never loads
 * instructions itself; callers pass the returned slugs to the progressive
 * disclosure loader. Returns at most one skill for a query.
 */
export function autoSelectSkill(text: string, skills: SkillPublic[]): string | null {
  const queryTokens = tokenize(text);
  if (queryTokens.length === 0) return null;
  const scored: Array<{ slug: string; score: number }> = [];
  for (const skill of skills) {
    if (!skill.enabled) continue;
    const nameTokens = new Set(tokenize(`${skill.slug} ${skill.name}`));
    const descTokens = new Set(tokenize(skill.description));
    let score = 0;
    for (const token of queryTokens) {
      if (nameTokens.has(token)) score += 3;
      else if (descTokens.has(token)) score += 1;
      else {
        // Light stem matching for English plurals/suffixes (apks -> apk, endpoints -> endpoint).
        const stem = token.replace(/(ies|es|s)$/i, '').replace(/ing$/i, '');
        if (stem.length >= 3) {
          if ([...nameTokens].some((t) => t.startsWith(stem) || stem.startsWith(t))) score += 2;
          else if ([...descTokens].some((t) => t.startsWith(stem) || stem.startsWith(t))) score += 1;
        }
      }
    }
    scored.push({ slug: skill.slug, score });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const top = scored[0];
  const second = scored[1];
  if (top.score < 3) return null;
  if (second && second.score === top.score) return null;
  return top.slug;
}

/** Names + descriptions only — the progressive disclosure index placed in the system prompt. */
export function buildSkillsIndex(skills: SkillPublic[]): string {
  const enabled = skills.filter((s) => s.enabled);
  if (!enabled.length) return '_No skills are enabled._';
  return enabled
    .map((s) => `- \`${s.slug}\` — ${s.name} (v${s.version}): ${s.description.replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}

/** Full instructions for a skill — only included when invoked or selected. */
export function renderLoadedSkill(skill: SkillPublic): string {
  const resources = skill.resources.length
    ? `\n\n**Bundled resources** (load with the \`read_skill_resource\` tool if needed): ${skill.resources.map((r) => `\`${r}\``).join(', ')}`
    : '';
  return `### Skill: ${skill.name} (\`${skill.slug}\`, v${skill.version})\n\n${skill.instructions.trim()}${resources}`;
}
