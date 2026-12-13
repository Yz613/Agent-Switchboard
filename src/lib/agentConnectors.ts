import {
  AgentAccentColor,
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  ProviderStatusMap,
  TaskPriority,
  TaskRunRecord,
} from '../types';
import { ROUTING_GUIDANCE } from './routingGuidance';

export interface ConnectorPreset {
  id: string;
  matchNames: string[];
  providerLabel: string;
  supportsPromptParam: boolean;
  category: 'assistant' | 'workspace' | 'engineering';
  agent: AgentFormValues;
}

export const ONE_CLICK_CONNECTORS: ConnectorPreset[] = [
  {
    id: 'fo',
    matchNames: ['fo', 'fo by wajo', 'wajo'],
    providerLabel: 'Fo by Wajo',
    supportsPromptParam: false,
    category: 'assistant',
    agent: {
      name: 'Fo',
      tagline: 'Buys, books, calls, and emails — approval before any spend.',
      description: ROUTING_GUIDANCE.fo,
      capabilities: ['Purchases', 'Bookings', 'Phone Calls', 'Email Errands'],
      availability: 'available',
      maxConcurrentTasks: 3,
      accentColor: 'rose',
      endpointUrl: 'https://mcp.api.wajo.ai/fo',
      connectionType: 'mcp',
    },
  },
  {
    id: 'himalayas',
    matchNames: ['himalayas'],
    providerLabel: 'Himalayas',
    supportsPromptParam: false,
    category: 'assistant',
    agent: {
      name: 'Himalayas',
      tagline: 'Remote job search. Does not apply or contact employers.',
      description: ROUTING_GUIDANCE.jobs,
      capabilities: ['Job Search', 'Remote Roles', 'Listing Rank'],
      availability: 'available',
      maxConcurrentTasks: 4,
      accentColor: 'emerald',
      endpointUrl: 'https://mcp.himalayas.app/mcp',
      connectionType: 'mcp',
    },
  },
  {
    id: 'rss-news',
    matchNames: ['rss news', 'rss feed', 'rss'],
    providerLabel: 'RSS Feed MCP',
    supportsPromptParam: false,
    category: 'assistant',
    agent: {
      name: 'RSS News',
      tagline: 'News and RSS search, one-off or as a Switchboard monitor.',
      description: ROUTING_GUIDANCE.news,
      capabilities: ['News Search', 'RSS Feeds', 'News Summary'],
      availability: 'available',
      maxConcurrentTasks: 4,
      accentColor: 'amber',
      endpointUrl: 'https://rssfeedmcp.dev/mcp',
      connectionType: 'mcp',
    },
  },
  {
    id: 'zinc',
    matchNames: ['zinc'],
    providerLabel: 'Zinc',
    supportsPromptParam: false,
    category: 'assistant',
    agent: {
      name: 'Zinc',
      tagline: 'Backup buyer for a product URL, address, and price cap.',
      description: ROUTING_GUIDANCE.purchase,
      capabilities: ['Amazon Orders', 'Price Cap', 'Order Tracking'],
      availability: 'available',
      maxConcurrentTasks: 2,
      accentColor: 'slate',
      endpointUrl: 'https://mcp.zinc.com/mcp',
      connectionType: 'mcp',
    },
  },
  {
    id: 'muse',
    matchNames: ['muse'],
    providerLabel: 'Muse',
    supportsPromptParam: true,
    category: 'assistant',
    agent: {
      name: 'Muse',
      tagline: 'Writing and advice. Opens in Muse; the result stays there.',
      description: ROUTING_GUIDANCE.muse,
      capabilities: ['Drafting', 'Writing', 'Research Summaries', 'Advice'],
      availability: 'available',
      maxConcurrentTasks: 4,
      accentColor: 'violet',
      endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'grok',
    matchNames: ['grok', 'grokbot'],
    providerLabel: 'xAI Grok',
    supportsPromptParam: true,
    category: 'assistant',
    agent: {
      name: 'Grokbot',
      tagline: 'Fast answers and a second opinion. Opens grok.com; nothing returns here.',
      description: ROUTING_GUIDANCE.grokbot,
      capabilities: ['Fast Answers', 'Brainstorming', 'Second Opinion'],
      availability: 'available',
      maxConcurrentTasks: 5,
      accentColor: 'slate',
      endpointUrl: 'https://grok.com/?q={{prompt}}',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'chatgpt',
    matchNames: ['chatgpt', 'openai', 'gpt'],
    providerLabel: 'OpenAI ChatGPT',
    supportsPromptParam: true,
    category: 'assistant',
    agent: {
      name: 'ChatGPT',
      tagline: 'Generalist problem-solving, structured drafts, and data analysis',
      description:
        'Launches directly into ChatGPT with your routed task pre-filled in the prompt bar. Ideal for brainstorming, structured memos, and versatile day-to-day execution.',
      capabilities: [
        'General Reasoning',
        'Data Analysis',
        'Drafting & Editing',
        'Brainstorming',
        'Workflow Planning',
      ],
      availability: 'available',
      maxConcurrentTasks: 6,
      accentColor: 'emerald',
      endpointUrl: 'https://chatgpt.com/?q={{prompt}}',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'claude',
    matchNames: ['claude', 'anthropic'],
    providerLabel: 'Anthropic Claude',
    supportsPromptParam: true,
    category: 'assistant',
    agent: {
      name: 'Claude',
      tagline: 'Long-form writing, nuanced editorial review, and architecture design',
      description:
        'Opens a new Claude chat pre-populated with your routed task. Excels at clear prose, complex document synthesis, code architecture, and thoughtful tone.',
      capabilities: [
        'Long-Form Writing',
        'Code Architecture',
        'Editorial Review',
        'Document Synthesis',
        'Strategy Memos',
      ],
      availability: 'available',
      maxConcurrentTasks: 5,
      accentColor: 'amber',
      endpointUrl: 'https://claude.ai/new?q={{prompt}}',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'gemini',
    matchNames: ['gemini', 'google gemini'],
    providerLabel: 'Google Gemini',
    supportsPromptParam: false,
    category: 'assistant',
    agent: {
      name: 'Gemini',
      tagline: 'Multimodal synthesis, workspace planning, and fast research',
      description:
        'Copies your routed brief to the clipboard and opens Gemini in one click. Great for cross-functional planning, research overviews, and structured outlines.',
      capabilities: [
        'Multimodal Analysis',
        'Research Synthesis',
        'Workspace Planning',
        'Structured Outlines',
        'Summarization',
      ],
      availability: 'available',
      maxConcurrentTasks: 6,
      accentColor: 'blue',
      endpointUrl: 'https://gemini.google.com/app',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'perplexity',
    matchNames: ['perplexity'],
    providerLabel: 'Perplexity',
    supportsPromptParam: true,
    category: 'assistant',
    agent: {
      name: 'Perplexity',
      tagline: 'Cited web research, vendor comparisons, and fact-checking',
      description:
        'Opens Perplexity Search with your routed query pre-filled so you get cited answers immediately. Best for sourcing statistics, vendor pricing, and market scans.',
      capabilities: [
        'Cited Research',
        'Fact-Checking',
        'Vendor Comparisons',
        'Competitive Scans',
        'Source Discovery',
      ],
      availability: 'available',
      maxConcurrentTasks: 6,
      accentColor: 'blue',
      endpointUrl: 'https://www.perplexity.ai/search?q={{prompt}}',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'copilot',
    matchNames: ['github copilot', 'copilot'],
    providerLabel: 'GitHub Copilot',
    supportsPromptParam: false,
    category: 'engineering',
    agent: {
      name: 'GitHub Copilot',
      tagline: 'Pull request reviews, bug triage, and implementation specs',
      description:
        'Copies the routed engineering brief and launches GitHub Copilot directly. Ideal for debugging steps, PR reviews, test coverage plans, and repo queries.',
      capabilities: [
        'Code Review',
        'Debugging',
        'Pull Requests',
        'Test Planning',
        'Engineering Specs',
      ],
      availability: 'available',
      maxConcurrentTasks: 4,
      accentColor: 'slate',
      endpointUrl: 'https://github.com/copilot',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'notion',
    matchNames: ['notion', 'notion ai'],
    providerLabel: 'Notion AI',
    supportsPromptParam: false,
    category: 'workspace',
    agent: {
      name: 'Notion AI',
      tagline: 'Knowledge base docs, meeting notes, and SOP playbooks',
      description:
        'Copies your task brief and opens your Notion workspace in one click. Great for turning routed tasks into shared team documentation and operational playbooks.',
      capabilities: [
        'Documentation',
        'Meeting Summaries',
        'Operations SOPs',
        'Knowledge Base',
        'Project Briefs',
      ],
      availability: 'available',
      maxConcurrentTasks: 5,
      accentColor: 'slate',
      endpointUrl: 'https://www.notion.so',
      connectionType: 'web_launch',
    },
  },
  {
    id: 'linear',
    matchNames: ['linear'],
    providerLabel: 'Linear',
    supportsPromptParam: false,
    category: 'engineering',
    agent: {
      name: 'Linear',
      tagline: 'Issue triage, sprint scoping, and product engineering tracking',
      description:
        'Copies the routed issue details and launches Linear directly for rapid bug filing, sprint prioritization, and product roadmap tracking.',
      capabilities: [
        'Issue Triage',
        'Sprint Planning',
        'Bug Tracking',
        'Roadmap Scoping',
        'Release Checklists',
      ],
      availability: 'available',
      maxConcurrentTasks: 5,
      accentColor: 'violet',
      endpointUrl: 'https://linear.app',
      connectionType: 'web_launch',
    },
  },
];

export function resolveConnectionType(
  agent: Pick<AgentRecord, 'endpointUrl' | 'connectionType'>,
): AgentConnectionType {
  if (!agent.endpointUrl || !agent.endpointUrl.trim()) {
    return 'none';
  }
  if (
    agent.connectionType === 'webhook' ||
    agent.connectionType === 'web_launch' ||
    agent.connectionType === 'mcp'
  ) {
    return agent.connectionType;
  }
  return 'web_launch';
}

export function buildLaunchUrl(endpointUrl: string, prompt?: string): string | null {
  const raw = endpointUrl.trim();
  if (!raw) return null;

  try {
    let resolved = raw;
    if (resolved.includes('{{prompt}}')) {
      const cleanPrompt = (prompt || '').trim();
      if (cleanPrompt) {
        resolved = resolved.replaceAll('{{prompt}}', encodeURIComponent(cleanPrompt));
      } else {
        // Strip empty query param placeholder cleanly when launching without a specific task
        resolved = resolved.replace(/[?&][^=&]+=\{\{prompt\}\}/g, '').replaceAll('{{prompt}}', '');
      }
    }
    const parsed = new URL(resolved);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getHostDisplay(endpointUrl: string): string {
  try {
    const cleaned = endpointUrl.replaceAll('{{prompt}}', 'task');
    return new URL(cleaned).hostname.replace(/^www\./, '');
  } catch {
    return endpointUrl;
  }
}

export async function copyPromptToClipboard(text: string): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(clean);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function dispatchToAgentWebhook(params: {
  endpointUrl: string;
  agentName: string;
  taskTitle?: string;
  prompt?: string;
  priority?: TaskPriority;
  matchScore?: number;
  isTest?: boolean;
}): Promise<{ ok: boolean; message: string }> {
  const response = await fetch('/api/dispatch-webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await response.json()) as { ok?: boolean; message?: string; error?: string };
  if (!response.ok || !data.ok) {
    throw new Error(data.error || 'Webhook delivery failed.');
  }
  return {
    ok: true,
    message: data.message || `Dispatched to ${params.agentName}.`,
  };
}

export async function inspectMcpServer(
  serverUrl: string,
  authToken?: string,
): Promise<{
  ok: boolean;
  serverName: string;
  serverVersion: string;
  protocolVersion: string;
  tools: { name: string; description: string; inputSchema?: Record<string, unknown> }[];
}> {
  const response = await fetch('/api/mcp/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverUrl, authToken: authToken || undefined }),
  });
  const data = (await response.json()) as {
    ok?: boolean;
    serverName?: string;
    serverVersion?: string;
    protocolVersion?: string;
    tools?: { name: string; description: string; inputSchema?: Record<string, unknown> }[];
    error?: string;
  };
  if (!response.ok || !data.ok) {
    throw new Error(data.error || 'Unable to inspect MCP server.');
  }
  return {
    ok: true,
    serverName: data.serverName || getHostDisplay(serverUrl),
    serverVersion: data.serverVersion || '',
    protocolVersion: data.protocolVersion || '2025-03-26',
    tools: Array.isArray(data.tools) ? data.tools : [],
  };
}

export async function callMcpTool(params: {
  serverUrl: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  authToken?: string;
}): Promise<{ ok: boolean; output: string }> {
  const response = await fetch('/api/mcp/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      serverUrl: params.serverUrl,
      toolName: params.toolName,
      toolArgs: params.toolArgs,
      authToken: params.authToken || undefined,
    }),
  });
  const data = (await response.json()) as { ok?: boolean; output?: string; error?: string };
  if (!response.ok) {
    throw new Error(data.error || 'MCP tool call failed.');
  }
  return {
    ok: Boolean(data.ok),
    output: data.output || '',
  };
}

export function parseMcpConfigSnippet(
  raw: string,
): { name?: string; url: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { error: 'Paste an MCP server URL or mcpServers JSON snippet.' };
  }

  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return { url: trimmed };
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.url === 'string' && parsed.url.trim()) {
      return {
        name: typeof parsed.name === 'string' ? parsed.name.trim() : undefined,
        url: parsed.url.trim(),
      };
    }

    const serversMap =
      (parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? (parsed.mcpServers as Record<string, unknown>)
        : parsed.servers && typeof parsed.servers === 'object'
          ? (parsed.servers as Record<string, unknown>)
          : parsed) as Record<string, unknown>;

    for (const [serverKey, entry] of Object.entries(serversMap)) {
      if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        const candidateUrl =
          typeof record.url === 'string'
            ? record.url
            : typeof record.serverUrl === 'string'
              ? record.serverUrl
              : typeof record.endpoint === 'string'
                ? record.endpoint
                : '';
        if (candidateUrl.trim()) {
          return { name: serverKey, url: candidateUrl.trim() };
        }
        if (typeof record.command === 'string') {
          return {
            error:
              'Local stdio MCP commands cannot run directly from the cloud—provide a remote HTTPS MCP server URL instead.',
          };
        }
      }
    }

    return { error: 'No remote MCP server "url" found in that JSON snippet.' };
  } catch {
    return { error: 'Enter a valid https:// MCP server URL or valid mcpServers JSON.' };
  }
}

export type RecommendationSubtaskKind =
  | 'jobs'
  | 'news'
  | 'purchase'
  | 'message'
  | 'writing'
  | 'general';

export interface PresetRecommendation {
  preset: ConnectorPreset;
  score: number;
  matchedCapabilities: string[];
  protocolLabel: 'MCP' | 'Launch link';
  host: string;
  reason: string;
}

type RecommendationDomain =
  | 'jobs'
  | 'news'
  | 'purchase'
  | 'errand'
  | 'writing'
  | 'research'
  | 'general';

interface PresetRoutingProfile {
  domains: RecommendationDomain[];
  secondaryKinds?: RecommendationSubtaskKind[];
  preference?: Partial<Record<RecommendationSubtaskKind, number>>;
}

const PRESET_ROUTING_PROFILES: Record<string, PresetRoutingProfile> = {
  fo: {
    domains: ['purchase', 'errand'],
    preference: { purchase: 30, message: 30 },
  },
  himalayas: {
    domains: ['jobs'],
    preference: { jobs: 25 },
  },
  'rss-news': {
    domains: ['news'],
    preference: { news: 25 },
  },
  zinc: {
    domains: ['purchase'],
    preference: { purchase: 10 },
  },
  muse: {
    domains: ['writing', 'research'],
    secondaryKinds: ['message'],
    preference: { writing: 25, general: 5 },
  },
  grok: {
    domains: ['research', 'general'],
    secondaryKinds: ['news'],
    preference: { general: 20, writing: 5 },
  },
  chatgpt: {
    domains: ['general', 'writing', 'research'],
    secondaryKinds: ['message', 'jobs'],
    preference: { general: 16, writing: 10 },
  },
  claude: {
    domains: ['writing', 'research', 'general'],
    secondaryKinds: ['message'],
    preference: { writing: 18, general: 8 },
  },
  gemini: {
    domains: ['research', 'general'],
    secondaryKinds: ['news'],
    preference: { general: 12 },
  },
  perplexity: {
    domains: ['research', 'general'],
    secondaryKinds: ['jobs', 'news', 'purchase'],
    preference: { jobs: 10, news: 12, purchase: 6, general: 10 },
  },
  copilot: {
    domains: ['general'],
    preference: { general: 4 },
  },
  notion: {
    domains: ['writing', 'general'],
    preference: { writing: 6, general: 4 },
  },
  linear: {
    domains: ['general'],
    preference: { general: 2 },
  },
};

const RECOMMENDATION_KIND_DOMAIN: Record<RecommendationSubtaskKind, RecommendationDomain> = {
  jobs: 'jobs',
  news: 'news',
  purchase: 'purchase',
  message: 'errand',
  writing: 'writing',
  general: 'general',
};

const CAPABILITY_KIND_PATTERNS: Record<RecommendationSubtaskKind, RegExp> = {
  jobs: /job|remote|role|listing|career|research|discovery/i,
  news: /news|rss|feed|research|summary|fact/i,
  purchase: /purchase|order|amazon|price|cap|vendor|comparison/i,
  message: /email|phone|call|book|errand|draft/i,
  writing: /writ|draft|editorial|doc|synth|memo|advice|summary/i,
  general: /reason|answer|brainstorm|research|analysis|plan|second opinion/i,
};

export function findMatchingAgentForPreset<T extends Pick<AgentRecord, 'id' | 'name'>>(
  preset: ConnectorPreset,
  agents: T[],
): T | undefined {
  return agents.find((agent) => {
    const lowerName = agent.name.trim().toLowerCase();
    const lowerId = agent.id.trim().toLowerCase();
    return (
      lowerId === preset.id ||
      preset.matchNames.includes(lowerName) ||
      preset.matchNames.includes(lowerId)
    );
  });
}

export function recommendPresetsForSubtask(
  kind: RecommendationSubtaskKind,
  instruction: string,
  connectedAgents: Array<{
    id: string;
    name: string;
    endpointUrl?: string;
    connectionType?: AgentConnectionType;
  }>,
  limit = 3,
): PresetRecommendation[] {
  const domain = RECOMMENDATION_KIND_DOMAIN[kind];
  const toolKind = kind === 'jobs' || kind === 'news' || kind === 'purchase' || kind === 'message';
  const instructionTokens = instruction
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);

  const scored: PresetRecommendation[] = [];

  for (const preset of ONE_CLICK_CONNECTORS) {
    const existing = findMatchingAgentForPreset(preset, connectedAgents);
    if (
      existing &&
      resolveConnectionType({
        endpointUrl: existing.endpointUrl || '',
        connectionType: existing.connectionType,
      }) !== 'none'
    ) {
      continue;
    }

    const profile = PRESET_ROUTING_PROFILES[preset.id] ?? { domains: ['general'] };
    const directDomainHit =
      profile.domains.includes(domain) ||
      (kind === 'general' && (profile.domains.includes('general') || profile.domains.includes('research')));
    const secondaryHit = Boolean(profile.secondaryKinds?.includes(kind));

    if (!directDomainHit && !secondaryHit) {
      continue;
    }

    let score = directDomainHit ? 60 : 20;
    const isMcp = preset.agent.connectionType === 'mcp';
    const isLaunch = preset.agent.connectionType === 'web_launch';

    if (toolKind) {
      if (isMcp) score += 30;
      else if (!directDomainHit) score -= 5;
    } else {
      if (isLaunch) score += 20;
    }

    score += profile.preference?.[kind] ?? 0;

    const searchable = `${preset.agent.name} ${preset.agent.tagline} ${preset.agent.description} ${preset.agent.capabilities.join(' ')}`.toLowerCase();
    let keywordBonus = 0;
    for (const token of instructionTokens) {
      if (searchable.includes(token)) {
        keywordBonus += 2;
        if (keywordBonus >= 8) break;
      }
    }
    score += keywordBonus;

    if (score <= 0) continue;

    const pattern = CAPABILITY_KIND_PATTERNS[kind];
    const matched = preset.agent.capabilities.filter((cap) => pattern.test(cap));
    const matchedCapabilities = (matched.length > 0 ? matched : preset.agent.capabilities).slice(0, 2);

    scored.push({
      preset,
      score,
      matchedCapabilities,
      protocolLabel: isMcp ? 'MCP' : 'Launch link',
      host: getHostDisplay(preset.agent.endpointUrl),
      reason: directDomainHit
        ? isMcp
          ? `Runs ${kind} subtasks directly via MCP.`
          : `Covers ${kind} subtasks via launch link.`
        : `Helpful fallback for ${kind} discovery.`,
    });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.preset.agent.name.localeCompare(b.preset.agent.name))
    .slice(0, limit);
}

const DEFAULT_PROVIDERS: ProviderStatusMap = {
  gemini: false,
  openai: false,
  anthropic: false,
  xai: false,
  ollama: false,
};

async function getRunAuthHeaders(
  extraHeaders?: Record<string, string>,
  forceRefresh = false,
): Promise<Record<string, string>> {
  const { auth } = await import('./firebase');
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Authentication required to access task runs.');
  }
  const token = await user.getIdToken(forceRefresh);
  return {
    ...extraHeaders,
    Authorization: `Bearer ${token}`,
  };
}

function dispatchSseBlock(
  rawBlock: string,
  handlers: {
    onSnapshot: (runs: TaskRunRecord[], providers: ProviderStatusMap) => void;
    onRunUpdate: (run: TaskRunRecord) => void;
  },
) {
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of rawBlock.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return;
  const dataText = dataLines.join('\n');

  try {
    if (eventName === 'snapshot') {
      const payload = JSON.parse(dataText) as {
        runs?: TaskRunRecord[];
        providers?: ProviderStatusMap;
      };
      handlers.onSnapshot(
        Array.isArray(payload.runs) ? payload.runs : [],
        payload.providers ?? DEFAULT_PROVIDERS,
      );
    } else if (eventName === 'run_update') {
      const payload = JSON.parse(dataText) as { run?: TaskRunRecord };
      if (payload.run) {
        handlers.onRunUpdate(payload.run);
      }
    }
  } catch {
    // Ignore malformed SSE frame
  }
}

export async function startTaskRun(params: {
  taskId: string;
  taskTitle: string;
  prompt: string;
  priority: TaskPriority;
  matchScore?: number;
  launchedInBrowser?: boolean;
  agent: Pick<
    AgentRecord,
    'id' | 'name' | 'tagline' | 'description' | 'capabilities' | 'endpointUrl' | 'connectionType' | 'maxConcurrentTasks'
  >;
}): Promise<TaskRunRecord> {
  const headers = await getRunAuthHeaders({ 'Content-Type': 'application/json' });
  const response = await fetch('/api/run-task', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      taskId: params.taskId,
      taskTitle: params.taskTitle,
      prompt: params.prompt,
      priority: params.priority,
      matchScore: params.matchScore,
      launchedInBrowser: params.launchedInBrowser,
      agent: {
        id: params.agent.id,
        name: params.agent.name,
        tagline: params.agent.tagline,
        description: params.agent.description,
        capabilities: params.agent.capabilities,
        endpointUrl: params.agent.endpointUrl,
        connectionType: resolveConnectionType(params.agent),
        maxConcurrentTasks: params.agent.maxConcurrentTasks,
      },
    }),
  });
  const data = (await response.json()) as { run?: TaskRunRecord; error?: string };
  if (!response.ok || !data.run) {
    throw new Error(data.error || 'Failed to start agent run.');
  }
  return data.run;
}

export async function cancelTaskRun(taskId: string): Promise<TaskRunRecord | null> {
  const headers = await getRunAuthHeaders();
  const response = await fetch(`/api/runs/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    headers,
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { run?: TaskRunRecord };
  return data.run ?? null;
}

export function subscribeToRunStream(handlers: {
  onSnapshot: (runs: TaskRunRecord[], providers: ProviderStatusMap) => void;
  onRunUpdate: (run: TaskRunRecord) => void;
}): () => void {
  const controller = new AbortController();
  let stopped = false;
  let retryDelayMs = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshedAfter401 = false;

  const scheduleReconnect = () => {
    if (stopped || controller.signal.aborted) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(15000, retryDelayMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect(false);
    }, delay);
  };

  const connect = async (forceRefresh: boolean) => {
    if (stopped || controller.signal.aborted) return;

    let headers: Record<string, string>;
    try {
      headers = await getRunAuthHeaders({ Accept: 'text/event-stream' }, forceRefresh);
    } catch {
      return;
    }

    try {
      const response = await fetch('/api/runs/stream', {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal,
      });

      if (response.status === 401) {
        if (!refreshedAfter401 && !stopped) {
          refreshedAfter401 = true;
          void connect(true);
        }
        return;
      }

      if (!response.ok || !response.body) {
        scheduleReconnect();
        return;
      }

      retryDelayMs = 1000;
      refreshedAfter401 = false;

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!stopped && !controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          dispatchSseBlock(block, handlers);
          boundary = buffer.indexOf('\n\n');
        }
      }

      if (!stopped && !controller.signal.aborted) {
        scheduleReconnect();
      }
    } catch {
      if (!stopped && !controller.signal.aborted) {
        scheduleReconnect();
      }
    }
  };

  void connect(false);

  return () => {
    stopped = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    controller.abort();
  };
}

export async function fetchTaskRuns(): Promise<{ runs: TaskRunRecord[]; hasGeminiKey: boolean }> {
  const headers = await getRunAuthHeaders();
  const response = await fetch('/api/runs', { headers });
  const data = (await response.json()) as { runs?: TaskRunRecord[]; hasGeminiKey?: boolean };
  if (!response.ok) {
    throw new Error('Failed to fetch task runs.');
  }
  return {
    runs: Array.isArray(data.runs) ? data.runs : [],
    hasGeminiKey: Boolean(data.hasGeminiKey),
  };
}

export async function fetchTaskRun(taskId: string): Promise<TaskRunRecord | null> {
  const headers = await getRunAuthHeaders();
  const response = await fetch(`/api/runs/${encodeURIComponent(taskId)}`, { headers });
  if (response.status === 404) {
    return null;
  }
  const data = (await response.json()) as { run?: TaskRunRecord; error?: string };
  if (!response.ok) {
    throw new Error(data.error || 'Failed to fetch task run details.');
  }
  return data.run ?? null;
}

export async function completeTaskRun(taskId: string): Promise<TaskRunRecord | null> {
  const headers = await getRunAuthHeaders();
  const response = await fetch(`/api/runs/${encodeURIComponent(taskId)}/complete`, {
    method: 'POST',
    headers,
  });
  if (!response.ok) return null;
  const data = (await response.json()) as { run?: TaskRunRecord };
  return data.run ?? null;
}

export const QUICK_CONNECTION_STYLES: Record<AgentAccentColor, string> = {
  blue: 'bg-blue-50 text-blue-700 border-blue-200',
  emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  amber: 'bg-amber-50 text-amber-700 border-amber-200',
  violet: 'bg-violet-50 text-violet-700 border-violet-200',
  rose: 'bg-rose-50 text-rose-700 border-rose-200',
  slate: 'bg-slate-100 text-slate-700 border-slate-200',
};
