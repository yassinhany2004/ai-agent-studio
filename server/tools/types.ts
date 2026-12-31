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
  /**
   * Asks the run's cheap utility model a yes/no question, optionally about a
   * picture, so a multi-step tool can check its own work without spending a
   * full planning turn. Null when the account has no utility model.
   */
  check?: (input: { question: string; imageDataUrl?: string; context?: string }) => Promise<{ yes: boolean; answer: string } | null>;
}

export interface ToolResult {
  output: string;
  data?: any;
  /**
   * What the tool saw, when seeing it is the point of the tool.
   *
   * A tool result is text to the model, so a screenshot that comes back only as
   * a URL leaves the agent able to click but unable to aim. Setting this makes
   * the runner put the picture itself in front of the model on the next turn.
   */
  image?: ToolResultImage;
}

/** A picture a tool took, carried to the model as an image part. */
export interface ToolResultImage {
  /** `data:image/png;base64,…`. This is what the model is shown. */
  dataUrl: string;
  /** One short line for the model, e.g. "screen after clicking Save". */
  alt?: string;
  /** Where the user can open it in the app, when the tool stored it on disk. */
  url?: string;
}

/** Build a tool image from raw bytes, keeping the data URL small and predictable. */
export function toolImage(bytes: Buffer | string, mime = 'image/png', alt?: string, url?: string): ToolResultImage {
  const dataUrl = typeof bytes === 'string'
    ? (bytes.startsWith('data:') ? bytes : `data:${mime};base64,${bytes}`)
    : `data:${mime};base64,${bytes.toString('base64')}`;
  return { dataUrl, alt, url };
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
