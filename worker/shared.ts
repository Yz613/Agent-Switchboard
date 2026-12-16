import {
  buildAgentSystemPrompt,
  resolveExecutionMode,
  streamLlmResponse,
  type ChatTurn,
  type ExecutableAgent,
  type ExecutionMode,
  type ProviderKeysInput,
} from '../src/lib/agentExecution';
import { parseWebhookReply, pickMcpToolForPrompt } from '../src/lib/hubLogic';
import type { SwitchboardHub } from './hub';

export interface Env {
  ASSETS: Fetcher;
  HUB: DurableObjectNamespace<SwitchboardHub>;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  XAI_API_KEY?: string;
  XAI_MODEL?: string;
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

export function assertPublicHttpsUrl(rawUrl: string): URL {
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

async function mcpJsonRpc(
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

const MCP_CLIENT_INFO = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'switchboard-worker', version: '1.0.0' },
};

export async function discoverMcp(endpointUrl: string, token?: string) {
  const init = await mcpJsonRpc(endpointUrl, 'initialize', MCP_CLIENT_INFO, token);
  const listed = await mcpJsonRpc(endpointUrl, 'tools/list', {}, token, init.sessionId);
  const rawTools = Array.isArray(listed.result.tools) ? listed.result.tools : [];
  const tools = rawTools
    .map((t: unknown) => {
      const rec = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
      return {
        name: String(rec.name || ''),
        description: String(rec.description || ''),
        inputSchema: (rec.inputSchema as Record<string, unknown>) || undefined,
      };
    })
    .filter((t) => t.name);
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
  const init = await mcpJsonRpc(endpointUrl, 'initialize', MCP_CLIENT_INFO, token);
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
  return {
    ok: !called.result.isError,
    text: textParts.join('\n') || JSON.stringify(called.result, null, 2),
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
    const props = (tool.inputSchema?.properties as Record<string, unknown>) || {};
    const argKey =
      Object.keys(props).find((k) => /query|prompt|input|message|text|search|q|task/i.test(k)) ||
      Object.keys(props)[0];
    const toolArgs: Record<string, unknown> = argKey ? { [argKey]: params.prompt } : {};
    const res = await callMcp(resolved.endpointUrl, tool.name, toolArgs, params.agent.mcpToken);
    if (!res.ok) throw new Error(`${tool.name} reported an error: ${res.text.slice(0, 400)}`);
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
    const systemPrompt = buildAgentSystemPrompt(params.agent, params.peers, { allowHandoffs: params.peers.length > 1 });
    const output = await streamLlmResponse({
      mode: resolved.mode,
      apiKey: resolved.apiKey,
      endpointUrl: resolved.endpointUrl,
      model: resolved.model,
      systemInstruction: systemPrompt,
      messages: [...params.history, { role: 'user', content: params.prompt }],
      signal: params.signal,
      onDelta: (delta) => params.onToken(delta),
    });
    return { mode: resolved.mode, output };
  }

  if (resolved.mode === 'web_launch') {
    throw new Error(
      `${params.agent.name} only opens its website, so it cannot reply here. Give it an API key (xAI, OpenAI, Anthropic, or Gemini) or a webhook/MCP endpoint in its Connection settings.`,
    );
  }

  throw new Error(
    `${params.agent.name} has no live API key, MCP server, or webhook configured. Add a provider API key in Connections or configure an MCP/Webhook endpoint.`,
  );
}
