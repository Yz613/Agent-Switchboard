import {
  buildAgentSystemPrompt,
  extractWebhookReplyText,
  findMentionedPeers,
  pickDefaultBusAgent,
  resolveExecutionMode,
  streamLlmResponse,
  type ChatTurn,
  type ExecutableAgent,
  type ExecutionMode,
  type ProviderKeysInput,
} from './src/lib/agentExecution';
import type { AgentTypingState, BusMessage } from './src/types';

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

interface TaskRunRecord {
  taskId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: 'none' | 'web_launch' | 'webhook' | 'mcp' | 'api';
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: ExecutionMode;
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
const busMessages: BusMessage[] = [];
const typingStates = new Map<string, AgentTypingState>();
const activeChannelControllers = new Map<string, AbortController>();
const sseBusClients = new Set<WritableStreamDefaultWriter<Uint8Array>>();
const sseRunClients = new Set<WritableStreamDefaultWriter<Uint8Array>>();
const textEncoder = new TextEncoder();

const MAX_BUS_MESSAGES = 400;
const SESSION_COOKIE = 'sb_cf_session';

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function broadcastEvent(
  clients: Set<WritableStreamDefaultWriter<Uint8Array>>,
  eventName: string,
  payload: unknown,
) {
  const chunk = textEncoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  for (const writer of [...clients]) {
    writer.write(chunk).catch(() => {
      clients.delete(writer);
    });
  }
}

function upsertBusMessage(msg: BusMessage) {
  const idx = busMessages.findIndex((m) => m.id === msg.id);
  if (idx >= 0) {
    busMessages[idx] = msg;
  } else {
    busMessages.push(msg);
    if (busMessages.length > MAX_BUS_MESSAGES) {
      busMessages.splice(0, busMessages.length - MAX_BUS_MESSAGES);
    }
  }
  broadcastEvent(sseBusClients, 'message_upsert', { message: msg });
}

function setAgentTyping(state: AgentTypingState) {
  const key = `${state.channelId}:${state.agentId}`;
  if (state.status === 'typing') {
    typingStates.set(key, state);
  } else {
    typingStates.delete(key);
  }
  broadcastEvent(sseBusClients, 'agent_typing', state);
}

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

function getEnvKeys(env: Env): ProviderKeysInput {
  return {
    gemini: env.GEMINI_API_KEY?.trim() || undefined,
    openai: env.OPENAI_API_KEY?.trim() || undefined,
    anthropic: env.ANTHROPIC_API_KEY?.trim() || undefined,
    xai: env.XAI_API_KEY?.trim() || undefined,
  };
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

function assertPublicHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'https:' || isBlockedHost(parsed.hostname)) {
    throw new Error('Endpoints must use public https:// URLs.');
  }
  return parsed;
}

async function workerMcpJsonRpc(
  endpointUrl: string,
  method: string,
  params: Record<string, unknown>,
  token?: string,
  sessionId?: string,
): Promise<{ result: Record<string, unknown>; sessionId?: string }> {
  const parsed = assertPublicHttpsUrl(endpointUrl);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(parsed.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`MCP server returned HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }

  const nextSession = res.headers.get('mcp-session-id') || sessionId;
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (last) json = JSON.parse(last) as Record<string, unknown>;
  } else if (text.trim()) {
    json = JSON.parse(text) as Record<string, unknown>;
  }

  if (json.error && typeof json.error === 'object') {
    const msg = (json.error as { message?: string }).message || 'MCP server returned an error.';
    throw new Error(msg);
  }

  return {
    result: (json.result as Record<string, unknown>) || {},
    sessionId: nextSession,
  };
}

async function discoverWorkerMcp(endpointUrl: string, token?: string) {
  const init = await workerMcpJsonRpc(
    endpointUrl,
    'initialize',
    {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'switchboard-worker', version: '1.0.0' },
    },
    token,
  );
  const listed = await workerMcpJsonRpc(endpointUrl, 'tools/list', {}, token, init.sessionId);
  const rawTools = Array.isArray(listed.result.tools) ? listed.result.tools : [];
  const tools = rawTools.map((t: unknown) => {
    const rec = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    return {
      name: String(rec.name || ''),
      description: String(rec.description || ''),
      inputSchema: (rec.inputSchema as Record<string, unknown>) || undefined,
    };
  }).filter((t) => t.name);
  const serverInfo = (init.result.serverInfo as Record<string, unknown>) || {};
  return {
    ok: true,
    serverName: String(serverInfo.name || new URL(endpointUrl).hostname),
    serverVersion: String(serverInfo.version || ''),
    protocolVersion: String(init.result.protocolVersion || '2025-03-26'),
    tools,
    sessionId: init.sessionId,
  };
}

async function callWorkerMcp(
  endpointUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  token?: string,
) {
  const init = await workerMcpJsonRpc(
    endpointUrl,
    'initialize',
    {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'switchboard-worker', version: '1.0.0' },
    },
    token,
  );
  const called = await workerMcpJsonRpc(
    endpointUrl,
    'tools/call',
    { name: toolName, arguments: args },
    token,
    init.sessionId,
  );
  const content = Array.isArray(called.result.content) ? called.result.content : [];
  const textParts = content
    .map((c: unknown) => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
        return (c as { text: string }).text;
      }
      return JSON.stringify(c);
    })
    .filter(Boolean);
  return {
    ok: !called.result.isError,
    text: textParts.join('\n') || JSON.stringify(called.result, null, 2),
  };
}

async function executeAgentInWorker(params: {
  agent: ExecutableAgent;
  prompt: string;
  history: ChatTurn[];
  peers: ExecutableAgent[];
  envKeys: ProviderKeysInput;
  clientKeys?: ProviderKeysInput;
  signal?: AbortSignal;
  onToken: (delta: string) => void;
}): Promise<{ mode: ExecutionMode; output: string }> {
  const resolved = resolveExecutionMode(params.agent, params.envKeys, params.clientKeys);

  if (resolved.mode === 'mcp' && resolved.endpointUrl) {
    const discovered = await discoverWorkerMcp(resolved.endpointUrl, params.agent.mcpToken);
    if (discovered.tools.length === 0) {
      throw new Error(`MCP server at ${resolved.endpointUrl} exposed no tools.`);
    }
    const tool = discovered.tools[0];
    const props = (tool.inputSchema?.properties as Record<string, unknown>) || {};
    const argKey = Object.keys(props).find((k) =>
      /query|prompt|input|message|text|search|q|task/i.test(k),
    ) || Object.keys(props)[0];
    const toolArgs: Record<string, unknown> = argKey ? { [argKey]: params.prompt } : {};
    const res = await callWorkerMcp(resolved.endpointUrl, tool.name, toolArgs, params.agent.mcpToken);
    const out = `[MCP tool: ${tool.name}]\n\n${res.text}`;
    params.onToken(out);
    return { mode: 'mcp', output: out };
  }

  if (resolved.mode === 'webhook' && resolved.endpointUrl) {
    const parsed = assertPublicHttpsUrl(resolved.endpointUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'Switchboard-Webhook/1.0',
    };
    if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;
    const res = await fetch(parsed.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: 'switchboard.agent.message',
        agentId: params.agent.id,
        agentName: params.agent.name,
        prompt: params.prompt,
        text: params.prompt,
        sentAt: new Date().toISOString(),
      }),
      signal: params.signal,
    });
    const rawBody = await res.text();
    if (!res.ok) {
      throw new Error(`Webhook returned HTTP ${res.status}: ${rawBody.slice(0, 240)}`);
    }
    const reply = extractWebhookReplyText(rawBody, res.status) || `Webhook delivered (HTTP ${res.status}).`;
    params.onToken(reply);
    return { mode: 'webhook', output: reply };
  }

  if (
    resolved.mode === 'openai' ||
    resolved.mode === 'anthropic' ||
    resolved.mode === 'gemini' ||
    resolved.mode === 'xai' ||
    resolved.mode === 'ollama' ||
    resolved.mode === 'openai_compatible'
  ) {
    const systemPrompt = buildAgentSystemPrompt(params.agent, params.peers, { allowHandoffs: params.peers.length > 1 });
    const output = await streamLlmResponse({
      mode: resolved.mode,
      apiKey: resolved.apiKey,
      endpointUrl: resolved.endpointUrl,
      model: resolved.model,
      systemInstruction: systemPrompt,
      messages: [...params.history, { role: 'user', content: params.prompt }],
      signal: params.signal ?? new AbortController().signal,
      onDelta: (delta) => params.onToken(delta),
    });
    return { mode: resolved.mode, output };
  }

  throw new Error(
    `${params.agent.name} has no live API key, MCP server, or webhook configured. Add a provider API key in Connections or configure an MCP/Webhook endpoint.`,
  );
}

async function runWorkerBusLoop(params: {
  channelId: string;
  initialTargets: ExecutableAgent[];
  allAgents: ExecutableAgent[];
  initialPrompt: string;
  initialSenderName: string;
  maxHandoffs: number;
  collaborate: boolean;
  rounds: number;
  envKeys: ProviderKeysInput;
  clientKeys?: ProviderKeysInput;
  signal: AbortSignal;
}) {
  const queue: { agent: ExecutableAgent; fromName: string; prompt: string; replyToId?: string }[] = [];

  if (params.collaborate && params.initialTargets.length >= 2) {
    const totalRounds = Math.max(1, Math.min(3, params.rounds));
    for (let r = 0; r < totalRounds; r += 1) {
      for (const agent of params.initialTargets) {
        queue.push({
          agent,
          fromName: r === 0 ? params.initialSenderName : 'Peer Agents',
          prompt:
            r === 0
              ? params.initialPrompt
              : `Review the discussion so far and contribute round ${r + 1}. Build on or challenge the other agents' points.`,
        });
      }
    }
  } else {
    for (const agent of params.initialTargets) {
      queue.push({
        agent,
        fromName: params.initialSenderName,
        prompt: params.initialPrompt,
      });
    }
  }

  let handoffsUsed = 0;

  while (queue.length > 0 && !params.signal.aborted) {
    const step = queue.shift()!;
    const msgId = makeId('msg');
    const startedAt = new Date().toISOString();
    const pendingMsg: BusMessage = {
      id: msgId,
      channelId: params.channelId,
      senderType: 'agent',
      senderId: step.agent.id,
      senderName: step.agent.name,
      senderColor: step.agent.accentColor as BusMessage['senderColor'],
      targetAgentName: step.fromName !== 'You' ? undefined : undefined,
      replyToId: step.replyToId,
      content: '',
      status: 'streaming',
      createdAt: startedAt,
      updatedAt: startedAt,
    };

    upsertBusMessage(pendingMsg);
    setAgentTyping({
      channelId: params.channelId,
      messageId: msgId,
      agentId: step.agent.id,
      agentName: step.agent.name,
      status: 'typing',
      updatedAt: startedAt,
    });

    const channelHistory: ChatTurn[] = busMessages
      .filter((m) => m.channelId === params.channelId && m.id !== msgId && m.content.trim().length > 0)
      .slice(-14)
      .map((m) => ({
        role: m.senderType === 'agent' && m.senderId === step.agent.id ? 'assistant' : 'user',
        content: `[${m.senderName}]: ${m.content}`,
      }));

    try {
      let accumulated = '';
      const result = await executeAgentInWorker({
        agent: step.agent,
        prompt: step.prompt,
        history: channelHistory,
        peers: params.allAgents,
        envKeys: params.envKeys,
        clientKeys: params.clientKeys,
        signal: params.signal,
        onToken: (delta) => {
          accumulated += delta;
          pendingMsg.content = accumulated;
          broadcastEvent(sseBusClients, 'message_delta', {
            channelId: params.channelId,
            messageId: msgId,
            delta,
            content: accumulated,
          });
        },
      });

      pendingMsg.content = result.output;
      pendingMsg.mode = result.mode;
      pendingMsg.status = 'complete';
      pendingMsg.updatedAt = new Date().toISOString();
      upsertBusMessage({ ...pendingMsg });

      if (!params.collaborate && handoffsUsed < params.maxHandoffs && !params.signal.aborted) {
        const mentioned = findMentionedPeers(result.output, params.allAgents, step.agent.id);
        for (const peer of mentioned) {
          if (handoffsUsed >= params.maxHandoffs) break;
          handoffsUsed += 1;
          queue.push({
            agent: peer,
            fromName: step.agent.name,
            prompt: `${step.agent.name} handed off to you:\n\n${result.output}`,
            replyToId: msgId,
          });
        }
      }
    } catch (err) {
      pendingMsg.status = 'error';
      pendingMsg.error = params.signal.aborted
        ? 'Stopped by user.'
        : err instanceof Error
          ? err.message
          : 'Agent execution failed.';
      if (!pendingMsg.content) {
        pendingMsg.content = pendingMsg.error;
      }
      pendingMsg.updatedAt = new Date().toISOString();
      upsertBusMessage({ ...pendingMsg });
    } finally {
      setAgentTyping({
        channelId: params.channelId,
        messageId: msgId,
        agentId: step.agent.id,
        agentName: step.agent.name,
        status: 'idle',
        updatedAt: new Date().toISOString(),
      });
    }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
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

    if (pathname === '/api/mcp/discover' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { endpointUrl?: string; token?: string };
      const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!endpointUrl) return jsonResponse({ ok: false, error: 'endpointUrl is required.' }, 400);
      try {
        const result = await discoverWorkerMcp(endpointUrl, body.token);
        return jsonResponse(result);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'MCP discovery failed.' }, 502);
      }
    }

    if (pathname === '/api/mcp/call' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        endpointUrl?: string;
        toolName?: string;
        arguments?: Record<string, unknown>;
        token?: string;
      };
      const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
      if (!endpointUrl || !toolName) {
        return jsonResponse({ ok: false, error: 'endpointUrl and toolName are required.' }, 400);
      }
      try {
        const result = await callWorkerMcp(endpointUrl, toolName, body.arguments ?? {}, body.token);
        return jsonResponse(result);
      } catch (err) {
        return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'MCP call failed.' }, 502);
      }
    }

    if (pathname === '/api/agents/test' && request.method === 'POST') {
      const started = Date.now();
      const body = (await request.json().catch(() => ({}))) as {
        agent?: ExecutableAgent;
        apiKey?: string;
        mcpToken?: string;
        providerKeys?: ProviderKeysInput;
      };
      const agent = body.agent;
      if (!agent?.name) return jsonResponse({ ok: false, error: 'Agent details are required.' }, 400);
      const mergedAgent: ExecutableAgent = {
        ...agent,
        apiKey: body.apiKey || agent.apiKey,
        mcpToken: body.mcpToken || agent.mcpToken,
      };
      try {
        const resolved = resolveExecutionMode(mergedAgent, getEnvKeys(env), body.providerKeys);
        if (resolved.mode === 'mcp' && resolved.endpointUrl) {
          const discovered = await discoverWorkerMcp(resolved.endpointUrl, mergedAgent.mcpToken);
          return jsonResponse({
            ok: true,
            connectionType: 'mcp',
            latencyMs: Date.now() - started,
            message: `Connected to ${discovered.serverName} (${discovered.tools.length} tool${discovered.tools.length === 1 ? '' : 's'} discovered).`,
            tools: discovered.tools.map((t) => t.name),
          });
        }
        if (resolved.mode === 'webhook' && resolved.endpointUrl) {
          const parsed = assertPublicHttpsUrl(resolved.endpointUrl);
          const res = await fetch(parsed.toString(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'Switchboard-Webhook/1.0' },
            body: JSON.stringify({ event: 'switchboard.connection.test', agentName: mergedAgent.name, sentAt: new Date().toISOString() }),
          });
          if (!res.ok) throw new Error(`Webhook returned HTTP ${res.status}`);
          return jsonResponse({
            ok: true,
            connectionType: 'webhook',
            latencyMs: Date.now() - started,
            message: `Webhook responded with HTTP ${res.status}.`,
          });
        }
        if (
          resolved.mode === 'openai' ||
          resolved.mode === 'anthropic' ||
          resolved.mode === 'gemini' ||
          resolved.mode === 'xai' ||
          resolved.mode === 'ollama' ||
          resolved.mode === 'openai_compatible'
        ) {
          const reply = await streamLlmResponse({
            mode: resolved.mode,
            apiKey: resolved.apiKey,
            endpointUrl: resolved.endpointUrl,
            model: resolved.model,
            systemInstruction: 'Reply with OK and nothing else.',
            messages: [{ role: 'user', content: 'Connection ping.' }],
            signal: new AbortController().signal,
            onDelta: () => {},
          });
          return jsonResponse({
            ok: true,
            connectionType: 'api',
            provider: resolved.mode,
            model: resolved.model,
            latencyMs: Date.now() - started,
            message: `Connected to ${resolved.mode.toUpperCase()} (${resolved.model || 'default'}): "${reply.trim().slice(0, 40)}"`,
          });
        }
        return jsonResponse({
          ok: false,
          connectionType: mergedAgent.connectionType || 'none',
          latencyMs: Date.now() - started,
          message: 'No API key, MCP server, or webhook configured for this agent yet.',
        }, 400);
      } catch (err) {
        return jsonResponse({
          ok: false,
          connectionType: mergedAgent.connectionType || 'none',
          latencyMs: Date.now() - started,
          message: err instanceof Error ? err.message : 'Connection test failed.',
        }, 502);
      }
    }

    if (pathname === '/api/dispatch-webhook' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        return jsonResponse({ error: 'A valid HTTPS webhook URL is required.' }, 400);
      }
      let parsed: URL;
      try {
        parsed = assertPublicHttpsUrl(rawUrl);
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : 'Invalid webhook URL.' }, 400);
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
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      sseRunClients.add(writer);
      const runs = [...taskRuns.values()].sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
      const providers = getProviders(env);
      const snapshot = `event: snapshot\ndata: ${JSON.stringify({ runs, providers, hasGeminiKey: providers.gemini })}\n\n`;
      writer.write(textEncoder.encode(snapshot)).catch(() => sseRunClients.delete(writer));
      request.signal.addEventListener('abort', () => {
        sseRunClients.delete(writer);
        writer.close().catch(() => {});
      });
      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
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
        apiKey?: string;
        mcpToken?: string;
        providerKeys?: ProviderKeysInput;
        agent?: ExecutableAgent;
      };
      const taskId = String(body.taskId || '').trim().slice(0, 128);
      const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
      const prompt = String(body.prompt || '').trim().slice(0, 4000);
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority) ? body.priority : 'medium';
      if (!taskId || !prompt || !body.agent?.id || !body.agent?.name) {
        return jsonResponse({ error: 'taskId, prompt, and agent details are required.' }, 400);
      }

      const startedAt = new Date().toISOString();
      const agent: ExecutableAgent = {
        ...body.agent,
        apiKey: body.apiKey || body.agent.apiKey,
        mcpToken: body.mcpToken || body.agent.mcpToken,
      };
      const resolved = resolveExecutionMode(agent, getEnvKeys(env), body.providerKeys);
      const connType = agent.connectionType || 'none';

      const run: TaskRunRecord = {
        taskId,
        agentId: String(agent.id).slice(0, 128),
        agentName: String(agent.name).slice(0, 60),
        taskTitle,
        prompt,
        priority,
        connectionType: connType,
        endpointUrl: String(agent.endpointUrl || '').trim().slice(0, 300),
        status: resolved.mode === 'web_launch' ? 'launched' : 'running',
        mode: resolved.mode,
        startedAt,
        output: '',
        logs: [{ at: startedAt, message: `Dispatched to ${agent.name} via ${resolved.mode}.` }],
      };
      taskRuns.set(taskId, run);
      broadcastEvent(sseRunClients, 'run_update', { run });

      if (resolved.mode !== 'web_launch') {
        const work = (async () => {
          const t0 = Date.now();
          try {
            let acc = '';
            const res = await executeAgentInWorker({
              agent,
              prompt,
              history: [],
              peers: [],
              envKeys: getEnvKeys(env),
              clientKeys: body.providerKeys,
              onToken: (delta) => {
                acc += delta;
                run.output = acc;
                broadcastEvent(sseRunClients, 'run_update', { run });
              },
            });
            run.mode = res.mode;
            run.output = res.output;
            run.status = 'completed';
            run.completedAt = new Date().toISOString();
            run.durationMs = Date.now() - t0;
            run.logs.push({ at: run.completedAt, message: `Completed via ${res.mode} in ${run.durationMs}ms.` });
          } catch (err) {
            run.status = 'failed';
            run.error = err instanceof Error ? err.message : 'Execution failed.';
            run.completedAt = new Date().toISOString();
            run.durationMs = Date.now() - t0;
            run.logs.push({ at: run.completedAt, message: `Failed: ${run.error}` });
          }
          broadcastEvent(sseRunClients, 'run_update', { run });
        })();
        if (ctx?.waitUntil) ctx.waitUntil(work);
        else void work;
      }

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
      broadcastEvent(sseRunClients, 'run_update', { run });
      return jsonResponse({ run });
    }

    // --- Agent Message Bus ---
    if (pathname === '/api/bus/stream' && request.method === 'GET') {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      sseBusClients.add(writer);
      const snapshot = `event: snapshot\ndata: ${JSON.stringify({ messages: busMessages, typing: [...typingStates.values()] })}\n\n`;
      writer.write(textEncoder.encode(snapshot)).catch(() => sseBusClients.delete(writer));
      request.signal.addEventListener('abort', () => {
        sseBusClients.delete(writer);
        writer.close().catch(() => {});
      });
      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        },
      });
    }

    if (pathname === '/api/bus/messages' && request.method === 'GET') {
      const channelId = url.searchParams.get('channelId');
      const filtered = channelId ? busMessages.filter((m) => m.channelId === channelId) : busMessages;
      return jsonResponse({ messages: filtered, typing: [...typingStates.values()] });
    }

    if (pathname === '/api/bus/send' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        channelId?: string;
        content?: string;
        senderName?: string;
        targetAgentIds?: string[];
        maxHandoffs?: number;
        collaborate?: boolean;
        rounds?: number;
        replyToId?: string;
        agents?: ExecutableAgent[];
        providerKeys?: ProviderKeysInput;
      };
      const channelId = String(body.channelId || 'general').trim().slice(0, 64);
      const content = String(body.content || '').trim();
      const allAgents = Array.isArray(body.agents) ? body.agents : [];
      if (!content) return jsonResponse({ ok: false, error: 'Message content is required.' }, 400);

      const userMessage: BusMessage = {
        id: makeId('msg'),
        channelId,
        senderType: 'user',
        senderId: 'user',
        senderName: String(body.senderName || 'You').slice(0, 60),
        replyToId: body.replyToId,
        content,
        status: 'complete',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      upsertBusMessage(userMessage);

      let targets: ExecutableAgent[] = [];
      if (Array.isArray(body.targetAgentIds) && body.targetAgentIds.length > 0) {
        targets = body.targetAgentIds
          .map((id) => allAgents.find((a) => a.id === id))
          .filter((a): a is ExecutableAgent => Boolean(a));
      } else {
        targets = findMentionedPeers(content, allAgents);
      }
      if (targets.length === 0) {
        const fallback = pickDefaultBusAgent(allAgents, getEnvKeys(env), body.providerKeys);
        if (fallback) targets = [fallback];
      }

      const prevController = activeChannelControllers.get(channelId);
      if (prevController) prevController.abort();
      const controller = new AbortController();
      activeChannelControllers.set(channelId, controller);

      const sessionId = makeId('sess');
      const work = runWorkerBusLoop({
        channelId,
        initialTargets: targets,
        allAgents,
        initialPrompt: content,
        initialSenderName: userMessage.senderName,
        maxHandoffs: Math.max(0, Math.min(6, Number(body.maxHandoffs ?? 4))),
        collaborate: Boolean(body.collaborate),
        rounds: Math.max(1, Math.min(3, Number(body.rounds ?? 2))),
        envKeys: getEnvKeys(env),
        clientKeys: body.providerKeys,
        signal: controller.signal,
      }).finally(() => {
        if (activeChannelControllers.get(channelId) === controller) {
          activeChannelControllers.delete(channelId);
        }
      });

      if (ctx?.waitUntil) ctx.waitUntil(work);
      else void work;

      return jsonResponse({ ok: true, sessionId, userMessage }, 202);
    }

    if (pathname === '/api/bus/forward' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        channelId?: string;
        sourceMessageId?: string;
        targetAgentId?: string;
        note?: string;
        maxHandoffs?: number;
        agents?: ExecutableAgent[];
        providerKeys?: ProviderKeysInput;
      };
      const channelId = String(body.channelId || 'general').trim().slice(0, 64);
      const sourceMsg = busMessages.find((m) => m.id === body.sourceMessageId);
      const allAgents = Array.isArray(body.agents) ? body.agents : [];
      const target = allAgents.find((a) => a.id === body.targetAgentId);
      if (!sourceMsg || !target) {
        return jsonResponse({ ok: false, error: 'Source message and target agent are required.' }, 400);
      }

      const prompt = body.note?.trim()
        ? `${body.note.trim()}\n\nForwarded from ${sourceMsg.senderName}:\n${sourceMsg.content}`
        : `Forwarded from ${sourceMsg.senderName}:\n\n${sourceMsg.content}`;

      const controller = new AbortController();
      activeChannelControllers.set(channelId, controller);
      const sessionId = makeId('sess');
      const work = runWorkerBusLoop({
        channelId,
        initialTargets: [target],
        allAgents,
        initialPrompt: prompt,
        initialSenderName: sourceMsg.senderName,
        maxHandoffs: Math.max(0, Math.min(6, Number(body.maxHandoffs ?? 3))),
        collaborate: false,
        rounds: 1,
        envKeys: getEnvKeys(env),
        clientKeys: body.providerKeys,
        signal: controller.signal,
      });
      if (ctx?.waitUntil) ctx.waitUntil(work);
      else void work;
      return jsonResponse({ ok: true, sessionId }, 202);
    }

    if ((pathname === '/api/bus/inbound' || /^\/api\/agents\/[^/]+\/inbound$/.test(pathname)) && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        channelId?: string;
        agentId?: string;
        agentName?: string;
        content?: string;
        text?: string;
        isTyping?: boolean;
        status?: 'streaming' | 'complete' | 'error';
      };
      const pathAgentId = pathname.startsWith('/api/agents/') ? decodeURIComponent(pathname.split('/')[3] || '') : '';
      const channelId = String(body.channelId || 'general').trim().slice(0, 64);
      const agentId = String(body.agentId || pathAgentId || 'external_agent').trim().slice(0, 128);
      const agentName = String(body.agentName || agentId).trim().slice(0, 60);
      const content = String(body.content ?? body.text ?? '').trim();

      if (typeof body.isTyping === 'boolean') {
        setAgentTyping({
          channelId,
          messageId: makeId('msg'),
          agentId,
          agentName,
          status: body.isTyping ? 'typing' : 'idle',
          updatedAt: new Date().toISOString(),
        });
      }

      if (content) {
        const msg: BusMessage = {
          id: makeId('msg'),
          channelId,
          senderType: 'agent',
          senderId: agentId,
          senderName: agentName,
          content,
          mode: 'webhook',
          status: body.status || 'complete',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        upsertBusMessage(msg);
        return jsonResponse({ ok: true, message: msg });
      }
      return jsonResponse({ ok: true });
    }

    if (/^\/api\/bus\/channels\/[^/]+\/(stop|clear)$/.test(pathname) && request.method === 'POST') {
      const parts = pathname.split('/');
      const channelId = decodeURIComponent(parts[4] || 'general');
      const action = parts[5];
      if (action === 'stop') {
        const controller = activeChannelControllers.get(channelId);
        if (controller) {
          controller.abort();
          activeChannelControllers.delete(channelId);
        }
        return jsonResponse({ ok: true });
      }
      if (action === 'clear') {
        for (let i = busMessages.length - 1; i >= 0; i -= 1) {
          if (busMessages[i].channelId === channelId) busMessages.splice(i, 1);
        }
        broadcastEvent(sseBusClients, 'channel_cleared', { channelId });
        return jsonResponse({ ok: true });
      }
    }

    return env.ASSETS.fetch(request);
  },
};
