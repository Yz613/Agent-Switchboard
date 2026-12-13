import 'dotenv/config';
import express, { NextFunction, Request, Response } from 'express';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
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
type RunnerMode = 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama' | 'webhook' | 'web_launch' | 'local';

interface TaskRunRecord {
  taskId: string;
  ownerId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: 'none' | 'web_launch' | 'webhook';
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
  ownerId: string;
  agent: {
    id: string;
    name: string;
    tagline: string;
    description: string;
    capabilities: string[];
    endpointUrl: string;
    connectionType: 'none' | 'web_launch' | 'webhook';
    maxConcurrentTasks: number;
  };
  taskTitle: string;
  prompt: string;
  priority: string;
  matchScore?: number;
  launchedInBrowser?: boolean;
  mode: RunnerMode;
}

export interface VerifiedUserToken {
  uid: string;
  email_verified?: boolean;
}

export type VerifyIdTokenFn = (idToken: string) => Promise<VerifiedUserToken>;

interface AuthenticatedRequest extends Request {
  uid?: string;
}

export interface CreateAppOptions {
  verifyIdToken?: VerifyIdTokenFn;
  runsFile?: string;
  persistDebounceMs?: number;
  store?: ReturnType<typeof createRunStore>;
  enableVite?: boolean;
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

const DEFAULT_RUNS_FILE = path.resolve(__dirname, '.switchboard-runs.json');
const MAX_TASK_RUNS = 200;
const PERSIST_DEBOUNCE_MS = 250;
const TERMINAL_RUN_STATUSES = new Set<RunExecutionStatus>([
  'completed',
  'failed',
  'cancelled',
  'launched',
]);

let cachedFirebaseProjectId: string | undefined;

function getFirebaseProjectId(): string | undefined {
  if (cachedFirebaseProjectId !== undefined) return cachedFirebaseProjectId;
  const envProjectId =
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    process.env.GCLOUD_PROJECT?.trim();
  if (envProjectId) {
    cachedFirebaseProjectId = envProjectId;
    return cachedFirebaseProjectId;
  }
  try {
    const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: string };
      if (typeof parsed.projectId === 'string' && parsed.projectId.trim()) {
        cachedFirebaseProjectId = parsed.projectId.trim();
        return cachedFirebaseProjectId;
      }
    }
  } catch (err) {
    console.warn('Could not read firebase-applet-config.json:', err);
  }
  return undefined;
}

function getFirebaseAuth() {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    return getAuth(existingApps[0]);
  }
  const projectId = getFirebaseProjectId();
  const app = initializeApp(projectId ? { projectId } : undefined);
  return getAuth(app);
}

async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedUserToken> {
  const decoded = await getFirebaseAuth().verifyIdToken(idToken);
  return {
    uid: decoded.uid,
    email_verified: decoded.email_verified,
  };
}

function createRequireVerifiedAuth(verifyIdToken: VerifyIdTokenFn) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string') {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (!token) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    try {
      const decoded = await verifyIdToken(token);
      const uid = typeof decoded?.uid === 'string' ? decoded.uid.trim() : '';
      if (!uid || decoded.email_verified !== true) {
        return res.status(401).json({ error: 'Verified authentication token required.' });
      }
      req.uid = uid;
      return next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
  };
}

function runKey(ownerId: string, taskId: string): string {
  return `${ownerId}:${taskId}`;
}

function agentKey(ownerId: string, agentId: string): string {
  return `${ownerId}:${agentId}`;
}

function compareRunsByStartedAtDesc(a: TaskRunRecord, b: TaskRunRecord): number {
  if (b.startedAt === a.startedAt) return 0;
  return b.startedAt > a.startedAt ? 1 : -1;
}

function toRunSummary(run: TaskRunRecord): TaskRunRecord {
  if (run.output === undefined) return run;
  const { output: _omitted, ...summary } = run;
  return summary;
}

function getConfiguredProviders() {
  return {
    gemini: Boolean(process.env.GEMINI_API_KEY?.trim()),
    openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
    anthropic: Boolean(process.env.ANTHROPIC_API_KEY?.trim()),
    xai: Boolean(process.env.XAI_API_KEY?.trim()),
    ollama: Boolean(process.env.OLLAMA_URL?.trim()),
  };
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

  // Compute override boost per agent from past user overrides with overlapping terms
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

function selectRunnerMode(agent: {
  name: string;
  endpointUrl: string;
  connectionType: 'none' | 'web_launch' | 'webhook';
}): RunnerMode {
  if (agent.connectionType === 'webhook' && agent.endpointUrl) return 'webhook';
  const lower = agent.name.toLowerCase();
  const providers = getConfiguredProviders();

  if ((lower.includes('claude') || lower.includes('anthropic')) && providers.anthropic) return 'anthropic';
  if ((lower.includes('chatgpt') || lower.includes('openai') || lower.includes('gpt')) && providers.openai) return 'openai';
  if (lower.includes('grok') && providers.xai) return 'xai';
  if (lower.includes('ollama') && providers.ollama) return 'ollama';
  if (lower.includes('gemini') && providers.gemini) return 'gemini';

  // Fallback to any configured autonomous provider
  if (providers.gemini) return 'gemini';
  if (providers.openai) return 'openai';
  if (providers.anthropic) return 'anthropic';
  if (providers.xai) return 'xai';
  if (providers.ollama) return 'ollama';

  if (agent.connectionType === 'web_launch' && agent.endpointUrl) return 'web_launch';
  return 'local';
}

function buildSystemPrompt(agent: {
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
}): string {
  return [
    `You are ${agent.name}, an assistant agent in Switchboard.`,
    agent.tagline ? `Role: ${agent.tagline}` : '',
    agent.description ? `Details: ${agent.description}` : '',
    agent.capabilities.length ? `Capabilities: ${agent.capabilities.join(', ')}` : '',
    'Execute the assigned task thoroughly and concisely. Use clear headings or bullet points where helpful.',
  ]
    .filter(Boolean)
    .join('\n');
}

async function executeProvider(
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama',
  agent: { name: string; tagline: string; description: string; capabilities: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
  signal: AbortSignal,
  onRetry: (attempt: number, status: number) => void,
): Promise<string> {
  const systemInstruction = buildSystemPrompt(agent);
  const userMessage = `Task: ${taskTitle}\nPriority: ${priority}\n\nRequest:\n${prompt}`;

  if (mode === 'gemini') {
    const apiKey = process.env.GEMINI_API_KEY!.trim();
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const res = await fetchWithRetry(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: 'user', parts: [{ text: userMessage }] }],
        }),
      },
      signal,
      onRetry,
    );
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `Gemini API returned HTTP ${res.status}`);
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('Gemini API returned an empty response.');
    return text;
  }

  if (mode === 'openai' || mode === 'xai') {
    const isXai = mode === 'xai';
    const apiKey = (isXai ? process.env.XAI_API_KEY : process.env.OPENAI_API_KEY)!.trim();
    const baseUrl = isXai ? 'https://api.x.ai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions';
    const model = isXai
      ? process.env.XAI_MODEL || 'grok-2-latest'
      : process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const res = await fetchWithRetry(
      baseUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userMessage },
          ],
        }),
      },
      signal,
      onRetry,
    );
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `${mode.toUpperCase()} API returned HTTP ${res.status}`);
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error(`${mode.toUpperCase()} API returned an empty response.`);
    return text;
  }

  if (mode === 'anthropic') {
    const apiKey = process.env.ANTHROPIC_API_KEY!.trim();
    const model = process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-latest';
    const res = await fetchWithRetry(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          system: systemInstruction,
          messages: [{ role: 'user', content: userMessage }],
        }),
      },
      signal,
      onRetry,
    );
    const data = (await res.json()) as {
      content?: { text?: string }[];
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `Anthropic API returned HTTP ${res.status}`);
    const text = data.content?.map((c) => c.text || '').join('').trim();
    if (!text) throw new Error('Anthropic API returned an empty response.');
    return text;
  }

  // Ollama local model
  const ollamaBase = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const model = process.env.OLLAMA_MODEL || 'llama3.2';
  const res = await fetchWithRetry(
    `${ollamaBase}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userMessage },
        ],
      }),
    },
    signal,
    onRetry,
  );
  const data = (await res.json()) as { message?: { content?: string }; error?: string };
  if (!res.ok) throw new Error(data.error || `Ollama returned HTTP ${res.status}`);
  const text = data.message?.content?.trim();
  if (!text) throw new Error('Ollama returned an empty response.');
  return text;
}

function buildLocalExecutionBrief(
  agent: { name: string; tagline: string; capabilities: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
): string {
  const matchedCaps = agent.capabilities.slice(0, 3).join(', ') || 'General execution';
  return [
    `Agent: ${agent.name} (${agent.tagline || 'Assistant Agent'})`,
    `Task: ${taskTitle}`,
    `Priority: ${priority.toUpperCase()}`,
    `Active Capabilities: ${matchedCaps}`,
    '',
    'Execution Plan:',
    `1. Parsed request: "${prompt.slice(0, 240)}${prompt.length > 240 ? '...' : ''}"`,
    `2. Applied ${agent.name} workflow (${matchedCaps}).`,
    '3. Ready for review — connect a Webhook endpoint or set GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / XAI_API_KEY / OLLAMA_URL in .env for live autonomous AI output.',
  ].join('\n');
}

function createRunStore(options: { runsFile?: string; persistDebounceMs?: number } = {}) {
  let runsFilePath = options.runsFile ?? DEFAULT_RUNS_FILE;
  let persistDebounceMs = options.persistDebounceMs ?? PERSIST_DEBOUNCE_MS;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistDirty = false;
  let persistInFlight: Promise<void> | null = null;

  const taskRuns = new Map<string, TaskRunRecord>();
  const activeControllers = new Map<string, AbortController>();
  const runningCountByAgent = new Map<string, number>();
  const pendingQueueByAgent = new Map<string, QueuedRunJob[]>();
  const sseClients = new Map<string, Set<Response>>();

  function addSseClient(ownerId: string, res: Response) {
    let clients = sseClients.get(ownerId);
    if (!clients) {
      clients = new Set<Response>();
      sseClients.set(ownerId, clients);
    }
    clients.add(res);
  }

  function removeSseClient(ownerId: string, res: Response) {
    const clients = sseClients.get(ownerId);
    if (!clients) return;
    clients.delete(res);
    if (clients.size === 0) {
      sseClients.delete(ownerId);
    }
  }

  function closeAllSseClients() {
    for (const clients of sseClients.values()) {
      for (const client of clients) {
        try {
          client.end();
        } catch {
          // Ignore already-closed SSE responses
        }
      }
    }
    sseClients.clear();
  }

  function broadcastRunEvent(ownerId: string, event: string, data: unknown) {
    const clients = sseClients.get(ownerId);
    if (!clients || clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of clients) {
      try {
        client.write(payload);
      } catch {
        removeSseClient(ownerId, client);
      }
    }
  }

  function getSortedRuns(): TaskRunRecord[] {
    return [...taskRuns.values()].sort(compareRunsByStartedAtDesc);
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
      taskRuns.delete(runKey(run.ownerId, run.taskId));
      overflow -= 1;
    }

    if (overflow > 0) {
      activeRuns.sort((a, b) => compareRunsByStartedAtDesc(b, a));
      for (const run of activeRuns) {
        if (overflow <= 0) break;
        taskRuns.delete(runKey(run.ownerId, run.taskId));
        overflow -= 1;
      }
    }
  }

  function configureRunPersistence(persistOptions: { filePath?: string; debounceMs?: number }) {
    if (persistOptions.filePath !== undefined) {
      runsFilePath = persistOptions.filePath;
    }
    if (persistOptions.debounceMs !== undefined) {
      persistDebounceMs = persistOptions.debounceMs;
    }
  }

  function loadPersistedRuns() {
    try {
      if (!fs.existsSync(runsFilePath)) return;
      const raw = fs.readFileSync(runsFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<TaskRunRecord>[];
      if (Array.isArray(parsed)) {
        for (const run of parsed.slice(0, MAX_TASK_RUNS)) {
          const validTaskId = typeof run?.taskId === 'string' ? run.taskId.trim() : '';
          const validOwnerId = typeof run?.ownerId === 'string' ? run.ownerId.trim() : '';
          if (!validTaskId || !validOwnerId) {
            continue;
          }
          const normalizedRun = {
            ...(run as TaskRunRecord),
            taskId: validTaskId,
            ownerId: validOwnerId,
          };
          // If server restarted mid-run, mark as failed so it doesn't stay stuck forever
          if (normalizedRun.status === 'running' || normalizedRun.status === 'queued') {
            normalizedRun.status = 'failed';
            normalizedRun.error = 'Server restarted before run completed.';
          }
          taskRuns.set(runKey(normalizedRun.ownerId, normalizedRun.taskId), normalizedRun);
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
    taskRuns.set(runKey(run.ownerId, run.taskId), run);
    pruneTaskRuns();
    persistRuns();
    broadcastRunEvent(run.ownerId, 'run_update', { run });
  }

  function drainAgentQueue(ownerId: string, agentId: string, maxConcurrentTasks: number) {
    const aKey = agentKey(ownerId, agentId);
    const queue = pendingQueueByAgent.get(aKey);
    if (!queue || queue.length === 0) return;

    let active = runningCountByAgent.get(aKey) ?? 0;
    while (active < Math.max(1, maxConcurrentTasks) && queue.length > 0) {
      const nextJob = queue.shift()!;
      active += 1;
      runningCountByAgent.set(aKey, active);
      void executeQueuedJob(nextJob);
    }
  }

  async function executeQueuedJob(job: QueuedRunJob): Promise<TaskRunRecord | undefined> {
    const rKey = runKey(job.ownerId, job.taskId);
    const aKey = agentKey(job.ownerId, job.agent.id);
    const run = taskRuns.get(rKey);
    if (!run || run.ownerId !== job.ownerId || run.status === 'cancelled') {
      const active = Math.max(0, (runningCountByAgent.get(aKey) ?? 1) - 1);
      runningCountByAgent.set(aKey, active);
      drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);
      return run;
    }

    const controller = new AbortController();
    activeControllers.set(rKey, controller);
    const timeout = setTimeout(() => controller.abort(), 60000);

    run.status = 'running';
    updateRun(run, `Started execution on ${job.agent.name} (${job.mode} runner).`);

    try {
      if (job.mode === 'webhook') {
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
        const payload = {
          event: 'switchboard.task.dispatched',
          taskId: job.taskId,
          agentName: job.agent.name,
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
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'Switchboard-Webhook/1.0',
            },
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
        run.output = rawText.trim()
          ? rawText.slice(0, 8000)
          : `Webhook accepted task (HTTP ${upstream.status}).`;
        updateRun(run, `Webhook responded with HTTP ${upstream.status}.`);
      } else if (
        job.mode === 'gemini' ||
        job.mode === 'openai' ||
        job.mode === 'anthropic' ||
        job.mode === 'xai' ||
        job.mode === 'ollama'
      ) {
        updateRun(run, `Calling ${job.mode.toUpperCase()} provider for ${job.agent.name}...`);
        const output = await executeProvider(
          job.mode,
          job.agent,
          job.taskTitle,
          job.prompt,
          job.priority,
          controller.signal,
          (attempt, status) => updateRun(run, `Provider returned HTTP ${status}; retrying (attempt ${attempt + 1})...`),
        );
        const completedAt = new Date().toISOString();
        run.status = 'completed';
        run.completedAt = completedAt;
        run.durationMs = new Date(completedAt).getTime() - new Date(run.startedAt).getTime();
        run.output = output.slice(0, 12000);
        updateRun(run, `Completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
      } else if (job.mode === 'web_launch') {
        run.status = 'launched';
        run.output = `Task routed to ${job.agent.name} (${job.agent.endpointUrl}).\n\nPrompt:\n${job.prompt}\n\nTip: Set GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, XAI_API_KEY, or OLLAMA_URL in .env for autonomous execution inside Switchboard.`;
        updateRun(
          run,
          job.launchedInBrowser
            ? `Opened ${job.agent.name} in a new tab with your prompt ready.`
            : `Prepared web launch for ${job.agent.name}. Click "Open ${job.agent.name}" to continue.`,
        );
      } else {
        updateRun(run, `Generating structured execution brief for ${job.agent.name}...`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 450);
          controller.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('Run cancelled by user.'));
          });
        });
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
      activeControllers.delete(rKey);
      const active = Math.max(0, (runningCountByAgent.get(aKey) ?? 1) - 1);
      runningCountByAgent.set(aKey, active);
      drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);
    }

    return run;
  }

  function enqueueTaskRun(
    job: QueuedRunJob,
    meta?: { pipelineId?: string; pipelineStep?: number; pipelineTotal?: number },
  ): TaskRunRecord {
    const startedAt = new Date().toISOString();
    const rKey = runKey(job.ownerId, job.taskId);
    const aKey = agentKey(job.ownerId, job.agent.id);
    const active = runningCountByAgent.get(aKey) ?? 0;
    const isQueued = active >= Math.max(1, job.agent.maxConcurrentTasks);

    const run: TaskRunRecord = {
      taskId: job.taskId,
      ownerId: job.ownerId,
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

    taskRuns.set(rKey, run);
    pruneTaskRuns();
    persistRuns();
    broadcastRunEvent(run.ownerId, 'run_update', { run });

    const queue = pendingQueueByAgent.get(aKey) ?? [];
    queue.push(job);
    pendingQueueByAgent.set(aKey, queue);
    drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);

    return run;
  }

  function listRunsForOwner(ownerId: string): TaskRunRecord[] {
    return [...taskRuns.values()]
      .filter((run) => run.ownerId === ownerId)
      .sort(compareRunsByStartedAtDesc);
  }

  function getRunForOwner(ownerId: string, taskId: string): TaskRunRecord | undefined {
    const run = taskRuns.get(runKey(ownerId, taskId));
    if (!run || run.ownerId !== ownerId) return undefined;
    return run;
  }

  loadPersistedRuns();

  return {
    taskRuns,
    activeControllers,
    pendingQueueByAgent,
    addSseClient,
    removeSseClient,
    closeAllSseClients,
    broadcastRunEvent,
    configureRunPersistence,
    loadPersistedRuns,
    flushPersistedRuns,
    persistRuns,
    pruneTaskRuns,
    updateRun,
    executeQueuedJob,
    enqueueTaskRun,
    listRunsForOwner,
    getRunForOwner,
  };
}

export async function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const verifyIdToken = options.verifyIdToken ?? verifyFirebaseIdToken;
  const enableVite = options.enableVite ?? true;
  const requireVerifiedAuth = createRequireVerifiedAuth(verifyIdToken);
  const store =
    options.store ??
    createRunStore({
      runsFile: options.runsFile ?? DEFAULT_RUNS_FILE,
      persistDebounceMs: options.persistDebounceMs,
    });

  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, providers: getConfiguredProviders() });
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
    const body = (req.body ?? {}) as { endpointUrl?: string; token?: string };
    const endpointUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl : '';
    const token = typeof body.token === 'string' ? body.token : undefined;
    const discovered = await discoverMcpTools({ endpointUrl, token });
    return res.status(discovered.ok ? 200 : 502).json(discovered);
  });

  app.post('/api/mcp/call', async (req, res) => {
    const body = (req.body ?? {}) as {
      endpointUrl?: string;
      token?: string;
      toolName?: string;
      arguments?: Record<string, unknown>;
    };
    const called = await callMcpTool({
      endpointUrl: typeof body.endpointUrl === 'string' ? body.endpointUrl : '',
      token: typeof body.token === 'string' ? body.token : undefined,
      toolName: typeof body.toolName === 'string' ? body.toolName : '',
      arguments: body.arguments && typeof body.arguments === 'object' ? body.arguments : {},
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
      const payload = isTest
        ? {
            event: 'switchboard.connection.test',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
            message: 'Connection verified from Switchboard.',
            sentAt: new Date().toISOString(),
          }
        : {
            event: 'switchboard.task.dispatched',
            agentName: String(body.agentName || 'Assistant Agent').slice(0, 60),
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

  app.get('/api/runs/stream', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.uid!;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const runs = store.listRunsForOwner(ownerId).map(toRunSummary);
    const providers = getConfiguredProviders();
    res.write(
      `event: snapshot\ndata: ${JSON.stringify({
        runs,
        providers,
        hasGeminiKey: providers.gemini,
      })}\n\n`,
    );

    store.addSseClient(ownerId, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        store.removeSseClient(ownerId, res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      store.removeSseClient(ownerId, res);
    });
  });

  app.get('/api/runs', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.uid!;
    const runs = store.listRunsForOwner(ownerId).map(toRunSummary);
    const providers = getConfiguredProviders();
    res.json({
      runs,
      providers,
      hasGeminiKey: providers.gemini,
    });
  });

  app.get('/api/runs/:taskId', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.uid!;
    const run = store.getRunForOwner(ownerId, req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/complete', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.uid!;
    const run = store.getRunForOwner(ownerId, req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const now = new Date().toISOString();
    run.status = 'completed';
    run.completedAt = now;
    run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
    store.updateRun(run, 'Marked completed by user.');
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/cancel', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    const ownerId = req.uid!;
    const run = store.getRunForOwner(ownerId, req.params.taskId);
    if (!run) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const controller = store.activeControllers.get(runKey(ownerId, req.params.taskId));
    if (controller) {
      controller.abort();
    }
    // Remove from pending queue if queued
    const queue = store.pendingQueueByAgent.get(agentKey(ownerId, run.agentId));
    if (queue) {
      const idx = queue.findIndex((j) => j.taskId === req.params.taskId && j.ownerId === ownerId);
      if (idx >= 0) queue.splice(idx, 1);
    }
    const now = new Date().toISOString();
    run.status = 'cancelled';
    run.completedAt = now;
    run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
    run.error = 'Cancelled by user.';
    store.updateRun(run, 'Cancelled by user.');
    return res.json({ run });
  });

  app.post('/api/run-task', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    try {
      const ownerId = req.uid!;
      const body = (req.body ?? {}) as {
        taskId?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        matchScore?: number;
        launchedInBrowser?: boolean;
        agent?: {
          id?: string;
          name?: string;
          tagline?: string;
          description?: string;
          capabilities?: string[];
          endpointUrl?: string;
          connectionType?: 'none' | 'web_launch' | 'webhook';
          maxConcurrentTasks?: number;
        };
      };

      const taskId = String(body.taskId || '').trim().slice(0, 128);
      const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority = typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium';

      if (!taskId || !prompt || !body.agent?.id || !body.agent?.name) {
        return res.status(400).json({ error: 'taskId, prompt, and agent details are required.' });
      }

      const agent = {
        id: String(body.agent.id).slice(0, 128),
        name: String(body.agent.name).slice(0, 60),
        tagline: String(body.agent.tagline || '').slice(0, 120),
        description: String(body.agent.description || '').slice(0, 600),
        capabilities: Array.isArray(body.agent.capabilities)
          ? body.agent.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
          : [],
        endpointUrl: String(body.agent.endpointUrl || '').trim().slice(0, 300),
        connectionType:
          body.agent.connectionType === 'webhook' || body.agent.connectionType === 'web_launch'
            ? body.agent.connectionType
            : ('none' as const),
        maxConcurrentTasks: Math.max(1, Math.min(20, Number(body.agent.maxConcurrentTasks) || 4)),
      };

      const mode = selectRunnerMode(agent);
      const run = store.enqueueTaskRun({
        taskId,
        ownerId,
        agent,
        taskTitle,
        prompt,
        priority,
        matchScore: body.matchScore,
        launchedInBrowser: body.launchedInBrowser,
        mode,
      });

      return res.status(202).json({ run });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected run error.';
      console.error('Error in POST /api/run-task:', error);
      return res.status(500).json({ error: `Unable to start task run: ${message}` });
    }
  });

  app.post('/api/run-pipeline', requireVerifiedAuth, (req: AuthenticatedRequest, res) => {
    try {
      const ownerId = req.uid!;
      const body = (req.body ?? {}) as {
        prompt?: string;
        priority?: string;
        steps?: {
          taskId: string;
          taskTitle: string;
          agent: {
            id: string;
            name: string;
            tagline?: string;
            description?: string;
            capabilities?: string[];
            endpointUrl?: string;
            connectionType?: 'none' | 'web_launch' | 'webhook';
            maxConcurrentTasks?: number;
          };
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
      for (const step of steps) {
        const stepTaskId = String(step?.taskId || '').trim();
        if (!stepTaskId || !step?.agent?.id || !step?.agent?.name) {
          return res.status(400).json({ error: 'Each pipeline step requires taskId and agent details.' });
        }
      }
      res.status(202).json({ pipelineId, stepCount: steps.length });

      void (async () => {
        let previousOutput = '';
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const stepTaskId = String(step.taskId).trim().slice(0, 128);
          const stepTaskTitle = String(step.taskTitle || 'Pipeline Step').trim().slice(0, 160);
          const stepPrompt =
            i === 0
              ? prompt
              : `${prompt}\n\n--- Output from previous step (${steps[i - 1].agent.name}) ---\n${previousOutput}`;

          const agent = {
            id: String(step.agent.id).slice(0, 128),
            name: String(step.agent.name).slice(0, 60),
            tagline: String(step.agent.tagline || '').slice(0, 120),
            description: String(step.agent.description || '').slice(0, 600),
            capabilities: Array.isArray(step.agent.capabilities)
              ? step.agent.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
              : [],
            endpointUrl: String(step.agent.endpointUrl || '').trim().slice(0, 300),
            connectionType:
              step.agent.connectionType === 'webhook' || step.agent.connectionType === 'web_launch'
                ? step.agent.connectionType
                : ('none' as const),
            maxConcurrentTasks: Math.max(1, Math.min(20, Number(step.agent.maxConcurrentTasks) || 4)),
          };

          const mode = selectRunnerMode(agent);
          const startedAt = new Date().toISOString();
          const run: TaskRunRecord = {
            taskId: stepTaskId,
            ownerId,
            agentId: agent.id,
            agentName: agent.name,
            taskTitle: stepTaskTitle,
            prompt: stepPrompt.slice(0, 4000),
            priority,
            connectionType: agent.connectionType,
            endpointUrl: agent.endpointUrl,
            status: 'running',
            mode,
            startedAt,
            pipelineId,
            pipelineStep: i + 1,
            pipelineTotal: steps.length,
            logs: [{ at: startedAt, message: `Pipeline step ${i + 1}/${steps.length} started on ${agent.name}.` }],
          };
          store.taskRuns.set(runKey(ownerId, stepTaskId), run);
          store.pruneTaskRuns();
          store.persistRuns();
          store.broadcastRunEvent(ownerId, 'run_update', { run });

          const finished = await store.executeQueuedJob({
            taskId: stepTaskId,
            ownerId,
            agent,
            taskTitle: stepTaskTitle,
            prompt: stepPrompt,
            priority,
            mode,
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

  if (enableVite) {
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
  }

  return app;
}

async function startServer() {
  const port = Number(process.env.PORT) || 3000;
  const store = createRunStore();
  const app = await createApp({ store });
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Switchboard server listening on http://0.0.0.0:${port}`);
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    store.closeAllSseClients();
    void store.flushPersistedRuns().finally(() => {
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
  createRunStore,
  runKey,
  toRunSummary,
};
export type { RunExecutionStatus, RunnerMode, TaskRunRecord };
