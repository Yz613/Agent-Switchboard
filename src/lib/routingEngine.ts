export interface AgentHealthHint {
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
}

export interface AgentRoutingInput {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount: number;
  maxConcurrentTasks: number;
  connectionType?: 'none' | 'web_launch' | 'webhook' | 'mcp';
  endpointUrl?: string;
  health?: AgentHealthHint;
}

export interface OverrideHint {
  prompt: string;
  assignedAgentId: string;
}

export interface RoutingAlternativeResult {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
}

export interface RoutingDecisionResult {
  suggestedTaskTitle: string;
  primaryAgentId: string;
  matchScore: number;
  capabilityScore: number;
  availabilityScore: number;
  rationale: string;
  engine: 'gemini-decision-2' | 'hybrid-local';
  confidence?: number;
  alternatives: RoutingAlternativeResult[];
}

export const STOP_WORDS = new Set([
  'a', 'about', 'all', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'before', 'but', 'by',
  'can', 'could', 'do', 'does', 'for', 'from', 'get', 'give', 'has', 'have', 'help', 'here',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'make', 'me', 'more', 'my',
  'need', 'new', 'now', 'of', 'on', 'one', 'or', 'our', 'out', 'please', 'should', 'so',
  'some', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to',
  'up', 'us', 'use', 'using', 'want', 'we', 'what', 'when', 'which', 'who', 'will', 'with',
  'would', 'you', 'your',
]);

// Canonical semantic clusters — every member maps to the first canonical term.
const TERM_GROUPS: readonly (readonly string[])[] = [
  ['research', 'researching', 'investigate', 'investigation', 'analyze', 'analysis', 'competitive', 'market', 'source', 'sourcing', 'fact', 'verify', 'verification', 'citation', 'cited', 'citations', 'benchmark', 'compare', 'comparison'],
  ['writing', 'write', 'draft', 'drafting', 'copy', 'copywriting', 'editorial', 'polish', 'announcement', 'narrative', 'storytelling', 'memo', 'blog', 'article', 'cover', 'letter', 'prose', 'essay', 'rewrite', 'summarize', 'summary', 'outline'],
  ['engineering', 'engineer', 'code', 'coding', 'bug', 'debug', 'debugging', 'api', 'architecture', 'script', 'automation', 'pull', 'request', 'pr', 'test', 'testing', 'technical', 'webhook', 'webhooks', 'endpoint', 'backend', 'frontend', 'deploy', 'deployment', 'repo', 'refactor', 'sql', 'database', 'typescript', 'javascript', 'python', 'react'],
  ['triage', 'incident', 'outage', 'escalation', 'escalate', 'mitigation', 'mitigate', 'blocker', 'urgent', 'priority', 'prioritize', 'risk', 'decision', 'decide', 'tradeoff', 'tradeoffs', 'severity', 'spike', 'spiked', 'failure', 'failures', 'downtime'],
  ['planning', 'plan', 'roadmap', 'strategy', 'strategic', 'sprint', 'project', 'milestone', 'scoping', 'scope', 'okr', 'okrs', 'quarterly', 'release'],
  ['finance', 'financial', 'budget', 'budgeting', 'cost', 'spend', 'spending', 'audit', 'vendor', 'vendors', 'pricing', 'renewal', 'renewals', 'saas', 'invoice', 'expense', 'roi', 'margin', 'procurement', 'contract'],
  ['operations', 'operational', 'ops', 'workflow', 'process', 'sop', 'sops', 'checklist', 'checklists', 'organize', 'organization', 'playbook', 'playbooks', 'compliance', 'hygiene', 'onboarding', 'documentation', 'docs', 'knowledge'],
  ['data', 'dataset', 'spreadsheet', 'metrics', 'statistics', 'quantitative', 'modeling', 'analytics', 'dashboard', 'chart', 'kpi', 'kpis', 'cohort', 'forecast'],
  ['jobs', 'job', 'hiring', 'career', 'role', 'roles', 'listing', 'listings', 'remote', 'recruiter', 'position', 'opening', 'openings', 'salary'],
  ['news', 'rss', 'feed', 'feeds', 'headline', 'headlines', 'monitor', 'monitoring', 'coverage', 'breaking', 'updates', 'tracker', 'alert', 'alerts'],
  ['purchase', 'buy', 'buying', 'shop', 'shopping', 'amazon', 'store', 'deliver', 'delivery', 'shipping', 'product', 'cart'],
  ['errand', 'booking', 'appointment', 'reservation', 'concierge', 'phone', 'voicemail', 'schedule'],
  ['brainstorm', 'brainstorming', 'ideate', 'ideation', 'opinion', 'ideas', 'creative', 'quick', 'fast', 'answer', 'answers'],
];

const TERM_TO_GROUP = new Map<string, string>();
for (const group of TERM_GROUPS) {
  const canonical = group[0];
  for (const term of group) {
    TERM_TO_GROUP.set(term, canonical);
  }
}

export function normalizeWord(raw: string): string {
  const word = raw.toLowerCase();
  const direct = TERM_TO_GROUP.get(word);
  if (direct) return direct;

  // Lightweight conservative English stemmer for unseen vocabulary
  let stem = word;
  if (stem.length > 5 && stem.endsWith('ies')) {
    stem = `${stem.slice(0, -3)}y`;
  } else if (stem.length > 5 && stem.endsWith('ing')) {
    stem = stem.slice(0, -3);
  } else if (stem.length > 4 && stem.endsWith('ed')) {
    stem = stem.slice(0, -2);
  } else if (stem.length > 4 && stem.endsWith('es') && !stem.endsWith('ses')) {
    stem = stem.slice(0, -2);
  } else if (stem.length > 3 && stem.endsWith('s') && !stem.endsWith('ss') && !stem.endsWith('us')) {
    stem = stem.slice(0, -1);
  }

  return TERM_TO_GROUP.get(stem) ?? stem;
}

export function extractTerms(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words) {
    if (word.length <= 1 || STOP_WORDS.has(word)) continue;
    const normalized = normalizeWord(word);
    if (normalized.length > 1 && !STOP_WORDS.has(normalized)) {
      terms.add(normalized);
    }
  }
  return terms;
}

interface TokenizedAgentProfile {
  capabilityTerms: Set<string>;
  profileTerms: Set<string>;
  capabilityPhrases: string[];
  lowerName: string;
}

const profileCache = new Map<string, TokenizedAgentProfile>();

function getTokenizedProfile(agent: Pick<AgentRoutingInput, 'name' | 'tagline' | 'description' | 'capabilities'>): TokenizedAgentProfile {
  const cacheKey = `${agent.name}|${agent.tagline}|${agent.description}|${agent.capabilities.join(',')}`;
  const cached = profileCache.get(cacheKey);
  if (cached) return cached;

  const capabilityTerms = extractTerms(agent.capabilities.join(' '));
  const profileTerms = extractTerms(`${agent.name} ${agent.tagline} ${agent.description}`);
  const capabilityPhrases = agent.capabilities
    .map((cap) => cap.trim().toLowerCase())
    .filter((cap) => cap.length >= 3);

  const profile: TokenizedAgentProfile = {
    capabilityTerms,
    profileTerms,
    capabilityPhrases,
    lowerName: agent.name.trim().toLowerCase(),
  };

  if (profileCache.size > 400) {
    profileCache.clear();
  }
  profileCache.set(cacheKey, profile);
  return profile;
}

export function computeSemanticFit(
  prompt: string,
  agent: Pick<AgentRoutingInput, 'name' | 'tagline' | 'description' | 'capabilities'>,
  inverseDocFreq?: Map<string, number>,
): { capabilityScore: number; profileScore: number; phraseHits: string[]; matchedTerms: string[] } {
  const taskTerms = extractTerms(prompt);
  const lowerPrompt = prompt.toLowerCase();
  const profile = getTokenizedProfile(agent);

  const phraseHits = profile.capabilityPhrases.filter((phrase) => lowerPrompt.includes(phrase));
  const explicitMention =
    profile.lowerName.length >= 2 && new RegExp(`\\b${escapeRegex(profile.lowerName)}\\b`, 'i').test(prompt);

  if (taskTerms.size === 0) {
    return {
      capabilityScore: explicitMention ? 80 : 0,
      profileScore: explicitMention ? 80 : 0,
      phraseHits,
      matchedTerms: explicitMention ? [agent.name] : [],
    };
  }

  let capWeightHit = 0;
  let profWeightHit = 0;
  let totalTaskWeight = 0;
  const matchedTerms: string[] = [];

  for (const term of taskTerms) {
    const idf = inverseDocFreq?.get(term) ?? 1;
    totalTaskWeight += idf;
    if (profile.capabilityTerms.has(term)) {
      capWeightHit += idf;
      matchedTerms.push(term);
    }
    if (profile.profileTerms.has(term)) {
      profWeightHit += idf;
    }
  }

  const denomCap = Math.max(1.8, totalTaskWeight * 0.45);
  const denomProf = Math.max(2.5, totalTaskWeight * 0.65);

  const rawCap = (capWeightHit / denomCap) * 100 + phraseHits.length * 16 + (explicitMention ? 25 : 0);
  const rawProf = (profWeightHit / denomProf) * 100 + (explicitMention ? 30 : 0);

  return {
    capabilityScore: Math.round(Math.min(100, rawCap)),
    profileScore: Math.round(Math.min(100, rawProf)),
    phraseHits,
    matchedTerms,
  };
}

export function buildInverseDocFreq(
  agents: Array<Pick<AgentRoutingInput, 'name' | 'tagline' | 'description' | 'capabilities'>>,
): Map<string, number> {
  const docFreq = new Map<string, number>();
  const totalDocs = Math.max(1, agents.length);
  for (const agent of agents) {
    const profile = getTokenizedProfile(agent);
    const combined = new Set([...profile.capabilityTerms, ...profile.profileTerms]);
    for (const term of combined) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  const idf = new Map<string, number>();
  for (const [term, count] of docFreq) {
    // Smooth IDF in [1.0, ~2.5]: rarer specialist terms carry more weight
    idf.set(term, 1 + Math.log((totalDocs + 1) / (count + 0.5)));
  }
  return idf;
}

export function computeOverrideBoosts(
  prompt: string,
  overrideHints: OverrideHint[],
): Map<string, number> {
  const taskTerms = extractTerms(prompt);
  const boostByAgent = new Map<string, number>();
  if (taskTerms.size === 0 || overrideHints.length === 0) return boostByAgent;

  for (let i = 0; i < Math.min(overrideHints.length, 40); i++) {
    const hint = overrideHints[i];
    if (!hint?.prompt || !hint?.assignedAgentId) continue;
    const hintTerms = extractTerms(hint.prompt);
    if (hintTerms.size === 0) continue;

    let overlap = 0;
    for (const term of taskTerms) {
      if (hintTerms.has(term)) overlap += 1;
    }
    if (overlap === 0) continue;

    const union = new Set([...taskTerms, ...hintTerms]).size;
    const jaccard = overlap / Math.max(1, union);
    const recencyWeight = Math.pow(0.95, i);
    const delta = Math.round((overlap * 3.5 + jaccard * 10) * recencyWeight);
    if (delta > 0) {
      const next = Math.min(18, (boostByAgent.get(hint.assignedAgentId) ?? 0) + delta);
      boostByAgent.set(hint.assignedAgentId, next);
    }
  }
  return boostByAgent;
}

export function computeAvailabilityScore(
  availability: 'available' | 'busy' | 'offline',
  activeTaskCount: number,
  maxConcurrentTasks: number,
): number {
  if (availability === 'offline') return 0;
  const maxSlots = Math.max(1, maxConcurrentTasks);
  const workload = Math.max(0, activeTaskCount) / maxSlots;
  const base = availability === 'busy' ? 68 : 100;
  return Math.max(5, Math.round(base - Math.min(65, workload * 55)));
}

export function routeLocally(
  prompt: string,
  priority: string,
  agents: AgentRoutingInput[],
  overrideHints: OverrideHint[] = [],
): RoutingDecisionResult {
  const urgent = priority === 'high' || priority === 'urgent';
  const eligible = agents.filter((agent) => agent.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;
  const idf = buildInverseDocFreq(candidates);
  const overrideBoostByAgent = computeOverrideBoosts(prompt, overrideHints);

  const ranked = candidates
    .map((agent) => {
      const semantic = computeSemanticFit(prompt, agent, idf);
      const availabilityScore = computeAvailabilityScore(
        agent.availability,
        agent.activeTaskCount,
        agent.maxConcurrentTasks,
      );
      const overrideBoost = overrideBoostByAgent.get(agent.id) ?? 0;
      const connectionBonus = agent.connectionType === 'mcp' ? 4 : agent.connectionType === 'webhook' ? 2 : 0;
      const healthAdjustment = computeHealthAdjustment(agent.health);

      const rawMatch =
        20 +
        semantic.capabilityScore * (urgent ? 0.42 : 0.48) +
        semantic.profileScore * (urgent ? 0.18 : 0.22) +
        availabilityScore * (urgent ? 0.18 : 0.1) +
        overrideBoost +
        connectionBonus +
        healthAdjustment;

      const matchScore = Math.max(1, Math.min(100, Math.round(rawMatch)));
      return {
        agent,
        capabilityScore: semantic.capabilityScore,
        profileScore: semantic.profileScore,
        availabilityScore,
        matchScore,
        overrideBoost,
        hits: semantic.phraseHits.length > 0 ? semantic.phraseHits : semantic.matchedTerms,
      };
    })
    .sort(
      (a, b) =>
        b.matchScore - a.matchScore ||
        b.capabilityScore - a.capabilityScore ||
        b.availabilityScore - a.availabilityScore ||
        a.agent.name.localeCompare(b.agent.name),
    );

  const best = ranked[0];
  const matchedSkills = best.hits.slice(0, 3);
  const learnedNote = best.overrideBoost > 0 ? ' (boosted by your past routing preferences)' : '';
  const rationale = matchedSkills.length
    ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active tasks)${learnedNote}.`
    : `${best.agent.name} is the best available fit based on its role and current workload${learnedNote}.`;

  const alternatives: RoutingAlternativeResult[] = ranked.slice(1, 3).map((candidate) => ({
    agentId: candidate.agent.id,
    matchScore: candidate.matchScore,
    tradeoffNote: candidate.hits.length
      ? `Also matches ${candidate.hits.slice(0, 2).join(', ')}.`
      : `${candidate.agent.availability} with ${candidate.agent.activeTaskCount}/${candidate.agent.maxConcurrentTasks} active tasks.`,
  }));

  return {
    suggestedTaskTitle: prompt.split(/\s+/).slice(0, 10).join(' ').replace(/[.!?]+$/, '').slice(0, 100),
    primaryAgentId: best.agent.id,
    matchScore: best.matchScore,
    capabilityScore: Math.min(100, Math.round(best.capabilityScore * 0.78 + best.profileScore * 0.22)),
    availabilityScore: best.availabilityScore,
    rationale,
    engine: 'hybrid-local',
    alternatives,
  };
}

/**
 * Calibrated single-pass AI routing using Gemini Decision 2 (`POST /v1beta/decisions`).
 * Returns null on missing key, timeout, or API error so callers fall back seamlessly to `routeLocally`.
 */
export async function routeWithGeminiDecision(params: {
  apiKey: string;
  prompt: string;
  priority: string;
  agents: AgentRoutingInput[];
  overrideHints?: OverrideHint[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RoutingDecisionResult | null> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) return null;

  const eligible = params.agents.filter((a) => a.availability !== 'offline');
  const candidates = (eligible.length > 0 ? eligible : params.agents).slice(0, 25);
  if (candidates.length < 2) return null;

  const criteria: Record<string, string> = {};
  for (const agent of candidates) {
    const caps = agent.capabilities.slice(0, 8).join(', ');
    criteria[agent.id] = `${agent.name}: ${agent.tagline}. ${agent.description} Capabilities: ${caps}. Connection: ${agent.connectionType || 'none'}.`.slice(
      0,
      360,
    );
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/decisions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model: 'gemini-decision-2',
        input: `Priority: ${params.priority}\nTask: ${params.prompt}`,
        questions: {
          best_agent: {
            type: 'choice',
            instructions:
              'Choose the single best assistant agent to own this task based on capabilities, specialization, and connection type.',
            criteria,
          },
        },
      }),
      signal: AbortSignal.timeout(params.timeoutMs ?? 2500),
    });

    if (!response.ok) return null;
    const data = (await response.json()) as {
      answers?: {
        best_agent?: {
          type?: string;
          choice?: string;
          confidence?: number;
          probabilities?: Record<string, number>;
        };
      };
    };

    const answer = data.answers?.best_agent;
    if (!answer?.probabilities || typeof answer.probabilities !== 'object') return null;

    const overrideBoostByAgent = computeOverrideBoosts(params.prompt, params.overrideHints ?? []);
    const urgent = params.priority === 'high' || params.priority === 'urgent';

    const ranked = candidates
      .map((agent) => {
        const aiProb = Math.max(0, Math.min(1, Number(answer.probabilities?.[agent.id]) || 0));
        const aiScore = Math.round(aiProb * 100);
        const availabilityScore = computeAvailabilityScore(
          agent.availability,
          agent.activeTaskCount,
          agent.maxConcurrentTasks,
        );
        const overrideBoost = overrideBoostByAgent.get(agent.id) ?? 0;
        const healthAdjustment = computeHealthAdjustment(agent.health);
        const blended = Math.max(
          1,
          Math.min(
            100,
            Math.round(
              aiScore * (urgent ? 0.62 : 0.72) +
                availabilityScore * (urgent ? 0.25 : 0.16) +
                overrideBoost +
                healthAdjustment +
                10,
            ),
          ),
        );
        return { agent, aiProb, aiScore, availabilityScore, overrideBoost, matchScore: blended };
      })
      .sort(
        (a, b) =>
          b.matchScore - a.matchScore ||
          b.aiProb - a.aiProb ||
          b.availabilityScore - a.availabilityScore ||
          a.agent.name.localeCompare(b.agent.name),
      );

    const best = ranked[0];
    if (!best) return null;
    const learnedNote = best.overrideBoost > 0 ? ' and reinforced by your past routing choices' : '';

    return {
      suggestedTaskTitle: params.prompt.split(/\s+/).slice(0, 10).join(' ').replace(/[.!?]+$/, '').slice(0, 100),
      primaryAgentId: best.agent.id,
      matchScore: best.matchScore,
      capabilityScore: best.aiScore,
      availabilityScore: best.availabilityScore,
      confidence: typeof answer.confidence === 'number' ? Number(answer.confidence.toFixed(3)) : undefined,
      engine: 'gemini-decision-2',
      rationale: `${best.agent.name} scored ${Math.round(best.aiProb * 100)}% calibrated AI fit with ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active)${learnedNote}.`,
      alternatives: ranked.slice(1, 3).map((candidate) => ({
        agentId: candidate.agent.id,
        matchScore: candidate.matchScore,
        tradeoffNote: `${Math.round(candidate.aiProb * 100)}% AI fit · ${candidate.agent.availability} (${candidate.agent.activeTaskCount}/${candidate.agent.maxConcurrentTasks}).`,
      })),
    };
  } catch {
    return null;
  }
}

export function computeHealthAdjustment(health?: AgentHealthHint): number {
  if (!health) return 0;
  const total = health.successCount + health.failureCount;
  if (total === 0) return 0;
  // Circuit-breaker demotion when an agent has repeated consecutive failures
  if (health.consecutiveFailures >= 3) return -28;
  if (health.consecutiveFailures === 2) return -14;
  const successRate = health.successCount / total;
  if (total >= 3 && successRate >= 0.9) return 4;
  if (total >= 3 && successRate < 0.5) return -10;
  return 0;
}

export interface AiPlannedSubtaskDraft {
  title: string;
  instruction: string;
  kind: 'jobs' | 'news' | 'purchase' | 'message' | 'writing' | 'general';
  dependsOnPrevious: boolean;
  isMonitor: boolean;
  spendsMoney: boolean;
  contactsExternal: boolean;
  cap: number | null;
  location: string;
  address: string;
  item: string;
}

/**
 * Uses Gemini Helium (`POST /v1/interactions`) with strict JSON Schema `response_format`
 * to decompose complex multi-intent or coreferential prompts into a clean subtask DAG.
 * Returns null if unavailable or timed out so callers seamlessly use deterministic splitting.
 */
export async function planPromptWithGeminiHelium(params: {
  apiKey: string;
  prompt: string;
  priority: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AiPlannedSubtaskDraft[] | null> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) return null;
  const fetchImpl = params.fetchImpl ?? fetch;

  const schema = {
    type: 'object',
    properties: {
      subtasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            instruction: { type: 'string' },
            kind: { type: 'string', enum: ['jobs', 'news', 'purchase', 'message', 'writing', 'general'] },
            dependsOnPrevious: { type: 'boolean' },
            isMonitor: { type: 'boolean' },
            spendsMoney: { type: 'boolean' },
            contactsExternal: { type: 'boolean' },
            cap: { type: ['number', 'null'] },
            location: { type: 'string' },
            address: { type: 'string' },
            item: { type: 'string' },
          },
          required: [
            'title',
            'instruction',
            'kind',
            'dependsOnPrevious',
            'isMonitor',
            'spendsMoney',
            'contactsExternal',
          ],
        },
      },
    },
    required: ['subtasks'],
  };

  try {
    const res = await fetchImpl('https://generativelanguage.googleapis.com/v1/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model: 'gemini-helium',
        store: false,
        system_instruction:
          'You decompose a user request into 1 to 5 clean, actionable subtasks for an AI router. Never split comma-separated noun lists, street addresses, or formatted prices into separate subtasks. Mark dependsOnPrevious=true only when a step needs the prior step output. Mark spendsMoney=true only for real purchases/orders (never for "in order to" or "checkout outage"). Mark contactsExternal=true only when emailing/calling/messaging/booking an external party.',
        input: `Priority: ${params.priority}\nRequest: ${params.prompt}`,
        response_format: schema,
      }),
      signal: AbortSignal.timeout(params.timeoutMs ?? 4000),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      output_text?: string;
      steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
    };
    let text = typeof data.output_text === 'string' ? data.output_text : '';
    if (!text && Array.isArray(data.steps)) {
      const outputs = data.steps.filter((s) => s?.type === 'model_output');
      const last = outputs[outputs.length - 1];
      text =
        last?.content
          ?.filter((c) => c?.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text as string)
          .join('') || '';
    }
    if (!text.trim()) return null;

    const parsed = JSON.parse(text) as { subtasks?: unknown };
    if (!Array.isArray(parsed.subtasks) || parsed.subtasks.length === 0) return null;

    const validKinds = new Set(['jobs', 'news', 'purchase', 'message', 'writing', 'general']);
    return parsed.subtasks
      .slice(0, 5)
      .map((raw): AiPlannedSubtaskDraft | null => {
        if (!raw || typeof raw !== 'object') return null;
        const r = raw as Record<string, unknown>;
        const instruction = typeof r.instruction === 'string' ? r.instruction.trim() : '';
        if (!instruction) return null;
        const kind = validKinds.has(String(r.kind))
          ? (String(r.kind) as AiPlannedSubtaskDraft['kind'])
          : 'general';
        return {
          title:
            (typeof r.title === 'string' && r.title.trim() ? r.title.trim() : instruction).slice(0, 80),
          instruction: instruction.slice(0, 1000),
          kind,
          dependsOnPrevious: Boolean(r.dependsOnPrevious),
          isMonitor: Boolean(r.isMonitor),
          spendsMoney: Boolean(r.spendsMoney),
          contactsExternal: Boolean(r.contactsExternal),
          cap: typeof r.cap === 'number' && Number.isFinite(r.cap) && r.cap > 0 ? r.cap : null,
          location: typeof r.location === 'string' ? r.location.trim().slice(0, 80) : '',
          address: typeof r.address === 'string' ? r.address.trim().slice(0, 200) : '',
          item: typeof r.item === 'string' ? r.item.trim().slice(0, 160) : '',
        };
      })
      .filter((item): item is AiPlannedSubtaskDraft => item !== null);
  } catch {
    return null;
  }
}

const embeddingCache = new Map<string, number[]>();

export async function embedTextWithGemini(params: {
  apiKey: string;
  text: string;
  fetchImpl?: typeof fetch;
}): Promise<number[] | null> {
  const apiKey = params.apiKey.trim();
  const clean = params.text.trim().slice(0, 2000);
  if (!apiKey || !clean) return null;

  const cached = embeddingCache.get(clean);
  if (cached) return cached;

  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          content: { parts: [{ text: clean }] },
        }),
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { embedding?: { values?: number[] } };
    const values = data.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) return null;
    if (embeddingCache.size > 200) embeddingCache.clear();
    embeddingCache.set(clean, values);
    return values;
  } catch {
    return null;
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
