import { buildLaunchUrl } from './agentConnectors.ts';
import type { McpTool } from './mcpProxy.ts';
import {
  buildInverseDocFreq,
  computeAvailabilityScore,
  computeOverrideBoosts,
  computeSemanticFit,
  extractTerms,
  type OverrideHint,
} from './routingEngine.ts';
import { ROUTING_GUIDANCE } from './routingGuidance.ts';
import type { AgentConnectionType, TaskPriority } from '../types.ts';

export type SubtaskKind = 'jobs' | 'news' | 'purchase' | 'message' | 'writing' | 'general';
export type Domain =
  | 'jobs'
  | 'news'
  | 'purchase'
  | 'errand'
  | 'writing'
  | 'research'
  | 'engineering'
  | 'triage'
  | 'finance'
  | 'operations'
  | 'data'
  | 'general';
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

export interface AgentChoice {
  agentId: string;
  agentName: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  authRequired: boolean;
  score: number;
  rationale: string;
  mode: 'mcp' | 'launch' | 'webhook' | 'unassigned';
  launchUrl: string | null;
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

export interface ToolArgumentOptions {
  approvedFields?: {
    item?: string;
    total?: number | null;
    address?: string;
    recipient?: string;
    message?: string;
  };
  previousOutput?: string;
}

const CATALOG: RouterAgent[] = [
  {
    id: 'catalog-muse',
    name: 'Muse',
    tagline: 'Writing and advice. Opens in Muse; the result stays there.',
    description: ROUTING_GUIDANCE.muse,
    capabilities: ['Drafting', 'Writing', 'Research Summaries', 'Advice'],
    connectionType: 'web_launch',
    endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
    availability: 'available',
    maxConcurrentTasks: 4,
    domains: ['writing', 'research'],
    authRequired: false,
    preference: { writing: 25, general: 5 },
    matchNames: ['muse'],
  },
  {
    id: 'catalog-grokbot',
    name: 'Grokbot',
    tagline: 'Fast answers and a second opinion. Opens grok.com; nothing returns here.',
    description: ROUTING_GUIDANCE.grokbot,
    capabilities: ['Fast Answers', 'Brainstorming', 'Second Opinion'],
    connectionType: 'web_launch',
    endpointUrl: 'https://grok.com/?q={{prompt}}',
    availability: 'available',
    maxConcurrentTasks: 5,
    domains: ['research', 'general'],
    authRequired: false,
    preference: { general: 20, writing: 5 },
    matchNames: ['grokbot', 'grok'],
  },
  {
    id: 'catalog-fo',
    name: 'Fo',
    tagline: 'Buys, books, calls, and emails — approval before any spend.',
    description: ROUTING_GUIDANCE.fo,
    capabilities: ['Purchases', 'Bookings', 'Phone Calls', 'Email Errands'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.api.wajo.ai/fo',
    availability: 'available',
    maxConcurrentTasks: 3,
    domains: ['purchase', 'errand'],
    authRequired: true,
    preference: { purchase: 30, message: 30 },
    matchNames: ['fo', 'fo by wajo', 'wajo'],
  },
  {
    id: 'catalog-himalayas',
    name: 'Himalayas',
    tagline: 'Remote job search. Does not apply or contact employers.',
    description: ROUTING_GUIDANCE.jobs,
    capabilities: ['Job Search', 'Remote Roles', 'Listing Rank'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.himalayas.app/mcp',
    availability: 'available',
    maxConcurrentTasks: 4,
    domains: ['jobs'],
    authRequired: false,
    preference: { jobs: 20 },
    matchNames: ['himalayas'],
  },
  {
    id: 'catalog-rss',
    name: 'RSS News',
    tagline: 'News and RSS search, one-off or as a Switchboard monitor.',
    description: ROUTING_GUIDANCE.news,
    capabilities: ['News Search', 'RSS Feeds', 'News Summary'],
    connectionType: 'mcp',
    endpointUrl: 'https://rssfeedmcp.dev/mcp',
    availability: 'available',
    maxConcurrentTasks: 4,
    domains: ['news'],
    authRequired: false,
    preference: { news: 20 },
    matchNames: ['rss news', 'rss feed', 'rss'],
  },
  {
    id: 'catalog-zinc',
    name: 'Zinc',
    tagline: 'Backup buyer for a product URL, address, and price cap.',
    description: ROUTING_GUIDANCE.purchase,
    capabilities: ['Amazon Orders', 'Price Cap', 'Order Tracking'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.zinc.com/mcp',
    availability: 'available',
    maxConcurrentTasks: 2,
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

const NON_LOCATION_WORDS = new Set([
  'amazon', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'q1', 'q2', 'q3', 'q4', 'react', 'typescript',
  'javascript', 'python', 'rust', 'go', 'java', 'node', 'cloudflare', 'switchboard',
  'slack', 'notion', 'linear', 'github', 'jira', 'figma', 'excel', 'sql', 'pdf', 'csv',
  'json', 'html', 'css', 'aws', 'gcp', 'azure', 'prod', 'production', 'staging',
]);

export function catalogAgents(): RouterAgent[] {
  return CATALOG.map((agent) => ({
    ...agent,
    preference: { ...agent.preference },
    matchNames: [...agent.matchNames],
  }));
}

export function rosterForRouting(
  agents: Array<{
    id: string;
    name: string;
    tagline?: string;
    description: string;
    capabilities: string[];
    connectionType?: AgentConnectionType;
    endpointUrl?: string;
    availability: 'available' | 'busy' | 'offline';
    activeTaskCount?: number;
    maxConcurrentTasks?: number;
  }>,
): RouterAgent[] {
  const used = new Set<string>();
  const roster: RouterAgent[] = [];
  for (const agent of agents) {
    const catalog = CATALOG.find((entry) =>
      entry.matchNames.includes(agent.name.trim().toLowerCase()),
    );
    if (catalog) used.add(catalog.id);
    roster.push(enrichAgent(agent, catalog));
  }
  for (const entry of CATALOG) {
    if (!used.has(entry.id)) {
      roster.push({
        ...entry,
        preference: { ...entry.preference },
        matchNames: [...entry.matchNames],
      });
    }
  }
  return roster;
}

export function buildPlan(
  prompt: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  overrideHints: OverrideHint[] = [],
): RoutePlan {
  const cleaned = prompt.replace(/\r\n/g, '\n').trim();
  const clauses = splitClauses(cleaned);
  const promptCap = extractCap(cleaned);
  const promptAddress = extractAddress(cleaned);
  const promptDeadline = extractDeadline(cleaned);
  const promptLocation = extractLocation(cleaned);
  const idf = buildInverseDocFreq(
    agents.map((a) => ({
      name: a.name,
      tagline: a.tagline || '',
      description: a.description,
      capabilities: a.capabilities,
    })),
  );

  const drafted = clauses.map((clause) => {
    const kind = detectKind(clause.text);
    const isMonitor =
      kind === 'news' &&
      /\b(monitor|watch|alert|keep me posted|track|subscribe|notify me)\b/i.test(clause.text);
    const approvalReason = approvalFor(kind, clause.text);
    const topic = extractTopic(clause.text);
    const item = kind === 'purchase' ? extractItem(clause.text) : '';
    const cap = kind === 'purchase' ? (extractCap(clause.text) ?? promptCap) : null;
    const address = kind === 'purchase' ? (extractAddress(clause.text) || promptAddress) : '';
    const deadline = extractDeadline(clause.text) || promptDeadline;
    const location = extractLocation(clause.text) || (kind === 'jobs' ? promptLocation : '');
    const inputs = inputsFor(kind, {
      topic,
      item,
      location,
      deadline,
      cap,
      address,
      instruction: clause.text,
      isMonitor,
    });
    const scored = scoreAgents(kind, clause.text, agents, priority, overrideHints, idf);
    const assignment = chooseAgent(kind, clause.text, scored);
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
      cap,
      assignment,
      alternatives: scored.slice(1, 3).map((entry) => ({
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
  if (
    drafted.some(
      (subtask) => subtask.approvalReason === 'message' || subtask.approvalReason === 'contact',
    )
  ) {
    confirmReasons.push('A subtask contacts someone and will pause before it sends anything.');
  }
  if (drafted.some((subtask) => subtask.isMonitor)) {
    confirmReasons.push('A subtask starts a recurring monitor.');
  }

  return {
    prompt: cleaned.replace(/\s+/g, ' '),
    priority,
    needsConfirm: confirmReasons.length > 0,
    confirmReasons,
    subtasks: drafted.length > 0 ? drafted : [fallbackSubtask(cleaned.replace(/\s+/g, ' '), agents, priority, overrideHints, idf)],
  };
}

export function decideSpendApproval(input: SpendApproval): SpendDecision {
  const item = input.item.trim();
  const address = input.address.trim();
  const total = input.total == null ? null : roundMoney(input.total);
  const cap = input.cap == null ? null : roundMoney(input.cap);
  const confirmed = input.confirmedTotal == null ? null : roundMoney(input.confirmedTotal);

  if (!item || total == null || Number.isNaN(total) || total <= 0 || !address) {
    return {
      ok: false,
      code: 'missing',
      message: 'Approval needs the exact item, a positive total price, and the delivery address.',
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

export function diffFeed(
  seenIds: string[],
  items: FeedItem[],
): {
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

  const lines = trimmed
    .split(/\n+/)
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean);
  const items: FeedItem[] = [];
  for (const line of lines) {
    const url = line.match(/https:\/\/[^\s<>"')\]]+/)?.[0]?.replace(/[.,;:!?]+$/, '');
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

export function pickTool(
  tools: McpTool[],
  kind: SubtaskKind,
  instruction = '',
): McpTool | null {
  if (tools.length === 0) return null;
  const patterns: Record<SubtaskKind, RegExp> = {
    jobs: /job|role|career|search|find|list/i,
    news: /news|rss|feed|headline|article|search/i,
    purchase: /order|buy|purchase|checkout|product|errand|shop/i,
    message: /email|message|send|call|book|errand/i,
    writing: /writ|draft|chat|complete|summar/i,
    general: /search|query|ask|tool|run/i,
  };
  const pattern = patterns[kind];
  const instructionTerms = instruction ? extractTerms(instruction) : new Set<string>();
  const ranked = [...tools].sort(
    (a, b) =>
      toolRank(b, kind, pattern, instructionTerms) -
        toolRank(a, kind, pattern, instructionTerms) || a.name.localeCompare(b.name),
  );
  return ranked[0] ?? null;
}

export function buildToolArguments(
  instruction: string,
  kind: SubtaskKind,
  inputs: PlanInput[],
  schema?: McpTool['inputSchema'],
  options?: ToolArgumentOptions,
): Record<string, unknown> {
  const approved = options?.approvedFields;
  const prevOut = options?.previousOutput?.trim();
  const baseQuery =
    (kind === 'purchase' && approved?.item?.trim()) ||
    (kind === 'message' && approved?.message?.trim()) ||
    inputs.find((input) => /query|topic|item|request|search/i.test(input.label))?.value ||
    instruction;

  const fullQuery = prevOut
    ? `${baseQuery}\n\nContext from previous step:\n${prevOut.slice(0, 1500)}`.slice(0, 2000)
    : baseQuery.slice(0, 1000);

  const properties = schema?.properties ?? {};
  const keys = Object.keys(properties);
  if (keys.length === 0) {
    const fallback: Record<string, unknown> = { query: fullQuery };
    if (approved?.item) fallback.item = approved.item;
    if (approved?.total != null) fallback.total = approved.total;
    if (approved?.address) fallback.address = approved.address;
    if (approved?.recipient) fallback.recipient = approved.recipient;
    if (approved?.message) fallback.message = approved.message;
    return fallback;
  }

  const args: Record<string, unknown> = {};
  const write = (names: string[], value: string | number | null | undefined) => {
    if (value == null || value === '') return;
    const key = keys.find((candidate) => names.includes(candidate.toLowerCase()));
    if (!key) return;
    const expectedType = properties[key]?.type;
    if (expectedType === 'number' || expectedType === 'integer') {
      const numeric = typeof value === 'number' ? value : Number(String(value).replace(/[^0-9.]/g, ''));
      if (Number.isFinite(numeric)) {
        args[key] = expectedType === 'integer' ? Math.round(numeric) : numeric;
      }
      return;
    }
    args[key] = value;
  };

  write(
    [
      'query', 'q', 'search', 'keywords', 'keyword', 'topic', 'prompt', 'text',
      'request', 'question', 'input', 'task', 'instruction', 'description',
    ],
    fullQuery,
  );

  const location = inputs.find((input) => input.label === 'Location')?.value;
  write(['location', 'city', 'where', 'region'], location || null);

  if (kind === 'purchase') {
    const itemVal = approved?.item?.trim() || inputs.find((i) => i.label === 'Item')?.value;
    write(['item', 'product', 'product_name', 'title', 'name'], itemVal);

    const addressVal =
      approved?.address?.trim() || inputs.find((i) => i.label === 'Delivery address')?.value;
    write(['address', 'shipping_address', 'delivery_address', 'destination'], addressVal);

    const capInput = inputs.find((input) => input.label === 'Price cap')?.value;
    const capNum = capInput ? Number(capInput.replace(/[^0-9.]/g, '')) : NaN;
    const approvedTotal = approved?.total ?? null;
    if (approvedTotal != null && Number.isFinite(approvedTotal)) {
      write(['total', 'price', 'amount', 'max_price', 'budget', 'price_cap', 'cap'], approvedTotal);
    } else if (Number.isFinite(capNum)) {
      write(['max_price', 'budget', 'price_cap', 'cap'], capNum);
    }
  }

  if (kind === 'message') {
    write(['recipient', 'to', 'email', 'phone', 'contact', 'target'], approved?.recipient?.trim());
    write(['message', 'body', 'content', 'text'], approved?.message?.trim() || fullQuery);
  }

  if (prevOut) {
    write(['context', 'previous_output', 'background', 'notes'], prevOut.slice(0, 2000));
  }

  // Ensure required string parameters are never left completely empty
  for (const reqKey of schema?.required ?? []) {
    if (args[reqKey] !== undefined) continue;
    const prop = properties[reqKey];
    if (!prop?.type || prop.type === 'string') {
      args[reqKey] = fullQuery;
    }
  }

  if (Object.keys(args).length === 0) {
    const first =
      keys.find((key) => !properties[key]?.type || properties[key]?.type === 'string') ?? keys[0];
    args[first] = fullQuery;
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
    endpointUrl?: string;
    availability: 'available' | 'busy' | 'offline';
    activeTaskCount?: number;
    maxConcurrentTasks?: number;
  },
  catalog: RouterAgent | undefined,
): RouterAgent {
  const endpointUrl = (agent.endpointUrl || '').trim() || catalog?.endpointUrl || '';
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
    maxConcurrentTasks: agent.maxConcurrentTasks ?? catalog?.maxConcurrentTasks ?? 4,
    domains:
      catalog?.domains ||
      inferDomains(`${agent.name} ${agent.tagline || ''} ${agent.description} ${agent.capabilities.join(' ')}`),
    authRequired: catalog?.authRequired || false,
    preference: catalog?.preference || {},
    matchNames: catalog?.matchNames || [agent.name.trim().toLowerCase()],
  };
}

function inferDomains(text: string): Domain[] {
  const lower = text.toLowerCase();
  const domains: Domain[] = [];
  if (/\b(job|jobs|hiring|resume|career|remote roles)\b/.test(lower)) domains.push('jobs');
  if (/\b(news|rss|headline|headlines)\b/.test(lower)) domains.push('news');
  if (/\b(purchase|purchases|order|orders|amazon|buy|shopping)\b/.test(lower)) domains.push('purchase');
  if (/\b(errand|errands|booking|bookings|phone call|email on)\b/.test(lower)) domains.push('errand');
  if (/\b(writ|draft|copy|editorial|prose|memo)\b/.test(lower)) domains.push('writing');
  if (/\b(research|brief|brainstorm|cited|fact-checking|source)\b/.test(lower)) domains.push('research');
  if (/\b(code|coding|debug|architecture|api|pull request|engineering|script|automation|github|linear)\b/.test(lower)) domains.push('engineering');
  if (/\b(triage|incident|escalation|risk|decision|priority|mitigation)\b/.test(lower)) domains.push('triage');
  if (/\b(finance|financial|budget|vendor|cost|spend|compliance|pricing|audit)\b/.test(lower)) domains.push('finance');
  if (/\b(operations|sop|playbook|documentation|knowledge base|checklist|workflow)\b/.test(lower)) domains.push('operations');
  if (/\b(data|analytics|metrics|sql|spreadsheet|modeling)\b/.test(lower)) domains.push('data');
  return domains.length > 0 ? domains : ['general'];
}

interface Clause {
  text: string;
  dependsOnPrevious: boolean;
}

const STRONG_TASK_VERB =
  /^(?:please\s+)?(?:find|search|look\s+for|monitor|watch|track|alert|order|buy|purchase|draft|write|rewrite|summarize|explain|compare|review|edit|polish|book|call|phone|email|text|message|contact|send|check|get|create|build|fix|debug|analyze|audit|plan|triage|escalate|rank|list)\b/i;

function splitClauses(prompt: string): Clause[] {
  if (!prompt.trim()) return [];
  const placeholders: string[] = [];
  const mask = (value: string) => {
    const token = `__SBPH${placeholders.length}__`;
    placeholders.push(value);
    return token;
  };
  const unmask = (value: string) =>
    value.replace(/__SBPH(\d+)__/g, (_, index) => placeholders[Number(index)] ?? '');

  // Protect URLs, quoted strings, formatted numbers ($1,200), and "City, ST" address commas
  const protectedPrompt = prompt
    .replace(/https?:\/\/\S+/g, mask)
    .replace(/"[^"]*"|'[^']*'/g, mask)
    .replace(/\$?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?/g, mask)
    .replace(
      /\b(?:deliver(?:y)?(?:\s+address)?|ship(?:ping)?)\s+to\s+[^;.\n]+?(?=\s+(?:under|below|max|cap|budget|for\s+under|and\s+(?:find|monitor|watch|track|order|buy|draft|write|book|call|email|send))|[;.\n]|$)/gi,
      mask,
    )
    .replace(/,\s*(?:[A-Z]{2}\b(?:\s+\d{5}(?:-\d{4})?)?)/g, mask);

  const lines = protectedPrompt
    .split(/\n+|;\s*/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);

  const rawClauses = lines.flatMap((line) => splitLine(line));
  const restored = rawClauses.map((clause) => ({
    text: unmask(clause.text).replace(/\s+/g, ' ').trim(),
    dependsOnPrevious: clause.dependsOnPrevious,
  }));

  return mergeFragments(restored);
}

function splitLine(line: string): Clause[] {
  const delimiter =
    /(\s*,?\s*\band\s+then\b\s+|\s*,\s*\bthen\b\s+|\s+\bthen\b\s+|\s*,?\s*\bafter\s+that\b[,\s]+|\s*,?\s*\bafterwards\b[,\s]+|\s*,?\s*\bonce\s+(?:that(?:'s|\s+is)\s+)?done\b[,\s]+|\s*,\s*and\s+|\s*,\s+|\s+\band\b\s+)/i;
  const parts = line.split(delimiter);
  const clauses: Clause[] = [];
  let nextDepends = false;
  let lastConnector = '';

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || !part.trim()) continue;
    if (i % 2 === 1) {
      lastConnector = part;
      if (/\b(then|after\s+that|afterwards|once\s+(?:that(?:'s|\s+is)\s+)?done)\b/i.test(part)) {
        nextDepends = true;
      }
      continue;
    }

    const text = part.trim();
    if (!text) continue;
    const prev = clauses[clauses.length - 1];

    // Only split on comma / "and" if the new piece is a distinct subtask (starts with a task verb or follows a sequential connector)
    if (prev && !nextDepends) {
      const startsWithVerb = STRONG_TASK_VERB.test(text);
      const wordCount = text.split(/\s+/).length;
      // Avoid splitting a short coordinated sub-action (e.g. "rank options and assign owners")
      const isShortContinuation =
        !/^,/.test(lastConnector.trim()) && wordCount <= 3 && !detectDistinctDomainPair(prev.text, text);
      if (!startsWithVerb || isShortContinuation) {
        const joiner = lastConnector.includes(',')
          ? lastConnector.replace(/\s+/g, ' ')
          : ` ${lastConnector.trim()} `;
        prev.text = `${prev.text}${joiner}${text}`.replace(/\s+/g, ' ').trim();
        continue;
      }
    }

    clauses.push({
      text,
      dependsOnPrevious: nextDepends && clauses.length > 0,
    });
    nextDepends = false;
  }

  if (clauses.length > 0) clauses[0].dependsOnPrevious = false;
  return clauses;
}

function detectDistinctDomainPair(first: string, second: string): boolean {
  const k1 = detectKind(first);
  const k2 = detectKind(second);
  return k1 !== k2 && (k1 !== 'general' || k2 !== 'general');
}

function mergeFragments(clauses: Clause[]): Clause[] {
  const merged: Clause[] = [];
  for (const clause of clauses) {
    const words = clause.text.split(/\s+/);
    const previous = merged[merged.length - 1];
    if (previous && words.length <= 2 && !clause.dependsOnPrevious && !STRONG_TASK_VERB.test(clause.text)) {
      previous.text = `${previous.text} and ${clause.text}`;
      continue;
    }
    merged.push({ ...clause });
  }
  if (merged.length >= 2 && merged[0].text.split(/\s+/).length <= 2 && !STRONG_TASK_VERB.test(merged[0].text)) {
    merged[1] = { ...merged[1], text: `${merged[0].text} and ${merged[1].text}` };
    merged.shift();
  }
  return merged;
}

function detectKind(text: string): SubtaskKind {
  const lower = text.toLowerCase().trim();

  // Strip known false-positive idioms before checking domain keywords
  const sanitized = lower
    .replace(/\bin\s+order\s+to\b/g, ' ')
    .replace(/\border\s+of\b/g, ' ')
    .replace(/\bout\s+of\s+order\b/g, ' ')
    .replace(/\b(?:sort|alphabetical|reverse|chronological)\s+order\b/g, ' ')
    .replace(/\bbuy[\s-]in\b/g, ' ')
    .replace(/\bcheck\s+out\b/g, ' ')
    .replace(
      /\bcheckout\s+(?:webhook|webhooks|outage|flow|page|api|bug|bugs|error|errors|failure|failures|service|endpoint|funnel|latency|spike|pipeline|issue|issues|timeout|screen)\b/g,
      ' ',
    )
    .replace(/\bon[\s-]call\b/g, ' ')
    .replace(/\b(?:api|function|tool|method|system|rpc|webhook|judgment|priority|wake[\s-]up|close)\s+call\b/g, ' ')
    .replace(/\bcall\s+out\b/g, ' ')
    .replace(/\bbook\s+(?:summary|review|report|club|recommendation|chapter|notes|outline|title)\b/g, ' ')
    .replace(/\b(?:the|this|a|my|that)\s+book\b/g, ' ')
    .replace(/\bplain\s+text\b/g, ' ')
    .replace(/\b(?:this|the|that|from|extract|summarize|format|parse|analyze|edit|rewrite|classify|translate)\s+text\b/g, ' ')
    .replace(/\btext\s+(?:file|editor|format|field|input|box|block|area|summary|analysis|prompt|string|snippet)\b/g, ' ')
    .replace(/\bcontact\s+lens(?:es)?\b/g, ' ')
    .replace(/\bpoint\s+of\s+contact\b/g, ' ');

  // Leading writing/advice requests should stay writing even if they mention "buy", "career", or "email"
  const leadsWithWriting =
    /^(?:please\s+)?(?:draft|write|rewrite|edit|polish|proofread|outline|summarize)\b/.test(sanitized) ||
    /\bcover\s+letter\b/.test(sanitized) ||
    /\bcareer\s+advice\b/.test(sanitized);

  if (leadsWithWriting) return 'writing';

  if (
    /\b(order|buy|purchase)\b/.test(sanitized) ||
    /\bon\s+amazon\b/.test(sanitized) ||
    /\bcheckout\b/.test(sanitized)
  ) {
    return 'purchase';
  }
  if (/\b(jobs?|hiring|job\s+board|open\s+roles?|remote\s+roles?)\b/.test(sanitized)) {
    return 'jobs';
  }
  if (/\b(news|headlines|rss)\b/.test(sanitized)) {
    return 'news';
  }
  if (/\b(draft|write|cover\s+letter|rewrite|blog\s+post|essay|memo)\b/.test(sanitized)) {
    return 'writing';
  }
  if (
    /\b(phone|email|message|contact|book)\b/.test(sanitized) ||
    /\b(call|text)\s+(?:[a-z0-9@+]|the\s+(?:doctor|dentist|clinic|restaurant|hotel|airline|office|plumber|support))/i.test(
      sanitized,
    )
  ) {
    return 'message';
  }
  return 'general';
}

function approvalFor(kind: SubtaskKind, text: string): ApprovalReason | null {
  if (kind === 'purchase') return 'spend';
  if (kind !== 'message') return null;
  if (/\b(email|text|message|sms|dm)\b/i.test(text)) return 'message';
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
    isMonitor: boolean;
  },
): PlanInput[] {
  const inputs: PlanInput[] = [];
  if (kind === 'jobs') inputs.push({ label: 'Search', value: details.topic || details.instruction });
  if (kind === 'news') inputs.push({ label: 'Topic', value: details.topic || 'news' });
  if (kind === 'purchase') inputs.push({ label: 'Item', value: details.item || details.instruction });
  if (kind === 'message') inputs.push({ label: 'Request', value: details.instruction });
  if (kind === 'writing' || kind === 'general') {
    inputs.push({ label: 'Request', value: details.instruction });
  }
  if (details.location) inputs.push({ label: 'Location', value: details.location });
  if (details.deadline) inputs.push({ label: 'Deadline', value: details.deadline });
  if (kind === 'purchase' && details.cap != null) {
    inputs.push({ label: 'Price cap', value: `$${formatMoney(details.cap)}` });
  }
  if (kind === 'purchase' && details.address) {
    inputs.push({ label: 'Delivery address', value: details.address });
  }
  if (kind === 'jobs') {
    inputs.push({ label: 'Limit', value: 'Search only. Do not apply or contact employers.' });
  }
  if (kind === 'news') {
    inputs.push({ label: 'Run', value: details.isMonitor ? 'Recurring monitor' : 'One check' });
  }
  return inputs;
}

function successFor(kind: SubtaskKind, isMonitor: boolean): string {
  if (kind === 'jobs') {
    return 'A ranked list of matching listings is visible here. Nothing is submitted and no employer is contacted.';
  }
  if (kind === 'news' && isMonitor) {
    return 'Each check shows only items that were not already shown. An unchanged feed shows zero new items.';
  }
  if (kind === 'news') return 'A summary of the current coverage is visible on this card.';
  if (kind === 'purchase') {
    return 'The order is placed only after approval of the exact item, total, and address, and the confirmation is visible here.';
  }
  if (kind === 'message') {
    return 'Nothing is sent until the recipient and message are approved, and the outcome is visible here.';
  }
  if (kind === 'writing') {
    return 'The deliverable is text the user will read. Opening the launch link does not mark this done.';
  }
  return 'The result of this subtask is visible on this card.';
}

interface ScoredAgent {
  agent: RouterAgent;
  score: number;
  rawRank: number;
  domainHit: boolean;
  matchedTerms: string[];
  overrideBoost: number;
}

function scoreAgents(
  kind: SubtaskKind,
  instruction: string,
  agents: RouterAgent[],
  priority: TaskPriority = 'medium',
  overrideHints: OverrideHint[] = [],
  idf?: Map<string, number>,
): ScoredAgent[] {
  const domain = KIND_DOMAIN[kind];
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const urgent = priority === 'high' || priority === 'urgent';
  const overrideBoosts = computeOverrideBoosts(instruction, overrideHints);
  const inferredInstructionDomains = inferDomains(instruction);

  return agents
    .map((agent) => {
      const directDomainHit =
        agent.domains.includes(domain) ||
        (kind === 'general' &&
          (agent.domains.includes('general') ||
            agent.domains.includes('research') ||
            inferredInstructionDomains.some((d) => d !== 'general' && agent.domains.includes(d))));

      const semantic = computeSemanticFit(
        instruction,
        {
          name: agent.name,
          tagline: agent.tagline || '',
          description: agent.description,
          capabilities: agent.capabilities,
        },
        idf,
      );
      const semanticFit = Math.round(semantic.capabilityScore * 0.72 + semantic.profileScore * 0.28);
      const availabilityScore = computeAvailabilityScore(
        agent.availability,
        agent.activeTaskCount ?? 0,
        agent.maxConcurrentTasks ?? 4,
      );
      const overrideBoost = overrideBoosts.get(agent.id) ?? 0;

      let rawRank = 0;
      if (toolKind) {
        rawRank += directDomainHit ? 56 : 0;
        if (directDomainHit && agent.connectionType === 'mcp') rawRank += 24;
        if (directDomainHit && agent.connectionType !== 'mcp') rawRank -= 30;
        rawRank += (agent.preference[kind] ?? 0) * 0.65;
        rawRank += semanticFit * 0.22;
      } else {
        // Writing or general tasks (including triage, engineering, finance, operations, research, custom agents)
        const specialistOverlap = inferredInstructionDomains.filter(
          (d) => d !== 'general' && agent.domains.includes(d),
        ).length;
        rawRank += directDomainHit ? 30 : 0;
        rawRank += specialistOverlap * 20;
        if (kind === 'writing' && agent.domains.includes('writing')) rawRank += 22;
        if (kind === 'writing' && agent.connectionType === 'web_launch') rawRank += 8;
        rawRank += (agent.preference[kind] ?? 0) * 0.7;
        rawRank += semanticFit * 0.55;
      }

      // Live workload & availability weighting
      if (agent.availability === 'offline') {
        rawRank -= 50;
      } else {
        rawRank += availabilityScore * (urgent ? 0.16 : 0.08);
      }

      rawRank += overrideBoost;

      const score = Math.max(0, Math.min(100, Math.round(rawRank)));
      const effectiveDomainHit =
        directDomainHit || (!toolKind && (semanticFit >= 30 || overrideBoost >= 8));

      return {
        agent,
        score,
        rawRank,
        domainHit: effectiveDomainHit,
        matchedTerms:
          semantic.phraseHits.length > 0 ? semantic.phraseHits : semantic.matchedTerms.slice(0, 3),
        overrideBoost,
      };
    })
    .sort(
      (a, b) =>
        b.rawRank - a.rawRank ||
        b.score - a.score ||
        a.agent.name.localeCompare(b.agent.name),
    );
}

function chooseAgent(kind: SubtaskKind, instruction: string, scored: ScoredAgent[]): AgentChoice {
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const online = scored.filter((entry) => entry.agent.availability !== 'offline');
  const pool = online.length > 0 ? online : scored;

  const bestMcp = pool.find((entry) => entry.domainHit && entry.agent.connectionType === 'mcp');
  const bestLaunch = pool.find(
    (entry) => entry.agent.connectionType === 'web_launch' && Boolean(entry.agent.endpointUrl),
  );
  const bestOnline = pool[0];

  if (toolKind && bestMcp) {
    return toChoice(bestMcp, 'mcp', instruction);
  }
  if (!toolKind && bestOnline && bestOnline.domainHit) {
    if (bestOnline.agent.connectionType === 'mcp' && bestOnline.agent.endpointUrl) {
      return toChoice(bestOnline, 'mcp', instruction);
    }
    if (bestOnline.agent.connectionType === 'webhook' && bestOnline.agent.endpointUrl) {
      return toChoice(bestOnline, 'webhook', instruction);
    }
    if (bestOnline.agent.connectionType === 'web_launch' && bestOnline.agent.endpointUrl) {
      return toChoice(bestOnline, 'launch', instruction);
    }
    // Unlinked specialist agent (e.g., starter Instinct / Forge / Ledger with no endpoint yet)
    if (bestOnline.matchedTerms.length > 0 || bestOnline.score >= 45) {
      return {
        agentId: bestOnline.agent.id,
        agentName: bestOnline.agent.name,
        connectionType: bestOnline.agent.connectionType,
        endpointUrl: bestOnline.agent.endpointUrl,
        authRequired: bestOnline.agent.authRequired,
        score: bestOnline.score,
        rationale: bestOnline.matchedTerms.length
          ? `${bestOnline.agent.name} is the closest specialist (${bestOnline.matchedTerms.slice(0, 3).join(', ')}), but it has no MCP or launch link connected yet.`
          : `${bestOnline.agent.name} matches this role, but it has no connected endpoint yet. Connect an MCP server, webhook, or launch link to run it.`,
        mode: 'unassigned',
        launchUrl: bestLaunch ? buildLaunchUrl(bestLaunch.agent.endpointUrl, instruction) : null,
      };
    }
  }
  if (!toolKind && bestLaunch) {
    return toChoice(bestLaunch, 'launch', instruction);
  }

  return {
    agentId: bestLaunch?.agent.id || '',
    agentName: bestLaunch?.agent.name || 'No executor',
    connectionType: bestLaunch?.agent.connectionType || 'none',
    endpointUrl: bestLaunch?.agent.endpointUrl || '',
    authRequired: false,
    score: bestLaunch?.score ?? 0,
    rationale: bestLaunch
      ? `No MCP executor can run this. ${bestLaunch.agent.name} is the closest launch link. Switchboard will not open it unless you choose to.`
      : 'No MCP executor can run this, and there is no launch link to offer.',
    mode: 'unassigned',
    launchUrl: bestLaunch ? buildLaunchUrl(bestLaunch.agent.endpointUrl, instruction) : null,
  };
}

function toChoice(
  entry: ScoredAgent,
  mode: 'mcp' | 'launch' | 'webhook',
  instruction: string,
): AgentChoice {
  const launchUrl =
    entry.agent.connectionType === 'web_launch'
      ? buildLaunchUrl(entry.agent.endpointUrl, instruction)
      : null;
  const matchedNote = entry.matchedTerms.length
    ? ` Matched: ${entry.matchedTerms.slice(0, 3).join(', ')}.`
    : '';
  const learnedNote = entry.overrideBoost > 0 ? ' Boosted by your routing history.' : '';

  const rationale =
    mode === 'mcp'
      ? `${entry.agent.name} is an MCP executor for this work, so Switchboard can run it here and show the result on this page.${matchedNote}${learnedNote}`
      : mode === 'webhook'
        ? `${entry.agent.name} is connected via webhook.${matchedNote} Switchboard will only dispatch when you confirm.${learnedNote}`
        : `${entry.agent.name} is a launch link, clearly labeled as opening ${entry.agent.name}. The result does not return to Switchboard, and this is not marked running.${matchedNote}${learnedNote}`;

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
  };
}

function fallbackSubtask(
  prompt: string,
  agents: RouterAgent[],
  priority: TaskPriority,
  overrideHints: OverrideHint[],
  idf: Map<string, number>,
): PlannedSubtask {
  const kind = detectKind(prompt);
  const scored = scoreAgents(kind, prompt, agents, priority, overrideHints, idf);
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
    assignment: chooseAgent(kind, prompt, scored),
    alternatives: [],
  };
}

function extractCap(text: string): number | null {
  const match =
    text.match(
      /(?:under|below|less\s+than|no\s+more\s+than|at\s+most|up\s+to|<=|max(?:imum)?|cap|budget)\s*(?:of\s+)?\$?\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i,
    ) ||
    text.match(/\$\s*(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:cap|max|budget)/i);
  if (!match) return null;
  const amount = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(amount) && amount > 0 ? roundMoney(amount) : null;
}

function extractAddress(text: string): string {
  const match = text.match(
    /(?:deliver(?:y)?(?:\s+address)?|ship(?:ping)?)\s+to\s+([^;.\n]+?)(?=\s+(?:under|below|max(?:imum)?|cap|budget|for\s+under|up\s+to|at\s+most|no\s+more\s+than)\b|[;.\n]|$)/i,
  );
  return match?.[1]?.trim().replace(/,+$/, '') || '';
}

function extractDeadline(text: string): string {
  const match = text.match(/\b(?:by|before|due)\s+([A-Za-z0-9][^,.;\n]{1,40})/i);
  return match?.[1]?.trim() || '';
}

function extractLocation(text: string): string {
  if (/\bremote\b/i.test(text)) return 'Remote';
  const match = text.match(/\b(?:in|near)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?(?:,\s*[A-Z]{2})?)/);
  if (!match) return '';
  const candidate = match[1].trim();
  if (NON_LOCATION_WORDS.has(candidate.toLowerCase())) return '';
  return candidate;
}

function extractTopic(text: string): string {
  const about = text.match(/\b(?:about|on|regarding|covering|for)\s+(.+)$/i);
  if (about && !/^(?:me|us)$/i.test(about[1].trim())) {
    return about[1].replace(/[.?!]+$/, '').trim();
  }
  return text
    .replace(/^(?:please\s+)?(?:find\s+me|find|monitor|watch|track|search\s+for|search|get\s+me)\s+/i, '')
    .replace(/[.?!]+$/, '')
    .trim();
}

function extractItem(text: string): string {
  const match = text.match(
    /\b(?:order|buy|purchase)\s+(.+?)(?:\s+on\s+amazon|\s+from\s+amazon|\s+(?:deliver|ship)\s+to\b|\s+(?:under|below|up\s+to|max|cap|budget)\s+\$|\s+for\s+me|$)/i,
  );
  const item = (match?.[1] || text).replace(/^(?:me|us)\s+/i, '').trim();
  return item.replace(/[.?!,]+$/, '');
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
    return dedupeItems(
      parsed
        .map((entry) => {
          if (typeof entry === 'string') return { id: stableId(entry), title: entry };
          if (!entry || typeof entry !== 'object') return null;
          const record = entry as {
            id?: unknown;
            title?: unknown;
            name?: unknown;
            url?: unknown;
            link?: unknown;
          };
          const url =
            typeof record.url === 'string'
              ? record.url
              : typeof record.link === 'string'
                ? record.link
                : undefined;
          const title =
            typeof record.title === 'string'
              ? record.title
              : typeof record.name === 'string'
                ? record.name
                : url || '';
          if (!title) return null;
          const id = typeof record.id === 'string' ? record.id : url || stableId(title);
          return { id, title, url };
        })
        .filter((item): item is FeedItem => Boolean(item)),
    );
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
  for (const char of value) hash = (Math.imul(31, hash) + char.charCodeAt(0)) | 0;
  return `h${(hash >>> 0).toString(16)}`;
}

function toolRank(
  tool: McpTool,
  kind: SubtaskKind,
  pattern: RegExp,
  instructionTerms: Set<string>,
): number {
  const name = tool.name.toLowerCase();
  const haystack = `${tool.name} ${tool.description}`.toLowerCase();
  let score = pattern.test(haystack) ? 3 : 0;
  if (pattern.test(name)) score += 3;
  if (/search|find|query/.test(name)) score += 3;
  if (/^get_/.test(name) || /^list_/.test(name)) score += 1;

  // Guard read-only kinds (jobs, news) from accidentally selecting mutating / apply / delete tools
  if (kind === 'jobs' || kind === 'news') {
    if (/\b(apply|submit|contact|delete|remove|cancel|destroy|post|create|update)\b/i.test(name)) {
      score -= 12;
    }
  }

  // Bonus for semantic token overlap between the instruction and the tool's metadata
  if (instructionTerms.size > 0) {
    const toolTerms = extractTerms(haystack);
    let overlap = 0;
    for (const term of instructionTerms) {
      if (toolTerms.has(term)) overlap += 1;
    }
    score += Math.min(4, overlap);
  }

  return score;
}

function roundMoney(amount: number): number {
  return Math.round(amount * 100) / 100;
}
