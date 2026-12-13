import { parsePublicHttpsUrl, redactSecrets } from './publicUrl.ts';

export interface McpTool {
  name: string;
  description: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
    [key: string]: unknown;
  };
}

export interface McpDiscoverySuccess {
  ok: true;
  serverName: string;
  serverVersion: string;
  protocolVersion: string;
  tools: McpTool[];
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

const PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

export async function discoverMcpTools(params: {
  endpointUrl: string;
  token?: string;
  fetchImpl?: FetchImpl;
}): Promise<McpDiscoverySuccess | { ok: false; error: string }> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const fetchImpl = params.fetchImpl ?? fetch;
  const token = params.token?.trim() || undefined;

  let sessionId: string | null = null;
  let lastError = 'The MCP server did not accept the connection.';
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    const init = await rpc(fetchImpl, checked.url, token, sessionId, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'switchboard', version: '1.0.0' },
      },
    });
    sessionId = init.sessionId;
    if (!init.ok) {
      lastError = init.error;
      continue;
    }
    const initError = rpcErrorMessage(init.payload);
    if (initError) {
      lastError = initError;
      continue;
    }

    const initResult = unwrapResult(init.payload);
    const serverMeta = readServerMetadata(initResult, checked.url, protocolVersion);

    await rpc(fetchImpl, checked.url, token, sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    const listed = await rpc(fetchImpl, checked.url, token, sessionId, {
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
      serverName: serverMeta.serverName,
      serverVersion: serverMeta.serverVersion,
      protocolVersion: serverMeta.protocolVersion,
      tools: readTools(listed.payload),
    };
  }

  return { ok: false, error: lastError };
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
  const init = await rpc(fetchImpl, checked.url, token, null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: 'switchboard', version: '1.0.0' },
    },
  });
  if (!init.ok) return { ok: false, error: init.error };

  await rpc(fetchImpl, checked.url, token, init.sessionId, {
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });

  const called = await rpc(fetchImpl, checked.url, token, init.sessionId, {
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
  const isError = Boolean(result && typeof result === 'object' && (result as { isError?: boolean }).isError);
  const text = textFromResult(result).slice(0, 12000);
  return { ok: true, text, links: extractUrls(text).slice(0, 20), isError };
}

export function extractUrls(text: string): string[] {
  const found = text.match(/https:\/\/[^\s<>"')\]]+/g) ?? [];
  const unique: string[] = [];
  for (const url of found) {
    const clean = url.replace(/[.,]+$/, '');
    if (!unique.includes(clean)) unique.push(clean);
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
    'User-Agent': 'Switchboard-MCP/1.0',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['mcp-session-id'] = sessionId;

  try {
    const response = await fetchImpl(url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    });
    const nextSession = response.headers.get('mcp-session-id') || sessionId;
    const body = await response.text();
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
    return { ok: true, payload: parseMcpBody(body), sessionId: nextSession };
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

function parseMcpBody(body: string): unknown {
  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed) as unknown;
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
  const withResult = [...messages].reverse().find((entry) => {
    return Boolean(entry && typeof entry === 'object' && ('result' in entry || 'error' in entry));
  });
  return withResult ?? messages[messages.length - 1] ?? {};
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

function readServerMetadata(
  initResult: unknown,
  url: URL,
  fallbackProtocolVersion: string,
): { serverName: string; serverVersion: string; protocolVersion: string } {
  const fallbackName = url.hostname.replace(/^www\./, '');
  if (!initResult || typeof initResult !== 'object') {
    return { serverName: fallbackName, serverVersion: '', protocolVersion: fallbackProtocolVersion };
  }
  const record = initResult as {
    protocolVersion?: unknown;
    serverInfo?: { name?: unknown; version?: unknown };
  };
  const serverInfo = record.serverInfo && typeof record.serverInfo === 'object' ? record.serverInfo : undefined;
  const serverName =
    typeof serverInfo?.name === 'string' && serverInfo.name.trim()
      ? serverInfo.name.trim().slice(0, 120)
      : fallbackName;
  const serverVersion =
    typeof serverInfo?.version === 'string' && serverInfo.version.trim()
      ? serverInfo.version.trim().slice(0, 60)
      : '';
  const protocolVersion =
    typeof record.protocolVersion === 'string' && record.protocolVersion.trim()
      ? record.protocolVersion.trim().slice(0, 40)
      : fallbackProtocolVersion;
  return { serverName, serverVersion, protocolVersion };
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
