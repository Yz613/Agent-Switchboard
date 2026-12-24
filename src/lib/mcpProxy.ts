import { parsePublicHttpsUrl, readBoundedText, redactSecrets } from './publicUrl.ts';

export interface McpTool {
  name: string;
  description: string;
  inputSchema?: {
    properties?: Record<string, { type?: string; description?: string; enum?: unknown[] }>;
    required?: string[];
  };
}

type FetchImpl = typeof fetch;

interface RpcOk {
  ok: true;
  payload: unknown;
  sessionId: string | null;
}

interface RpcFail {
  ok: false;
  error: string;
  sessionId: string | null;
}

const PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
const MAX_MCP_RESPONSE_BYTES = 512 * 1024;
const MCP_TIMEOUT_MS = 25_000;

interface HandshakeOk {
  ok: true;
  sessionId: string | null;
  protocolVersion: string;
  serverName: string;
  serverVersion: string;
}

async function initializeMcpSession(
  fetchImpl: FetchImpl,
  url: URL,
  token: string | undefined,
): Promise<HandshakeOk | { ok: false; error: string }> {
  let lastError = 'The MCP server did not accept the connection.';

  for (const protocolVersion of PROTOCOL_VERSIONS) {
    // Always start each protocol negotiation with a fresh sessionId
    const init = await rpc(fetchImpl, url, token, null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'switchboard', version: '1.1.0' },
      },
    });
    if (!init.ok) {
      lastError = init.error;
      // Do not retry protocol versions on clear auth or network failures
      if (/\bHTTP (401|403|404)\b/.test(init.error) || init.error.startsWith('Could not reach')) {
        return { ok: false, error: init.error };
      }
      continue;
    }
    const initError = rpcErrorMessage(init.payload);
    if (initError) {
      lastError = initError;
      continue;
    }

    const result = unwrapResult(init.payload);
    const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
    const serverInfo =
      record.serverInfo && typeof record.serverInfo === 'object'
        ? (record.serverInfo as Record<string, unknown>)
        : {};

    // Best-effort initialized notification (some stateless MCP endpoints return 202/204/405)
    await rpc(fetchImpl, url, token, init.sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }).catch(() => {});

    return {
      ok: true,
      sessionId: init.sessionId,
      protocolVersion:
        typeof record.protocolVersion === 'string' ? record.protocolVersion : protocolVersion,
      serverName:
        typeof serverInfo.name === 'string' && serverInfo.name.trim()
          ? serverInfo.name.trim().slice(0, 80)
          : url.hostname,
      serverVersion:
        typeof serverInfo.version === 'string' ? serverInfo.version.trim().slice(0, 40) : '',
    };
  }

  return { ok: false, error: lastError };
}

export async function discoverMcpTools(params: {
  endpointUrl: string;
  token?: string;
  fetchImpl?: FetchImpl;
}): Promise<
  | {
      ok: true;
      tools: McpTool[];
      serverName: string;
      serverVersion: string;
      protocolVersion: string;
    }
  | { ok: false; error: string }
> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const fetchImpl = params.fetchImpl ?? fetch;
  const token = params.token?.trim() || undefined;

  const handshake = await initializeMcpSession(fetchImpl, checked.url, token);
  if (!handshake.ok) return handshake;

  const listed = await rpc(fetchImpl, checked.url, token, handshake.sessionId, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });
  if (!listed.ok) return { ok: false, error: listed.error };
  const listError = rpcErrorMessage(listed.payload);
  if (listError) return { ok: false, error: listError };

  return {
    ok: true,
    tools: readTools(listed.payload),
    serverName: handshake.serverName,
    serverVersion: handshake.serverVersion,
    protocolVersion: handshake.protocolVersion,
  };
}

export async function callMcpTool(params: {
  endpointUrl: string;
  token?: string;
  toolName: string;
  arguments: Record<string, unknown>;
  fetchImpl?: FetchImpl;
}): Promise<
  { ok: true; text: string; links: string[]; isError: boolean } | { ok: false; error: string }
> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const toolName = params.toolName.trim().slice(0, 120);
  if (!toolName) return { ok: false, error: 'Choose a tool before calling the server.' };

  const fetchImpl = params.fetchImpl ?? fetch;
  const token = params.token?.trim() || undefined;

  const handshake = await initializeMcpSession(fetchImpl, checked.url, token);
  if (!handshake.ok) return handshake;

  const called = await rpc(fetchImpl, checked.url, token, handshake.sessionId, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: params.arguments,
    },
  });
  if (!called.ok) return called;
  const callError = rpcErrorMessage(called.payload);
  if (callError) return { ok: false, error: callError };

  const result = unwrapResult(called.payload);
  const isError = Boolean(
    result && typeof result === 'object' && (result as { isError?: boolean }).isError,
  );
  const text = textFromResult(result).slice(0, 12000);
  return { ok: true, text, links: extractUrls(text).slice(0, 20), isError };
}

export function extractUrls(text: string): string[] {
  const found = text.match(/https:\/\/[^\s<>"')\]]+/g) ?? [];
  const unique: string[] = [];
  for (const url of found) {
    const clean = url.replace(/[.,;:!?]+$/, '');
    if (clean && !unique.includes(clean)) unique.push(clean);
  }
  return unique;
}

async function rpc(
  fetchImpl: FetchImpl,
  url: URL,
  token: string | undefined,
  sessionId: string | null,
  message: Record<string, unknown>,
): Promise<RpcOk | RpcFail> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 'Switchboard-MCP/1.1',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['mcp-session-id'] = sessionId;

  try {
    const response = await fetchImpl(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
    });
    const nextSession = response.headers.get('mcp-session-id') || sessionId;
    const body = await readBoundedText(response, MAX_MCP_RESPONSE_BYTES);
    if (!response.ok) {
      return {
        ok: false,
        error: redactSecrets(
          `MCP server returned HTTP ${response.status}${body ? `: ${body.slice(0, 180)}` : ''}`,
          token,
        ),
        sessionId: nextSession,
      };
    }
    if (!body.trim()) return { ok: true, payload: {}, sessionId: nextSession };
    const parsed = parseMcpBody(body);
    if (!parsed.ok) {
      return {
        ok: false,
        error: redactSecrets(parsed.error, token),
        sessionId: nextSession,
      };
    }
    return { ok: true, payload: parsed.payload, sessionId: nextSession };
  } catch (error) {
    const messageText = error instanceof Error ? error.message : 'Unable to reach the MCP server.';
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    const detail = cause && !messageText.includes(cause) ? `${messageText} (${cause})` : messageText;
    return {
      ok: false,
      error: redactSecrets(`Could not reach the MCP server: ${detail}`, token),
      sessionId,
    };
  }
}

function parseMcpBody(body: string): { ok: true; payload: unknown } | { ok: false; error: string } {
  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { ok: true, payload: JSON.parse(trimmed) as unknown };
    } catch {
      return { ok: false, error: 'MCP server returned malformed JSON.' };
    }
  }
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) {
    return {
      ok: false,
      error: 'Endpoint returned an HTML page instead of an MCP JSON-RPC response. Check the server URL.',
    };
  }
  const messages: unknown[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const data = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (!data || data === '[DONE]') continue;
    try {
      messages.push(JSON.parse(data) as unknown);
    } catch {
      // Ignore non-JSON SSE fields.
    }
  }
  if (messages.length === 0) {
    return { ok: false, error: 'MCP server returned an unrecognized response format.' };
  }
  const withResult = [...messages].reverse().find((entry) => {
    return Boolean(entry && typeof entry === 'object' && ('result' in entry || 'error' in entry));
  });
  return { ok: true, payload: withResult ?? messages[messages.length - 1] };
}

function unwrapResult(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  if ('result' in payload) return (payload as { result: unknown }).result;
  return payload;
}

function rpcErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return null;
  const error = (payload as { error?: { message?: string } | string }).error;
  if (typeof error === 'string') return redactSecrets(error);
  if (error && typeof error.message === 'string') return redactSecrets(error.message);
  return 'The MCP server returned an error.';
}

function readTools(payload: unknown): McpTool[] {
  const result = unwrapResult(payload);
  const tools =
    result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools)
      ? (result as { tools: unknown[] }).tools
      : [];
  return tools
    .map((tool): McpTool | null => {
      if (!tool || typeof tool !== 'object') return null;
      const record = tool as {
        name?: unknown;
        description?: unknown;
        inputSchema?: McpTool['inputSchema'];
      };
      const name = typeof record.name === 'string' ? record.name.slice(0, 120) : '';
      if (!name) return null;
      const parsed: McpTool = {
        name,
        description: typeof record.description === 'string' ? record.description.slice(0, 400) : '',
      };
      if (record.inputSchema) parsed.inputSchema = record.inputSchema;
      return parsed;
    })
    .filter((tool): tool is McpTool => tool !== null)
    .slice(0, 80);
}

function textFromResult(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return result == null ? '' : JSON.stringify(result);
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    return content
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object' && typeof (entry as { text?: unknown }).text === 'string') {
          return (entry as { text: string }).text;
        }
        return JSON.stringify(entry);
      })
      .join('\n')
      .trim();
  }
  if (typeof (result as { text?: unknown }).text === 'string') return (result as { text: string }).text;
  return JSON.stringify(result);
}
