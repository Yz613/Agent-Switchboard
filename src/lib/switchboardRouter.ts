import { buildLaunchUrl, recommendPresetsForSubtask, type PresetRecommendation } from './agentConnectors';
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

export interface OverrideHint {
  prompt: string;
  assignedAgentId: string;
}

export interface RationaleSignals {
  matchedDomain: string | null;
  matchedCapabilities: string[];
  connectionBonus: number;
  availability: RouterAgent['availability'];
  scoreLead: number | null;
  runnerUpName: string | null;
  overrideBoost: number;
}

export interface AgentChoice {
  agentId: string;
  agentName: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  authRequired: boolean;
  score: number;
  rationale: string;
  rationaleSignals: RationaleSignals;
  mode: 'mcp' | 'launch' | 'unassigned' | 'capability_gap';
  launchUrl: string | null;
}

export interface AgentAlternative {
  agentId: string;
  agentName: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  authRequired: boolean;
  mode: 'mcp' | 'launch' | 'unassigned';
  launchUrl: string | null;
  score: number;
  fitSummary: string;
  rationale: string;
  rationaleSignals: RationaleSignals;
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
  recommendedAgentId: string;
  recommendedAgentName: string;
  assignment: AgentChoice;
  alternatives: AgentAlternative[];
  recommendations: PresetRecommendation[];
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
    description: string;
    capabilities: string[];
    connectionType?: AgentConnectionType;
    endpointUrl: string;
    availability: 'available' | 'busy' | 'offline';
    activeTaskCount?: number;
    maxConcurrentTasks?: number;
  }>,
): RouterAgent[] {
  return agents.map((agent) => {
    const catalog = CATALOG.find((entry) => entry.matchNames.includes(agent.name.trim().toLowerCase()));
    return enrichAgent(agent, catalog);
  });
}

export function buildPlan(
  prompt: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  overrideHints: OverrideHint[] = [],
): RoutePlan {
  const cleaned = prompt.replace(/\s+/g, ' ').trim();
  const clauses = splitClauses(prompt);
  const cap = extractCap(cleaned);
  const address = extractAddress(cleaned);
  const deadline = extractDeadline(cleaned);
  const location = extractLocation(cleaned);

  const drafted = clauses.map((clause) => {
    const kind = detectKind(clause.text);
    const isMonitor = kind === 'news' && /\b(monitor|watch|alert|keep me posted|track)\b/i.test(clause.text);
    const approvalReason = approvalFor(kind, clause.text);
    const topic = extractTopic(clause.text);
    const item = kind === 'purchase' ? extractItem(clause.text) : '';
    const inputs = inputsFor(kind, { topic, item, location, deadline, cap, address, instruction: clause.text });
    const scored = scoreAgents(kind, clause.text, agents, overrideHints);
    const assignment = chooseAgent(kind, clause.text, scored);
    const alternatives = buildAlternatives(scored, assignment.agentId, clause.text);
    const recommendations =
      assignment.mode === 'capability_gap'
        ? recommendPresetsForSubtask(kind, clause.text, agents)
        : [];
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
      recommendedAgentId: assignment.agentId,
      recommendedAgentName: assignment.agentName,
      assignment,
      alternatives,
      recommendations,
    } satisfies PlannedSubtask;
  });

  const subtasks = drafted.length > 0 ? drafted : [fallbackSubtask(cleaned, agents, overrideHints)];

  const confirmReasons: string[] = [];
  const gapCount = subtasks.filter((subtask) => subtask.assignment.mode === 'capability_gap').length;
  if (gapCount > 0) {
    confirmReasons.push(
      gapCount === 1
        ? '1 subtask has a capability gap. Connect a recommended agent below or run covered subtasks only.'
        : `${gapCount} subtasks have capability gaps. Connect a recommended agent below or run covered subtasks only.`,
    );
  }
  if (subtasks.some((subtask) => subtask.approvalReason === 'spend')) {
    confirmReasons.push('A subtask spends money and will pause for the item, total, and address.');
  }
  if (subtasks.some((subtask) => subtask.approvalReason === 'message' || subtask.approvalReason === 'contact')) {
    confirmReasons.push('A subtask contacts someone and will pause before it sends anything.');
  }
  if (subtasks.some((subtask) => subtask.isMonitor)) {
    confirmReasons.push('A subtask starts a recurring monitor.');
  }

  return {
    prompt: cleaned,
    priority,
    needsConfirm: confirmReasons.length > 0,
    confirmReasons,
    subtasks,
  };
}

export function swapPlannedSubtaskAgent(
  subtask: PlannedSubtask,
  alternative: AgentAlternative,
): PlannedSubtask {
  if (alternative.agentId === subtask.assignment.agentId) return subtask;
  const previousMode: AgentAlternative['mode'] =
    subtask.assignment.mode === 'capability_gap' ? 'unassigned' : subtask.assignment.mode;
  const previousAsAlt: AgentAlternative = {
    agentId: subtask.assignment.agentId,
    agentName: subtask.assignment.agentName,
    connectionType: subtask.assignment.connectionType,
    endpointUrl: subtask.assignment.endpointUrl,
    authRequired: subtask.assignment.authRequired,
    mode: previousMode,
    launchUrl: subtask.assignment.launchUrl,
    score: subtask.assignment.score,
    fitSummary: summarizeSignals(subtask.assignment.rationaleSignals, previousMode),
    rationale: subtask.assignment.rationale,
    rationaleSignals: subtask.assignment.rationaleSignals,
  };
  const nextAlternatives = [
    ...(subtask.assignment.agentId ? [previousAsAlt] : []),
    ...subtask.alternatives.filter((entry) => entry.agentId !== alternative.agentId),
  ].sort((a, b) => b.score - a.score || a.agentName.localeCompare(b.agentName));

  return {
    ...subtask,
    assignment: {
      agentId: alternative.agentId,
      agentName: alternative.agentName,
      connectionType: alternative.connectionType,
      endpointUrl: alternative.endpointUrl,
      authRequired: alternative.authRequired,
      score: alternative.score,
      rationale: alternative.rationale,
      rationaleSignals: alternative.rationaleSignals,
      mode: alternative.mode,
      launchUrl: alternative.launchUrl,
    },
    alternatives: nextAlternatives,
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

export function sanitizeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function extractFeedItems(text: string): FeedItem[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed = parseJsonItems(trimmed);
  if (parsed !== null) return parsed;

  const lines = trimmed.split(/\n+/).map((line) => line.replace(/^[-*\d.)\s]+/, '').trim()).filter(Boolean);
  const items: FeedItem[] = [];
  for (const line of lines) {
    const rawUrl = line.match(/https:\/\/[^\s<>"')\]]+/)?.[0]?.replace(/[.,]+$/, '');
    const url = sanitizeHttpsUrl(rawUrl);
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
    description: agent.description || catalog?.description || '',
    capabilities: agent.capabilities,
    connectionType,
    endpointUrl,
    availability: agent.availability,
    activeTaskCount: agent.activeTaskCount,
    maxConcurrentTasks: agent.maxConcurrentTasks,
    domains: catalog?.domains || inferDomains(`${agent.name} ${agent.description} ${agent.capabilities.join(' ')}`),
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

type ClauseJoiner = 'start' | 'break' | 'then' | 'comma_and' | 'comma' | 'and';

interface Clause {
  text: string;
  dependsOnPrevious: boolean;
  joinedBy: ClauseJoiner;
  separator: string;
}

const VERB_LEAD =
  '(?:^|\\b(?:please|pls|kindly|can you|could you|would you|will you|help me(?: to)?|(?:i\\s+)?need to|(?:i\\s+)?want to|(?:i\'d\\s+|would\\s+)?like to|remember to|make sure to|go ahead and|also|just|quickly|then|and)\\s+)';

const ORDER_VERB_RE = new RegExp(
  `${VERB_LEAD}order\\s+(?!(?:of|to|by)\\b)\\S`,
  'i',
);
const ORDER_OBJECT_RE = /\border\s+(?:me|us|a|an|some|\d+)\s+\S/i;
const PLACE_ORDER_RE = /\bplace\s+(?:an?\s+|the\s+)?order\b/i;
const CHECKOUT_VERB_RE = new RegExp(
  `${VERB_LEAD}check\\s?out\\s+(?:my|the|this|our)\\s+(?:cart|bag|basket|order|items?)\\b`,
  'i',
);
const COMPLETE_CHECKOUT_RE = /\b(?:complete|finish|proceed\s+to|go\s+to|submit)\s+(?:the\s+)?checkout\b/i;

const BOOK_NON_VERB_OBJECT =
  '(?:summary|summaries|review|reviews|report|reports|club|clubs|title|titles|author|authors|chapter|chapters|list|lists|recommendation|recommendations|notes|excerpt|series|cover|store|shop|shelf|shelves|mark|marks|about|on|by|is|was)';
const BOOK_VERB_RE = new RegExp(
  `${VERB_LEAD}book\\s+(?!${BOOK_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);

const CALL_NON_VERB_OBJECT =
  '(?:stack|site|graph|tree|chain|out|for|off|it|this|that|center|centre|volume|metrics?|logs?)';
const CALL_VERB_RE = new RegExp(
  `${VERB_LEAD}call\\s+(?!${CALL_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);
const GIVE_CALL_RE = /\bgive\s+(?:the\s+)?[a-z]+\s+a\s+(?:phone\s+)?call\b/i;
const MAKE_PHONE_CALL_RE = /\b(?:make|place)\s+a\s+phone\s+call\b/i;
const PHONE_VERB_RE = new RegExp(
  `${VERB_LEAD}phone\\s+(?!(?:number|numbers|screen|book|field|input|call\\s+log)\\b)\\S`,
  'i',
);

const TEXT_NON_VERB_OBJECT =
  '(?:file|files|editor|search|field|fields|box|input|area|parsing|processing|format|formatting|extraction|classification|generation|wrap|color|size|align|content|block|node|string|value|data|only|mode|column|encoding|snippet|corpus|document|from|in|to\\s+(?:speech|html|json))';
const TEXT_VERB_RE = new RegExp(
  `${VERB_LEAD}text\\s+(?!${TEXT_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);
const SEND_TEXT_RE = /\bsend\s+(?:(?:[a-z]+\s+)?a\s+)?text(?:\s+message)?\b/i;

const EMAIL_NON_VERB_OBJECT =
  '(?:address|addresses|template|templates|validation|validator|format|parser|header|headers|bounce|bounces|deliverability|client|server|domain|field|input|confirmation|confirmations)';
const EMAIL_VERB_RE = new RegExp(
  `${VERB_LEAD}email\\s+(?!${EMAIL_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);
const SEND_EMAIL_RE = /\bsend\s+(?:(?:[a-z]+\s+)?an?\s+)?email\b/i;

const MESSAGE_NON_VERB_OBJECT =
  '(?:queue|queues|broker|bus|format|schema|payload|header|body|type|id|log|logs)';
const MESSAGE_VERB_RE = new RegExp(
  `${VERB_LEAD}message\\s+(?!${MESSAGE_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);
const SEND_MESSAGE_RE = /\bsend\s+(?:(?:[a-z]+\s+)?a\s+)?message\b/i;

const CONTACT_NON_VERB_OBJECT =
  '(?:form|page|info|information|list|details|card|email|number|us\\s+page)';
const CONTACT_VERB_RE = new RegExp(
  `${VERB_LEAD}contact\\s+(?!${CONTACT_NON_VERB_OBJECT}\\b)\\S`,
  'i',
);
const REACH_OUT_RE = /\breach\s+out\s+to\b/i;

const LEADING_PREFIX =
  '^(?:(?:please|pls|kindly|can you|could you|would you|will you|help me(?: to)?|also|just|quickly)\\s+)?';

const LEADING_TASK_VERB_PATTERNS: RegExp[] = [
  new RegExp(
    `${LEADING_PREFIX}(?:find|monitor|buy|purchase|reorder|draft|write|rewrite|search|summarize|get|check|track|watch|send)\\b`,
    'i',
  ),
  new RegExp(`${LEADING_PREFIX}order\\s+(?!(?:of|to|by)\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}place\\s+(?:an?\\s+|the\\s+)?order\\b`, 'i'),
  new RegExp(`${LEADING_PREFIX}check\\s?out\\s+(?:my|the|this|our)\\s+(?:cart|bag|basket|order|items?)\\b`, 'i'),
  new RegExp(`${LEADING_PREFIX}(?:complete|finish|proceed\\s+to|go\\s+to|submit)\\s+(?:the\\s+)?checkout\\b`, 'i'),
  new RegExp(`${LEADING_PREFIX}book\\s+(?!${BOOK_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}call\\s+(?!${CALL_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}phone\\s+(?!(?:number|numbers|screen|book|field|input|call\\s+log)\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}text\\s+(?!${TEXT_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}email\\s+(?!${EMAIL_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}message\\s+(?!${MESSAGE_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}contact\\s+(?!${CONTACT_NON_VERB_OBJECT}\\b)\\S`, 'i'),
  new RegExp(`${LEADING_PREFIX}reach\\s+out\\s+to\\b`, 'i'),
];

function splitClauses(prompt: string): Clause[] {
  const chunks = prompt
    .split(/\n+|;\s*/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .flatMap((line, lineIndex) => {
      const lineClauses = splitLine(line);
      if (lineIndex > 0 && lineClauses.length > 0) {
        lineClauses[0].joinedBy = 'break';
        lineClauses[0].separator = '';
      }
      return lineClauses;
    })
    .filter((clause) => clause.text.length > 0);

  const merged: Clause[] = [];
  for (const clause of chunks) {
    const previous = merged[merged.length - 1];
    if (
      previous &&
      !clause.dependsOnPrevious &&
      clause.joinedBy === 'and' &&
      detectKind(previous.text) === 'general' &&
      detectKind(clause.text) === 'general'
    ) {
      previous.text = `${previous.text}${clause.separator || ' and '}${clause.text}`;
      continue;
    }
    merged.push({ ...clause });
  }
  if (
    merged.length >= 2 &&
    merged[0].text.split(/\s+/).length <= 2 &&
    !hasTaskVerb(merged[0].text) &&
    !merged[1].dependsOnPrevious &&
    merged[1].joinedBy !== 'break'
  ) {
    merged[1] = {
      ...merged[1],
      text: `${merged[0].text}${merged[1].separator || ', '}${merged[1].text}`,
      joinedBy: merged[0].joinedBy,
      separator: merged[0].separator,
    };
    merged.shift();
  }
  return merged;
}

function splitLine(line: string): Clause[] {
  const delimiterRe = /(\s*(?:,\s*)?(?:\band\s+)?\bthen\b\s+|\s*,\s*\band\b\s+|\s*,\s+|\s+\band\b\s+)/i;
  const parts = line.split(delimiterRe);
  const clauses: Clause[] = [];
  let pendingDelimiter: string | null = null;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (i % 2 === 1) {
      pendingDelimiter = part;
      continue;
    }
    const text = part.replace(/\s+/g, ' ').trim();
    if (!text) continue;

    if (clauses.length === 0) {
      clauses.push({ text, dependsOnPrevious: false, joinedBy: 'start', separator: '' });
      pendingDelimiter = null;
      continue;
    }

    const { joinedBy, separator, isThen } = classifyDelimiter(pendingDelimiter);
    pendingDelimiter = null;

    if (isThen) {
      clauses.push({ text, dependsOnPrevious: true, joinedBy: 'then', separator });
      continue;
    }

    if (startsWithTaskVerb(text)) {
      clauses.push({ text, dependsOnPrevious: false, joinedBy, separator });
      continue;
    }

    clauses[clauses.length - 1].text = `${clauses[clauses.length - 1].text}${separator}${text}`;
  }

  return clauses;
}

function classifyDelimiter(raw: string | null): { joinedBy: ClauseJoiner; separator: string; isThen: boolean } {
  const normalized = (raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/\bthen\b/.test(normalized)) {
    return { joinedBy: 'then', separator: ' then ', isThen: true };
  }
  if (/^,\s*and$/.test(normalized)) {
    return { joinedBy: 'comma_and', separator: ', and ', isThen: false };
  }
  if (normalized === ',') {
    return { joinedBy: 'comma', separator: ', ', isThen: false };
  }
  return { joinedBy: 'and', separator: ' and ', isThen: false };
}

function startsWithTaskVerb(text: string): boolean {
  const trimmed = text.trim();
  return LEADING_TASK_VERB_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function hasTaskVerb(text: string): boolean {
  return (
    /\b(find|monitor|buy|purchase|reorder|draft|write|rewrite|search|summarize|get|check|track|watch|send)\b/i.test(text) ||
    isPurchaseIntent(text) ||
    isMessageIntent(text)
  );
}

function isPurchaseIntent(text: string): boolean {
  return (
    /\b(buy|purchase|reorder)\b/i.test(text) ||
    /\b(?:on|from)\s+amazon\b/i.test(text) ||
    ORDER_VERB_RE.test(text) ||
    ORDER_OBJECT_RE.test(text) ||
    PLACE_ORDER_RE.test(text) ||
    CHECKOUT_VERB_RE.test(text) ||
    COMPLETE_CHECKOUT_RE.test(text)
  );
}

function isDirectMessageIntent(text: string): boolean {
  return (
    TEXT_VERB_RE.test(text) ||
    SEND_TEXT_RE.test(text) ||
    EMAIL_VERB_RE.test(text) ||
    SEND_EMAIL_RE.test(text) ||
    MESSAGE_VERB_RE.test(text) ||
    SEND_MESSAGE_RE.test(text)
  );
}

function isContactIntent(text: string): boolean {
  return (
    BOOK_VERB_RE.test(text) ||
    CALL_VERB_RE.test(text) ||
    GIVE_CALL_RE.test(text) ||
    MAKE_PHONE_CALL_RE.test(text) ||
    PHONE_VERB_RE.test(text) ||
    CONTACT_VERB_RE.test(text) ||
    REACH_OUT_RE.test(text)
  );
}

function isMessageIntent(text: string): boolean {
  return isDirectMessageIntent(text) || isContactIntent(text);
}

function detectKind(text: string): SubtaskKind {
  const lower = text.toLowerCase();
  if (isPurchaseIntent(lower)) return 'purchase';
  if (/\b(jobs?|hiring|career|resume|job board)\b/.test(lower)) return 'jobs';
  if (/\b(news|headlines|rss)\b/.test(lower)) return 'news';
  if (/\b(draft|write|cover letter|rewrite)\b/.test(lower)) return 'writing';
  if (isMessageIntent(lower)) return 'message';
  return 'general';
}

function approvalFor(kind: SubtaskKind, text: string): ApprovalReason | null {
  if (kind === 'purchase') return 'spend';
  if (kind !== 'message') return null;
  if (isDirectMessageIntent(text)) return 'message';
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

const DOMAIN_LABELS: Record<Domain, string> = {
  jobs: 'Jobs',
  news: 'News',
  purchase: 'Purchase',
  errand: 'Errand',
  writing: 'Writing',
  research: 'Research',
  general: 'General',
};

const MAX_OVERRIDE_BOOST = 15;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'about', 'from', 'that', 'this', 'into', 'your', 'please',
  'find', 'get', 'make', 'help', 'want', 'need', 'some', 'more', 'then', 'have', 'will',
]);

interface ScoredAgent {
  agent: RouterAgent;
  score: number;
  domainHit: boolean;
  matchedDomain: string | null;
  matchedCapabilities: string[];
  connectionBonus: number;
  overrideBoost: number;
  loadRatio: number;
  activeTaskCount: number;
}

const AVAILABILITY_RANK: Record<RouterAgent['availability'], number> = {
  available: 0,
  busy: 1,
  offline: 2,
};

function tokenizePrompt(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const tokens = new Set<string>();
  for (const word of words) {
    if (!STOP_WORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

function hasTokenOverlap(a: string, b: string): boolean {
  const tokensA = tokenizePrompt(a);
  if (tokensA.size === 0) return false;
  const tokensB = tokenizePrompt(b);
  for (const token of tokensA) {
    if (tokensB.has(token)) return true;
  }
  return false;
}

function computeOverrideBoost(
  agent: RouterAgent,
  kind: SubtaskKind,
  instruction: string,
  domainHit: boolean,
  overrideHints: OverrideHint[],
): number {
  if (!domainHit || agent.availability === 'offline' || overrideHints.length === 0) {
    return 0;
  }
  let rawBoost = 0;
  for (const hint of overrideHints) {
    if (hint.assignedAgentId !== agent.id) continue;
    const sameKind = detectKind(hint.prompt) === kind;
    const sharedTokens = hasTokenOverlap(hint.prompt, instruction);
    if (sameKind && sharedTokens) {
      rawBoost += 10;
    } else if (sameKind) {
      rawBoost += 8;
    } else if (sharedTokens) {
      rawBoost += 5;
    }
    if (rawBoost >= MAX_OVERRIDE_BOOST) break;
  }
  return Math.min(MAX_OVERRIDE_BOOST, rawBoost);
}

function selectMatchedCapabilities(
  agent: RouterAgent,
  kind: SubtaskKind,
  instruction: string,
  domainHit: boolean,
): string[] {
  const caps = agent.capabilities.filter((cap) => cap.trim().length > 0);
  if (caps.length === 0) return [];
  const instructionTokens = tokenizePrompt(`${instruction} ${KIND_DOMAIN[kind]}`);
  const directlyMatched = caps.filter((cap) => {
    const capTokens = tokenizePrompt(cap);
    for (const token of capTokens) {
      if (instructionTokens.has(token)) return true;
    }
    return false;
  });
  if (directlyMatched.length > 0) return directlyMatched.slice(0, 3);
  if (domainHit) return caps.slice(0, 2);
  return caps.slice(0, 1);
}

function scoreAgents(
  kind: SubtaskKind,
  instruction: string,
  agents: RouterAgent[],
  overrideHints: OverrideHint[] = [],
): ScoredAgent[] {
  const domain = KIND_DOMAIN[kind];
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  return agents
    .map((agent) => {
      const exactDomain = agent.domains.includes(domain);
      const generalResearchFallback = kind === 'general' && (agent.domains.includes('general') || agent.domains.includes('research'));
      const domainHit = exactDomain || generalResearchFallback;
      const matchedDomain = exactDomain
        ? DOMAIN_LABELS[domain]
        : generalResearchFallback
          ? DOMAIN_LABELS[agent.domains.includes('research') ? 'research' : 'general']
          : null;
      const activeTaskCount = Math.max(0, agent.activeTaskCount ?? 0);
      const capacity = Math.max(1, agent.maxConcurrentTasks ?? 1);
      const loadRatio = activeTaskCount / capacity;

      let score = domainHit ? 60 : 0;
      let connectionBonus = 0;
      if (domainHit && agent.connectionType === 'mcp') {
        connectionBonus = 30;
        score += 30;
      } else if (domainHit && toolKind && agent.connectionType !== 'mcp') {
        connectionBonus = -35;
        score -= 35;
      } else if (domainHit && kind === 'writing' && agent.connectionType === 'web_launch') {
        connectionBonus = 15;
        score += 15;
      }
      score += agent.preference[kind] ?? 0;
      if (agent.availability === 'offline') score -= 10;
      if (agent.availability === 'busy') score -= 12;
      if (loadRatio > 0) score -= Math.round(loadRatio * 10);
      if (activeTaskCount >= capacity) score -= 15;
      if (instruction && agent.description.toLowerCase().includes(kind === 'purchase' ? 'order' : kind)) score += 2;

      const overrideBoost = computeOverrideBoost(agent, kind, instruction, domainHit, overrideHints);
      score += overrideBoost;

      const matchedCapabilities = selectMatchedCapabilities(agent, kind, instruction, domainHit);

      return {
        agent,
        score,
        domainHit,
        matchedDomain,
        matchedCapabilities,
        connectionBonus,
        overrideBoost,
        loadRatio,
        activeTaskCount,
      };
    })
    .sort((a, b) =>
      b.score - a.score
      || AVAILABILITY_RANK[a.agent.availability] - AVAILABILITY_RANK[b.agent.availability]
      || a.loadRatio - b.loadRatio
      || a.activeTaskCount - b.activeTaskCount
      || a.agent.name.localeCompare(b.agent.name),
    );
}

const KIND_LABELS: Record<SubtaskKind, string> = {
  jobs: 'Jobs',
  news: 'News',
  purchase: 'Purchases',
  message: 'Messages & Errands',
  writing: 'Writing',
  general: 'General & Research',
};

function chooseAgent(kind: SubtaskKind, instruction: string, scored: ScoredAgent[]): AgentChoice {
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const onlineScored = scored.filter((entry) => entry.agent.availability !== 'offline');
  const bestMcp = onlineScored.find((entry) => entry.domainHit && entry.agent.connectionType === 'mcp');
  const bestLaunch = onlineScored.find((entry) => entry.domainHit && entry.agent.connectionType === 'web_launch' && entry.agent.endpointUrl);
  const bestOnline = onlineScored[0];

  const runnerUpFor = (selected: ScoredAgent): ScoredAgent | null =>
    onlineScored.find((entry) => entry.agent.id !== selected.agent.id) ?? null;

  if (toolKind && bestMcp) {
    return toChoice(bestMcp, 'mcp', instruction, runnerUpFor(bestMcp));
  }
  if (!toolKind && bestOnline && bestOnline.domainHit && bestOnline.agent.connectionType === 'web_launch' && bestOnline.agent.endpointUrl) {
    return toChoice(bestOnline, 'launch', instruction, runnerUpFor(bestOnline));
  }
  if (!toolKind && bestOnline && bestOnline.domainHit && bestOnline.agent.connectionType === 'mcp') {
    return toChoice(bestOnline, 'mcp', instruction, runnerUpFor(bestOnline));
  }
  if (!toolKind && bestLaunch) {
    return toChoice(bestLaunch, 'launch', instruction, runnerUpFor(bestLaunch));
  }
  if (toolKind && bestLaunch) {
    return {
      agentId: bestLaunch.agent.id,
      agentName: bestLaunch.agent.name,
      connectionType: bestLaunch.agent.connectionType,
      endpointUrl: bestLaunch.agent.endpointUrl,
      authRequired: false,
      score: bestLaunch.score,
      rationale: `No MCP executor can run this. ${bestLaunch.agent.name} is a matching launch link for ${KIND_LABELS[kind]}. Switchboard will not open it unless you choose to.`,
      rationaleSignals: buildSignals(bestLaunch, runnerUpFor(bestLaunch)),
      mode: 'unassigned',
      launchUrl: buildLaunchUrl(bestLaunch.agent.endpointUrl, instruction),
    };
  }

  const gapSignals: RationaleSignals = {
    matchedDomain: null,
    matchedCapabilities: [],
    connectionBonus: 0,
    availability: 'offline',
    scoreLead: null,
    runnerUpName: null,
    overrideBoost: 0,
  };
  return {
    agentId: '',
    agentName: 'No connected agent',
    connectionType: 'none',
    endpointUrl: '',
    authRequired: false,
    score: 0,
    rationale: toolKind
      ? `No connected MCP executor covers ${KIND_LABELS[kind]}.`
      : `No connected agent covers ${KIND_LABELS[kind]}.`,
    rationaleSignals: gapSignals,
    mode: 'capability_gap',
    launchUrl: null,
  };
}

function buildSignals(entry: ScoredAgent, runnerUp: ScoredAgent | null): RationaleSignals {
  return {
    matchedDomain: entry.matchedDomain,
    matchedCapabilities: entry.matchedCapabilities,
    connectionBonus: entry.connectionBonus,
    availability: entry.agent.availability,
    scoreLead: runnerUp ? entry.score - runnerUp.score : null,
    runnerUpName: runnerUp ? runnerUp.agent.name : null,
    overrideBoost: entry.overrideBoost,
  };
}

function buildRationale(entry: ScoredAgent, mode: 'mcp' | 'launch' | 'unassigned', signals: RationaleSignals): string {
  const parts: string[] = [];

  if (signals.matchedDomain) {
    if (signals.matchedCapabilities.length > 0) {
      parts.push(`Matched ${signals.matchedDomain} domain (${signals.matchedCapabilities.join(', ')})`);
    } else {
      parts.push(`Matched ${signals.matchedDomain} domain`);
    }
  } else if (signals.matchedCapabilities.length > 0) {
    parts.push(`Fallback candidate (${signals.matchedCapabilities.join(', ')})`);
  } else {
    parts.push('General fallback candidate');
  }

  if (mode === 'mcp') {
    parts.push(
      signals.connectionBonus > 0
        ? `direct MCP execution (+${signals.connectionBonus})`
        : 'direct MCP execution',
    );
  } else if (mode === 'launch') {
    parts.push(
      signals.connectionBonus > 0
        ? `launch link opening ${entry.agent.name} (+${signals.connectionBonus})`
        : `launch link opening ${entry.agent.name}`,
    );
  } else {
    parts.push('no executable endpoint');
  }

  parts.push(`status ${signals.availability}`);

  if (signals.overrideBoost > 0) {
    parts.push(`boosted +${signals.overrideBoost} from prior user override`);
  }

  if (signals.runnerUpName && signals.scoreLead != null) {
    if (signals.scoreLead > 0) {
      parts.push(`+${signals.scoreLead} over ${signals.runnerUpName}`);
    } else if (signals.scoreLead === 0) {
      parts.push(`tied with ${signals.runnerUpName}`);
    }
  }

  return `${parts.join(' · ')}.`;
}

function summarizeSignals(signals: RationaleSignals, mode: 'mcp' | 'launch' | 'unassigned'): string {
  const bits: string[] = [];
  if (signals.matchedDomain) bits.push(`${signals.matchedDomain} fit`);
  else bits.push('Fallback');
  if (signals.matchedCapabilities.length > 0) bits.push(signals.matchedCapabilities.slice(0, 2).join(', '));
  bits.push(mode === 'mcp' ? 'MCP' : mode === 'launch' ? 'Launch' : 'Unassigned');
  if (signals.overrideBoost > 0) bits.push(`+${signals.overrideBoost} override`);
  bits.push(signals.availability);
  return bits.join(' · ');
}

function modeForAlternative(agent: RouterAgent): 'mcp' | 'launch' | 'unassigned' {
  if (agent.connectionType === 'mcp' && agent.endpointUrl) return 'mcp';
  if (agent.connectionType === 'web_launch' && agent.endpointUrl) return 'launch';
  return 'unassigned';
}

function buildAlternatives(
  scored: ScoredAgent[],
  selectedAgentId: string,
  instruction: string,
): AgentAlternative[] {
  const onlineScored = scored.filter((entry) => entry.agent.availability !== 'offline');
  return onlineScored
    .filter((entry) => entry.agent.id !== selectedAgentId)
    .slice(0, 3)
    .map((entry) => {
      const mode = modeForAlternative(entry.agent);
      const runnerUp = onlineScored.find((other) => other.agent.id !== entry.agent.id) ?? null;
      const signals = buildSignals(entry, runnerUp);
      const launchUrl = entry.agent.connectionType === 'web_launch' && entry.agent.endpointUrl
        ? buildLaunchUrl(entry.agent.endpointUrl, instruction)
        : null;
      return {
        agentId: entry.agent.id,
        agentName: entry.agent.name,
        connectionType: entry.agent.connectionType,
        endpointUrl: entry.agent.endpointUrl,
        authRequired: entry.agent.authRequired,
        mode,
        launchUrl,
        score: entry.score,
        fitSummary: summarizeSignals(signals, mode),
        rationale: buildRationale(entry, mode, signals),
        rationaleSignals: signals,
      };
    });
}

function toChoice(
  entry: ScoredAgent,
  mode: 'mcp' | 'launch',
  instruction: string,
  runnerUp: ScoredAgent | null,
): AgentChoice {
  const launchUrl = entry.agent.connectionType === 'web_launch' ? buildLaunchUrl(entry.agent.endpointUrl, instruction) : null;
  const signals = buildSignals(entry, runnerUp);
  const rationale = buildRationale(entry, mode, signals);
  return {
    agentId: entry.agent.id,
    agentName: entry.agent.name,
    connectionType: entry.agent.connectionType,
    endpointUrl: entry.agent.endpointUrl,
    authRequired: entry.agent.authRequired,
    score: entry.score,
    rationale,
    rationaleSignals: signals,
    mode,
    launchUrl,
  };
}

function fallbackSubtask(prompt: string, agents: RouterAgent[], overrideHints: OverrideHint[] = []): PlannedSubtask {
  const kind = detectKind(prompt);
  const scored = scoreAgents(kind, prompt, agents, overrideHints);
  const assignment = chooseAgent(kind, prompt, scored);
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
    recommendedAgentId: assignment.agentId,
    recommendedAgentName: assignment.agentName,
    assignment,
    alternatives: buildAlternatives(scored, assignment.agentId, prompt),
    recommendations:
      assignment.mode === 'capability_gap'
        ? recommendPresetsForSubtask(kind, prompt, agents)
        : [],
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

function parseJsonItems(text: string): FeedItem[] | null {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  const isWholeJsonArray = start === 0 && end === text.length - 1;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(parsed)) return null;
    const items = dedupeItems(parsed.map((entry) => {
      if (typeof entry === 'string') return { id: stableId(entry), title: entry };
      if (!entry || typeof entry !== 'object') return null;
      const record = entry as { id?: unknown; title?: unknown; name?: unknown; url?: unknown; link?: unknown };
      const url = sanitizeHttpsUrl(record.url) ?? sanitizeHttpsUrl(record.link);
      const title =
        (typeof record.title === 'string' && record.title.trim()) ||
        (typeof record.name === 'string' && record.name.trim()) ||
        url ||
        '';
      if (!title) return null;
      const id = (typeof record.id === 'string' && record.id.trim()) || url || stableId(title);
      return { id, title, url };
    }).filter((item): item is FeedItem => Boolean(item)));
    if (items.length > 0 || isWholeJsonArray) return items;
    return null;
  } catch {
    return null;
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
