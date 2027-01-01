/**
 * The skills library.
 *
 * One source of truth for every skill the product ships: the slug the agent
 * calls, the one-line summary that goes into the skills index, what it does,
 * when it is used, what it needs, the repo the technique came from, and the
 * instructions the agent reads when the skill is loaded.
 *
 * The landing page is generated from this file (`npm run build:skills`), so the
 * site cannot describe a skill differently from the way the product runs it.
 * That is the whole reason it is data and not prose in two places.
 *
 * Categories, and why they are these: a person uses an agent for video, code,
 * other agents, research, writing, design, data and automation. A skill that
 * does not fit one of those is either a feature or a sentence of marketing, and
 * neither belongs here.
 */

export type SkillCategory = 'video' | 'code' | 'agents' | 'research' | 'writing' | 'design' | 'data' | 'automation';

export interface LibrarySource {
  /** owner/repo, exactly as GitHub spells it. */
  repo: string;
  url: string;
  license: string;
}

export interface LibrarySkill {
  slug: string;
  name: string;
  category: SkillCategory;
  /** One sentence for the skills index. What it does, no adjectives. */
  summary: string;
  /** When the agent should reach for it. */
  when: string;
  /** What it needs to work. */
  needs: string;
  /** The markdown the agent reads when the skill is loaded. */
  instructions: string;
  source?: LibrarySource;
}

export const CATEGORY_LABELS: Record<SkillCategory, { en: string; ar: string }> = {
  video: { en: 'Video and montage', ar: 'الفيديو والمونتاج' },
  code: { en: 'Code', ar: 'الكود' },
  agents: { en: 'Agents', ar: 'الوكلاء' },
  research: { en: 'Research', ar: 'البحث' },
  writing: { en: 'Writing', ar: 'الكتابة' },
  design: { en: 'Design', ar: 'التصميم' },
  data: { en: 'Data', ar: 'البيانات' },
  automation: { en: 'Automation', ar: 'الأتمتة' },
};

/** Terse constructor: the entries below stay readable at a hundred of them. */
export function skill(
  slug: string,
  name: string,
  category: SkillCategory,
  summary: string,
  when: string,
  needs: string,
  instructions: string,
  source?: LibrarySource,
): LibrarySkill {
  return { slug, name, category, summary, when, needs, instructions, source };
}
