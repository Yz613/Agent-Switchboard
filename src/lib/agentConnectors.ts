import {
  AgentAccentColor,
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  ProviderStatusMap,
  TaskPriority,
  TaskRunRecord,
} from '../types.ts';
import { ROUTING_GUIDANCE } from './routingGuidance.ts';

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
    credentials: 'include',
    body: JSON.stringify(params),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    message?: string;
    error?: string;
  };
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
  const response = await fetch('/api/mcp/discover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ endpointUrl: serverUrl, token: authToken || undefined }),
  });
  const data = (await response.json().catch(() => ({}))) as {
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
    credentials: 'include',
    body: JSON.stringify({
      endpointUrl: params.serverUrl,
      toolName: params.toolName,
      arguments: params.toolArgs,
      token: params.authToken || undefined,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    output?: string;
    text?: string;
    error?: string;
  };
  if (!response.ok) {
    throw new Error(data.error || 'MCP tool call failed.');
  }
  return {
    ok: Boolean(data.ok),
    output: data.output || data.text || '',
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

export function findMatchingAgentForPreset(
  preset: ConnectorPreset,
  agents: AgentRecord[],
): AgentRecord | undefined {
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

export async function startTaskRun(params: {
  taskId: string;
  taskTitle: string;
  prompt: string;
  priority: TaskPriority;
  matchScore?: number;
  launchedInBrowser?: boolean;
  mcpToken?: string;
  agent: Pick<
    AgentRecord,
    'id' | 'name' | 'tagline' | 'description' | 'capabilities' | 'endpointUrl' | 'connectionType' | 'maxConcurrentTasks'
  >;
}): Promise<TaskRunRecord> {
  const response = await fetch('/api/run-task', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({
      taskId: params.taskId,
      taskTitle: params.taskTitle,
      prompt: params.prompt,
      priority: params.priority,
      matchScore: params.matchScore,
      launchedInBrowser: params.launchedInBrowser,
      mcpToken: params.mcpToken,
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
  const data = (await response.json().catch(() => ({}))) as { run?: TaskRunRecord; error?: string };
  if (!response.ok || !data.run) {
    throw new Error(data.error || 'Failed to start agent run.');
  }
  return data.run;
}

export async function cancelTaskRun(taskId: string): Promise<TaskRunRecord | null> {
  const response = await fetch(`/api/runs/${encodeURIComponent(taskId)}/cancel`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) return null;
  const data = (await response.json().catch(() => ({}))) as { run?: TaskRunRecord };
  return data.run ?? null;
}

export function subscribeToRunStream(handlers: {
  onSnapshot: (runs: TaskRunRecord[], providers: ProviderStatusMap) => void;
  onRunUpdate: (run: TaskRunRecord) => void;
  onRunChunk?: (taskId: string, output: string) => void;
}): () => void {
  let source: EventSource | null = null;
  let socket: WebSocket | null = null;
  let closed = false;

  const connect = () => {
    if (closed) return;
    // Try Durable Object WebSocket for real-time token streaming & cross-tab push
    if (!socket && typeof window !== 'undefined' && typeof WebSocket !== 'undefined') {
      try {
        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${wsProto}//${window.location.host}/api/live`);
        socket = ws;
        ws.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data)) as { event?: string; data?: Record<string, unknown> };
            if (msg.event === 'run_update' && msg.data?.run) {
              handlers.onRunUpdate(msg.data.run as TaskRunRecord);
            } else if (
              msg.event === 'run_chunk' &&
              typeof msg.data?.taskId === 'string' &&
              typeof msg.data?.output === 'string'
            ) {
              handlers.onRunChunk?.(msg.data.taskId, msg.data.output);
            }
          } catch {
            // Ignore malformed frame
          }
        });
        ws.addEventListener('close', () => {
          if (socket === ws) socket = null;
        });
        ws.addEventListener('error', () => {
          ws.close();
        });
      } catch {
        socket = null;
      }
    }

    if (source) return;
    const next = new EventSource('/api/runs/stream', { withCredentials: true });
    source = next;

    next.addEventListener('snapshot', (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          runs?: TaskRunRecord[];
          providers?: ProviderStatusMap;
        };
        handlers.onSnapshot(
          Array.isArray(payload.runs) ? payload.runs : [],
          payload.providers ?? {
            gemini: false,
            openai: false,
            anthropic: false,
            xai: false,
            ollama: false,
          },
        );
      } catch {
        // Ignore malformed SSE frame
      }
    });

    next.addEventListener('run_update', (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as { run?: TaskRunRecord };
        if (payload.run) {
          handlers.onRunUpdate(payload.run);
        }
      } catch {
        // Ignore malformed SSE frame
      }
    });

    next.addEventListener('run_chunk', (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent).data) as {
          taskId?: string;
          output?: string;
        };
        if (payload.taskId && typeof payload.output === 'string') {
          handlers.onRunChunk?.(payload.taskId, payload.output);
        }
      } catch {
        // Ignore malformed SSE frame
      }
    });
  };

  const disconnect = () => {
    if (source) {
      source.close();
      source = null;
    }
    if (socket) {
      socket.close();
      socket = null;
    }
  };

  const onVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      disconnect();
    } else {
      connect();
    }
  };

  connect();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    closed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    disconnect();
  };
}

export async function fetchTaskRuns(): Promise<{ runs: TaskRunRecord[]; hasGeminiKey: boolean }> {
  const response = await fetch('/api/runs', { credentials: 'include' });
  const data = (await response.json().catch(() => ({}))) as {
    runs?: TaskRunRecord[];
    hasGeminiKey?: boolean;
  };
  if (!response.ok) {
    throw new Error('Failed to fetch task runs.');
  }
  return {
    runs: Array.isArray(data.runs) ? data.runs : [],
    hasGeminiKey: Boolean(data.hasGeminiKey),
  };
}

export async function completeTaskRun(taskId: string): Promise<TaskRunRecord | null> {
  const response = await fetch(`/api/runs/${encodeURIComponent(taskId)}/complete`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) return null;
  const data = (await response.json().catch(() => ({}))) as { run?: TaskRunRecord };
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
