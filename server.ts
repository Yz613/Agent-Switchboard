import 'dotenv/config';
import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ChatTurn,
  ExecutableAgent,
  ExecutionMode,
  ProviderKeysInput,
  buildAgentSystemPrompt,
  describeMissingExecutionConfig,
  extractWebhookReplyText,
  findMentionedPeers,
  isLiveExecutableMode,
  normalizeChatTurns,
  pickDefaultBusAgent,
  resolveExecutionMode,
  streamLlmResponse,
} from './src/lib/agentExecution.ts';
import {
  buildMcpToolArgs,
  chooseAutoRoute,
  generateReplyToken,
  pickMcpToolForPrompt,
  type AgentRoutingInput as HubRoutingInput,
} from './src/lib/hubLogic.ts';
import { callMcpTool, discoverMcpTools } from './src/lib/mcpProxy.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

interface RouteTaskRequestBody {
  prompt?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  agents?: AgentRoutingInput[];
  overrideHints?: OverrideHint[];
}

interface RoutingAlternative {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
}

type RunExecutionStatus = 'queued' | 'running' | 'completed' | 'failed' | 'launched' | 'cancelled';
type RunnerMode = ExecutionMode;
type ConnectionKind = 'none' | 'web_launch' | 'webhook' | 'mcp' | 'api';

interface TaskRunRecord {
  taskId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: ConnectionKind;
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: RunnerMode;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  output?: string;
  error?: string;
  pipelineId?: string;
  pipelineStep?: number;
  pipelineTotal?: number;
  logs: { at: string; message: string }[];
}

interface QueuedRunJob {
  taskId: string;
  agent: ExecutableAgent & {
    id: string;
    name: string;
    tagline: string;
    description: string;
    capabilities: string[];
    endpointUrl: string;
    connectionType: ConnectionKind;
    maxConcurrentTasks: number;
  };
  taskTitle: string;
  prompt: string;
  priority: string;
  matchScore?: number;
  launchedInBrowser?: boolean;
  mode: RunnerMode;
  resolvedApiKey?: string;
  resolvedEndpoint?: string;
  resolvedModel?: string;
  replyBaseUrl?: string;
}

interface BusMessage {
  id: string;
  channelId: string;
  senderType: 'user' | 'agent' | 'system';
  senderId: string;
  senderName: string;
  senderColor?: string;
  targetAgentId?: string;
  targetAgentName?: string;
  content: string;
  status: 'streaming' | 'complete' | 'error';
  mode?: string;
  replyToId?: string;
  handoffDepth?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

interface AgentTypingState {
  channelId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  status: 'typing' | 'idle';
  updatedAt: string;
}

const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);
const VALID_CONNECTION_TYPES = new Set<ConnectionKind>(['none', 'web_launch', 'webhook', 'mcp', 'api']);
const SESSION_COOKIE = 'sb_cf_session';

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

const RUNS_FILE = path.resolve(__dirname, '.switchboard-runs.json');
const BUS_FILE = path.resolve(__dirname, '.switchboard-bus.json');
const MAX_TASK_RUNS = 200;
const MAX_BUS_MESSAGES = 500;
const PERSIST_DEBOUNCE_MS = 250;
const TERMINAL_RUN_STATUSES = new Set<RunExecutionStatus>([
  'completed',
  'failed',
  'cancelled',
  'launched',
]);

let runsFilePath = RUNS_FILE;
let persistDebounceMs = PERSIST_DEBOUNCE_MS;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistDirty = false;
let persistInFlight: Promise<void> | null = null;

let busPersistTimer: ReturnType<typeof setTimeout> | null = null;

const taskRuns = new Map<string, TaskRunRecord>();
const activeControllers = new Map<string, AbortController>();
const runningCountByAgent = new Map<string, number>();
const pendingQueueByAgent = new Map<string, QueuedRunJob[]>();
const sseClients = new Set<Response>();

// Agent Message Bus state
const busMessages: BusMessage[] = [];
const busSseClients = new Set<Response>();
const activeTyping = new Map<string, AgentTypingState>();
const channelControllers = new Map<string, Set<AbortController>>();
const devWorkspaces = new Map<string, { workspace: unknown; updatedAt: number }>();
const devAgentTokens = new Map<string, string>();

function getEnvProviderKeys(): ProviderKeysInput {
  return {
    gemini: process.env.GEMINI_API_KEY?.trim() || undefined,
    openai: process.env.OPENAI_API_KEY?.trim() || undefined,
    anthropic: process.env.ANTHROPIC_API_KEY?.trim() || undefined,
    xai: process.env.XAI_API_KEY?.trim() || undefined,
    ollamaUrl: process.env.OLLAMA_URL?.trim() || undefined,
  };
}

function getConfiguredProviders() {
  const keys = getEnvProviderKeys();
  return {
    gemini: Boolean(keys.gemini),
    openai: Boolean(keys.openai),
    anthropic: Boolean(keys.anthropic),
    xai: Boolean(keys.xai),
    ollama: Boolean(keys.ollamaUrl),
  };
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        result[k] = decodeURIComponent(v);
      } catch {
        result[k] = v;
      }
    }
  }
  return result;
}

function getAuthenticatedUser(req: Request): {
  uid: string;
  email: string;
  displayName: string;
  provider: 'cloudflare_access' | 'cloudflare_session';
} | null {
  const cfHeader = req.headers['cf-access-authenticated-user-email'];
  const cfAccessEmail = typeof cfHeader === 'string' ? cfHeader.trim() : '';
  if (cfAccessEmail) {
    const uid = `cf_${cfAccessEmail.toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
    return {
      uid,
      email: cfAccessEmail,
      displayName: cfAccessEmail.split('@')[0] || 'Workspace Owner',
      provider: 'cloudflare_access',
    };
  }

  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as {
      email?: string;
      displayName?: string;
    };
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

function getRequestOrigin(req: Request): string {
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${process.env.PORT || 3000}`;
  return `${proto}://${host}`;
}

function broadcastRunEvent(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastBusEvent(event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of busSseClients) {
    try {
      client.write(payload);
    } catch {
      busSseClients.delete(client);
    }
  }
}

function persistBusMessages() {
  if (busPersistTimer) return;
  busPersistTimer = setTimeout(() => {
    busPersistTimer = null;
    try {
      const slice = busMessages.slice(-MAX_BUS_MESSAGES);
      const tmp = `${BUS_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(slice), 'utf8');
      fs.renameSync(tmp, BUS_FILE);
    } catch (err) {
      console.warn('Could not persist bus messages:', err);
    }
  }, 400);
  busPersistTimer.unref?.();
}

function loadPersistedBusMessages() {
  try {
    if (!fs.existsSync(BUS_FILE)) return;
    const raw = fs.readFileSync(BUS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as BusMessage[];
    if (Array.isArray(parsed)) {
      for (const msg of parsed.slice(-MAX_BUS_MESSAGES)) {
        if (msg && typeof msg.id === 'string') {
          if (msg.status === 'streaming') msg.status = 'complete';
          busMessages.push(msg);
        }
      }
    }
  } catch (err) {
    console.warn('Could not load persisted bus messages:', err);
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
  persistBusMessages();
  broadcastBusEvent('message_upsert', { message: msg });
}

function setAgentTyping(state: AgentTypingState) {
  const key = `${state.channelId}:${state.agentId}`;
  if (state.status === 'idle') {
    activeTyping.delete(key);
  } else {
    activeTyping.set(key, state);
  }
  broadcastBusEvent('agent_typing', state);
}

function compareRunsByStartedAtDesc(a: TaskRunRecord, b: TaskRunRecord): number {
  if (b.startedAt === a.startedAt) return 0;
  return b.startedAt > a.startedAt ? 1 : -1;
}

function getSortedRuns(): TaskRunRecord[] {
  return [...taskRuns.values()].sort(compareRunsByStartedAtDesc);
}

function toRunSummary(run: TaskRunRecord): TaskRunRecord {
  if (run.output === undefined) return run;
  const { output: _omitted, ...summary } = run;
  return summary;
}

function pruneTaskRuns(maxEntries = MAX_TASK_RUNS): void {
  if (taskRuns.size <= maxEntries) return;

  let overflow = taskRuns.size - maxEntries;
  const terminalRuns: TaskRunRecord[] = [];
  const activeRuns: TaskRunRecord[] = [];

  for (const run of taskRuns.values()) {
    if (TERMINAL_RUN_STATUSES.has(run.status)) {
      terminalRuns.push(run);
    } else {
      activeRuns.push(run);
    }
  }

  terminalRuns.sort((a, b) => compareRunsByStartedAtDesc(b, a));
  for (const run of terminalRuns) {
    if (overflow <= 0) break;
    taskRuns.delete(run.taskId);
    overflow -= 1;
  }

  if (overflow > 0) {
    activeRuns.sort((a, b) => compareRunsByStartedAtDesc(b, a));
    for (const run of activeRuns) {
      if (overflow <= 0) break;
      taskRuns.delete(run.taskId);
      overflow -= 1;
    }
  }
}

function configureRunPersistence(options: { filePath?: string; debounceMs?: number }) {
  if (options.filePath !== undefined) {
    runsFilePath = options.filePath;
  }
  if (options.debounceMs !== undefined) {
    persistDebounceMs = options.debounceMs;
  }
}

function loadPersistedRuns() {
  try {
    if (!fs.existsSync(runsFilePath)) return;
    const raw = fs.readFileSync(runsFilePath, 'utf8');
    const parsed = JSON.parse(raw) as TaskRunRecord[];
    if (Array.isArray(parsed)) {
      for (const run of parsed.slice(0, MAX_TASK_RUNS)) {
        if (run && typeof run.taskId === 'string') {
          if (run.status === 'running' || run.status === 'queued') {
            run.status = 'failed';
            run.error = 'Server restarted before run completed.';
          }
          taskRuns.set(run.taskId, run);
        }
      }
      pruneTaskRuns();
    }
  } catch (err) {
    console.warn('Could not load persisted runs:', err);
  }
}

async function flushPersistedRuns(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  if (persistInFlight) {
    await persistInFlight;
    if (!persistDirty) return;
  }

  if (!persistDirty) return;

  persistInFlight = (async () => {
    while (persistDirty) {
      persistDirty = false;
      if (persistTimer) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      try {
        const items = getSortedRuns().slice(0, MAX_TASK_RUNS);
        const tmpFile = `${runsFilePath}.tmp`;
        await fs.promises.writeFile(tmpFile, JSON.stringify(items), 'utf8');
        await fs.promises.rename(tmpFile, runsFilePath);
      } catch (err) {
        console.warn('Could not persist runs:', err);
      }
    }
  })();

  try {
    await persistInFlight;
  } finally {
    persistInFlight = null;
  }
}

function persistRuns() {
  persistDirty = true;
  if (persistTimer || persistInFlight) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushPersistedRuns();
  }, persistDebounceMs);
  persistTimer.unref?.();
}

function updateRun(run: TaskRunRecord, logMessage?: string) {
  if (logMessage) {
    run.logs.push({ at: new Date().toISOString(), message: logMessage });
  }
  taskRuns.set(run.taskId, run);
  pruneTaskRuns();
  persistRuns();
  broadcastRunEvent('run_update', { run });
}

function isBlockedWebhookHost(host: string): boolean {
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
  const eligible = agents.filter((agent) => agent.availability !== 'offline');
  const candidates = eligible.length > 0 ? eligible : agents;

  const overrideBoostByAgent = new Map<string, number>();
  for (const hint of overrideHints.slice(0, 40)) {
    const hintTerms = termsFor(hint.prompt);
    const overlap = [...taskTerms].filter((t) => hintTerms.has(t)).length;
    if (overlap > 0) {
      const current = overrideBoostByAgent.get(hint.assignedAgentId) ?? 0;
      overrideBoostByAgent.set(hint.assignedAgentId, Math.min(18, current + overlap * 4));
    }
  }

  const ranked = candidates
    .map((agent) => {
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
      };
    })
    .sort(
      (a, b) =>
        b.matchScore - a.matchScore ||
        b.availabilityScore - a.availabilityScore ||
        a.agent.name.localeCompare(b.agent.name),
    );

  const best = ranked[0];
  const matchedSkills = best.hits.slice(0, 3);
  const learnedNote = best.overrideBoost > 0 ? ' (boosted by your past routing preferences)' : '';
  const rationale = matchedSkills.length
    ? `${best.agent.name} matches ${matchedSkills.join(', ')} and has ${best.agent.availability} capacity (${best.agent.activeTaskCount}/${best.agent.maxConcurrentTasks} active tasks)${learnedNote}.`
    : `${best.agent.name} is the best available fit based on its role and current workload${learnedNote}.`;
  const alternatives = ranked.slice(1, 3).map(
    (candidate): RoutingAlternative => ({
      agentId: candidate.agent.id,
      matchScore: candidate.matchScore,
      tradeoffNote: candidate.hits.length
        ? `Also matches ${candidate.hits.slice(0, 2).join(', ')}.`
        : `${candidate.agent.availability} with ${candidate.agent.activeTaskCount}/${candidate.agent.maxConcurrentTasks} active tasks.`,
    }),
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

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  onRetry?: (attempt: number, status: number) => void,
): Promise<globalThis.Response> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal });
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        onRetry?.(attempt, response.status);
        await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt - 1)));
        continue;
      }
      return response;
    } catch (err) {
      if (signal.aborted) throw err;
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 600 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Request failed after retries.');
}

async function executeMcpPrompt(params: {
  endpointUrl: string;
  token?: string;
  prompt: string;
  onLog?: (msg: string) => void;
}): Promise<string> {
  params.onLog?.(`Discovering MCP tools on ${params.endpointUrl}...`);
  const discovered = await discoverMcpTools({
    endpointUrl: params.endpointUrl,
    token: params.token,
  });
  if (!discovered.ok) {
    throw new Error(discovered.error);
  }
  if (discovered.tools.length === 0) {
    throw new Error('The MCP server connected, but did not expose any callable tools.');
  }
  const chosen = pickMcpToolForPrompt(discovered.tools, params.prompt) ?? discovered.tools[0];
  params.onLog?.(`Calling MCP tool "${chosen.name}"...`);

  const args = buildMcpToolArgs(chosen, params.prompt);

  const called = await callMcpTool({
    endpointUrl: params.endpointUrl,
    token: params.token,
    toolName: chosen.name,
    arguments: args,
  });
  if (!called.ok) {
    throw new Error(called.error);
  }
  if (called.isError) {
    throw new Error(called.text || `MCP tool "${chosen.name}" reported an error.`);
  }
  return called.text || `Tool "${chosen.name}" completed with no text output.`;
}

function buildLocalExecutionBrief(
  agent: { name: string; tagline?: string; capabilities?: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
): string {
  const matchedCaps = (agent.capabilities || []).slice(0, 3).join(', ') || 'General execution';
  return [
    `${agent.name} is not connected to a live AI provider, MCP server, or webhook yet.`,
    '',
    `Task: ${taskTitle} (${priority.toUpperCase()})`,
    `Capabilities: ${matchedCaps}`,
    `Request: "${prompt.slice(0, 240)}${prompt.length > 240 ? '...' : ''}"`,
    '',
    'To get live streaming replies from this agent:',
    '• Open Connections and paste an OpenAI, Anthropic, Gemini, xAI, or Ollama key/URL (or set it in .env), OR',
    '• Edit this agent to connect an MCP server, HTTPS Webhook, or OpenAI-compatible API endpoint.',
  ].join('\n');
}

function drainAgentQueue(agentId: string, maxConcurrentTasks: number) {
  const queue = pendingQueueByAgent.get(agentId);
  if (!queue || queue.length === 0) return;

  let active = runningCountByAgent.get(agentId) ?? 0;
  while (active < Math.max(1, maxConcurrentTasks) && queue.length > 0) {
    const nextJob = queue.shift()!;
    active += 1;
    runningCountByAgent.set(agentId, active);
    void executeQueuedJob(nextJob);
  }
}

async function executeQueuedJob(job: QueuedRunJob): Promise<TaskRunRecord | undefined> {
  const run = taskRuns.get(job.taskId);
  if (!run || run.status === 'cancelled') {
    const active = Math.max(0, (runningCountByAgent.get(job.agent.id) ?? 1) - 1);
    runningCountByAgent.set(job.agent.id, active);
    drainAgentQueue(job.agent.id, job.agent.maxConcurrentTasks);
    return run;
  }

  const controller = new AbortController();
  activeControllers.set(job.taskId, controller);
  const timeout = setTimeout(() => controller.abort(), 90000);

  run.status = 'running';
  updateRun(run, `Started execution on ${job.agent.name} (${job.mode} runner).`);

  try {
    if (job.mode === 'mcp') {
      const output = await executeMcpPrompt({
        endpointUrl: job.resolvedEndpoint || job.agent.endpointUrl,
        token: job.agent.mcpToken,
        prompt: job.prompt,
        onLog: (msg) => updateRun(run, msg),
      });
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = new Date(completedAt).getTime() - new Date(run.startedAt).getTime();
      run.output = output.slice(0, 12000);
      updateRun(run, `MCP completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
    } else if (job.mode === 'webhook') {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(job.agent.endpointUrl);
      } catch {
        throw new Error('Invalid webhook URL format.');
      }
      if (parsedUrl.protocol !== 'https:') {
        throw new Error('Webhook endpoints must use https://.');
      }
      if (isBlockedWebhookHost(parsedUrl.hostname)) {
        throw new Error('Private network and localhost webhook targets are not permitted.');
      }

      updateRun(run, `Sending HTTPS POST to ${parsedUrl.hostname}...`);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'Switchboard-Webhook/1.0',
      };
      if (job.resolvedApiKey) headers.Authorization = `Bearer ${job.resolvedApiKey}`;

      const payload = {
        event: 'switchboard.task.dispatched',
        taskId: job.taskId,
        agentId: job.agent.id,
        agentName: job.agent.name,
        replyUrl: job.replyBaseUrl ? `${job.replyBaseUrl}/api/bus/inbound` : undefined,
        task: {
          title: job.taskTitle,
          prompt: job.prompt,
          priority: job.priority,
          matchScore: typeof job.matchScore === 'number' ? job.matchScore : null,
        },
        text: `[Switchboard -> ${job.agent.name}] ${job.taskTitle}\n${job.prompt}`,
        content: `[Switchboard -> ${job.agent.name}] ${job.taskTitle}\n${job.prompt}`,
        sentAt: new Date().toISOString(),
      };

      const upstream = await fetchWithRetry(
        parsedUrl.toString(),
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        },
        controller.signal,
        (attempt, status) => updateRun(run, `Webhook returned HTTP ${status}; retrying (attempt ${attempt + 1})...`),
      );

      const rawText = await upstream.text().catch(() => '');
      if (!upstream.ok) {
        throw new Error(
          `Webhook returned HTTP ${upstream.status}${rawText ? `: ${rawText.slice(0, 240)}` : ''}`,
        );
      }

      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = new Date(completedAt).getTime() - new Date(run.startedAt).getTime();
      run.output = extractWebhookReplyText(rawText, upstream.status);
      updateRun(run, `Webhook responded with HTTP ${upstream.status}.`);
    } else if (
      job.mode === 'gemini' ||
      job.mode === 'openai' ||
      job.mode === 'anthropic' ||
      job.mode === 'xai' ||
      job.mode === 'ollama' ||
      job.mode === 'openai_compatible'
    ) {
      updateRun(run, `Streaming live response from ${job.mode.toUpperCase()} for ${job.agent.name}...`);
      const systemInstruction = buildAgentSystemPrompt(job.agent);
      const userMessage = `Task: ${job.taskTitle}\nPriority: ${job.priority}\n\nRequest:\n${job.prompt}`;
      let lastBroadcastAt = 0;

      const output = await streamLlmResponse({
        mode: job.mode,
        apiKey: job.resolvedApiKey,
        endpointUrl: job.resolvedEndpoint,
        model: job.resolvedModel || job.agent.model,
        systemInstruction,
        messages: [{ role: 'user', content: userMessage }],
        signal: controller.signal,
        onDelta: (_delta, accumulated) => {
          run.output = accumulated.slice(0, 12000);
          const now = Date.now();
          if (now - lastBroadcastAt >= 120) {
            lastBroadcastAt = now;
            broadcastRunEvent('run_update', { run });
          }
        },
      });

      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = new Date(completedAt).getTime() - new Date(run.startedAt).getTime();
      run.output = output.slice(0, 12000);
      updateRun(run, `Completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
    } else if (job.mode === 'web_launch') {
      run.status = 'launched';
      run.output = `Task routed to ${job.agent.name} (${job.agent.endpointUrl}).\n\nPrompt:\n${job.prompt}\n\nTip: Add an API key in Connections (or .env) to stream live replies from ${job.agent.name} right inside Switchboard.`;
      updateRun(
        run,
        job.launchedInBrowser
          ? `Opened ${job.agent.name} in a new tab with your prompt ready.`
          : `Prepared web launch for ${job.agent.name}. Click "Open ${job.agent.name}" to continue.`,
      );
    } else {
      updateRun(run, `No live provider configured for ${job.agent.name}; generated setup guidance.`);
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = new Date(completedAt).getTime() - new Date(run.startedAt).getTime();
      run.output = buildLocalExecutionBrief(job.agent, job.taskTitle, job.prompt, job.priority);
      updateRun(run, 'Execution brief ready.');
    }
  } catch (err) {
    if ((run.status as RunExecutionStatus) !== 'cancelled') {
      const failedAt = new Date().toISOString();
      run.status = controller.signal.aborted ? 'cancelled' : 'failed';
      run.completedAt = failedAt;
      run.durationMs = new Date(failedAt).getTime() - new Date(run.startedAt).getTime();
      run.error = controller.signal.aborted
        ? 'Run cancelled.'
        : err instanceof Error
          ? err.message
          : 'Agent execution failed.';
      updateRun(run, run.status === 'cancelled' ? 'Run cancelled.' : `Error: ${run.error}`);
    }
  } finally {
    clearTimeout(timeout);
    activeControllers.delete(job.taskId);
    const active = Math.max(0, (runningCountByAgent.get(job.agent.id) ?? 1) - 1);
    runningCountByAgent.set(job.agent.id, active);
    drainAgentQueue(job.agent.id, job.agent.maxConcurrentTasks);
  }

  return run;
}

function enqueueTaskRun(
  job: QueuedRunJob,
  meta?: { pipelineId?: string; pipelineStep?: number; pipelineTotal?: number },
): TaskRunRecord {
  const startedAt = new Date().toISOString();
  const active = runningCountByAgent.get(job.agent.id) ?? 0;
  const isQueued = active >= Math.max(1, job.agent.maxConcurrentTasks);

  const run: TaskRunRecord = {
    taskId: job.taskId,
    agentId: job.agent.id,
    agentName: job.agent.name,
    taskTitle: job.taskTitle,
    prompt: job.prompt,
    priority: job.priority,
    connectionType: job.agent.connectionType,
    endpointUrl: job.agent.endpointUrl,
    status: isQueued ? 'queued' : 'running',
    mode: job.mode,
    startedAt,
    pipelineId: meta?.pipelineId,
    pipelineStep: meta?.pipelineStep,
    pipelineTotal: meta?.pipelineTotal,
    logs: [
      {
        at: startedAt,
        message: isQueued
          ? `Queued for ${job.agent.name} (${active}/${job.agent.maxConcurrentTasks} slots busy).`
          : `Dispatched to ${job.agent.name} via ${job.mode} runner.`,
      },
    ],
  };

  taskRuns.set(job.taskId, run);
  pruneTaskRuns();
  persistRuns();
  broadcastRunEvent('run_update', { run });

  const queue = pendingQueueByAgent.get(job.agent.id) ?? [];
  queue.push(job);
  pendingQueueByAgent.set(job.agent.id, queue);
  drainAgentQueue(job.agent.id, job.agent.maxConcurrentTasks);

  return run;
}

function registerChannelController(channelId: string, controller: AbortController) {
  let set = channelControllers.get(channelId);
  if (!set) {
    set = new Set();
    channelControllers.set(channelId, set);
  }
  set.add(controller);
}

function unregisterChannelController(channelId: string, controller: AbortController) {
  const set = channelControllers.get(channelId);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) channelControllers.delete(channelId);
}

function buildChannelHistoryForAgent(channelId: string, agent: ExecutableAgent, limit = 16): ChatTurn[] {
  const recent = busMessages
    .filter((m) => m.channelId === channelId && m.status === 'complete' && m.content.trim())
    .slice(-limit);
  return recent.map((m) => {
    if (m.senderType === 'agent' && m.senderId === agent.id) {
      return { role: 'assistant', content: m.content };
    }
    const prefix =
      m.senderType === 'agent'
        ? `[Message from @${m.senderName}${m.targetAgentName ? ` to @${m.targetAgentName}` : ''}]: `
        : `[User (${m.senderName})]: `;
    return { role: 'user', content: `${prefix}${m.content}` };
  });
}

async function runSingleBusAgentTurn(params: {
  channelId: string;
  agent: ExecutableAgent;
  allAgents: ExecutableAgent[];
  triggerMessage: BusMessage;
  providerKeys?: ProviderKeysInput;
  replyBaseUrl: string;
  handoffDepth: number;
  collaborateMode: boolean;
  controller: AbortController;
}): Promise<BusMessage | null> {
  const {
    channelId,
    agent,
    allAgents,
    triggerMessage,
    providerKeys,
    replyBaseUrl,
    handoffDepth,
    collaborateMode,
    controller,
  } = params;

  if (controller.signal.aborted) return null;

  const resolved = resolveExecutionMode(agent, getEnvProviderKeys(), providerKeys);
  const now = new Date().toISOString();
  const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const outgoing: BusMessage = {
    id: messageId,
    channelId,
    senderType: 'agent',
    senderId: agent.id,
    senderName: agent.name,
    senderColor: agent.accentColor || 'blue',
    targetAgentId: triggerMessage.senderType === 'agent' ? triggerMessage.senderId : undefined,
    targetAgentName: triggerMessage.senderType === 'agent' ? triggerMessage.senderName : undefined,
    content: '',
    status: 'streaming',
    mode: resolved.mode,
    replyToId: triggerMessage.id,
    handoffDepth,
    createdAt: now,
    updatedAt: now,
  };

  upsertBusMessage(outgoing);
  setAgentTyping({
    channelId,
    messageId,
    agentId: agent.id,
    agentName: agent.name,
    status: 'typing',
    updatedAt: now,
  });

  try {
    if (
      resolved.mode === 'gemini' ||
      resolved.mode === 'openai' ||
      resolved.mode === 'anthropic' ||
      resolved.mode === 'xai' ||
      resolved.mode === 'ollama' ||
      resolved.mode === 'openai_compatible'
    ) {
      const envKeys = getEnvProviderKeys();
      const reachablePeers = allAgents.filter(
        (peer) =>
          peer.id !== agent.id &&
          isLiveExecutableMode(resolveExecutionMode(peer, envKeys, providerKeys).mode),
      );
      const systemInstruction = buildAgentSystemPrompt(agent, reachablePeers, {
        allowHandoffs: reachablePeers.length > 0,
        collaborateMode,
      });
      const history = normalizeChatTurns(
        buildChannelHistoryForAgent(channelId, agent),
        triggerMessage.content,
      );
      const fullText = await streamLlmResponse({
        mode: resolved.mode,
        apiKey: resolved.apiKey,
        endpointUrl: resolved.endpointUrl,
        model: resolved.model || agent.model,
        systemInstruction,
        messages: history,
        signal: controller.signal,
        onDelta: (delta, accumulated) => {
          outgoing.content = accumulated.slice(0, 16000);
          outgoing.updatedAt = new Date().toISOString();
          broadcastBusEvent('message_delta', {
            channelId,
            messageId,
            delta,
            content: outgoing.content,
          });
        },
      });
      outgoing.content = fullText || '(No response text returned.)';
      outgoing.status = 'complete';
      outgoing.updatedAt = new Date().toISOString();
    } else if (resolved.mode === 'mcp') {
      outgoing.content = `Connecting to MCP server (${agent.endpointUrl})...`;
      broadcastBusEvent('message_delta', {
        channelId,
        messageId,
        delta: outgoing.content,
        content: outgoing.content,
      });
      const result = await executeMcpPrompt({
        endpointUrl: resolved.endpointUrl || agent.endpointUrl || '',
        token: agent.mcpToken,
        prompt: triggerMessage.content,
        onLog: (step) => {
          outgoing.content = step;
          broadcastBusEvent('message_delta', {
            channelId,
            messageId,
            delta: '',
            content: step,
          });
        },
      });
      outgoing.content = result;
      outgoing.status = 'complete';
      outgoing.updatedAt = new Date().toISOString();
    } else if (resolved.mode === 'webhook') {
      const rawUrl = resolved.endpointUrl || agent.endpointUrl || '';
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' || isBlockedWebhookHost(parsed.hostname)) {
        throw new Error('Webhook endpoints must use a public https:// URL.');
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'Switchboard-Bus/1.0',
      };
      if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;
      const res = await fetchWithRetry(
        parsed.toString(),
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            event: 'switchboard.bus.message',
            channelId,
            messageId,
            replyUrl: `${replyBaseUrl}/api/bus/inbound`,
            from: {
              type: triggerMessage.senderType,
              id: triggerMessage.senderId,
              name: triggerMessage.senderName,
            },
            to: {
              id: agent.id,
              name: agent.name,
            },
            content: triggerMessage.content,
            text: triggerMessage.content,
            sentAt: new Date().toISOString(),
          }),
        },
        controller.signal,
      );
      const rawText = await res.text().catch(() => '');
      if (!res.ok) {
        throw new Error(`Webhook returned HTTP ${res.status}${rawText ? `: ${rawText.slice(0, 200)}` : ''}`);
      }
      outgoing.content = extractWebhookReplyText(rawText, res.status);
      outgoing.status = 'complete';
      outgoing.updatedAt = new Date().toISOString();
    } else {
      outgoing.content = [
        `${agent.name} received your message, but isn't connected to a live AI API, MCP server, or webhook yet.`,
        'Open Connections to paste an OpenAI, Anthropic, Gemini, xAI, or Ollama key/URL (or configure an MCP/Webhook endpoint on this agent) so it can type live replies here.',
      ].join('\n\n');
      outgoing.status = 'complete';
      outgoing.updatedAt = new Date().toISOString();
    }
  } catch (err) {
    outgoing.status = 'error';
    outgoing.error = controller.signal.aborted
      ? 'Stopped by user.'
      : err instanceof Error
        ? err.message
        : 'Agent execution failed.';
    if (!outgoing.content) {
      outgoing.content = `Error: ${outgoing.error}`;
    }
    outgoing.updatedAt = new Date().toISOString();
  } finally {
    setAgentTyping({
      channelId,
      messageId,
      agentId: agent.id,
      agentName: agent.name,
      status: 'idle',
      updatedAt: new Date().toISOString(),
    });
    upsertBusMessage(outgoing);
  }

  return outgoing;
}

async function runBusConversationFlow(params: {
  channelId: string;
  initialMessage: BusMessage;
  initialTargets: ExecutableAgent[];
  allAgents: ExecutableAgent[];
  providerKeys?: ProviderKeysInput;
  replyBaseUrl: string;
  maxHandoffs: number;
  collaborate: boolean;
  rounds: number;
}) {
  const controller = new AbortController();
  registerChannelController(params.channelId, controller);

  try {
    if (params.collaborate && params.initialTargets.length >= 2) {
      const totalRounds = Math.max(1, Math.min(4, params.rounds));
      let lastMessage = params.initialMessage;
      for (let round = 0; round < totalRounds; round += 1) {
        for (const agent of params.initialTargets) {
          if (controller.signal.aborted) return;
          const reply = await runSingleBusAgentTurn({
            channelId: params.channelId,
            agent,
            allAgents: params.allAgents,
            triggerMessage: lastMessage,
            providerKeys: params.providerKeys,
            replyBaseUrl: params.replyBaseUrl,
            handoffDepth: round,
            collaborateMode: true,
            controller,
          });
          if (reply && reply.status === 'complete') {
            lastMessage = reply;
          }
        }
      }
      return;
    }

    // Standard mode: run initial target(s), then follow @AgentName handoffs back and forth
    const queue: Array<{ agent: ExecutableAgent; trigger: BusMessage; depth: number }> =
      params.initialTargets.map((agent) => ({
        agent,
        trigger: params.initialMessage,
        depth: 0,
      }));

    let handoffsExecuted = 0;
    const maxHandoffs = Math.max(0, Math.min(8, params.maxHandoffs));

    while (queue.length > 0 && !controller.signal.aborted) {
      const current = queue.shift()!;
      const reply = await runSingleBusAgentTurn({
        channelId: params.channelId,
        agent: current.agent,
        allAgents: params.allAgents,
        triggerMessage: current.trigger,
        providerKeys: params.providerKeys,
        replyBaseUrl: params.replyBaseUrl,
        handoffDepth: current.depth,
        collaborateMode: false,
        controller,
      });

      if (!reply || reply.status !== 'complete' || controller.signal.aborted) continue;
      if (handoffsExecuted >= maxHandoffs) continue;
      if (/\[DONE\]/i.test(reply.content)) continue;

      const envKeys = getEnvProviderKeys();
      const mentioned = findMentionedPeers(reply.content, params.allAgents, current.agent.id).filter(
        (peer) => isLiveExecutableMode(resolveExecutionMode(peer, envKeys, params.providerKeys).mode),
      );
      for (const nextAgent of mentioned.slice(0, 2)) {
        if (handoffsExecuted >= maxHandoffs) break;
        handoffsExecuted += 1;
        reply.targetAgentId = nextAgent.id;
        reply.targetAgentName = nextAgent.name;
        upsertBusMessage(reply);
        queue.push({ agent: nextAgent, trigger: reply, depth: current.depth + 1 });
      }
    }
  } finally {
    unregisterChannelController(params.channelId, controller);
  }
}

function sanitizeAgentPayload(raw: Record<string, unknown>): ExecutableAgent & {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  endpointUrl: string;
  connectionType: ConnectionKind;
  maxConcurrentTasks: number;
} {
  const conn = typeof raw.connectionType === 'string' && VALID_CONNECTION_TYPES.has(raw.connectionType as ConnectionKind)
    ? (raw.connectionType as ConnectionKind)
    : 'none';
  const validProviders = new Set(['openai', 'anthropic', 'gemini', 'xai', 'ollama', 'openai_compatible']);
  const provider =
    typeof raw.provider === 'string' && validProviders.has(raw.provider)
      ? (raw.provider as ExecutableAgent['provider'])
      : undefined;

  return {
    id: String(raw.id || '').slice(0, 128),
    name: String(raw.name || '').slice(0, 60),
    tagline: String(raw.tagline || '').slice(0, 120),
    description: String(raw.description || '').slice(0, 600),
    capabilities: Array.isArray(raw.capabilities)
      ? raw.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
      : [],
    accentColor: typeof raw.accentColor === 'string' ? raw.accentColor.slice(0, 20) : 'blue',
    endpointUrl: String(raw.endpointUrl || '').trim().slice(0, 300),
    connectionType: conn,
    provider,
    model: typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : undefined,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt.trim().slice(0, 2000) : undefined,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() || undefined : undefined,
    mcpToken: typeof raw.mcpToken === 'string' ? raw.mcpToken.trim() || undefined : undefined,
    maxConcurrentTasks: Math.max(1, Math.min(20, Number(raw.maxConcurrentTasks) || 4)),
  };
}

function createApp() {
  const app = express();

  app.use(express.json({ limit: '512kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, providers: getConfiguredProviders() });
  });

  // Auth routes (matching worker.ts so local dev & Node deployments work seamlessly)
  app.get('/api/auth/me', (req, res) => {
    res.json({ user: getAuthenticatedUser(req) });
  });

  app.post('/api/auth/login', (req, res) => {
    const body = (req.body ?? {}) as { email?: string; displayName?: string };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const displayName =
      (typeof body.displayName === 'string' ? body.displayName.trim() : '') || email.split('@')[0];
    const payload = Buffer.from(
      JSON.stringify({ email, displayName: displayName.slice(0, 100) }),
      'utf8',
    ).toString('base64');
    const uid = `cf_${email.replace(/[^a-z0-9]/g, '_')}`;
    const isHttps = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${encodeURIComponent(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`,
    );
    return res.json({
      user: {
        uid,
        email,
        displayName: displayName.slice(0, 100),
        provider: 'cloudflare_session',
      },
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const isHttps = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`,
    );
    return res.json({ ok: true });
  });

  // Universal Agent Connection Tester
  app.post('/api/agents/test', async (req, res) => {
    const started = Date.now();
    try {
      const body = (req.body ?? {}) as {
        agent?: Record<string, unknown>;
        apiKey?: string;
        mcpToken?: string;
        providerKeys?: ProviderKeysInput;
      };
      if (!body.agent || typeof body.agent !== 'object') {
        return res.status(400).json({ ok: false, error: 'Agent details are required.' });
      }
      const agent = sanitizeAgentPayload(body.agent);
      if (body.apiKey) agent.apiKey = body.apiKey.trim();
      if (body.mcpToken) agent.mcpToken = body.mcpToken.trim();

      const resolved = resolveExecutionMode(agent, getEnvProviderKeys(), body.providerKeys);

      if (resolved.mode === 'mcp') {
        const discovered = await discoverMcpTools({
          endpointUrl: resolved.endpointUrl || agent.endpointUrl,
          token: agent.mcpToken,
        });
        const latencyMs = Date.now() - started;
        if (!discovered.ok) {
          return res.status(502).json({
            ok: false,
            connectionType: 'mcp',
            latencyMs,
            message: discovered.error,
          });
        }
        return res.json({
          ok: true,
          connectionType: 'mcp',
          latencyMs,
          message: `Connected to MCP server (${discovered.tools.length} tool${discovered.tools.length === 1 ? '' : 's'} discovered).`,
          tools: discovered.tools,
        });
      }

      if (resolved.mode === 'webhook') {
        const parsed = new URL(resolved.endpointUrl || agent.endpointUrl);
        if (parsed.protocol !== 'https:' || isBlockedWebhookHost(parsed.hostname)) {
          return res.status(400).json({
            ok: false,
            connectionType: 'webhook',
            latencyMs: Date.now() - started,
            message: 'Webhook URL must be a public https:// endpoint.',
          });
        }
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': 'Switchboard-Webhook/1.0',
        };
        if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;
        const upstream = await fetch(parsed.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            event: 'switchboard.connection.test',
            agentId: agent.id,
            agentName: agent.name,
            replyUrl: `${getRequestOrigin(req)}/api/bus/inbound`,
            message: 'Connection verified from Switchboard.',
            sentAt: new Date().toISOString(),
          }),
          signal: AbortSignal.timeout(10000),
        });
        const latencyMs = Date.now() - started;
        if (!upstream.ok) {
          const snippet = (await upstream.text().catch(() => '')).slice(0, 160);
          return res.status(502).json({
            ok: false,
            connectionType: 'webhook',
            latencyMs,
            message: `Webhook returned HTTP ${upstream.status}${snippet ? `: ${snippet}` : ''}`,
          });
        }
        return res.json({
          ok: true,
          connectionType: 'webhook',
          latencyMs,
          message: `Webhook verified (HTTP ${upstream.status}, ${latencyMs}ms).`,
        });
      }

      if (
        resolved.mode === 'gemini' ||
        resolved.mode === 'openai' ||
        resolved.mode === 'anthropic' ||
        resolved.mode === 'xai' ||
        resolved.mode === 'ollama' ||
        resolved.mode === 'openai_compatible'
      ) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const reply = await streamLlmResponse({
            mode: resolved.mode,
            apiKey: resolved.apiKey,
            endpointUrl: resolved.endpointUrl,
            model: resolved.model || agent.model,
            systemInstruction: `You are ${agent.name}. Reply with a brief 5-word connection confirmation.`,
            messages: [{ role: 'user', content: 'Ping from Switchboard. Reply briefly to confirm connection.' }],
            signal: controller.signal,
            onDelta: () => {},
          });
          const latencyMs = Date.now() - started;
          return res.json({
            ok: true,
            connectionType: 'api',
            provider: resolved.mode,
            model: resolved.model || agent.model,
            latencyMs,
            message: `Live ${resolved.mode.toUpperCase()} connected (${latencyMs}ms): "${reply.slice(0, 80)}"`,
          });
        } finally {
          clearTimeout(timer);
        }
      }

      if (resolved.mode === 'web_launch') {
        return res.json({
          ok: true,
          connectionType: 'web_launch',
          latencyMs: Date.now() - started,
          message: 'Launch link is valid. Add an API key in Connections to stream live replies inside Switchboard.',
        });
      }

      return res.status(400).json({
        ok: false,
        connectionType: agent.connectionType,
        latencyMs: Date.now() - started,
        message: describeMissingExecutionConfig(agent),
      });
    } catch (error) {
      return res.status(502).json({
        ok: false,
        latencyMs: Date.now() - started,
        message: error instanceof Error ? error.message : 'Connection test failed.',
      });
    }
  });

  app.post('/api/route-task', async (req, res) => {
    try {
      const body = (req.body ?? {}) as RouteTaskRequestBody;
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium';

      if (!rawPrompt || rawPrompt.length > 1000) {
        return res.status(400).json({
          error: 'Please enter a task description between 1 and 1,000 characters.',
        });
      }

      if (!Array.isArray(body.agents) || body.agents.length === 0) {
        return res.status(400).json({
          error: 'Connect at least one assistant agent before routing a task.',
        });
      }

      const sanitizedAgents: AgentRoutingInput[] = body.agents
        .slice(0, 50)
        .map((agent) => ({
          id: String(agent.id ?? '').slice(0, 128),
          name: String(agent.name ?? '').slice(0, 60),
          tagline: String(agent.tagline ?? '').slice(0, 120),
          description: String(agent.description ?? '').slice(0, 600),
          capabilities: Array.isArray(agent.capabilities)
            ? agent.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
            : [],
          availability: VALID_AVAILABILITY.has(agent.availability) ? agent.availability : 'available',
          activeTaskCount: Math.max(0, Math.min(999, Number(agent.activeTaskCount) || 0)),
          maxConcurrentTasks: Math.max(1, Math.min(20, Number(agent.maxConcurrentTasks) || 4)),
        }))
        .filter((a) => a.id.length > 0 && a.name.length > 0);

      if (sanitizedAgents.length === 0) {
        return res.status(400).json({
          error: 'No valid assistant agents were supplied for routing.',
        });
      }

      const overrideHints = Array.isArray(body.overrideHints)
        ? body.overrideHints
            .slice(0, 40)
            .filter((h) => h && typeof h.prompt === 'string' && typeof h.assignedAgentId === 'string')
        : [];

      const recommendation = routeLocally(rawPrompt, priority, sanitizedAgents, overrideHints);
      return res.json(recommendation);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected routing error.';
      console.error('Error in POST /api/route-task:', error);
      return res.status(500).json({
        error: `Unable to route task right now: ${message}`,
      });
    }
  });

  app.post('/api/mcp/discover', async (req, res) => {
    const body = (req.body ?? {}) as { endpointUrl?: string; serverUrl?: string; token?: string; authToken?: string };
    const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl : typeof body.serverUrl === 'string' ? body.serverUrl : '';
    const token = typeof body.token === 'string' ? body.token : typeof body.authToken === 'string' ? body.authToken : undefined;
    const discovered = await discoverMcpTools({ endpointUrl, token });
    return res.status(discovered.ok ? 200 : 502).json(discovered);
  });

  app.post('/api/mcp/call', async (req, res) => {
    const body = (req.body ?? {}) as {
      endpointUrl?: string;
      serverUrl?: string;
      token?: string;
      authToken?: string;
      toolName?: string;
      arguments?: Record<string, unknown>;
      toolArgs?: Record<string, unknown>;
    };
    const called = await callMcpTool({
      endpointUrl: typeof body.endpointUrl === 'string' ? body.endpointUrl : typeof body.serverUrl === 'string' ? body.serverUrl : '',
      token: typeof body.token === 'string' ? body.token : typeof body.authToken === 'string' ? body.authToken : undefined,
      toolName: typeof body.toolName === 'string' ? body.toolName : '',
      arguments:
        body.arguments && typeof body.arguments === 'object'
          ? body.arguments
          : body.toolArgs && typeof body.toolArgs === 'object'
            ? body.toolArgs
            : {},
    });
    return res.status(called.ok ? 200 : 502).json(called);
  });

  app.post('/api/dispatch-webhook', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        endpointUrl?: string;
        agentName?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        matchScore?: number;
        isTest?: boolean;
      };

      const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
      if (!rawUrl || rawUrl.length > 300) {
        return res.status(400).json({ error: 'A valid HTTPS webhook URL is required.' });
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return res.status(400).json({ error: 'Invalid webhook URL format.' });
      }

      if (parsedUrl.protocol !== 'https:') {
        return res.status(400).json({ error: 'Webhook endpoints must use https://.' });
      }

      if (isBlockedWebhookHost(parsedUrl.hostname)) {
        return res.status(400).json({
          error: 'Private network and localhost webhook targets are not permitted.',
        });
      }

      const isTest = Boolean(body.isTest);
      const replyUrl = `${getRequestOrigin(req)}/api/bus/inbound`;
      const payload = isTest
        ? {
            event: 'switchboard.connection.test',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
            replyUrl,
            message: 'Connection verified from Switchboard.',
            sentAt: new Date().toISOString(),
          }
        : {
            event: 'switchboard.task.dispatched',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
            replyUrl,
            task: {
              title: String(body.taskTitle || 'Assigned Task').slice(0, 160),
              prompt: String(body.prompt || '').slice(0, 1000),
              priority: String(body.priority || 'medium'),
              matchScore: typeof body.matchScore === 'number' ? body.matchScore : null,
            },
            text: `[Switchboard -> ${String(body.agentName || 'Agent').slice(0, 60)}] ${String(body.taskTitle || 'Task').slice(0, 160)}\n${String(body.prompt || '').slice(0, 1000)}`,
            content: `[Switchboard -> ${String(body.agentName || 'Agent').slice(0, 60)}] ${String(body.taskTitle || 'Task').slice(0, 160)}\n${String(body.prompt || '').slice(0, 1000)}`,
            sentAt: new Date().toISOString(),
          };

      const upstream = await fetch(parsedUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Switchboard-Webhook/1.0',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });

      if (!upstream.ok) {
        const snippet = (await upstream.text().catch(() => '')).slice(0, 180);
        return res.status(502).json({
          error: `Endpoint returned HTTP ${upstream.status}${snippet ? `: ${snippet}` : ''}`,
          statusCode: upstream.status,
        });
      }

      return res.json({
        ok: true,
        statusCode: upstream.status,
        message: isTest
          ? `Webhook responded with HTTP ${upstream.status}.`
          : `Dispatched to ${String(body.agentName || 'agent')} (HTTP ${upstream.status}).`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to reach webhook endpoint.';
      return res.status(502).json({
        error: `Webhook delivery failed: ${message}`,
      });
    }
  });

  app.get('/api/workspace', (req, res) => {
    const user = getAuthenticatedUser(req);
    const key = user?.uid || 'local';
    const stored = devWorkspaces.get(key);
    return res.json({
      workspace: stored?.workspace ?? null,
      updatedAt: stored?.updatedAt ?? 0,
    });
  });

  app.put('/api/workspace', (req, res) => {
    const user = getAuthenticatedUser(req);
    const key = user?.uid || 'local';
    const body = (req.body ?? {}) as { workspace?: unknown; updatedAt?: unknown };
    const updatedAt = Number(body.updatedAt);
    if (!body.workspace || typeof body.workspace !== 'object' || !Number.isFinite(updatedAt)) {
      return res.status(400).json({ ok: false, error: 'workspace and updatedAt are required.' });
    }
    const existing = devWorkspaces.get(key);
    if (existing && updatedAt < existing.updatedAt) {
      return res.status(409).json({ ok: false, stale: true, updatedAt: existing.updatedAt });
    }
    devWorkspaces.set(key, { workspace: body.workspace, updatedAt });
    return res.json({ ok: true, updatedAt });
  });

  app.get('/api/hub/agents/:agentId/hook', (req, res) => {
    const agentId = String(req.params.agentId || '').slice(0, 128);
    let token = devAgentTokens.get(agentId);
    if (!token) {
      token = generateReplyToken();
      devAgentTokens.set(agentId, token);
    }
    return res.json({
      url: `${getRequestOrigin(req)}/api/agents/${encodeURIComponent(agentId)}/inbound`,
      token,
    });
  });

  app.post('/api/hub/agents/:agentId/hook/rotate', (req, res) => {
    const agentId = String(req.params.agentId || '').slice(0, 128);
    const token = generateReplyToken();
    devAgentTokens.set(agentId, token);
    return res.json({
      url: `${getRequestOrigin(req)}/api/agents/${encodeURIComponent(agentId)}/inbound`,
      token,
    });
  });

  // --- LIVE AGENT MESSAGE BUS ENDPOINTS ---

  app.get('/api/bus/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        messages: busMessages.slice(-200),
        typing: [...activeTyping.values()],
      })}\n\n`,
    );

    busSseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        busSseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      busSseClients.delete(res);
    });
  });

  app.get('/api/bus/messages', (req, res) => {
    const channelId = typeof req.query.channelId === 'string' ? req.query.channelId : '';
    const filtered = channelId
      ? busMessages.filter((m) => m.channelId === channelId)
      : busMessages;
    res.json({
      messages: filtered.slice(-200),
      typing: [...activeTyping.values()],
    });
  });

  app.post('/api/bus/send', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        channelId?: string;
        content?: string;
        senderName?: string;
        targetAgentIds?: string[];
        maxHandoffs?: number;
        collaborate?: boolean;
        rounds?: number;
        replyToId?: string;
        agents?: Record<string, unknown>[];
        providerKeys?: ProviderKeysInput;
      };

      const channelId = String(body.channelId || 'general').trim().slice(0, 80) || 'general';
      const content = String(body.content || '').trim().slice(0, 4000);
      if (!content) {
        return res.status(400).json({ ok: false, error: 'Message content is required.' });
      }

      const allAgents = Array.isArray(body.agents)
        ? body.agents
            .slice(0, 50)
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
            .map(sanitizeAgentPayload)
            .filter((a) => a.id && a.name)
        : [];

      if (allAgents.length === 0) {
        return res.status(400).json({ ok: false, error: 'Connect at least one agent first.' });
      }

      // Resolve target agents: explicit targetAgentIds > @mentions > smart auto-route > local fallback
      let targets: typeof allAgents = [];
      let autoRouteNote: string | null = null;
      if (Array.isArray(body.targetAgentIds) && body.targetAgentIds.length > 0) {
        const wanted = new Set(body.targetAgentIds);
        targets = allAgents.filter((a) => wanted.has(a.id));
      }
      if (targets.length === 0) {
        targets = findMentionedPeers(content, allAgents);
      }
      if (targets.length === 0) {
        const availability: Record<string, HubRoutingInput['availability']> = {};
        for (const rawAgent of Array.isArray(body.agents) ? body.agents : []) {
          const rec = rawAgent as Record<string, unknown>;
          const id = typeof rec.id === 'string' ? rec.id : '';
          const avail = rec.availability;
          if (id && (avail === 'busy' || avail === 'offline')) {
            availability[id] = avail;
          }
        }
        const route = chooseAutoRoute(content, allAgents, getEnvProviderKeys(), body.providerKeys, availability);
        if (route.kind === 'routed') {
          const matched = allAgents.find((a) => a.id === route.agent.id);
          if (matched) {
            targets = [matched];
            autoRouteNote = route.note;
          }
        }
      }
      if (targets.length === 0) {
        const fallback = pickDefaultBusAgent(allAgents, getEnvProviderKeys(), body.providerKeys);
        if (fallback) targets = [fallback];
      }

      const now = new Date().toISOString();
      const userMessage: BusMessage = {
        id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        channelId,
        senderType: 'user',
        senderId: 'user',
        senderName: String(body.senderName || 'You').slice(0, 60),
        targetAgentId: targets.length === 1 ? targets[0].id : undefined,
        targetAgentName: targets.length === 1 ? targets[0].name : targets.map((t) => t.name).join(', '),
        content,
        status: 'complete',
        replyToId: typeof body.replyToId === 'string' ? body.replyToId : undefined,
        createdAt: now,
        updatedAt: now,
      };

      upsertBusMessage(userMessage);
      if (autoRouteNote) {
        const noteAt = new Date().toISOString();
        upsertBusMessage({
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          channelId,
          senderType: 'system',
          senderId: 'switchboard',
          senderName: 'Switchboard',
          replyToId: userMessage.id,
          content: autoRouteNote,
          status: 'complete',
          createdAt: noteAt,
          updatedAt: noteAt,
        });
      }

      const sessionId = `sess_${Date.now()}`;
      const replyBaseUrl = getRequestOrigin(req);

      void runBusConversationFlow({
        channelId,
        initialMessage: userMessage,
        initialTargets: targets,
        allAgents,
        providerKeys: body.providerKeys,
        replyBaseUrl,
        maxHandoffs: typeof body.maxHandoffs === 'number' ? body.maxHandoffs : 4,
        collaborate: Boolean(body.collaborate),
        rounds: typeof body.rounds === 'number' ? body.rounds : 2,
      });

      return res.status(202).json({ ok: true, sessionId, userMessage });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to send bus message.',
      });
    }
  });

  app.post('/api/bus/forward', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        channelId?: string;
        sourceMessageId?: string;
        targetAgentId?: string;
        note?: string;
        maxHandoffs?: number;
        agents?: Record<string, unknown>[];
        providerKeys?: ProviderKeysInput;
      };

      const channelId = String(body.channelId || 'general').trim().slice(0, 80) || 'general';
      const source = busMessages.find((m) => m.id === body.sourceMessageId);
      if (!source) {
        return res.status(404).json({ ok: false, error: 'Source message not found.' });
      }

      const allAgents = Array.isArray(body.agents)
        ? body.agents
            .slice(0, 50)
            .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
            .map(sanitizeAgentPayload)
            .filter((a) => a.id && a.name)
        : [];

      const target = allAgents.find((a) => a.id === body.targetAgentId);
      if (!target) {
        return res.status(400).json({ ok: false, error: 'Target agent not found.' });
      }

      const now = new Date().toISOString();
      const handoffNote = typeof body.note === 'string' && body.note.trim() ? `${body.note.trim()}\n\n` : '';
      const relayMessage: BusMessage = {
        id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        channelId,
        senderType: 'system',
        senderId: 'switchboard',
        senderName: 'Switchboard Relay',
        targetAgentId: target.id,
        targetAgentName: target.name,
        content: `${handoffNote}Forwarded from ${source.senderName} to @${target.name}:\n\n${source.content}`,
        status: 'complete',
        replyToId: source.id,
        createdAt: now,
        updatedAt: now,
      };
      upsertBusMessage(relayMessage);

      const sessionId = `fwd_${Date.now()}`;
      void runBusConversationFlow({
        channelId,
        initialMessage: relayMessage,
        initialTargets: [target],
        allAgents,
        providerKeys: body.providerKeys,
        replyBaseUrl: getRequestOrigin(req),
        maxHandoffs: typeof body.maxHandoffs === 'number' ? body.maxHandoffs : 3,
        collaborate: false,
        rounds: 1,
      });

      return res.status(202).json({ ok: true, sessionId });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to forward message.',
      });
    }
  });

  // Inbound callback endpoint for external agents (webhooks, bots, scripts) to push live typing & messages
  const handleInbound = (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      channelId?: string;
      messageId?: string;
      agentId?: string;
      agentName?: string;
      fromAgentId?: string;
      fromAgentName?: string;
      targetAgentId?: string;
      targetAgentName?: string;
      type?: 'typing' | 'delta' | 'message' | 'error';
      content?: string;
      delta?: string;
      text?: string;
      status?: 'typing' | 'idle';
    };

    const channelId = String(body.channelId || 'general').trim().slice(0, 80) || 'general';
    const agentId = String(req.params.agentId || body.agentId || body.fromAgentId || 'external-agent').slice(0, 128);
    const agentName = String(body.agentName || body.fromAgentName || agentId).slice(0, 60);
    const now = new Date().toISOString();

    if (body.type === 'typing') {
      setAgentTyping({
        channelId,
        messageId: String(body.messageId || `ext_${agentId}`),
        agentId,
        agentName,
        status: body.status === 'idle' ? 'idle' : 'typing',
        updatedAt: now,
      });
      return res.json({ ok: true });
    }

    if (body.type === 'delta' && body.messageId) {
      const existing = busMessages.find((m) => m.id === body.messageId);
      const chunk = String(body.delta ?? body.content ?? body.text ?? '');
      if (existing) {
        existing.content = `${existing.content}${chunk}`.slice(0, 16000);
        existing.updatedAt = now;
        broadcastBusEvent('message_delta', {
          channelId,
          messageId: existing.id,
          delta: chunk,
          content: existing.content,
        });
        return res.json({ ok: true, messageId: existing.id });
      }
      const created: BusMessage = {
        id: String(body.messageId).slice(0, 128),
        channelId,
        senderType: 'agent',
        senderId: agentId,
        senderName: agentName,
        targetAgentId: body.targetAgentId,
        targetAgentName: body.targetAgentName,
        content: chunk.slice(0, 16000),
        status: 'streaming',
        mode: 'webhook',
        createdAt: now,
        updatedAt: now,
      };
      upsertBusMessage(created);
      return res.json({ ok: true, messageId: created.id });
    }

    const content = String(body.content ?? body.text ?? '').trim().slice(0, 16000);
    if (!content) {
      return res.status(400).json({ ok: false, error: 'Inbound message requires content or text.' });
    }

    const messageId = String(body.messageId || `ext_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`).slice(0, 128);
    const msg: BusMessage = {
      id: messageId,
      channelId,
      senderType: 'agent',
      senderId: agentId,
      senderName: agentName,
      targetAgentId: body.targetAgentId,
      targetAgentName: body.targetAgentName,
      content,
      status: body.type === 'error' ? 'error' : 'complete',
      mode: 'webhook',
      createdAt: now,
      updatedAt: now,
    };
    setAgentTyping({ channelId, messageId, agentId, agentName, status: 'idle', updatedAt: now });
    upsertBusMessage(msg);
    return res.status(201).json({ ok: true, message: msg });
  };

  app.post('/api/bus/inbound', handleInbound);
  app.post('/api/agents/:agentId/inbound', handleInbound);

  app.post('/api/bus/channels/:channelId/stop', (req, res) => {
    const channelId = req.params.channelId;
    const set = channelControllers.get(channelId);
    if (set) {
      for (const ctrl of set) ctrl.abort();
      channelControllers.delete(channelId);
    }
    for (const [key, state] of activeTyping.entries()) {
      if (state.channelId === channelId) {
        activeTyping.delete(key);
        broadcastBusEvent('agent_typing', { ...state, status: 'idle', updatedAt: new Date().toISOString() });
      }
    }
    return res.json({ ok: true });
  });

  app.post('/api/bus/channels/:channelId/clear', (req, res) => {
    const channelId = req.params.channelId;
    for (let i = busMessages.length - 1; i >= 0; i -= 1) {
      if (busMessages[i].channelId === channelId) {
        busMessages.splice(i, 1);
      }
    }
    persistBusMessages();
    broadcastBusEvent('channel_cleared', { channelId });
    return res.json({ ok: true });
  });

  // --- TASK RUNS ENDPOINTS ---

  app.get('/api/runs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const runs = getSortedRuns().map(toRunSummary);
    const providers = getConfiguredProviders();
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        runs,
        providers,
        hasGeminiKey: providers.gemini,
      })}\n\n`,
    );

    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  app.get('/api/runs', (_req, res) => {
    const runs = getSortedRuns().map(toRunSummary);
    const providers = getConfiguredProviders();
    res.json({
      runs,
      providers,
      hasGeminiKey: providers.gemini,
    });
  });

  app.get('/api/runs/:taskId', (req, res) => {
    const run = taskRuns.get(req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/complete', (req, res) => {
    const run = taskRuns.get(req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const now = new Date().toISOString();
    run.status = 'completed';
    run.completedAt = now;
    run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
    updateRun(run, 'Marked completed by user.');
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/cancel', (req, res) => {
    const run = taskRuns.get(req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const controller = activeControllers.get(req.params.taskId);
    if (controller) {
      controller.abort();
    }
    const queue = pendingQueueByAgent.get(run.agentId);
    if (queue) {
      const idx = queue.findIndex((j) => j.taskId === req.params.taskId);
      if (idx >= 0) queue.splice(idx, 1);
    }
    const now = new Date().toISOString();
    run.status = 'cancelled';
    run.completedAt = now;
    run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
    run.error = 'Cancelled by user.';
    updateRun(run, 'Cancelled by user.');
    return res.json({ run });
  });

  app.post('/api/run-task', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        taskId?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        matchScore?: number;
        launchedInBrowser?: boolean;
        apiKey?: string;
        mcpToken?: string;
        providerKeys?: ProviderKeysInput;
        agent?: Record<string, unknown>;
      };

      const taskId = String(body.taskId || '').trim().slice(0, 128);
      const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium';

      if (!taskId || !prompt || !body.agent || typeof body.agent !== 'object') {
        return res.status(400).json({ error: 'taskId, prompt, and agent details are required.' });
      }

      const agent = sanitizeAgentPayload(body.agent);
      if (!agent.id || !agent.name) {
        return res.status(400).json({ error: 'Agent id and name are required.' });
      }
      if (body.apiKey) agent.apiKey = body.apiKey.trim();
      if (body.mcpToken) agent.mcpToken = body.mcpToken.trim();

      const resolved = resolveExecutionMode(agent, getEnvProviderKeys(), body.providerKeys);
      const run = enqueueTaskRun({
        taskId,
        agent,
        taskTitle,
        prompt,
        priority,
        matchScore: body.matchScore,
        launchedInBrowser: body.launchedInBrowser,
        mode: resolved.mode,
        resolvedApiKey: resolved.apiKey,
        resolvedEndpoint: resolved.endpointUrl,
        resolvedModel: resolved.model,
        replyBaseUrl: getRequestOrigin(req),
      });

      return res.status(202).json({ run });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected run error.';
      console.error('Error in POST /api/run-task:', error);
      return res.status(500).json({ error: `Unable to start task run: ${message}` });
    }
  });

  app.post('/api/run-pipeline', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        prompt?: string;
        priority?: string;
        providerKeys?: ProviderKeysInput;
        steps?: {
          taskId: string;
          taskTitle: string;
          agent: Record<string, unknown>;
        }[];
      };

      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium';

      if (!prompt || !Array.isArray(body.steps) || body.steps.length < 2) {
        return res.status(400).json({ error: 'A prompt and at least 2 pipeline steps are required.' });
      }

      const pipelineId = `pipe_${Date.now()}`;
      const steps = body.steps.slice(0, 5);
      const replyBaseUrl = getRequestOrigin(req);
      res.status(202).json({ pipelineId, stepCount: steps.length });

      void (async () => {
        let previousOutput = '';
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const prevName = i > 0 ? String(steps[i - 1].agent?.name || 'previous agent') : '';
          const stepPrompt =
            i === 0
              ? prompt
              : `${prompt}\n\n--- Output from previous step (${prevName}) ---\n${previousOutput}`;

          const agent = sanitizeAgentPayload(step.agent || {});
          const resolved = resolveExecutionMode(agent, getEnvProviderKeys(), body.providerKeys);
          const startedAt = new Date().toISOString();
          const run: TaskRunRecord = {
            taskId: step.taskId,
            agentId: agent.id,
            agentName: agent.name,
            taskTitle: step.taskTitle,
            prompt: stepPrompt.slice(0, 4000),
            priority,
            connectionType: agent.connectionType,
            endpointUrl: agent.endpointUrl,
            status: 'running',
            mode: resolved.mode,
            startedAt,
            pipelineId,
            pipelineStep: i + 1,
            pipelineTotal: steps.length,
            logs: [{ at: startedAt, message: `Pipeline step ${i + 1}/${steps.length} started on ${agent.name}.` }],
          };
          taskRuns.set(step.taskId, run);
          pruneTaskRuns();
          persistRuns();
          broadcastRunEvent('run_update', { run });

          const finished = await executeQueuedJob({
            taskId: step.taskId,
            agent,
            taskTitle: step.taskTitle,
            prompt: stepPrompt,
            priority,
            mode: resolved.mode,
            resolvedApiKey: resolved.apiKey,
            resolvedEndpoint: resolved.endpointUrl,
            resolvedModel: resolved.model,
            replyBaseUrl,
          });

          if (!finished || finished.status === 'failed' || finished.status === 'cancelled') {
            break;
          }
          previousOutput = finished.output || '';
        }
      })();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to start pipeline.';
      return res.status(500).json({ error: message });
    }
  });

  return app;
}

async function startServer() {
  loadPersistedRuns();
  loadPersistedBusMessages();
  const app = createApp();
  const port = Number(process.env.PORT) || 3000;

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Switchboard server listening on http://0.0.0.0:${port}`);
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed SSE responses
      }
    }
    sseClients.clear();
    for (const client of busSseClients) {
      try {
        client.end();
      } catch {
        // Ignore
      }
    }
    busSseClients.clear();
    void flushPersistedRuns().finally(() => {
      server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 1000).unref();
    });
  };

  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  startServer().catch((err) => {
    console.error('Failed to start Switchboard server:', err);
    process.exit(1);
  });
}

export {
  MAX_TASK_RUNS,
  PERSIST_DEBOUNCE_MS,
  compareRunsByStartedAtDesc,
  configureRunPersistence,
  createApp,
  flushPersistedRuns,
  loadPersistedRuns,
  persistRuns,
  pruneTaskRuns,
  taskRuns,
  toRunSummary,
  updateRun,
};
export type { RunExecutionStatus, RunnerMode, TaskRunRecord };
