/**
 * Interrupted runs.
 *
 * A run survives the tab because it lives on the server. It does not survive the
 * server: a deploy, a crash or a restart kills whatever was in flight, and until
 * now the only trace was a row still marked "running" that the next panel read
 * quietly settled to "done". The user was left with a conversation that simply
 * stopped, and no way to tell a finished run from one that was cut in half.
 *
 * On boot this closes those runs honestly: the row becomes "interrupted", and
 * the conversation gets one line saying what happened and that nothing after
 * that point ran. The last good message is still the last message, so the run is
 * resumable: the Resume action starts a new run from exactly there.
 */
import type { StudioDB } from '../db';
import type { EventBus } from '../events';

export const INTERRUPTED_NOTICE =
  'This run was interrupted before it finished: the server restarted while it was working. Nothing after this point ran. Use Resume to continue from the last thing it did.';

interface RunningRow {
  id: string;
  agent_id: string;
  owner_id: string;
  session_id: string | null;
}

/** Closes every run the previous process left open. Returns how many. */
export async function recoverInterruptedRuns(db: StudioDB, bus?: EventBus): Promise<number> {
  const rows = (await db.sql
    .prepare("SELECT id, agent_id, owner_id, session_id FROM agent_runs WHERE status = 'running'")
    .all()) as unknown as RunningRow[];
  if (!rows.length) return 0;
  const now = Date.now();
  for (const row of rows) {
    await db.sql.prepare("UPDATE agent_runs SET status = 'interrupted', ended_at = ? WHERE id = ?").run(now, row.id);
    if (!row.session_id) continue;
    try {
      const session = await db.getSession(row.session_id, row.owner_id);
      if (!session) continue;
      const message = await db.addMessage({
        sessionId: row.session_id,
        role: 'assistant',
        content: INTERRUPTED_NOTICE,
        meta: { interrupted: true, runId: row.id },
      });
      await bus?.emit(row.session_id, 'assistant_message', {
        messageId: message.id,
        content: INTERRUPTED_NOTICE,
        interrupted: true,
      });
    } catch {
      // A session that cannot take the notice must not stop the others closing.
    }
  }
  return rows.length;
}
