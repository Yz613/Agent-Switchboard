import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PromptBoard } from '../components/PromptBoard';
import { ONE_CLICK_CONNECTORS, recommendPresetsForSubtask } from './agentConnectors';
import { routeTaskLocally } from './capabilityScoring';
import { EXAMPLE_ROUTING_PROMPTS, STARTER_AGENTS } from './starterAgents';
import { callMcpTool, discoverMcpTools } from './mcpProxy';
import { isNonPublicIp, parsePublicHttpsUrl, redactSecrets } from './publicUrl';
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
  sanitizeHttpsUrl,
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
  assert.equal(subtask.assignment.mode, 'capability_gap');
  assert.equal(subtask.assignment.launchUrl, null);
  assert.match(subtask.assignment.rationale, /No connected MCP executor/);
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

test('routes all built-in example prompts without false approvals or bogus splits', () => {
  const agents = catalogAgents();
  const byLabel = Object.fromEntries(EXAMPLE_ROUTING_PROMPTS.map((entry) => [entry.label, entry]));

  const multi = buildPlan(byLabel['Job, news, and an order'].prompt, agents, 'high');
  assert.equal(multi.subtasks.length, 3);
  assert.deepEqual(multi.subtasks.map((subtask) => subtask.kind), ['jobs', 'news', 'purchase']);
  assert.equal(multi.needsConfirm, true);

  const letter = buildPlan(byLabel['Draft a cover letter'].prompt, agents, 'medium');
  assert.equal(letter.subtasks.length, 1);
  assert.equal(letter.subtasks[0].kind, 'writing');
  assert.equal(letter.needsConfirm, false);

  const outage = buildPlan(byLabel['Escalate checkout outage'].prompt, agents, 'urgent');
  assert.equal(outage.subtasks.length, 1);
  assert.equal(outage.subtasks[0].kind, 'general');
  assert.equal(outage.subtasks[0].requiresApproval, false);
  assert.equal(outage.subtasks[0].approvalReason, null);
  assert.equal(outage.needsConfirm, false);
  assert.equal(outage.subtasks[0].instruction, byLabel['Escalate checkout outage'].prompt);

  const audit = buildPlan(byLabel['Q4 vendor spend audit'].prompt, agents, 'medium');
  assert.equal(audit.subtasks.length, 1);
  assert.equal(audit.subtasks[0].kind, 'general');
  assert.equal(audit.subtasks[0].requiresApproval, false);
  assert.equal(audit.needsConfirm, false);
  assert.equal(audit.subtasks[0].instruction, byLabel['Q4 vendor spend audit'].prompt);
});

test('does not trigger spend or contact approvals for non-transactional keyword collisions', () => {
  const agents = catalogAgents();
  const nonTransactionalPrompts = [
    'Sort these metrics in ascending order',
    'In order to reduce latency, explain connection pooling',
    'Investigate checkout webhook failures and latency spikes',
    'Give me a book summary of Designing Data-Intensive Applications',
    'Debug why the API call to Stripe returned 500',
    'Inspect the call stack for the parser crash',
    'Convert this markdown document to plain text',
    'Review the login error message for clarity',
  ];

  for (const prompt of nonTransactionalPrompts) {
    const plan = buildPlan(prompt, agents);
    assert.equal(plan.subtasks.length, 1, `Expected 1 subtask for: ${prompt}`);
    assert.notEqual(plan.subtasks[0].kind, 'purchase', `Unexpected purchase kind for: ${prompt}`);
    assert.notEqual(plan.subtasks[0].kind, 'message', `Unexpected message kind for: ${prompt}`);
    assert.equal(plan.subtasks[0].requiresApproval, false, `Unexpected approval for: ${prompt}`);
    assert.equal(plan.needsConfirm, false, `Unexpected confirm gate for: ${prompt}`);
  }
});

test('still triggers purchase and message approvals for genuine transactional verbs', () => {
  const agents = catalogAgents();

  const bookOrder = buildPlan('Order a book on Amazon', agents);
  assert.equal(bookOrder.subtasks.length, 1);
  assert.equal(bookOrder.subtasks[0].kind, 'purchase');
  assert.equal(bookOrder.subtasks[0].approvalReason, 'spend');
  assert.equal(bookOrder.needsConfirm, true);

  const travel = buildPlan('Book a flight and call the hotel', agents);
  assert.equal(travel.subtasks.length, 2);
  assert.deepEqual(travel.subtasks.map((subtask) => subtask.kind), ['message', 'message']);
  assert.deepEqual(travel.subtasks.map((subtask) => subtask.approvalReason), ['contact', 'contact']);
  assert.equal(travel.needsConfirm, true);

  const textMsg = buildPlan('Text Alex that I am running 10 minutes late', agents);
  assert.equal(textMsg.subtasks.length, 1);
  assert.equal(textMsg.subtasks[0].kind, 'message');
  assert.equal(textMsg.subtasks[0].approvalReason, 'message');
  assert.equal(textMsg.needsConfirm, true);

  const cartCheckout = buildPlan('Checkout my cart on Target', agents);
  assert.equal(cartCheckout.subtasks.length, 1);
  assert.equal(cartCheckout.subtasks[0].kind, 'purchase');
  assert.equal(cartCheckout.subtasks[0].approvalReason, 'spend');
  assert.equal(cartCheckout.needsConfirm, true);
});

test('keeps comma-separated item lists and adjacent general and-clauses unified with original punctuation', () => {
  const agents = catalogAgents();

  const cloudList = buildPlan('Compare AWS, GCP, and Azure pricing', agents);
  assert.equal(cloudList.subtasks.length, 1);
  assert.equal(cloudList.subtasks[0].instruction, 'Compare AWS, GCP, and Azure pricing');
  assert.equal(cloudList.subtasks[0].kind, 'general');

  const fruitOrder = buildPlan('Order apples, oranges, and bananas on Amazon', agents);
  assert.equal(fruitOrder.subtasks.length, 1);
  assert.equal(fruitOrder.subtasks[0].instruction, 'Order apples, oranges, and bananas on Amazon');
  assert.equal(fruitOrder.subtasks[0].kind, 'purchase');
  assert.equal(fruitOrder.needsConfirm, true);

  const formatList = buildPlan('Compare markdown, HTML, and text files', agents);
  assert.equal(formatList.subtasks.length, 1);
  assert.equal(formatList.subtasks[0].instruction, 'Compare markdown, HTML, and text files');
  assert.equal(formatList.subtasks[0].kind, 'general');
  assert.equal(formatList.needsConfirm, false);

  const generalAnd = buildPlan('Check server logs and check error rates', agents);
  assert.equal(generalAnd.subtasks.length, 1);
  assert.equal(generalAnd.subtasks[0].instruction, 'Check server logs and check error rates');
  assert.equal(generalAnd.subtasks[0].kind, 'general');
});

test('keeps multi-line, semicolon-delimited, and then-chained general tasks separate', () => {
  const agents = catalogAgents();

  const multiLine = buildPlan('Vendor audit\nSecurity review', agents);
  assert.equal(multiLine.subtasks.length, 2);
  assert.deepEqual(multiLine.subtasks.map((subtask) => subtask.instruction), ['Vendor audit', 'Security review']);
  assert.deepEqual(multiLine.subtasks.map((subtask) => subtask.kind), ['general', 'general']);

  const semicolons = buildPlan('Compare vendor pricing; review security posture', agents);
  assert.equal(semicolons.subtasks.length, 2);
  assert.deepEqual(semicolons.subtasks.map((subtask) => subtask.instruction), [
    'Compare vendor pricing',
    'review security posture',
  ]);
  assert.deepEqual(semicolons.subtasks.map((subtask) => subtask.kind), ['general', 'general']);

  const thenChained = buildPlan('Audit Q4 SaaS renewals then review security posture', agents);
  assert.equal(thenChained.subtasks.length, 2);
  assert.deepEqual(thenChained.subtasks.map((subtask) => subtask.kind), ['general', 'general']);
  assert.equal(thenChained.subtasks[0].dependsOnPrevious, false);
  assert.equal(thenChained.subtasks[1].dependsOnPrevious, true);
});

test('skips offline agents for writing and general tasks and excludes offline and selected agents from alternatives', () => {
  const writingRoster = catalogAgents().map((agent) =>
    agent.name === 'Muse' ? { ...agent, availability: 'offline' as const } : agent,
  );
  const writingPlan = buildPlan('Draft me a cover letter for a staff product role.', writingRoster);
  assert.equal(writingPlan.subtasks[0].assignment.agentName, 'No connected agent');
  assert.equal(writingPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(writingPlan.subtasks[0].alternatives.some((alt) => alt.agentName === 'Muse'), false);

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
  assert.equal(writingPlan.subtasks[0].assignment.mode, 'capability_gap');
  assert.equal(writingPlan.subtasks[0].assignment.agentId, '');
  assert.equal(writingPlan.subtasks[0].assignment.launchUrl, null);
  assert.deepEqual(writingPlan.subtasks[0].alternatives, []);

  const jobsPlan = buildPlan('Find me a new job', allOffline);
  assert.equal(jobsPlan.subtasks[0].assignment.mode, 'capability_gap');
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

test('sanitizeHttpsUrl allows only valid https URLs', () => {
  assert.equal(sanitizeHttpsUrl('  https://news.example/safe  '), 'https://news.example/safe');
  assert.equal(sanitizeHttpsUrl('http://news.example/insecure'), undefined);
  assert.equal(sanitizeHttpsUrl('javascript:alert(1)'), undefined);
  assert.equal(sanitizeHttpsUrl('data:text/plain,canary'), undefined);
  assert.equal(sanitizeHttpsUrl('file:///etc/passwd'), undefined);
  assert.equal(sanitizeHttpsUrl('custom-scheme:canary'), undefined);
  assert.equal(sanitizeHttpsUrl('not a url'), undefined);
  assert.equal(sanitizeHttpsUrl(''), undefined);
  assert.equal(sanitizeHttpsUrl(null), undefined);
});

test('extractFeedItems and applyMonitorItems allowlist https URLs and drop title-less rejected items', () => {
  const mcpToolJson = JSON.stringify([
    { id: 'item-1', title: 'Canary custom scheme', url: 'custom-scheme:canary' },
    { id: 'item-2', title: 'Canary data scheme', link: 'data:text/plain,canary' },
    { id: 'item-3', title: 'Valid HTTPS item', url: 'https://news.example/safe' },
    { title: 'File scheme item', url: 'file:///etc/passwd' },
    { title: 'HTTP scheme item', link: 'http://news.example/http-only' },
    { title: 'JavaScript scheme item', url: 'javascript:alert(1)' },
    { url: 'javascript:alert(2)' },
    { link: 'custom-scheme:no-title' },
  ]);

  const items = extractFeedItems(mcpToolJson);
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((item) => ({ title: item.title, url: item.url })),
    [
      { title: 'Canary custom scheme', url: undefined },
      { title: 'Canary data scheme', url: undefined },
      { title: 'Valid HTTPS item', url: 'https://news.example/safe' },
      { title: 'File scheme item', url: undefined },
      { title: 'HTTP scheme item', url: undefined },
      { title: 'JavaScript scheme item', url: undefined },
    ],
  );
  // Entries without an explicit id and with a rejected url fall back to stableId(title)
  assert.match(items[3].id, /^h[0-9a-f]+$/);
  assert.match(items[4].id, /^h[0-9a-f]+$/);
  assert.match(items[5].id, /^h[0-9a-f]+$/);

  const plan = buildPlan('Monitor news about X', catalogAgents());
  const batch = createBatch(plan);
  const updated = applyMonitorItems(batch.subtasks[0], items, 1_700_000_001_000);
  assert.deepEqual(updated.resultLinks, ['https://news.example/safe']);
  assert.doesNotMatch(updated.resultText, /custom-scheme:|data:|file:|http:\/\/|javascript:/);

  // A JSON array containing only title-less rejected URLs drops all entries instead of rendering raw JSON
  const onlyRejected = extractFeedItems(JSON.stringify([{ url: 'javascript:alert(1)' }, { link: 'data:text/plain,x' }]));
  assert.deepEqual(onlyRejected, []);
});

test('PromptBoard only renders https links in resultLinks anchors', () => {
  const plan = buildPlan('Monitor news about X', catalogAgents());
  const batch = createBatch(plan);
  const subtask = {
    ...batch.subtasks[0],
    resultText: 'Results received',
    resultLinks: [
      'custom-scheme:canary',
      'data:text/plain,canary',
      'file:///etc/passwd',
      'http://news.example/insecure',
      'javascript:alert(1)',
      'https://news.example/safe',
    ],
  };

  const noop = () => {};
  const html = renderToStaticMarkup(
    createElement(PromptBoard, {
      batches: [{ ...batch, subtasks: [subtask] }],
      tokenEpoch: 0,
      onApprove: noop,
      onReconfirm: noop,
      onOpenLaunch: noop,
      onRetry: noop,
      onContinue: noop,
      onDiscover: noop,
      onCheckNow: noop,
      onInterval: noop,
      onDismiss: noop,
      hasToken: () => false,
      onSaveToken: noop,
      onRemoveToken: noop,
    }),
  );

  assert.match(html, /href="https:\/\/news\.example\/safe"/);
  assert.doesNotMatch(html, /href="custom-scheme:/);
  assert.doesNotMatch(html, /href="data:/);
  assert.doesNotMatch(html, /href="file:/);
  assert.doesNotMatch(html, /href="http:/);
  assert.doesNotMatch(html, /href="javascript:/);
});

test('redactSecrets supports configurable maxLength and empty/undefined secrets', () => {
  const longText = `${'a'.repeat(500)} secret-123 Bearer auth-456`;
  assert.equal(redactSecrets(longText, 'secret-123').length, 400);

  const fullRedacted = redactSecrets(longText, 'secret-123', 12000);
  assert.ok(fullRedacted.length > 500);
  assert.equal(fullRedacted.includes('secret-123'), false);
  assert.equal(fullRedacted.includes('auth-456'), false);
  assert.match(fullRedacted, /\[token\] Bearer \[token\]$/);

  assert.equal(redactSecrets('Header Bearer leaked-val failed', undefined), 'Header Bearer [token] failed');
  assert.equal(redactSecrets('Header bearer leaked-val failed', ''), 'Header Bearer [token] failed');
});

test('discoverMcpTools redacts echoed raw bearer tokens in JSON-RPC errors', async () => {
  const CANARY_TOKEN = 'canary-mcp-token-marker-9f8e7d';

  const initErrorRes = await discoverMcpTools({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: `Rejected credential ${CANARY_TOKEN} for session` },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(initErrorRes.ok, false);
  if (!initErrorRes.ok) {
    assert.equal(initErrorRes.error.includes(CANARY_TOKEN), false);
    assert.match(initErrorRes.error, /Rejected credential \[token\] for session/);
  }

  const listErrorRes = await discoverMcpTools({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            error: `Unauthorized token ${CANARY_TOKEN}`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(listErrorRes.ok, false);
  if (!listErrorRes.ok) {
    assert.equal(listErrorRes.error.includes(CANARY_TOKEN), false);
    assert.match(listErrorRes.error, /Unauthorized token \[token\]/);
  }
});

test('callMcpTool redacts echoed raw bearer tokens in JSON-RPC errors and tool outputs without truncating over 400 chars', async () => {
  const CANARY_TOKEN = 'canary-mcp-token-marker-9f8e7d';

  const initErrorRes = await callMcpTool({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: `Init rejected ${CANARY_TOKEN}` },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(initErrorRes.ok, false);
  if (!initErrorRes.ok) {
    assert.equal(initErrorRes.error.includes(CANARY_TOKEN), false);
    assert.match(initErrorRes.error, /Init rejected \[token\]/);
  }

  const rpcErrorRes = await callMcpTool({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            error: { code: -32001, message: `Tool call failed for ${CANARY_TOKEN}` },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(rpcErrorRes.ok, false);
  if (!rpcErrorRes.ok) {
    assert.equal(rpcErrorRes.error.includes(CANARY_TOKEN), false);
    assert.match(rpcErrorRes.error, /Tool call failed for \[token\]/);
  }

  const toolErrorRes = await callMcpTool({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Upstream rejected ${CANARY_TOKEN} at https://mcp.example.com/debug?t=${CANARY_TOKEN}` }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(toolErrorRes.ok, true);
  if (toolErrorRes.ok) {
    assert.equal(toolErrorRes.isError, true);
    assert.equal(toolErrorRes.text.includes(CANARY_TOKEN), false);
    assert.match(toolErrorRes.text, /Upstream rejected \[token\]/);
    assert.equal(toolErrorRes.links.some((link) => link.includes(CANARY_TOKEN)), false);
  }

  const padding = 'x'.repeat(550);
  const longOutputRes = await callMcpTool({
    endpointUrl: 'https://mcp.example.com/rpc',
    token: CANARY_TOKEN,
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { method?: string };
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            result: {
              content: [{ type: 'text', text: `${padding} echoed=${CANARY_TOKEN} https://jobs.example.com/role?auth=${CANARY_TOKEN}` }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(longOutputRes.ok, true);
  if (longOutputRes.ok) {
    assert.equal(longOutputRes.isError, false);
    assert.ok(longOutputRes.text.length > 550);
    assert.equal(longOutputRes.text.includes(CANARY_TOKEN), false);
    assert.match(longOutputRes.text, /echoed=\[token\]/);
    assert.equal(longOutputRes.links.some((link) => link.includes(CANARY_TOKEN)), false);
  }
});

test('parsePublicHttpsUrl blocks IPv6 private/mapped ranges, non-public IPv4, and trailing-dot FQDNs', () => {
  const blockedUrls = [
    'https://[::ffff:127.0.0.1]/mcp',
    'https://[::ffff:7f00:1]/mcp',
    'https://[::ffff:169.254.169.254]/mcp',
    'https://[::]/mcp',
    'https://[::1]/mcp',
    'https://[fc00::1]/mcp',
    'https://[fd12:3456:789a::1]/mcp',
    'https://[fe80::1]/mcp',
    'https://[ff02::1]/mcp',
    'https://localhost./mcp',
    'https://localhost../mcp',
    'https://sub.localhost./mcp',
    'https://service.internal./mcp',
    'https://printer.local./mcp',
    'https://0.0.0.1/mcp',
    'https://10.0.0.1/mcp',
    'https://100.64.0.1/mcp',
    'https://127.0.0.1/mcp',
    'https://169.254.169.254/mcp',
    'https://172.16.0.1/mcp',
    'https://192.168.1.1/mcp',
    'https://224.0.0.1/mcp',
    'https://240.0.0.1/mcp',
  ];

  for (const url of blockedUrls) {
    const res = parsePublicHttpsUrl(url);
    assert.equal(res.ok, false, `expected ${url} to be blocked`);
    if (!res.ok) {
      assert.match(res.error, /Private network and localhost/);
    }
  }

  assert.equal(isNonPublicIp('::ffff:127.0.0.1'), true);
  assert.equal(isNonPublicIp('::ffff:7f00:1'), true);
  assert.equal(isNonPublicIp('fe80::1%eth0'), true);
  assert.equal(isNonPublicIp('93.184.216.34'), false);
  assert.equal(isNonPublicIp('2606:2800:220:1:248:1893:25c8:1946'), false);
  assert.equal(isNonPublicIp('::ffff:93.184.216.34'), false);

  const allowedUrls = [
    'https://mcp.example.com/mcp',
    'https://93.184.216.34/mcp',
    'https://[2606:2800:220:1:248:1893:25c8:1946]/mcp',
    'https://[::ffff:93.184.216.34]/mcp',
  ];
  for (const url of allowedUrls) {
    const res = parsePublicHttpsUrl(url);
    assert.equal(res.ok, true, `expected ${url} to be allowed`);
  }
});

test('discoverMcpTools and callMcpTool reject hostnames resolving to private or mixed-stack IPs', async () => {
  const privateCases = [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '::1', family: 6 }],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: 'fc00::1', family: 6 }],
    [{ address: 'fe80::1', family: 6 }],
    [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ],
    [
      { address: '93.184.216.34', family: 4 },
      { address: 'fd00::1', family: 6 },
    ],
  ];

  for (const addresses of privateCases) {
    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const discovered = await discoverMcpTools({
      endpointUrl: 'https://rebind.example.com/mcp',
      lookupImpl: async () => addresses,
      fetchImpl: mockFetch,
    });
    assert.equal(discovered.ok, false, `expected discovery to reject ${JSON.stringify(addresses)}`);
    if (!discovered.ok) {
      assert.match(discovered.error, /Private network and localhost/);
    }
    assert.equal(fetchCalled, false, 'fetchImpl must not be called when DNS resolves to private IP');

    const called = await callMcpTool({
      endpointUrl: 'https://rebind.example.com/mcp',
      toolName: 'search_news',
      arguments: {},
      lookupImpl: async () => addresses,
      fetchImpl: mockFetch,
    });
    assert.equal(called.ok, false, `expected callMcpTool to reject ${JSON.stringify(addresses)}`);
    if (!called.ok) {
      assert.match(called.error, /Private network and localhost/);
    }
    assert.equal(fetchCalled, false, 'fetchImpl must not be called for callMcpTool on private DNS');
  }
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
