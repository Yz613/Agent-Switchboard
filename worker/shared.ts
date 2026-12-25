import {
  buildAgentSystemPrompt,
  describeMissingExecutionConfig,
  isLiveExecutableMode,
  normalizeChatTurns,
  resolveExecutionMode,
  streamLlmResponse,
  type ChatTurn,
  type ExecutableAgent,
  type ExecutionMode,
  type ProviderKeysInput,
} from '../src/lib/agentExecution';
import {
  buildMcpToolArgs,
  parseWebhookReply,
  pickMcpToolForPrompt,
} from '../src/lib/hubLogic';
import { parsePublicHttpsUrlEdge } from '../src/lib/backendCore';
import type { D1DatabaseLike } from '../src/lib/d1Store';
import type { SwitchboardHub } from './hub';

export interface Env {
  ASSETS: Fetcher;
  HUB: DurableObjectNamespace<SwitchboardHub>;
  DB?: D1DatabaseLike;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  XAI_API_KEY?: string;
  XAI_MODEL?: string;
  SESSION_SECRET?: string;
  VAULT_KEK?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  RESEND_API_KEY?: string;
  OTP_FROM_EMAIL?: string;
  REQUIRE_OTP?: string;
}

export function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

export function getEnvKeys(env: Env): ProviderKeysInput {
  return {
    gemini: env.GEMINI_API_KEY?.trim() || undefined,
    openai: env.OPENAI_API_KEY?.trim() || undefined,
    anthropic: env.ANTHROPIC_API_KEY?.trim() || undefined,
    xai: env.XAI_API_KEY?.trim() || undefined,
  };
}

export function getProviders(env: Env) {
  return {
    gemini: Boolean(env.GEMINI_API_KEY?.trim()),
    openai: Boolean(env.OPENAI_API_KEY?.trim()),
    anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    xai: Boolean(env.XAI_API_KEY?.trim()),
    ollama: false,
  };
}

export function assertPublicHttpsUrl(rawUrl: string): URL {
  const checked = parsePublicHttpsUrlEdge(rawUrl);
  if ('error' in checked) {
    throw new Error(checked.error);
  }
  return checked.url;
}

const MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;

export function redactWorkerSecret(message: string, secret?: string, maxLength = 400): string {
  let out = message;
  const trimmed = secret?.trim();
  if (trimmed) out = out.split(trimmed).join('[token]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, maxLength);
}

function extractHttpsUrls(text: string): string[] {
  const found = text.match(/https:\/\/[^\s<>"')\]]+/g) ?? [];
  const unique: string[] = [];
  for (const url of found) {
    const clean = url.replace(/[.,]+$/, '');
    if (!unique.includes(clean)) unique.push(clean);
  }
  return unique.slice(0, 20);
}

function parseMcpResponseBody(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  }
  const messages: Record<string, unknown>[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (parsed && typeof parsed === 'object') {
        messages.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON SSE data lines
    }
  }
  const withResultOrError = [...messages]
    .reverse()
    .find((entry) => 'result' in entry || 'error' in entry);
  return withResultOrError ?? messages[messages.length - 1] ?? {};
}

async function mcpJsonRpc(
  endpointUrl: string,
  method: string,
  params?: Record<string, unknown>,
  token?: string,
  sessionId?: string,
  options?: { notification?: boolean },
): Promise<{ result: Record<string, unknown>; sessionId?: string }> {
  const parsed = assertPublicHttpsUrl(endpointUrl);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 'Switchboard-MCP/1.0',
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const payload: Record<string, unknown> = options?.notification
    ? { jsonrpc: '2.0', method }
    : { jsonrpc: '2.0', id: Date.now(), method, params: params ?? {} };

  const res = await fetch(parsed.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000),
  });

  const nextSession = res.headers.get('mcp-session-id') || sessionId;
  if (!res.ok) {
    if (options?.notification) {
      return { result: {}, sessionId: nextSession };
    }
    const errText = await res.text().catch(() => '');
    throw new Error(
      redactWorkerSecret(
        `MCP server returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 240)}` : ''}`,
        token,
      ),
    );
  }

  if (options?.notification) {
    return { result: {}, sessionId: nextSession };
  }

  const text = await res.text();
  const json = parseMcpResponseBody(text);

  if (json.error) {
    const rawMsg =
      typeof json.error === 'string'
        ? json.error
        : typeof (json.error as { message?: unknown }).message === 'string'
          ? ((json.error as { message: string }).message)
          : 'MCP server returned an error.';
    throw new Error(redactWorkerSecret(rawMsg, token));
  }

  return {
    result: (json.result as Record<string, unknown>) || {},
    sessionId: nextSession,
  };
}

async function initializeMcpSession(endpointUrl: string, token?: string) {
  let lastError: unknown;
  for (const protocolVersion of MCP_PROTOCOL_VERSIONS) {
    try {
      const init = await mcpJsonRpc(
        endpointUrl,
        'initialize',
        {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'switchboard-worker', version: '1.0.0' },
        },
        token,
      );
      await mcpJsonRpc(endpointUrl, 'notifications/initialized', undefined, token, init.sessionId, {
        notification: true,
      }).catch(() => {});
      return init;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('The MCP server did not accept the connection.');
}

export async function discoverMcp(endpointUrl: string, token?: string) {
  const init = await initializeMcpSession(endpointUrl, token);
  const listed = await mcpJsonRpc(endpointUrl, 'tools/list', {}, token, init.sessionId);
  const rawTools = Array.isArray(listed.result.tools) ? listed.result.tools : [];
  const tools = rawTools
    .map((t: unknown) => {
      const rec = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
      return {
        name: String(rec.name || '').slice(0, 120),
        description: String(rec.description || '').slice(0, 400),
        inputSchema: (rec.inputSchema as Record<string, unknown>) || undefined,
      };
    })
    .filter((t) => t.name)
    .slice(0, 80);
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

export async function callMcp(endpointUrl: string, toolName: string, args: Record<string, unknown>, token?: string) {
  const init = await initializeMcpSession(endpointUrl, token);
  const called = await mcpJsonRpc(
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
  const rawText = textParts.join('\n') || JSON.stringify(called.result, null, 2);
  const text = redactWorkerSecret(rawText, token, 12_000);
  return {
    ok: true,
    isError: Boolean(called.result.isError),
    text,
    links: extractHttpsUrls(text),
  };
}

export interface WebhookReplyContext {
  channelId?: string;
  messageId?: string;
  taskId?: string;
  replyUrl: string;
  replyToken: string;
  history?: { sender: string; content: string }[];
}

export interface AgentExecutionResult {
  mode: ExecutionMode;
  output: string;
  awaitingReply?: boolean;
}

const WEBHOOK_SYNC_WAIT_MS = 90_000;

export async function executeAgent(params: {
  agent: ExecutableAgent;
  prompt: string;
  history: ChatTurn[];
  peers: ExecutableAgent[];
  collaborateMode?: boolean;
  envKeys: ProviderKeysInput;
  clientKeys?: ProviderKeysInput;
  signal: AbortSignal;
  onToken: (delta: string) => void;
  webhook?: WebhookReplyContext;
}): Promise<AgentExecutionResult> {
  const resolved = resolveExecutionMode(params.agent, params.envKeys, params.clientKeys);

  if (resolved.mode === 'mcp' && resolved.endpointUrl) {
    const discovered = await discoverMcp(resolved.endpointUrl, params.agent.mcpToken);
    const tool = pickMcpToolForPrompt(discovered.tools, params.prompt);
    if (!tool) {
      throw new Error(`MCP server at ${resolved.endpointUrl} exposed no tools.`);
    }
    const toolArgs = buildMcpToolArgs(tool, params.prompt);
    const res = await callMcp(resolved.endpointUrl, tool.name, toolArgs, params.agent.mcpToken);
    if (res.isError) throw new Error(`${tool.name} reported an error: ${res.text.slice(0, 400)}`);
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
    const timeout = AbortSignal.timeout(WEBHOOK_SYNC_WAIT_MS);
    const ctx = params.webhook;
    let res: Response;
    try {
      res = await fetch(parsed.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'switchboard.agent.message',
          agentId: params.agent.id,
          agentName: params.agent.name,
          channelId: ctx?.channelId,
          messageId: ctx?.messageId,
          taskId: ctx?.taskId,
          prompt: params.prompt,
          text: params.prompt,
          history: ctx?.history ?? [],
          reply: ctx
            ? {
                url: ctx.replyUrl,
                method: 'POST',
                headers: { Authorization: `Bearer ${ctx.replyToken}` },
                body: ctx.taskId
                  ? { taskId: ctx.taskId, content: '<your answer>' }
                  : { messageId: ctx.messageId, content: '<your answer>' },
              }
            : undefined,
          sentAt: new Date().toISOString(),
        }),
        signal: AbortSignal.any([params.signal, timeout]),
      });
    } catch (err) {
      if (timeout.aborted && !params.signal.aborted && ctx) {
        return { mode: 'webhook', output: '', awaitingReply: true };
      }
      throw err;
    }
    const rawBody = await res.text();
    if (!res.ok) {
      throw new Error(`Webhook returned HTTP ${res.status}: ${rawBody.slice(0, 240)}`);
    }
    const reply = parseWebhookReply(rawBody, res.status);
    if (reply === undefined) {
      if (ctx) return { mode: 'webhook', output: '', awaitingReply: true };
      const ack = `Webhook delivered (HTTP ${res.status}).`;
      params.onToken(ack);
      return { mode: 'webhook', output: ack };
    }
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
    const reachablePeers = params.peers.filter(
      (peer) =>
        peer.id !== params.agent.id &&
        isLiveExecutableMode(resolveExecutionMode(peer, params.envKeys, params.clientKeys).mode),
    );
    const systemPrompt = buildAgentSystemPrompt(params.agent, reachablePeers, {
      allowHandoffs: reachablePeers.length > 0,
      collaborateMode: params.collaborateMode,
    });
    const turns = normalizeChatTurns(
      [...params.history, { role: 'user', content: params.prompt }],
      params.prompt,
    );
    const output = await streamLlmResponse({
      mode: resolved.mode,
      apiKey: resolved.apiKey,
      endpointUrl: resolved.endpointUrl,
      model: resolved.model,
      systemInstruction: systemPrompt,
      messages: turns,
      signal: params.signal,
      onDelta: (delta) => params.onToken(delta),
    });
    return { mode: resolved.mode, output };
  }

  if (resolved.mode === 'web_launch') {
    throw new Error(
      `${params.agent.name} only opens its website, so it cannot reply here. ${describeMissingExecutionConfig(params.agent)}`,
    );
  }

  throw new Error(describeMissingExecutionConfig(params.agent));
}
