-- Switchboard Multi-Account & Workspace Schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS accounts (
  uid TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'cloudflare_session',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  account_uid TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, account_uid)
);

CREATE INDEX IF NOT EXISTS idx_workspace_members_uid ON workspace_members (account_uid);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  availability TEXT NOT NULL DEFAULT 'available',
  max_concurrent_tasks INTEGER NOT NULL DEFAULT 4,
  accent_color TEXT NOT NULL DEFAULT 'blue',
  endpoint_url TEXT NOT NULL DEFAULT '',
  connection_type TEXT NOT NULL DEFAULT 'none',
  discovered_tools_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'queued',
  assigned_agent_id TEXT NOT NULL,
  assigned_agent_name TEXT NOT NULL,
  match_score INTEGER NOT NULL DEFAULT 0,
  routing_rationale TEXT NOT NULL DEFAULT '',
  batch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace_created ON tasks (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_runs (
  task_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_runs_workspace_started ON task_runs (workspace_id, started_at DESC);

CREATE TABLE IF NOT EXISTS routing_logs (
  id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  prompt TEXT NOT NULL,
  priority TEXT NOT NULL,
  recommended_agent_id TEXT NOT NULL,
  recommended_agent_name TEXT NOT NULL,
  assigned_agent_id TEXT NOT NULL,
  assigned_agent_name TEXT NOT NULL,
  match_score INTEGER NOT NULL,
  rationale TEXT NOT NULL,
  was_overridden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS idx_routing_logs_workspace_created ON routing_logs (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_health (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  last_run_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id)
);

CREATE TABLE IF NOT EXISTS vault_secrets (
  id TEXT PRIMARY KEY,
  owner_uid TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  label TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  masked_hint TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, scope)
);

CREATE TABLE IF NOT EXISTS monitors (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  interval_ms INTEGER NOT NULL DEFAULT 900000,
  enabled INTEGER NOT NULL DEFAULT 1,
  alert_webhook_url TEXT NOT NULL DEFAULT '',
  seen_ids_json TEXT NOT NULL DEFAULT '[]',
  last_check_at TEXT,
  last_new_count INTEGER NOT NULL DEFAULT 0,
  last_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_monitors_workspace ON monitors (workspace_id);

CREATE TABLE IF NOT EXISTS playbooks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  prompt_template TEXT NOT NULL,
  steps_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_playbooks_workspace ON playbooks (workspace_id);

CREATE TABLE IF NOT EXISTS auth_otp_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
