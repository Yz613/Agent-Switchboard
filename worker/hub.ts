import { DurableObject } from 'cloudflare:workers';
import {
  findMentionedPeers,
  isLiveExecutableMode,
  resolveExecutionMode,
  type ChatTurn,
  type ExecutableAgent,
  type ProviderKeysInput,
} from '../src/lib/agentExecution';
import {
  chooseAutoRoute,
  generateReplyToken,
  parseInboundPayload,
  readBearerToken,
  tokensMatch,
  type AgentRoutingInput,
} from '../src/lib/hubLogic';
import type { AgentTypingState, BusMessage, TaskRunRecord } from '../src/types';
import { executeAgent, getEnvKeys, getProviders, jsonResponse, type Env } from './shared';

export const HUB_HEADER_ID = 'x-sb-hub-id';
export const HUB_HEADER_ORIGIN = 'x-sb-origin';
export const HUB_HEADER_OWNER = 'x-sb-owner';

type StreamKind = 'bus' | 'runs';

interface BusAgent extends ExecutableAgent {
  availability?: string;
}

interface StoredWorkspace {
  agents?: {
    id: string;
    name: string;
    tagline?: string;
    description?: string;
    capabilities?: string[];
    accentColor?: string;
    endpointUrl?: string;
    connectionType?: ExecutableAgent['connectionType'];
    provider?: ExecutableAgent['provider'];
    model?: string;
    systemPrompt?: string;
  }[];
  [key: string]: unknown;
}

const MAX_MESSAGES = 500;
const MAX_RUNS = 200;
const MAX_WORKSPACE_BYTES = 1_000_000;
const ASYNC_REPLY_WINDOW_MS = 15 * 60 * 1000;
const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const SYSTEM_SENDER = { senderType: 'system' as const, senderId: 'switchboard', senderName: 'Switchboard' };

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * One hub per workspace. Holds the conversation, task runs, bot reply tokens, and the synced
 * workspace in SQLite, and pushes live updates to the owner's browsers over hibernating WebSockets.
 */
export class SwitchboardHub extends DurableObject<Env> {
  private sql: SqlStorage;
  private typing = new Map<string, AgentTypingState>();
  private channelControllers = new Map<string, Set<AbortController>>();
  private runControllers = new Map<string, AbortController>();
  private lastClientKeys: ProviderKeysInput | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      this.recoverInterruptedWork();
    });
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_channel_created ON messages (channel_id, created_at);
      CREATE INDEX IF NOT EXISTS messages_created ON messages (created_at);
      CREATE TABLE IF NOT EXISTS runs (
        task_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_tokens (
        agent_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_replies (
        ref_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        deadline INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  /**
   * A fresh instance has no in-flight agent calls, so anything still marked as streaming or
   * running (and not waiting on a bot's reply URL) was cut off by a restart.
   */
  private recoverInterruptedWork() {
    const stuckMessages = this.sql
      .exec<{ body: string }>(
        `SELECT body FROM messages WHERE status = 'streaming' AND id NOT IN (SELECT ref_id FROM pending_replies WHERE kind = 'message')`,
      )
      .toArray();
    for (const row of stuckMessages) {
      const msg = JSON.parse(row.body) as BusMessage;
      msg.status = 'error';
      msg.error = 'Interrupted before the reply finished. Send the message again.';
      if (!msg.content) msg.content = msg.error;
      msg.updatedAt = nowIso();
      this.saveMessage(msg);
    }
    const stuckRuns = this.sql
      .exec<{ body: string }>(
        `SELECT body FROM runs WHERE status IN ('running', 'queued') AND task_id NOT IN (SELECT ref_id FROM pending_replies WHERE kind = 'run')`,
      )
      .toArray();
    for (const row of stuckRuns) {
      const run = JSON.parse(row.body) as TaskRunRecord;
      run.status = 'failed';
      run.error = 'Interrupted before the run finished. Run it again.';
      run.completedAt = nowIso();
      run.logs.push({ at: run.completedAt, message: run.error });
      this.saveRun(run);
    }
  }

  // ---------- storage ----------

  private saveMessage(msg: BusMessage) {
    this.sql.exec(
      `INSERT INTO messages (id, channel_id, status, created_at, body) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, body = excluded.body`,
      msg.id,
      msg.channelId,
      msg.status,
      msg.createdAt,
      JSON.stringify(msg),
    );
  }

  private upsertMessage(msg: BusMessage) {
    const isNew = this.sql.exec('SELECT 1 FROM messages WHERE id = ?', msg.id).toArray().length === 0;
    this.saveMessage(msg);
    if (isNew) {
      this.sql.exec(
        `DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY created_at DESC LIMIT ${MAX_MESSAGES})`,
      );
    }
    this.broadcast('bus', 'message_upsert', { message: msg });
  }

  private getMessage(id: string): BusMessage | undefined {
    const row = this.sql.exec<{ body: string }>('SELECT body FROM messages WHERE id = ?', id).toArray()[0];
    return row ? (JSON.parse(row.body) as BusMessage) : undefined;
  }

  private listMessages(channelId?: string, limit = MAX_MESSAGES): BusMessage[] {
    const rows = channelId
      ? this.sql
          .exec<{ body: string }>(
            'SELECT body FROM messages WHERE channel_id = ? ORDER BY created_at DESC LIMIT ?',
            channelId,
            limit,
          )
          .toArray()
      : this.sql.exec<{ body: string }>('SELECT body FROM messages ORDER BY created_at DESC LIMIT ?', limit).toArray();
    return rows.map((r) => JSON.parse(r.body) as BusMessage).reverse();
  }

  private saveRun(run: TaskRunRecord) {
    this.sql.exec(
      `INSERT INTO runs (task_id, status, started_at, body) VALUES (?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET status = excluded.status, started_at = excluded.started_at, body = excluded.body`,
      run.taskId,
      run.status,
      run.startedAt,
      JSON.stringify(run),
    );
  }

  private upsertRun(run: TaskRunRecord) {
    this.saveRun(run);
    this.sql.exec(
      `DELETE FROM runs WHERE task_id NOT IN (SELECT task_id FROM runs ORDER BY started_at DESC LIMIT ${MAX_RUNS})`,
    );
    this.broadcast('runs', 'run_update', { run });
  }

  private getRun(taskId: string): TaskRunRecord | undefined {
    const row = this.sql.exec<{ body: string }>('SELECT body FROM runs WHERE task_id = ?', taskId).toArray()[0];
    return row ? (JSON.parse(row.body) as TaskRunRecord) : undefined;
  }

  private listRuns(): TaskRunRecord[] {
    return this.sql
      .exec<{ body: string }>('SELECT body FROM runs ORDER BY started_at DESC')
      .toArray()
      .map((r) => JSON.parse(r.body) as TaskRunRecord);
  }

  private kvGet(key: string): string | undefined {
    return this.sql.exec<{ value: string }>('SELECT value FROM kv WHERE key = ?', key).toArray()[0]?.value;
  }

  private kvSet(key: string, value: string) {
    this.sql.exec(
      'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  private agentToken(agentId: string, rotate = false): string {
    const existing = this.sql
      .exec<{ token: string }>('SELECT token FROM agent_tokens WHERE agent_id = ?', agentId)
      .toArray()[0]?.token;
    if (existing && !rotate) return existing;
    const token = generateReplyToken();
    this.sql.exec(
      `INSERT INTO agent_tokens (agent_id, token, created_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`,
      agentId,
      token,
      nowIso(),
    );
    return token;
  }

  private replyUrlFor(agentId: string): string {
    const origin = this.kvGet('origin') ?? '';
    const hubId = this.kvGet('hub_id') ?? '';
    return `${origin}/api/hooks/${hubId}/${encodeURIComponent(agentId)}`;
  }

  private workspaceAgents(): BusAgent[] {
    const raw = this.kvGet('workspace');
    if (!raw) return [];
    try {
      const ws = JSON.parse(raw) as StoredWorkspace;
      return Array.isArray(ws.agents) ? ws.agents.filter((a) => a && a.id && a.name) : [];
    } catch {
      return [];
    }
  }

  private async awaitReply(kind: 'message' | 'run', refId: string, agentId: string) {
    const deadline = Date.now() + ASYNC_REPLY_WINDOW_MS;
    this.sql.exec(
      `INSERT INTO pending_replies (ref_id, kind, agent_id, deadline) VALUES (?, ?, ?, ?)
       ON CONFLICT(ref_id) DO UPDATE SET deadline = excluded.deadline`,
      refId,
      kind,
      agentId,
      deadline,
    );
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > deadline) await this.ctx.storage.setAlarm(deadline);
  }

  private clearPending(refId: string) {
    this.sql.exec('DELETE FROM pending_replies WHERE ref_id = ?', refId);
  }

  async alarm() {
    const now = Date.now();
    const expired = this.sql
      .exec<{ ref_id: string; kind: string }>('SELECT ref_id, kind FROM pending_replies WHERE deadline <= ?', now)
      .toArray();
    for (const row of expired) {
      this.clearPending(row.ref_id);
      if (row.kind === 'message') {
        const msg = this.getMessage(row.ref_id);
        if (msg && msg.status === 'streaming') {
          msg.status = 'error';
          msg.error = `No reply from ${msg.senderName} within 15 minutes.`;
          msg.content = msg.error;
          msg.updatedAt = nowIso();
          this.upsertMessage(msg);
        }
      } else {
        const run = this.getRun(row.ref_id);
        if (run && run.status === 'running') {
          run.status = 'failed';
          run.error = `No reply from ${run.agentName} within 15 minutes.`;
          run.completedAt = nowIso();
          run.logs.push({ at: run.completedAt, message: run.error });
          this.upsertRun(run);
        }
      }
    }
    const next = this.sql
      .exec<{ deadline: number }>('SELECT MIN(deadline) AS deadline FROM pending_replies')
      .toArray()[0]?.deadline;
    if (typeof next === 'number') await this.ctx.storage.setAlarm(next);
  }

  // ---------- live streams ----------

  private broadcast(kind: StreamKind, event: string, data: unknown) {
    const frame = JSON.stringify({ event, data });
    for (const ws of this.ctx.getWebSockets(kind)) {
      try {
        ws.send(frame);
      } catch {
        // The socket is closing; the client reconnects and gets a fresh snapshot.
      }
    }
  }

  private setTyping(state: AgentTypingState) {
    const key = `${state.channelId}:${state.agentId}`;
    if (state.status === 'typing') this.typing.set(key, state);
    else this.typing.delete(key);
    this.broadcast('bus', 'agent_typing', state);
  }

  async webSocketMessage() {
    // Clients only send keepalive pings, which the auto-response answers without waking the hub.
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
  }

  private openStream(kind: StreamKind): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [kind]);
    if (kind === 'bus') {
      server.send(
        JSON.stringify({
          event: 'snapshot',
          data: { messages: this.listMessages(), typing: [...this.typing.values()] },
        }),
      );
    } else {
      const providers = getProviders(this.env);
      server.send(
        JSON.stringify({
          event: 'snapshot',
          data: { runs: this.listRuns(), providers, hasGeminiKey: providers.gemini },
        }),
      );
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- request handling ----------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;
    const isOwner = request.headers.get(HUB_HEADER_OWNER) === '1';
    const hubId = request.headers.get(HUB_HEADER_ID);
    const origin = request.headers.get(HUB_HEADER_ORIGIN);
    if (hubId && this.kvGet('hub_id') !== hubId) this.kvSet('hub_id', hubId);
    if (isOwner && origin && this.kvGet('origin') !== origin) this.kvSet('origin', origin);

    const hookMatch = /^\/api\/hooks\/[^/]+\/([^/]+)$/.exec(pathname);
    if (hookMatch && method === 'POST') {
      const agentId = decodeURIComponent(hookMatch[1]);
      const stored = this.sql
        .exec<{ token: string }>('SELECT token FROM agent_tokens WHERE agent_id = ?', agentId)
        .toArray()[0]?.token;
      const provided = readBearerToken(request.headers.get('Authorization')) || url.searchParams.get('token') || '';
      if (!stored || !tokensMatch(stored, provided)) {
        return jsonResponse({ ok: false, error: 'Invalid or missing reply token for this agent.' }, 401);
      }
      const body = await request.json().catch(() => ({}));
      return this.handleInbound(agentId, body);
    }

    if (!isOwner) return jsonResponse({ ok: false, error: 'Sign in to Switchboard first.' }, 401);

    if (pathname === '/api/hub/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse({ error: 'Expected a WebSocket upgrade.' }, 426);
      }
      return this.openStream(url.searchParams.get('stream') === 'runs' ? 'runs' : 'bus');
    }

    if (pathname === '/api/workspace' && method === 'GET') {
      const raw = this.kvGet('workspace');
      return jsonResponse({
        workspace: raw ? JSON.parse(raw) : null,
        updatedAt: Number(this.kvGet('workspace_updated_at') ?? 0),
      });
    }

    if (pathname === '/api/workspace' && method === 'PUT') {
      const text = await request.text();
      if (text.length > MAX_WORKSPACE_BYTES) {
        return jsonResponse({ ok: false, error: 'Workspace is too large to sync.' }, 413);
      }
      let parsed: { workspace?: unknown; updatedAt?: unknown };
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        return jsonResponse({ ok: false, error: 'Invalid JSON.' }, 400);
      }
      const updatedAt = Number(parsed.updatedAt);
      if (!parsed.workspace || typeof parsed.workspace !== 'object' || !Number.isFinite(updatedAt)) {
        return jsonResponse({ ok: false, error: 'workspace and updatedAt are required.' }, 400);
      }
      const current = Number(this.kvGet('workspace_updated_at') ?? 0);
      if (updatedAt < current) {
        return jsonResponse({ ok: false, stale: true, updatedAt: current }, 409);
      }
      this.kvSet('workspace', JSON.stringify(parsed.workspace));
      this.kvSet('workspace_updated_at', String(updatedAt));
      this.broadcast('bus', 'workspace_updated', { updatedAt });
      return jsonResponse({ ok: true, updatedAt });
    }

    const hookInfo = /^\/api\/hub\/agents\/([^/]+)\/hook(\/rotate)?$/.exec(pathname);
    if (hookInfo) {
      const agentId = decodeURIComponent(hookInfo[1]).slice(0, 128);
      const rotate = Boolean(hookInfo[2]) && method === 'POST';
      if (!rotate && method !== 'GET') return jsonResponse({ error: 'Method not allowed.' }, 405);
      return jsonResponse({ url: this.replyUrlFor(agentId), token: this.agentToken(agentId, rotate) });
    }

    if (pathname === '/api/bus/messages' && method === 'GET') {
      const channelId = url.searchParams.get('channelId') ?? undefined;
      return jsonResponse({ messages: this.listMessages(channelId), typing: [...this.typing.values()] });
    }

    if (pathname === '/api/bus/send' && method === 'POST') {
      return this.handleSend(await request.json().catch(() => ({})));
    }

    if (pathname === '/api/bus/forward' && method === 'POST') {
      return this.handleForward(await request.json().catch(() => ({})));
    }

    const ownerInbound =
      pathname === '/api/bus/inbound' ? '' : /^\/api\/agents\/([^/]+)\/inbound$/.exec(pathname)?.[1];
    if (ownerInbound !== undefined && method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { agentId?: unknown };
      const agentId = ownerInbound
        ? decodeURIComponent(ownerInbound)
        : typeof body.agentId === 'string' && body.agentId.trim()
          ? body.agentId.trim().slice(0, 128)
          : 'external_agent';
      return this.handleInbound(agentId, body);
    }

    const channelAction = /^\/api\/bus\/channels\/([^/]+)\/(stop|clear)$/.exec(pathname);
    if (channelAction && method === 'POST') {
      const channelId = decodeURIComponent(channelAction[1]);
      const controllers = this.channelControllers.get(channelId);
      if (controllers) {
        for (const ctrl of controllers) ctrl.abort();
        this.channelControllers.delete(channelId);
      }
      for (const [key, state] of this.typing.entries()) {
        if (state.channelId === channelId) {
          this.typing.delete(key);
          this.broadcast('bus', 'agent_typing', { ...state, status: 'idle', updatedAt: nowIso() });
        }
      }
      if (channelAction[2] === 'clear') {
        const ids = this.sql
          .exec<{ id: string }>('SELECT id FROM messages WHERE channel_id = ?', channelId)
          .toArray()
          .map((r) => r.id);
        this.sql.exec('DELETE FROM messages WHERE channel_id = ?', channelId);
        for (const id of ids) this.clearPending(id);
        this.broadcast('bus', 'channel_cleared', { channelId });
      }
      return jsonResponse({ ok: true });
    }

    if (pathname === '/api/runs' && method === 'GET') {
      const providers = getProviders(this.env);
      return jsonResponse({ runs: this.listRuns(), providers, hasGeminiKey: providers.gemini });
    }

    if (pathname === '/api/run-task' && method === 'POST') {
      return this.handleRunTask(await request.json().catch(() => ({})));
    }

    const runMatch = /^\/api\/runs\/([^/]+)(?:\/(complete|cancel))?$/.exec(pathname);
    if (runMatch) {
      const taskId = decodeURIComponent(runMatch[1]);
      const run = this.getRun(taskId);
      if (!run) return jsonResponse({ error: 'Run not found.' }, 404);
      if (!runMatch[2] && method === 'GET') return jsonResponse({ run });
      if (runMatch[2] && method === 'POST') {
        run.completedAt = nowIso();
        if (runMatch[2] === 'complete') {
          run.status = 'completed';
        } else {
          this.runControllers.get(taskId)?.abort();
          run.status = 'cancelled';
          run.error = 'Cancelled by user.';
        }
        this.clearPending(taskId);
        this.upsertRun(run);
        return jsonResponse({ run });
      }
    }

    return jsonResponse({ error: 'Not found.' }, 404);
  }

  // ---------- bus ----------

  private handleSend(raw: unknown): Response {
    const body = (raw && typeof raw === 'object' ? raw : {}) as {
      channelId?: string;
      content?: string;
      senderName?: string;
      targetAgentIds?: string[];
      maxHandoffs?: number;
      collaborate?: boolean;
      rounds?: number;
      replyToId?: string;
      agents?: BusAgent[];
      providerKeys?: ProviderKeysInput;
    };
    const channelId = String(body.channelId || 'general').trim().slice(0, 64);
    const content = String(body.content || '').trim().slice(0, 8000);
    const providedAgents = Array.isArray(body.agents) ? body.agents.slice(0, 60) : [];
    const allAgents = providedAgents.length > 0 ? providedAgents : this.workspaceAgents();
    if (!content) return jsonResponse({ ok: false, error: 'Message content is required.' }, 400);
    if (body.providerKeys) this.lastClientKeys = body.providerKeys;

    let targets: BusAgent[] = [];
    if (Array.isArray(body.targetAgentIds) && body.targetAgentIds.length > 0) {
      targets = body.targetAgentIds
        .map((id) => allAgents.find((a) => a.id === id))
        .filter((a): a is BusAgent => Boolean(a));
    } else {
      targets = findMentionedPeers(content, allAgents);
    }

    let autoRouteNote: string | null = null;
    if (targets.length === 0) {
      const availability: Record<string, AgentRoutingInput['availability']> = {};
      for (const a of allAgents) {
        if (a.availability === 'busy' || a.availability === 'offline') availability[a.id] = a.availability;
      }
      const route = chooseAutoRoute(content, allAgents, getEnvKeys(this.env), body.providerKeys, availability);
      autoRouteNote = route.note;
      if (route.kind === 'routed') targets = [route.agent as BusAgent];
    }

    const userMessage: BusMessage = {
      id: makeId('msg'),
      channelId,
      senderType: 'user',
      senderId: 'user',
      senderName: String(body.senderName || 'You').slice(0, 60),
      targetAgentId: targets.length === 1 ? targets[0].id : undefined,
      targetAgentName:
        targets.length === 1
          ? targets[0].name
          : targets.length > 1
            ? targets.map((t) => t.name).join(', ')
            : undefined,
      replyToId: body.replyToId,
      content,
      status: 'complete',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.upsertMessage(userMessage);
    if (autoRouteNote) {
      this.postSystemNote(channelId, autoRouteNote, userMessage.id);
    }

    if (targets.length > 0) {
      this.startBusLoop({
        channelId,
        initialTargets: targets,
        allAgents,
        initialPrompt: content,
        initialSenderName: userMessage.senderName,
        maxHandoffs: Math.max(0, Math.min(6, Number(body.maxHandoffs ?? 4))),
        collaborate: Boolean(body.collaborate),
        rounds: Math.max(1, Math.min(3, Number(body.rounds ?? 2))),
        clientKeys: body.providerKeys,
        replyToId: userMessage.id,
      });
    }

    return jsonResponse({ ok: true, sessionId: makeId('sess'), userMessage }, 202);
  }

  private handleForward(raw: unknown): Response {
    const body = (raw && typeof raw === 'object' ? raw : {}) as {
      channelId?: string;
      sourceMessageId?: string;
      targetAgentId?: string;
      note?: string;
      maxHandoffs?: number;
      agents?: BusAgent[];
      providerKeys?: ProviderKeysInput;
    };
    const channelId = String(body.channelId || 'general').trim().slice(0, 64);
    const sourceMsg = body.sourceMessageId ? this.getMessage(body.sourceMessageId) : undefined;
    const providedAgents = Array.isArray(body.agents) ? body.agents.slice(0, 60) : [];
    const allAgents = providedAgents.length > 0 ? providedAgents : this.workspaceAgents();
    const target = allAgents.find((a) => a.id === body.targetAgentId);
    if (!sourceMsg || !target) {
      return jsonResponse({ ok: false, error: 'Source message and target agent are required.' }, 400);
    }
    if (body.providerKeys) this.lastClientKeys = body.providerKeys;
    const prompt = body.note?.trim()
      ? `${body.note.trim()}\n\nForwarded from ${sourceMsg.senderName}:\n${sourceMsg.content}`
      : `Forwarded from ${sourceMsg.senderName}:\n\n${sourceMsg.content}`;
    this.startBusLoop({
      channelId,
      initialTargets: [target],
      allAgents,
      initialPrompt: prompt,
      initialSenderName: sourceMsg.senderName,
      maxHandoffs: Math.max(0, Math.min(6, Number(body.maxHandoffs ?? 3))),
      collaborate: false,
      rounds: 1,
      clientKeys: body.providerKeys,
      replyToId: sourceMsg.id,
    });
    return jsonResponse({ ok: true, sessionId: makeId('sess') }, 202);
  }

  private postSystemNote(channelId: string, content: string, replyToId?: string) {
    const at = nowIso();
    this.upsertMessage({
      id: makeId('msg'),
      channelId,
      ...SYSTEM_SENDER,
      replyToId,
      content,
      status: 'complete',
      createdAt: at,
      updatedAt: at,
    });
  }

  private startBusLoop(params: {
    channelId: string;
    initialTargets: BusAgent[];
    allAgents: BusAgent[];
    initialPrompt: string;
    initialSenderName: string;
    maxHandoffs: number;
    collaborate: boolean;
    rounds: number;
    clientKeys?: ProviderKeysInput;
    replyToId?: string;
  }) {
    const controller = new AbortController();
    let set = this.channelControllers.get(params.channelId);
    if (!set) {
      set = new Set();
      this.channelControllers.set(params.channelId, set);
    }
    set.add(controller);
    const work = this.runBusLoop({ ...params, signal: controller.signal })
      .catch((err) => {
        console.error(JSON.stringify({ message: 'bus loop failed', error: String(err) }));
      })
      .finally(() => {
        const active = this.channelControllers.get(params.channelId);
        if (active) {
          active.delete(controller);
          if (active.size === 0) this.channelControllers.delete(params.channelId);
        }
      });
    this.ctx.waitUntil(work);
  }

  private async runBusLoop(params: {
    channelId: string;
    initialTargets: BusAgent[];
    allAgents: BusAgent[];
    initialPrompt: string;
    initialSenderName: string;
    maxHandoffs: number;
    collaborate: boolean;
    rounds: number;
    clientKeys?: ProviderKeysInput;
    replyToId?: string;
    signal: AbortSignal;
  }) {
    const queue: { agent: BusAgent; fromName: string; prompt: string; replyToId?: string }[] = [];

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
            replyToId: params.replyToId,
          });
        }
      }
    } else {
      for (const agent of params.initialTargets) {
        queue.push({ agent, fromName: params.initialSenderName, prompt: params.initialPrompt, replyToId: params.replyToId });
      }
    }

    let handoffsUsed = 0;
    const envKeys = getEnvKeys(this.env);

    while (queue.length > 0 && !params.signal.aborted) {
      const step = queue.shift()!;
      const msgId = makeId('msg');
      const startedAt = nowIso();
      const pendingMsg: BusMessage = {
        id: msgId,
        channelId: params.channelId,
        senderType: 'agent',
        senderId: step.agent.id,
        senderName: step.agent.name,
        senderColor: step.agent.accentColor as BusMessage['senderColor'],
        replyToId: step.replyToId,
        content: '',
        status: 'streaming',
        createdAt: startedAt,
        updatedAt: startedAt,
      };
      this.upsertMessage(pendingMsg);
      this.setTyping({
        channelId: params.channelId,
        messageId: msgId,
        agentId: step.agent.id,
        agentName: step.agent.name,
        status: 'typing',
        updatedAt: startedAt,
      });

      const recent = this.listMessages(params.channelId, 16).filter(
        (m) => m.id !== msgId && m.senderType !== 'system' && m.content.trim().length > 0,
      );
      // Avoid duplicating the triggering user message since executeAgent appends step.prompt.
      const historyMessages =
        step.replyToId && recent.length > 0 && recent[recent.length - 1].id === step.replyToId
          ? recent.slice(0, -1)
          : recent;
      const channelHistory: ChatTurn[] = historyMessages.slice(-14).map((m) => ({
        role: m.senderType === 'agent' && m.senderId === step.agent.id ? 'assistant' : 'user',
        content: m.senderType === 'agent' && m.senderId === step.agent.id ? m.content : `[${m.senderName}]: ${m.content}`,
      }));

      try {
        let accumulated = '';
        const result = await executeAgent({
          agent: step.agent,
          prompt: step.prompt,
          history: channelHistory,
          peers: params.allAgents,
          collaborateMode: params.collaborate,
          envKeys,
          clientKeys: params.clientKeys,
          signal: params.signal,
          onToken: (delta) => {
            accumulated += delta;
            pendingMsg.content = accumulated;
            this.broadcast('bus', 'message_delta', {
              channelId: params.channelId,
              messageId: msgId,
              delta,
              content: accumulated,
            });
          },
          webhook: {
            channelId: params.channelId,
            messageId: msgId,
            replyUrl: this.replyUrlFor(step.agent.id),
            replyToken: this.agentToken(step.agent.id),
            history: recent.slice(-10).map((m) => ({ sender: m.senderName, content: m.content.slice(0, 2000) })),
          },
        });

        pendingMsg.mode = result.mode;
        pendingMsg.updatedAt = nowIso();
        if (result.awaitingReply) {
          pendingMsg.content = `Sent to ${step.agent.name}. Waiting for its reply...`;
          await this.awaitReply('message', msgId, step.agent.id);
          this.upsertMessage({ ...pendingMsg });
          continue;
        }

        pendingMsg.content = result.output;
        pendingMsg.status = 'complete';

        const handoffPeers =
          !params.collaborate &&
          handoffsUsed < params.maxHandoffs &&
          !params.signal.aborted &&
          !/\[DONE\]/i.test(result.output)
            ? findMentionedPeers(result.output, params.allAgents, step.agent.id).filter((peer) =>
                isLiveExecutableMode(resolveExecutionMode(peer, envKeys, params.clientKeys).mode),
              )
            : [];

        if (handoffPeers.length > 0) {
          pendingMsg.targetAgentId = handoffPeers[0].id;
          pendingMsg.targetAgentName = handoffPeers.map((p) => p.name).join(', ');
        }
        this.upsertMessage({ ...pendingMsg });

        for (const peer of handoffPeers) {
          if (handoffsUsed >= params.maxHandoffs) break;
          handoffsUsed += 1;
          queue.push({
            agent: peer,
            fromName: step.agent.name,
            prompt: `${step.agent.name} handed off to you:\n\n${result.output}`,
            replyToId: msgId,
          });
        }
      } catch (err) {
        pendingMsg.status = 'error';
        pendingMsg.error = params.signal.aborted
          ? 'Stopped by user.'
          : err instanceof Error
            ? err.message
            : 'Agent execution failed.';
        if (!pendingMsg.content) pendingMsg.content = pendingMsg.error;
        pendingMsg.updatedAt = nowIso();
        this.upsertMessage({ ...pendingMsg });
      } finally {
        this.setTyping({
          channelId: params.channelId,
          messageId: msgId,
          agentId: step.agent.id,
          agentName: step.agent.name,
          status: 'idle',
          updatedAt: nowIso(),
        });
      }
    }
  }

  private handleInbound(agentId: string, raw: unknown): Response {
    const payload = parseInboundPayload(raw);
    const knownAgent = this.workspaceAgents().find((a) => a.id === agentId);
    const agentName = payload.agentName || knownAgent?.name || agentId;

    if (payload.taskId) {
      const run = this.getRun(payload.taskId);
      if (!run || run.agentId !== agentId) {
        return jsonResponse({ ok: false, error: 'No run for this agent matches that taskId.' }, 404);
      }
      if (payload.content) {
        run.output = payload.content;
        if (payload.status !== 'streaming') {
          run.status = payload.status === 'error' ? 'failed' : 'completed';
          if (payload.status === 'error') run.error = payload.content;
          run.completedAt = nowIso();
          run.durationMs = Date.parse(run.completedAt) - Date.parse(run.startedAt);
          run.logs.push({ at: run.completedAt, message: `${agentName} replied through its reply URL.` });
          this.clearPending(run.taskId);
        }
        this.upsertRun(run);
      }
      return jsonResponse({ ok: true, run });
    }

    const existing = payload.messageId ? this.getMessage(payload.messageId) : undefined;
    if (payload.messageId && (!existing || existing.senderId !== agentId)) {
      return jsonResponse({ ok: false, error: 'No message from this agent matches that messageId.' }, 404);
    }
    const channelId = existing?.channelId || payload.channelId || 'general';

    if (typeof payload.isTyping === 'boolean') {
      this.setTyping({
        channelId,
        messageId: existing?.id ?? makeId('msg'),
        agentId,
        agentName,
        status: payload.isTyping ? 'typing' : 'idle',
        updatedAt: nowIso(),
      });
    }

    if (!payload.content) return jsonResponse({ ok: true });

    const at = nowIso();
    const msg: BusMessage = existing
      ? { ...existing, content: payload.content, status: payload.status, updatedAt: at }
      : {
          id: makeId('msg'),
          channelId,
          senderType: 'agent',
          senderId: agentId,
          senderName: agentName,
          senderColor: knownAgent?.accentColor as BusMessage['senderColor'],
          content: payload.content,
          mode: 'webhook',
          status: payload.status,
          createdAt: at,
          updatedAt: at,
        };
    if (payload.status === 'error') msg.error = payload.content;
    if (payload.status !== 'streaming') this.clearPending(msg.id);
    this.upsertMessage(msg);

    if (msg.status === 'complete') {
      const roster = this.workspaceAgents();
      const envKeys = getEnvKeys(this.env);
      const mentioned = findMentionedPeers(msg.content, roster, agentId).filter((peer) =>
        isLiveExecutableMode(resolveExecutionMode(peer, envKeys, this.lastClientKeys).mode),
      );
      if (mentioned.length > 0) {
        this.startBusLoop({
          channelId,
          initialTargets: mentioned,
          allAgents: roster,
          initialPrompt: `${agentName} handed off to you:\n\n${msg.content}`,
          initialSenderName: agentName,
          maxHandoffs: 3,
          collaborate: false,
          rounds: 1,
          clientKeys: this.lastClientKeys,
          replyToId: msg.id,
        });
      }
    }

    return jsonResponse({ ok: true, message: msg });
  }

  // ---------- task runs ----------

  private handleRunTask(raw: unknown): Response {
    const body = (raw && typeof raw === 'object' ? raw : {}) as {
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

    const agent: ExecutableAgent = {
      ...body.agent,
      apiKey: body.apiKey || body.agent.apiKey,
      mcpToken: body.mcpToken || body.agent.mcpToken,
    };
    const envKeys = getEnvKeys(this.env);
    if (body.providerKeys) this.lastClientKeys = body.providerKeys;
    const resolved = resolveExecutionMode(agent, envKeys, body.providerKeys);
    const startedAt = nowIso();
    const run: TaskRunRecord = {
      taskId,
      agentId: String(agent.id).slice(0, 128),
      agentName: String(agent.name).slice(0, 60),
      taskTitle,
      prompt,
      priority,
      connectionType: agent.connectionType || 'none',
      endpointUrl: String(agent.endpointUrl || '').trim().slice(0, 300),
      status: resolved.mode === 'web_launch' ? 'launched' : 'running',
      mode: resolved.mode,
      startedAt,
      output:
        resolved.mode === 'web_launch'
          ? `Prepared web launch for ${agent.name} (${agent.endpointUrl || 'launch URL'}). Add an API key in Connections to stream live replies from ${agent.name} inside Switchboard.`
          : '',
      logs: [{ at: startedAt, message: `Dispatched to ${agent.name} via ${resolved.mode}.` }],
    };
    this.clearPending(taskId);
    this.upsertRun(run);

    if (resolved.mode !== 'web_launch') {
      this.runControllers.get(taskId)?.abort();
      const controller = new AbortController();
      this.runControllers.set(taskId, controller);
      const work = (async () => {
        const t0 = Date.now();
        let lastBroadcastAt = 0;
        try {
          let acc = '';
          const res = await executeAgent({
            agent,
            prompt,
            history: [],
            peers: [],
            envKeys,
            clientKeys: body.providerKeys,
            signal: controller.signal,
            onToken: (delta) => {
              acc += delta;
              run.output = acc;
              const now = Date.now();
              if (now - lastBroadcastAt >= 100) {
                lastBroadcastAt = now;
                this.broadcast('runs', 'run_update', { run });
              }
            },
            webhook: {
              taskId,
              replyUrl: this.replyUrlFor(run.agentId),
              replyToken: this.agentToken(run.agentId),
            },
          });
          if (controller.signal.aborted) return;
          run.mode = res.mode;
          if (res.awaitingReply) {
            run.logs.push({ at: nowIso(), message: `Waiting for ${run.agentName} to reply through its reply URL.` });
            await this.awaitReply('run', taskId, run.agentId);
            this.upsertRun(run);
            return;
          }
          run.output = res.output;
          run.status = 'completed';
          run.completedAt = nowIso();
          run.durationMs = Date.now() - t0;
          run.logs.push({ at: run.completedAt, message: `Completed via ${res.mode} in ${run.durationMs}ms.` });
        } catch (err) {
          if (controller.signal.aborted) return;
          run.status = 'failed';
          run.error = err instanceof Error ? err.message : 'Execution failed.';
          run.completedAt = nowIso();
          run.durationMs = Date.now() - t0;
          run.logs.push({ at: run.completedAt, message: `Failed: ${run.error}` });
        } finally {
          if (this.runControllers.get(taskId) === controller) this.runControllers.delete(taskId);
        }
        this.upsertRun(run);
      })();
      this.ctx.waitUntil(work);
    }

    return jsonResponse({ run }, 202);
  }
}
