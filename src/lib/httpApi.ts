import { callMcpTool, discoverMcpTools } from './mcpProxy.ts';
import { parsePublicHttpsUrl } from './publicUrl.ts';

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

interface RoutingAlternative {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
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

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function termsFor(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => TERM_TO_GROUP.get(word) ?? word),
  );
}

function routeLocally(prompt: string, priority: string, agents: AgentRoutingInput[]) {
  const taskTerms = termsFor(prompt);
  const urgent = priority === 'high' || priority === 'urgent';
  const eligible = agents.filter((agent) => agent.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;
  const ranked = candidates.map((agent) => {
    const capabilityTerms = termsFor(agent.capabilities.join(' '));
    const profileTerms = termsFor(`${agent.name} ${agent.tagline} ${agent.description}`);
    const capabilityHits = [...taskTerms].filter((term) => capabilityTerms.has(term));
    const profileHits = [...taskTerms].filter((term) => profileTerms.has(term));
    const capabilityScore = taskTerms.size
      ? Math.round(Math.min(100, (capabilityHits.length / Math.max(2, taskTerms.size * 0.45)) * 100))
      : 0;
    const profileScore = taskTerms.size
      ? Math.round(Math.min(100, (profileHits.length / Math.max(3, taskTerms.size * 0.7)) * 100))
      : 0;
    const workload = agent.activeTaskCount / Math.max(1, agent.maxConcurrentTasks);
    const availabilityScore = agent.availability === 'offline'
      ? 0
      : Math.max(5, Math.round((agent.availability === 'busy' ? 72 : 100) - Math.min(70, workload * 55)));
    const matchScore = Math.round(25 + capabilityScore * (urgent ? 0.42 : 0.45)
      + profileScore * (urgent ? 0.18 : 0.2) + availabilityScore * (urgent ? 0.15 : 0.1));
    return { agent, capabilityScore, profileScore, availabilityScore, matchScore, hits: capabilityHits };
  }).sort((a, b) => b.matchScore - a.matchScore || b.availabilityScore - a.availabilityScore || a.agent.name.localeCompare(b.agent.name));

  const best = ranked[0];
  const matchedSkills = best.hits.slice(0, 3);
  const rationale = matchedSkills.length
    ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active tasks).`
    : `${best.agent.name} is the best available fit based on its role and current workload.`;
  const alternatives = ranked.slice(1, 3).map((candidate): RoutingAlternative => ({
    agentId: candidate.agent.id,
    matchScore: candidate.matchScore,
    tradeoffNote: candidate.hits.length
      ? `Also matches ${candidate.hits.slice(0, 2).join(', ')}.`
      : `${candidate.agent.availability} with ${candidate.agent.activeTaskCount}/${candidate.agent.maxConcurrentTasks} active tasks.`,
  }));

  return {
    suggestedTaskTitle: prompt.split(/\s+/).slice(0, 10).join(' ').replace(/[.!?]+$/, '').slice(0, 100),
    primaryAgentId: best.agent.id,
    matchScore: Math.min(100, best.matchScore),
    capabilityScore: Math.round(best.capabilityScore * 0.8 + best.profileScore * 0.2),
    availabilityScore: best.availabilityScore,
    rationale,
    alternatives,
  };
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function routeTask(body: unknown): Promise<Response> {
  const input = (body ?? {}) as {
    prompt?: string;
    priority?: string;
    agents?: AgentRoutingInput[];
  };
  const rawPrompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const priority = typeof input.priority === 'string' && VALID_PRIORITIES.has(input.priority)
    ? input.priority
    : 'medium';

  if (!rawPrompt || rawPrompt.length > 1000) {
    return json({ error: 'Please enter a task description between 1 and 1,000 characters.' }, 400);
  }
  if (!Array.isArray(input.agents) || input.agents.length === 0) {
    return json({ error: 'Connect at least one assistant agent before routing a task.' }, 400);
  }

  const sanitizedAgents: AgentRoutingInput[] = input.agents.slice(0, 50).map((agent) => ({
    id: String(agent.id ?? '').slice(0, 128),
    name: String(agent.name ?? '').slice(0, 60),
    tagline: String(agent.tagline ?? '').slice(0, 120),
    description: String(agent.description ?? '').slice(0, 600),
    capabilities: Array.isArray(agent.capabilities)
      ? agent.capabilities.slice(0, 12).map((capability) => String(capability).slice(0, 40))
      : [],
    availability: VALID_AVAILABILITY.has(agent.availability) ? agent.availability : 'available',
    activeTaskCount: Math.max(0, Math.min(999, Number(agent.activeTaskCount) || 0)),
    maxConcurrentTasks: Math.max(1, Math.min(20, Number(agent.maxConcurrentTasks) || 4)),
  })).filter((agent) => agent.id.length > 0 && agent.name.length > 0);

  if (sanitizedAgents.length === 0) {
    return json({ error: 'No valid assistant agents were supplied for routing.' }, 400);
  }

  return json(routeLocally(rawPrompt, priority, sanitizedAgents));
}

async function discover(body: unknown): Promise<Response> {
  const input = (body ?? {}) as { endpointUrl?: string; token?: string };
  const discovered = await discoverMcpTools({
    endpointUrl: typeof input.endpointUrl === 'string' ? input.endpointUrl : '',
    token: typeof input.token === 'string' ? input.token : undefined,
  });
  return json(discovered, discovered.ok ? 200 : 502);
}

async function callTool(body: unknown): Promise<Response> {
  const input = (body ?? {}) as {
    endpointUrl?: string;
    token?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
  };
  const called = await callMcpTool({
    endpointUrl: typeof input.endpointUrl === 'string' ? input.endpointUrl : '',
    token: typeof input.token === 'string' ? input.token : undefined,
    toolName: typeof input.toolName === 'string' ? input.toolName : '',
    arguments: input.arguments && typeof input.arguments === 'object' ? input.arguments : {},
  });
  return json(called, called.ok ? 200 : 502);
}

async function dispatchWebhook(body: unknown): Promise<Response> {
  const input = (body ?? {}) as {
    endpointUrl?: string;
    agentName?: string;
    taskTitle?: string;
    prompt?: string;
    priority?: string;
    matchScore?: number;
    isTest?: boolean;
  };
  const rawUrl = typeof input.endpointUrl === 'string' ? input.endpointUrl.trim() : '';
  if (!rawUrl || rawUrl.length > 300) {
    return json({ error: 'A valid HTTPS webhook URL is required.' }, 400);
  }
  const parsed = parsePublicHttpsUrl(rawUrl);
  if (!parsed.ok) {
    return json({ error: parsed.error }, 400);
  }

  const isTest = Boolean(input.isTest);
  const agentName = String(input.agentName || 'Assistant Agent').slice(0, 60);
  const title = String(input.taskTitle || 'Assigned Task').slice(0, 160);
  const prompt = String(input.prompt || '').slice(0, 1000);
  const payload = isTest
    ? {
        event: 'switchboard.connection.test',
        agentName,
        message: 'Connection verified from Switchboard.',
        sentAt: new Date().toISOString(),
      }
    : {
        event: 'switchboard.task.dispatched',
        agentName,
        task: {
          title,
          prompt,
          priority: String(input.priority || 'medium'),
          matchScore: typeof input.matchScore === 'number' ? input.matchScore : null,
        },
        text: `[Switchboard -> ${agentName}] ${title}\n${prompt}`,
        content: `[Switchboard -> ${agentName}] ${title}\n${prompt}`,
        sentAt: new Date().toISOString(),
      };

  try {
    const upstream = await fetch(parsed.url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Switchboard-Webhook/1.0',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!upstream.ok) {
      const snippet = (await upstream.text().catch(() => '')).slice(0, 180);
      return json({
        error: `Endpoint returned HTTP ${upstream.status}${snippet ? `: ${snippet}` : ''}`,
        statusCode: upstream.status,
      }, 502);
    }
    return json({
      ok: true,
      statusCode: upstream.status,
      message: isTest
        ? `Webhook responded with HTTP ${upstream.status}.`
        : `Dispatched to ${agentName} (HTTP ${upstream.status}).`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to reach webhook endpoint.';
    return json({ error: `Webhook delivery failed: ${message}` }, 502);
  }
}

/** Handles Switchboard `/api/*` requests. Returns null for every other path. */
export async function handleSwitchboardRequest(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return null;

  if (request.method === 'GET' && url.pathname === '/api/health') {
    return json({ ok: true });
  }
  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed.' }, 405);
  }

  const body = await readJson(request);
  if (body === null) {
    return json({ error: 'Expected a JSON body.' }, 400);
  }

  try {
    if (url.pathname === '/api/route-task') return await routeTask(body);
    if (url.pathname === '/api/mcp/discover') return await discover(body);
    if (url.pathname === '/api/mcp/call') return await callTool(body);
    if (url.pathname === '/api/dispatch-webhook') return await dispatchWebhook(body);
    return json({ error: 'Not found.' }, 404);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error.';
    return json({ error: `Unable to complete that request: ${message}` }, 500);
  }
}
