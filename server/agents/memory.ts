/**
 * Agent memory: what an agent carries from one conversation to the next.
 *
 * agent_memory is the table behind the "Postgres-backed memory" an agent has:
 * notes the owner adds, audit lines the studio writes when something visible
 * happens, and a short note at the end of every run saying what the run did.
 *
 * Two rules keep it useful instead of decorative:
 * - It is read. The block below is injected into the agent's system prompt on
 *   every run, so the model actually starts from what it already knows.
 * - It cannot crowd out the conversation. The block is capped in characters,
 *   and the cap is spent by weight first (facts and notes before audit lines
 *   before run digests), then by recency. A memory that never stops growing
 *   would otherwise slowly eat the room the user's own words need.
 *
 * And one rule the product promises: memory is never a prompt archive. A run
 * note records structure - status, how long, how many rounds, which tools ran,
 * which files were touched, which model - and never the text of what was asked
 * or answered. Anything that needs the words can read the conversation they
 * belong to; a paraphrase of them would be a second copy of a prompt that is
 * supposed to be dropped.
 */
import type { StudioDB } from '../db';

/** Characters of memory a prompt may carry. Roughly 1,000 tokens: a cap, not a target. */
export const MEMORY_CHAR_CAP = 4000;
/** Rows read before the cap is applied. */
const SCAN_ROWS = 300;
/** Rows kept per agent; the oldest run digests are dropped first. */
const KEEP_ROWS = 200;
/** Nothing sits forever: memory older than this goes, whatever its kind. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const WEIGHT: Record<string, number> = { fact: 3, preference: 3, note: 2, audit: 1, run: 0 };

export interface AgentMemoryBlock {
  agentId: string;
  text: string;
  rows: number;
  chars: number;
}

/** What a finished run may record about itself. Never prompt or answer text. */
export interface RunDigest {
  status: string;
  durationMs: number;
  rounds: number;
  tools: string[];
  files: string[];
  model: string;
}

interface MemoryRow {
  id?: string;
  kind: string;
  content: string;
  created_at: number;
}

function oneLine(value: unknown, limit: number): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/** The agent that owns a conversation, or null for an ordinary chat. */
export async function agentForSession(db: StudioDB, sessionId: string): Promise<string | null> {
  const row = (await db.sql.prepare('SELECT id FROM agents WHERE session_id = ? LIMIT 1').get(sessionId)) as
    | { id?: string }
    | undefined;
  return row?.id ?? null;
}

/**
 * The block for one run, or null when this conversation belongs to no agent or
 * the agent remembers nothing yet.
 */
export async function agentMemoryFor(db: StudioDB, sessionId: string): Promise<AgentMemoryBlock | null> {
  const agentId = await agentForSession(db, sessionId);
  if (!agentId) return null;
  const rows = (await db.sql
    .prepare('SELECT kind, content, created_at FROM agent_memory WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(agentId, SCAN_ROWS)) as unknown as MemoryRow[];
  if (!rows.length) return null;

  const seen = new Set<string>();
  const ranked = rows
    .map((row, index) => ({ row, index, weight: WEIGHT[String(row.kind)] ?? 1 }))
    .filter((entry) => {
      const key = oneLine(entry.row.content, 400).toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    // Weight first, then newest first (index 0 is the newest row).
    .sort((a, b) => b.weight - a.weight || a.index - b.index);

  const kept: Array<{ kind: string; content: string; created_at: number }> = [];
  let chars = 0;
  for (const entry of ranked) {
    const line = `- [${entry.row.kind}] ${oneLine(entry.row.content, 400)}`;
    if (chars + line.length + 1 > MEMORY_CHAR_CAP) continue;
    kept.push({ kind: entry.row.kind, content: oneLine(entry.row.content, 400), created_at: entry.row.created_at });
    chars += line.length + 1;
  }
  if (!kept.length) return null;
  // Chronological in the prompt: the model reads it as a history, not a ranking.
  kept.sort((a, b) => a.created_at - b.created_at);
  return {
    agentId,
    text: kept.map((row) => `- [${row.kind}] ${row.content}`).join('\n'),
    rows: kept.length,
    chars,
  };
}

/**
 * One note per finished run, so the agent's next conversation starts from what
 * this one did rather than from nothing.
 *
 * Structure only, on purpose: no prompt text, no assistant text, no file
 * contents. It costs no model call and it cannot invent a summary, and it keeps
 * the product's promise that prompts are not retained.
 */
export async function writeRunMemory(db: StudioDB, sessionId: string, info: RunDigest): Promise<void> {
  const agentId = await agentForSession(db, sessionId);
  if (!agentId) return;
  const status = oneLine(info.status, 20) || 'done';
  const seconds = Math.max(1, Math.round((info.durationMs || 0) / 1000));
  const parts = [`Run ${status} in ${seconds}s`];
  if (info.rounds > 0) parts.push(`${Math.round(info.rounds)} round${info.rounds === 1 ? '' : 's'}`);
  const tools = (info.tools || []).filter(Boolean).slice(0, 8);
  if (tools.length) parts.push(`tools ${tools.join(', ')}`);
  const files = (info.files || []).filter(Boolean).slice(0, 5);
  if (files.length) parts.push(`files ${files.join(', ')}`);
  if (info.model) parts.push(`model ${oneLine(info.model, 60)}`);
  const content = parts.join(' \u00b7 ').slice(0, 300);
  await db.sql
    .prepare('INSERT INTO agent_memory (id, agent_id, kind, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(`mem_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`, agentId, 'run', content, Date.now());
  // Bounded twice over: by age, so nothing sits forever, and by count, so an
  // agent that runs every hour cannot carry a year of digests into every prompt.
  await db.sql
    .prepare('DELETE FROM agent_memory WHERE agent_id = ? AND created_at < ?')
    .run(agentId, Date.now() - MAX_AGE_MS);
  await db.sql
    .prepare(
      'DELETE FROM agent_memory WHERE agent_id = ? AND id NOT IN (SELECT id FROM agent_memory WHERE agent_id = ? ORDER BY created_at DESC LIMIT ?)',
    )
    .run(agentId, agentId, KEEP_ROWS);
}
