import {
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  dispatchWebhookSafe,
  emailToUid,
  generateOtpCode,
  isValidEmail,
  resolveAuthenticatedUser,
  routeTaskHybrid,
  sanitizeOverrideHints,
  sanitizeRoutingAgents,
} from '../src/lib/backendCore';
import {
  createWorkspace,
  defaultWorkspaceIdForUser,
  deleteMonitorD1,
  deletePlaybookD1,
  deleteVaultSecretD1,
  ensureAccountAndDefaultWorkspace,
  getWorkspaceSnapshot,
  listVaultSecretsD1,
  listWorkspaces,
  saveOtpChallengeD1,
  upsertMonitorD1,
  upsertPlaybookD1,
  upsertVaultSecretD1,
  verifyOtpChallengeD1,
  type PlaybookRecord,
  type ServerMonitorRecord,
  type VaultSecretMetadata,
} from '../src/lib/d1Store';
import { planPromptWithGeminiHelium } from '../src/lib/routingEngine';
import type { TaskPriority } from '../src/types';
import {
  describeMissingExecutionConfig,
  resolveExecutionMode,
  streamLlmResponse,
  type ExecutableAgent,
  type ProviderKeysInput,
} from '../src/lib/agentExecution';
import { HUB_HEADER_ID, HUB_HEADER_ORIGIN, HUB_HEADER_OWNER, type SwitchboardHub } from './hub';
import {
  assertPublicHttpsUrl,
  callMcp,
  discoverMcp,
  getEnvKeys,
  getProviders,
  jsonResponse,
  redactWorkerSecret,
  type Env,
} from './shared';

export { SwitchboardHub } from './hub';

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const memoryOtp = new Map<string, { code: string; expiresAt: number; attempts: number }>();
const memoryPlaybooks = new Map<string, PlaybookRecord[]>();
const memoryMonitors = new Map<string, ServerMonitorRecord[]>();
const memoryVault = new Map<string, Map<string, { meta: VaultSecretMetadata; value: string }>>();

function getVaultMasterKey(env: Env): string {
  return env.VAULT_KEK?.trim() || env.SESSION_SECRET?.trim() || '';
}

function isHubRoute(pathname: string): boolean {
  return (
    pathname === '/api/hub/ws' ||
    pathname.startsWith('/api/hub/') ||
    pathname === '/api/workspace' ||
    pathname.startsWith('/api/bus/') ||
    /^\/api\/agents\/[^/]+\/inbound$/.test(pathname) ||
    pathname === '/api/runs' ||
    pathname.startsWith('/api/runs/') ||
    pathname === '/api/run-task'
  );
}

/** Rebuilds the request with only Worker-set hub headers so a client cannot spoof ownership. */
function forwardToHub(
  request: Request,
  stub: DurableObjectStub<SwitchboardHub>,
  hubId: string,
  origin: string,
  isOwner: boolean,
): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of [HUB_HEADER_ID, HUB_HEADER_ORIGIN, HUB_HEADER_OWNER]) headers.delete(name);
  headers.set(HUB_HEADER_ID, hubId);
  headers.set(HUB_HEADER_ORIGIN, origin);
  headers.set(HUB_HEADER_OWNER, isOwner ? '1' : '0');
  return stub.fetch(new Request(request, { headers }));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/api/health' && request.method === 'GET') {
      const providers = getProviders(env);
      return jsonResponse({
        ok: true,
        providers,
        authMode: env.SESSION_SECRET?.trim() ? 'signed' : 'unsigned-dev',
        requireOtp: env.REQUIRE_OTP === 'true',
        aiRouting: providers.gemini ? 'gemini-decision-2' : 'hybrid-local',
        cloudD1: Boolean(env.DB),
        durableHub: Boolean(env.HUB),
      });
    }

    if (pathname === '/api/auth/me' && request.method === 'GET') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (user && env.DB) {
        await ensureAccountAndDefaultWorkspace(env.DB, user).catch(() => {});
      }
      return jsonResponse({ user, cloudD1: Boolean(env.DB), requireOtp: env.REQUIRE_OTP === 'true' });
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
        if (!mailRes.ok) return jsonResponse({ error: 'Unable to send verification email.' }, 502);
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
        if ('error' in check) return jsonResponse({ error: check.error }, 401);
      } else {
        const entry = memoryOtp.get(email);
        if (!entry || entry.expiresAt < Date.now() || entry.attempts >= 5 || entry.code !== code) {
          if (entry) entry.attempts += 1;
          return jsonResponse({ error: 'Invalid or expired verification code.' }, 401);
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
      const body = (await request.json().catch(() => ({}))) as { email?: string; displayName?: string };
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

    const hookMatch = /^\/api\/hooks\/([0-9a-f]{64})\/[^/]+$/.exec(pathname);
    if (hookMatch && request.method === 'POST') {
      let stub: DurableObjectStub<SwitchboardHub>;
      try {
        stub = env.HUB.get(env.HUB.idFromString(hookMatch[1]));
      } catch {
        return jsonResponse({ ok: false, error: 'Unknown reply URL.' }, 404);
      }
      return forwardToHub(request, stub, hookMatch[1], url.origin, false);
    }

    if (isHubRoute(pathname)) {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) {
        const isLegacyInbound = pathname === '/api/bus/inbound' || /^\/api\/agents\/[^/]+\/inbound$/.test(pathname);
        return jsonResponse(
          {
            ok: false,
            error: isLegacyInbound
              ? "Bots now reply through their own reply URL and token. Copy them from the agent's Connection panel in Switchboard."
              : 'Sign in to Switchboard first.',
          },
          401,
        );
      }
      const hubId = env.HUB.idFromName(user.uid);
      return forwardToHub(request, env.HUB.get(hubId), hubId.toString(), url.origin, true);
    }

    if (pathname === '/api/workspaces' && request.method === 'GET') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      if (env.DB) {
        await ensureAccountAndDefaultWorkspace(env.DB, user);
        const workspaces = await listWorkspaces(env.DB, user.uid);
        return jsonResponse({ workspaces, activeWorkspaceId: defaultWorkspaceIdForUser(user.uid), cloudD1: true });
      }
      return jsonResponse({
        workspaces: [{ id: defaultWorkspaceIdForUser(user.uid), name: 'Personal Workspace', role: 'owner', ownerUid: user.uid, createdAt: new Date().toISOString() }],
        activeWorkspaceId: defaultWorkspaceIdForUser(user.uid),
        cloudD1: false,
      });
    }

    if (pathname === '/api/workspaces' && request.method === 'POST') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const body = (await request.json().catch(() => ({}))) as { name?: string };
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return jsonResponse({ error: 'Workspace name is required.' }, 400);
      if (env.DB) {
        await ensureAccountAndDefaultWorkspace(env.DB, user);
        const workspace = await createWorkspace(env.DB, user.uid, name);
        return jsonResponse({ workspace, cloudD1: true }, 201);
      }
      return jsonResponse({
        workspace: { id: `ws_${crypto.randomUUID().slice(0, 12)}`, name: name.slice(0, 60), role: 'owner', ownerUid: user.uid, createdAt: new Date().toISOString() },
        cloudD1: false,
      }, 201);
    }

    if (pathname === '/api/vault/secrets' && request.method === 'GET') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      if (env.DB) {
        return jsonResponse({ secrets: await listVaultSecretsD1(env.DB, wsId), encrypted: Boolean(getVaultMasterKey(env)) });
      }
      const wsVault = memoryVault.get(wsId);
      return jsonResponse({ secrets: wsVault ? [...wsVault.values()].map((v) => v.meta) : [], encrypted: false });
    }

    if (pathname === '/api/vault/secrets' && request.method === 'POST') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const body = (await request.json().catch(() => ({}))) as { scope?: string; label?: string; value?: string };
      const scope = typeof body.scope === 'string' ? body.scope.trim().slice(0, 120) : '';
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : scope;
      const value = typeof body.value === 'string' ? body.value.trim() : '';
      if (!scope || !value) return jsonResponse({ error: 'scope and value are required.' }, 400);
      const masterKey = getVaultMasterKey(env);
      if (env.DB && masterKey) {
        const secret = await upsertVaultSecretD1(env.DB, wsId, user.uid, scope, label, value, masterKey);
        return jsonResponse({ secret }, 201);
      }
      let wsVault = memoryVault.get(wsId);
      if (!wsVault) { wsVault = new Map(); memoryVault.set(wsId, wsVault); }
      const meta: VaultSecretMetadata = { id: `sec_${crypto.randomUUID().slice(0, 10)}`, scope, label, maskedHint: value.length >= 10 ? `••••${value.slice(-4)}` : '••••••••', updatedAt: new Date().toISOString() };
      wsVault.set(scope, { meta, value });
      return jsonResponse({ secret: meta }, 201);
    }

    if (pathname.startsWith('/api/vault/secrets/') && request.method === 'DELETE') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const scope = decodeURIComponent(pathname.slice('/api/vault/secrets/'.length));
      if (env.DB) await deleteVaultSecretD1(env.DB, wsId, scope);
      else memoryVault.get(wsId)?.delete(scope);
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/playbooks' && request.method === 'GET') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      if (env.DB) return jsonResponse({ playbooks: (await getWorkspaceSnapshot(env.DB, wsId)).playbooks });
      return jsonResponse({ playbooks: memoryPlaybooks.get(wsId) ?? [] });
    }

    if (pathname === '/api/playbooks' && request.method === 'POST') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const body = (await request.json().catch(() => ({}))) as Partial<PlaybookRecord>;
      const now = new Date().toISOString();
      const playbook: PlaybookRecord = {
        id: body.id?.trim() || `pb_${crypto.randomUUID().slice(0, 12)}`,
        workspaceId: wsId,
        ownerUid: user.uid,
        name: String(body.name || 'Playbook').slice(0, 80),
        description: String(body.description || '').slice(0, 300),
        promptTemplate: String(body.promptTemplate || '').slice(0, 2000),
        steps: Array.isArray(body.steps) ? body.steps.slice(0, 5) : [],
        createdAt: now,
        updatedAt: now,
      };
      if (env.DB) await upsertPlaybookD1(env.DB, playbook);
      else memoryPlaybooks.set(wsId, [playbook, ...(memoryPlaybooks.get(wsId) ?? []).filter((p) => p.id !== playbook.id)]);
      return jsonResponse({ playbook }, 201);
    }

    if (pathname.startsWith('/api/playbooks/') && request.method === 'DELETE') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const id = decodeURIComponent(pathname.split('/')[3] || '');
      if (env.DB) await deletePlaybookD1(env.DB, wsId, id);
      else memoryPlaybooks.set(wsId, (memoryPlaybooks.get(wsId) ?? []).filter((p) => p.id !== id));
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/monitors' && request.method === 'GET') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      if (env.DB) return jsonResponse({ monitors: (await getWorkspaceSnapshot(env.DB, wsId)).monitors });
      return jsonResponse({ monitors: memoryMonitors.get(wsId) ?? [] });
    }

    if (pathname === '/api/monitors' && request.method === 'POST') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const body = (await request.json().catch(() => ({}))) as Partial<ServerMonitorRecord>;
      const now = new Date().toISOString();
      const monitor: ServerMonitorRecord = {
        id: body.id?.trim() || `mon_${crypto.randomUUID().slice(0, 12)}`,
        workspaceId: wsId,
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
      else memoryMonitors.set(wsId, [monitor, ...(memoryMonitors.get(wsId) ?? []).filter((m) => m.id !== monitor.id)]);
      return jsonResponse({ monitor }, 201);
    }

    if (pathname.startsWith('/api/monitors/') && request.method === 'DELETE') {
      const user = await resolveAuthenticatedUser(request.headers, env);
      if (!user) return jsonResponse({ error: 'Sign in required.' }, 401);
      const wsId = defaultWorkspaceIdForUser(user.uid);
      const id = decodeURIComponent(pathname.split('/')[3] || '');
      if (env.DB) await deleteMonitorD1(env.DB, wsId, id);
      else memoryMonitors.set(wsId, (memoryMonitors.get(wsId) ?? []).filter((m) => m.id !== id));
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/plan-prompt' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        priority?: string;
        agents?: unknown;
      };
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority = (
        typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
          ? body.priority
          : 'medium'
      ) as TaskPriority;
      if (!rawPrompt || rawPrompt.length > 1000) {
        return jsonResponse({ error: 'Prompt must be between 1 and 1,000 characters.' }, 400);
      }
      if (env.GEMINI_API_KEY?.trim()) {
        const drafts = await planPromptWithGeminiHelium({
          apiKey: env.GEMINI_API_KEY,
          prompt: rawPrompt,
          priority,
        });
        if (drafts && drafts.length > 0) {
          return jsonResponse({ subtasks: drafts, engine: 'gemini-helium' });
        }
      }
      return jsonResponse({ subtasks: [], engine: 'deterministic' });
    }

    if (pathname === '/api/route-task' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        priority?: string;
        agents?: unknown;
        overrideHints?: unknown;
      };
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority) ? body.priority : 'medium';
      if (!rawPrompt || rawPrompt.length > 1000) {
        return jsonResponse({ error: 'Please enter a task description between 1 and 1,000 characters.' }, 400);
      }
      const sanitized = sanitizeRoutingAgents(body.agents);
      if (sanitized.length === 0) {
        return jsonResponse({ error: 'Connect at least one assistant agent before routing a task.' }, 400);
      }
      const recommendation = await routeTaskHybrid({
        prompt: rawPrompt,
        priority,
        agents: sanitized,
        overrideHints: sanitizeOverrideHints(body.overrideHints),
        env,
      });
      return jsonResponse(recommendation);
    }

    if (pathname === '/api/mcp/discover' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        endpointUrl?: string;
        serverUrl?: string;
        token?: string;
        authToken?: string;
      };
      const endpointUrl =
        typeof body.endpointUrl === 'string'
          ? body.endpointUrl.trim()
          : typeof body.serverUrl === 'string'
            ? body.serverUrl.trim()
            : '';
      const token =
        typeof body.token === 'string'
          ? body.token
          : typeof body.authToken === 'string'
            ? body.authToken
            : undefined;
      if (!endpointUrl) return jsonResponse({ ok: false, error: 'endpointUrl is required.' }, 400);
      try {
        return jsonResponse(await discoverMcp(endpointUrl, token));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'MCP discovery failed.';
        return jsonResponse({ ok: false, error: redactWorkerSecret(msg, token) }, 502);
      }
    }

    if (pathname === '/api/mcp/call' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        endpointUrl?: string;
        serverUrl?: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
        toolArgs?: Record<string, unknown>;
        token?: string;
        authToken?: string;
      };
      const endpointUrl =
        typeof body.endpointUrl === 'string'
          ? body.endpointUrl.trim()
          : typeof body.serverUrl === 'string'
            ? body.serverUrl.trim()
            : '';
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
      const token =
        typeof body.token === 'string'
          ? body.token
          : typeof body.authToken === 'string'
            ? body.authToken
            : undefined;
      const toolArguments =
        body.arguments && typeof body.arguments === 'object'
          ? body.arguments
          : body.toolArgs && typeof body.toolArgs === 'object'
            ? body.toolArgs
            : {};
      if (!endpointUrl || !toolName) {
        return jsonResponse({ ok: false, error: 'endpointUrl and toolName are required.' }, 400);
      }
      try {
        return jsonResponse(await callMcp(endpointUrl, toolName, toolArguments, token));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'MCP call failed.';
        return jsonResponse({ ok: false, error: redactWorkerSecret(msg, token) }, 502);
      }
    }

    if (pathname === '/api/agents/test' && request.method === 'POST') {
      const started = Date.now();
      const body = (await request.json().catch(() => ({}))) as {
        agent?: ExecutableAgent;
        apiKey?: string;
        mcpToken?: string;
        providerKeys?: ProviderKeysInput;
      };
      const agent = body.agent;
      if (!agent?.name) return jsonResponse({ ok: false, error: 'Agent details are required.' }, 400);
      const mergedAgent: ExecutableAgent = {
        ...agent,
        apiKey: body.apiKey || agent.apiKey,
        mcpToken: body.mcpToken || agent.mcpToken,
      };
      try {
        const resolved = resolveExecutionMode(mergedAgent, getEnvKeys(env), body.providerKeys);
        if (resolved.mode === 'mcp' && resolved.endpointUrl) {
          const discovered = await discoverMcp(resolved.endpointUrl, mergedAgent.mcpToken);
          return jsonResponse({
            ok: true,
            connectionType: 'mcp',
            latencyMs: Date.now() - started,
            message: `Connected to ${discovered.serverName} (${discovered.tools.length} tool${discovered.tools.length === 1 ? '' : 's'} discovered).`,
            tools: discovered.tools.map((t) => t.name),
          });
        }
        if (resolved.mode === 'webhook' && resolved.endpointUrl) {
          const parsed = assertPublicHttpsUrl(resolved.endpointUrl);
          const res = await fetch(parsed.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Switchboard-Webhook/1.0' },
            body: JSON.stringify({ event: 'switchboard.connection.test', agentName: mergedAgent.name, sentAt: new Date().toISOString() }),
          });
          if (!res.ok) throw new Error(`Webhook returned HTTP ${res.status}`);
          return jsonResponse({
            ok: true,
            connectionType: 'webhook',
            latencyMs: Date.now() - started,
            message: `Webhook responded with HTTP ${res.status}.`,
          });
        }
        if (
          resolved.mode === 'openai' ||
          resolved.mode === 'anthropic' ||
          resolved.mode === 'gemini' ||
          resolved.mode === 'xai' ||
          resolved.mode === 'ollama' ||
          resolved.mode === 'openai_compatible'
        ) {
          const reply = await streamLlmResponse({
            mode: resolved.mode,
            apiKey: resolved.apiKey,
            endpointUrl: resolved.endpointUrl,
            model: resolved.model,
            systemInstruction: 'Reply with OK and nothing else.',
            messages: [{ role: 'user', content: 'Connection ping.' }],
            signal: new AbortController().signal,
            onDelta: () => {},
          });
          return jsonResponse({
            ok: true,
            connectionType: 'api',
            provider: resolved.mode,
            model: resolved.model,
            latencyMs: Date.now() - started,
            message: `Connected to ${resolved.mode.toUpperCase()} (${resolved.model || 'default'}): "${reply.trim().slice(0, 40)}"`,
          });
        }
        return jsonResponse(
          {
            ok: false,
            connectionType: mergedAgent.connectionType || 'none',
            latencyMs: Date.now() - started,
            message:
              resolved.mode === 'web_launch'
                ? `${mergedAgent.name} currently opens its website. ${describeMissingExecutionConfig(mergedAgent)}`
                : describeMissingExecutionConfig(mergedAgent),
          },
          400,
        );
      } catch (err) {
        return jsonResponse(
          {
            ok: false,
            connectionType: mergedAgent.connectionType || 'none',
            latencyMs: Date.now() - started,
            message: err instanceof Error ? err.message : 'Connection test failed.',
          },
          502,
        );
      }
    }

    if (pathname === '/api/dispatch-webhook' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        return jsonResponse({ error: 'A valid HTTPS webhook URL is required.' }, 400);
      }
      const result = await dispatchWebhookSafe({
        endpointUrl: rawUrl,
        agentName: String(body.agentName || 'Assistant Agent'),
        taskTitle: String(body.taskTitle || 'Assigned Task'),
        prompt: String(body.prompt || ''),
        priority: String(body.priority || 'medium'),
        matchScore: typeof body.matchScore === 'number' ? body.matchScore : undefined,
        isTest: Boolean(body.isTest),
        signingSecret: env.WEBHOOK_SIGNING_SECRET,
      });
      if ('error' in result) {
        return jsonResponse({ error: result.error }, result.status);
      }
      return jsonResponse({ ok: true, statusCode: result.statusCode, message: result.message });
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
