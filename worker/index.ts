import {
  resolveExecutionMode,
  streamLlmResponse,
  type ExecutableAgent,
  type ProviderKeysInput,
} from '../src/lib/agentExecution';
import { routeLocally, type AgentRoutingInput, type OverrideHint } from '../src/lib/hubLogic';
import { HUB_HEADER_ID, HUB_HEADER_ORIGIN, HUB_HEADER_OWNER, type SwitchboardHub } from './hub';
import {
  assertPublicHttpsUrl,
  callMcp,
  discoverMcp,
  getEnvKeys,
  getProviders,
  jsonResponse,
  type Env,
} from './shared';

export { SwitchboardHub } from './hub';

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);
const SESSION_COOKIE = 'sb_cf_session';

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      result[k] = decodeURIComponent(v);
    }
  }
  return result;
}

function getAuthenticatedUser(request: Request): {
  uid: string;
  email: string;
  displayName: string;
  provider: 'cloudflare_access' | 'cloudflare_session';
} | null {
  const cfAccessEmail = request.headers.get('Cf-Access-Authenticated-User-Email')?.trim();
  if (cfAccessEmail) {
    const uid = `cf_${cfAccessEmail.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
    return {
      uid,
      email: cfAccessEmail,
      displayName: cfAccessEmail.split('@')[0] || 'Workspace Owner',
      provider: 'cloudflare_access',
    };
  }

  const cookies = parseCookies(request.headers.get('Cookie'));
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  try {
    const decoded = JSON.parse(atob(raw)) as { email?: string; displayName?: string };
    const email = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
    if (!email || !email.includes('@')) return null;
    const uid = `cf_${email.replace(/[^a-z0-9]/g, '_')}`;
    return {
      uid,
      email,
      displayName: (decoded.displayName || email.split('@')[0] || 'Workspace Owner').slice(0, 100),
      provider: 'cloudflare_session',
    };
  } catch {
    return null;
  }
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
      return jsonResponse({ ok: true, providers: getProviders(env) });
    }

    if (pathname === '/api/auth/me' && request.method === 'GET') {
      return jsonResponse({ user: getAuthenticatedUser(request) });
    }

    if (pathname === '/api/auth/login' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { email?: string; displayName?: string };
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ error: 'Please enter a valid email address.' }, 400);
      }
      const displayName = (typeof body.displayName === 'string' ? body.displayName.trim() : '') || email.split('@')[0];
      const payload = btoa(JSON.stringify({ email, displayName: displayName.slice(0, 100) }));
      const uid = `cf_${email.replace(/[^a-z0-9]/g, '_')}`;
      const isHttps = url.protocol === 'https:';
      const cookie = `${SESSION_COOKIE}=${encodeURIComponent(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
      return jsonResponse(
        {
          user: {
            uid,
            email,
            displayName: displayName.slice(0, 100),
            provider: 'cloudflare_session',
          },
        },
        200,
        { 'Set-Cookie': cookie },
      );
    }

    if (pathname === '/api/auth/logout' && request.method === 'POST') {
      const isHttps = url.protocol === 'https:';
      const cookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`;
      return jsonResponse({ ok: true }, 200, { 'Set-Cookie': cookie });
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
      const user = getAuthenticatedUser(request);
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

    if (pathname === '/api/route-task' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        prompt?: string;
        priority?: string;
        agents?: AgentRoutingInput[];
        overrideHints?: OverrideHint[];
      };
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority) ? body.priority : 'medium';
      if (!rawPrompt || rawPrompt.length > 1000) {
        return jsonResponse({ error: 'Please enter a task description between 1 and 1,000 characters.' }, 400);
      }
      if (!Array.isArray(body.agents) || body.agents.length === 0) {
        return jsonResponse({ error: 'Connect at least one assistant agent before routing a task.' }, 400);
      }
      const sanitized: AgentRoutingInput[] = body.agents
        .slice(0, 50)
        .map((a) => ({
          id: String(a.id ?? '').slice(0, 128),
          name: String(a.name ?? '').slice(0, 60),
          tagline: String(a.tagline ?? '').slice(0, 120),
          description: String(a.description ?? '').slice(0, 600),
          capabilities: Array.isArray(a.capabilities) ? a.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40)) : [],
          availability: VALID_AVAILABILITY.has(a.availability) ? a.availability : 'available',
          activeTaskCount: Math.max(0, Math.min(999, Number(a.activeTaskCount) || 0)),
          maxConcurrentTasks: Math.max(1, Math.min(20, Number(a.maxConcurrentTasks) || 4)),
        }))
        .filter((a) => a.id.length > 0 && a.name.length > 0);
      if (sanitized.length === 0) {
        return jsonResponse({ error: 'No valid assistant agents were supplied for routing.' }, 400);
      }
      const { ranked: _ranked, ...recommendation } = routeLocally(rawPrompt, priority, sanitized, body.overrideHints ?? []);
      return jsonResponse(recommendation);
    }

    if (pathname === '/api/mcp/discover' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { endpointUrl?: string; token?: string };
      const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!endpointUrl) return jsonResponse({ ok: false, error: 'endpointUrl is required.' }, 400);
      try {
        return jsonResponse(await discoverMcp(endpointUrl, body.token));
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'MCP discovery failed.' }, 502);
      }
    }

    if (pathname === '/api/mcp/call' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        endpointUrl?: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
        token?: string;
      };
      const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
      if (!endpointUrl || !toolName) {
        return jsonResponse({ ok: false, error: 'endpointUrl and toolName are required.' }, 400);
      }
      try {
        return jsonResponse(await callMcp(endpointUrl, toolName, body.arguments ?? {}, body.token));
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'MCP call failed.' }, 502);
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
                ? `${mergedAgent.name} only opens its website. Add an API key or a webhook/MCP endpoint so it can reply in Switchboard.`
                : 'No API key, MCP server, or webhook configured for this agent yet.',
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
      let parsed: URL;
      try {
        parsed = assertPublicHttpsUrl(rawUrl);
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : 'Invalid webhook URL.' }, 400);
      }
      const upstream = await fetch(parsed.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Switchboard-Webhook/1.0' },
        body: JSON.stringify({
          event: body.isTest ? 'switchboard.connection.test' : 'switchboard.task.dispatched',
          agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
          text: `[Switchboard -> ${String(body.agentName || 'Agent').slice(0, 60)}] ${String(body.taskTitle || 'Task').slice(0, 160)}\n${String(body.prompt || '').slice(0, 1000)}`,
          sentAt: new Date().toISOString(),
        }),
      });
      if (!upstream.ok) {
        return jsonResponse({ error: `Endpoint returned HTTP ${upstream.status}` }, 502);
      }
      return jsonResponse({ ok: true, statusCode: upstream.status, message: `Webhook responded with HTTP ${upstream.status}.` });
    }

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
