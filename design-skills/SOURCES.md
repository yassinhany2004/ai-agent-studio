# Downloaded web-design skills

These skill packs were downloaded from public GitHub repositories to guide the
AI Agent Studio visual redesign. They are kept here as reference / agent skills.

| Folder | Source | Notes |
|---|---|---|
| `web-design-engineer/` | https://github.com/ConardLi/garden-skills (`skills/web-design-engineer`) | Design engineering workflow, critique, redesign protocol |
| `web-design/` | https://github.com/xiaopu-ai/web-design | Spec-first web design workflow, style seeds, motion & quality checklist |
| `refactoring-ui/` | https://github.com/edisonmbli/refactoring-ui-skill | Practical UI rules derived from Refactoring UI |
| `frontend-design/` | https://github.com/anthropics/skills (`skills/frontend-design`) | Anthropic's frontend design guidance |

Each folder keeps its original `SKILL.md` and license/attribution files.

## How they are used

- During development these packs guided the Aurora redesign (`src/styles/redesign.css`,
  `src/components/BackgroundFX.tsx`, `src/components/AiMascot3D.tsx`).
- At seed time, `server/seed.ts` copies each pack's `SKILL.md` into the built-in
  `web-design-engineer` skill as bundled resources:
  - `references/web-design-engineer.md`
  - `references/web-design.md`
  - `references/refactoring-ui.md`
  - `references/frontend-design.md`
  The agent reads them on demand with `read_skill_resource`, keeping the
  progressive-disclosure rule (full text is never injected into every prompt).
- Design personas (General Assistant, Senior Developer, Teacher, Writer and
  their Arabic counterparts) include `web-design-engineer` in their allowed skills.
