/**
 * A ceiling per agent, not just per account.
 *
 * The account cap already stops the whole studio from running away. It is not
 * the same thing: an agent that wakes itself at three in the morning and grinds
 * for an hour spends inside the account's allowance, so nothing stops it until
 * the account runs dry and the person is told no at the wrong moment.
 *
 * This gives each agent its own daily token ceiling, set by its owner, checked
 * before a run starts. Zero means no ceiling, which is the default: nothing
 * changes for an agent nobody has given a budget to.
 *
 * The day is UTC, the same day the free tier and the account cap count, so two
 * numbers never disagree about which day they are talking about.
 */
import type { StudioDB } from '../db';

const DAY_MS = 86_400_000;

export interface AgentBudget {
  agentId: string;
  cap: number;
  used: number;
  /** True when the agent has spent its day and must not start. */
  exhausted: boolean;
}

function startOfUtcDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS;
}

export async function agentBudgetFor(db: StudioDB, sessionId: string, now = Date.now()): Promise<AgentBudget | null> {
  const agent = (await db.sql
    .prepare('SELECT id, daily_token_cap FROM agents WHERE session_id = ? LIMIT 1')
    .get(sessionId)) as { id?: string; daily_token_cap?: number } | undefined;
  if (!agent?.id) return null;
  const cap = Number(agent.daily_token_cap || 0);
  if (!Number.isFinite(cap) || cap <= 0) return null;
  const spent = (await db.sql
    .prepare('SELECT COALESCE(SUM(total_tokens), 0) AS used FROM usage_log WHERE session_id = ? AND created_at >= ?')
    .get(sessionId, startOfUtcDay(now))) as { used?: number } | undefined;
  const used = Number(spent?.used || 0);
  return { agentId: agent.id, cap, used, exhausted: used >= cap };
}

export function budgetMessage(budget: AgentBudget, arabic = false): string {
  const fmt = (n: number) => n.toLocaleString('en-US');
  if (arabic) {
    return `الوكيل ده وصل لسقف اليوم (${fmt(budget.used)} من ${fmt(budget.cap)} توكن). وقف هنا وهيكمّل بكرة، أو ارفع السقف من كارت الوكيل.`;
  }
  return `This agent reached its daily ceiling (${fmt(budget.used)} of ${fmt(budget.cap)} tokens). It stops here and can run again tomorrow, or raise the ceiling on the agent's card.`;
}
