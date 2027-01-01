import path from 'node:path';
import type { AgentMode } from '../../shared/types';
import type { ToolDefinition } from '../providers/types';
import type { ReAnalyzer } from '../re/analyzer';
import type { SkillEngine } from '../skills/engine';
import { deletePathTool, editFileTool, listFilesTool, readFileTool, searchFilesTool, writeFileTool } from './fileTools';
import { createReTools } from './reTools';
import { runCommandTool } from './shellTools';
import { createSkillTools } from './skillTools';
import type { AgentTool } from './types';
import { webFetchTool, webSearchTool } from './webTools';
import { createTerminalTool } from './terminalTool';
import type { TerminalService } from '../terminal/service';
import type { BrowserService } from '../browser/service';
import type { ScheduleService } from '../schedule/service';
import type { DeviceService } from '../devices/service';
import { createDeviceControlTools } from './deviceControlTools';
import { createPhoneTools } from './androidTools';
import { createBrowserTools } from './browserTools';
import { createScheduleTools } from './scheduleTools';
import { createSubAgentTools } from './subagentTools';
import { createSelfTools } from './selfTools';
import { createVideoTools } from './videoTools';
import type { VideoService } from '../video/service';
import { SelfService } from '../self/service';
import type { SubAgentBatchInput } from '../agents/subagents';
import type { SubAgentBatchView } from '../../shared/types';

export interface ToolRegistry {
  all: AgentTool[];
  byName: Map<string, AgentTool>;
  forMode: (mode: AgentMode) => AgentTool[];
  schemas: (tools: AgentTool[]) => ToolDefinition[];
}

export function createToolRegistry(deps: {
  /** Fan-out runner, wired to the SubAgents orchestrator once it exists. */
  subAgents?: (input: SubAgentBatchInput) => Promise<SubAgentBatchView>;
  skills: SkillEngine;
  analyzer: ReAnalyzer;
  terminal?: TerminalService;
  browser?: BrowserService;
  schedules?: ScheduleService;
  devices?: DeviceService;
  /**
   * The product's own source. Omitted in tests and one-off callers; the
   * registry then builds its own, so the agent inside the product can still
   * fix the product.
   */
  self?: SelfService;
  /** Film rendering. Omitted when the host cannot encode video. */
  video?: VideoService;
  /**
   * Whether a session's account is the deployment owner, for the self tools.
   * Supplied by the app, which has the database; without it an identified
   * account is refused and an account-less deployment still works.
   */
  isOwner?: (ownerId: string | null) => Promise<boolean>;
  /** Mints a short-lived session for the agent's own account, for product_browse. */
  mintSession?: (userId: string) => Promise<{ token: string; expiresAt: number }>;
}): ToolRegistry {
  const all: AgentTool[] = [
    listFilesTool,
    readFileTool,
    searchFilesTool,
    writeFileTool,
    editFileTool,
    deletePathTool,
    runCommandTool,
    webFetchTool,
    webSearchTool,
    ...createSkillTools(deps.skills),
    ...createReTools(deps.analyzer),
    ...(deps.terminal ? [createTerminalTool(deps.terminal)] : []),
    ...(deps.browser ? createBrowserTools(deps.browser) : []),
    ...(deps.schedules ? createScheduleTools(deps.schedules) : []),
    ...(deps.subAgents ? createSubAgentTools({ run: deps.subAgents }) : []),
    ...(deps.video ? createVideoTools(deps.video) : []),
    // The product's own source, so the agent inside the product can fix it.
    // Built here when the caller did not supply one, from the same data
    // directory the rest of the server uses.
    ...createSelfTools({
      self:
        deps.self
        ?? new SelfService({
          dataDir: process.env.AI_AGENT_STUDIO_DATA_DIR
            ? path.resolve(process.env.AI_AGENT_STUDIO_DATA_DIR)
            : path.join(process.cwd(), 'data'),
        }),
      isOwner: deps.isOwner,
      browser: deps.browser as unknown as Parameters<typeof createSelfTools>[0]['browser'],
      mintSession: deps.mintSession,
    }),
    ...(deps.devices
      ? createDeviceControlTools({
          // Pass the methods explicitly: spreading a class instance copies no
          // prototype methods, so a spread would leave run/inputEnabled missing.
          run: (id, kind, payload, opts) => deps.devices!.run(id, kind, payload, opts),
          inputEnabled: (id) => deps.devices!.inputEnabled(id),
          kindOf: async (id) => (await deps.devices!.get(id))?.kind || 'computer',
        })
      : []),
    ...(deps.devices
      ? createPhoneTools({
          run: (id, kind, payload, opts) => deps.devices!.run(id, kind, payload, opts),
          inputEnabled: (id) => deps.devices!.inputEnabled(id),
          kindOf: async (id) => (await deps.devices!.get(id))?.kind || 'computer',
          // The chat's own target wins when it is a phone; otherwise the newest
          // phone on the account answers, so a chat made after pairing works
          // without pairing again.
          resolvePhone: async (ownerId, deviceId) => {
            // A phone worker is self-sufficient: reach the phone that is actually
            // online, even when the chat still points at an older phone row that
            // a re-pair left behind.
            if (deviceId) {
              const target = await deps.devices!.get(deviceId);
              if (target && target.kind === 'phone' && target.online) return deviceId;
            }
            if (!ownerId) return deviceId || null;
            const rows = await deps.devices!.list(ownerId);
            const phones = rows.filter((d) => d.kind === 'phone');
            const live = phones.find((d) => d.online);
            if (live) return live.id;
            if (deviceId) {
              const target = await deps.devices!.get(deviceId);
              if (target && target.kind === 'phone') return deviceId;
            }
            return phones.length ? phones[0].id : null;
          },
        })
      : []),
  ];
  const byName = new Map(all.map((t) => [t.name, t]));
  const forMode = (mode: AgentMode) => (mode === 'chat' ? [] : all.filter((t) => t.modes.includes(mode)));
  const schemas = (tools: AgentTool[]) =>
    tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  return { all, byName, forMode, schemas };
}
