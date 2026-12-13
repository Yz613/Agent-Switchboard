import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  PRIVATE_NETWORK_ERROR,
  isNonPublicIp,
  parsePublicHttpsUrl,
  redactSecrets,
} from './publicUrl.ts';

export interface McpTool {
  name: string;
  description: string;
  inputSchema?: {
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
}

type FetchImpl = typeof fetch;

type DiscoverResult = { ok: true; tools: McpTool[] } | { ok: false; error: string };
type CallResult =
  | { ok: true; text: string; links: string[]; isError: boolean }
  | { ok: false; error: string };

export interface LookupAddress {
  address: string;
  family: number;
}

export type LookupImpl = (hostname: string) => Promise<LookupAddress[]>;

interface RpcOk {
  ok: true;
  payload: unknown;
  sessionId: string | null;
}

interface RpcFail {
  ok: false;
  error: string;
  sessionId: string | null;
  status?: number;
  fatal?: boolean;
}

interface CachedMcpSession {
  sessionId: string | null;
  protocolVersion: string;
  tools: McpTool[] | null;
  sessionUpdatedAt: number;
  toolsUpdatedAt: number;
}

const PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const;
export const MCP_CACHE_MAX_ENTRIES = 100;
export const MCP_TOOL_TTL_MS = 5 * 60 * 1000;
export const MCP_SESSION_TTL_MS = 10 * 60 * 1000;
const defaultLookup: LookupImpl = (hostname) => dnsLookup(hostname, { all: true });

const sessionCache = new Map<string, CachedMcpSession>();
const inFlightDiscover = new Map<string, Promise<DiscoverResult>>();

export function clearMcpCache(): void {
  sessionCache.clear();
  inFlightDiscover.clear();
}

export function getMcpCacheSize(): number {
  return sessionCache.size;
}

function buildCacheKey(url: URL, token: string | undefined): string {
  const tokenHash = token ? createHash('sha256').update(token).digest('hex') : 'anon';
  return `${url.toString()}::${tokenHash}`;
}

function getValidCacheEntry(key: string, now: number): CachedMcpSession | undefined {
  const entry = sessionCache.get(key);
  if (!entry) return undefined;
  if (now - entry.sessionUpdatedAt >= MCP_SESSION_TTL_MS) {
    sessionCache.delete(key);
    return undefined;
  }
  // Touch LRU order.
  sessionCache.delete(key);
  sessionCache.set(key, entry);
  return entry;
}

function setCacheEntry(key: string, entry: CachedMcpSession): void {
  if (sessionCache.has(key)) {
    sessionCache.delete(key);
  } else if (sessionCache.size >= MCP_CACHE_MAX_ENTRIES) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey !== undefined) sessionCache.delete(oldestKey);
  }
  sessionCache.set(key, entry);
}

function cloneTools(tools: McpTool[]): McpTool[] {
  return tools.map((tool) => ({
    ...tool,
    ...(tool.inputSchema ? { inputSchema: { ...tool.inputSchema } } : {}),
  }));
}

function isSessionInvalidStatus(status?: number): boolean {
  return status === 400 || status === 401 || status === 404;
}

function isSessionInvalidRpcError(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return false;
  const error = (payload as { error?: { message?: string } | string }).error;
  const message =
    typeof error === 'string'
      ? error
      : error && typeof error.message === 'string'
        ? error.message
        : '';
  if (!message) return false;
  return (
    /\b(invalid|expired|unknown|missing|closed|terminated|stale)\b.*\bsession\b/i.test(message) ||
    /\bsession\b.*\b(invalid|expired|not\s*found|unknown|missing|closed|terminated|stale|required)\b/i.test(
      message,
    ) ||
    /\b(not\s+initialized|uninitialized|server\s+not\s+initialized|initialize\s+first)\b/i.test(message)
  );
}

async function initializeSession(
  fetchImpl: FetchImpl | undefined,
  lookupImpl: LookupImpl | undefined,
  url: URL,
  token: string | undefined,
): Promise<{ ok: true; sessionId: string | null; protocolVersion: string } | { ok: false; error: string }> {
  let lastError = 'The MCP server did not accept the connection.';
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    const init = await rpc(fetchImpl, lookupImpl, url, token, null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'switchboard', version: '1.0.0' },
      },
    });
    if (!init.ok) {
      if (init.fatal) return { ok: false, error: init.error };
      lastError = init.error;
      continue;
    }
    const initError = rpcErrorMessage(init.payload, token);
    if (initError) {
      lastError = initError;
      continue;
    }

    const notified = await rpc(fetchImpl, lookupImpl, url, token, init.sessionId, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    const sessionId = notified.sessionId ?? init.sessionId;
    return { ok: true, sessionId, protocolVersion };
  }

  return { ok: false, error: lastError };
}

export async function discoverMcpTools(params: {
  endpointUrl: string;
  token?: string;
  forceRefresh?: boolean;
  fetchImpl?: FetchImpl;
  lookupImpl?: LookupImpl;
  now?: () => number;
}): Promise<DiscoverResult> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const token = params.token?.trim() || undefined;
  const forceRefresh = params.forceRefresh === true;
  const nowFn = params.now ?? Date.now;
  const now = nowFn();
  const cacheKey = buildCacheKey(checked.url, token);

  const cached = getValidCacheEntry(cacheKey, now);
  if (!forceRefresh && cached?.tools && now - cached.toolsUpdatedAt < MCP_TOOL_TTL_MS) {
    return { ok: true, tools: cloneTools(cached.tools) };
  }

  if (!forceRefresh) {
    const existing = inFlightDiscover.get(cacheKey);
    if (existing) {
      const result = await existing;
      return result.ok ? { ok: true, tools: cloneTools(result.tools) } : result;
    }
  }

  const runDiscovery = async (): Promise<DiscoverResult> => {
    const attemptList = async (sessionId: string | null) =>
      rpc(params.fetchImpl, params.lookupImpl, checked.url, token, sessionId, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });

    const currentCached = getValidCacheEntry(cacheKey, nowFn());
    if (currentCached) {
      const listed = await attemptList(currentCached.sessionId);
      if (listed.ok && !rpcErrorMessage(listed.payload, token)) {
        const stamp = nowFn();
        const tools = readTools(listed.payload);
        setCacheEntry(cacheKey, {
          sessionId: listed.sessionId ?? currentCached.sessionId,
          protocolVersion: currentCached.protocolVersion,
          tools,
          sessionUpdatedAt: stamp,
          toolsUpdatedAt: stamp,
        });
        return { ok: true, tools: cloneTools(tools) };
      }
      const recoverable =
        (!listed.ok && !listed.fatal && isSessionInvalidStatus(listed.status)) ||
        (listed.ok && isSessionInvalidRpcError(listed.payload));
      if (!recoverable) {
        if (!listed.ok) return { ok: false, error: listed.error };
        const listError = rpcErrorMessage(listed.payload, token);
        return { ok: false, error: listError ?? 'Tool discovery failed.' };
      }
      sessionCache.delete(cacheKey);
    }

    const initialized = await initializeSession(params.fetchImpl, params.lookupImpl, checked.url, token);
    if (!initialized.ok) return initialized;

    const listed = await attemptList(initialized.sessionId);
    if (!listed.ok) return { ok: false, error: listed.error };
    const listError = rpcErrorMessage(listed.payload, token);
    if (listError) return { ok: false, error: listError };

    const stamp = nowFn();
    const tools = readTools(listed.payload);
    setCacheEntry(cacheKey, {
      sessionId: listed.sessionId ?? initialized.sessionId,
      protocolVersion: initialized.protocolVersion,
      tools,
      sessionUpdatedAt: stamp,
      toolsUpdatedAt: stamp,
    });
    return { ok: true, tools: cloneTools(tools) };
  };

  const promise = runDiscovery();
  inFlightDiscover.set(cacheKey, promise);
  try {
    const result = await promise;
    return result.ok ? { ok: true, tools: cloneTools(result.tools) } : result;
  } finally {
    if (inFlightDiscover.get(cacheKey) === promise) {
      inFlightDiscover.delete(cacheKey);
    }
  }
}

export async function callMcpTool(params: {
  endpointUrl: string;
  token?: string;
  toolName: string;
  arguments: Record<string, unknown>;
  fetchImpl?: FetchImpl;
  lookupImpl?: LookupImpl;
  now?: () => number;
}): Promise<CallResult> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const toolName = params.toolName.trim().slice(0, 120);
  if (!toolName) return { ok: false, error: 'Choose a tool before calling the server.' };

  const token = params.token?.trim() || undefined;
  const nowFn = params.now ?? Date.now;
  const cacheKey = buildCacheKey(checked.url, token);

  const sendToolCall = (sessionId: string | null) =>
    rpc(params.fetchImpl, params.lookupImpl, checked.url, token, sessionId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: params.arguments,
      },
    });

  const formatCallSuccess = (
    called: RpcOk,
    protocolVersion: string,
    existingTools: McpTool[] | null,
    existingToolsUpdatedAt: number,
  ): CallResult => {
    const stamp = nowFn();
    setCacheEntry(cacheKey, {
      sessionId: called.sessionId,
      protocolVersion,
      tools: existingTools,
      sessionUpdatedAt: stamp,
      toolsUpdatedAt: existingToolsUpdatedAt,
    });
    const result = unwrapResult(called.payload);
    const isError = Boolean(
      result && typeof result === 'object' && (result as { isError?: boolean }).isError,
    );
    const text = redactSecrets(textFromResult(result), token, 12000);
    return { ok: true, text, links: extractUrls(text).slice(0, 20), isError };
  };

  const cached = getValidCacheEntry(cacheKey, nowFn());
  if (cached) {
    const called = await sendToolCall(cached.sessionId);
    const callError = called.ok ? rpcErrorMessage(called.payload, token) : null;
    if (called.ok && !callError) {
      return formatCallSuccess(called, cached.protocolVersion, cached.tools, cached.toolsUpdatedAt);
    }

    const recoverable =
      (!called.ok && !called.fatal && isSessionInvalidStatus(called.status)) ||
      (called.ok && isSessionInvalidRpcError(called.payload));
    if (!recoverable) {
      if (!called.ok) return { ok: false, error: called.error };
      return { ok: false, error: callError ?? 'The tool call failed.' };
    }

    // Evict stale session, re-initialize once, and retry tools/call once.
    sessionCache.delete(cacheKey);
    const reinit = await initializeSession(params.fetchImpl, params.lookupImpl, checked.url, token);
    if (!reinit.ok) return reinit;

    const retryStamp = nowFn();
    setCacheEntry(cacheKey, {
      sessionId: reinit.sessionId,
      protocolVersion: reinit.protocolVersion,
      tools: null,
      sessionUpdatedAt: retryStamp,
      toolsUpdatedAt: 0,
    });

    const retried = await sendToolCall(reinit.sessionId);
    if (!retried.ok) return { ok: false, error: retried.error };
    const retryError = rpcErrorMessage(retried.payload, token);
    if (retryError) return { ok: false, error: retryError };
    return formatCallSuccess(retried, reinit.protocolVersion, null, 0);
  }

  const initialized = await initializeSession(params.fetchImpl, params.lookupImpl, checked.url, token);
  if (!initialized.ok) return initialized;

  const initStamp = nowFn();
  setCacheEntry(cacheKey, {
    sessionId: initialized.sessionId,
    protocolVersion: initialized.protocolVersion,
    tools: null,
    sessionUpdatedAt: initStamp,
    toolsUpdatedAt: 0,
  });

  const called = await sendToolCall(initialized.sessionId);
  if (!called.ok) return { ok: false, error: called.error };
  const callError = rpcErrorMessage(called.payload, token);
  if (callError) return { ok: false, error: callError };

  return formatCallSuccess(called, initialized.protocolVersion, null, 0);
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

async function resolvePublicAddresses(
  url: URL,
  lookupImpl: LookupImpl,
): Promise<{ ok: true; addresses: LookupAddress[] } | { ok: false; error: string; fatal: boolean }> {
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isNonPublicIp(host)) {
      return { ok: false, error: PRIVATE_NETWORK_ERROR, fatal: true };
    }
    return { ok: true, addresses: [{ address: host, family: literalFamily }] };
  }

  const resolved = await lookupImpl(host);
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, error: 'Could not resolve the MCP server hostname.', fatal: false };
  }

  for (const entry of resolved) {
    if (!entry?.address || isIP(entry.address) === 0 || isNonPublicIp(entry.address)) {
      return { ok: false, error: PRIVATE_NETWORK_ERROR, fatal: true };
    }
  }

  return { ok: true, addresses: resolved };
}

function createPinnedAgent(addresses: LookupAddress[]): Agent {
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        const opts = typeof options === 'object' && options !== null ? options : {};
        const family = typeof opts.family === 'number' ? opts.family : 0;
        if (opts.all) {
          const matching = family ? addresses.filter((entry) => entry.family === family) : addresses;
          callback(null, matching.length > 0 ? matching : addresses);
          return;
        }
        const chosen = (family ? addresses.find((entry) => entry.family === family) : undefined) ?? addresses[0];
        callback(null, chosen.address, chosen.family);
      },
    },
  });
}

async function rpc(
  fetchImpl: FetchImpl | undefined,
  lookupImpl: LookupImpl | undefined,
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

  let agent: Agent | null = null;
  try {
    let resolvedAddresses: LookupAddress[] | null = null;
    if (!fetchImpl || lookupImpl) {
      const checked = await resolvePublicAddresses(url, lookupImpl ?? defaultLookup);
      if (!checked.ok) {
        return {
          ok: false,
          error: checked.error,
          sessionId,
          fatal: checked.fatal,
        };
      }
      resolvedAddresses = checked.addresses;
    }

    let response: { ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> };
    if (fetchImpl) {
      response = await fetchImpl(url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
      });
    } else {
      agent = createPinnedAgent(resolvedAddresses!);
      response = await undiciFetch(url.toString(), {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
        dispatcher: agent,
      });
    }
    const nextSession = response.headers.get('mcp-session-id') || sessionId;
    const body = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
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
  } finally {
    if (agent) {
      await agent.close();
    }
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

function rpcErrorMessage(payload: unknown, token?: string): string | null {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return null;
  const error = (payload as { error?: { message?: string } | string }).error;
  if (typeof error === 'string') return redactSecrets(error, token);
  if (error && typeof error.message === 'string') return redactSecrets(error.message, token);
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
