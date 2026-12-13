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

export interface McpCacheConfig {
  maxEntries?: number;
  sessionTtlMs?: number;
  toolsTtlMs?: number;
}

type FetchImpl = typeof fetch;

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

interface McpCacheEntry {
  sessionId: string | null;
  sessionExpiresAt: number;
  tools: McpTool[] | null;
  toolsExpiresAt: number;
}

const PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_MAX_CACHE_ENTRIES = 200;
const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TOOLS_TTL_MS = 5 * 60 * 1000;

const defaultLookup: LookupImpl = (hostname) => dnsLookup(hostname, { all: true });

let cacheConfig: Required<McpCacheConfig> = {
  maxEntries: DEFAULT_MAX_CACHE_ENTRIES,
  sessionTtlMs: DEFAULT_SESSION_TTL_MS,
  toolsTtlMs: DEFAULT_TOOLS_TTL_MS,
};

const mcpCache = new Map<string, McpCacheEntry>();

export function configureMcpCache(config: McpCacheConfig): void {
  cacheConfig = {
    maxEntries: Math.max(1, Math.floor(config.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES)),
    sessionTtlMs: Math.max(1, Math.floor(config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS)),
    toolsTtlMs: Math.max(1, Math.floor(config.toolsTtlMs ?? DEFAULT_TOOLS_TTL_MS)),
  };
  evictOverflow();
}

export function clearMcpCache(): void {
  mcpCache.clear();
}

function buildCacheKey(url: URL, token: string | undefined): string {
  return createHash('sha256')
    .update(url.toString())
    .update('\0')
    .update(token ?? '')
    .digest('hex');
}

function getCacheEntry(key: string): McpCacheEntry | undefined {
  const entry = mcpCache.get(key);
  if (!entry) return undefined;
  mcpCache.delete(key);
  mcpCache.set(key, entry);
  return entry;
}

function setCacheEntry(key: string, entry: McpCacheEntry): void {
  if (mcpCache.has(key)) mcpCache.delete(key);
  mcpCache.set(key, entry);
  evictOverflow();
}

function evictOverflow(): void {
  while (mcpCache.size > cacheConfig.maxEntries) {
    const oldestKey = mcpCache.keys().next().value;
    if (oldestKey === undefined) break;
    mcpCache.delete(oldestKey);
  }
}

function saveSession(key: string, sessionId: string | null, now = Date.now()): void {
  const existing = getCacheEntry(key);
  setCacheEntry(key, {
    sessionId,
    sessionExpiresAt: now + cacheConfig.sessionTtlMs,
    tools: existing?.tools ?? null,
    toolsExpiresAt: existing?.toolsExpiresAt ?? 0,
  });
}

function saveTools(key: string, tools: McpTool[], sessionId: string | null, now = Date.now()): void {
  const existing = getCacheEntry(key);
  setCacheEntry(key, {
    sessionId: sessionId ?? existing?.sessionId ?? null,
    sessionExpiresAt: existing?.sessionExpiresAt ?? now + cacheConfig.sessionTtlMs,
    tools,
    toolsExpiresAt: now + cacheConfig.toolsTtlMs,
  });
}

function evictSession(key: string): void {
  const existing = mcpCache.get(key);
  if (!existing) return;
  existing.sessionId = null;
  existing.sessionExpiresAt = 0;
}

function isSessionRejection(result: RpcOk | RpcFail, token: string | undefined): boolean {
  if (!result.ok) {
    if (result.fatal) return false;
    return result.status === 400 || result.status === 401 || result.status === 404;
  }
  const rpcErr = rpcErrorMessage(result.payload, token);
  if (!rpcErr) return false;
  return /session|not initialized|uninitialized/i.test(rpcErr);
}

async function ensureSession(params: {
  cacheKey: string;
  fetchImpl?: FetchImpl;
  lookupImpl?: LookupImpl;
  url: URL;
  token: string | undefined;
  forceNew?: boolean;
}): Promise<{ ok: true; sessionId: string | null; reused: boolean } | { ok: false; error: string }> {
  const now = Date.now();
  if (!params.forceNew) {
    const cached = getCacheEntry(params.cacheKey);
    if (cached && cached.sessionExpiresAt > now) {
      return { ok: true, sessionId: cached.sessionId, reused: true };
    }
  }

  let lastError = 'The MCP server did not accept the connection.';
  for (const protocolVersion of PROTOCOL_VERSIONS) {
    const init = await rpc(
      params.fetchImpl,
      params.lookupImpl,
      params.url,
      params.token,
      null,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'switchboard', version: '1.0.0' },
        },
      },
    );
    if (!init.ok) {
      if (init.fatal) return { ok: false, error: init.error };
      lastError = init.error;
      continue;
    }
    const initError = rpcErrorMessage(init.payload, params.token);
    if (initError) {
      lastError = initError;
      continue;
    }

    const initialized = await rpc(
      params.fetchImpl,
      params.lookupImpl,
      params.url,
      params.token,
      init.sessionId,
      {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      },
    );
    const sessionId = initialized.sessionId ?? init.sessionId;
    saveSession(params.cacheKey, sessionId);
    return { ok: true, sessionId, reused: false };
  }

  return { ok: false, error: lastError };
}

export async function discoverMcpTools(params: {
  endpointUrl: string;
  token?: string;
  forceRefresh?: boolean;
  fetchImpl?: FetchImpl;
  lookupImpl?: LookupImpl;
}): Promise<{ ok: true; tools: McpTool[] } | { ok: false; error: string }> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const token = params.token?.trim() || undefined;
  const cacheKey = buildCacheKey(checked.url, token);

  if (!params.forceRefresh) {
    const cached = getCacheEntry(cacheKey);
    if (cached && cached.tools !== null && cached.toolsExpiresAt > Date.now()) {
      return { ok: true, tools: cached.tools };
    }
  }

  let session = await ensureSession({
    cacheKey,
    fetchImpl: params.fetchImpl,
    lookupImpl: params.lookupImpl,
    url: checked.url,
    token,
  });
  if (!session.ok) return { ok: false, error: session.error };

  let listed = await rpc(params.fetchImpl, params.lookupImpl, checked.url, token, session.sessionId, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });

  if (session.reused && isSessionRejection(listed, token)) {
    evictSession(cacheKey);
    session = await ensureSession({
      cacheKey,
      fetchImpl: params.fetchImpl,
      lookupImpl: params.lookupImpl,
      url: checked.url,
      token,
      forceNew: true,
    });
    if (!session.ok) return { ok: false, error: session.error };
    listed = await rpc(params.fetchImpl, params.lookupImpl, checked.url, token, session.sessionId, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
  }

  if (!listed.ok) return { ok: false, error: listed.error };
  const listError = rpcErrorMessage(listed.payload, token);
  if (listError) return { ok: false, error: listError };

  const tools = readTools(listed.payload);
  saveTools(cacheKey, tools, listed.sessionId ?? session.sessionId);
  return { ok: true, tools };
}

export async function callMcpTool(params: {
  endpointUrl: string;
  token?: string;
  toolName: string;
  arguments: Record<string, unknown>;
  fetchImpl?: FetchImpl;
  lookupImpl?: LookupImpl;
}): Promise<
  { ok: true; text: string; links: string[]; isError: boolean } | { ok: false; error: string }
> {
  const checked = parsePublicHttpsUrl(params.endpointUrl);
  if (!checked.ok) return checked;
  const toolName = params.toolName.trim().slice(0, 120);
  if (!toolName) return { ok: false, error: 'Choose a tool before calling the server.' };

  const token = params.token?.trim() || undefined;
  const cacheKey = buildCacheKey(checked.url, token);

  let session = await ensureSession({
    cacheKey,
    fetchImpl: params.fetchImpl,
    lookupImpl: params.lookupImpl,
    url: checked.url,
    token,
  });
  if (!session.ok) return { ok: false, error: session.error };

  let called = await rpc(params.fetchImpl, params.lookupImpl, checked.url, token, session.sessionId, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: params.arguments,
    },
  });

  if (session.reused && isSessionRejection(called, token)) {
    evictSession(cacheKey);
    session = await ensureSession({
      cacheKey,
      fetchImpl: params.fetchImpl,
      lookupImpl: params.lookupImpl,
      url: checked.url,
      token,
      forceNew: true,
    });
    if (!session.ok) return { ok: false, error: session.error };
    called = await rpc(params.fetchImpl, params.lookupImpl, checked.url, token, session.sessionId, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: params.arguments,
      },
    });
  }

  if (!called.ok) return { ok: false, error: called.error };
  const callError = rpcErrorMessage(called.payload, token);
  if (callError) return { ok: false, error: callError };

  if (called.sessionId && called.sessionId !== session.sessionId) {
    saveSession(cacheKey, called.sessionId);
  }

  const result = unwrapResult(called.payload);
  const isError = Boolean(result && typeof result === 'object' && (result as { isError?: boolean }).isError);
  const text = redactSecrets(textFromResult(result), token, 12000);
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
        error: redactSecrets(
          `MCP server returned HTTP ${response.status}${body ? `: ${body.slice(0, 180)}` : ''}`,
          token,
        ),
        sessionId: nextSession,
        status: response.status,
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
