/**
 * Autonomous mode, shared by the server and the web client.
 *
 * One run works toward one goal without a message from the user for every
 * round: the server writes the next instruction into the run's own chat, starts
 * a normal agent run, records the step, and decides whether to continue.
 *
 * The three guardrails are wall-clock minutes, steps, and cost in dollars. They
 * are all on by default and the run stops itself when any of them is reached.
 */

export interface AutonomySettings {
  /** Kept for the settings switch; a run also needs a goal before it can start. */
  enabled: boolean;
  goal: string;
  maxMinutes: number;
  maxSteps: number;
  maxCostUsd: number;
  /** Pause before anything destructive, spending money, or messaging someone. */
  pauseForRisky: boolean;
}

export const AUTONOMY_DEFAULTS: AutonomySettings = {
  enabled: false,
  goal: '',
  maxMinutes: 20,
  maxSteps: 8,
  maxCostUsd: 0.5,
  pauseForRisky: true,
};

export const AUTONOMY_LIMITS = {
  minutes: { min: 1, max: 240 },
  steps: { min: 1, max: 50 },
  costUsd: { min: 0, max: 50 },
  goalChars: 4000,
};

export type AutonomyStatus = 'running' | 'waiting_approval' | 'done' | 'stopped' | 'limit' | 'error';

export type AutonomyStopReason =
  | 'user'
  | 'goal_met'
  | 'blocked'
  | 'wall_clock'
  | 'steps'
  | 'cost'
  | 'usage_cap'
  | 'session_missing'
  | 'error';

export type AutonomyStepStatus = 'running' | 'done' | 'stopped' | 'error' | 'blocked';

export interface AutonomyStepView {
  id: string;
  index: number;
  status: AutonomyStepStatus;
  summary: string;
  toolCalls: number;
  costUsd: number;
  startedAt: number;
  endedAt: number | null;
}

export interface AutonomyRunView {
  id: string;
  sessionId: string;
  goal: string;
  status: AutonomyStatus;
  stopReason: AutonomyStopReason | null;
  stepsDone: number;
  maxSteps: number;
  maxMinutes: number;
  maxCostUsd: number;
  costUsd: number;
  startedAt: number;
  endedAt: number | null;
  elapsedMs: number;
  steps: AutonomyStepView[];
}

export interface AutonomyState {
  settings: AutonomySettings;
  run: AutonomyRunView | null;
  /** True when the account runs tools without asking; autonomous runs still pause for risky ones. */
  autoApproveTools: boolean;
}

/** The agent ends a step with this on its own line when the goal is met. */
export const AUTONOMY_GOAL_MET = '[[GOAL_MET]]';
/** The agent ends a step with this when it cannot continue without the user. */
export const AUTONOMY_BLOCKED = '[[BLOCKED]]';
