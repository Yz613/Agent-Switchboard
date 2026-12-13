import assert from 'node:assert/strict';
import test from 'node:test';
import { ONE_CLICK_CONNECTORS } from './agentConnectors';
import { routeTaskLocally } from './capabilityScoring';
import { EXAMPLE_ROUTING_PROMPTS, STARTER_AGENTS } from './starterAgents';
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

function buildFull17AgentRoster() {
  const starter = STARTER_AGENTS.map((agent) => ({
    id: agent.slugId,
    name: agent.name,
    tagline: agent.tagline,
    description: agent.description,
    capabilities: agent.capabilities,
    connectionType: agent.connectionType,
    endpointUrl: agent.endpointUrl,
    availability: agent.availability,
    maxConcurrentTasks: agent.maxConcurrentTasks,
  }));

  const starterNames = new Set(starter.map((agent) => agent.name.toLowerCase()));
  const connectors = ONE_CLICK_CONNECTORS
    .filter((preset) => !starterNames.has(preset.agent.name.toLowerCase()))
    .map((preset) => ({
      id: preset.id,
      name: preset.agent.name,
      tagline: preset.agent.tagline,
      description: preset.agent.description,
      capabilities: preset.agent.capabilities,
      connectionType: preset.agent.connectionType,
      endpointUrl: preset.agent.endpointUrl,
      availability: preset.agent.availability,
      maxConcurrentTasks: preset.agent.maxConcurrentTasks,
    }));

  const customWebhook = {
    id: 'outage-webhook',
    name: 'Outage Alert Webhook',
    tagline: 'Dispatches urgent outage alerts and on-call notifications via HTTPS webhook',
    description: 'Sends structured outage alert payloads to PagerDuty and Slack webhook endpoints for immediate on-call escalation.',
    capabilities: ['Outage Alerts', 'Webhook Dispatch', 'On-Call Notifications', 'PagerDuty Escalation'],
    connectionType: 'webhook' as const,
    endpointUrl: 'https://hooks.example.com/outage-alerts',
    availability: 'available' as const,
    maxConcurrentTasks: 10,
  };

  return rosterForRouting([...starter, ...connectors, customWebhook]);
}

test('routes at least 11 of 12 benchmark tasks to the highest-fit agent across the 17-agent roster', () => {
  const roster = buildFull17AgentRoster();
  assert.equal(roster.length, 17);

  const cases: Array<{ prompt: string; expectedAgent: string; expectedMode: 'mcp' | 'webhook' | 'local' | 'launch'; priority?: 'medium' | 'high' | 'urgent' }> = [
    { prompt: 'Find me remote senior frontend jobs', expectedAgent: 'Himalayas', expectedMode: 'mcp' },
    { prompt: 'Monitor news headlines about AI chip regulations', expectedAgent: 'RSS News', expectedMode: 'mcp' },
    { prompt: 'Order ergonomic mouse on Amazon under $50', expectedAgent: 'Fo', expectedMode: 'mcp' },
    {
      prompt: 'Urgent triage: checkout webhook failures spiked 18% in the last hour—rank immediate mitigation options and assign owners.',
      expectedAgent: 'Instinct',
      expectedMode: 'local',
      priority: 'urgent',
    },
    {
      prompt: 'Compare our SaaS vendor renewals for Q4 and build a structured cost-reduction checklist for finance review.',
      expectedAgent: 'Ledger',
      expectedMode: 'local',
    },
    {
      prompt: 'Design system architecture and API specs for our automation scripts',
      expectedAgent: 'Forge',
      expectedMode: 'local',
    },
    {
      prompt: 'Review pull request #412 and create a test planning checklist for debugging',
      expectedAgent: 'GitHub Copilot',
      expectedMode: 'launch',
    },
    {
      prompt: 'Prioritize sprint planning issues and build a checkout release checklist',
      expectedAgent: 'Linear',
      expectedMode: 'launch',
    },
    {
      prompt: 'Fact-check competitor pricing with cited research and source discovery',
      expectedAgent: 'Perplexity',
      expectedMode: 'launch',
    },
    {
      prompt: 'Turn meeting summaries into team documentation and operations SOP playbooks',
      expectedAgent: 'Notion AI',
      expectedMode: 'launch',
    },
    {
      prompt: 'Write a long-form strategy memo with nuanced editorial review',
      expectedAgent: 'Claude',
      expectedMode: 'launch',
    },
    {
      prompt: 'Dispatch an urgent outage alert notification to our PagerDuty webhook',
      expectedAgent: 'Outage Alert Webhook',
      expectedMode: 'webhook',
      priority: 'urgent',
    },
  ];

  let hits = 0;
  const misses: string[] = [];
  for (const item of cases) {
    const plan = buildPlan(item.prompt, roster, item.priority ?? 'medium');
    const first = plan.subtasks[0];
    if (first.assignment.agentName === item.expectedAgent && first.assignment.mode === item.expectedMode) {
      hits += 1;
    } else {
      misses.push(
        `"${item.prompt}" -> got ${first.assignment.agentName} (${first.assignment.mode}), expected ${item.expectedAgent} (${item.expectedMode})`,
      );
    }
  }
  assert.ok(hits >= 11, `Expected at least 11/12 matches, got ${hits}/12:\n${misses.join('\n')}`);
});

test('starter example prompts for checkout triage and Q4 vendor audit route to Instinct and Ledger', () => {
  const starterRoster = rosterForRouting(
    STARTER_AGENTS.map((agent) => ({
      id: agent.slugId,
      name: agent.name,
      tagline: agent.tagline,
      description: agent.description,
      capabilities: agent.capabilities,
      connectionType: agent.connectionType,
      endpointUrl: agent.endpointUrl,
      availability: agent.availability,
      maxConcurrentTasks: agent.maxConcurrentTasks,
    })),
  );

  const triageExample = EXAMPLE_ROUTING_PROMPTS.find((item) => item.label === 'Escalate checkout outage')!;
  const triagePlan = buildPlan(triageExample.prompt, starterRoster, triageExample.priority);
  assert.equal(triagePlan.subtasks[0].kind, 'general');
  assert.equal(triagePlan.subtasks[0].requiresApproval, false);
  assert.equal(triagePlan.subtasks[0].assignment.agentName, 'Instinct');
  assert.equal(triagePlan.subtasks[0].assignment.mode, 'local');

  const auditExample = EXAMPLE_ROUTING_PROMPTS.find((item) => item.label === 'Q4 vendor spend audit')!;
  const auditPlan = buildPlan(auditExample.prompt, starterRoster, auditExample.priority);
  for (const subtask of auditPlan.subtasks) {
    assert.equal(subtask.assignment.agentName, 'Ledger');
    assert.equal(subtask.assignment.mode, 'local');
  }
});

test('disambiguates technical checkout mentions from shopping purchases', () => {
  const roster = buildFull17AgentRoster();
  const technical = buildPlan('Investigate checkout webhook failures and update the checkout release checklist', roster);
  for (const subtask of technical.subtasks) {
    assert.notEqual(subtask.kind, 'purchase');
    assert.equal(subtask.requiresApproval, false);
  }

  const shopping = buildPlan('Proceed to checkout my cart under $40', roster);
  assert.equal(shopping.subtasks[0].kind, 'purchase');
  assert.equal(shopping.subtasks[0].requiresApproval, true);
});

test('rosterForRouting does not silently inject unconnected catalog agents', () => {
  const instinct = STARTER_AGENTS.find((agent) => agent.slugId === 'instinct')!;
  const roster = rosterForRouting([
    {
      id: instinct.slugId,
      name: instinct.name,
      tagline: instinct.tagline,
      description: instinct.description,
      capabilities: instinct.capabilities,
      connectionType: instinct.connectionType,
      endpointUrl: instinct.endpointUrl,
      availability: instinct.availability,
      maxConcurrentTasks: instinct.maxConcurrentTasks,
    },
  ]);
  assert.equal(roster.length, 1);
  assert.equal(roster[0].name, 'Instinct');
  assert.equal(rosterForRouting([]).length, 0);
});

test('settleSubtask queues webhook and local subtasks for execution', () => {
  const roster = buildFull17AgentRoster();

  const webhookPlan = buildPlan('Dispatch an urgent outage alert notification to our PagerDuty webhook', roster, 'urgent');
  assert.equal(webhookPlan.subtasks[0].assignment.mode, 'webhook');
  const webhookBatch = createBatch(webhookPlan);
  assert.equal(webhookBatch.subtasks[0].status, 'queued');
  assert.equal(webhookBatch.subtasks[0].blockKind, null);
  assert.match(webhookBatch.subtasks[0].lastStep, /webhook/i);

  const localPlan = buildPlan('Compare our SaaS vendor renewals for Q4 and build a structured cost-reduction checklist for finance review.', roster, 'medium');
  assert.equal(localPlan.subtasks[0].assignment.mode, 'local');
  const localBatch = createBatch(localPlan);
  assert.equal(localBatch.subtasks[0].status, 'queued');
  assert.equal(localBatch.subtasks[0].blockKind, null);
  assert.match(localBatch.subtasks[0].lastStep, /local/i);
});

test('marks capability gaps as unassigned with connector recommendations instead of falling back to Grokbot', () => {
  const limitedRoster = rosterForRouting(
    STARTER_AGENTS.filter((agent) => agent.slugId === 'grokbot' || agent.slugId === 'muse').map((agent) => ({
      id: agent.slugId,
      name: agent.name,
      tagline: agent.tagline,
      description: agent.description,
      capabilities: agent.capabilities,
      connectionType: agent.connectionType,
      endpointUrl: agent.endpointUrl,
      availability: agent.availability,
      maxConcurrentTasks: agent.maxConcurrentTasks,
    })),
  );

  const codeGap = buildPlan('Review pull request #99 and debug failing unit tests', limitedRoster);
  assert.equal(codeGap.subtasks[0].assignment.mode, 'unassigned');
  assert.notEqual(codeGap.subtasks[0].assignment.agentName, 'Grokbot');
  assert.match(codeGap.subtasks[0].assignment.rationale, /capability gap/i);
  assert.ok(
    codeGap.subtasks[0].assignment.recommendedConnectors?.some((connector) => connector.name === 'GitHub Copilot'),
    'Expected GitHub Copilot to be recommended for PR review gap',
  );

  const batch = createBatch(codeGap);
  assert.equal(batch.subtasks[0].status, 'blocked');
  assert.equal(batch.subtasks[0].blockKind, 'no_executor');

  const obscureGap = buildPlan('Sculpt a ceramic bonsai pot on a pottery wheel', limitedRoster);
  assert.equal(obscureGap.subtasks[0].assignment.mode, 'unassigned');
  assert.notEqual(obscureGap.subtasks[0].assignment.agentName, 'Grokbot');
  assert.equal(obscureGap.subtasks[0].assignment.recommendedConnectors?.length, 0);
});

test('applies workload and overrideHints consistently across client buildPlan and server routeTaskLocally', () => {
  const baseAgents = [
    {
      id: 'ops-alpha',
      name: 'Ops Alpha',
      tagline: 'Operations workflow and SOP checklist specialist',
      description: 'Maintains operations SOP checklists and workflow playbooks.',
      capabilities: ['Operations SOPs', 'Workflow Checklists'],
      connectionType: 'none' as const,
      endpointUrl: '',
      availability: 'available' as const,
      maxConcurrentTasks: 4,
    },
    {
      id: 'ops-beta',
      name: 'Ops Beta',
      tagline: 'Operations workflow and SOP checklist specialist',
      description: 'Maintains operations SOP checklists and workflow playbooks.',
      capabilities: ['Operations SOPs', 'Workflow Checklists'],
      connectionType: 'none' as const,
      endpointUrl: '',
      availability: 'available' as const,
      maxConcurrentTasks: 4,
    },
  ];

  const prompt = 'Update our operations SOP workflow checklist';
  const busyCounts = { 'ops-alpha': 4, 'ops-beta': 0 };
  const clientRoster = rosterForRouting(baseAgents, busyCounts);
  const clientPlan = buildPlan(prompt, clientRoster, 'high');
  const serverRec = routeTaskLocally(
    prompt,
    'high',
    baseAgents.map((agent) => ({ ...agent, activeTaskCount: busyCounts[agent.id as keyof typeof busyCounts] })),
  );
  assert.equal(clientPlan.subtasks[0].assignment.agentId, 'ops-beta');
  assert.equal(serverRec.primaryAgentId, 'ops-beta');

  const overrideHints = [
    { prompt: 'Update operations SOP workflow checklist for onboarding', assignedAgentId: 'ops-alpha' },
  ];
  const equalRoster = rosterForRouting(baseAgents, { 'ops-alpha': 0, 'ops-beta': 0 });
  const hintedClientPlan = buildPlan(prompt, equalRoster, 'medium', { overrideHints });
  const hintedServerRec = routeTaskLocally(
    prompt,
    'medium',
    baseAgents.map((agent) => ({ ...agent, activeTaskCount: 0 })),
    overrideHints,
  );
  assert.equal(hintedClientPlan.subtasks[0].assignment.agentId, 'ops-alpha');
  assert.equal(hintedServerRec.primaryAgentId, 'ops-alpha');
});

