import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents';
import { callMcpTool, clearMcpCache, configureMcpCache, discoverMcpTools } from './mcpProxy';
import { parsePublicHttpsUrl, redactSecrets } from './publicUrl';
import {
  applyMonitorItems,
  attemptSpendApproval,
  createBatch,
  reconfirmSpend,
  resettleBatch,
  settleSubtask,
} from './promptRuns';
import {
  ROUTING_GUIDANCE,
  buildPlan,
  buildToolArguments,
  catalogAgents,
  decideSpendApproval,
  diffFeed,
  extractFeedItems,
  pickTool,
  rosterForRouting,
} from './switchboardRouter';

const EXAMPLE = 'Find me a new job, monitor news about X, and order Y on Amazon';

test('splits the example prompt into three independent subtasks', () => {
  const plan = buildPlan(EXAMPLE, catalogAgents(), 'high');
  assert.equal(plan.subtasks.length, 3);
  assert.deepEqual(plan.subtasks.map((subtask) => subtask.kind), ['jobs', 'news', 'purchase']);
  for (const subtask of plan.subtasks) {
    assert.ok(subtask.title.length > 0);
    assert.ok(subtask.inputs.length > 0);
    assert.ok(subtask.successCondition.length > 0);
    assert.equal(subtask.dependsOnPrevious, false);
  }
  const agents = new Set(plan.subtasks.map((subtask) => subtask.assignment.agentId));
  assert.equal(agents.size, 3);
  assert.equal(plan.subtasks[1].isMonitor, true);
  assert.equal(plan.subtasks[2].requiresApproval, true);
  assert.equal(plan.needsConfirm, true);
});

test('routes each example subtask to the matching executor and keeps writing on Muse', () => {
  const plan = buildPlan(EXAMPLE, catalogAgents());
  assert.equal(plan.subtasks[0].assignment.agentName, 'Himalayas');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');
  assert.equal(plan.subtasks[1].assignment.agentName, 'RSS News');
  assert.equal(plan.subtasks[1].assignment.mode, 'mcp');
  assert.equal(plan.subtasks[2].assignment.agentName, 'Fo');
  assert.equal(plan.subtasks[2].assignment.mode, 'mcp');

  const letter = buildPlan('Draft me a cover letter for a staff product role.', catalogAgents());
  assert.equal(letter.subtasks.length, 1);
  assert.equal(letter.subtasks[0].assignment.agentName, 'Muse');
  assert.equal(letter.subtasks[0].assignment.mode, 'launch');
  assert.match(letter.subtasks[0].assignment.rationale, /opening Muse/i);
  assert.equal(letter.subtasks[0].assignment.connectionType, 'web_launch');
});

test('prefers an MCP executor over a launch link for the same job', () => {
  const agents = [
    ...catalogAgents(),
    {
      id: 'launch-jobs',
      name: 'Job Board',
      description: 'Opens a job board in the browser.',
      capabilities: ['Job Search'],
      connectionType: 'web_launch' as const,
      endpointUrl: 'https://example.com/jobs?q={{prompt}}',
      availability: 'available' as const,
      domains: ['jobs' as const],
      authRequired: false,
      preference: { jobs: 40 },
      matchNames: ['job board'],
    },
  ];
  const plan = buildPlan('Find me a new job', agents);
  assert.equal(plan.subtasks[0].assignment.agentName, 'Himalayas');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');
});

test('does not treat a launch link as running when no MCP executor exists', () => {
  const muse = catalogAgents().filter((agent) => agent.name === 'Muse');
  const plan = buildPlan('Find me a new job', muse);
  const subtask = plan.subtasks[0];
  assert.equal(subtask.assignment.mode, 'unassigned');
  assert.match(subtask.assignment.rationale, /No MCP executor/);
  assert.match(subtask.assignment.rationale, /Muse/);
  const batch = createBatch(plan);
  assert.equal(batch.subtasks[0].status, 'blocked');
  assert.equal(batch.subtasks[0].blockKind, 'no_executor');
  assert.notEqual(batch.subtasks[0].status, 'running');
});

test('records a dependency instead of merging dependent work', () => {
  const plan = buildPlan('Find me a new job then draft a cover letter', catalogAgents());
  assert.equal(plan.subtasks.length, 2);
  assert.equal(plan.subtasks[0].kind, 'jobs');
  assert.equal(plan.subtasks[1].kind, 'writing');
  assert.equal(plan.subtasks[1].dependsOnPrevious, true);
  const batch = createBatch(plan);
  assert.deepEqual(batch.subtasks[1].dependsOn, [batch.subtasks[0].id]);
  assert.equal(batch.subtasks[1].status, 'queued');
  assert.match(batch.subtasks[1].lastStep, /Waiting for/);
});

test('an order above its cap cannot proceed on approval alone', () => {
  const missing = decideSpendApproval({ item: 'Y', total: null, address: '', cap: 20, confirmedTotal: null });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'missing');

  const over = decideSpendApproval({ item: 'Y', total: 25, address: '1 Main St', cap: 20, confirmedTotal: null });
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.code, 'over_cap');

  const plan = buildPlan('Order Y on Amazon under $20', catalogAgents());
  const [subtask] = createBatch(plan).subtasks;
  assert.equal(subtask.status, 'waiting_approval');
  assert.equal(subtask.approval?.cap, 20);
  const blocked = attemptSpendApproval(subtask, {
    item: 'Y',
    total: '25',
    address: '1 Main St',
    recipient: '',
    message: '',
  });
  assert.equal(blocked.proceed, false);
  assert.equal(blocked.subtask.status, 'waiting_approval');
  assert.equal(blocked.subtask.approved, false);
  const confirmed = reconfirmSpend(blocked.subtask);
  assert.equal(confirmed.proceed, true);
  assert.equal(confirmed.subtask.approved, true);
});

test('a monitor shows nothing new when the feed is unchanged and only new items when it changes', () => {
  const first = [
    { id: 'a', title: 'Alpha story', url: 'https://news.example/a' },
    { id: 'b', title: 'Beta story', url: 'https://news.example/b' },
  ];
  const plan = buildPlan('Monitor news about X', catalogAgents());
  let subtask = createBatch(plan).subtasks[0];
  assert.equal(subtask.status, 'queued');
  assert.equal(subtask.isMonitor, true);
  subtask = applyMonitorItems(subtask, first, 1_000);
  assert.equal(subtask.monitor?.newCount, 2);
  subtask = applyMonitorItems(subtask, first, 2_000);
  assert.equal(subtask.monitor?.newCount, 0);
  assert.match(subtask.resultText, /No new items/);
  assert.equal(subtask.resultLinks.length, 0);
  subtask = applyMonitorItems(subtask, [...first, { id: 'c', title: 'Gamma story', url: 'https://news.example/c' }], 3_000);
  assert.equal(subtask.monitor?.newCount, 1);
  assert.match(subtask.resultText, /Gamma story/);
  assert.doesNotMatch(subtask.resultText, /Alpha story/);
  assert.deepEqual(subtask.resultLinks, ['https://news.example/c']);
});

test('extracts feed items and picks a tool without echoing secrets', () => {
  const items = extractFeedItems('Alpha\nhttps://news.example/a\n\nBeta https://news.example/b');
  assert.equal(items.length, 2);
  const tool = pickTool(
    [
      { name: 'send_email', description: 'Send an email' },
      { name: 'search_news', description: 'Search news feeds' },
    ],
    'news',
  );
  assert.equal(tool?.name, 'search_news');
  const jobsTool = pickTool(
    [
      { name: 'get_jobs', description: 'Browse the latest remote job listings' },
      { name: 'search_jobs', description: 'Search remote job listings by keyword' },
    ],
    'jobs',
  );
  assert.equal(jobsTool?.name, 'search_jobs');
  const args = buildToolArguments('Monitor news about X', 'news', [{ label: 'Topic', value: 'X' }], {
    properties: { query: { type: 'string' } },
  });
  assert.equal(args.query, 'X');
  assert.equal(redactSecrets('Bearer super-secret-token failed', 'super-secret-token'), 'Bearer [token] failed');
});

test('MCP discovery rejects private hosts and does not return the token', async () => {
  const local = parsePublicHttpsUrl('https://localhost/mcp');
  assert.equal(local.ok, false);
  const httpUrl = parsePublicHttpsUrl('http://mcp.example/mcp');
  assert.equal(httpUrl.ok, false);

  let sawAuth = '';
  const discovery = await discoverMcpTools({
    endpointUrl: 'https://mcp.example/mcp',
    token: 'wajo-bearer-token',
    fetchImpl: (async (_url, init) => {
      sawAuth = new Headers(init?.headers).get('authorization') || '';
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      const result = body.method === 'tools/list'
        ? { tools: [{ name: 'place_errand', description: 'Run an errand for the user' }] }
        : { protocolVersion: '2025-03-26' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' },
      });
    }) as typeof fetch,
  });

  assert.equal(sawAuth, 'Bearer wajo-bearer-token');
  assert.equal(discovery.ok, true);
  if (discovery.ok) assert.equal(discovery.tools[0]?.name, 'place_errand');
  assert.equal(JSON.stringify(discovery).includes('wajo-bearer-token'), false);
});

test('starter guidance matches the registry text and fits the saved field', () => {
  const byName = Object.fromEntries(STARTER_AGENTS.map((agent) => [agent.name, agent]));
  assert.equal(byName.Muse.description, ROUTING_GUIDANCE.muse);
  assert.equal(byName.Grokbot.description, ROUTING_GUIDANCE.grokbot);
  assert.equal(byName.Fo.description, ROUTING_GUIDANCE.fo);
  assert.equal(byName.Himalayas.description, ROUTING_GUIDANCE.jobs);
  assert.equal(byName['RSS News'].description, ROUTING_GUIDANCE.news);
  assert.equal(byName.Muse.endpointUrl, 'https://muse.ai/chat?prompt={{prompt}}');
  assert.equal(byName.Fo.connectionType, 'mcp');
  assert.equal(byName.Himalayas.connectionType, 'mcp');
  assert.equal(byName['RSS News'].connectionType, 'mcp');
  for (const agent of STARTER_AGENTS) {
    assert.ok(agent.description.length <= 600, agent.name);
    assert.ok(agent.tagline.length <= 120 && agent.tagline.length > 0, agent.name);
    assert.ok(agent.endpointUrl.length <= 300, agent.name);
  }
});

test('a user-connected Fo replaces the catalog card but keeps MCP routing', () => {
  const roster = rosterForRouting([
    {
      id: 'fo',
      name: 'Fo',
      description: ROUTING_GUIDANCE.fo,
      capabilities: ['Purchases'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.api.wajo.ai/fo',
      availability: 'available',
    },
  ]);
  const plan = buildPlan('Order Y on Amazon', roster);
  assert.equal(plan.subtasks[0].assignment.agentId, 'fo');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');
  assert.equal(roster.filter((agent) => agent.name === 'Fo').length, 1);
});

test('a failed call stays failed when the batch is settled again', () => {
  const plan = buildPlan('Find me a new job', catalogAgents());
  const batch = createBatch(plan, 1, () => true);
  const failed = {
    ...batch.subtasks[0],
    status: 'blocked' as const,
    blockKind: 'error' as const,
    blockedReason: 'The server did not respond.',
  };
  const settled = resettleBatch({ ...batch, subtasks: [failed] }, () => true);
  assert.equal(settled.subtasks[0].status, 'blocked');
  assert.equal(settled.subtasks[0].blockKind, 'error');
  assert.equal(settled.subtasks[0].blockedReason, 'The server did not respond.');
});

test('an over-cap approval stays on the card after the batch is settled again', () => {
  const plan = buildPlan('Order Y on Amazon under $20', catalogAgents());
  const [subtask] = createBatch(plan).subtasks;
  const blocked = attemptSpendApproval(subtask, {
    item: 'Y',
    total: '25',
    address: '1 Main St',
    recipient: '',
    message: '',
  });
  const settled = resettleBatch({ id: 'batch', prompt: plan.prompt, priority: 'medium', createdAt: 1, subtasks: [blocked.subtask] }, () => true);
  assert.equal(settled.subtasks[0].blockKind, 'over_cap');
  assert.equal(settled.subtasks[0].status, 'waiting_approval');
  assert.equal(settled.subtasks[0].approved, false);
});

test('launch-link work stays blocked after it is settled', () => {
  const plan = buildPlan('Draft me a cover letter', catalogAgents());
  const batch = createBatch(plan);
  const settled = settleSubtask(batch.subtasks[0], batch.subtasks, false);
  assert.equal(settled.blockKind, 'launch');
  assert.equal(settled.status, 'blocked');
  assert.match(settled.unblockAction || '', /Open Muse/);
});

test('cold discoverMcpTools followed by callMcpTool sends 4 upstream hops and creates 1 session', async () => {
  clearMcpCache();
  configureMcpCache({});
  const methods: string[] = [];
  const sessionsSeen: (string | null)[] = [];
  let sessionCounter = 0;

  const fetchImpl = (async (_url, init) => {
    const headers = new Headers(init?.headers);
    const incomingSession = headers.get('mcp-session-id');
    const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
    methods.push(body.method || '');
    sessionsSeen.push(incomingSession);

    if (body.method === 'initialize') {
      sessionCounter += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': `sess-${sessionCounter}` } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202, headers: { 'mcp-session-id': incomingSession || '' } });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: 'search_news', description: 'Search news feeds' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': incomingSession || '' } },
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: { content: [{ type: 'text', text: 'Alpha story https://news.example/a' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': incomingSession || '' } },
    );
  }) as typeof fetch;

  const discovered = await discoverMcpTools({
    endpointUrl: 'https://news-mcp.example/mcp',
    fetchImpl,
  });
  assert.equal(discovered.ok, true);

  const called = await callMcpTool({
    endpointUrl: 'https://news-mcp.example/mcp',
    toolName: 'search_news',
    arguments: { query: 'AI' },
    fetchImpl,
  });
  assert.equal(called.ok, true);
  assert.equal(sessionCounter, 1);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.deepEqual(sessionsSeen, [null, 'sess-1', 'sess-1', 'sess-1']);
});

test('ten repeated monitor polls reuse the session and tool catalog with 13 upstream hops total', async () => {
  clearMcpCache();
  configureMcpCache({});
  let totalHops = 0;
  let sessionCount = 0;

  const fetchImpl = (async (_url, init) => {
    totalHops += 1;
    const incomingSession = new Headers(init?.headers).get('mcp-session-id');
    const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
    if (body.method === 'initialize') {
      sessionCount += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': `monitor-sess-${sessionCount}` } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: 'search_news', description: 'Search news feeds' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    assert.equal(incomingSession, 'monitor-sess-1');
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: { content: [{ type: 'text', text: 'Latest item https://news.example/1' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  for (let poll = 0; poll < 10; poll += 1) {
    const discovered = await discoverMcpTools({
      endpointUrl: 'https://monitor-mcp.example/mcp',
      fetchImpl,
    });
    assert.equal(discovered.ok, true);
    const called = await callMcpTool({
      endpointUrl: 'https://monitor-mcp.example/mcp',
      toolName: 'search_news',
      arguments: { query: 'topic' },
      fetchImpl,
    });
    assert.equal(called.ok, true);
  }

  assert.equal(sessionCount, 1);
  assert.equal(totalHops, 13);
});

test('expired cached session (HTTP 404 on tools/call) triggers one fresh handshake and succeeds on retry', async () => {
  clearMcpCache();
  configureMcpCache({});
  const methods: string[] = [];
  let sessionCount = 0;
  let expiredOnce = false;

  const fetchImpl = (async (_url, init) => {
    const incomingSession = new Headers(init?.headers).get('mcp-session-id');
    const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
    methods.push(body.method || '');

    if (body.method === 'initialize') {
      sessionCount += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': `exp-sess-${sessionCount}` } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: 'search_jobs', description: 'Search jobs' }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (body.method === 'tools/call' && incomingSession === 'exp-sess-1' && !expiredOnce) {
      expiredOnce = true;
      return new Response('Session not found', { status: 404 });
    }
    assert.equal(incomingSession, 'exp-sess-2');
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: { content: [{ type: 'text', text: 'Recovered job listing' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const discovered = await discoverMcpTools({
    endpointUrl: 'https://jobs-mcp.example/mcp',
    fetchImpl,
  });
  assert.equal(discovered.ok, true);

  const called = await callMcpTool({
    endpointUrl: 'https://jobs-mcp.example/mcp',
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl,
  });
  assert.equal(called.ok, true);
  if (called.ok) assert.equal(called.text, 'Recovered job listing');
  assert.equal(sessionCount, 2);
  assert.deepEqual(methods, [
    'initialize',
    'notifications/initialized',
    'tools/list',
    'tools/call',
    'initialize',
    'notifications/initialized',
    'tools/call',
  ]);
});

test('two different Bearer tokens on the same endpoint do not share cached sessions or tool catalogs', async () => {
  clearMcpCache();
  configureMcpCache({});
  let sessionCount = 0;
  const callSessionsByToken = new Map<string, string>();

  const fetchImpl = (async (_url, init) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') || '';
    const incomingSession = headers.get('mcp-session-id') || '';
    const body = JSON.parse(String(init?.body || '{}')) as { method?: string };

    if (body.method === 'initialize') {
      sessionCount += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': `tok-sess-${sessionCount}` } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      const toolName = auth.includes('token-alpha') ? 'alpha_tool' : 'beta_tool';
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          result: { tools: [{ name: toolName, description: `Tool for ${toolName}` }] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    callSessionsByToken.set(auth, incomingSession);
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        result: { content: [{ type: 'text', text: 'ok' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const alphaTools = await discoverMcpTools({
    endpointUrl: 'https://shared-mcp.example/mcp',
    token: 'token-alpha',
    fetchImpl,
  });
  const betaTools = await discoverMcpTools({
    endpointUrl: 'https://shared-mcp.example/mcp',
    token: 'token-beta',
    fetchImpl,
  });

  assert.equal(alphaTools.ok, true);
  assert.equal(betaTools.ok, true);
  if (alphaTools.ok) assert.equal(alphaTools.tools[0]?.name, 'alpha_tool');
  if (betaTools.ok) assert.equal(betaTools.tools[0]?.name, 'beta_tool');

  await callMcpTool({
    endpointUrl: 'https://shared-mcp.example/mcp',
    token: 'token-alpha',
    toolName: 'alpha_tool',
    arguments: {},
    fetchImpl,
  });
  await callMcpTool({
    endpointUrl: 'https://shared-mcp.example/mcp',
    token: 'token-beta',
    toolName: 'beta_tool',
    arguments: {},
    fetchImpl,
  });

  assert.equal(sessionCount, 2);
  assert.equal(callSessionsByToken.get('Bearer token-alpha'), 'tok-sess-1');
  assert.equal(callSessionsByToken.get('Bearer token-beta'), 'tok-sess-2');
});

test('forceRefresh bypasses cached tool list and LRU eviction enforces cache size cap', async () => {
  clearMcpCache();
  configureMcpCache({ maxEntries: 2 });
  let listCalls = 0;
  let initCalls = 0;

  const fetchImpl = (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
    if (body.method === 'initialize') {
      initCalls += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': `lru-sess-${initCalls}` } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    listCalls += 1;
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        result: { tools: [{ name: `tool_v${listCalls}`, description: 'Versioned tool' }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const first = await discoverMcpTools({ endpointUrl: 'https://a.example/mcp', fetchImpl });
  const cached = await discoverMcpTools({ endpointUrl: 'https://a.example/mcp', fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(cached.ok, true);
  assert.equal(listCalls, 1);

  const refreshed = await discoverMcpTools({
    endpointUrl: 'https://a.example/mcp',
    forceRefresh: true,
    fetchImpl,
  });
  assert.equal(refreshed.ok, true);
  if (refreshed.ok) assert.equal(refreshed.tools[0]?.name, 'tool_v2');
  assert.equal(listCalls, 2);
  assert.equal(initCalls, 1);

  // Fill past maxEntries (2) to evict https://a.example/mcp
  await discoverMcpTools({ endpointUrl: 'https://b.example/mcp', fetchImpl });
  await discoverMcpTools({ endpointUrl: 'https://c.example/mcp', fetchImpl });
  await discoverMcpTools({ endpointUrl: 'https://a.example/mcp', fetchImpl });
  assert.equal(initCalls, 4);

  configureMcpCache({});
  clearMcpCache();
});

test('MCP proxy redacts raw Bearer tokens from errors and blocks private hosts before network calls', async () => {
  clearMcpCache();
  configureMcpCache({});
  let fetchCalled = false;

  const privateResult = await callMcpTool({
    endpointUrl: 'https://127.0.0.1/mcp',
    token: 'secret-raw-token-123',
    toolName: 'search_news',
    arguments: {},
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(privateResult.ok, false);
  assert.equal(fetchCalled, false);

  const secret = 'super-secret-raw-token-xyz';
  const errorResult = await callMcpTool({
    endpointUrl: 'https://err-mcp.example/mcp',
    token: secret,
    toolName: 'search_news',
    arguments: {},
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      if (body.method === 'initialize') {
        return new Response(`Rejected token ${secret} / Bearer ${secret}`, { status: 401 });
      }
      return new Response('', { status: 500 });
    }) as typeof fetch,
  });
  assert.equal(errorResult.ok, false);
  assert.equal(JSON.stringify(errorResult).includes(secret), false);
});
