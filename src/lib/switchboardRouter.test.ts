import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents';
import { discoverMcpTools } from './mcpProxy';
import { parsePublicHttpsUrl, redactSecrets } from './publicUrl';
import {
  applyMonitorItems,
  applySubtaskReassignment,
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
  swapPlannedSubtaskAgent,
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

test('buildPlan emits structured fit rationale without static boilerplate and populates executable alternatives', () => {
  const plan = buildPlan(EXAMPLE, catalogAgents(), 'high');
  for (const subtask of plan.subtasks) {
    assert.doesNotMatch(subtask.assignment.rationale, /so Switchboard can run it here and show the result/i);
    assert.doesNotMatch(subtask.assignment.rationale, /clearly labeled as opening/i);
    assert.ok(subtask.assignment.rationaleSignals.matchedDomain, subtask.title);
    assert.ok(subtask.assignment.rationaleSignals.matchedCapabilities.length > 0, subtask.title);
    assert.match(subtask.assignment.rationale, /Matched .+ domain/i);
    assert.match(subtask.assignment.rationale, /status available/i);
    assert.equal(subtask.recommendedAgentId, subtask.assignment.agentId);
    assert.equal(subtask.recommendedAgentName, subtask.assignment.agentName);
    assert.ok(subtask.alternatives.length > 0, subtask.title);
    for (const alt of subtask.alternatives) {
      assert.notEqual(alt.agentId, subtask.assignment.agentId);
      assert.ok(alt.agentId.length > 0);
      assert.ok(alt.agentName.length > 0);
      assert.ok(alt.fitSummary.length > 0);
      assert.ok(alt.rationale.length > 0);
    }
  }
  // Purchase subtask should include Zinc as an executable MCP alternative.
  const purchaseAlt = plan.subtasks[2].alternatives.find((alt) => alt.agentName === 'Zinc');
  assert.ok(purchaseAlt);
  assert.equal(purchaseAlt.mode, 'mcp');
  assert.equal(purchaseAlt.endpointUrl, 'https://mcp.zinc.com/mcp');
});

test('createBatch preserves alternatives, recommendedAgent, and rationaleSignals, and reassignment preserves approval gates and firestoreTaskId', () => {
  const plan = buildPlan('Order coffee on Amazon under $25', catalogAgents());
  const batch = createBatch(plan);
  const subtask = batch.subtasks[0];
  assert.equal(subtask.recommendedAgentName, 'Fo');
  assert.equal(subtask.agentName, 'Fo');
  assert.ok(subtask.rationaleSignals);
  assert.equal(subtask.rationaleSignals.matchedDomain, 'Purchase');
  assert.ok(subtask.alternatives.length > 0);

  const zinc = subtask.alternatives.find((alt) => alt.agentName === 'Zinc');
  assert.ok(zinc);

  const inProgress = {
    ...subtask,
    firestoreTaskId: 'fs-task-123',
    status: 'running' as const,
    resultText: 'stale output',
    resultLinks: ['https://example.com/stale'],
    tools: [{ name: 'old_tool', description: 'Old' }],
  };
  const reassigned = applySubtaskReassignment(inProgress, zinc);
  assert.equal(reassigned.agentId, zinc.agentId);
  assert.equal(reassigned.agentName, 'Zinc');
  assert.equal(reassigned.recommendedAgentId, subtask.recommendedAgentId);
  assert.equal(reassigned.recommendedAgentName, 'Fo');
  assert.equal(reassigned.firestoreTaskId, 'fs-task-123');
  assert.equal(reassigned.requiresApproval, true);
  assert.equal(reassigned.approvalReason, 'spend');
  assert.equal(reassigned.approved, false);
  assert.equal(reassigned.status, 'queued');
  assert.equal(reassigned.resultText, '');
  assert.deepEqual(reassigned.resultLinks, []);
  assert.deepEqual(reassigned.tools, []);
  assert.ok(reassigned.alternatives.some((alt) => alt.agentName === 'Fo'));

  const resettled = settleSubtask(reassigned, [reassigned], false);
  assert.equal(resettled.status, 'waiting_approval');
});

test('swapPlannedSubtaskAgent preserves recommendedAgentId and requiresApproval before start', () => {
  const plan = buildPlan('Order coffee on Amazon', catalogAgents());
  const planned = plan.subtasks[0];
  const zinc = planned.alternatives.find((alt) => alt.agentName === 'Zinc');
  assert.ok(zinc);
  const swapped = swapPlannedSubtaskAgent(planned, zinc);
  assert.equal(swapped.assignment.agentName, 'Zinc');
  assert.equal(swapped.recommendedAgentName, 'Fo');
  assert.equal(swapped.requiresApproval, true);
  assert.equal(swapped.approvalReason, 'spend');
  assert.ok(swapped.alternatives.some((alt) => alt.agentName === 'Fo'));
});

test('overrideHints applies a bounded +15 domain-scoped boost and never overrides offline or cross-domain agents', () => {
  const agents = [
    ...catalogAgents(),
    {
      id: 'custom-jobs-mcp',
      name: 'RemoteOK MCP',
      description: 'Searches remote job listings via MCP.',
      capabilities: ['Job Search', 'Remote Roles'],
      connectionType: 'mcp' as const,
      endpointUrl: 'https://remoteok.example/mcp',
      availability: 'available' as const,
      domains: ['jobs' as const],
      authRequired: false,
      preference: { jobs: 10 },
      matchNames: ['remoteok mcp'],
    },
  ];

  // Without overrideHints, Himalayas (pref 20) beats RemoteOK MCP (pref 10).
  const baseline = buildPlan('Find remote product design jobs', agents);
  assert.equal(baseline.subtasks[0].assignment.agentName, 'Himalayas');

  // With repeated matching overrideHints, RemoteOK MCP receives a capped +15 boost and wins.
  const hints = [
    { prompt: 'Find remote design jobs', assignedAgentId: 'custom-jobs-mcp' },
    { prompt: 'Find remote product roles', assignedAgentId: 'custom-jobs-mcp' },
    { prompt: 'Find remote engineering jobs', assignedAgentId: 'custom-jobs-mcp' },
  ];
  const boosted = buildPlan('Find remote product design jobs', agents, 'medium', hints);
  assert.equal(boosted.subtasks[0].assignment.agentName, 'RemoteOK MCP');
  assert.equal(boosted.subtasks[0].assignment.rationaleSignals.overrideBoost, 15);
  assert.match(boosted.subtasks[0].assignment.rationale, /boosted \+15 from prior user override/i);

  // Offline agent must never receive an override boost.
  const offlineAgents = agents.map((agent) =>
    agent.id === 'custom-jobs-mcp' ? { ...agent, availability: 'offline' as const } : agent,
  );
  const withOffline = buildPlan('Find remote product design jobs', offlineAgents, 'medium', hints);
  assert.equal(withOffline.subtasks[0].assignment.agentName, 'Himalayas');
  const offlineAlt = withOffline.subtasks[0].alternatives.find((alt) => alt.agentId === 'custom-jobs-mcp');
  assert.equal(offlineAlt?.rationaleSignals.overrideBoost ?? 0, 0);

  // Cross-domain override hint must not boost an agent outside the subtask domain.
  const crossDomain = buildPlan('Monitor news about AI', agents, 'medium', [
    { prompt: 'Monitor news about AI', assignedAgentId: 'custom-jobs-mcp' },
  ]);
  assert.equal(crossDomain.subtasks[0].assignment.agentName, 'RSS News');
  assert.equal(crossDomain.subtasks[0].assignment.rationaleSignals.overrideBoost, 0);
});
