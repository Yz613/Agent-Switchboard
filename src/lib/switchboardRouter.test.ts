import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents';
import { discoverMcpTools } from './mcpProxy';
import { parsePublicHttpsUrl, redactSecrets } from './publicUrl';
import {
  applyMonitorItems,
  attemptSpendApproval,
  createBatch,
  filterPlanToCoveredSubtasks,
  guardMcpSubtaskForRoster,
  reconfirmSpend,
  resettleBatch,
  settleSubtask,
} from './promptRuns';
import { ONE_CLICK_CONNECTORS, recommendPresetsForSubtask } from './agentConnectors';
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

test('does not fall back to an unrelated launch link when no domain-matching executor exists', () => {
  const muse = catalogAgents().filter((agent) => agent.name === 'Muse');
  const plan = buildPlan('Find me a new job', muse);
  const subtask = plan.subtasks[0];
  assert.equal(subtask.assignment.mode, 'capability_gap');
  assert.equal(subtask.assignment.agentId, '');
  assert.equal(subtask.assignment.launchUrl, null);
  assert.match(subtask.assignment.rationale, /No connected MCP executor covers Jobs/i);
  assert.equal(plan.needsConfirm, true);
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

test('rosterForRouting does not silently append unconnected catalog agents', () => {
  assert.deepEqual(rosterForRouting([]), []);
  const single = rosterForRouting([
    {
      id: 'fs-fo-1',
      name: 'Fo',
      description: '',
      capabilities: ['Purchases'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.api.wajo.ai/fo',
      availability: 'available',
    },
  ]);
  assert.equal(single.length, 1);
  assert.equal(single[0].id, 'fs-fo-1');
  assert.deepEqual(single[0].domains, ['purchase', 'errand']);
});

test('buildPlan with an empty roster flags all 6 subtask kinds as capability gaps with ranked recommendations', () => {
  const cases: Array<{ prompt: string; kind: string; topPresetId: string; expectedProtocol: 'MCP' | 'Launch link' }> = [
    { prompt: 'Find remote frontend jobs', kind: 'jobs', topPresetId: 'himalayas', expectedProtocol: 'MCP' },
    { prompt: 'Monitor news about AI agents', kind: 'news', topPresetId: 'rss-news', expectedProtocol: 'MCP' },
    { prompt: 'Order AA batteries on Amazon under $20', kind: 'purchase', topPresetId: 'fo', expectedProtocol: 'MCP' },
    { prompt: 'Email Alex about tomorrow', kind: 'message', topPresetId: 'fo', expectedProtocol: 'MCP' },
    { prompt: 'Draft a cover letter for a staff role', kind: 'writing', topPresetId: 'muse', expectedProtocol: 'Launch link' },
    { prompt: 'Compare React and Svelte tradeoffs', kind: 'general', topPresetId: 'grok', expectedProtocol: 'Launch link' },
  ];

  const validPresetIds = new Set(ONE_CLICK_CONNECTORS.map((preset) => preset.id));

  for (const item of cases) {
    const plan = buildPlan(item.prompt, []);
    assert.equal(plan.needsConfirm, true, item.kind);
    assert.ok(plan.confirmReasons.some((reason) => /capability gap/i.test(reason)), item.kind);
    assert.equal(plan.subtasks.length, 1, item.kind);
    const subtask = plan.subtasks[0];
    assert.equal(subtask.kind, item.kind);
    assert.equal(subtask.assignment.mode, 'capability_gap', item.kind);
    assert.equal(subtask.assignment.agentId, '', item.kind);
    assert.equal(subtask.assignment.launchUrl, null, item.kind);
    assert.ok(subtask.recommendations.length >= 1 && subtask.recommendations.length <= 3, item.kind);
    assert.equal(subtask.recommendations[0].preset.id, item.topPresetId, item.kind);
    assert.equal(subtask.recommendations[0].protocolLabel, item.expectedProtocol, item.kind);
    for (const rec of subtask.recommendations) {
      assert.ok(validPresetIds.has(rec.preset.id));
    }
  }
});

test('buildPlan with a jobs-only web_launch agent flags writing and general prompts as capability gaps with null launchUrl', () => {
  const jobsOnlyRoster = rosterForRouting([
    {
      id: 'fs-jobs-launch',
      name: 'Jobs Board',
      description: 'Search remote job openings.',
      capabilities: ['Job Search'],
      connectionType: 'web_launch',
      endpointUrl: 'https://jobs.example.com/?q={{prompt}}',
      availability: 'available',
    },
  ]);

  const writingPlan = buildPlan('Draft a cover letter', jobsOnlyRoster);
  assert.equal(writingPlan.needsConfirm, true);
  assert.equal(writingPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(writingPlan.subtasks[0].assignment.agentId, '');
  assert.equal(writingPlan.subtasks[0].assignment.launchUrl, null);
  assert.ok(writingPlan.subtasks[0].recommendations.length > 0);

  const generalPlan = buildPlan('Brainstorm product names', jobsOnlyRoster);
  assert.equal(generalPlan.needsConfirm, true);
  assert.equal(generalPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(generalPlan.subtasks[0].assignment.agentId, '');
  assert.equal(generalPlan.subtasks[0].assignment.launchUrl, null);
  assert.ok(generalPlan.subtasks[0].recommendations.length > 0);
});

test('connecting recommended presets re-routes subtasks to Firestore agent IDs and excludes connected presets', () => {
  const prompt = 'Find remote frontend jobs and draft a cover letter';
  const emptyPlan = buildPlan(prompt, []);
  assert.equal(emptyPlan.subtasks.length, 2);
  assert.equal(emptyPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(emptyPlan.subtasks[1].assignment.mode, 'capability_gap');

  const connectedRoster = rosterForRouting([
    {
      id: 'fs-himalayas-123',
      name: 'Himalayas',
      description: ROUTING_GUIDANCE.jobs,
      capabilities: ['Job Search', 'Remote Roles', 'Listing Rank'],
      connectionType: 'mcp',
      endpointUrl: 'https://mcp.himalayas.app/mcp',
      availability: 'available',
    },
    {
      id: 'fs-muse-456',
      name: 'Muse',
      description: ROUTING_GUIDANCE.muse,
      capabilities: ['Drafting', 'Writing', 'Research Summaries', 'Advice'],
      connectionType: 'web_launch',
      endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
      availability: 'available',
    },
  ]);

  const coveredPlan = buildPlan(prompt, connectedRoster);
  assert.equal(coveredPlan.needsConfirm, false);
  assert.equal(coveredPlan.subtasks[0].assignment.mode, 'mcp');
  assert.equal(coveredPlan.subtasks[0].assignment.agentId, 'fs-himalayas-123');
  assert.equal(coveredPlan.subtasks[1].assignment.mode, 'launch');
  assert.equal(coveredPlan.subtasks[1].assignment.agentId, 'fs-muse-456');

  const remainingWritingRecs = recommendPresetsForSubtask('writing', 'draft a cover letter', connectedRoster);
  assert.equal(remainingWritingRecs.some((rec) => rec.preset.id === 'muse'), false);
});

test('filterPlanToCoveredSubtasks keeps only covered subtasks and clears broken dependencies', () => {
  const partialRoster = rosterForRouting([
    {
      id: 'fs-muse-1',
      name: 'Muse',
      description: ROUTING_GUIDANCE.muse,
      capabilities: ['Drafting', 'Writing'],
      connectionType: 'web_launch',
      endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
      availability: 'available',
    },
  ]);

  const mixedPlan = buildPlan('Find remote frontend jobs then draft a cover letter', partialRoster);
  assert.equal(mixedPlan.subtasks.length, 2);
  assert.equal(mixedPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(mixedPlan.subtasks[1].assignment.mode, 'launch');
  assert.equal(mixedPlan.subtasks[1].dependsOnPrevious, true);

  const coveredOnly = filterPlanToCoveredSubtasks(mixedPlan);
  assert.equal(coveredOnly.subtasks.length, 1);
  assert.equal(coveredOnly.subtasks[0].kind, 'writing');
  assert.equal(coveredOnly.subtasks[0].dependsOnPrevious, false);
  assert.equal(coveredOnly.needsConfirm, false);
});

test('roster guard blocks MCP execution when agentId is absent from rosterIds and stays blocked on resettle', () => {
  const plan = buildPlan('Find me a new job', catalogAgents());
  const batch = createBatch(plan, 1, () => true);
  const subtask = batch.subtasks[0];
  assert.equal(subtask.mode, 'mcp');
  assert.equal(subtask.agentId, 'catalog-himalayas');

  const emptyRosterGuard = guardMcpSubtaskForRoster(subtask, new Set());
  assert.equal(emptyRosterGuard.allowed, false);
  if (!emptyRosterGuard.allowed) {
    assert.equal(emptyRosterGuard.blockedSubtask.status, 'blocked');
    assert.equal(emptyRosterGuard.blockedSubtask.blockKind, 'no_executor');
    assert.match(emptyRosterGuard.blockedSubtask.blockedReason || '', /not in your connected roster/i);
    const settled = resettleBatch({ ...batch, subtasks: [emptyRosterGuard.blockedSubtask] }, () => true);
    assert.equal(settled.subtasks[0].status, 'blocked');
    assert.equal(settled.subtasks[0].blockKind, 'no_executor');
  }

  const connectedGuard = guardMcpSubtaskForRoster(subtask, new Set(['catalog-himalayas']));
  assert.equal(connectedGuard.allowed, true);
});
