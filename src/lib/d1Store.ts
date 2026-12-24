import type {
  AgentRecord,
  RoutingLogRecord,
  TaskRecord,
} from '../types.ts';
import type { AuthenticatedUser, TaskRunRecord } from './backendCore.ts';
import { decryptSecret, encryptSecret } from './secretVault.ts';

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ success: boolean }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: string;
  ownerUid: string;
  createdAt: string;
}

export interface AgentHealthStats {
  agentId: string;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastError: string;
  lastRunAt: string;
}

export interface VaultSecretMetadata {
  id: string;
  scope: string;
  label: string;
  maskedHint: string;
  updatedAt: string;
}

export interface ServerMonitorRecord {
  id: string;
  workspaceId: string;
  ownerUid: string;
  title: string;
  instruction: string;
  agentId: string;
  agentName: string;
  endpointUrl: string;
  intervalMs: number;
  enabled: boolean;
  alertWebhookUrl: string;
  seenIds: string[];
  lastCheckAt: string | null;
  lastNewCount: number;
  lastSummary: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlaybookStep {
  agentId: string;
  agentName: string;
  taskTitle: string;
}

export interface PlaybookRecord {
  id: string;
  workspaceId: string;
  ownerUid: string;
  name: string;
  description: string;
  promptTemplate: string;
  steps: PlaybookStep[];
  createdAt: string;
  updatedAt: string;
}

export function defaultWorkspaceIdForUser(uid: string): string {
  return `ws_${uid}`;
}

export async function ensureAccountAndDefaultWorkspace(
  db: D1DatabaseLike,
  user: AuthenticatedUser,
): Promise<WorkspaceSummary> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO accounts (uid, email, display_name, provider, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`,
    )
    .bind(user.uid, user.email, user.displayName, user.provider, now, now)
    .run();

  const defaultId = defaultWorkspaceIdForUser(user.uid);
  await db
    .prepare(
      `INSERT OR IGNORE INTO workspaces (id, owner_uid, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(defaultId, user.uid, 'Personal Workspace', now, now)
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO workspace_members (workspace_id, account_uid, role, created_at)
       VALUES (?, ?, 'owner', ?)`,
    )
    .bind(defaultId, user.uid, now)
    .run();

  return {
    id: defaultId,
    name: 'Personal Workspace',
    role: 'owner',
    ownerUid: user.uid,
    createdAt: now,
  };
}

export async function listWorkspaces(
  db: D1DatabaseLike,
  uid: string,
): Promise<WorkspaceSummary[]> {
  const { results } = await db
    .prepare(
      `SELECT w.id, w.name, w.owner_uid, w.created_at, m.role
       FROM workspaces w
       JOIN workspace_members m ON m.workspace_id = w.id
       WHERE m.account_uid = ?
       ORDER BY w.created_at ASC`,
    )
    .bind(uid)
    .all<{ id: string; name: string; owner_uid: string; created_at: string; role: string }>();

  return results.map((r) => ({
    id: r.id,
    name: r.name,
    ownerUid: r.owner_uid,
    role: r.role,
    createdAt: r.created_at,
  }));
}

export async function createWorkspace(
  db: D1DatabaseLike,
  uid: string,
  name: string,
): Promise<WorkspaceSummary> {
  const id = `ws_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const now = new Date().toISOString();
  const cleanName = name.trim().slice(0, 60) || 'Team Workspace';
  await db
    .prepare(
      `INSERT INTO workspaces (id, owner_uid, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(id, uid, cleanName, now, now)
    .run();
  await db
    .prepare(
      `INSERT INTO workspace_members (workspace_id, account_uid, role, created_at) VALUES (?, ?, 'owner', ?)`,
    )
    .bind(id, uid, now)
    .run();
  return { id, name: cleanName, role: 'owner', ownerUid: uid, createdAt: now };
}

export async function verifyWorkspaceAccess(
  db: D1DatabaseLike,
  uid: string,
  workspaceId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT workspace_id FROM workspace_members WHERE workspace_id = ? AND account_uid = ?`,
    )
    .bind(workspaceId, uid)
    .first();
  return Boolean(row);
}

export async function getWorkspaceSnapshot(
  db: D1DatabaseLike,
  workspaceId: string,
): Promise<{
  agents: AgentRecord[];
  tasks: TaskRecord[];
  logs: RoutingLogRecord[];
  agentHealth: Record<string, AgentHealthStats>;
  monitors: ServerMonitorRecord[];
  playbooks: PlaybookRecord[];
}> {
  const [agentRows, taskRows, logRows, healthRows, monitorRows, playbookRows] = await Promise.all([
    db
      .prepare(`SELECT * FROM agents WHERE workspace_id = ? ORDER BY name ASC LIMIT 100`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 250`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT * FROM routing_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT * FROM agent_health WHERE workspace_id = ?`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT * FROM monitors WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
    db
      .prepare(`SELECT * FROM playbooks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50`)
      .bind(workspaceId)
      .all<Record<string, unknown>>(),
  ]);

  const agents: AgentRecord[] = agentRows.results.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_uid),
    name: String(r.name),
    tagline: String(r.tagline),
    description: String(r.description),
    capabilities: parseJsonArray<string>(r.capabilities_json),
    availability: (r.availability as AgentRecord['availability']) || 'available',
    maxConcurrentTasks: Number(r.max_concurrent_tasks) || 4,
    accentColor: (r.accent_color as AgentRecord['accentColor']) || 'blue',
    endpointUrl: String(r.endpoint_url || ''),
    connectionType: (r.connection_type as AgentRecord['connectionType']) || 'none',
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));

  const tasks: TaskRecord[] = taskRows.results.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_uid),
    title: String(r.title),
    description: String(r.description || ''),
    priority: (r.priority as TaskRecord['priority']) || 'medium',
    status: (r.status as TaskRecord['status']) || 'queued',
    assignedAgentId: String(r.assigned_agent_id),
    assignedAgentName: String(r.assigned_agent_name),
    matchScore: Number(r.match_score) || 0,
    routingRationale: String(r.routing_rationale || ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));

  const logs: RoutingLogRecord[] = logRows.results.map((r) => ({
    id: String(r.id),
    ownerId: String(r.owner_uid),
    prompt: String(r.prompt),
    priority: (r.priority as RoutingLogRecord['priority']) || 'medium',
    recommendedAgentId: String(r.recommended_agent_id),
    recommendedAgentName: String(r.recommended_agent_name),
    assignedAgentId: String(r.assigned_agent_id),
    assignedAgentName: String(r.assigned_agent_name),
    matchScore: Number(r.match_score) || 0,
    rationale: String(r.rationale || ''),
    wasOverridden: Boolean(r.was_overridden),
    createdAt: String(r.created_at),
  }));

  const agentHealth: Record<string, AgentHealthStats> = {};
  for (const r of healthRows.results) {
    const success = Number(r.success_count) || 0;
    const failure = Number(r.failure_count) || 0;
    const total = Math.max(1, success + failure);
    const id = String(r.agent_id);
    agentHealth[id] = {
      agentId: id,
      successCount: success,
      failureCount: failure,
      consecutiveFailures: Number(r.consecutive_failures) || 0,
      avgLatencyMs: Math.round((Number(r.total_latency_ms) || 0) / total),
      lastError: String(r.last_error || ''),
      lastRunAt: String(r.last_run_at || ''),
    };
  }

  const monitors: ServerMonitorRecord[] = monitorRows.results.map(mapMonitorRow);
  const playbooks: PlaybookRecord[] = playbookRows.results.map(mapPlaybookRow);

  return { agents, tasks, logs, agentHealth, monitors, playbooks };
}

export async function upsertAgentD1(
  db: D1DatabaseLike,
  workspaceId: string,
  ownerUid: string,
  agent: AgentRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO agents (
         id, workspace_id, owner_uid, name, tagline, description, capabilities_json,
         availability, max_concurrent_tasks, accent_color, endpoint_url, connection_type,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, id) DO UPDATE SET
         name = excluded.name,
         tagline = excluded.tagline,
         description = excluded.description,
         capabilities_json = excluded.capabilities_json,
         availability = excluded.availability,
         max_concurrent_tasks = excluded.max_concurrent_tasks,
         accent_color = excluded.accent_color,
         endpoint_url = excluded.endpoint_url,
         connection_type = excluded.connection_type,
         updated_at = excluded.updated_at`,
    )
    .bind(
      agent.id,
      workspaceId,
      ownerUid,
      agent.name,
      agent.tagline,
      agent.description,
      JSON.stringify(agent.capabilities),
      agent.availability,
      agent.maxConcurrentTasks,
      agent.accentColor,
      agent.endpointUrl || '',
      agent.connectionType || 'none',
      typeof agent.createdAt === 'string' ? agent.createdAt : now,
      now,
    )
    .run();
}

export async function deleteAgentD1(
  db: D1DatabaseLike,
  workspaceId: string,
  agentId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM agents WHERE workspace_id = ? AND id = ?`)
    .bind(workspaceId, agentId)
    .run();
}

export async function upsertTaskD1(
  db: D1DatabaseLike,
  workspaceId: string,
  ownerUid: string,
  task: TaskRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO tasks (
         id, workspace_id, owner_uid, title, description, priority, status,
         assigned_agent_id, assigned_agent_name, match_score, routing_rationale,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, id) DO UPDATE SET
         title = excluded.title,
         description = excluded.description,
         priority = excluded.priority,
         status = excluded.status,
         assigned_agent_id = excluded.assigned_agent_id,
         assigned_agent_name = excluded.assigned_agent_name,
         match_score = excluded.match_score,
         routing_rationale = excluded.routing_rationale,
         updated_at = excluded.updated_at`,
    )
    .bind(
      task.id,
      workspaceId,
      ownerUid,
      task.title,
      task.description,
      task.priority,
      task.status,
      task.assignedAgentId,
      task.assignedAgentName,
      task.matchScore,
      task.routingRationale,
      typeof task.createdAt === 'string' ? task.createdAt : now,
      now,
    )
    .run();
}

export async function deleteTaskD1(
  db: D1DatabaseLike,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM tasks WHERE workspace_id = ? AND id = ?`)
    .bind(workspaceId, taskId)
    .run();
}

export async function insertRoutingLogD1(
  db: D1DatabaseLike,
  workspaceId: string,
  ownerUid: string,
  log: RoutingLogRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT OR REPLACE INTO routing_logs (
         id, workspace_id, owner_uid, prompt, priority,
         recommended_agent_id, recommended_agent_name,
         assigned_agent_id, assigned_agent_name,
         match_score, rationale, was_overridden, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      log.id,
      workspaceId,
      ownerUid,
      log.prompt,
      log.priority,
      log.recommendedAgentId,
      log.recommendedAgentName,
      log.assignedAgentId,
      log.assignedAgentName,
      log.matchScore,
      log.rationale,
      log.wasOverridden ? 1 : 0,
      typeof log.createdAt === 'string' ? log.createdAt : now,
    )
    .run();
}

export async function deleteRoutingLogD1(
  db: D1DatabaseLike,
  workspaceId: string,
  logId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM routing_logs WHERE workspace_id = ? AND id = ?`)
    .bind(workspaceId, logId)
    .run();
}

export async function saveTaskRunD1(
  db: D1DatabaseLike,
  workspaceId: string,
  run: TaskRunRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO task_runs (task_id, workspace_id, owner_uid, status, payload_json, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, task_id) DO UPDATE SET
         status = excluded.status,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
    )
    .bind(run.taskId, workspaceId, run.ownerId, run.status, JSON.stringify(run), run.startedAt, now)
    .run();
}

export async function listTaskRunsD1(
  db: D1DatabaseLike,
  workspaceId: string,
): Promise<TaskRunRecord[]> {
  const { results } = await db
    .prepare(`SELECT payload_json FROM task_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT 100`)
    .bind(workspaceId)
    .all<{ payload_json: string }>();

  const runs: TaskRunRecord[] = [];
  for (const row of results) {
    try {
      runs.push(JSON.parse(row.payload_json) as TaskRunRecord);
    } catch {
      // Ignore corrupt row
    }
  }
  return runs;
}

export async function recordAgentRunHealthD1(
  db: D1DatabaseLike,
  workspaceId: string,
  agentId: string,
  ok: boolean,
  latencyMs: number,
  errorMessage = '',
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO agent_health (
         workspace_id, agent_id, success_count, failure_count, consecutive_failures,
         total_latency_ms, last_error, last_run_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
         success_count = agent_health.success_count + excluded.success_count,
         failure_count = agent_health.failure_count + excluded.failure_count,
         consecutive_failures = CASE WHEN excluded.success_count > 0 THEN 0 ELSE agent_health.consecutive_failures + 1 END,
         total_latency_ms = agent_health.total_latency_ms + excluded.total_latency_ms,
         last_error = CASE WHEN excluded.success_count > 0 THEN '' ELSE excluded.last_error END,
         last_run_at = excluded.last_run_at`,
    )
    .bind(
      workspaceId,
      agentId,
      ok ? 1 : 0,
      ok ? 0 : 1,
      ok ? 0 : 1,
      Math.max(0, Math.round(latencyMs)),
      errorMessage.slice(0, 300),
      now,
    )
    .run();
}

// --- Encrypted Vault CRUD ---

export async function upsertVaultSecretD1(
  db: D1DatabaseLike,
  workspaceId: string,
  ownerUid: string,
  scope: string,
  label: string,
  plaintext: string,
  masterKey: string,
): Promise<VaultSecretMetadata> {
  const encrypted = await encryptSecret(plaintext, masterKey);
  const now = new Date().toISOString();
  const id = `sec_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await db
    .prepare(
      `INSERT INTO vault_secrets (id, owner_uid, workspace_id, scope, label, ciphertext_b64, iv_b64, masked_hint, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, scope) DO UPDATE SET
         label = excluded.label,
         ciphertext_b64 = excluded.ciphertext_b64,
         iv_b64 = excluded.iv_b64,
         masked_hint = excluded.masked_hint,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      ownerUid,
      workspaceId,
      scope.trim().slice(0, 120),
      label.trim().slice(0, 80),
      encrypted.ciphertextB64,
      encrypted.ivB64,
      encrypted.maskedHint,
      now,
    )
    .run();
  return {
    id,
    scope: scope.trim().slice(0, 120),
    label: label.trim().slice(0, 80),
    maskedHint: encrypted.maskedHint,
    updatedAt: now,
  };
}

export async function listVaultSecretsD1(
  db: D1DatabaseLike,
  workspaceId: string,
): Promise<VaultSecretMetadata[]> {
  const { results } = await db
    .prepare(
      `SELECT id, scope, label, masked_hint, updated_at FROM vault_secrets WHERE workspace_id = ? ORDER BY scope ASC`,
    )
    .bind(workspaceId)
    .all<{ id: string; scope: string; label: string; masked_hint: string; updated_at: string }>();

  return results.map((r) => ({
    id: r.id,
    scope: r.scope,
    label: r.label,
    maskedHint: r.masked_hint,
    updatedAt: r.updated_at,
  }));
}

export async function getDecryptedVaultSecretD1(
  db: D1DatabaseLike,
  workspaceId: string,
  scope: string,
  masterKey: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT ciphertext_b64, iv_b64 FROM vault_secrets WHERE workspace_id = ? AND scope = ?`)
    .bind(workspaceId, scope)
    .first<{ ciphertext_b64: string; iv_b64: string }>();
  if (!row) return null;
  try {
    return await decryptSecret(row.ciphertext_b64, row.iv_b64, masterKey);
  } catch {
    return null;
  }
}

export async function deleteVaultSecretD1(
  db: D1DatabaseLike,
  workspaceId: string,
  scope: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM vault_secrets WHERE workspace_id = ? AND scope = ?`)
    .bind(workspaceId, scope)
    .run();
}

// --- Playbooks & Monitors ---

export async function upsertPlaybookD1(
  db: D1DatabaseLike,
  playbook: PlaybookRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO playbooks (id, workspace_id, owner_uid, name, description, prompt_template, steps_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         prompt_template = excluded.prompt_template,
         steps_json = excluded.steps_json,
         updated_at = excluded.updated_at`,
    )
    .bind(
      playbook.id,
      playbook.workspaceId,
      playbook.ownerUid,
      playbook.name.slice(0, 80),
      playbook.description.slice(0, 300),
      playbook.promptTemplate.slice(0, 2000),
      JSON.stringify(playbook.steps.slice(0, 5)),
      playbook.createdAt || now,
      now,
    )
    .run();
}

export async function deletePlaybookD1(
  db: D1DatabaseLike,
  workspaceId: string,
  playbookId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM playbooks WHERE workspace_id = ? AND id = ?`)
    .bind(workspaceId, playbookId)
    .run();
}

export async function upsertMonitorD1(
  db: D1DatabaseLike,
  monitor: ServerMonitorRecord,
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO monitors (
         id, workspace_id, owner_uid, title, instruction, agent_id, agent_name, endpoint_url,
         interval_ms, enabled, alert_webhook_url, seen_ids_json, last_check_at, last_new_count,
         last_summary, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         interval_ms = excluded.interval_ms,
         enabled = excluded.enabled,
         alert_webhook_url = excluded.alert_webhook_url,
         seen_ids_json = excluded.seen_ids_json,
         last_check_at = excluded.last_check_at,
         last_new_count = excluded.last_new_count,
         last_summary = excluded.last_summary,
         updated_at = excluded.updated_at`,
    )
    .bind(
      monitor.id,
      monitor.workspaceId,
      monitor.ownerUid,
      monitor.title.slice(0, 120),
      monitor.instruction.slice(0, 1000),
      monitor.agentId,
      monitor.agentName,
      monitor.endpointUrl,
      Math.max(60_000, monitor.intervalMs),
      monitor.enabled ? 1 : 0,
      monitor.alertWebhookUrl || '',
      JSON.stringify(monitor.seenIds.slice(-500)),
      monitor.lastCheckAt,
      monitor.lastNewCount,
      monitor.lastSummary.slice(0, 4000),
      monitor.createdAt || now,
      now,
    )
    .run();
}

export async function deleteMonitorD1(
  db: D1DatabaseLike,
  workspaceId: string,
  monitorId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM monitors WHERE workspace_id = ? AND id = ?`)
    .bind(workspaceId, monitorId)
    .run();
}

// --- Email OTP Challenges ---

async function hashOtp(email: string, code: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`sb-otp:${email.trim().toLowerCase()}:${code.trim()}`),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function saveOtpChallengeD1(
  db: D1DatabaseLike,
  email: string,
  code: string,
): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const now = Date.now();
  const expiresAt = now + 10 * 60_000;
  const codeHash = await hashOtp(normalized, code);
  await db
    .prepare(
      `INSERT INTO auth_otp_codes (email, code_hash, expires_at, attempts, created_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(email) DO UPDATE SET
         code_hash = excluded.code_hash,
         expires_at = excluded.expires_at,
         attempts = 0,
         created_at = excluded.created_at`,
    )
    .bind(normalized, codeHash, expiresAt, now)
    .run();
}

export async function verifyOtpChallengeD1(
  db: D1DatabaseLike,
  email: string,
  code: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const normalized = email.trim().toLowerCase();
  const row = await db
    .prepare(`SELECT code_hash, expires_at, attempts FROM auth_otp_codes WHERE email = ?`)
    .bind(normalized)
    .first<{ code_hash: string; expires_at: number; attempts: number }>();

  if (!row) return { ok: false, error: 'No active verification code found. Request a new code.' };
  if (row.expires_at < Date.now()) {
    await db.prepare(`DELETE FROM auth_otp_codes WHERE email = ?`).bind(normalized).run();
    return { ok: false, error: 'Verification code expired. Request a new code.' };
  }
  if (row.attempts >= 5) {
    return { ok: false, error: 'Too many incorrect attempts. Request a new code.' };
  }
  const expectedHash = await hashOtp(normalized, code);
  if (expectedHash !== row.code_hash) {
    await db
      .prepare(`UPDATE auth_otp_codes SET attempts = attempts + 1 WHERE email = ?`)
      .bind(normalized)
      .run();
    return { ok: false, error: 'Invalid verification code.' };
  }
  await db.prepare(`DELETE FROM auth_otp_codes WHERE email = ?`).bind(normalized).run();
  return { ok: true };
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapMonitorRow(r: Record<string, unknown>): ServerMonitorRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    ownerUid: String(r.owner_uid),
    title: String(r.title),
    instruction: String(r.instruction),
    agentId: String(r.agent_id),
    agentName: String(r.agent_name),
    endpointUrl: String(r.endpoint_url),
    intervalMs: Number(r.interval_ms) || 900_000,
    enabled: Boolean(r.enabled),
    alertWebhookUrl: String(r.alert_webhook_url || ''),
    seenIds: parseJsonArray<string>(r.seen_ids_json),
    lastCheckAt: typeof r.last_check_at === 'string' ? r.last_check_at : null,
    lastNewCount: Number(r.last_new_count) || 0,
    lastSummary: String(r.last_summary || ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapPlaybookRow(r: Record<string, unknown>): PlaybookRecord {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id),
    ownerUid: String(r.owner_uid),
    name: String(r.name),
    description: String(r.description || ''),
    promptTemplate: String(r.prompt_template),
    steps: parseJsonArray<PlaybookStep>(r.steps_json),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}
