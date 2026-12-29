import type { AgentMode, LiveEventType, ToolKind } from '../../shared/types';

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolRuntime {
  sessionId: string;
  /** The run this call belongs to, when the caller has one. */
  runId?: string;
  /** Account that owns the session, for per-account workspaces and credentials. */
  ownerId?: string | null;
  callId: string;
  workspaceDir: string;
  /** When set, terminal/file tools run on this paired local device instead. */
  deviceId?: string | null;
  dataDir: string;
  signal: AbortSignal;
  /** Emits events on the session live bus (persisted). */
  emit: (type: LiveEventType, data: Record<string, any>) => void;
  /** Slugs of skills this persona/session may load, or null for all enabled skills. */
  allowedSkillSlugs: string[] | null;
  /** Optional Tavily API key for web_search. */
  webSearchKey?: string;
  /** Hosted browser driver, present when a browser provider is configured. */
  browser?: unknown;
  /** Schedule store, present when the server runs a schedule ticker. */
  schedules?: unknown;
}

export interface ToolResult {
  output: string;
  data?: any;
}

export interface ToolPreview {
  title: string;
  summary: string;
  details?: string;
  diff?: string;
  kind?: ToolKind;
  alwaysAsk?: boolean;
  canRemember?: boolean;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  kind: ToolKind;
  modes: AgentMode[];
  preview(args: Record<string, any>, ctx: ToolRuntime): Promise<ToolPreview>;
  execute(args: Record<string, any>, ctx: ToolRuntime): Promise<ToolResult>;
}

export interface ProviderToolSchema {
  name: string;
  description: string;
  parameters: Record<string, any>;
}
