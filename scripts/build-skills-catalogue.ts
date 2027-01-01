/**
 * Generates the skills catalogue on the landing page from the library itself.
 *
 * The site must describe a skill exactly the way the product runs it, so the
 * page is generated rather than written: one source of truth, no drift. Run it
 * with `npm run build:skills` after changing the library.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CATEGORY_LABELS, type LibrarySkill, type SkillCategory } from '../server/skills/library';
import { SKILL_LIBRARY } from '../server/skills/library-index';

const LEGACY: LibrarySkill[] = [
  {
    slug: 'apk-re-triage',
    name: 'APK Reverse Engineering Triage',
    category: 'code',
    summary: 'A structured static-analysis workflow for Android packages: metadata, endpoint and secret scanning, decompilation, and a report.',
    when: 'Analysing, decompiling or extracting endpoints and secrets from an APK, XAPK, APKS, JAR, AAR or IPA.',
    needs: 'The package in the workspace, and the RE lab tools (jadx and apktool optional).',
    instructions: '',
  },
  {
    slug: 'web-app-builder',
    name: 'Web App Builder',
    category: 'design',
    summary: 'Builds self-contained HTML/CSS/JS pages and apps, with a live preview on the Live Screen.',
    when: 'A website, landing page, dashboard, game or any browser UI is asked for.',
    needs: 'A workspace. No external tools.',
    instructions: '',
  },
  {
    slug: 'web-design-engineer',
    name: 'Web Design Engineer',
    category: 'design',
    summary: 'A structured art direction: design tokens, hierarchy, motion and accessibility checks, with four bundled design reference packs.',
    when: 'A beautiful site, a redesign or UI polish is asked for.',
    needs: 'The reference packs bundled with the skill, read on demand.',
    instructions: '',
    source: { repo: 'ConardLi/garden-skills', url: 'https://github.com/ConardLi/garden-skills', license: 'MIT' },
  },
  {
    slug: 'code-review',
    name: 'Structured Code Review',
    category: 'code',
    summary: 'Reviews for correctness, security, performance and maintainability, with prioritised findings and concrete fixes.',
    when: 'A review, audit or feedback on code or a diff is asked for.',
    needs: 'The files in the workspace. Read-only: it does not edit unless asked.',
    instructions: '',
  },
];

const ALL: LibrarySkill[] = [...LEGACY, ...SKILL_LIBRARY];
const ORDER: SkillCategory[] = ['video', 'code', 'agents', 'research', 'writing', 'design', 'data', 'automation'];

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function card(entry: LibrarySkill): string {
  const source = entry.source
    ? `<a class="src" href="${entry.source.url}" rel="noopener">${esc(entry.source.repo)} · ${esc(entry.source.license)}</a>`
    : '';
  return `            <details class="skill">
              <summary><span class="sname">${esc(entry.name)}</span><code>/${esc(entry.slug)}</code><span class="ssum">${esc(entry.summary)}</span></summary>
              <div class="sbody">
                <p><b>When</b> ${esc(entry.when)}</p>
                <p><b>Needs</b> ${esc(entry.needs)}</p>
                ${source}
              </div>
            </details>`;
}

const groups = ORDER.map((category) => {
  const items = ALL.filter((entry) => entry.category === category);
  if (!items.length) return '';
  return `          <div class="skillgroup">
            <h3>${CATEGORY_LABELS[category].en} <span class="count">${items.length}</span></h3>
${items.map(card).join('\n')}
          </div>`;
}).join('\n');

const total = ALL.length;

const block = `<!-- skills:start -->
        <section id="skills">
          <h2>${total} skills, exactly</h2>
          <p class="lede" style="font-size:16.5px;max-width:62ch">
            A skill is loaded only when it is needed, so it costs nothing until it is used. This is the whole library: the name, what it does, when it runs, and what it needs. Where a technique comes from an open-source project, the project and its licence are named.
          </p>
          <div class="skillgroups">
${groups}
          </div>
        </section>
        <!-- skills:end -->`;

const file = path.join(process.cwd(), 'public', 'landing.html');
let html = fs.readFileSync(file, 'utf8');
if (html.includes('<!-- skills:start -->')) {
  html = html.replace(/<!-- skills:start -->[\s\S]*?<!-- skills:end -->/, block);
} else {
  const start = html.indexOf('<section id="skills">');
  const end = html.indexOf('</section>', start);
  if (start < 0) throw new Error('No skills section to replace.');
  html = html.slice(0, start) + block + html.slice(end + '</section>'.length);
}
fs.writeFileSync(file, html);
console.log(`catalogue: ${total} skills written to public/landing.html`);
