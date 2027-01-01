import { describe, expect, it } from 'vitest';
import { SKILL_LIBRARY, TOTAL_SKILLS } from '../server/skills/library-index';

describe('the skills library', () => {
  it('ships a hundred skills, each with one slug', () => {
    expect(TOTAL_SKILLS).toBe(100);
    const slugs = SKILL_LIBRARY.map((entry) => entry.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('describes every skill in all four ways', () => {
    for (const entry of SKILL_LIBRARY) {
      expect(entry.summary.length, entry.slug).toBeGreaterThan(40);
      expect(entry.when.length, entry.slug).toBeGreaterThan(15);
      expect(entry.needs.length, entry.slug).toBeGreaterThan(3);
      expect(entry.instructions.length, entry.slug).toBeGreaterThan(150);
    }
  });

  it('names the licence of anything it borrows from', () => {
    for (const entry of SKILL_LIBRARY) {
      if (!entry.source) continue;
      expect(entry.source.url, entry.slug).toMatch(/^https:\/\/github\.com\//);
      expect(entry.source.license.length, entry.slug).toBeGreaterThan(2);
    }
  });
});
