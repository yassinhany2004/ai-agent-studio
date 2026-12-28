import type { SkillEngine } from '../skills/engine';
import { renderLoadedSkill } from '../skills/selection';
import { ToolError, type AgentTool, type ToolRuntime } from './types';

async function resolveAllowedSkill(skills: SkillEngine, slug: string, ctx: ToolRuntime) {
  const skill = await skills.getSkillBySlug(slug);
  if (!skill) throw new ToolError(`Skill "${slug}" was not found.`);
  if (!skill.enabled) throw new ToolError(`Skill "${slug}" is disabled.`);
  if (ctx.allowedSkillSlugs && !ctx.allowedSkillSlugs.includes(skill.slug)) {
    throw new ToolError(`Skill "${slug}" is not enabled for the active persona.`);
  }
  return skill;
}

export function createSkillTools(skills: SkillEngine): AgentTool[] {
  const loadSkill: AgentTool = {
    name: 'load_skill',
    description:
      'Load the full instructions of an enabled skill by its slug (from the Skills index in the system prompt). Use this when a task matches a skill description. Progressive disclosure: only load a skill when it is actually needed.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill slug exactly as listed in the Skills index, e.g. "apk-re-triage".' },
      },
      required: ['name'],
    },
    kind: 'read',
    modes: ['plan', 'build'],
    async preview(args) {
      return { title: 'Load skill', summary: `Load full instructions for skill "${args?.name || ''}"` };
    },
    async execute(args, ctx) {
      const slug = String(args?.name || '').trim().toLowerCase();
      if (!slug) throw new ToolError('Skill name is required.');
      const skill = await resolveAllowedSkill(skills, slug, ctx);
      return { output: `Loaded skill instructions:\n\n${renderLoadedSkill(skill)}` };
    },
  };

  const readResource: AgentTool = {
    name: 'read_skill_resource',
    description: 'Read a bundled text resource/script that belongs to an enabled skill (paths are listed when the skill is loaded).',
    parameters: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'Skill slug.' },
        path: { type: 'string', description: 'Resource path relative to the skill folder, e.g. "scripts/analyze.py".' },
      },
      required: ['skill', 'path'],
    },
    kind: 'read',
    modes: ['plan', 'build'],
    async preview(args) {
      return { title: 'Read skill resource', summary: `Read resource "${args?.path || ''}" from skill "${args?.skill || ''}"` };
    },
    async execute(args, ctx) {
      const slug = String(args?.skill || '').trim().toLowerCase();
      const rel = String(args?.path || '').trim();
      if (!slug || !rel) throw new ToolError('skill and path are required.');
      await resolveAllowedSkill(skills, slug, ctx);
      const res = await skills.readResource(slug, rel);
      const max = 16_000;
      const content = res.content.length > max ? `${res.content.slice(0, max)}\n… [resource truncated to ${max} chars]` : res.content;
      return { output: `Resource ${slug}/${res.path}:\n\n${content}` };
    },
  };

  return [loadSkill, readResource];
}
