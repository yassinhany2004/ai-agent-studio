/**
 * The library, in one list.
 *
 * `SKILL_LIBRARY` is every skill the product ships as data, and `BUILTIN_SKILLS`
 * in seed.ts is the four that predate the library plus this list. A test pins
 * the total at a hundred, so a skill cannot be added to the site and forgotten
 * by the seeder, or the other way round.
 */
import type { LibrarySkill } from './library';
import { VIDEO_SKILLS } from './library-video';
import { CODE_SKILLS, AGENT_SKILLS } from './library-code';
import { REST_SKILLS } from './library-rest';

export const SKILL_LIBRARY: LibrarySkill[] = [...VIDEO_SKILLS, ...CODE_SKILLS, ...AGENT_SKILLS, ...REST_SKILLS];

/** The four skills that were written before the library existed. */
export const LEGACY_BUILTIN_SLUGS = ['apk-re-triage', 'web-app-builder', 'web-design-engineer', 'code-review'];

export const TOTAL_SKILLS = LEGACY_BUILTIN_SLUGS.length + SKILL_LIBRARY.length;

export * from './library';
