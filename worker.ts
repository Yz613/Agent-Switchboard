interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  XAI_API_KEY?: string;
  XAI_MODEL?: string;
}

interface AgentRoutingInput {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount: number;
  maxConcurrentTasks: number;
}

interface OverrideHint {
  prompt: string;
  assignedAgentId: string;
}

type RunExecutionStatus = 'queued' | 'running' | 'completed' | 'failed' | 'launched' | 'cancelled';
type RunnerMode = 'gemini' | 'openai' | 'anthropic' | 'xai' | 'webhook' | 'web_launch' | 'local';

interface TaskRunRecord {
  taskId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: 'none' | 'web_launch' | 'webhook';
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: RunnerMode;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  output?: string;
  error?: string;
  logs: { at: string; message: string }[];
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'do', 'for', 'from',
  'help', 'i', 'in', 'into', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please',
  'should', 'that', 'the', 'this', 'to', 'us', 'we', 'with', 'you', 'your',
]);

const TERM_GROUPS = [
  ['research', 'researching', 'investigate', 'investigation', 'analyze', 'analysis', 'competitive', 'market', 'source', 'sourcing', 'fact', 'verify', 'verification'],
  ['writing', 'write', 'draft', 'copy', 'copywriting', 'editorial', 'polish', 'announcement', 'email', 'narrative', 'storytelling'],
  ['engineering', 'engineer', 'code', 'coding', 'bug', 'debug', 'api', 'architecture', 'script', 'automation', 'pull', 'request', 'test', 'technical'],
  ['planning', 'plan', 'planning', 'roadmap', 'strategy', 'prioritize', 'priority', 'sprint', 'project'],
  ['finance', 'financial', 'budget', 'budgeting', 'cost', 'spend', 'audit', 'vendor', 'pricing', 'compliance'],
  ['operations', 'operational', 'workflow', 'process', 'sop', 'checklist', 'organize', 'organization'],
  ['decision', 'decide', 'decision', 'triage', 'risk', 'incident', 'escalation', 'mitigation'],
  ['data', 'dataset', 'spreadsheet', 'metrics', 'statistics', 'quantitative', 'modeling'],
];

const TERM_TO_GROUP = new Map<string, string>();
for (const group of TERM_GROUPS) {
  const canonical = group[0];
  for (const term of group) TERM_TO_GROUP.set(term, canonical);
}

const taskRuns = new Map<string, TaskRunRecord>();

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

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function getProviders(env: Env) {
  return {
    gemini: Boolean(env.GEMINI_API_KEY?.trim()),
    openai: Boolean(env.OPENAI_API_KEY?.trim()),
    anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    xai: Boolean(env.XAI_API_KEY?.trim()),
    ollama: false,
  };
}

function termsFor(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => TERM_TO_GROUP.get(word) ?? word),
  );
}

function routeLocally(
  prompt: string,
  priority: string,
  agents: AgentRoutingInput[],
  overrideHints: OverrideHint[] = [],
) {
  const taskTerms = termsFor(prompt);
  const urgent = priority === 'high' || priority === 'urgent';
  const eligible = agents.filter((a) => a.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;

  const overrideBoostByAgent = new Map<string, number>();
  for (const hint of overrideHints.slice(0, 40)) {
    const hintTerms = termsFor(hint.prompt);
    const overlap = [...taskTerms].filter((t) => hintTerms.has(t)).length;
    if (overlap > 0) {
      overrideBoostByAgent.set(
        hint.assignedAgentId,
        Math.min(18, (overrideBoostByAgent.get(hint.assignedAgentId) ?? 0) + overlap * 4),
      );
    }
  }

  const ranked = candidates
    .map((agent) => {
      const capabilityTerms = termsFor(agent.capabilities.join(' '));
      const profileTerms = termsFor(`${agent.name} ${agent.tagline} ${agent.description}`);
      const capabilityHits = [...taskTerms].filter((t) => capabilityTerms.has(t));
      const profileHits = [...taskTerms].filter((t) => profileTerms.has(t));
      const capabilityScore = taskTerms.size
        ? Math.round(Math.min(100, (capabilityHits.length / Math.max(2, taskTerms.size * 0.45)) * 100))
        : 0;
      const profileScore = taskTerms.size
        ? Math.round(Math.min(100, (profileHits.length / Math.max(3, taskTerms.size * 0.7)) * 100))
        : 0;
      const workload = agent.activeTaskCount / Math.max(1, agent.maxConcurrentTasks);
      const availabilityScore =
        agent.availability === 'offline'
          ? 0
          : Math.max(5, Math.round((agent.availability === 'busy' ? 72 : 100) - Math.min(70, workload * 55)));
      const overrideBoost = overrideBoostByAgent.get(agent.id) ?? 0;
      const matchScore = Math.min(
        100,
        Math.round(
          25 +
            capabilityScore * (urgent ? 0.42 : 0.45) +
            profileScore * (urgent ? 0.18 : 0.2) +
            availabilityScore * (urgent ? 0.15 : 0.1) +
            overrideBoost,
        ),
      );
      return { agent, capabilityScore, profileScore, availabilityScore, matchScore, overrideBoost, hits: capabilityHits };
    })
    .sort((a, b) => b.matchScore - a.matchScore || b.availabilityScore - a.availabilityScore || a.agent.name.localeCompare(b.agent.name));

  const best = ranked[0];
  const matchedSkills = best.hits.slice(0, 3);
  const learnedNote = best.overrideBoost > 0 ? ' (boosted by your past routing preferences)' : '';
  return {
    suggestedTaskTitle: prompt.split(/\s+/).slice(0, 10).join(' ').replace(/[.!?]+$/, '').slice(0, 100),
    primaryAgentId: best.agent.id,
    matchScore: Math.min(100, best.matchScore),
    capabilityScore: Math.round(best.capabilityScore * 0.8 + best.profileScore * 0.2),
    availabilityScore: best.availabilityScore,
    rationale: matchedSkills.length
      ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active tasks)${learnedNote}.`
      : `${best.agent.name} is the best available fit based on its role and current workload${learnedNote}.`,
    alternatives: ranked.slice(1, 3).map((c) => ({
      agentId: c.agent.id,
      matchScore: c.matchScore,
      tradeoffNote: c.hits.length
        ? `Also matches ${c.hits.slice(0, 2).join(', ')}.`
        : `${c.agent.availability} with ${c.agent.activeTaskCount}/${c.agent.maxConcurrentTasks} active tasks.`,
    })),
  };
}

function isBlockedHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    /^127\./.test(lower) ||
    /^10\./.test(lower) ||
    /^192\.168\./.test(lower) ||
    /^169\.254\./.test(lower) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)
  );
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
      return jsonResponse(routeLocally(rawPrompt, priority, sanitized, body.overrideHints ?? []));
    }

    if (pathname === '/api/dispatch-webhook' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        return jsonResponse({ error: 'A valid HTTPS webhook URL is required.' }, 400);
      }
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return jsonResponse({ error: 'Invalid webhook URL format.' }, 400);
      }
      if (parsed.protocol !== 'https:' || isBlockedHost(parsed.hostname)) {
        return jsonResponse({ error: 'Webhook endpoints must use public https:// URLs.' }, 400);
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

    if (pathname === '/api/runs/stream' && request.method === 'GET') {
      const runs = [...taskRuns.values()].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
      const providers = getProviders(env);
      const body = `event: snapshot\ndata: ${JSON.stringify({ runs, providers, hasGeminiKey: providers.gemini })}\n\n`;
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      });
    }

    if (pathname === '/api/runs' && request.method === 'GET') {
      const runs = [...taskRuns.values()].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
      const providers = getProviders(env);
      return jsonResponse({ runs, providers, hasGeminiKey: providers.gemini });
    }

    if (pathname === '/api/run-task' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        taskId?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        agent?: {
          id?: string;
          name?: string;
          tagline?: string;
          capabilities?: string[];
          endpointUrl?: string;
          connectionType?: 'none' | 'web_launch' | 'webhook';
        };
      };
      const taskId = String(body.taskId || '').trim().slice(0, 128);
      const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority) ? body.priority : 'medium';
      if (!taskId || !prompt || !body.agent?.id || !body.agent?.name) {
        return jsonResponse({ error: 'taskId, prompt, and agent details are required.' }, 400);
      }

      const startedAt = new Date().toISOString();
      const connType = body.agent.connectionType === 'webhook' || body.agent.connectionType === 'web_launch'
        ? body.agent.connectionType
        : 'none';
      const run: TaskRunRecord = {
        taskId,
        agentId: String(body.agent.id).slice(0, 128),
        agentName: String(body.agent.name).slice(0, 60),
        taskTitle,
        prompt,
        priority,
        connectionType: connType,
        endpointUrl: String(body.agent.endpointUrl || '').trim().slice(0, 300),
        status: connType === 'web_launch' ? 'launched' : 'completed',
        mode: connType === 'web_launch' ? 'web_launch' : 'local',
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: 50,
        output: `Agent: ${body.agent.name}\nTask: ${taskTitle}\nPriority: ${priority.toUpperCase()}\n\nRequest:\n${prompt}`,
        logs: [{ at: startedAt, message: `Executed on ${body.agent.name} via Cloudflare Worker.` }],
      };
      taskRuns.set(taskId, run);
      return jsonResponse({ run }, 202);
    }

    if (pathname.startsWith('/api/runs/') && request.method === 'POST') {
      const parts = pathname.split('/');
      const taskId = parts[3];
      const action = parts[4];
      const run = taskRuns.get(taskId);
      if (!run) return jsonResponse({ error: 'Run not found.' }, 404);
      if (action === 'complete') {
        run.status = 'completed';
        run.completedAt = new Date().toISOString();
      } else if (action === 'cancel') {
        run.status = 'cancelled';
        run.completedAt = new Date().toISOString();
        run.error = 'Cancelled by user.';
      }
      return jsonResponse({ run });
    }

    return env.ASSETS.fetch(request);
  },
};
