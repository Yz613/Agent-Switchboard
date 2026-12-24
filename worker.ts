import {
  VALID_PRIORITIES,
  buildLocalExecutionBrief,
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  dispatchWebhookSafe,
  emailToUid,
  executeAiProviderStream,
  executeMcpRun,
  generateOtpCode,
  getConfiguredProviders,
  isValidEmail,
  resolveAuthenticatedUser,
  routeTaskHybrid,
  sanitizeOverrideHints,
  sanitizeRoutingAgents,
  sanitizeRunAgent,
  selectRunnerMode,
  type BackendEnv,
  type SanitizedRunAgent,
  type TaskRunRecord,
} from './src/lib/backendCore.ts';
import {
  createWorkspace,
  defaultWorkspaceIdForUser,
  deleteAgentD1,
  deleteMonitorD1,
  deletePlaybookD1,
  deleteRoutingLogD1,
  deleteTaskD1,
  deleteVaultSecretD1,
  ensureAccountAndDefaultWorkspace,
  getDecryptedVaultSecretD1,
  getWorkspaceSnapshot,
  insertRoutingLogD1,
  listTaskRunsD1,
  listVaultSecretsD1,
  listWorkspaces,
  recordAgentRunHealthD1,
  saveOtpChallengeD1,
  saveTaskRunD1,
  upsertAgentD1,
  upsertMonitorD1,
  upsertPlaybookD1,
  upsertTaskD1,
  upsertVaultSecretD1,
  verifyOtpChallengeD1,
  verifyWorkspaceAccess,
  type D1DatabaseLike,
  type PlaybookRecord,
  type ServerMonitorRecord,
  type VaultSecretMetadata,
} from './src/lib/d1Store.ts';
import { callMcpTool, discoverMcpTools } from './src/lib/mcpProxy.ts';
import { planPromptWithGeminiHelium } from './src/lib/routingEngine.ts';
import { buildPlan, rosterForRouting } from './src/lib/switchboardRouter.ts';
import { WorkspaceHub } from './src/lib/workspaceHub.ts';
import type { AgentRecord, RoutingLogRecord, TaskPriority, TaskRecord } from './src/types.ts';

export { WorkspaceHub };

interface DurableObjectStubLike {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

interface Env extends BackendEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB?: D1DatabaseLike;
  WORKSPACE_HUB?: DurableObjectNamespaceLike;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const MAX_RUNS_PER_USER = 100;
const RUN_TIMEOUT_MS = 55_000;

// Ephemeral fallback caches when D1 / DO bindings are not yet attached
const runsByOwner = new Map<string, Map<string, TaskRunRecord>>();
const memoryOtp = new Map<string, { code: string; expiresAt: number; attempts: number }>();
const memoryPlaybooks = new Map<string, PlaybookRecord[]>();
const memoryMonitors = new Map<string, ServerMonitorRecord[]>();
const memoryVault = new Map<string, Map<string, { meta: VaultSecretMetadata; value: string }>>();

function getUserRuns(uid: string): Map<string, TaskRunRecord> {
  let map = runsByOwner.get(uid);
  if (!map) {
    map = new Map<string, TaskRunRecord>();
    runsByOwner.set(uid, map);
  }
  return map;
}

function saveUserRunMemory(uid: string, run: TaskRunRecord): void {
  const map = getUserRuns(uid);
  map.set(run.taskId, run);
  if (map.size > MAX_RUNS_PER_USER) {
    const sorted = [...map.values()].sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    );
    map.clear();
    for (const item of sorted.slice(0, MAX_RUNS_PER_USER)) {
      map.set(item.taskId, item);
    }
  }
}

function listUserRunsMemory(uid: string): TaskRunRecord[] {
  return [...getUserRuns(uid).values()].sort(
    (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
  );
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function getHubStub(env: Env, workspaceId: string): DurableObjectStubLike | null {
  if (!env.WORKSPACE_HUB) return null;
  const id = env.WORKSPACE_HUB.idFromName(workspaceId);
  return env.WORKSPACE_HUB.get(id);
}

async function broadcastToHub(env: Env, workspaceId: string, event: string, data: unknown) {
  const stub = getHubStub(env, workspaceId);
  if (!stub) return;
  await stub
    .fetch('https://workspace-hub/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event, data }),
    })
    .catch(() => {});
}

function getVaultMasterKey(env: Env): string {
  return env.VAULT_KEK?.trim() || env.SESSION_SECRET?.trim() || '';
}

async function resolveEffectiveEnv(env: Env, workspaceId: string): Promise<BackendEnv> {
  const merged: BackendEnv = { ...env };
  const scopes: Array<[string, keyof BackendEnv]> = [
    ['provider:gemini', 'GEMINI_API_KEY'],
    ['provider:openai', 'OPENAI_API_KEY'],
    ['provider:anthropic', 'ANTHROPIC_API_KEY'],
    ['provider:xai', 'XAI_API_KEY'],
    ['webhook:signing_secret', 'WEBHOOK_SIGNING_SECRET'],
  ];

  const masterKey = getVaultMasterKey(env);
  if (env.DB && masterKey) {
    await Promise.all(
      scopes.map(async ([scope, envKey]) => {
        const val = await getDecryptedVaultSecretD1(env.DB!, workspaceId, scope, masterKey);
        if (val) merged[envKey] = val;
      }),
    );
  } else {
    const wsVault = memoryVault.get(workspaceId);
    if (wsVault) {
      for (const [scope, envKey] of scopes) {
        const entry = wsVault.get(scope);
        if (entry?.value) merged[envKey] = entry.value;
      }
    }
  }
  return merged;
}

async function resolveWorkspaceId(
  request: Request,
  env: Env,
  uid: string,
): Promise<string> {
  const url = new URL(request.url);
  const requested =
    url.searchParams.get('workspaceId')?.trim() ||
    request.headers.get('x-switchboard-workspace')?.trim() ||
    '';
  const defaultId = defaultWorkspaceIdForUser(uid);
  if (!requested || requested === defaultId) return defaultId;
  if (env.DB) {
    const ok = await verifyWorkspaceAccess(env.DB, uid, requested);
    if (ok) return requested;
  }
  return defaultId;
}

async function runSingleJob(params: {
  run: TaskRunRecord;
  workspaceId: string;
  agent: SanitizedRunAgent;
  env: Env;
  effectiveEnv: BackendEnv;
  mcpToken?: string;
  matchScore?: number;
  launchedInBrowser?: boolean;
}): Promise<TaskRunRecord> {
  const { run, workspaceId, agent, env, effectiveEnv, mcpToken, matchScore, launchedInBrowser } =
    params;
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, RUN_TIMEOUT_MS);

  const persistAndBroadcast = async (message?: string) => {
    if (message) run.logs.push({ at: new Date().toISOString(), message });
    saveUserRunMemory(run.ownerId, run);
    if (env.DB) {
      await saveTaskRunD1(env.DB, workspaceId, run).catch(() => {});
    }
    await broadcastToHub(env, workspaceId, 'run_update', { run });
  };

  try {
    if (run.mode === 'mcp') {
      const output = await executeMcpRun({
        endpointUrl: agent.endpointUrl,
        token: mcpToken,
        prompt: run.prompt,
        agentName: agent.name,
        onLog: (msg) => {
          void persistAndBroadcast(msg);
        },
      });
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = output.slice(0, 12000);
      await persistAndBroadcast(`MCP execution completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
    } else if (run.mode === 'webhook') {
      await persistAndBroadcast(`Sending HTTPS POST webhook to ${agent.name}...`);
      const res = await dispatchWebhookSafe({
        endpointUrl: agent.endpointUrl,
        agentName: agent.name,
        taskId: run.taskId,
        taskTitle: run.taskTitle,
        prompt: run.prompt,
        priority: run.priority,
        matchScore,
        signingSecret: effectiveEnv.WEBHOOK_SIGNING_SECRET,
        signal: controller.signal,
        onRetry: (attempt, status) => {
          void persistAndBroadcast(`Webhook returned HTTP ${status}; retrying (attempt ${attempt + 1})...`);
        },
      });
      if (!res.ok) throw new Error(res.error);
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = res.responseBody || `Webhook accepted task (HTTP ${res.statusCode}).`;
      await persistAndBroadcast(`Webhook responded with HTTP ${res.statusCode}.`);
    } else if (
      run.mode === 'gemini' ||
      run.mode === 'openai' ||
      run.mode === 'anthropic' ||
      run.mode === 'xai'
    ) {
      await persistAndBroadcast(`Streaming ${run.mode.toUpperCase()} response for ${agent.name}...`);
      let lastBroadcastAt = 0;
      const output = await executeAiProviderStream(
        run.mode,
        effectiveEnv,
        agent,
        run.taskTitle,
        run.prompt,
        run.priority,
        controller.signal,
        (chunk) => {
          run.output = ((run.output || '') + chunk).slice(0, 12000);
          const now = Date.now();
          if (now - lastBroadcastAt >= 120) {
            lastBroadcastAt = now;
            void broadcastToHub(env, workspaceId, 'run_chunk', {
              taskId: run.taskId,
              chunk,
              output: run.output,
            });
          }
        },
        (attempt, status) => {
          void persistAndBroadcast(`Provider returned HTTP ${status}; retrying (attempt ${attempt + 1})...`);
        },
      );
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = output.slice(0, 12000);
      await persistAndBroadcast(`Completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
    } else if (run.mode === 'web_launch') {
      run.status = 'launched';
      run.output = `Task routed to ${agent.name} (${agent.endpointUrl}).\n\nPrompt:\n${run.prompt}\n\nTip: Add your API key in the Vault tab or via wrangler secret for autonomous execution.`;
      await persistAndBroadcast(
        launchedInBrowser
          ? `Opened ${agent.name} in a new tab with your prompt ready.`
          : `Prepared web launch for ${agent.name}. Click "Open ${agent.name}" to continue.`,
      );
    } else {
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = buildLocalExecutionBrief(agent, run.taskTitle, run.prompt, run.priority);
      await persistAndBroadcast('Execution brief ready.');
    }

    if (env.DB && (run.status === 'completed' || run.status === 'launched')) {
      await recordAgentRunHealthD1(env.DB, workspaceId, agent.id, true, run.durationMs ?? 0).catch(() => {});
    }
  } catch (err) {
    if (run.status !== 'cancelled') {
      const failedAt = new Date().toISOString();
      run.status = 'failed';
      run.completedAt = failedAt;
      run.durationMs = Math.max(0, new Date(failedAt).getTime() - new Date(run.startedAt).getTime());
      run.error = timedOut
        ? 'Execution timed out before the upstream service responded.'
        : err instanceof Error
          ? err.message
          : 'Agent execution failed.';
      await persistAndBroadcast(`Error: ${run.error}`);
      if (env.DB) {
        await recordAgentRunHealthD1(
          env.DB,
          workspaceId,
          agent.id,
          false,
          run.durationMs ?? 0,
          run.error,
        ).catch(() => {});
      }
    }
  } finally {
    clearTimeout(timeout);
  }
  return run;
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // Public health & auth routes
      if (pathname === '/api/health' && request.method === 'GET') {
        const providers = getConfiguredProviders(env);
        return jsonResponse({
          ok: true,
          providers,
          authMode: env.SESSION_SECRET?.trim() ? 'signed' : 'unsigned-dev',
          requireOtp: env.REQUIRE_OTP === 'true',
          aiRouting: providers.gemini ? 'gemini-decision-2' : 'hybrid-local',
          cloudD1: Boolean(env.DB),
          durableHub: Boolean(env.WORKSPACE_HUB),
        });
      }

      if (pathname === '/api/auth/me' && request.method === 'GET') {
        const user = await resolveAuthenticatedUser(request.headers, env);
        if (user && env.DB) {
          await ensureAccountAndDefaultWorkspace(env.DB, user).catch(() => {});
        }
        return jsonResponse({
          user,
          requireOtp: env.REQUIRE_OTP === 'true',
          cloudD1: Boolean(env.DB),
          durableHub: Boolean(env.WORKSPACE_HUB),
        });
      }

      if (pathname === '/api/auth/request-otp' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { email?: string };
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!isValidEmail(email)) {
          return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
        }
        const code = generateOtpCode();
        if (env.DB) {
          await saveOtpChallengeD1(env.DB, email, code);
        } else {
          memoryOtp.set(email, { code, expiresAt: Date.now() + 10 * 60_000, attempts: 0 });
        }

        let deliveredVia = 'dev';
        if (env.RESEND_API_KEY?.trim()) {
          const from = env.OTP_FROM_EMAIL?.trim() || 'Switchboard <no-reply@switchboard.app>';
          const mailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`,
            },
            body: JSON.stringify({
              from,
              to: [email],
              subject: `Your Switchboard sign-in code: ${code}`,
              text: `Your Switchboard verification code is ${code}. It expires in 10 minutes.`,
            }),
          });
          if (!mailRes.ok) {
            return jsonResponse({ error: 'Unable to send verification email right now.' }, 502);
          }
          deliveredVia = 'email';
        }

        return jsonResponse({
          ok: true,
          deliveredVia,
          ...(deliveredVia === 'dev' && !env.SESSION_SECRET?.trim() ? { devCode: code } : {}),
        });
      }

      if (pathname === '/api/auth/verify-otp' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as {
          email?: string;
          code?: string;
          displayName?: string;
        };
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!isValidEmail(email) || !/^\d{6}$/.test(code)) {
          return jsonResponse({ error: 'Enter your email and 6-digit verification code.' }, 400);
        }

        if (env.DB) {
          const check = await verifyOtpChallengeD1(env.DB, email, code);
          if (!check.ok) return jsonResponse({ error: check.error }, 401);
        } else {
          const entry = memoryOtp.get(email);
          if (!entry || entry.expiresAt < Date.now()) {
            memoryOtp.delete(email);
            return jsonResponse({ error: 'Verification code expired. Request a new code.' }, 401);
          }
          if (entry.attempts >= 5) {
            return jsonResponse({ error: 'Too many attempts. Request a new code.' }, 401);
          }
          if (entry.code !== code) {
            entry.attempts += 1;
            return jsonResponse({ error: 'Invalid verification code.' }, 401);
          }
          memoryOtp.delete(email);
        }

        const displayName = (
          (typeof body.displayName === 'string' ? body.displayName.trim() : '') ||
          email.split('@')[0] ||
          'Workspace Owner'
        ).slice(0, 100);
        const token = await createSessionToken({ email, displayName }, env.SESSION_SECRET);
        const uid = await emailToUid(email);
        const user = { uid, email, displayName, provider: 'cloudflare_session' as const };
        if (env.DB) await ensureAccountAndDefaultWorkspace(env.DB, user).catch(() => {});

        return jsonResponse(
          { user },
          200,
          { 'Set-Cookie': buildSessionCookieHeader(token, url.protocol === 'https:') },
        );
      }

      if (pathname === '/api/auth/login' && request.method === 'POST') {
        if (env.REQUIRE_OTP === 'true') {
          return jsonResponse({ error: 'Email verification code is required to sign in.' }, 403);
        }
        const body = (await request.json().catch(() => ({}))) as {
          email?: string;
          displayName?: string;
        };
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!isValidEmail(email)) {
          return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
        }
        const displayName = (
          (typeof body.displayName === 'string' ? body.displayName.trim() : '') ||
          email.split('@')[0] ||
          'Workspace Owner'
        ).slice(0, 100);
        const token = await createSessionToken({ email, displayName }, env.SESSION_SECRET);
        const uid = await emailToUid(email);
        const user = { uid, email, displayName, provider: 'cloudflare_session' as const };
        if (env.DB) await ensureAccountAndDefaultWorkspace(env.DB, user).catch(() => {});

        return jsonResponse(
          { user },
          200,
          { 'Set-Cookie': buildSessionCookieHeader(token, url.protocol === 'https:') },
        );
      }

      if (pathname === '/api/auth/logout' && request.method === 'POST') {
        return jsonResponse(
          { ok: true },
          200,
          { 'Set-Cookie': buildLogoutCookieHeader(url.protocol === 'https:') },
        );
      }

      // Authenticated API routes
      if (pathname.startsWith('/api/')) {
        const user = await resolveAuthenticatedUser(request.headers, env);
        if (!user) {
          return jsonResponse({ error: 'Authentication required. Please sign in first.' }, 401);
        }

        const workspaceId = await resolveWorkspaceId(request, env, user.uid);

        // Live WebSocket upgrade routed to user's WorkspaceHub Durable Object
        if (pathname === '/api/live') {
          const stub = getHubStub(env, workspaceId);
          if (!stub) {
            return jsonResponse({ error: 'Durable WebSocket hub is not bound.' }, 501);
          }
          return stub.fetch(new Request('https://workspace-hub/ws', request));
        }

        // Workspaces management
        if (pathname === '/api/workspaces' && request.method === 'GET') {
          if (env.DB) {
            await ensureAccountAndDefaultWorkspace(env.DB, user);
            const workspaces = await listWorkspaces(env.DB, user.uid);
            return jsonResponse({ workspaces, activeWorkspaceId: workspaceId, cloudD1: true });
          }
          return jsonResponse({
            workspaces: [
              {
                id: defaultWorkspaceIdForUser(user.uid),
                name: 'Personal Workspace',
                role: 'owner',
                ownerUid: user.uid,
                createdAt: new Date().toISOString(),
              },
            ],
            activeWorkspaceId: workspaceId,
            cloudD1: false,
          });
        }

        if (pathname === '/api/workspaces' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as { name?: string };
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          if (!name) return jsonResponse({ error: 'Workspace name is required.' }, 400);
          if (!env.DB) {
            return jsonResponse({
              workspace: {
                id: `ws_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
                name: name.slice(0, 60),
                role: 'owner',
                ownerUid: user.uid,
                createdAt: new Date().toISOString(),
              },
              cloudD1: false,
            }, 201);
          }
          await ensureAccountAndDefaultWorkspace(env.DB, user);
          const workspace = await createWorkspace(env.DB, user.uid, name);
          return jsonResponse({ workspace, cloudD1: true }, 201);
        }

        // D1 Cloud Workspace Snapshot & Mutations
        if (pathname === '/api/workspace' && request.method === 'GET') {
          if (!env.DB) {
            return jsonResponse({ cloudEnabled: false, workspaceId });
          }
          await ensureAccountAndDefaultWorkspace(env.DB, user);
          const snapshot = await getWorkspaceSnapshot(env.DB, workspaceId);
          return jsonResponse({ cloudEnabled: true, workspaceId, ...snapshot });
        }

        if (pathname === '/api/workspace/agents' && request.method === 'PUT') {
          const body = (await request.json().catch(() => ({}))) as { agent?: AgentRecord };
          if (!body.agent?.id || !body.agent?.name) {
            return jsonResponse({ error: 'Valid agent object is required.' }, 400);
          }
          if (env.DB) await upsertAgentD1(env.DB, workspaceId, user.uid, body.agent);
          return jsonResponse({ ok: true });
        }

        if (pathname.startsWith('/api/workspace/agents/') && request.method === 'DELETE') {
          const agentId = decodeURIComponent(pathname.split('/')[4] || '');
          if (env.DB && agentId) await deleteAgentD1(env.DB, workspaceId, agentId);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/workspace/tasks' && request.method === 'PUT') {
          const body = (await request.json().catch(() => ({}))) as { task?: TaskRecord };
          if (!body.task?.id || !body.task?.title) {
            return jsonResponse({ error: 'Valid task object is required.' }, 400);
          }
          if (env.DB) await upsertTaskD1(env.DB, workspaceId, user.uid, body.task);
          return jsonResponse({ ok: true });
        }

        if (pathname.startsWith('/api/workspace/tasks/') && request.method === 'DELETE') {
          const taskId = decodeURIComponent(pathname.split('/')[4] || '');
          if (env.DB && taskId) await deleteTaskD1(env.DB, workspaceId, taskId);
          return jsonResponse({ ok: true });
        }

        if (pathname === '/api/workspace/logs' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as { log?: RoutingLogRecord };
          if (!body.log?.id || !body.log?.prompt) {
            return jsonResponse({ error: 'Valid routing log is required.' }, 400);
          }
          if (env.DB) await insertRoutingLogD1(env.DB, workspaceId, user.uid, body.log);
          return jsonResponse({ ok: true });
        }

        if (pathname.startsWith('/api/workspace/logs/') && request.method === 'DELETE') {
          const logId = decodeURIComponent(pathname.split('/')[4] || '');
          if (env.DB && logId) await deleteRoutingLogD1(env.DB, workspaceId, logId);
          return jsonResponse({ ok: true });
        }

        // Encrypted Per-Account Secret Vault (BYOK LLM keys + MCP tokens + Webhook secrets)
        if (pathname === '/api/vault/secrets' && request.method === 'GET') {
          if (env.DB) {
            const secrets = await listVaultSecretsD1(env.DB, workspaceId);
            return jsonResponse({ secrets, encrypted: Boolean(getVaultMasterKey(env)) });
          }
          const wsVault = memoryVault.get(workspaceId);
          const secrets = wsVault ? [...wsVault.values()].map((v) => v.meta) : [];
          return jsonResponse({ secrets, encrypted: false });
        }

        if (pathname === '/api/vault/secrets' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            scope?: string;
            label?: string;
            value?: string;
          };
          const scope = typeof body.scope === 'string' ? body.scope.trim().slice(0, 120) : '';
          const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : scope;
          const value = typeof body.value === 'string' ? body.value.trim() : '';
          if (!scope || !value) {
            return jsonResponse({ error: 'scope and secret value are required.' }, 400);
          }
          const masterKey = getVaultMasterKey(env);
          if (env.DB && masterKey) {
            const meta = await upsertVaultSecretD1(
              env.DB,
              workspaceId,
              user.uid,
              scope,
              label,
              value,
              masterKey,
            );
            return jsonResponse({ secret: meta }, 201);
          }
          let wsVault = memoryVault.get(workspaceId);
          if (!wsVault) {
            wsVault = new Map();
            memoryVault.set(workspaceId, wsVault);
          }
          const meta: VaultSecretMetadata = {
            id: `sec_${crypto.randomUUID().slice(0, 10)}`,
            scope,
            label,
            maskedHint: value.length >= 10 ? `••••${value.slice(-4)}` : '••••••••',
            updatedAt: new Date().toISOString(),
          };
          wsVault.set(scope, { meta, value });
          return jsonResponse({ secret: meta }, 201);
        }

        if (pathname.startsWith('/api/vault/secrets/') && request.method === 'DELETE') {
          const scope = decodeURIComponent(pathname.slice('/api/vault/secrets/'.length));
          if (env.DB) {
            await deleteVaultSecretD1(env.DB, workspaceId, scope);
          } else {
            memoryVault.get(workspaceId)?.delete(scope);
          }
          return jsonResponse({ ok: true });
        }

        // Saved Multi-Step Playbooks
        if (pathname === '/api/playbooks' && request.method === 'GET') {
          if (env.DB) {
            const snap = await getWorkspaceSnapshot(env.DB, workspaceId);
            return jsonResponse({ playbooks: snap.playbooks });
          }
          return jsonResponse({ playbooks: memoryPlaybooks.get(workspaceId) ?? [] });
        }

        if (pathname === '/api/playbooks' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as Partial<PlaybookRecord>;
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const promptTemplate =
            typeof body.promptTemplate === 'string' ? body.promptTemplate.trim() : '';
          const steps = Array.isArray(body.steps) ? body.steps.slice(0, 5) : [];
          if (!name || !promptTemplate || steps.length < 2) {
            return jsonResponse(
              { error: 'Playbook needs a name, prompt template, and at least 2 agent steps.' },
              400,
            );
          }
          const now = new Date().toISOString();
          const playbook: PlaybookRecord = {
            id: body.id?.trim() || `pb_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
            workspaceId,
            ownerUid: user.uid,
            name: name.slice(0, 80),
            description: String(body.description || '').trim().slice(0, 300),
            promptTemplate: promptTemplate.slice(0, 2000),
            steps: steps.map((s) => ({
              agentId: String(s.agentId || ''),
              agentName: String(s.agentName || 'Agent'),
              taskTitle: String(s.taskTitle || 'Step').slice(0, 120),
            })),
            createdAt: now,
            updatedAt: now,
          };
          if (env.DB) {
            await upsertPlaybookD1(env.DB, playbook);
          } else {
            const list = memoryPlaybooks.get(workspaceId) ?? [];
            memoryPlaybooks.set(
              workspaceId,
              [playbook, ...list.filter((p) => p.id !== playbook.id)].slice(0, 30),
            );
          }
          return jsonResponse({ playbook }, 201);
        }

        if (pathname.startsWith('/api/playbooks/') && request.method === 'DELETE') {
          const id = decodeURIComponent(pathname.split('/')[3] || '');
          if (env.DB) {
            await deletePlaybookD1(env.DB, workspaceId, id);
          } else {
            const list = memoryPlaybooks.get(workspaceId) ?? [];
            memoryPlaybooks.set(
              workspaceId,
              list.filter((p) => p.id !== id),
            );
          }
          return jsonResponse({ ok: true });
        }

        // 24/7 Durable Background Monitors (WorkspaceHub DO Alarms + D1 mirror)
        if (pathname === '/api/monitors' && request.method === 'GET') {
          const stub = getHubStub(env, workspaceId);
          if (stub) {
            return stub.fetch('https://workspace-hub/monitors');
          }
          if (env.DB) {
            const snap = await getWorkspaceSnapshot(env.DB, workspaceId);
            return jsonResponse({ monitors: snap.monitors });
          }
          return jsonResponse({ monitors: memoryMonitors.get(workspaceId) ?? [] });
        }

        if (pathname === '/api/monitors' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as Partial<ServerMonitorRecord> & {
            mcpToken?: string;
          };
          const payload = {
            ...body,
            workspaceId,
            ownerUid: user.uid,
          };
          const stub = getHubStub(env, workspaceId);
          if (stub) {
            const res = await stub.fetch('https://workspace-hub/monitors', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const data = (await res.json().catch(() => ({}))) as { monitor?: ServerMonitorRecord };
            if (res.ok && data.monitor && env.DB) {
              await upsertMonitorD1(env.DB, data.monitor).catch(() => {});
            }
            return jsonResponse(data, res.status);
          }
          const now = new Date().toISOString();
          const monitor: ServerMonitorRecord = {
            id: body.id?.trim() || `mon_${crypto.randomUUID().slice(0, 12)}`,
            workspaceId,
            ownerUid: user.uid,
            title: String(body.title || 'Monitor').slice(0, 120),
            instruction: String(body.instruction || '').slice(0, 1000),
            agentId: String(body.agentId || 'rss-news'),
            agentName: String(body.agentName || 'RSS News'),
            endpointUrl: String(body.endpointUrl || '').slice(0, 300),
            intervalMs: Math.max(60_000, Number(body.intervalMs) || 900_000),
            enabled: body.enabled !== false,
            alertWebhookUrl: String(body.alertWebhookUrl || '').slice(0, 300),
            seenIds: Array.isArray(body.seenIds) ? body.seenIds.slice(-500) : [],
            lastCheckAt: null,
            lastNewCount: 0,
            lastSummary: '',
            createdAt: now,
            updatedAt: now,
          };
          if (env.DB) await upsertMonitorD1(env.DB, monitor);
          else {
            const list = memoryMonitors.get(workspaceId) ?? [];
            memoryMonitors.set(workspaceId, [monitor, ...list.filter((m) => m.id !== monitor.id)]);
          }
          return jsonResponse({ monitor }, 201);
        }

        if (pathname.startsWith('/api/monitors/')) {
          const parts = pathname.split('/');
          const monitorId = decodeURIComponent(parts[3] || '');
          const action = parts[4];
          const stub = getHubStub(env, workspaceId);
          if (stub) {
            const target = action
              ? `https://workspace-hub/monitors/${encodeURIComponent(monitorId)}/${action}`
              : `https://workspace-hub/monitors/${encodeURIComponent(monitorId)}`;
            const res = await stub.fetch(target, { method: request.method });
            if (request.method === 'DELETE' && env.DB) {
              await deleteMonitorD1(env.DB, workspaceId, monitorId).catch(() => {});
            }
            return res;
          }
          if (request.method === 'DELETE') {
            if (env.DB) await deleteMonitorD1(env.DB, workspaceId, monitorId);
            else {
              const list = memoryMonitors.get(workspaceId) ?? [];
              memoryMonitors.set(
                workspaceId,
                list.filter((m) => m.id !== monitorId),
              );
            }
            return jsonResponse({ ok: true });
          }
        }

        // AI-Enhanced Multi-Subtask Planner (Gemini Helium + Decision 2 + deterministic fallback)
        if (pathname === '/api/plan-prompt' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            prompt?: string;
            priority?: string;
            agents?: unknown;
            overrideHints?: unknown;
          };
          const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
          const priority = (
            typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
              ? body.priority
              : 'medium'
          ) as TaskPriority;
          if (!rawPrompt || rawPrompt.length > 1000) {
            return jsonResponse(
              { error: 'Please enter a task description between 1 and 1,000 characters.' },
              400,
            );
          }
          const sanitizedAgents = sanitizeRoutingAgents(body.agents);
          const overrideHints = sanitizeOverrideHints(body.overrideHints);
          const roster = rosterForRouting(sanitizedAgents);
          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);

          if (effectiveEnv.GEMINI_API_KEY?.trim()) {
            const aiDrafts = await planPromptWithGeminiHelium({
              apiKey: effectiveEnv.GEMINI_API_KEY,
              prompt: rawPrompt,
              priority,
            });
            if (aiDrafts && aiDrafts.length > 0) {
              const plannedSubtasks = aiDrafts.map((draft, idx) => {
                const subPlan = buildPlan(draft.instruction, roster, priority, overrideHints);
                const base = subPlan.subtasks[0];
                const requiresApproval =
                  draft.spendsMoney || draft.contactsExternal || base.requiresApproval;
                const approvalReason = draft.spendsMoney
                  ? 'spend'
                  : draft.contactsExternal
                    ? 'contact'
                    : base.approvalReason;
                return {
                  ...base,
                  title: draft.title || base.title,
                  kind: draft.kind,
                  dependsOnPrevious: idx > 0 && draft.dependsOnPrevious,
                  isMonitor: draft.isMonitor || base.isMonitor,
                  requiresApproval,
                  approvalReason,
                  cap: draft.cap ?? base.cap,
                };
              });
              const confirmReasons: string[] = [];
              if (plannedSubtasks.some((s) => s.approvalReason === 'spend')) {
                confirmReasons.push(
                  'A subtask spends money and will pause for the item, total, and address.',
                );
              }
              if (
                plannedSubtasks.some(
                  (s) => s.approvalReason === 'message' || s.approvalReason === 'contact',
                )
              ) {
                confirmReasons.push(
                  'A subtask contacts someone and will pause before it sends anything.',
                );
              }
              if (plannedSubtasks.some((s) => s.isMonitor)) {
                confirmReasons.push('A subtask starts a recurring monitor.');
              }
              return jsonResponse({
                plan: {
                  prompt: rawPrompt,
                  priority,
                  needsConfirm: confirmReasons.length > 0,
                  confirmReasons,
                  subtasks: plannedSubtasks,
                },
                engine: 'gemini-helium',
              });
            }
          }

          return jsonResponse({
            plan: buildPlan(rawPrompt, roster, priority, overrideHints),
            engine: 'deterministic',
          });
        }

        if (pathname === '/api/route-task' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            prompt?: string;
            priority?: string;
            agents?: unknown;
            overrideHints?: unknown;
          };
          const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
          const priority =
            typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
              ? body.priority
              : 'medium';
          if (!rawPrompt || rawPrompt.length > 1000) {
            return jsonResponse(
              { error: 'Please enter a task description between 1 and 1,000 characters.' },
              400,
            );
          }
          const sanitizedAgents = sanitizeRoutingAgents(body.agents);
          if (sanitizedAgents.length === 0) {
            return jsonResponse(
              { error: 'Connect at least one assistant agent before routing a task.' },
              400,
            );
          }
          const overrideHints = sanitizeOverrideHints(body.overrideHints);
          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const recommendation = await routeTaskHybrid({
            prompt: rawPrompt,
            priority,
            agents: sanitizedAgents,
            overrideHints,
            env: effectiveEnv,
          });
          return jsonResponse(recommendation);
        }

        if (
          (pathname === '/api/mcp/discover' || pathname === '/api/mcp/inspect') &&
          request.method === 'POST'
        ) {
          const body = (await request.json().catch(() => ({}))) as {
            endpointUrl?: string;
            serverUrl?: string;
            token?: string;
            authToken?: string;
          };
          const endpointUrl =
            typeof body.endpointUrl === 'string'
              ? body.endpointUrl
              : typeof body.serverUrl === 'string'
                ? body.serverUrl
                : '';
          let token =
            typeof body.token === 'string'
              ? body.token
              : typeof body.authToken === 'string'
                ? body.authToken
                : undefined;
          // Auto-resolve encrypted vault MCP token if client didn't send one
          if (!token && endpointUrl) {
            const masterKey = getVaultMasterKey(env);
            if (env.DB && masterKey) {
              token =
                (await getDecryptedVaultSecretD1(
                  env.DB,
                  workspaceId,
                  `mcp:${endpointUrl.trim()}`,
                  masterKey,
                )) || undefined;
            } else {
              token = memoryVault.get(workspaceId)?.get(`mcp:${endpointUrl.trim()}`)?.value;
            }
          }
          const discovered = await discoverMcpTools({ endpointUrl, token });
          return jsonResponse(discovered, discovered.ok ? 200 : 502);
        }

        if (pathname === '/api/mcp/call' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            endpointUrl?: string;
            serverUrl?: string;
            token?: string;
            authToken?: string;
            toolName?: string;
            arguments?: Record<string, unknown>;
            toolArgs?: Record<string, unknown>;
          };
          const endpointUrl =
            typeof body.endpointUrl === 'string'
              ? body.endpointUrl
              : typeof body.serverUrl === 'string'
                ? body.serverUrl
                : '';
          let token =
            typeof body.token === 'string'
              ? body.token
              : typeof body.authToken === 'string'
                ? body.authToken
                : undefined;
          if (!token && endpointUrl) {
            const masterKey = getVaultMasterKey(env);
            if (env.DB && masterKey) {
              token =
                (await getDecryptedVaultSecretD1(
                  env.DB,
                  workspaceId,
                  `mcp:${endpointUrl.trim()}`,
                  masterKey,
                )) || undefined;
            } else {
              token = memoryVault.get(workspaceId)?.get(`mcp:${endpointUrl.trim()}`)?.value;
            }
          }
          const rawArgs =
            body.arguments && typeof body.arguments === 'object'
              ? body.arguments
              : body.toolArgs && typeof body.toolArgs === 'object'
                ? body.toolArgs
                : {};
          const called = await callMcpTool({
            endpointUrl,
            token,
            toolName: typeof body.toolName === 'string' ? body.toolName : '',
            arguments: rawArgs,
          });
          return jsonResponse(
            called.ok ? { ...called, output: called.text } : called,
            called.ok ? 200 : 502,
          );
        }

        if (pathname === '/api/dispatch-webhook' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
          if (!rawUrl || rawUrl.length > 300) {
            return jsonResponse({ error: 'A valid HTTPS webhook URL is required.' }, 400);
          }
          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const result = await dispatchWebhookSafe({
            endpointUrl: rawUrl,
            agentName: String(body.agentName || 'Assistant Agent'),
            taskTitle: String(body.taskTitle || 'Assigned Task'),
            prompt: String(body.prompt || ''),
            priority: String(body.priority || 'medium'),
            matchScore: typeof body.matchScore === 'number' ? body.matchScore : undefined,
            isTest: Boolean(body.isTest),
            signingSecret: effectiveEnv.WEBHOOK_SIGNING_SECRET,
          });
          if (!result.ok) {
            return jsonResponse({ error: result.error }, result.status);
          }
          return jsonResponse({
            ok: true,
            statusCode: result.statusCode,
            message: result.message,
          });
        }

        if (pathname === '/api/runs/stream' && request.method === 'GET') {
          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const runs = env.DB
            ? await listTaskRunsD1(env.DB, workspaceId)
            : listUserRunsMemory(user.uid);
          const providers = getConfiguredProviders(effectiveEnv);
          const body = `retry: 8000\nevent: snapshot\ndata: ${JSON.stringify({
            runs,
            providers,
            hasGeminiKey: providers.gemini,
          })}\n\n`;
          return new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache, no-store',
            },
          });
        }

        if (pathname === '/api/runs' && request.method === 'GET') {
          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const runs = env.DB
            ? await listTaskRunsD1(env.DB, workspaceId)
            : listUserRunsMemory(user.uid);
          const providers = getConfiguredProviders(effectiveEnv);
          return jsonResponse({ runs, providers, hasGeminiKey: providers.gemini });
        }

        if (pathname === '/api/run-task' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            taskId?: string;
            taskTitle?: string;
            prompt?: string;
            priority?: string;
            matchScore?: number;
            launchedInBrowser?: boolean;
            mcpToken?: string;
            agent?: unknown;
          };
          const taskId = String(body.taskId || '').trim().slice(0, 128);
          const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
          const prompt = String(body.prompt || '').trim().slice(0, 2000);
          const priority =
            typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
              ? body.priority
              : 'medium';
          const agent = sanitizeRunAgent(body.agent);

          if (!taskId || !prompt || !agent) {
            return jsonResponse({ error: 'taskId, prompt, and agent details are required.' }, 400);
          }

          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const startedAt = new Date().toISOString();
          const mode = selectRunnerMode(agent, effectiveEnv);
          const run: TaskRunRecord = {
            taskId,
            ownerId: user.uid,
            agentId: agent.id,
            agentName: agent.name,
            taskTitle,
            prompt,
            priority,
            connectionType: agent.connectionType,
            endpointUrl: agent.endpointUrl,
            status: 'running',
            mode,
            startedAt,
            logs: [{ at: startedAt, message: `Dispatched to ${agent.name} via ${mode} runner.` }],
          };
          saveUserRunMemory(user.uid, run);
          if (env.DB) await saveTaskRunD1(env.DB, workspaceId, run).catch(() => {});

          let mcpToken = typeof body.mcpToken === 'string' ? body.mcpToken : undefined;
          if (!mcpToken && agent.connectionType === 'mcp' && agent.endpointUrl) {
            const masterKey = getVaultMasterKey(env);
            if (env.DB && masterKey) {
              mcpToken =
                (await getDecryptedVaultSecretD1(
                  env.DB,
                  workspaceId,
                  `mcp:${agent.endpointUrl.trim()}`,
                  masterKey,
                )) || undefined;
            }
          }

          if (mode === 'local' || mode === 'web_launch') {
            await runSingleJob({
              run,
              workspaceId,
              agent,
              env,
              effectiveEnv,
              mcpToken,
              matchScore: body.matchScore,
              launchedInBrowser: body.launchedInBrowser,
            });
            return jsonResponse({ run }, 200);
          }

          ctx.waitUntil(
            runSingleJob({
              run,
              workspaceId,
              agent,
              env,
              effectiveEnv,
              mcpToken,
              matchScore: body.matchScore,
              launchedInBrowser: body.launchedInBrowser,
            }),
          );
          return jsonResponse({ run }, 202);
        }

        if (pathname === '/api/run-pipeline' && request.method === 'POST') {
          const body = (await request.json().catch(() => ({}))) as {
            prompt?: string;
            priority?: string;
            steps?: Array<{ taskId?: string; taskTitle?: string; agent?: unknown }>;
          };
          const prompt = String(body.prompt || '').trim().slice(0, 2000);
          const priority =
            typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
              ? body.priority
              : 'medium';
          if (!prompt || !Array.isArray(body.steps) || body.steps.length < 2) {
            return jsonResponse({ error: 'A prompt and at least 2 pipeline steps are required.' }, 400);
          }

          const effectiveEnv = await resolveEffectiveEnv(env, workspaceId);
          const pipelineId = `pipe_${crypto.randomUUID().slice(0, 12)}`;
          const steps = body.steps.slice(0, 5);

          ctx.waitUntil(
            (async () => {
              let previousOutput = '';
              for (let i = 0; i < steps.length; i++) {
                const rawStep = steps[i];
                const agent = sanitizeRunAgent(rawStep.agent);
                const taskId = String(rawStep.taskId || '').trim().slice(0, 128);
                if (!agent || !taskId) break;
                const taskTitle = String(rawStep.taskTitle || `Step ${i + 1}`).trim().slice(0, 160);
                const stepPrompt =
                  i === 0
                    ? prompt
                    : `${prompt}\n\n--- Output from previous step ---\n${previousOutput}`;
                const mode = selectRunnerMode(agent, effectiveEnv);
                const startedAt = new Date().toISOString();
                const run: TaskRunRecord = {
                  taskId,
                  ownerId: user.uid,
                  agentId: agent.id,
                  agentName: agent.name,
                  taskTitle,
                  prompt: stepPrompt.slice(0, 4000),
                  priority,
                  connectionType: agent.connectionType,
                  endpointUrl: agent.endpointUrl,
                  status: 'running',
                  mode,
                  startedAt,
                  pipelineId,
                  pipelineStep: i + 1,
                  pipelineTotal: steps.length,
                  logs: [
                    {
                      at: startedAt,
                      message: `Pipeline step ${i + 1}/${steps.length} started on ${agent.name}.`,
                    },
                  ],
                };
                saveUserRunMemory(user.uid, run);
                if (env.DB) await saveTaskRunD1(env.DB, workspaceId, run).catch(() => {});
                const finished = await runSingleJob({
                  run,
                  workspaceId,
                  agent,
                  env,
                  effectiveEnv,
                });
                if (finished.status === 'failed' || finished.status === 'cancelled') break;
                previousOutput = finished.output || '';
              }
            })(),
          );

          return jsonResponse({ pipelineId, stepCount: steps.length }, 202);
        }

        if (pathname.startsWith('/api/runs/')) {
          const parts = pathname.split('/');
          const taskId = decodeURIComponent(parts[3] || '');
          const action = parts[4];
          const userMap = getUserRuns(user.uid);
          let run = userMap.get(taskId);
          if (!run && env.DB) {
            const all = await listTaskRunsD1(env.DB, workspaceId);
            run = all.find((r) => r.taskId === taskId);
          }
          if (!run) return jsonResponse({ error: 'Run not found.' }, 404);

          if (!action && request.method === 'GET') {
            return jsonResponse({ run });
          }
          if (action === 'complete' && request.method === 'POST') {
            const now = new Date().toISOString();
            run.status = 'completed';
            run.completedAt = now;
            run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
            run.logs.push({ at: now, message: 'Marked completed by user.' });
            saveUserRunMemory(user.uid, run);
            if (env.DB) await saveTaskRunD1(env.DB, workspaceId, run).catch(() => {});
            await broadcastToHub(env, workspaceId, 'run_update', { run });
            return jsonResponse({ run });
          }
          if (action === 'cancel' && request.method === 'POST') {
            const now = new Date().toISOString();
            run.status = 'cancelled';
            run.completedAt = now;
            run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
            run.error = 'Cancelled by user.';
            run.logs.push({ at: now, message: 'Cancelled by user.' });
            saveUserRunMemory(user.uid, run);
            if (env.DB) await saveTaskRunD1(env.DB, workspaceId, run).catch(() => {});
            await broadcastToHub(env, workspaceId, 'run_update', { run });
            return jsonResponse({ run });
          }
        }

        return jsonResponse({ error: 'API route not found.' }, 404);
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected server error';
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'unhandled_worker_error',
          path: pathname,
          method: request.method,
          error: message,
        }),
      );
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
  },
};
