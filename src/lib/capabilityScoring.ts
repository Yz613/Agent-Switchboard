export interface CapabilityScoringAgent {
  id: string;
  name: string;
  tagline?: string;
  description: string;
  capabilities: string[];
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount?: number;
  maxConcurrentTasks?: number;
}

export interface OverrideHint {
  prompt: string;
  assignedAgentId: string;
}

export interface CapabilityScoreResult<T extends CapabilityScoringAgent = CapabilityScoringAgent> {
  agent: T;
  capabilityScore: number;
  profileScore: number;
  availabilityScore: number;
  overrideBoost: number;
  matchScore: number;
  rawScore: number;
  relevanceScore: number;
  capabilityHits: string[];
  exactCapabilityHits: string[];
  profileHits: string[];
  matchedCapabilities: string[];
}

export interface LocalRoutingAlternative {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
}

export interface LocalRoutingRecommendation {
  suggestedTaskTitle: string;
  primaryAgentId: string;
  matchScore: number;
  capabilityScore: number;
  availabilityScore: number;
  rationale: string;
  alternatives: LocalRoutingAlternative[];
}

export const MIN_CAPABILITY_FIT_THRESHOLD = 18;

export const STOP_WORDS = new Set([
  'a', 'about', 'an', 'and', 'are', 'as', 'at', 'be', 'before', 'by', 'can', 'do', 'for', 'from',
  'help', 'i', 'in', 'into', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please',
  'should', 'that', 'the', 'this', 'to', 'us', 'we', 'with', 'you', 'your',
]);

export const TERM_GROUPS: readonly (readonly string[])[] = [
  ['research', 'researching', 'investigate', 'investigation', 'analyze', 'analysis', 'compare', 'comparison', 'tradeoff', 'tradeoffs', 'competitive', 'competitor', 'market', 'source', 'sourcing', 'fact', 'verify', 'verification', 'cited', 'citations'],
  ['writing', 'write', 'draft', 'drafting', 'copy', 'copywriting', 'editorial', 'polish', 'announcement', 'narrative', 'storytelling', 'prose', 'memo', 'memos', 'rewrite'],
  ['engineering', 'engineer', 'code', 'coding', 'bug', 'bugs', 'debug', 'debugging', 'api', 'architecture', 'script', 'scripts', 'automation', 'pull', 'request', 'requests', 'pr', 'test', 'tests', 'testing', 'technical', 'spec', 'specs', 'repo'],
  ['planning', 'plan', 'roadmap', 'strategy', 'prioritize', 'priority', 'sprint', 'project', 'scoping', 'release'],
  ['finance', 'financial', 'budget', 'budgeting', 'cost', 'spend', 'audit', 'vendor', 'vendors', 'pricing', 'compliance', 'renewal', 'renewals', 'contract'],
  ['operations', 'operational', 'workflow', 'process', 'sop', 'sops', 'checklist', 'checklists', 'organize', 'organization', 'documentation', 'docs', 'playbook', 'playbooks', 'knowledge', 'meeting', 'notes'],
  ['decision', 'decide', 'triage', 'risk', 'incident', 'escalation', 'escalate', 'mitigation', 'blocker', 'blockers', 'urgent'],
  ['data', 'dataset', 'spreadsheet', 'metrics', 'statistics', 'quantitative', 'modeling', 'hygiene'],
  ['jobs', 'job', 'hiring', 'career', 'resume'],
  ['news', 'rss', 'headline', 'headlines', 'feed', 'feeds', 'coverage'],
  ['purchase', 'purchases', 'order', 'orders', 'buy', 'buys', 'buying', 'shopping', 'amazon'],
  ['errand', 'errands', 'booking', 'bookings', 'phone', 'email', 'emails'],
  ['webhook', 'webhooks', 'dispatch'],
  ['alert', 'alerts', 'notification', 'notifications', 'pager', 'pagerduty', 'outage'],
];

export const TERM_TO_GROUP = new Map<string, string>();
for (const group of TERM_GROUPS) {
  const canonical = group[0];
  for (const term of group) TERM_TO_GROUP.set(term, canonical);
}

function normalizeWord(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) {
    return word.slice(0, -1);
  }
  return word;
}

export function stripNegatedClauses(text: string): string {
  return text.replace(/(?:^|[.!?;:\n]\s*|\s+)(?:cannot|can't|does not|doesn't|do not|don't|never|no)\s+[^.!?;:\n]+/gi, ' ');
}

export function rawTermsFor(text: string): Set<string> {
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

export function termsFor(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => TERM_TO_GROUP.get(word) ?? TERM_TO_GROUP.get(normalizeWord(word)) ?? normalizeWord(word)),
  );
}

export function computeOverrideBoosts(
  prompt: string,
  overrideHints: OverrideHint[] = [],
): Map<string, number> {
  const taskTerms = termsFor(prompt);
  const overrideBoostByAgent = new Map<string, number>();
  for (const hint of overrideHints.slice(0, 40)) {
    const hintTerms = termsFor(hint.prompt);
    const overlap = [...taskTerms].filter((term) => hintTerms.has(term)).length;
    if (overlap > 0) {
      const current = overrideBoostByAgent.get(hint.assignedAgentId) ?? 0;
      overrideBoostByAgent.set(hint.assignedAgentId, Math.min(18, current + overlap * 4));
    }
  }
  return overrideBoostByAgent;
}

export function scoreAgentsByCapability<T extends CapabilityScoringAgent>(
  prompt: string,
  agents: T[],
  priority: string = 'medium',
  overrideHints: OverrideHint[] = [],
): CapabilityScoreResult<T>[] {
  const taskTerms = termsFor(prompt);
  const rawTaskTerms = rawTermsFor(prompt);
  const urgent = priority === 'high' || priority === 'urgent';
  const overrideBoostByAgent = computeOverrideBoosts(prompt, overrideHints);

  return agents
    .map((agent) => {
      const capabilityTerms = termsFor(agent.capabilities.join(' '));
      const rawCapabilityTerms = rawTermsFor(agent.capabilities.join(' '));
      const positiveProfile = `${agent.name} ${agent.tagline ?? ''} ${stripNegatedClauses(agent.description)}`;
      const profileTerms = termsFor(positiveProfile);
      const rawProfileTerms = rawTermsFor(positiveProfile);

      const promptWords = [...rawTaskTerms];
      const wordToGroup = (word: string) => TERM_TO_GROUP.get(word) ?? word;

      const capabilityHits = promptWords.filter(
        (word) => rawCapabilityTerms.has(word) || capabilityTerms.has(wordToGroup(word)),
      );
      const profileHits = promptWords.filter(
        (word) => rawProfileTerms.has(word) || profileTerms.has(wordToGroup(word)),
      );
      const exactCapabilityHits = promptWords.filter((word) => rawCapabilityTerms.has(word));
      const exactProfileHits = promptWords.filter((word) => rawProfileTerms.has(word));

      const matchedCapabilities = agent.capabilities.filter((capability) => {
        const capTerms = termsFor(capability);
        const capRaw = rawTermsFor(capability);
        return promptWords.some(
          (word) => capRaw.has(word) || capTerms.has(wordToGroup(word)),
        );
      });

      const promptSize = promptWords.length;
      const weightedCapHits = exactCapabilityHits.length + (capabilityHits.length - exactCapabilityHits.length) * 0.75;
      const weightedProfHits = exactProfileHits.length + (profileHits.length - exactProfileHits.length) * 0.75;
      const capabilityBreadthBonus = Math.min(12, matchedCapabilities.length * 3);

      const rawCapabilityScore = promptSize
        ? (weightedCapHits / Math.max(2, promptSize * 0.45)) * 100
        : 0;
      const rawProfileScore = promptSize
        ? (weightedProfHits / Math.max(3, promptSize * 0.7)) * 100
        : 0;
      const capabilityScore = Math.round(Math.min(100, rawCapabilityScore));
      const profileScore = Math.round(Math.min(100, rawProfileScore));
      const exactBonus = Math.min(8, exactCapabilityHits.length * 1.5 + exactProfileHits.length * 0.75);

      const activeTaskCount = Math.max(0, Number(agent.activeTaskCount) || 0);
      const maxConcurrentTasks = Math.max(1, Number(agent.maxConcurrentTasks) || 4);
      const workload = activeTaskCount / maxConcurrentTasks;
      const availabilityScore =
        agent.availability === 'offline'
          ? 0
          : Math.max(5, Math.round((agent.availability === 'busy' ? 72 : 100) - Math.min(70, workload * 55)));

      const overrideBoost = overrideBoostByAgent.get(agent.id) ?? 0;
      const relevanceScore = Math.min(100, Math.round(capabilityScore * 0.75 + profileScore * 0.25 + exactBonus));
      const rawScore =
        25 +
        Math.min(125, rawCapabilityScore) * (urgent ? 0.42 : 0.45) +
        Math.min(115, rawProfileScore) * (urgent ? 0.18 : 0.2) +
        availabilityScore * (urgent ? 0.15 : 0.1) +
        exactBonus +
        capabilityBreadthBonus +
        overrideBoost;
      const matchScore = Math.min(100, Math.round(rawScore));

      return {
        agent,
        capabilityScore,
        profileScore,
        availabilityScore,
        overrideBoost,
        matchScore,
        rawScore,
        relevanceScore,
        capabilityHits,
        exactCapabilityHits,
        profileHits,
        matchedCapabilities,
      };
    })
    .sort(
      (a, b) =>
        b.rawScore - a.rawScore ||
        b.exactCapabilityHits.length - a.exactCapabilityHits.length ||
        b.availabilityScore - a.availabilityScore ||
        a.agent.name.localeCompare(b.agent.name),
    );
}

export function meetsCapabilityFit(result: Pick<CapabilityScoreResult, 'capabilityHits' | 'profileHits' | 'relevanceScore' | 'overrideBoost'>): boolean {
  if (result.overrideBoost > 0) return true;
  if (result.capabilityHits.length > 0 && result.relevanceScore >= MIN_CAPABILITY_FIT_THRESHOLD) return true;
  if (result.profileHits.length >= 2 && result.relevanceScore >= MIN_CAPABILITY_FIT_THRESHOLD) return true;
  return false;
}

export function routeTaskLocally<T extends CapabilityScoringAgent>(
  prompt: string,
  priority: string,
  agents: T[],
  overrideHints: OverrideHint[] = [],
): LocalRoutingRecommendation {
  const eligible = agents.filter((agent) => agent.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;
  const ranked = scoreAgentsByCapability(prompt, candidates, priority, overrideHints);

  const best = ranked[0];
  const matchedSkills = best.matchedCapabilities.length > 0
    ? best.matchedCapabilities.slice(0, 3)
    : best.capabilityHits.slice(0, 3);
  const activeCount = Math.max(0, Number(best.agent.activeTaskCount) || 0);
  const maxConcurrent = Math.max(1, Number(best.agent.maxConcurrentTasks) || 4);
  const learnedNote = best.overrideBoost > 0 ? ' (boosted by your past routing preferences)' : '';
  const rationale = matchedSkills.length
    ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${activeCount}/${maxConcurrent} active tasks)${learnedNote}.`
    : `${best.agent.name} is the best available fit based on its role and current workload${learnedNote}.`;
  const alternatives = ranked.slice(1, 3).map(
    (candidate): LocalRoutingAlternative => {
      const candidateSkills = candidate.matchedCapabilities.length > 0
        ? candidate.matchedCapabilities.slice(0, 2)
        : candidate.capabilityHits.slice(0, 2);
      const candidateActive = Math.max(0, Number(candidate.agent.activeTaskCount) || 0);
      const candidateMax = Math.max(1, Number(candidate.agent.maxConcurrentTasks) || 4);
      return {
        agentId: candidate.agent.id,
        matchScore: candidate.matchScore,
        tradeoffNote: candidateSkills.length
          ? `Also matches ${candidateSkills.join(', ')}.`
          : `${candidate.agent.availability} with ${candidateActive}/${candidateMax} active tasks.`,
      };
    },
  );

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
