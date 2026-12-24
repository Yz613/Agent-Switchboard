import 'dotenv/config';
import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  VALID_PRIORITIES,
  buildLocalExecutionBrief,
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  dispatchWebhookSafe,
  emailToUid,
  executeAiProviderStream,
  executeMcpRun,
  generateOtpCode,
  getConfiguredProviders,
  isValidEmail,
  resolveAuthenticatedUser,
  routeTaskHybrid,
  sanitizeOverrideHints,
  sanitizeRoutingAgents,
  sanitizeRunAgent,
  selectRunnerMode,
  type AuthenticatedUser,
  type BackendEnv,
  type RunExecutionStatus,
  type RunnerMode,
  type SanitizedRunAgent,
  type TaskRunRecord,
} from './src/lib/backendCore.ts';
import { callMcpTool, discoverMcpTools } from './src/lib/mcpProxy.ts';
import { planPromptWithGeminiHelium } from './src/lib/routingEngine.ts';
import { buildPlan, rosterForRouting } from './src/lib/switchboardRouter.ts';
import type { PlaybookRecord, ServerMonitorRecord, VaultSecretMetadata, WorkspaceSummary } from './src/lib/d1Store.ts';
import type { TaskPriority } from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface QueuedRunJob {
  taskId: string;
  ownerId: string;
  agent: SanitizedRunAgent;
  taskTitle: string;
  prompt: string;
  priority: string;
  matchScore?: number;
  launchedInBrowser?: boolean;
  mcpToken?: string;
  mode: RunnerMode;
}

interface SseClient {
  uid: string;
  res: Response;
}

const RUNS_FILE = path.resolve(__dirname, '.switchboard-runs.json');
const taskRuns = new Map<string, TaskRunRecord>();
const activeControllers = new Map<string, { controller: AbortController; timedOut: boolean }>();
const runningCountByAgent = new Map<string, number>();
const pendingQueueByAgent = new Map<string, QueuedRunJob[]>();
const sseClients = new Set<SseClient>();
const devOtp = new Map<string, { code: string; expiresAt: number; attempts: number }>();
const devWorkspaces = new Map<string, WorkspaceSummary[]>();
const devVault = new Map<string, Map<string, { meta: VaultSecretMetadata; value: string }>>();
const devPlaybooks = new Map<string, PlaybookRecord[]>();
const devMonitors = new Map<string, ServerMonitorRecord[]>();

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let persistDirty = false;

function currentEnv(): BackendEnv {
  return {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
    XAI_API_KEY: process.env.XAI_API_KEY,
    XAI_MODEL: process.env.XAI_MODEL,
    OLLAMA_URL: process.env.OLLAMA_URL,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
    SESSION_SECRET: process.env.SESSION_SECRET,
    CF_ACCESS_TEAM_DOMAIN: process.env.CF_ACCESS_TEAM_DOMAIN,
    CF_ACCESS_AUD: process.env.CF_ACCESS_AUD,
  };
}

function requestHeadersAdapter(req: Request) {
  return {
    get(name: string): string | null {
      const value = req.headers[name.toLowerCase()];
      if (Array.isArray(value)) return value.join('; ');
      return typeof value === 'string' ? value : null;
    },
  };
}

function isHttpsRequest(req: Request): boolean {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function userRunsList(uid: string): TaskRunRecord[] {
  return [...taskRuns.values()]
    .filter((r) => r.ownerId === uid)
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
}

function broadcastRunEvent(ownerId: string, event: string, data: unknown) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    if (client.uid !== ownerId) continue;
    try {
      client.res.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function loadPersistedRuns() {
  try {
    if (!fs.existsSync(RUNS_FILE)) return;
    const raw = fs.readFileSync(RUNS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as TaskRunRecord[];
    if (Array.isArray(parsed)) {
      for (const run of parsed.slice(0, 200)) {
        if (run && typeof run.taskId === 'string' && typeof run.ownerId === 'string') {
          if (run.status === 'running' || run.status === 'queued') {
            run.status = 'failed';
            run.error = 'Server restarted before run completed.';
          }
          taskRuns.set(run.taskId, run);
        }
      }
    }
  } catch (err) {
    console.warn('Could not load persisted runs:', err);
  }
}

function schedulePersistRuns() {
  persistDirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushPersistedRuns();
  }, 150);
}

async function flushPersistedRuns() {
  if (persistInFlight || !persistDirty) return;
  persistInFlight = true;
  persistDirty = false;
  try {
    const items = [...taskRuns.values()]
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
      .slice(0, 200);
    const tmpFile = `${RUNS_FILE}.tmp`;
    await fsp.writeFile(tmpFile, JSON.stringify(items, null, 2), 'utf8');
    await fsp.rename(tmpFile, RUNS_FILE);
  } catch (err) {
    console.warn('Could not persist runs:', err);
  } finally {
    persistInFlight = false;
    if (persistDirty) void flushPersistedRuns();
  }
}

function updateRun(run: TaskRunRecord, logMessage?: string) {
  if (logMessage) {
    run.logs.push({ at: new Date().toISOString(), message: logMessage });
  }
  taskRuns.set(run.taskId, run);
  schedulePersistRuns();
  broadcastRunEvent(run.ownerId, 'run_update', { run });
}

function agentConcurrencyKey(ownerId: string, agentId: string): string {
  return `${ownerId}:${agentId}`;
}

function drainAgentQueue(ownerId: string, agentId: string, maxConcurrentTasks: number) {
  const key = agentConcurrencyKey(ownerId, agentId);
  const queue = pendingQueueByAgent.get(key);
  if (!queue || queue.length === 0) return;

  let active = runningCountByAgent.get(key) ?? 0;
  while (active < Math.max(1, maxConcurrentTasks) && queue.length > 0) {
    const nextJob = queue.shift()!;
    active += 1;
    runningCountByAgent.set(key, active);
    void executeQueuedJob(nextJob, true);
  }
}

async function executeQueuedJob(
  job: QueuedRunJob,
  holdsConcurrencySlot: boolean,
): Promise<TaskRunRecord | undefined> {
  const key = agentConcurrencyKey(job.ownerId, job.agent.id);
  const run = taskRuns.get(job.taskId);
  if (!run || run.status === 'cancelled') {
    if (holdsConcurrencySlot) {
      const active = Math.max(0, (runningCountByAgent.get(key) ?? 1) - 1);
      runningCountByAgent.set(key, active);
      drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);
    }
    return run;
  }

  const controller = new AbortController();
  const handle = { controller, timedOut: false };
  activeControllers.set(job.taskId, handle);
  const timeout = setTimeout(() => {
    handle.timedOut = true;
    controller.abort();
  }, 60_000);

  run.status = 'running';
  updateRun(run, `Started execution on ${job.agent.name} (${job.mode} runner).`);

  try {
    const env = currentEnv();
    if (job.mode === 'mcp') {
      const output = await executeMcpRun({
        endpointUrl: job.agent.endpointUrl,
        token: job.mcpToken,
        prompt: job.prompt,
        agentName: job.agent.name,
        onLog: (msg) => updateRun(run, msg),
      });
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = output.slice(0, 12000);
      updateRun(run, `MCP completed in ${(run.durationMs / 1000).toFixed(1)}s.`);
    } else if (job.mode === 'webhook') {
      updateRun(run, `Sending HTTPS POST webhook for ${job.agent.name}...`);
      const res = await dispatchWebhookSafe({
        endpointUrl: job.agent.endpointUrl,
        agentName: job.agent.name,
        taskId: job.taskId,
        taskTitle: job.taskTitle,
        prompt: job.prompt,
        priority: job.priority,
        matchScore: job.matchScore,
        signal: controller.signal,
        onRetry: (attempt, status) =>
          updateRun(run, `Webhook returned HTTP ${status}; retrying (attempt ${attempt + 1})...`),
      });
      if (!res.ok) throw new Error(res.error);
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = res.responseBody || `Webhook accepted task (HTTP ${res.statusCode}).`;
      updateRun(run, `Webhook responded with HTTP ${res.statusCode}.`);
    } else if (
      job.mode === 'gemini' ||
      job.mode === 'openai' ||
      job.mode === 'anthropic' ||
      job.mode === 'xai' ||
      job.mode === 'ollama'
    ) {
      updateRun(run, `Streaming ${job.mode.toUpperCase()} response for ${job.agent.name}...`);
      let lastChunkAt = 0;
      const output = await executeAiProviderStream(
        job.mode,
        env,
        job.agent,
        job.taskTitle,
        job.prompt,
        job.priority,
        controller.signal,
        (chunk) => {
          run.output = ((run.output || '') + chunk).slice(0, 12000);
          const now = Date.now();
          if (now - lastChunkAt >= 100) {
            lastChunkAt = now;
            broadcastRunEvent(job.ownerId, 'run_chunk', {
              taskId: run.taskId,
              chunk,
              output: run.output,
            });
          }
        },
        (attempt, status) =>
          updateRun(run, `Provider returned HTTP ${status}; retrying (attempt ${attempt + 1})...`),
      );
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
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
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('Run cancelled by user.'));
          },
          { once: true },
        );
      });
      const completedAt = new Date().toISOString();
      run.status = 'completed';
      run.completedAt = completedAt;
      run.durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(run.startedAt).getTime());
      run.output = buildLocalExecutionBrief(job.agent, job.taskTitle, job.prompt, job.priority);
      updateRun(run, 'Execution brief ready.');
    }
  } catch (err) {
    if ((run.status as RunExecutionStatus) !== 'cancelled') {
      const failedAt = new Date().toISOString();
      const wasUserCancel = controller.signal.aborted && !handle.timedOut;
      run.status = wasUserCancel ? 'cancelled' : 'failed';
      run.completedAt = failedAt;
      run.durationMs = Math.max(0, new Date(failedAt).getTime() - new Date(run.startedAt).getTime());
      run.error = wasUserCancel
        ? 'Run cancelled.'
        : handle.timedOut
          ? 'Execution timed out after 60s.'
          : err instanceof Error
            ? err.message
            : 'Agent execution failed.';
      updateRun(run, run.status === 'cancelled' ? 'Run cancelled.' : `Error: ${run.error}`);
    }
  } finally {
    clearTimeout(timeout);
    activeControllers.delete(job.taskId);
    if (holdsConcurrencySlot) {
      const active = Math.max(0, (runningCountByAgent.get(key) ?? 1) - 1);
      runningCountByAgent.set(key, active);
      drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);
    }
  }

  return run;
}

function enqueueTaskRun(
  job: QueuedRunJob,
  meta?: { pipelineId?: string; pipelineStep?: number; pipelineTotal?: number },
): TaskRunRecord {
  const key = agentConcurrencyKey(job.ownerId, job.agent.id);
  const startedAt = new Date().toISOString();
  const active = runningCountByAgent.get(key) ?? 0;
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

  taskRuns.set(job.taskId, run);
  schedulePersistRuns();
  broadcastRunEvent(job.ownerId, 'run_update', { run });

  const queue = pendingQueueByAgent.get(key) ?? [];
  queue.push(job);
  pendingQueueByAgent.set(key, queue);
  drainAgentQueue(job.ownerId, job.agent.id, job.agent.maxConcurrentTasks);

  return run;
}

loadPersistedRuns();

async function requireAuth(req: Request, res: Response): Promise<AuthenticatedUser | null> {
  const user = await resolveAuthenticatedUser(requestHeadersAdapter(req), currentEnv());
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in first.' });
    return null;
  }
  return user;
}

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => {
    const env = currentEnv();
    const providers = getConfiguredProviders(env);
    res.json({
      ok: true,
      providers,
      authMode: env.SESSION_SECRET?.trim() ? 'signed' : 'unsigned-dev',
      aiRouting: providers.gemini ? 'gemini-decision-2' : 'hybrid-local',
    });
  });

  app.get('/api/auth/me', async (req, res) => {
    const user = await resolveAuthenticatedUser(requestHeadersAdapter(req), currentEnv());
    res.json({ user });
  });

  app.post('/api/auth/login', async (req, res) => {
    const body = (req.body ?? {}) as { email?: string; displayName?: string };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const displayName = (
      (typeof body.displayName === 'string' ? body.displayName.trim() : '') ||
      email.split('@')[0] ||
      'Workspace Owner'
    ).slice(0, 100);
    const token = await createSessionToken({ email, displayName }, process.env.SESSION_SECRET);
    const uid = await emailToUid(email);
    res.setHeader('Set-Cookie', buildSessionCookieHeader(token, isHttpsRequest(req)));
    return res.json({
      user: {
        uid,
        email,
        displayName,
        provider: 'cloudflare_session',
      },
    });
  });

  app.post('/api/auth/request-otp', (req, res) => {
    const body = (req.body ?? {}) as { email?: string };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const code = generateOtpCode();
    devOtp.set(email, { code, expiresAt: Date.now() + 10 * 60_000, attempts: 0 });
    return res.json({ ok: true, deliveredVia: 'dev', devCode: code });
  });

  app.post('/api/auth/verify-otp', async (req, res) => {
    const body = (req.body ?? {}) as { email?: string; code?: string; displayName?: string };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const entry = devOtp.get(email);
    if (!entry || entry.expiresAt < Date.now()) {
      devOtp.delete(email);
      return res.status(401).json({ error: 'Verification code expired. Request a new code.' });
    }
    if (entry.attempts >= 5 || entry.code !== code) {
      entry.attempts += 1;
      return res.status(401).json({ error: 'Invalid verification code.' });
    }
    devOtp.delete(email);
    const displayName = (
      (typeof body.displayName === 'string' ? body.displayName.trim() : '') ||
      email.split('@')[0] ||
      'Workspace Owner'
    ).slice(0, 100);
    const token = await createSessionToken({ email, displayName }, process.env.SESSION_SECRET);
    const uid = await emailToUid(email);
    res.setHeader('Set-Cookie', buildSessionCookieHeader(token, isHttpsRequest(req)));
    return res.json({
      user: { uid, email, displayName, provider: 'cloudflare_session' },
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', buildLogoutCookieHeader(isHttpsRequest(req)));
    return res.json({ ok: true });
  });

  app.get('/api/workspaces', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    let list = devWorkspaces.get(user.uid);
    if (!list) {
      list = [
        {
          id: `ws_${user.uid}`,
          name: 'Personal Workspace',
          role: 'owner',
          ownerUid: user.uid,
          createdAt: new Date().toISOString(),
        },
      ];
      devWorkspaces.set(user.uid, list);
    }
    return res.json({ workspaces: list, activeWorkspaceId: list[0].id, cloudD1: false });
  });

  app.post('/api/workspaces', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const name = String((req.body as { name?: string })?.name || '').trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: 'Workspace name is required.' });
    const list = devWorkspaces.get(user.uid) ?? [
      {
        id: `ws_${user.uid}`,
        name: 'Personal Workspace',
        role: 'owner',
        ownerUid: user.uid,
        createdAt: new Date().toISOString(),
      },
    ];
    const ws: WorkspaceSummary = {
      id: `ws_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      name,
      role: 'owner',
      ownerUid: user.uid,
      createdAt: new Date().toISOString(),
    };
    list.push(ws);
    devWorkspaces.set(user.uid, list);
    return res.status(201).json({ workspace: ws, cloudD1: false });
  });

  app.get('/api/workspace', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    return res.json({ cloudEnabled: false, workspaceId: `ws_${user.uid}` });
  });

  app.get('/api/vault/secrets', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const map = devVault.get(user.uid);
    return res.json({ secrets: map ? [...map.values()].map((v) => v.meta) : [], encrypted: false });
  });

  app.post('/api/vault/secrets', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as { scope?: string; label?: string; value?: string };
    const scope = String(body.scope || '').trim().slice(0, 120);
    const label = String(body.label || scope).trim().slice(0, 80);
    const value = String(body.value || '').trim();
    if (!scope || !value) return res.status(400).json({ error: 'scope and value are required.' });
    let map = devVault.get(user.uid);
    if (!map) {
      map = new Map();
      devVault.set(user.uid, map);
    }
    const meta: VaultSecretMetadata = {
      id: `sec_${crypto.randomUUID().slice(0, 10)}`,
      scope,
      label,
      maskedHint: value.length >= 10 ? `••••${value.slice(-4)}` : '••••••••',
      updatedAt: new Date().toISOString(),
    };
    map.set(scope, { meta, value });
    return res.status(201).json({ secret: meta });
  });

  app.delete('/api/vault/secrets/:scope', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    devVault.get(user.uid)?.delete(decodeURIComponent(req.params.scope));
    return res.json({ ok: true });
  });

  app.get('/api/playbooks', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    return res.json({ playbooks: devPlaybooks.get(user.uid) ?? [] });
  });

  app.post('/api/playbooks', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as Partial<PlaybookRecord>;
    const name = String(body.name || '').trim();
    const promptTemplate = String(body.promptTemplate || '').trim();
    const steps = Array.isArray(body.steps) ? body.steps.slice(0, 5) : [];
    if (!name || !promptTemplate || steps.length < 2) {
      return res.status(400).json({ error: 'Playbook needs a name, prompt, and at least 2 steps.' });
    }
    const now = new Date().toISOString();
    const playbook: PlaybookRecord = {
      id: body.id?.trim() || `pb_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId: `ws_${user.uid}`,
      ownerUid: user.uid,
      name: name.slice(0, 80),
      description: String(body.description || '').slice(0, 300),
      promptTemplate: promptTemplate.slice(0, 2000),
      steps,
      createdAt: now,
      updatedAt: now,
    };
    const list = devPlaybooks.get(user.uid) ?? [];
    devPlaybooks.set(user.uid, [playbook, ...list.filter((p) => p.id !== playbook.id)].slice(0, 30));
    return res.status(201).json({ playbook });
  });

  app.delete('/api/playbooks/:id', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const list = devPlaybooks.get(user.uid) ?? [];
    devPlaybooks.set(user.uid, list.filter((p) => p.id !== req.params.id));
    return res.json({ ok: true });
  });

  app.get('/api/monitors', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    return res.json({ monitors: devMonitors.get(user.uid) ?? [] });
  });

  app.post('/api/monitors', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as Partial<ServerMonitorRecord>;
    const now = new Date().toISOString();
    const monitor: ServerMonitorRecord = {
      id: body.id?.trim() || `mon_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId: `ws_${user.uid}`,
      ownerUid: user.uid,
      title: String(body.title || 'Monitor').slice(0, 120),
      instruction: String(body.instruction || '').slice(0, 1000),
      agentId: String(body.agentId || 'rss-news'),
      agentName: String(body.agentName || 'RSS News'),
      endpointUrl: String(body.endpointUrl || '').slice(0, 300),
      intervalMs: Math.max(60_000, Number(body.intervalMs) || 900_000),
      enabled: body.enabled !== false,
      alertWebhookUrl: String(body.alertWebhookUrl || '').slice(0, 300),
      seenIds: Array.isArray(body.seenIds) ? body.seenIds.slice(-500) : [],
      lastCheckAt: null,
      lastNewCount: 0,
      lastSummary: '',
      createdAt: now,
      updatedAt: now,
    };
    const list = devMonitors.get(user.uid) ?? [];
    devMonitors.set(user.uid, [monitor, ...list.filter((m) => m.id !== monitor.id)]);
    return res.status(201).json({ monitor });
  });

  app.delete('/api/monitors/:id', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const list = devMonitors.get(user.uid) ?? [];
    devMonitors.set(user.uid, list.filter((m) => m.id !== req.params.id));
    return res.json({ ok: true });
  });

  app.post('/api/plan-prompt', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as {
      prompt?: string;
      priority?: string;
      agents?: unknown;
      overrideHints?: unknown;
    };
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const priority = (
      typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : 'medium'
    ) as TaskPriority;
    if (!rawPrompt || rawPrompt.length > 1000) {
      return res.status(400).json({ error: 'Prompt must be between 1 and 1,000 characters.' });
    }
    const roster = rosterForRouting(sanitizeRoutingAgents(body.agents));
    const overrideHints = sanitizeOverrideHints(body.overrideHints);
    if (process.env.GEMINI_API_KEY?.trim()) {
      const drafts = await planPromptWithGeminiHelium({
        apiKey: process.env.GEMINI_API_KEY,
        prompt: rawPrompt,
        priority,
      });
      if (drafts && drafts.length > 0) {
        const subtasks = drafts.map((d, idx) => {
          const base = buildPlan(d.instruction, roster, priority, overrideHints).subtasks[0];
          return {
            ...base,
            title: d.title || base.title,
            kind: d.kind,
            dependsOnPrevious: idx > 0 && d.dependsOnPrevious,
            isMonitor: d.isMonitor || base.isMonitor,
            cap: d.cap ?? base.cap,
          };
        });
        return res.json({
          plan: {
            prompt: rawPrompt,
            priority,
            needsConfirm: subtasks.some((s) => s.requiresApproval || s.isMonitor),
            confirmReasons: [],
            subtasks,
          },
          engine: 'gemini-helium',
        });
      }
    }
    return res.json({ plan: buildPlan(rawPrompt, roster, priority, overrideHints), engine: 'deterministic' });
  });

  app.post('/api/route-task', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    try {
      const body = (req.body ?? {}) as {
        prompt?: string;
        priority?: string;
        agents?: unknown;
        overrideHints?: unknown;
      };
      const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      const priority =
        typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
          ? body.priority
          : 'medium';

      if (!rawPrompt || rawPrompt.length > 1000) {
        return res.status(400).json({
          error: 'Please enter a task description between 1 and 1,000 characters.',
        });
      }

      const sanitizedAgents = sanitizeRoutingAgents(body.agents);
      if (sanitizedAgents.length === 0) {
        return res.status(400).json({
          error: 'Connect at least one assistant agent before routing a task.',
        });
      }

      const overrideHints = sanitizeOverrideHints(body.overrideHints);
      const recommendation = await routeTaskHybrid({
        prompt: rawPrompt,
        priority,
        agents: sanitizedAgents,
        overrideHints,
        env: currentEnv(),
      });
      return res.json(recommendation);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected routing error.';
      console.error('Error in POST /api/route-task:', error);
      return res.status(500).json({ error: `Unable to route task right now: ${message}` });
    }
  });

  app.post(['/api/mcp/discover', '/api/mcp/inspect'], async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as {
      endpointUrl?: string;
      serverUrl?: string;
      token?: string;
      authToken?: string;
    };
    const endpointUrl =
      typeof body.endpointUrl === 'string'
        ? body.endpointUrl
        : typeof body.serverUrl === 'string'
          ? body.serverUrl
          : '';
    const token =
      typeof body.token === 'string'
        ? body.token
        : typeof body.authToken === 'string'
          ? body.authToken
          : undefined;
    const discovered = await discoverMcpTools({ endpointUrl, token });
    return res.status(discovered.ok ? 200 : 502).json(discovered);
  });

  app.post('/api/mcp/call', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as {
      endpointUrl?: string;
      serverUrl?: string;
      token?: string;
      authToken?: string;
      toolName?: string;
      arguments?: Record<string, unknown>;
      toolArgs?: Record<string, unknown>;
    };
    const endpointUrl =
      typeof body.endpointUrl === 'string'
        ? body.endpointUrl
        : typeof body.serverUrl === 'string'
          ? body.serverUrl
          : '';
    const token =
      typeof body.token === 'string'
        ? body.token
        : typeof body.authToken === 'string'
          ? body.authToken
          : undefined;
    const rawArgs =
      body.arguments && typeof body.arguments === 'object'
        ? body.arguments
        : body.toolArgs && typeof body.toolArgs === 'object'
          ? body.toolArgs
          : {};
    const called = await callMcpTool({
      endpointUrl,
      token,
      toolName: typeof body.toolName === 'string' ? body.toolName : '',
      arguments: rawArgs,
    });
    return res
      .status(called.ok ? 200 : 502)
      .json(called.ok ? { ...called, output: called.text } : called);
  });

  app.post('/api/dispatch-webhook', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawUrl = typeof body.endpointUrl === 'string' ? body.endpointUrl.trim() : '';
    if (!rawUrl || rawUrl.length > 300) {
      return res.status(400).json({ error: 'A valid HTTPS webhook URL is required.' });
    }
    const result = await dispatchWebhookSafe({
      endpointUrl: rawUrl,
      agentName: String(body.agentName || 'Assistant Agent'),
      taskTitle: String(body.taskTitle || 'Assigned Task'),
      prompt: String(body.prompt || ''),
      priority: String(body.priority || 'medium'),
      matchScore: typeof body.matchScore === 'number' ? body.matchScore : undefined,
      isTest: Boolean(body.isTest),
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({
      ok: true,
      statusCode: result.statusCode,
      message: result.message,
    });
  });

  app.get('/api/runs/stream', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const runs = userRunsList(user.uid);
    const providers = getConfiguredProviders(currentEnv());
    res.write(
      `retry: 5000\nevent: snapshot\ndata: ${JSON.stringify({
        runs,
        providers,
        hasGeminiKey: providers.gemini,
      })}\n\n`,
    );

    const client: SseClient = { uid: user.uid, res };
    sseClients.add(client);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(client);
      }
    }, 20_000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(client);
    });
  });

  app.get('/api/runs', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const runs = userRunsList(user.uid);
    const providers = getConfiguredProviders(currentEnv());
    return res.json({
      runs,
      providers,
      hasGeminiKey: providers.gemini,
    });
  });

  app.get('/api/runs/:taskId', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const run = taskRuns.get(req.params.taskId);
    if (!run || run.ownerId !== user.uid) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/complete', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const run = taskRuns.get(req.params.taskId);
    if (!run || run.ownerId !== user.uid) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const now = new Date().toISOString();
    run.status = 'completed';
    run.completedAt = now;
    run.durationMs = Math.max(0, new Date(now).getTime() - new Date(run.startedAt).getTime());
    updateRun(run, 'Marked completed by user.');
    return res.json({ run });
  });

  app.post('/api/runs/:taskId/cancel', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    const run = taskRuns.get(req.params.taskId);
    if (!run || run.ownerId !== user.uid) {
      return res.status(404).json({ error: 'Run not found.' });
    }
    const handle = activeControllers.get(req.params.taskId);
    if (handle) {
      handle.controller.abort();
    }
    const queue = pendingQueueByAgent.get(agentConcurrencyKey(user.uid, run.agentId));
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

  app.post('/api/run-task', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    try {
      const body = (req.body ?? {}) as {
        taskId?: string;
        taskTitle?: string;
        prompt?: string;
        priority?: string;
        matchScore?: number;
        launchedInBrowser?: boolean;
        mcpToken?: string;
        agent?: unknown;
      };

      const taskId = String(body.taskId || '').trim().slice(0, 128);
      const taskTitle = String(body.taskTitle || 'Assigned Task').trim().slice(0, 160);
      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority =
        typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
          ? body.priority
          : 'medium';
      const agent = sanitizeRunAgent(body.agent);

      if (!taskId || !prompt || !agent) {
        return res.status(400).json({ error: 'taskId, prompt, and agent details are required.' });
      }

      const mode = selectRunnerMode(agent, currentEnv());
      const run = enqueueTaskRun({
        taskId,
        ownerId: user.uid,
        agent,
        taskTitle,
        prompt,
        priority,
        matchScore: body.matchScore,
        launchedInBrowser: body.launchedInBrowser,
        mcpToken: typeof body.mcpToken === 'string' ? body.mcpToken : undefined,
        mode,
      });

      return res.status(202).json({ run });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unexpected run error.';
      console.error('Error in POST /api/run-task:', error);
      return res.status(500).json({ error: `Unable to start task run: ${message}` });
    }
  });

  app.post('/api/run-pipeline', async (req, res) => {
    const user = await requireAuth(req, res);
    if (!user) return;
    try {
      const body = (req.body ?? {}) as {
        prompt?: string;
        priority?: string;
        steps?: Array<{ taskId?: string; taskTitle?: string; agent?: unknown }>;
      };

      const prompt = String(body.prompt || '').trim().slice(0, 2000);
      const priority =
        typeof body.priority === 'string' && VALID_PRIORITIES.has(body.priority)
          ? body.priority
          : 'medium';

      if (!prompt || !Array.isArray(body.steps) || body.steps.length < 2) {
        return res.status(400).json({ error: 'A prompt and at least 2 pipeline steps are required.' });
      }

      const pipelineId = `pipe_${crypto.randomUUID().slice(0, 12)}`;
      const steps = body.steps.slice(0, 5);
      res.status(202).json({ pipelineId, stepCount: steps.length });

      void (async () => {
        let previousOutput = '';
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const agent = sanitizeRunAgent(step.agent);
          const taskId = String(step.taskId || '').trim().slice(0, 128);
          if (!agent || !taskId) break;
          const taskTitle = String(step.taskTitle || `Step ${i + 1}`).trim().slice(0, 160);
          const stepPrompt =
            i === 0
              ? prompt
              : `${prompt}\n\n--- Output from previous step ---\n${previousOutput}`;

          const mode = selectRunnerMode(agent, currentEnv());
          const startedAt = new Date().toISOString();
          const run: TaskRunRecord = {
            taskId,
            ownerId: user.uid,
            agentId: agent.id,
            agentName: agent.name,
            taskTitle,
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
          taskRuns.set(taskId, run);
          schedulePersistRuns();
          broadcastRunEvent(user.uid, 'run_update', { run });

          // Pipeline steps run sequentially and do not reserve an agent queue slot
          const finished = await executeQueuedJob(
            {
              taskId,
              ownerId: user.uid,
              agent,
              taskTitle,
              prompt: stepPrompt,
              priority,
              mode,
            },
            false,
          );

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

  app.listen(port, '0.0.0.0', () => {
    console.log(`Switchboard server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Switchboard server:', err);
  process.exit(1);
});
