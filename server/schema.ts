/**
 * Storage schemas. The studio runs on SQLite by default and on Postgres when
 * DATABASE_URL is set (hosted deployments, where the local disk is wiped on
 * every restart). Both schemas describe the same tables; the storage layer in
 * db.ts only uses SQL that both engines accept.
 */

export const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    protocol TEXT NOT NULL,
    api_key_enc TEXT NOT NULL DEFAULT '',
    key_hint TEXT NOT NULL DEFAULT '',
    headers_json TEXT NOT NULL DEFAULT '{}',
    models_fetched_at INTEGER,
    models_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    context_window INTEGER NOT NULL DEFAULT 128000,
    max_output_tokens INTEGER NOT NULL DEFAULT 4096,
    input_price REAL NOT NULL DEFAULT 0,
    output_price REAL NOT NULL DEFAULT 0,
    temperature REAL NOT NULL DEFAULT 0.7,
    max_tokens INTEGER NOT NULL DEFAULT 4096,
    top_p REAL NOT NULL DEFAULT 1,
    streaming INTEGER NOT NULL DEFAULT 1,
    tool_calling INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'fetched',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(provider_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    project_id TEXT NOT NULL DEFAULT 'prj_default',
    title TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'build',
    persona_id TEXT NOT NULL DEFAULT 'builtin-general-en',
    provider_id TEXT,
    model_id TEXT,
    workspace_dir TEXT NOT NULL,
    token_budget INTEGER NOT NULL DEFAULT 250000,
    memory TEXT NOT NULL DEFAULT '',
    compacted_count INTEGER NOT NULL DEFAULT 0,
    permissions_override TEXT NOT NULL DEFAULT '{}',
    sub_agent INTEGER NOT NULL DEFAULT 0,
    parent_session_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    tool_calls TEXT,
    tool_call_id TEXT,
    name TEXT,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    usage TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    ts INTEGER NOT NULL,
    UNIQUE(session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
  CREATE TABLE IF NOT EXISTS usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    provider_id TEXT,
    model_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'chat',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_log(session_id);
  CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '🤖',
    description TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    default_provider_id TEXT,
    default_model_id TEXT,
    temperature REAL NOT NULL DEFAULT 0.7,
    enabled_skills TEXT NOT NULL DEFAULT '[]',
    tool_permissions TEXT NOT NULL DEFAULT '{}',
    language TEXT NOT NULL DEFAULT 'auto',
    is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '1.0.0',
    instructions TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'paste',
    dir_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS response_cache (
    key TEXT PRIMARY KEY,
    response TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_owner INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    used_by TEXT,
    used_at INTEGER
  );

  -- Free-tier replies per account per UTC day (the shared free endpoint has a
  -- daily ceiling for the whole server, so one account must not spend it).
  CREATE TABLE IF NOT EXISTS free_tier_usage (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  -- Replies spent on the studio's own free provider (the key the server holds)
  -- per account per UTC day. Separate from free_tier_usage so the two free
  -- paths never eat each other's allowance, and kept in the database so a
  -- restart cannot hand out a second day.
  CREATE TABLE IF NOT EXISTS studio_free_usage (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    -- How this session came to exist: 'password' for the sign-in form, 'device'
    -- for a phone that traded its paired device token for a session, so a phone
    -- session can be told apart from a browser one and revoked with its device.
    source TEXT,
    device_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

  -- Rendered films. The file lives on disk for the life of the process, and the
  -- bytes are also kept here so a film outlives a deploy on a host whose disk is
  -- wiped: a link sent to somebody has to keep working tomorrow.
  CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY,
    job_json TEXT NOT NULL,
    data_b64 TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
`;

export const POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    protocol TEXT NOT NULL,
    api_key_enc TEXT NOT NULL DEFAULT '',
    key_hint TEXT NOT NULL DEFAULT '',
    headers_json TEXT NOT NULL DEFAULT '{}',
    models_fetched_at BIGINT,
    models_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    context_window BIGINT NOT NULL DEFAULT 128000,
    max_output_tokens BIGINT NOT NULL DEFAULT 4096,
    input_price DOUBLE PRECISION NOT NULL DEFAULT 0,
    output_price DOUBLE PRECISION NOT NULL DEFAULT 0,
    temperature DOUBLE PRECISION NOT NULL DEFAULT 0.7,
    max_tokens BIGINT NOT NULL DEFAULT 4096,
    top_p DOUBLE PRECISION NOT NULL DEFAULT 1,
    streaming INTEGER NOT NULL DEFAULT 1,
    tool_calling INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'fetched',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    UNIQUE(provider_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    project_id TEXT NOT NULL DEFAULT 'prj_default',
    title TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'build',
    persona_id TEXT NOT NULL DEFAULT 'builtin-general-en',
    provider_id TEXT,
    model_id TEXT,
    workspace_dir TEXT NOT NULL,
    token_budget BIGINT NOT NULL DEFAULT 250000,
    memory TEXT NOT NULL DEFAULT '',
    compacted_count INTEGER NOT NULL DEFAULT 0,
    permissions_override TEXT NOT NULL DEFAULT '{}',
    sub_agent INTEGER NOT NULL DEFAULT 0,
    parent_session_id TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    tool_calls TEXT,
    tool_call_id TEXT,
    name TEXT,
    tokens_est INTEGER NOT NULL DEFAULT 0,
    usage TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);
  CREATE TABLE IF NOT EXISTS events (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    ts BIGINT NOT NULL,
    UNIQUE(session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, seq);
  CREATE TABLE IF NOT EXISTS usage_log (
    id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    provider_id TEXT,
    model_id TEXT,
    purpose TEXT NOT NULL DEFAULT 'chat',
    prompt_tokens BIGINT NOT NULL DEFAULT 0,
    completion_tokens BIGINT NOT NULL DEFAULT 0,
    total_tokens BIGINT NOT NULL DEFAULT 0,
    cost DOUBLE PRECISION NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_log(session_id);
  CREATE TABLE IF NOT EXISTS personas (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT NOT NULL DEFAULT '🤖',
    description TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    default_provider_id TEXT,
    default_model_id TEXT,
    temperature DOUBLE PRECISION NOT NULL DEFAULT 0.7,
    enabled_skills TEXT NOT NULL DEFAULT '[]',
    tool_permissions TEXT NOT NULL DEFAULT '{}',
    language TEXT NOT NULL DEFAULT 'auto',
    is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '1.0.0',
    instructions TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    source TEXT NOT NULL DEFAULT 'paste',
    dir_path TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS response_cache (
    key TEXT PRIMARY KEY,
    response TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    is_owner INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at BIGINT NOT NULL,
    expires_at BIGINT,
    used_by TEXT,
    used_at BIGINT
  );

  CREATE TABLE IF NOT EXISTS free_tier_usage (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  -- Replies spent on the studio's own free provider (the key the server holds)
  -- per account per UTC day. Separate from free_tier_usage so the two free
  -- paths never eat each other's allowance, and kept in the database so a
  -- restart cannot hand out a second day.
  CREATE TABLE IF NOT EXISTS studio_free_usage (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    last_seen BIGINT NOT NULL,
    source TEXT,
    device_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

  -- Rendered films. The file lives on disk for the life of the process, and the
  -- bytes are also kept here so a film outlives a deploy on a host whose disk is
  -- wiped: a link sent to somebody has to keep working tomorrow.
  CREATE TABLE IF NOT EXISTS videos (
    id TEXT PRIMARY KEY,
    job_json TEXT NOT NULL,
    data_b64 TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at);
`;

/**
 * MCP servers. One DDL for both engines: every column is TEXT or INTEGER.
 * A server row is a config entry (transport + address), and its last tool
 * inventory is cached so the UI can show tools without reconnecting.
 */
export const MCP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    command TEXT NOT NULL DEFAULT '',
    args_json TEXT NOT NULL DEFAULT '[]',
    env_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    tools_json TEXT NOT NULL DEFAULT '[]',
    last_sync_at BIGINT,
    last_error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
`;

/** Encrypted harness credentials, one row per account and harness. */
export const TERMINAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS terminal_credentials (
    owner_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    blob TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (owner_id, harness)
  );
`;

/**
 * Installed plugins. The manifest lives in the row, so a plugin survives a
 * wiped disk (the hosted deployment) without any files on hand. Every column is
 * TEXT or INTEGER so the same DDL runs on SQLite and Postgres.
 */
export const PLUGIN_SCHEMA = `
  CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1.0.0',
    description TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    manifest_json TEXT NOT NULL,
    approved_permissions TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'file',
    dir_path TEXT NOT NULL DEFAULT '',
    mcp_ids_json TEXT NOT NULL DEFAULT '[]',
    last_error TEXT,
    installed_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_plugins_owner ON plugins(owner_id, slug);
`;
