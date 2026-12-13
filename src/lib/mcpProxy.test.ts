import assert from 'node:assert/strict';
import test from 'node:test';
import { createMirrorCoordinator } from '../hooks/usePromptRuns';
import {
  MCP_CACHE_MAX_ENTRIES,
  MCP_SESSION_TTL_MS,
  MCP_TOOL_TTL_MS,
  callMcpTool,
  clearMcpCache,
  discoverMcpTools,
  getMcpCacheSize,
} from './mcpProxy';
import { createBatch } from './promptRuns';
import { buildPlan, catalogAgents } from './switchboardRouter';

interface RecordedRequest {
  method: string;
  protocolVersion?: string;
  sessionId: string | null;
  authorization: string | null;
}

function createMockMcpFetch(options?: {
  sessionId?: string;
  tools?: Array<{ name: string; description: string }>;
  rejectProtocolVersions?: string[];
  delayMs?: number;
  onRequest?: (
    req: RecordedRequest,
    body: Record<string, unknown>,
    count: number,
  ) => Response | null | undefined;
}) {
  const requests: RecordedRequest[] = [];
  const defaultSessionId = options?.sessionId ?? 'sess-default-1';
  const defaultTools = options?.tools ?? [{ name: 'search_jobs', description: 'Search open roles.' }];

  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (options?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const params = (body.params ?? {}) as Record<string, unknown>;
    const recorded: RecordedRequest = {
      method: String(body.method ?? ''),
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined,
      sessionId: headers['mcp-session-id'] ?? null,
      authorization: headers.Authorization ?? null,
    };
    requests.push(recorded);

    const custom = options?.onRequest?.(recorded, body, requests.length);
    if (custom) return custom;

    if (recorded.method === 'initialize') {
      if (recorded.protocolVersion && options?.rejectProtocolVersions?.includes(recorded.protocolVersion)) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            error: { code: -32602, message: `Unsupported protocolVersion: ${recorded.protocolVersion}` },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: { protocolVersion: recorded.protocolVersion ?? '2025-03-26' },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'mcp-session-id': defaultSessionId },
        },
      );
    }

    if (recorded.method === 'notifications/initialized') {
      return new Response('', {
        status: 202,
        headers: { 'mcp-session-id': recorded.sessionId ?? defaultSessionId },
      });
    }

    if (recorded.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 2,
          result: { tools: defaultTools },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'mcp-session-id': recorded.sessionId ?? defaultSessionId },
        },
      );
    }

    if (recorded.method === 'tools/call') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 3,
          result: {
            content: [{ type: 'text', text: 'Found 3 matching roles at https://example.com/jobs/1' }],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'mcp-session-id': recorded.sessionId ?? defaultSessionId },
        },
      );
    }

    return new Response(JSON.stringify({ jsonrpc: '2.0', error: { message: 'Unknown method' } }), {
      status: 400,
    });
  }) as typeof fetch;

  return { fetchImpl, requests };
}

test('benchmark: cold discover+call sends 4 HTTP requests and warm discover+call sends 1 HTTP request', async () => {
  clearMcpCache();
  const mock = createMockMcpFetch({ sessionId: 'sess-bench-1' });
  const endpointUrl = 'https://mcp.benchmark.example/rpc';

  // Cold execution: discoverMcpTools + callMcpTool
  const coldDiscover = await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl });
  assert.equal(coldDiscover.ok, true);
  const coldCall = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: { query: 'engineer' },
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(coldCall.ok, true);
  assert.deepEqual(
    mock.requests.map((r) => r.method),
    ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'],
  );
  assert.equal(mock.requests[3]?.sessionId, 'sess-bench-1');
  assert.equal(JSON.stringify(coldDiscover).includes('sess-bench-1'), false);
  assert.equal(JSON.stringify(coldCall).includes('sess-bench-1'), false);

  // Warm execution: discoverMcpTools + callMcpTool
  const coldCount = mock.requests.length;
  const warmDiscover = await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl });
  assert.equal(warmDiscover.ok, true);
  const warmCall = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(warmCall.ok, true);

  const warmRequests = mock.requests.slice(coldCount);
  assert.deepEqual(
    warmRequests.map((r) => r.method),
    ['tools/call'],
  );
  assert.equal(warmRequests[0]?.sessionId, 'sess-bench-1');
});

test('callMcpTool negotiates PROTOCOL_VERSIONS[1] (2024-11-05) when 2025-03-26 is rejected', async () => {
  clearMcpCache();
  const mock = createMockMcpFetch({
    sessionId: 'sess-v2024',
    rejectProtocolVersions: ['2025-03-26'],
  });
  const endpointUrl = 'https://mcp.legacy.example/rpc';

  const result = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: { query: 'designer' },
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    mock.requests.map((r) => [r.method, r.protocolVersion ?? null]),
    [
      ['initialize', '2025-03-26'],
      ['initialize', '2024-11-05'],
      ['notifications/initialized', null],
      ['tools/call', null],
    ],
  );
  assert.equal(mock.requests[3]?.sessionId, 'sess-v2024');
});

test('callMcpTool evicts stale session on HTTP 404, re-initializes once, and succeeds on retry', async () => {
  clearMcpCache();
  let sessionCounter = 0;
  let activeSession = '';
  const mock = createMockMcpFetch({
    onRequest: (req, body) => {
      if (req.method === 'initialize') {
        sessionCounter += 1;
        activeSession = `sess-gen-${sessionCounter}`;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { protocolVersion: '2025-03-26' } }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': activeSession } },
        );
      }
      if (req.method === 'tools/call' && req.sessionId === 'sess-gen-1') {
        return new Response('Session not found', { status: 404 });
      }
      return null;
    },
  });

  const endpointUrl = 'https://mcp.recover404.example/rpc';
  const discovered = await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl });
  assert.equal(discovered.ok, true);

  const beforeCall = mock.requests.length;
  const called = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: {},
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(called.ok, true);
  const recoveryRequests = mock.requests.slice(beforeCall);
  assert.deepEqual(
    recoveryRequests.map((r) => [r.method, r.sessionId]),
    [
      ['tools/call', 'sess-gen-1'],
      ['initialize', null],
      ['notifications/initialized', 'sess-gen-2'],
      ['tools/call', 'sess-gen-2'],
    ],
  );
});

test('callMcpTool recovers on session-invalid JSON-RPC error and retries at most once', async () => {
  clearMcpCache();
  let sessionCounter = 0;
  const mock = createMockMcpFetch({
    onRequest: (req, body) => {
      if (req.method === 'initialize') {
        sessionCounter += 1;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { protocolVersion: '2025-03-26' } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'mcp-session-id': `sess-rpc-${sessionCounter}` },
          },
        );
      }
      if (req.method === 'tools/call' && req.sessionId === 'sess-rpc-1') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 3, error: { code: -32001, message: 'Session expired' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return null;
    },
  });

  const endpointUrl = 'https://mcp.recover-rpc.example/rpc';
  await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl });
  const result = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: {},
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(sessionCounter, 2);

  // Verify retry cap: if both cached and retried calls fail with 404, only 1 retry occurs.
  clearMcpCache();
  let alwaysFailInits = 0;
  const alwaysFailMock = createMockMcpFetch({
    onRequest: (req, body) => {
      if (req.method === 'initialize') {
        alwaysFailInits += 1;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { protocolVersion: '2025-03-26' } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'mcp-session-id': `sess-fail-${alwaysFailInits}` },
          },
        );
      }
      if (req.method === 'tools/call') {
        return new Response('Session invalid', { status: 404 });
      }
      return null;
    },
  });

  await discoverMcpTools({ endpointUrl, fetchImpl: alwaysFailMock.fetchImpl });
  const failed = await callMcpTool({
    endpointUrl,
    toolName: 'search_jobs',
    arguments: {},
    fetchImpl: alwaysFailMock.fetchImpl,
  });
  assert.equal(failed.ok, false);
  assert.equal(alwaysFailInits, 2);
  assert.equal(
    alwaysFailMock.requests.filter((r) => r.method === 'tools/call').length,
    2,
  );
});

test('concurrent cold discoverMcpTools calls coalesce into 1 initialize and 1 tools/list', async () => {
  clearMcpCache();
  const mock = createMockMcpFetch({ sessionId: 'sess-coalesce', delayMs: 15 });
  const endpointUrl = 'https://mcp.coalesce.example/rpc';

  const [r1, r2, r3] = await Promise.all([
    discoverMcpTools({ endpointUrl, token: 'shared-token', fetchImpl: mock.fetchImpl }),
    discoverMcpTools({ endpointUrl, token: 'shared-token', fetchImpl: mock.fetchImpl }),
    discoverMcpTools({ endpointUrl, token: 'shared-token', fetchImpl: mock.fetchImpl }),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.deepEqual(
    mock.requests.map((r) => r.method),
    ['initialize', 'notifications/initialized', 'tools/list'],
  );
});

test('different Bearer tokens for the same endpoint do not share cached sessions or tool lists', async () => {
  clearMcpCache();
  const mock = createMockMcpFetch({
    onRequest: (req, body) => {
      const isAlpha = req.authorization === 'Bearer token-alpha';
      const sid = isAlpha ? 'sess-alpha' : 'sess-beta';
      if (req.method === 'initialize') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: { protocolVersion: '2025-03-26' } }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': sid } },
        );
      }
      if (req.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 2,
            result: { tools: [{ name: isAlpha ? 'alpha_tool' : 'beta_tool', description: 'Scoped tool' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': sid } },
        );
      }
      return null;
    },
  });

  const endpointUrl = 'https://mcp.tokens.example/rpc';
  const alphaDiscover = await discoverMcpTools({
    endpointUrl,
    token: 'token-alpha',
    fetchImpl: mock.fetchImpl,
  });
  const betaDiscover = await discoverMcpTools({
    endpointUrl,
    token: 'token-beta',
    fetchImpl: mock.fetchImpl,
  });

  assert.equal(alphaDiscover.ok, true);
  assert.equal(betaDiscover.ok, true);
  if (alphaDiscover.ok) assert.equal(alphaDiscover.tools[0]?.name, 'alpha_tool');
  if (betaDiscover.ok) assert.equal(betaDiscover.tools[0]?.name, 'beta_tool');
  assert.equal(JSON.stringify(alphaDiscover).includes('token-alpha'), false);
  assert.equal(JSON.stringify(betaDiscover).includes('token-beta'), false);

  await callMcpTool({
    endpointUrl,
    token: 'token-alpha',
    toolName: 'alpha_tool',
    arguments: {},
    fetchImpl: mock.fetchImpl,
  });
  await callMcpTool({
    endpointUrl,
    token: 'token-beta',
    toolName: 'beta_tool',
    arguments: {},
    fetchImpl: mock.fetchImpl,
  });

  const callRequests = mock.requests.filter((r) => r.method === 'tools/call');
  assert.equal(callRequests.length, 2);
  assert.equal(callRequests[0]?.sessionId, 'sess-alpha');
  assert.equal(callRequests[0]?.authorization, 'Bearer token-alpha');
  assert.equal(callRequests[1]?.sessionId, 'sess-beta');
  assert.equal(callRequests[1]?.authorization, 'Bearer token-beta');
});

test('forceRefresh bypasses tool cache and TTL/LRU bounds are enforced', async () => {
  clearMcpCache();
  let clock = 1_000_000;
  const now = () => clock;
  const mock = createMockMcpFetch({ sessionId: 'sess-ttl' });
  const endpointUrl = 'https://mcp.ttl.example/rpc';

  await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl, now });
  assert.equal(mock.requests.length, 3);

  // Within tool TTL: cache hit (0 requests).
  clock += MCP_TOOL_TTL_MS - 1000;
  await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl, now });
  assert.equal(mock.requests.length, 3);

  // Manual forceRefresh: sends 1 fresh tools/list on existing session.
  await discoverMcpTools({ endpointUrl, forceRefresh: true, fetchImpl: mock.fetchImpl, now });
  assert.equal(mock.requests.length, 4);
  assert.equal(mock.requests[3]?.method, 'tools/list');
  assert.equal(mock.requests[3]?.sessionId, 'sess-ttl');

  // Beyond session TTL: full re-initialization.
  clock += MCP_SESSION_TTL_MS + 1000;
  await discoverMcpTools({ endpointUrl, fetchImpl: mock.fetchImpl, now });
  assert.deepEqual(
    mock.requests.slice(4).map((r) => r.method),
    ['initialize', 'notifications/initialized', 'tools/list'],
  );

  // Bounded LRU size never exceeds MCP_CACHE_MAX_ENTRIES.
  clearMcpCache();
  for (let i = 0; i < MCP_CACHE_MAX_ENTRIES + 15; i += 1) {
    await discoverMcpTools({
      endpointUrl: `https://mcp-lru-${i}.example/rpc`,
      fetchImpl: mock.fetchImpl,
      now,
    });
  }
  assert.equal(getMcpCacheSize(), MCP_CACHE_MAX_ENTRIES);
});

test('async mirrorStart performs 1 assign write without blocking MCP calls, and mirrorFinish awaits it', async () => {
  const plan = buildPlan('Find me a new job', catalogAgents(), 'high');
  let batch = createBatch(plan, 1000, () => true);
  const subtask = batch.subtasks[0];

  const events: string[] = [];
  let resolveAssign!: (taskId: string) => void;
  const assignPromise = new Promise<string>((resolve) => {
    resolveAssign = resolve;
  });

  const coordinator = createMirrorCoordinator({
    getHandlers: () => ({
      rosterIds: new Set([subtask.agentId]),
      onAssign: async () => {
        events.push('assign:start');
        const id = await assignPromise;
        events.push('assign:done');
        return id;
      },
      onStatus: async (taskId, status) => {
        events.push(`status:${taskId}:${status}`);
      },
    }),
    getBatch: (batchId) => (batchId === batch.id ? batch : undefined),
    findSubtask: (batchId, subtaskId) =>
      batchId === batch.id ? batch.subtasks.find((s) => s.id === subtaskId) : undefined,
    writeSubtask: (batchId, updated) => {
      if (batchId !== batch.id) return;
      batch = {
        ...batch,
        subtasks: batch.subtasks.map((s) => (s.id === updated.id ? updated : s)),
      };
    },
  });

  // Start mirroring without awaiting it.
  void coordinator.mirrorStart(batch.id, subtask.id);

  // Simulate MCP discover + call completing while onAssign is still in flight.
  events.push('mcp:discover');
  events.push('mcp:call');

  // Begin mirrorFinish before onAssign has resolved.
  const finishPromise = coordinator.mirrorFinish(batch.id, subtask.id);
  await Promise.resolve();
  // Status must not be updated before onAssign finishes.
  assert.deepEqual(events, ['assign:start', 'mcp:discover', 'mcp:call']);

  // Now resolve onAssign and await mirrorFinish.
  resolveAssign('fs-task-42');
  await finishPromise;

  assert.equal(batch.subtasks[0]?.firestoreTaskId, 'fs-task-42');
  assert.deepEqual(events, [
    'assign:start',
    'mcp:discover',
    'mcp:call',
    'assign:done',
    'status:fs-task-42:completed',
  ]);
  // Confirm no redundant 'in_progress' status write occurred.
  assert.equal(events.some((e) => e.includes('in_progress')), false);
});
