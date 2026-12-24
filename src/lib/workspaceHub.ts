import { dispatchWebhookSafe } from './backendCore.ts';
import type { ServerMonitorRecord } from './d1Store.ts';
import { callMcpTool, discoverMcpTools } from './mcpProxy.ts';
import { buildToolArguments, diffFeed, extractFeedItems, pickTool } from './switchboardRouter.ts';

export interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket(ws: WebSocket): void;
  getWebSockets(): WebSocket[];
}

interface MonitorRuntimeRecord extends ServerMonitorRecord {
  nextRunAt: number;
  mcpToken?: string;
}

declare class WebSocketPair {
  0: WebSocket;
  1: WebSocket;
}

const MONITORS_KEY = 'sb_monitors_v1';

export class WorkspaceHub {
  private readonly ctx: DurableObjectStateLike;

  constructor(ctx: DurableObjectStateLike, _env: unknown) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Hibernatable WebSocket upgrade for live run updates, LLM token chunks & monitor alerts
    if (pathname === '/ws') {
      const upgrade = request.headers.get('Upgrade');
      if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.ctx.acceptWebSocket(server);
      try {
        server.send(JSON.stringify({ event: 'connected', data: { at: new Date().toISOString() } }));
      } catch {
        // Ignore initial send errors
      }
      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit & { webSocket: WebSocket });
    }

    // 2. Broadcast an event to all connected tabs/devices for this workspace
    if (pathname === '/broadcast' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { event?: string; data?: unknown };
      if (typeof body.event === 'string') {
        this.broadcast(body.event, body.data);
      }
      return Response.json({ ok: true, clients: this.ctx.getWebSockets().length });
    }

    // 3. List durable 24/7 monitors
    if (pathname === '/monitors' && request.method === 'GET') {
      const monitors = await this.loadMonitors();
      return Response.json({
        monitors: monitors.map(({ mcpToken: _secret, ...safe }) => safe),
      });
    }

    // 4. Create or update a 24/7 monitor and schedule alarm
    if (pathname === '/monitors' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Partial<MonitorRuntimeRecord>;
      if (!body.title || !body.endpointUrl || !body.instruction) {
        return Response.json({ error: 'title, instruction, and endpointUrl are required.' }, { status: 400 });
      }
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const intervalMs = Math.max(60_000, Number(body.intervalMs) || 15 * 60_000);
      const monitors = await this.loadMonitors();
      const id = body.id?.trim() || `mon_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const existingIdx = monitors.findIndex((m) => m.id === id);

      const record: MonitorRuntimeRecord = {
        id,
        workspaceId: String(body.workspaceId || ''),
        ownerUid: String(body.ownerUid || ''),
        title: String(body.title).slice(0, 120),
        instruction: String(body.instruction).slice(0, 1000),
        agentId: String(body.agentId || 'rss-news'),
        agentName: String(body.agentName || 'RSS News'),
        endpointUrl: String(body.endpointUrl).slice(0, 300),
        intervalMs,
        enabled: body.enabled !== false,
        alertWebhookUrl: String(body.alertWebhookUrl || '').slice(0, 300),
        seenIds: Array.isArray(body.seenIds) ? body.seenIds.slice(-500) : [],
        lastCheckAt: body.lastCheckAt ?? null,
        lastNewCount: Number(body.lastNewCount) || 0,
        lastSummary: String(body.lastSummary || ''),
        createdAt: existingIdx >= 0 ? monitors[existingIdx].createdAt : nowIso,
        updatedAt: nowIso,
        nextRunAt: now + intervalMs,
        mcpToken: typeof body.mcpToken === 'string' ? body.mcpToken : existingIdx >= 0 ? monitors[existingIdx].mcpToken : undefined,
      };

      if (existingIdx >= 0) {
        monitors[existingIdx] = record;
      } else {
        monitors.unshift(record);
      }
      await this.saveMonitors(monitors.slice(0, 30));
      await this.scheduleNextAlarm(monitors);

      const { mcpToken: _hidden, ...safe } = record;
      this.broadcast('monitor_updated', { monitor: safe });
      return Response.json({ monitor: safe }, { status: 201 });
    }

    // 5. Delete or trigger a specific monitor
    if (pathname.startsWith('/monitors/')) {
      const parts = pathname.split('/');
      const monitorId = decodeURIComponent(parts[2] || '');
      const action = parts[3];
      const monitors = await this.loadMonitors();
      const idx = monitors.findIndex((m) => m.id === monitorId);
      if (idx < 0) {
        return Response.json({ error: 'Monitor not found.' }, { status: 404 });
      }

      if (request.method === 'DELETE' && !action) {
        monitors.splice(idx, 1);
        await this.saveMonitors(monitors);
        await this.scheduleNextAlarm(monitors);
        this.broadcast('monitor_deleted', { id: monitorId });
        return Response.json({ ok: true });
      }

      if (request.method === 'POST' && action === 'check') {
        const updated = await this.executeMonitorCheck(monitors[idx]);
        monitors[idx] = updated;
        await this.saveMonitors(monitors);
        await this.scheduleNextAlarm(monitors);
        const { mcpToken: _hidden, ...safe } = updated;
        return Response.json({ monitor: safe });
      }
    }

    return new Response('Not found', { status: 404 });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message === 'string' && message === 'ping') {
      try {
        ws.send(JSON.stringify({ event: 'pong', data: { at: Date.now() } }));
      } catch {
        // Ignore closed socket
      }
    }
  }

  webSocketClose(_ws: WebSocket): void {
    // Hibernatable WebSocket cleanup is handled automatically by the runtime
  }

  async alarm(): Promise<void> {
    const monitors = await this.loadMonitors();
    const now = Date.now();
    let changed = false;

    for (let i = 0; i < monitors.length; i++) {
      const mon = monitors[i];
      if (!mon.enabled) continue;
      if (mon.nextRunAt > now + 2000) continue;
      monitors[i] = await this.executeMonitorCheck(mon);
      changed = true;
    }

    if (changed) {
      await this.saveMonitors(monitors);
    }
    await this.scheduleNextAlarm(monitors);
  }

  private async executeMonitorCheck(mon: MonitorRuntimeRecord): Promise<MonitorRuntimeRecord> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const nextRunAt = now + Math.max(60_000, mon.intervalMs);

    try {
      const discovered = await discoverMcpTools({
        endpointUrl: mon.endpointUrl,
        token: mon.mcpToken,
      });
      if (!discovered.ok) throw new Error(discovered.error);
      const tool = pickTool(discovered.tools, 'news', mon.instruction);
      if (!tool) throw new Error(`No callable news/monitor tool on ${mon.agentName}.`);

      const args = buildToolArguments(
        mon.instruction,
        'news',
        [{ label: 'Topic', value: mon.instruction }],
        tool.inputSchema,
      );
      const called = await callMcpTool({
        endpointUrl: mon.endpointUrl,
        token: mon.mcpToken,
        toolName: tool.name,
        arguments: args,
      });
      if (!called.ok) throw new Error(called.error);
      if (called.isError) throw new Error(called.text || 'Monitor tool reported an error.');

      const items = extractFeedItems(called.text);
      const diff = diffFeed(mon.seenIds, items);
      const summary =
        diff.newCount === 0
          ? 'No new items since the last check.'
          : diff.fresh.map((item) => (item.url ? `${item.title}\n${item.url}` : item.title)).join('\n\n');

      const updated: MonitorRuntimeRecord = {
        ...mon,
        seenIds: diff.seenIds,
        lastCheckAt: nowIso,
        lastNewCount: diff.newCount,
        lastSummary: summary.slice(0, 4000),
        updatedAt: nowIso,
        nextRunAt,
      };

      const { mcpToken: _hidden, ...safe } = updated;
      this.broadcast('monitor_updated', { monitor: safe });

      if (diff.newCount > 0 && mon.alertWebhookUrl) {
        await dispatchWebhookSafe({
          endpointUrl: mon.alertWebhookUrl,
          agentName: mon.agentName,
          taskTitle: `Monitor update: ${mon.title} (${diff.newCount} new)`,
          prompt: summary.slice(0, 1000),
          priority: 'medium',
        }).catch(() => {});
      }

      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Monitor check failed.';
      const updated: MonitorRuntimeRecord = {
        ...mon,
        lastCheckAt: nowIso,
        lastNewCount: 0,
        lastSummary: `Error: ${message}`,
        updatedAt: nowIso,
        nextRunAt,
      };
      const { mcpToken: _hidden, ...safe } = updated;
      this.broadcast('monitor_updated', { monitor: safe });
      return updated;
    }
  }

  private async loadMonitors(): Promise<MonitorRuntimeRecord[]> {
    const stored = await this.ctx.storage.get<MonitorRuntimeRecord[]>(MONITORS_KEY);
    return Array.isArray(stored) ? stored : [];
  }

  private async saveMonitors(monitors: MonitorRuntimeRecord[]): Promise<void> {
    await this.ctx.storage.put(MONITORS_KEY, monitors);
  }

  private async scheduleNextAlarm(monitors: MonitorRuntimeRecord[]): Promise<void> {
    const enabled = monitors.filter((m) => m.enabled);
    if (enabled.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const earliest = Math.min(...enabled.map((m) => m.nextRunAt));
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 5_000, earliest));
  }

  private broadcast(event: string, data: unknown): void {
    const frame = JSON.stringify({ event, data });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(frame);
      } catch {
        // Ignore closed WebSockets
      }
    }
  }
}
