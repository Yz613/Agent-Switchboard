import { ONE_CLICK_CONNECTORS, buildLaunchUrl } from './agentConnectors';
import {
  meetsCapabilityFit,
  scoreAgentsByCapability,
  type CapabilityScoreResult,
  type OverrideHint,
} from './capabilityScoring';
import type { McpTool } from './mcpProxy';
import { ROUTING_GUIDANCE } from './routingGuidance';
import type { AgentConnectionType, TaskPriority } from '../types';

export type SubtaskKind = 'jobs' | 'news' | 'purchase' | 'message' | 'writing' | 'general';
export type Domain = 'jobs' | 'news' | 'purchase' | 'errand' | 'writing' | 'research' | 'general';
export type ApprovalReason = 'spend' | 'message' | 'contact';

export { ROUTING_GUIDANCE };

export interface RouterAgent {
  id: string;
  name: string;
  tagline?: string;
  description: string;
  capabilities: string[];
  connectionType: AgentConnectionType;
  endpointUrl: string;
  availability: 'available' | 'busy' | 'offline';
  activeTaskCount?: number;
  maxConcurrentTasks?: number;
  domains: Domain[];
  authRequired: boolean;
  preference: Partial<Record<SubtaskKind, number>>;
  matchNames: string[];
}

export interface PlanInput {
  label: string;
  value: string;
}

export interface ConnectorRecommendation {
  presetId: string;
  name: string;
  providerLabel: string;
  connectionType: AgentConnectionType;
  matchedCapabilities: string[];
  score: number;
}

export interface AgentChoice {
  agentId: string;
  agentName: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  authRequired: boolean;
  score: number;
  rationale: string;
  mode: 'mcp' | 'webhook' | 'local' | 'launch' | 'unassigned';
  launchUrl: string | null;
  matchedCapabilities?: string[];
  recommendedConnectors?: ConnectorRecommendation[];
  agentTagline?: string;
  agentDescription?: string;
  agentCapabilities?: string[];
  agentMaxConcurrentTasks?: number;
}

export interface BuildPlanOptions {
  overrideHints?: OverrideHint[];
}

export interface PlannedSubtask {
  title: string;
  instruction: string;
  kind: SubtaskKind;
  inputs: PlanInput[];
  successCondition: string;
  dependsOnPrevious: boolean;
  requiresApproval: boolean;
  approvalReason: ApprovalReason | null;
  isMonitor: boolean;
  cap: number | null;
  assignment: AgentChoice;
  alternatives: Array<Pick<AgentChoice, 'agentName' | 'connectionType' | 'score'>>;
}

export interface RoutePlan {
  prompt: string;
  priority: TaskPriority;
  needsConfirm: boolean;
  confirmReasons: string[];
  subtasks: PlannedSubtask[];
}

export interface FeedItem {
  id: string;
  title: string;
  url?: string;
}

export interface SpendApproval {
  item: string;
  total: number | null;
  address: string;
  cap: number | null;
  confirmedTotal: number | null;
}

export type SpendDecision =
  | { ok: true }
  | { ok: false; code: 'missing' | 'over_cap'; message: string };

const CATALOG: RouterAgent[] = [
  {
    id: 'catalog-muse',
    name: 'Muse',
    description: ROUTING_GUIDANCE.muse,
    capabilities: ['Drafting', 'Writing', 'Research Summaries', 'Advice'],
    connectionType: 'web_launch',
    endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
    availability: 'available',
    domains: ['writing', 'research'],
    authRequired: false,
    preference: { writing: 25, general: 5 },
    matchNames: ['muse'],
  },
  {
    id: 'catalog-grokbot',
    name: 'Grokbot',
    description: ROUTING_GUIDANCE.grokbot,
    capabilities: ['Fast Answers', 'Brainstorming', 'Second Opinion'],
    connectionType: 'web_launch',
    endpointUrl: 'https://grok.com/?q={{prompt}}',
    availability: 'available',
    domains: ['research', 'general'],
    authRequired: false,
    preference: { general: 20, writing: 5 },
    matchNames: ['grokbot', 'grok'],
  },
  {
    id: 'catalog-fo',
    name: 'Fo',
    description: ROUTING_GUIDANCE.fo,
    capabilities: ['Purchases', 'Bookings', 'Phone Calls', 'Email Errands'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.api.wajo.ai/fo',
    availability: 'available',
    domains: ['purchase', 'errand'],
    authRequired: true,
    preference: { purchase: 30, message: 30 },
    matchNames: ['fo', 'fo by wajo', 'wajo'],
  },
  {
    id: 'catalog-himalayas',
    name: 'Himalayas',
    description: ROUTING_GUIDANCE.jobs,
    capabilities: ['Job Search', 'Remote Roles', 'Listing Rank'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.himalayas.app/mcp',
    availability: 'available',
    domains: ['jobs'],
    authRequired: false,
    preference: { jobs: 20 },
    matchNames: ['himalayas'],
  },
  {
    id: 'catalog-rss',
    name: 'RSS News',
    description: ROUTING_GUIDANCE.news,
    capabilities: ['News Search', 'RSS Feeds', 'News Summary'],
    connectionType: 'mcp',
    endpointUrl: 'https://rssfeedmcp.dev/mcp',
    availability: 'available',
    domains: ['news'],
    authRequired: false,
    preference: { news: 20 },
    matchNames: ['rss news', 'rss feed', 'rss'],
  },
  {
    id: 'catalog-zinc',
    name: 'Zinc',
    description: ROUTING_GUIDANCE.purchase,
    capabilities: ['Amazon Orders', 'Price Cap', 'Order Tracking'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.zinc.com/mcp',
    availability: 'available',
    domains: ['purchase'],
    authRequired: false,
    preference: { purchase: 5 },
    matchNames: ['zinc'],
  },
];

const KIND_DOMAIN: Record<SubtaskKind, Domain> = {
  jobs: 'jobs',
  news: 'news',
  purchase: 'purchase',
  message: 'errand',
  writing: 'writing',
  general: 'general',
};

export function catalogAgents(): RouterAgent[] {
  return CATALOG.map((agent) => ({ ...agent, preference: { ...agent.preference }, matchNames: [...agent.matchNames] }));
}

export function rosterForRouting(
  agents: Array<{
    id: string;
    name: string;
    tagline?: string;
    description: string;
    capabilities: string[];
    connectionType?: AgentConnectionType;
    endpointUrl: string;
    availability: 'available' | 'busy' | 'offline';
    activeTaskCount?: number;
    maxConcurrentTasks?: number;
  }>,
  activeTaskCountByAgent?: Record<string, number>,
): RouterAgent[] {
  const roster: RouterAgent[] = [];
  for (const agent of agents) {
    const catalog = CATALOG.find((entry) => entry.matchNames.includes(agent.name.trim().toLowerCase()));
    const activeTaskCount = agent.activeTaskCount ?? activeTaskCountByAgent?.[agent.id] ?? 0;
    roster.push(enrichAgent({ ...agent, activeTaskCount }, catalog));
  }
  return roster;
}

export function buildPlan(
  prompt: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  options: BuildPlanOptions = {},
): RoutePlan {
  const cleaned = prompt.replace(/\s+/g, ' ').trim();
  const clauses = splitClauses(cleaned);
  const cap = extractCap(cleaned);
  const address = extractAddress(cleaned);
  const deadline = extractDeadline(cleaned);
  const location = extractLocation(cleaned);
  const overrideHints = options.overrideHints ?? [];

  const drafted = clauses.map((clause) => {
    const kind = detectKind(clause.text);
    const isMonitor = kind === 'news' && /\b(monitor|watch|alert|keep me posted|track)\b/i.test(clause.text);
    const approvalReason = approvalFor(kind, clause.text);
    const topic = extractTopic(clause.text);
    const item = kind === 'purchase' ? extractItem(clause.text) : '';
    const inputs = inputsFor(kind, { topic, item, location, deadline, cap, address, instruction: clause.text });
    const scored = scoreAgents(kind, clause.text, agents, priority, overrideHints);
    const assignment = chooseAgent(kind, clause.text, scored, agents);
    return {
      title: toTitle(clause.text),
      instruction: clause.text,
      kind,
      inputs,
      successCondition: successFor(kind, isMonitor),
      dependsOnPrevious: clause.dependsOnPrevious,
      requiresApproval: approvalReason != null,
      approvalReason,
      isMonitor,
      cap: kind === 'purchase' ? cap : null,
      assignment,
      alternatives: scored
        .filter((entry) => entry.agent.id !== assignment.agentId)
        .slice(0, 2)
        .map((entry) => ({
          agentName: entry.agent.name,
          connectionType: entry.agent.connectionType,
          score: entry.score,
        })),
    } satisfies PlannedSubtask;
  });

  const confirmReasons: string[] = [];
  if (drafted.some((subtask) => subtask.approvalReason === 'spend')) {
    confirmReasons.push('A subtask spends money and will pause for the item, total, and address.');
  }
  if (drafted.some((subtask) => subtask.approvalReason === 'message' || subtask.approvalReason === 'contact')) {
    confirmReasons.push('A subtask contacts someone and will pause before it sends anything.');
  }
  if (drafted.some((subtask) => subtask.isMonitor)) {
    confirmReasons.push('A subtask starts a recurring monitor.');
  }

  return {
    prompt: cleaned,
    priority,
    needsConfirm: confirmReasons.length > 0,
    confirmReasons,
    subtasks: drafted.length > 0 ? drafted : [fallbackSubtask(cleaned, agents, priority, overrideHints)],
  };
}

export function decideSpendApproval(input: SpendApproval): SpendDecision {
  const item = input.item.trim();
  const address = input.address.trim();
  const total = input.total == null ? null : roundMoney(input.total);
  const cap = input.cap == null ? null : roundMoney(input.cap);
  const confirmed = input.confirmedTotal == null ? null : roundMoney(input.confirmedTotal);

  if (!item || total == null || Number.isNaN(total) || !address) {
    return {
      ok: false,
      code: 'missing',
      message: 'Approval needs the exact item, the total price, and the delivery address.',
    };
  }
  if (cap != null && total > cap && confirmed !== total) {
    return {
      ok: false,
      code: 'over_cap',
      message: `This total is above the $${formatMoney(cap)} cap. Confirm the new total of $${formatMoney(total)} before the order can proceed.`,
    };
  }
  return { ok: true };
}

export function diffFeed(seenIds: string[], items: FeedItem[]): {
  fresh: FeedItem[];
  seenIds: string[];
  newCount: number;
} {
  const seen = new Set(seenIds);
  const fresh: FeedItem[] = [];
  const next = [...seenIds];
  for (const item of items) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    next.push(item.id);
    fresh.push(item);
  }
  return { fresh, seenIds: next.slice(-500), newCount: fresh.length };
}

export function extractFeedItems(text: string): FeedItem[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed = parseJsonItems(trimmed);
  if (parsed.length > 0) return parsed;

  const lines = trimmed.split(/\n+/).map((line) => line.replace(/^[-*\d.)\s]+/, '').trim()).filter(Boolean);
  const items: FeedItem[] = [];
  for (const line of lines) {
    const url = line.match(/https:\/\/[^\s<>"')\]]+/)?.[0]?.replace(/[.,]+$/, '');
    const title = line.replace(/https:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
    const previous = items[items.length - 1];
    if (!title && url && previous && !previous.url) {
      previous.url = url;
      previous.id = url;
      continue;
    }
    if (!title && !url) continue;
    items.push({ id: url || stableId(title), title: title || url || 'Update', url });
  }
  if (items.length > 0) return dedupeItems(items);
  return [{ id: stableId(trimmed), title: trimmed.slice(0, 180) }];
}

export function pickTool(tools: McpTool[], kind: SubtaskKind): McpTool | null {
  if (tools.length === 0) return null;
  const patterns: Record<SubtaskKind, RegExp> = {
    jobs: /job|role|career|search|find|list/i,
    news: /news|rss|feed|headline|search/i,
    purchase: /order|buy|purchase|checkout|product|errand|shop/i,
    message: /email|message|send|call|book|errand/i,
    writing: /writ|draft|chat|complete/i,
    general: /search|query|ask|tool/i,
  };
  const pattern = patterns[kind];
  const ranked = [...tools].sort((a, b) => toolRank(b, pattern) - toolRank(a, pattern) || a.name.localeCompare(b.name));
  return ranked[0] ?? null;
}

export function buildToolArguments(
  instruction: string,
  kind: SubtaskKind,
  inputs: PlanInput[],
  schema?: McpTool['inputSchema'],
): Record<string, unknown> {
  const query = inputs.find((input) => /query|topic|item|request/i.test(input.label))?.value || instruction;
  const properties = schema?.properties ?? {};
  const keys = Object.keys(properties);
  if (keys.length === 0) return { query: query.slice(0, 1000) };

  const args: Record<string, unknown> = {};
  const write = (names: string[], value: string | number | null) => {
    if (value == null || value === '') return;
    const key = keys.find((candidate) => names.includes(candidate.toLowerCase()));
    if (key) args[key] = value;
  };
  write(['query', 'q', 'search', 'keywords', 'keyword', 'topic', 'prompt', 'text', 'request', 'question', 'message', 'input'], query.slice(0, 1000));
  const location = inputs.find((input) => input.label === 'Location')?.value;
  const cap = inputs.find((input) => input.label === 'Price cap')?.value;
  write(['location', 'city', 'where'], location || null);
  if (kind === 'purchase' && cap) {
    const amount = Number(cap.replace(/[^0-9.]/g, ''));
    if (!Number.isNaN(amount)) write(['max_price', 'budget', 'price_cap', 'cap'], amount);
  }
  if (Object.keys(args).length === 0) {
    const first = keys.find((key) => !properties[key]?.type || properties[key]?.type === 'string') ?? keys[0];
    args[first] = query.slice(0, 1000);
  }
  return args;
}

export function formatMoney(amount: number): string {
  return roundMoney(amount).toFixed(2).replace(/\.00$/, '');
}

function enrichAgent(
  agent: {
    id: string;
    name: string;
    tagline?: string;
    description: string;
    capabilities: string[];
    connectionType?: AgentConnectionType;
    endpointUrl: string;
    availability: 'available' | 'busy' | 'offline';
    activeTaskCount?: number;
    maxConcurrentTasks?: number;
  },
  catalog: RouterAgent | undefined,
): RouterAgent {
  const endpointUrl = agent.endpointUrl.trim() || catalog?.endpointUrl || '';
  const connectionType = endpointUrl
    ? agent.connectionType && agent.connectionType !== 'none'
      ? agent.connectionType
      : catalog?.connectionType || 'web_launch'
    : 'none';
  return {
    id: agent.id,
    name: agent.name,
    tagline: agent.tagline || catalog?.tagline || '',
    description: agent.description || catalog?.description || '',
    capabilities: agent.capabilities,
    connectionType,
    endpointUrl,
    availability: agent.availability,
    activeTaskCount: agent.activeTaskCount ?? 0,
    maxConcurrentTasks: agent.maxConcurrentTasks ?? 4,
    domains: catalog?.domains || inferDomains(`${agent.name} ${agent.tagline || ''} ${agent.description} ${agent.capabilities.join(' ')}`),
    authRequired: catalog?.authRequired || false,
    preference: catalog?.preference || {},
    matchNames: catalog?.matchNames || [agent.name.trim().toLowerCase()],
  };
}

function inferDomains(text: string): Domain[] {
  const domains: Domain[] = [];
  if (/job|hiring|resume|career/.test(text.toLowerCase())) domains.push('jobs');
  if (/news|rss|headline/.test(text.toLowerCase())) domains.push('news');
  if (/purchase|order|amazon|buy|shopping/.test(text.toLowerCase())) domains.push('purchase');
  if (/errand|booking|phone call|email on/.test(text.toLowerCase())) domains.push('errand');
  if (/writ|draft|copy|editorial/.test(text.toLowerCase())) domains.push('writing');
  if (/research|brief|brainstorm/.test(text.toLowerCase())) domains.push('research');
  return domains.length > 0 ? domains : ['general'];
}

interface Clause {
  text: string;
  dependsOnPrevious: boolean;
}

function splitClauses(prompt: string): Clause[] {
  const chunks = prompt
    .split(/\n+|;\s*/)
    .flatMap((line) => splitLine(line))
    .filter((clause) => clause.text.length > 0);

  const merged: Clause[] = [];
  for (const clause of chunks) {
    const words = clause.text.split(/\s+/);
    const previous = merged[merged.length - 1];
    if (previous && words.length <= 2 && !clause.dependsOnPrevious && !hasTaskVerb(clause.text)) {
      previous.text = `${previous.text} and ${clause.text}`;
      continue;
    }
    merged.push({ ...clause });
  }
  if (merged.length >= 2 && merged[0].text.split(/\s+/).length <= 2 && !hasTaskVerb(merged[0].text)) {
    merged[1] = { ...merged[1], text: `${merged[0].text} and ${merged[1].text}` };
    merged.shift();
  }
  return merged;
}

function splitLine(line: string): Clause[] {
  const bits = line.split(/(\s*,\s*and\s+|\s*,\s+|\s+\band\b\s+|\s+\bthen\b\s+)/i).map((bit) => bit.trim()).filter(Boolean);
  const clauses: Clause[] = [];
  let depends = false;
  for (const bit of bits) {
    if (/^(?:,\s*and|,|\band\b|\bthen\b)$/i.test(bit.replace(/\s+/g, ' ').trim()) || /^,\s*and$/i.test(bit) || bit === ',' || /^and$/i.test(bit) || /^then$/i.test(bit)) {
      depends = /^then$/i.test(bit);
      continue;
    }
    if (/^,\s*and\b/i.test(bit) || /^(?:,|and|then)\b/i.test(bit)) {
      depends = /\bthen\b/i.test(bit);
    }
    const text = bit.replace(/^(?:,\s*and\s+|,\s+|and\s+|then\s+)/i, '').trim();
    if (!text) continue;
    clauses.push({ text, dependsOnPrevious: depends && clauses.length >= 0 });
    depends = false;
  }
  if (clauses.length > 0) clauses[0].dependsOnPrevious = false;
  return clauses;
}

function hasTaskVerb(text: string): boolean {
  return /\b(find|monitor|order|buy|draft|write|search|book|call|email|summarize|get|check|track|watch|purchase|send)\b/i.test(text);
}

function detectKind(text: string): SubtaskKind {
  const lower = text.toLowerCase();
  const isShoppingCheckout =
    /\b(?:proceed to|complete|finish)\s+checkout\b/.test(lower) ||
    /\bcheckout\s+(?:my\s+|the\s+)?(?:cart|basket|order|items?)\b/.test(lower);
  const isOrderPurchase = /\border\b/.test(lower) && !/\bin order to\b/.test(lower);
  if (/\b(buy|purchase)\b/.test(lower) || isOrderPurchase || isShoppingCheckout || /\bon amazon\b/.test(lower)) {
    return 'purchase';
  }
  if (/\b(jobs?|hiring|career|resume|job board)\b/.test(lower)) return 'jobs';
  if (/\b(news|headlines|rss)\b/.test(lower)) return 'news';
  if (/\b(draft|write|cover letter|rewrite)\b/.test(lower)) return 'writing';
  const hasCallVerb = /\bcall\b/.test(lower) && !/\b(?:on-call|api call|tool call|function call|priority call)\b/.test(lower);
  if (hasCallVerb || /\b(phone|text|email|message|contact|book)\b/.test(lower)) return 'message';
  return 'general';
}

function approvalFor(kind: SubtaskKind, text: string): ApprovalReason | null {
  if (kind === 'purchase') return 'spend';
  if (kind !== 'message') return null;
  if (/\b(email|text|message)\b/i.test(text)) return 'message';
  return 'contact';
}

function inputsFor(
  kind: SubtaskKind,
  details: {
    topic: string;
    item: string;
    location: string;
    deadline: string;
    cap: number | null;
    address: string;
    instruction: string;
  },
): PlanInput[] {
  const inputs: PlanInput[] = [];
  if (kind === 'jobs') inputs.push({ label: 'Search', value: details.topic || details.instruction });
  if (kind === 'news') inputs.push({ label: 'Topic', value: details.topic || 'news' });
  if (kind === 'purchase') inputs.push({ label: 'Item', value: details.item || details.instruction });
  if (kind === 'message') inputs.push({ label: 'Request', value: details.instruction });
  if (kind === 'writing' || kind === 'general') inputs.push({ label: 'Request', value: details.instruction });
  if (details.location) inputs.push({ label: 'Location', value: details.location });
  if (details.deadline) inputs.push({ label: 'Deadline', value: details.deadline });
  if (kind === 'purchase' && details.cap != null) inputs.push({ label: 'Price cap', value: `$${formatMoney(details.cap)}` });
  if (kind === 'purchase' && details.address) inputs.push({ label: 'Delivery address', value: details.address });
  if (kind === 'jobs') inputs.push({ label: 'Limit', value: 'Search only. Do not apply or contact employers.' });
  if (kind === 'news') inputs.push({ label: 'Run', value: details.instruction.toLowerCase().includes('monitor') ? 'Recurring monitor' : 'One check' });
  return inputs;
}

function successFor(kind: SubtaskKind, isMonitor: boolean): string {
  if (kind === 'jobs') return 'A ranked list of matching listings is visible here. Nothing is submitted and no employer is contacted.';
  if (kind === 'news' && isMonitor) return 'Each check shows only items that were not already shown. An unchanged feed shows zero new items.';
  if (kind === 'news') return 'A summary of the current coverage is visible on this card.';
  if (kind === 'purchase') return 'The order is placed only after approval of the exact item, total, and address, and the confirmation is visible here.';
  if (kind === 'message') return 'Nothing is sent until the recipient and message are approved, and the outcome is visible here.';
  if (kind === 'writing') return 'The deliverable is text the user will read. Opening the launch link does not mark this done.';
  return 'The result of this subtask is visible on this card.';
}

interface ScoredAgent {
  agent: RouterAgent;
  score: number;
  rawScore: number;
  domainHit: boolean;
  capability: CapabilityScoreResult<RouterAgent>;
}

function scoreAgents(
  kind: SubtaskKind,
  instruction: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  overrideHints: OverrideHint[] = [],
): ScoredAgent[] {
  const domain = KIND_DOMAIN[kind];
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const capabilityRanked = scoreAgentsByCapability(instruction, agents, priority, overrideHints);

  return capabilityRanked
    .map((capability) => {
      const { agent } = capability;
      const domainHit = agent.domains.includes(domain);
      const hasFit = meetsCapabilityFit(capability) || (toolKind && domainHit);
      const preferenceTieBreaker = hasFit
        ? toolKind && agent.connectionType === 'mcp'
          ? (agent.preference[kind] ?? 0)
          : Math.min(6, Math.round((agent.preference[kind] ?? 0) * 0.25))
        : 0;
      const mcpTieBreaker = toolKind && hasFit && agent.connectionType === 'mcp' ? 4 : 0;
      const rawScore = capability.rawScore + preferenceTieBreaker + mcpTieBreaker;
      const score = Math.min(100, Math.round(rawScore));
      return { agent, score, rawScore, domainHit, capability };
    })
    .sort(
      (a, b) =>
        b.rawScore - a.rawScore ||
        b.capability.exactCapabilityHits.length - a.capability.exactCapabilityHits.length ||
        b.capability.availabilityScore - a.capability.availabilityScore ||
        a.agent.name.localeCompare(b.agent.name),
    );
}

function recommendConnectors(instruction: string, connectedAgents: RouterAgent[]): ConnectorRecommendation[] {
  const connectedNames = new Set(
    connectedAgents.flatMap((agent) => [
      agent.id.trim().toLowerCase(),
      agent.name.trim().toLowerCase(),
      ...agent.matchNames.map((name) => name.trim().toLowerCase()),
    ]),
  );

  const unconnectedPresets = ONE_CLICK_CONNECTORS.filter((preset) => {
    if (connectedNames.has(preset.id.toLowerCase())) return false;
    if (connectedNames.has(preset.agent.name.trim().toLowerCase())) return false;
    if (preset.matchNames.some((name) => connectedNames.has(name.trim().toLowerCase()))) return false;
    return true;
  });

  if (unconnectedPresets.length === 0) return [];

  const presetAgents = unconnectedPresets.map((preset) => ({
    id: preset.id,
    name: preset.agent.name,
    tagline: preset.agent.tagline,
    description: preset.agent.description,
    capabilities: preset.agent.capabilities,
    availability: 'available' as const,
    activeTaskCount: 0,
    maxConcurrentTasks: preset.agent.maxConcurrentTasks,
    preset,
  }));

  return scoreAgentsByCapability(instruction, presetAgents, 'medium', [])
    .filter((entry) => meetsCapabilityFit(entry))
    .slice(0, 3)
    .map((entry) => ({
      presetId: entry.agent.preset.id,
      name: entry.agent.preset.agent.name,
      providerLabel: entry.agent.preset.providerLabel,
      connectionType: entry.agent.preset.agent.connectionType,
      matchedCapabilities: entry.matchedCapabilities.slice(0, 3),
      score: entry.matchScore,
    }));
}

function executionModeFor(agent: RouterAgent): 'mcp' | 'webhook' | 'local' | 'launch' {
  if (agent.connectionType === 'mcp') return 'mcp';
  if (agent.connectionType === 'webhook' && agent.endpointUrl.trim()) return 'webhook';
  if (agent.connectionType === 'web_launch' && agent.endpointUrl.trim()) return 'launch';
  return 'local';
}

function chooseAgent(
  kind: SubtaskKind,
  instruction: string,
  scored: ScoredAgent[],
  allAgents: RouterAgent[],
): AgentChoice {
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const eligible = scored.filter((entry) => entry.agent.availability !== 'offline');
  const isToolFit = (entry: ScoredAgent) => entry.domainHit || meetsCapabilityFit(entry.capability);

  if (toolKind) {
    const bestMcp = eligible.find((entry) => entry.agent.connectionType === 'mcp' && isToolFit(entry));
    if (bestMcp) {
      return toChoice(bestMcp, 'mcp', instruction);
    }

    const bestWebhook = eligible.find(
      (entry) =>
        entry.agent.connectionType === 'webhook' &&
        Boolean(entry.agent.endpointUrl.trim()) &&
        meetsCapabilityFit(entry.capability),
    );
    if (bestWebhook) {
      return toChoice(bestWebhook, 'webhook', instruction);
    }

    const launch = eligible.find((entry) => entry.agent.connectionType === 'web_launch' && entry.agent.endpointUrl);
    const recommendedConnectors = recommendConnectors(instruction, allAgents);
    const recommendationSuffix = recommendedConnectors.length
      ? ` Matching connectors: ${recommendedConnectors.map((item) => item.name).join(', ')}.`
      : '';
    return {
      agentId: launch?.agent.id || '',
      agentName: launch?.agent.name || 'No executor',
      connectionType: launch?.agent.connectionType || 'none',
      endpointUrl: launch?.agent.endpointUrl || '',
      authRequired: false,
      score: launch?.score ?? 0,
      rationale: launch
        ? `No MCP executor can run this. ${launch.agent.name} is the closest launch link. Switchboard will not open it unless you choose to.${recommendationSuffix}`
        : `No MCP executor can run this, and there is no launch link to offer.${recommendationSuffix}`,
      mode: 'unassigned',
      launchUrl: launch ? buildLaunchUrl(launch.agent.endpointUrl, instruction) : null,
      matchedCapabilities: [],
      recommendedConnectors,
    };
  }

  const bestFit = eligible.find((entry) => meetsCapabilityFit(entry.capability));
  if (bestFit) {
    return toChoice(bestFit, executionModeFor(bestFit.agent), instruction);
  }

  const recommendedConnectors = recommendConnectors(instruction, allAgents);
  const rationale = recommendedConnectors.length
    ? `Capability gap: no connected agent matches the capabilities needed for this task. Consider connecting ${recommendedConnectors.map((item) => item.name).join(', ')} from One-Click Connectors.`
    : 'Capability gap: no connected agent matches the capabilities needed for this task. Connect a specialist agent or add matching capabilities to an existing agent.';

  return {
    agentId: '',
    agentName: 'No matching agent',
    connectionType: 'none',
    endpointUrl: '',
    authRequired: false,
    score: 0,
    rationale,
    mode: 'unassigned',
    launchUrl: null,
    matchedCapabilities: [],
    recommendedConnectors,
  };
}

function toChoice(
  entry: ScoredAgent,
  mode: 'mcp' | 'webhook' | 'local' | 'launch',
  instruction: string,
): AgentChoice {
  const launchUrl = mode === 'launch' ? buildLaunchUrl(entry.agent.endpointUrl, instruction) : null;
  const matchedCapabilities = entry.capability.matchedCapabilities.slice(0, 4);
  const matchedNote = matchedCapabilities.length > 0
    ? `Matched capabilities: ${matchedCapabilities.join(', ')}. `
    : '';
  const overrideNote = entry.capability.overrideBoost > 0
    ? ' Boosted by your past routing preferences.'
    : '';

  let rationale: string;
  if (mode === 'mcp') {
    rationale = `${matchedNote}${entry.agent.name} is an MCP executor for this work, so Switchboard can run it here and show the result on this page.${overrideNote}`;
  } else if (mode === 'webhook') {
    rationale = `${matchedNote}${entry.agent.name} is a webhook agent, so Switchboard will dispatch the task payload over HTTPS and record the response on this card.${overrideNote}`;
  } else if (mode === 'local') {
    rationale = `${matchedNote}${entry.agent.name} is a local agent, so Switchboard will run it through the server task runner and keep the result on this card.${overrideNote}`;
  } else {
    rationale = `${matchedNote}${entry.agent.name} is a launch link, clearly labeled as opening ${entry.agent.name}. The result does not return to Switchboard, and this is not marked running.${overrideNote}`;
  }

  return {
    agentId: entry.agent.id,
    agentName: entry.agent.name,
    connectionType: entry.agent.connectionType,
    endpointUrl: entry.agent.endpointUrl,
    authRequired: entry.agent.authRequired,
    score: entry.score,
    rationale,
    mode,
    launchUrl,
    matchedCapabilities,
    recommendedConnectors: [],
    agentTagline: entry.agent.tagline,
    agentDescription: entry.agent.description,
    agentCapabilities: entry.agent.capabilities,
    agentMaxConcurrentTasks: entry.agent.maxConcurrentTasks,
  };
}

function fallbackSubtask(
  prompt: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  overrideHints: OverrideHint[] = [],
): PlannedSubtask {
  const kind = detectKind(prompt);
  const scored = scoreAgents(kind, prompt, agents, priority, overrideHints);
  return {
    title: toTitle(prompt || 'New request'),
    instruction: prompt,
    kind,
    inputs: [{ label: 'Request', value: prompt || 'New request' }],
    successCondition: successFor(kind, false),
    dependsOnPrevious: false,
    requiresApproval: approvalFor(kind, prompt) != null,
    approvalReason: approvalFor(kind, prompt),
    isMonitor: false,
    cap: null,
    assignment: chooseAgent(kind, prompt, scored, agents),
    alternatives: [],
  };
}

function extractCap(text: string): number | null {
  const match = text.match(/(?:under|below|less than|max(?:imum)?|cap|budget)\s*\$?\s*(\d+(?:\.\d{1,2})?)/i)
    || text.match(/\$\s*(\d+(?:\.\d{1,2})?)\s*(?:cap|max|budget)/i);
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? roundMoney(amount) : null;
}

function extractAddress(text: string): string {
  const match = text.match(/(?:deliver(?:y)?(?:\s+address)?|ship)\s+to\s+([^.;]+)/i);
  return match?.[1]?.trim() || '';
}

function extractDeadline(text: string): string {
  const match = text.match(/\b(?:by|before|due)\s+([A-Za-z0-9][^,.;]{1,40})/i);
  return match?.[1]?.trim() || '';
}

function extractLocation(text: string): string {
  if (/\bremote\b/i.test(text)) return 'Remote';
  const match = text.match(/\b(?:in|near)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
  return match?.[1]?.trim() || '';
}

function extractTopic(text: string): string {
  const about = text.match(/\babout\s+(.+)$/i);
  if (about) return about[1].replace(/[.?!]+$/, '').trim();
  return text.replace(/^(please\s+)?(find me|find|monitor|search for|search|get me)\s+/i, '').trim();
}

function extractItem(text: string): string {
  const match = text.match(/\b(?:order|buy|purchase)\s+(.+?)(?:\s+on\s+amazon|\s+from\s+amazon|\s+for\s+me|$)/i);
  const item = (match?.[1] || text).replace(/^(me|us)\s+/i, '').trim();
  return item.replace(/[.?!]+$/, '');
}

function toTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 'New request';
  const titled = clean.charAt(0).toUpperCase() + clean.slice(1);
  return titled.slice(0, 80);
}

function parseJsonItems(text: string): FeedItem[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return dedupeItems(parsed.map((entry) => {
      if (typeof entry === 'string') return { id: stableId(entry), title: entry };
      if (!entry || typeof entry !== 'object') return null;
      const record = entry as { id?: unknown; title?: unknown; name?: unknown; url?: unknown; link?: unknown };
      const url = typeof record.url === 'string' ? record.url : typeof record.link === 'string' ? record.link : undefined;
      const title = typeof record.title === 'string' ? record.title : typeof record.name === 'string' ? record.name : url || '';
      if (!title) return null;
      const id = typeof record.id === 'string' ? record.id : url || stableId(title);
      return { id, title, url };
    }).filter((item): item is FeedItem => Boolean(item)));
  } catch {
    return [];
  }
}

function dedupeItems(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  const out: FeedItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out.slice(0, 40);
}

function stableId(value: string): string {
  let hash = 0;
  for (const char of value) hash = Math.imul(31, hash) + char.charCodeAt(0) | 0;
  return `h${(hash >>> 0).toString(16)}`;
}

function toolRank(tool: McpTool, pattern: RegExp): number {
  const name = tool.name.toLowerCase();
  let score = pattern.test(`${tool.name} ${tool.description}`) ? 2 : 0;
  if (pattern.test(tool.name)) score += 2;
  if (/search|find|query/.test(name)) score += 3;
  if (/^get_/.test(name) || /^list_/.test(name)) score += 1;
  return score;
}

function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}
