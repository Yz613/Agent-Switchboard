import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents';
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

test('skips offline agents for writing and general tasks and excludes offline and selected agents from alternatives', () => {
  const writingRoster = catalogAgents().map((agent) =>
    agent.name === 'Muse' ? { ...agent, availability: 'offline' as const } : agent,
  );
  const writingPlan = buildPlan('Draft me a cover letter for a staff product role.', writingRoster);
  assert.equal(writingPlan.subtasks[0].assignment.agentName, 'Grokbot');
  assert.equal(writingPlan.subtasks[0].assignment.mode, 'launch');
  assert.equal(writingPlan.subtasks[0].alternatives.some((alt) => alt.agentName === 'Muse'), false);
  assert.equal(writingPlan.subtasks[0].alternatives.some((alt) => alt.agentName === 'Grokbot'), false);

  const generalRoster = catalogAgents().map((agent) =>
    agent.name === 'Grokbot' ? { ...agent, availability: 'offline' as const } : agent,
  );
  const generalPlan = buildPlan('Compare cloud database pricing tradeoffs', generalRoster);
  assert.equal(generalPlan.subtasks[0].assignment.agentName, 'Muse');
  assert.equal(generalPlan.subtasks[0].assignment.mode, 'launch');
  assert.equal(generalPlan.subtasks[0].alternatives.some((alt) => alt.agentName === 'Grokbot'), false);
  assert.equal(generalPlan.subtasks[0].alternatives.some((alt) => alt.agentName === 'Muse'), false);
});

test('falls back to unassigned with empty agentId when all agents are offline', () => {
  const allOffline = catalogAgents().map((agent) => ({ ...agent, availability: 'offline' as const }));

  const writingPlan = buildPlan('Draft me a cover letter', allOffline);
  assert.equal(writingPlan.subtasks[0].assignment.mode, 'unassigned');
  assert.equal(writingPlan.subtasks[0].assignment.agentId, '');
  assert.equal(writingPlan.subtasks[0].assignment.launchUrl, null);
  assert.deepEqual(writingPlan.subtasks[0].alternatives, []);

  const jobsPlan = buildPlan('Find me a new job', allOffline);
  assert.equal(jobsPlan.subtasks[0].assignment.mode, 'unassigned');
  assert.equal(jobsPlan.subtasks[0].assignment.agentId, '');
  assert.equal(jobsPlan.subtasks[0].assignment.launchUrl, null);
  assert.deepEqual(jobsPlan.subtasks[0].alternatives, []);
});

test('penalizes busy agents and breaks score ties by availability and lower load before agent name', () => {
  const busyVsAvailable = [
    {
      id: 'writer-alpha',
      name: 'Alpha Writer',
      description: 'Drafting specialist',
      capabilities: ['Writing'],
      connectionType: 'web_launch' as const,
      endpointUrl: 'https://alpha.example/?q={{prompt}}',
      availability: 'busy' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 3,
      domains: ['writing' as const],
      authRequired: false,
      preference: { writing: 10 },
      matchNames: ['alpha writer'],
    },
    {
      id: 'writer-zeta',
      name: 'Zeta Writer',
      description: 'Drafting specialist',
      capabilities: ['Writing'],
      connectionType: 'web_launch' as const,
      endpointUrl: 'https://zeta.example/?q={{prompt}}',
      availability: 'available' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 3,
      domains: ['writing' as const],
      authRequired: false,
      preference: { writing: 10 },
      matchNames: ['zeta writer'],
    },
  ];
  const busyPlan = buildPlan('Draft a product launch memo', busyVsAvailable);
  assert.equal(busyPlan.subtasks[0].assignment.agentId, 'writer-zeta');
  assert.ok(busyPlan.subtasks[0].assignment.score > busyPlan.subtasks[0].alternatives[0].score);

  // Exact score tie: Alpha has +12 preference offset against its -12 busy penalty,
  // tying Zeta's available score; tie-breaker must prefer available Zeta over Alpha.
  const availabilityTie = [
    { ...busyVsAvailable[0], preference: { writing: 22 } },
    busyVsAvailable[1],
  ];
  const availabilityTiePlan = buildPlan('Draft a product launch memo', availabilityTie);
  assert.equal(availabilityTiePlan.subtasks[0].assignment.agentId, 'writer-zeta');
  assert.equal(
    availabilityTiePlan.subtasks[0].assignment.score,
    availabilityTiePlan.subtasks[0].alternatives[0].score,
  );

  // Exact score tie between two available agents with different load ratios (1/100 rounds to 0 penalty):
  // tie-breaker must prefer lower load Zeta over alphabetically earlier Alpha.
  const loadTie = [
    { ...busyVsAvailable[0], availability: 'available' as const, activeTaskCount: 1, maxConcurrentTasks: 100 },
    { ...busyVsAvailable[1], availability: 'available' as const, activeTaskCount: 0, maxConcurrentTasks: 100 },
  ];
  const loadTiePlan = buildPlan('Draft a product launch memo', loadTie);
  assert.equal(loadTiePlan.subtasks[0].assignment.agentId, 'writer-zeta');
  assert.equal(
    loadTiePlan.subtasks[0].assignment.score,
    loadTiePlan.subtasks[0].alternatives[0].score,
  );
});

test('penalizes saturated agents via rosterForRouting and safely clamps zero or missing maxConcurrentTasks', () => {
  const roster = rosterForRouting([
    {
      id: 'fo-saturated',
      name: 'Fo',
      description: ROUTING_GUIDANCE.fo,
      capabilities: ['Purchases'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.api.wajo.ai/fo',
      availability: 'available',
      activeTaskCount: 2,
      maxConcurrentTasks: 2,
    },
    {
      id: 'zinc-free',
      name: 'Zinc',
      description: ROUTING_GUIDANCE.purchase,
      capabilities: ['Amazon Orders'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.zinc.com/mcp',
      availability: 'available',
      activeTaskCount: 0,
      maxConcurrentTasks: 3,
    },
  ]);
  const foEntry = roster.find((agent) => agent.id === 'fo-saturated');
  assert.equal(foEntry?.activeTaskCount, 2);
  assert.equal(foEntry?.maxConcurrentTasks, 2);

  const plan = buildPlan('Order Y on Amazon', roster);
  assert.equal(plan.subtasks[0].assignment.agentId, 'zinc-free');
  assert.equal(plan.subtasks[0].assignment.mode, 'mcp');

  // Edge case: maxConcurrentTasks = 0 and missing activeTaskCount must not produce NaN or false saturation.
  const zeroCapacityRoster = [
    {
      id: 'zero-cap',
      name: 'Zero Cap Writer',
      description: 'Drafting specialist',
      capabilities: ['Writing'],
      connectionType: 'web_launch' as const,
      endpointUrl: 'https://zero.example/?q={{prompt}}',
      availability: 'available' as const,
      maxConcurrentTasks: 0,
      domains: ['writing' as const],
      authRequired: false,
      preference: { writing: 10 },
      matchNames: ['zero cap writer'],
    },
    {
      id: 'overloaded',
      name: 'Overloaded Writer',
      description: 'Drafting specialist',
      capabilities: ['Writing'],
      connectionType: 'web_launch' as const,
      endpointUrl: 'https://overloaded.example/?q={{prompt}}',
      availability: 'available' as const,
      activeTaskCount: 2,
      maxConcurrentTasks: 0,
      domains: ['writing' as const],
      authRequired: false,
      preference: { writing: 10 },
      matchNames: ['overloaded writer'],
    },
  ];
  const zeroCapPlan = buildPlan('Draft a summary', zeroCapacityRoster);
  assert.equal(zeroCapPlan.subtasks[0].assignment.agentId, 'zero-cap');
  assert.equal(Number.isFinite(zeroCapPlan.subtasks[0].assignment.score), true);
  assert.ok(zeroCapPlan.subtasks[0].assignment.score > zeroCapPlan.subtasks[0].alternatives[0].score);
});
