import {
  resolveExecutionMode,
  type ExecutableAgent,
  type ExecutionMode,
  type ProviderKeysInput,
} from './agentExecution';

export interface AgentRoutingInput {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount: number;
  maxConcurrentTasks: number;
}

export interface OverrideHint {
  prompt: string;
  assignedAgentId: string;
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'do', 'for', 'from',
  'help', 'i', 'in', 'into', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please',
  'should', 'that', 'the', 'this', 'to', 'us', 'we', 'with', 'you', 'your',
]);

const TERM_GROUPS = [
  ['research', 'researching', 'investigate', 'investigation', 'analyze', 'analysis', 'competitive', 'market', 'source', 'sourcing', 'fact', 'verify', 'verification'],
  ['writing', 'write', 'draft', 'drafting', 'copy', 'copywriting', 'editorial', 'polish', 'announcement', 'email', 'narrative', 'storytelling'],
  ['engineering', 'engineer', 'code', 'coding', 'bug', 'debug', 'debugging', 'api', 'architecture', 'script', 'automation', 'pull', 'request', 'test', 'technical'],
  ['planning', 'plan', 'roadmap', 'strategy', 'prioritize', 'priority', 'sprint', 'project'],
  ['finance', 'financial', 'budget', 'budgeting', 'cost', 'spend', 'audit', 'vendor', 'pricing', 'compliance'],
  ['operations', 'operational', 'workflow', 'process', 'sop', 'checklist', 'organize', 'organization'],
  ['decision', 'decide', 'triage', 'risk', 'incident', 'escalation', 'mitigation'],
  ['data', 'dataset', 'spreadsheet', 'metrics', 'statistics', 'quantitative', 'modeling'],
  ['job', 'jobs', 'career', 'hiring', 'role', 'roles', 'remote'],
  ['news', 'headline', 'headlines', 'rss', 'feed', 'feeds'],
];

const TERM_TO_GROUP = new Map<string, string>();
for (const group of TERM_GROUPS) {
  const canonical = group[0];
  for (const term of group) TERM_TO_GROUP.set(term, canonical);
}

export function termsFor(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => TERM_TO_GROUP.get(word) ?? word),
  );
}

export function routeLocally(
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
      return {
        agent,
        capabilityScore,
        profileScore,
        availabilityScore,
        matchScore,
        overrideBoost,
        hits: capabilityHits,
        profileHits,
      };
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
    ranked,
  };
}

const LIVE_CHAT_MODES = new Set<ExecutionMode>(['gemini', 'openai', 'anthropic', 'xai', 'ollama', 'openai_compatible']);
const SPEND_PATTERN = /\b(purchas\w*|buy\w*|order\w*|checkout|payments?|spend\w*|bookings?|book)\b/i;

/** MCP agents that can spend money only run when the user names them, never from auto-routing. */
export function isSpendCapableAgent(agent: Pick<ExecutableAgent, 'name' | 'tagline' | 'description' | 'capabilities'>): boolean {
  const text = [agent.name, agent.tagline, agent.description, ...(agent.capabilities ?? [])].join(' ');
  return SPEND_PATTERN.test(text);
}

export type AutoRouteResult =
  | { kind: 'routed'; agent: ExecutableAgent; mode: ExecutionMode; note: string }
  | { kind: 'unroutable'; note: string };

/**
 * Picks who answers a Live Hub message that did not name an agent.
 * Agents that cannot reply into the thread (launch links, unkeyed personas) are never chosen.
 * Tool-backed agents (MCP, webhook) are chosen only when their skills match the message.
 */
export function chooseAutoRoute(
  content: string,
  agents: ExecutableAgent[],
  envKeys: ProviderKeysInput,
  clientKeys?: ProviderKeysInput,
  availability: Record<string, AgentRoutingInput['availability']> = {},
): AutoRouteResult {
  const reachable = agents
    .map((agent) => ({ agent, mode: resolveExecutionMode(agent, envKeys, clientKeys).mode }))
    .filter(({ agent, mode }) => {
      if (LIVE_CHAT_MODES.has(mode) || mode === 'webhook') return true;
      return mode === 'mcp' && !isSpendCapableAgent(agent);
    });

  if (reachable.length === 0) {
    const launchOnly = agents.filter((a) => resolveExecutionMode(a, envKeys, clientKeys).mode === 'web_launch');
    const launchNote = launchOnly.length
      ? ` ${launchOnly.slice(0, 3).map((a) => a.name).join(', ')} only open a website and cannot reply here.`
      : '';
    return {
      kind: 'unroutable',
      note:
        'No connected agent can reply in this thread yet. Add an xAI, OpenAI, Anthropic, or Gemini API key, or connect a webhook or MCP bot.' +
        launchNote,
    };
  }

  const routing = routeLocally(
    content,
    'medium',
    reachable.map(({ agent }) => ({
      id: agent.id,
      name: agent.name,
      tagline: agent.tagline ?? '',
      description: agent.description ?? '',
      capabilities: agent.capabilities ?? [],
      availability: availability[agent.id] ?? 'available',
      activeTaskCount: 0,
      maxConcurrentTasks: 4,
    })),
  );

  const modeById = new Map(reachable.map(({ agent, mode }) => [agent.id, mode]));
  const agentById = new Map(reachable.map(({ agent }) => [agent.id, agent]));

  for (const candidate of routing.ranked) {
    const mode = modeById.get(candidate.agent.id)!;
    const skillHits = [...new Set([...candidate.hits, ...candidate.profileHits])];
    const isChat = LIVE_CHAT_MODES.has(mode);
    if (skillHits.length === 0 && !isChat) continue;
    if (skillHits.length === 0 && routing.ranked.some((r) => r.hits.length + r.profileHits.length > 0)) continue;
    const agent = agentById.get(candidate.agent.id)!;
    const note = skillHits.length
      ? `Routed to ${agent.name}: matches ${skillHits.slice(0, 3).join(', ')}.`
      : `Routed to ${agent.name}: no specialist matched, so the general chat agent is answering.`;
    return { kind: 'routed', agent, mode, note };
  }

  return {
    kind: 'unroutable',
    note: 'No connected chat agent matched this message. Mention a bot with @Name to send it there directly.',
  };
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

const MCP_DESTRUCTIVE_RE = /\b(delete|remove|destroy|cancel|archive|mark_.*read|reply_to|send_message|update_)\b/i;
const MCP_SEARCH_RE = /\b(search|find|query|browse|list|fetch|get)\b/i;
const MCP_QUERY_ARG_RE = /^(keyword|keywords|query|q|search|prompt|input|message|text|request|topic|task)$/i;

/**
 * Chooses the MCP tool whose name and description best match the prompt while avoiding
 * destructive/mutating tools or tools whose required schema fields cannot be filled by a prompt.
 */
export function pickMcpToolForPrompt(tools: McpToolDescriptor[], prompt: string): McpToolDescriptor | undefined {
  if (tools.length === 0) return undefined;
  const promptTerms = termsFor(prompt);
  const promptAsksDestructive = /\b(delete|remove|cancel|reply|mark\s+read)\b/i.test(prompt);

  let best = tools[0];
  let bestScore = -Infinity;

  for (const tool of tools) {
    const cleanName = tool.name.replace(/[_-]+/g, ' ');
    const nameTerms = termsFor(cleanName);
    const descTerms = termsFor(tool.description);
    const nameOverlap = [...promptTerms].filter((t) => nameTerms.has(t)).length;
    const descOverlap = [...promptTerms].filter((t) => descTerms.has(t)).length;

    let score = nameOverlap * 3 + descOverlap;

    if (!promptAsksDestructive && MCP_DESTRUCTIVE_RE.test(tool.name)) {
      score -= 8;
    }

    if (MCP_SEARCH_RE.test(cleanName)) {
      score += nameOverlap > 0 || descOverlap > 0 ? 2 : 0.5;
    }

    const schema = tool.inputSchema as
      | { properties?: Record<string, { type?: string }>; required?: string[] }
      | undefined;
    const props = schema?.properties ?? {};
    const required = Array.isArray(schema?.required) ? schema.required : [];

    // Penalize tools that require IDs/slugs/non-string inputs we cannot infer from a raw prompt
    if (required.length > 0) {
      const unsatisfiedRequired = required.filter((reqKey) => {
        const propType = props[reqKey]?.type;
        if (propType && propType !== 'string') return true;
        return !MCP_QUERY_ARG_RE.test(reqKey);
      });
      if (unsatisfiedRequired.length > 0) {
        score -= unsatisfiedRequired.length * 4;
      }
    }

    // Bonus if the tool accepts a natural text/keyword search parameter
    const hasQueryArg = Object.entries(props).some(
      ([k, def]) => MCP_QUERY_ARG_RE.test(k) && (!def?.type || def.type === 'string'),
    );
    if (hasQueryArg && (nameOverlap > 0 || descOverlap > 0)) {
      score += 2;
    }

    if (score > bestScore) {
      best = tool;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Builds schema-safe arguments for an MCP tool call from a natural-language prompt.
 * Never stuffs a string prompt into a number, integer, or boolean field (such as `page`).
 */
export function buildMcpToolArgs(
  tool: McpToolDescriptor,
  prompt: string,
): Record<string, unknown> {
  const cleanPrompt = prompt.trim().slice(0, 2000);
  const schema = tool.inputSchema as
    | { properties?: Record<string, { type?: string; description?: string }>; required?: string[] }
    | undefined;
  const props = schema?.properties ?? {};
  const entries = Object.entries(props);

  if (entries.length === 0) {
    return {};
  }

  const stringEntries = entries.filter(([, def]) => !def?.type || def.type === 'string');
  const preferred = stringEntries.find(([key]) => MCP_QUERY_ARG_RE.test(key));
  if (preferred) {
    const [key] = preferred;
    const isKeywordField = /^keywords?$/i.test(key);
    return { [key]: isKeywordField ? extractConciseKeyword(cleanPrompt) : cleanPrompt };
  }

  const partialMatch = stringEntries.find(([key]) =>
    /(query|keyword|prompt|input|message|text|search|topic|task|term|title|role)/i.test(key),
  );
  if (partialMatch) {
    return { [partialMatch[0]]: cleanPrompt };
  }

  const required = Array.isArray(schema?.required) ? schema.required : [];
  const requiredString = stringEntries.find(([key]) => required.includes(key));
  if (requiredString) {
    return { [requiredString[0]]: cleanPrompt };
  }

  if (stringEntries.length > 0) {
    return { [stringEntries[0][0]]: cleanPrompt };
  }

  return {};
}

function extractConciseKeyword(prompt: string): string {
  const stripped = prompt
    .replace(
      /^(?:please\s+)?(?:can you\s+|could you\s+)?(?:find|search|look|get|show)(?:\s+me)?\s+(?:a\s+|an\s+|some\s+|the\s+)?(?:new\s+)?(?:remote\s+)?(?:jobs?|roles?|positions?|openings?)?\s*(?:for|in|as|with|about|on)?\s*/i,
      '',
    )
    .replace(/\b(?:remote\s+)?(?:jobs?|roles?|positions?|openings?)\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\s-]+|[,.\s?!-]+$/g, '')
    .trim();
  if (stripped.length >= 2 && stripped.length <= 120) {
    return stripped;
  }
  return prompt.slice(0, 120);
}

const REPLY_FIELDS = ['reply', 'output', 'message', 'text', 'content', 'response'] as const;

/**
 * Reads a webhook bot's synchronous answer. Returns undefined when the bot only acknowledged the
 * request (empty body, HTTP 202, or JSON without a reply field) and will answer later through its
 * reply URL.
 */
export function parseWebhookReply(rawBody: string, status: number): string | undefined {
  const trimmed = rawBody.trim();
  if (!trimmed || status === 202) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object') {
      for (const field of REPLY_FIELDS) {
        const value = (parsed as Record<string, unknown>)[field];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 12000);
      }
      return undefined;
    }
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim().slice(0, 12000) : undefined;
  } catch {
    return trimmed.slice(0, 12000);
  }
}

export interface InboundPayload {
  channelId?: string;
  messageId?: string;
  taskId?: string;
  agentName?: string;
  content: string;
  isTyping?: boolean;
  status: 'streaming' | 'complete' | 'error';
}

export function parseInboundPayload(body: unknown): InboundPayload {
  const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const str = (value: unknown, max: number) =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
  let content = '';
  for (const field of REPLY_FIELDS) {
    const value = rec[field];
    if (typeof value === 'string' && value.trim()) {
      content = value.trim().slice(0, 12000);
      break;
    }
  }
  const status = rec.status === 'streaming' || rec.status === 'error' ? rec.status : 'complete';
  return {
    channelId: str(rec.channelId, 64),
    messageId: str(rec.messageId, 128),
    taskId: str(rec.taskId, 128),
    agentName: str(rec.agentName, 60),
    content,
    isTyping: typeof rec.isTyping === 'boolean' ? rec.isTyping : undefined,
    status,
  };
}

export function generateReplyToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `sbr_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function tokensMatch(expected: string, provided: string): boolean {
  if (!expected || expected.length !== provided.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  return diff === 0;
}

export function readBearerToken(authorizationHeader: string | null): string {
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader?.trim() ?? '');
  return match ? match[1].trim() : '';
}
