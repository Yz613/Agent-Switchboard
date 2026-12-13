import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents';
import { MAX_VERIFIED_MCP_TOOLS, sanitizeVerifiedMcpTools } from './mcpManifest';
import { discoverMcpTools } from './mcpProxy';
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
  type RouterAgent,
} from './switchboardRouter';

const EXAMPLE = 'Find me a new job, monitor news about X, and order Y on Amazon';

function verifiedCatalogAgents(): RouterAgent[] {
  const verifiedByName: Record<string, RouterAgent['verifiedMcpTools']> = {
    Himalayas: [{ name: 'search_jobs', description: 'Search remote job listings by keyword' }],
    'RSS News': [{ name: 'search_news', description: 'Search news and RSS feeds' }],
    Fo: [
      { name: 'place_order', description: 'Order an item with approval' },
      { name: 'send_email', description: 'Send an email or message errand' },
    ],
    Zinc: [{ name: 'place_order', description: 'Order a product on Amazon' }],
  };
  return catalogAgents().map((agent) => ({
    ...agent,
    verifiedMcpTools: verifiedByName[agent.name] ?? [],
  }));
}

test('splits the example prompt into three independent subtasks', () => {
  const plan = buildPlan(EXAMPLE, verifiedCatalogAgents(), 'high');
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
  const plan = buildPlan(EXAMPLE, verifiedCatalogAgents());
  assert.equal(plan.subtasks[0].assignment.agentName, 'Himalayas');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');
  assert.match(plan.subtasks[0].assignment.rationale, /search_jobs/);
  assert.equal(plan.subtasks[1].assignment.agentName, 'RSS News');
  assert.equal(plan.subtasks[1].assignment.mode, 'mcp');
  assert.match(plan.subtasks[1].assignment.rationale, /search_news/);
  assert.equal(plan.subtasks[2].assignment.agentName, 'Fo');
  assert.equal(plan.subtasks[2].assignment.mode, 'mcp');
  assert.match(plan.subtasks[2].assignment.rationale, /place_order/);

  const letter = buildPlan('Draft me a cover letter for a staff product role.', verifiedCatalogAgents());
  assert.equal(letter.subtasks.length, 1);
  assert.equal(letter.subtasks[0].assignment.agentName, 'Muse');
  assert.equal(letter.subtasks[0].assignment.mode, 'launch');
  assert.match(letter.subtasks[0].assignment.rationale, /opening Muse/i);
  assert.equal(letter.subtasks[0].assignment.connectionType, 'web_launch');
});

test('prefers an MCP executor over a launch link for the same job', () => {
  const agents = [
    ...verifiedCatalogAgents(),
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
  const plan = buildPlan('Find me a new job then draft a cover letter', verifiedCatalogAgents());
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

  const plan = buildPlan('Order Y on Amazon under $20', verifiedCatalogAgents());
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
  const plan = buildPlan('Monitor news about X', verifiedCatalogAgents());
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
  assert.equal(args.ok, true);
  if (args.ok) assert.equal(args.arguments.query, 'X');
  assert.equal(redactSecrets('Bearer super-secret-token failed', 'super-secret-token'), 'Bearer [token] failed');
});

test('MCP discovery rejects private hosts and returns metadata without echoing the token', async () => {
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
        ? {
            tools: [
              {
                name: 'place_errand',
                description: 'Run an errand for the user',
                inputSchema: {
                  type: 'object',
                  properties: { request: { type: 'string', description: 'Errand details' } },
                  required: ['request'],
                },
              },
            ],
          }
        : {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'Fo Server', version: '2.1.0' },
          };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-1' },
      });
    }) as typeof fetch,
  });

  assert.equal(sawAuth, 'Bearer wajo-bearer-token');
  assert.equal(discovery.ok, true);
  if (discovery.ok) {
    assert.equal(discovery.serverName, 'Fo Server');
    assert.equal(discovery.serverVersion, '2.1.0');
    assert.equal(discovery.protocolVersion, '2025-03-26');
    assert.equal(discovery.tools[0]?.name, 'place_errand');
    assert.deepEqual(discovery.tools[0]?.inputSchema?.required, ['request']);
  }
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

test('a user-connected Fo replaces the catalog card and routes via its verified MCP tools', () => {
  const roster = rosterForRouting([
    {
      id: 'fo',
      name: 'Fo',
      description: ROUTING_GUIDANCE.fo,
      capabilities: ['Purchases'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.api.wajo.ai/fo',
      availability: 'available',
      verifiedMcpTools: [{ name: 'place_order', description: 'Place an order with approval' }],
    },
  ]);
  const plan = buildPlan('Order Y on Amazon', roster);
  assert.equal(plan.subtasks[0].assignment.agentId, 'fo');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');
  assert.equal(plan.subtasks[0].assignment.matchedToolName, 'place_order');
  assert.equal(roster.filter((agent) => agent.name === 'Fo').length, 1);
});

test('a failed call stays failed when the batch is settled again', () => {
  const plan = buildPlan('Find me a new job', verifiedCatalogAgents());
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
  const plan = buildPlan('Order Y on Amazon under $20', verifiedCatalogAgents());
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
  const plan = buildPlan('Draft me a cover letter', verifiedCatalogAgents());
  const batch = createBatch(plan);
  const settled = settleSubtask(batch.subtasks[0], batch.subtasks, false);
  assert.equal(settled.blockKind, 'launch');
  assert.equal(settled.status, 'blocked');
  assert.match(settled.unblockAction || '', /Open Muse/);
});

test('buildPlan does not assign MCP agents without verifiedMcpTools or without a matching tool', () => {
  const uninspectedPlan = buildPlan('Find me a new job', catalogAgents());
  assert.equal(uninspectedPlan.subtasks[0].assignment.mode, 'unassigned');
  assert.match(uninspectedPlan.subtasks[0].assignment.rationale, /verified tool/i);

  const mismatchedRoster = rosterForRouting([
    {
      id: 'himalayas',
      name: 'Himalayas',
      description: ROUTING_GUIDANCE.jobs,
      capabilities: ['Job Search'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.himalayas.app/mcp',
      availability: 'available',
      verifiedMcpTools: [{ name: 'send_email', description: 'Send an email' }],
    },
  ]);
  const mismatchedPlan = buildPlan('Find me a new job', mismatchedRoster);
  assert.equal(mismatchedPlan.subtasks[0].assignment.mode, 'unassigned');
  assert.notEqual(mismatchedPlan.subtasks[0].assignment.agentId, 'himalayas');
});

test('pickTool returns null when no tool matches the subtask kind', () => {
  const zeroMatch = pickTool([{ name: 'send_email', description: 'Send an email' }], 'jobs');
  assert.equal(zeroMatch, null);

  const unrelatedGet = pickTool([{ name: 'get_weather', description: 'Get weather forecast' }], 'purchase');
  assert.equal(unrelatedGet, null);
});

test('buildToolArguments rejects missing required fields instead of falling back to keys[0]', () => {
  const result = buildToolArguments(
    'Email Alice about the meeting tomorrow',
    'message',
    [{ label: 'Request', value: 'Email Alice about the meeting tomorrow' }],
    {
      type: 'object',
      properties: {
        recipient: { type: 'string', description: 'Recipient email address' },
        subject: { type: 'string', description: 'Email subject line' },
        body: { type: 'string', description: 'Email body text' },
      },
      required: ['subject', 'body'],
    },
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.deepEqual(result.missingRequired, ['subject', 'body']);
    assert.match(result.error, /subject/);
    assert.match(result.error, /body/);
  }

  const satisfied = buildToolArguments(
    'Email Alice about the meeting tomorrow',
    'message',
    [
      { label: 'Recipient', value: 'alice@example.com' },
      { label: 'Subject', value: 'Meeting tomorrow' },
      { label: 'Body', value: 'See you at 10am.' },
    ],
    {
      type: 'object',
      properties: {
        recipient: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['subject', 'body'],
    },
  );
  assert.equal(satisfied.ok, true);
  if (satisfied.ok) {
    assert.deepEqual(satisfied.arguments, {
      recipient: 'alice@example.com',
      subject: 'Meeting tomorrow',
      body: 'See you at 10am.',
    });
  }
});

test('sanitizeVerifiedMcpTools caps tool count, truncates strings, and strips undefined values', () => {
  const rawTools = Array.from({ length: 55 }, (_, i) => ({
    name: `tool_${i}`,
    description: 'x'.repeat(500),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'd'.repeat(300) },
      },
      required: ['query', 'query'],
    },
  }));
  const clean = sanitizeVerifiedMcpTools(rawTools);
  assert.equal(clean.length, MAX_VERIFIED_MCP_TOOLS);
  assert.equal(clean[0].description.length, 400);
  assert.equal(clean[0].inputSchema?.properties?.query?.description?.length, 200);
  assert.deepEqual(clean[0].inputSchema?.required, ['query']);
  assert.equal(JSON.stringify(clean).includes('undefined'), false);
});
