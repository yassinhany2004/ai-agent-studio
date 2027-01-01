/**
 * The Agents layer.
 *
 * An agent is a durable worker: identity, its own workspace on the instance,
 * its own Postgres memory, its own harness choice and credentials, and a log of
 * every run and step. Projects group agents over one shared workspace.
 *
 * Portable DDL: TEXT and BIGINT only, so SQLite and Postgres both take it.
 */
export const AGENTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    glyph TEXT NOT NULL DEFAULT 'robot',
    persona_id TEXT,
    harness TEXT NOT NULL DEFAULT 'none',
    workspace_dir TEXT NOT NULL DEFAULT '',
    session_id TEXT,
    unrestricted INTEGER NOT NULL DEFAULT 0,
    daily_token_cap INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_memory (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    title TEXT NOT NULL DEFAULT '',
    started_at BIGINT NOT NULL,
    ended_at BIGINT
  );
  CREATE TABLE IF NOT EXISTS agent_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_agents (
    project_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT '',
    lock_path TEXT NOT NULL DEFAULT '',
    lock_at BIGINT,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (project_id, agent_id)
  );
  CREATE TABLE IF NOT EXISTS agent_credentials (
    agent_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    blob TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (agent_id, harness)
  );
  CREATE TABLE IF NOT EXISTS agent_channels (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    external_id TEXT NOT NULL DEFAULT '',
    link_code TEXT,
    linked_at BIGINT,
    created_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_inbox (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at BIGINT NOT NULL
  );
`;
