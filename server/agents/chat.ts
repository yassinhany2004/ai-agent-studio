/**
 * Agent chat: the conversation an agent owns.
 *
 * An agent's chat is a real session, so it runs through the same runner, the
 * same event log and the same usage ledger as any other chat - but it lives in
 * the database, not in a browser tab. That is what makes an agent persistent:
 * the page can close mid-run, the work still finishes, and the thread is still
 * there when the page comes back. Its workspace is the agent's own directory,
 * so the files it writes belong to it alone.
 */
import path from 'node:path';
import type { StudioDB } from '../db';
import type { AgentService } from './service';

export class AgentChatService {
  private readonly db: StudioDB;
  private readonly agents: AgentService;

  constructor(db: StudioDB, agents: AgentService) {
    this.db = db;
    this.agents = agents;
  }

  /** The agent's one conversation, created on first use and reused forever. */
  async ensureSession(ownerId: string, agentId: string): Promise<string> {
    const agent = await this.agents.get(ownerId, agentId);
    if (agent.session_id) {
      const existing = await this.db.getSession(agent.session_id, ownerId);
      if (existing) return existing.id;
    }
    const session = await this.db.createSession({
      ownerId,
      title: `Agent · ${agent.name}`.slice(0, 120),
      mode: 'build',
      personaId: agent.persona_id || undefined,
      workspaceDir: path.join(this.agents.workspaceFor(ownerId, agent.id), 'files'),
    });
    await this.agents.setSession(agent.id, session.id);
    return session.id;
  }
}
