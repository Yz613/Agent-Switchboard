import assert from 'node:assert/strict';
import test from 'node:test';
import { STARTER_AGENTS } from './starterAgents.ts';
import { callMcpTool, discoverMcpTools } from './mcpProxy.ts';
import { isBlockedHost, parsePublicHttpsUrl, readBoundedText, redactSecrets } from './publicUrl.ts';
import {
  applyMonitorItems,
  attemptSpendApproval,
  createBatch,
  parseMoney,
  reconfirmSpend,
  recoverInterruptedBatch,
  resettleBatch,
  settleSubtask,
} from './promptRuns.ts';
import {
  ROUTING_GUIDANCE,
  buildPlan,
  buildToolArguments,
  catalogAgents,
  decideSpendApproval,
  extractFeedItems,
  pickTool,
  rosterForRouting,
} from './switchboardRouter.ts';
import {
  computeHealthAdjustment,
  cosineSimilarity,
  planPromptWithGeminiHelium,
  routeLocally,
  routeWithGeminiDecision,
} from './routingEngine.ts';
import {
  createSessionToken,
  emailToUid,
  parseCookies,
  resolveAuthenticatedUser,
  resolveGeminiModel,
  signWebhookPayload,
  verifySessionToken,
} from './backendCore.ts';
import { decryptSecret, encryptSecret, maskSecret } from './secretVault.ts';
import { WorkspaceHub } from './workspaceHub.ts';
import worker from '../../worker.ts';

const EXAMPLE = 'Find me a new job, monitor news about X, and order Y on Amazon';

// --- Existing Core Guarantees ---

test('splits the example prompt into three independent subtasks', () => {
  const plan = buildPlan(EXAMPLE, catalogAgents(), 'high');
  assert.equal(plan.subtasks.length, 3);
  assert.deepEqual(plan.subtasks.map((subtask) => subtask.kind), ['jobs', 'news', 'purchase']);
  for (const subtask of plan.subtasks) {
    assert.ok(subtask.title.length > 0);
    assert.ok(subtask.inputs.length > 0);
    assert.ok(subtask.successCondition.length > 0);
    assert.equal(subtask.dependsOnPrevious, false);
    assert.ok(subtask.assignment.score >= 0 && subtask.assignment.score <= 100);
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
  const settled = resettleBatch(
    { id: 'batch', prompt: plan.prompt, priority: 'medium', createdAt: 1, subtasks: [blocked.subtask] },
    () => true,
  );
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

// --- Edge-Case Regression Tests ---

test('prevents false-positive purchase and contact intent classifications', () => {
  const roster = rosterForRouting(
    STARTER_AGENTS.map((a) => ({
      id: a.slugId,
      name: a.name,
      tagline: a.tagline,
      description: a.description,
      capabilities: a.capabilities,
      connectionType: a.connectionType,
      endpointUrl: a.endpointUrl,
      availability: a.availability,
      maxConcurrentTasks: a.maxConcurrentTasks,
    })),
  );

  // Built-in example prompt with "checkout webhook failures" must NOT be classified as a purchase!
  const outage = buildPlan(
    'Urgent triage: checkout webhook failures spiked 18% in the last hour—rank immediate mitigation options and assign owners.',
    roster,
    'urgent',
  );
  assert.equal(outage.subtasks.length, 1);
  assert.notEqual(outage.subtasks[0].kind, 'purchase');
  assert.equal(outage.subtasks[0].requiresApproval, false);
  assert.equal(outage.subtasks[0].assignment.agentName, 'Instinct');

  // "in order to" must NOT trigger purchase
  const memo = buildPlan('Write a memo in order to explain our Q4 strategy', roster);
  assert.equal(memo.subtasks[0].kind, 'writing');
  assert.equal(memo.subtasks[0].requiresApproval, false);

  // "on-call", "API call", "book summary", "summarize this text" must NOT trigger contact/message approval
  const runbook = buildPlan('Review our on-call runbook and API call retry logic', roster);
  assert.notEqual(runbook.subtasks[0].kind, 'message');
  assert.equal(runbook.subtasks[0].requiresApproval, false);

  const book = buildPlan('Summarize the book Designing Data-Intensive Applications', roster);
  assert.equal(book.subtasks[0].kind, 'writing');
  assert.equal(book.subtasks[0].requiresApproval, false);

  const textSummary = buildPlan('Summarize this text into 5 bullet points', roster);
  assert.equal(textSummary.subtasks[0].kind, 'writing');
  assert.equal(textSummary.subtasks[0].requiresApproval, false);

  // "Write a guide on how to buy a house" must stay writing, not purchase
  const guide = buildPlan('Write a guide on how to buy a house', roster);
  assert.equal(guide.subtasks[0].kind, 'writing');
  assert.equal(guide.subtasks[0].requiresApproval, false);
});

test('smart clause splitting preserves comma lists, formatted prices, addresses, and numbered lists', () => {
  const newsList = buildPlan(
    'Monitor news about artificial intelligence, cloud infrastructure, and large language models',
    catalogAgents(),
  );
  assert.equal(newsList.subtasks.length, 1);
  assert.equal(newsList.subtasks[0].kind, 'news');
  assert.equal(newsList.subtasks[0].isMonitor, true);

  const orderWithAddrAndCommaPrice = buildPlan(
    'Order ergonomic chair, deliver to 123 Main St, Austin, TX under $1,200',
    catalogAgents(),
  );
  assert.equal(orderWithAddrAndCommaPrice.subtasks.length, 1);
  assert.equal(orderWithAddrAndCommaPrice.subtasks[0].kind, 'purchase');
  assert.equal(orderWithAddrAndCommaPrice.subtasks[0].cap, 1200);
  const addrInput = orderWithAddrAndCommaPrice.subtasks[0].inputs.find((i) => i.label === 'Delivery address');
  assert.equal(addrInput?.value, '123 Main St, Austin, TX');

  const numbered = buildPlan(
    '1. Find remote React jobs\n2. Monitor AI news\n3. Order USB-C cable under $25',
    catalogAgents(),
  );
  assert.equal(numbered.subtasks.length, 3);
  assert.deepEqual(numbered.subtasks.map((s) => s.kind), ['jobs', 'news', 'purchase']);
  assert.equal(numbered.subtasks[2].cap, 25);

  const seq = buildPlan('Find remote staff roles and then draft a cover letter', catalogAgents());
  assert.equal(seq.subtasks.length, 2);
  assert.equal(seq.subtasks[1].dependsOnPrevious, true);

  // "in Amazon" / "in Q4" must not be misidentified as geographic locations
  const q4 = buildPlan('Compare our SaaS vendor renewals in Q4', catalogAgents());
  assert.equal(q4.subtasks[0].inputs.some((i) => i.label === 'Location'), false);
});

test('rejects negative and zero spend amounts and forwards approved fields + upstream output to MCP tools', () => {
  assert.equal(parseMoney('-50'), null);
  assert.equal(parseMoney('$-25.00'), null);
  assert.equal(parseMoney('0'), null);
  assert.equal(parseMoney('$0.00'), null);
  assert.equal(parseMoney('$1,249.99'), 1249.99);

  const neg = decideSpendApproval({ item: 'Cable', total: -10, address: '1 Main St', cap: 20, confirmedTotal: null });
  assert.equal(neg.ok, false);

  const plan = buildPlan('Order cable on Amazon under $20', catalogAgents());
  const [subtask] = createBatch(plan).subtasks;
  const over = attemptSpendApproval(subtask, {
    item: 'Cable',
    total: '25',
    address: '1 Main St',
    recipient: '',
    message: '',
  });
  assert.equal(over.proceed, false);

  // Reconfirm with updated edited fields (e.g. user changed total to 28 before clicking Confirm)
  const reconfirmed = reconfirmSpend(over.subtask, {
    item: 'Braided USB-C Cable',
    total: '28',
    address: '99 Oak Ave',
    recipient: '',
    message: '',
  });
  assert.equal(reconfirmed.proceed, true);
  assert.equal(reconfirmed.subtask.approval?.item, 'Braided USB-C Cable');
  assert.equal(reconfirmed.subtask.approval?.total, '28');

  const toolArgs = buildToolArguments(
    'Order cable on Amazon',
    'purchase',
    [{ label: 'Item', value: 'cable' }],
    {
      properties: {
        product_name: { type: 'string' },
        delivery_address: { type: 'string' },
        max_price: { type: 'number' },
        notes: { type: 'string' },
      },
      required: ['product_name', 'delivery_address'],
    },
    {
      approvedFields: { item: 'Braided USB-C Cable', total: 28, address: '99 Oak Ave' },
      previousOutput: 'Top pick: Anker 6ft braided cable',
    },
  );
  assert.equal(toolArgs.product_name, 'Braided USB-C Cable');
  assert.equal(toolArgs.delivery_address, '99 Oak Ave');
  assert.equal(toolArgs.max_price, 28);
  assert.match(String(toolArgs.notes), /Anker 6ft/);
});

test('pickTool blocks mutating/apply tools for read-only job searches and respects offline agents & webhooks', () => {
  const chosen = pickTool(
    [
      { name: 'apply_for_job', description: 'Submit job application to employer' },
      { name: 'delete_job', description: 'Delete a job listing' },
      { name: 'list_jobs', description: 'Browse remote job listings' },
    ],
    'jobs',
    'Find remote engineering jobs',
  );
  assert.equal(chosen?.name, 'list_jobs');

  // Offline writing agent must NOT be selected when an online writing/general agent exists
  const agents = catalogAgents().map((a) =>
    a.name === 'Muse' ? { ...a, availability: 'offline' as const } : a,
  );
  const writingPlan = buildPlan('Draft a short announcement', agents);
  assert.notEqual(writingPlan.subtasks[0].assignment.agentName, 'Muse');

  // Webhook specialist agent gets mode: 'webhook' instead of unassigned
  const webhookRoster = rosterForRouting([
    {
      id: 'zap-ops',
      name: 'Ops Webhook Bot',
      tagline: 'Runs incident checklists via webhook',
      description: 'Triggers Zapier operational SOP checklists and compliance audits.',
      capabilities: ['Operations SOPs', 'Compliance Audit', 'Checklist Automation'],
      connectionType: 'webhook',
      endpointUrl: 'https://hooks.zapier.com/hooks/catch/123/abc',
      availability: 'available',
    },
  ]);
  const whPlan = buildPlan('Run our compliance audit checklist SOP', webhookRoster);
  assert.equal(whPlan.subtasks[0].assignment.agentId, 'zap-ops');
  assert.equal(whPlan.subtasks[0].assignment.mode, 'webhook');
});

test('hybrid local router and Gemini Decision 2 router respect workload, overrides, and fallback', async () => {
  const agents = [
    {
      id: 'forge',
      name: 'Forge',
      tagline: 'Engineering specs, code review, and debugging',
      description: 'Handles architecture, pull requests, and API debugging.',
      capabilities: ['Code Review', 'Debugging', 'API Specs'],
      availability: 'available' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 4,
    },
    {
      id: 'ledger',
      name: 'Ledger',
      tagline: 'Finance, budgeting, and vendor renewals',
      description: 'Organizes SaaS renewals, cost audits, and financial models.',
      capabilities: ['Financial Modeling', 'Vendor Evaluation', 'Cost Audit'],
      availability: 'available' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 4,
    },
  ];

  const fin = routeLocally('Compare SaaS vendor renewals and build cost audit checklist', 'medium', agents);
  assert.equal(fin.primaryAgentId, 'ledger');
  assert.ok(fin.matchScore <= 100);

  // Override hints teach the router user preferences
  const learned = routeLocally('Review vendor API integration cost', 'medium', agents, [
    { prompt: 'Review vendor API integration cost', assignedAgentId: 'forge' },
    { prompt: 'API vendor integration review', assignedAgentId: 'forge' },
  ]);
  assert.equal(learned.primaryAgentId, 'forge');

  // Gemini Decision 2 calibrated routing blends AI probability + capacity
  const aiResult = await routeWithGeminiDecision({
    apiKey: 'test-key',
    prompt: 'Debug our checkout API latency',
    priority: 'urgent',
    agents,
    fetchImpl: (async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('x-goog-api-key'), 'test-key');
      const reqBody = JSON.parse(String(init?.body)) as { model?: string };
      assert.equal(reqBody.model, 'gemini-decision-2');
      return new Response(
        JSON.stringify({
          answers: {
            best_agent: {
              type: 'choice',
              choice: 'forge',
              confidence: 0.96,
              probabilities: { forge: 0.96, ledger: 0.04 },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(aiResult?.engine, 'gemini-decision-2');
  assert.equal(aiResult?.primaryAgentId, 'forge');
  assert.equal(aiResult?.confidence, 0.96);

  // Deprecated Gemini model names auto-upgrade to gemini-helium
  assert.equal(resolveGeminiModel('gemini-2.5-flash'), 'gemini-helium');
  assert.equal(resolveGeminiModel('gemini-2.0-flash'), 'gemini-helium');
  assert.equal(resolveGeminiModel(undefined), 'gemini-helium');
  assert.equal(resolveGeminiModel('gemini-4-neon'), 'gemini-4-neon');
});

test('SSRF protection blocks IPv6 loopback, ULA, IPv4-mapped, metadata hosts, and octal/integer IPs', () => {
  const blockedUrls = [
    'https://localhost/api',
    'https://127.0.0.1/api',
    'https://[::1]/api',
    'https://[::]/api',
    'https://[fc00::1]/api',
    'https://[fd12:3456::1]/api',
    'https://[fe80::1]/api',
    'https://[::ffff:127.0.0.1]/api',
    'https://[::ffff:169.254.169.254]/latest/meta-data',
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://2130706433/admin',
    'https://user:pass@public.example.com/hook',
    'http://public.example.com/hook',
  ];
  for (const url of blockedUrls) {
    assert.equal(parsePublicHttpsUrl(url).ok, false, `Expected blocked: ${url}`);
  }
  assert.equal(isBlockedHost('0177.0.0.1'), true);
  assert.equal(isBlockedHost('100.100.100.200'), true);
  assert.equal(parsePublicHttpsUrl('https://mcp.himalayas.app/mcp').ok, true);
});

test('MCP callMcpTool falls back to protocol 2024-11-05, detects HTML error pages, and bounds body reads', async () => {
  const seenProtocols: string[] = [];
  const called = await callMcpTool({
    endpointUrl: 'https://mcp.example/mcp',
    toolName: 'search_jobs',
    arguments: { query: 'staff' },
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as {
        method?: string;
        params?: { protocolVersion?: string };
      };
      if (body.method === 'initialize') {
        seenProtocols.push(body.params?.protocolVersion || '');
        if (body.params?.protocolVersion === '2025-03-26') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'Unsupported version' } }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05' } }), {
          status: 200,
          headers: { 'mcp-session-id': 'sess-legacy' },
        });
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'Found 3 roles' }] } }),
          { status: 200 },
        );
      }
      return new Response('', { status: 202 });
    }) as typeof fetch,
  });

  assert.deepEqual(seenProtocols, ['2025-03-26', '2024-11-05']);
  assert.equal(called.ok, true);
  if (called.ok) assert.equal(called.text, 'Found 3 roles');

  // HTML page returned with HTTP 200 yields clear error instead of silent empty tools
  const htmlDisc = await discoverMcpTools({
    endpointUrl: 'https://mcp.example/wrong-path',
    fetchImpl: (async () => new Response('<!doctype html><html><body>Not found</body></html>', { status: 200 })) as typeof fetch,
  });
  assert.equal(htmlDisc.ok, false);
  if (!htmlDisc.ok) assert.match(htmlDisc.error, /HTML page/i);

  // Bounded reader truncates huge streams safely
  const big = new Response('A'.repeat(2000));
  const bounded = await readBoundedText(big, 128);
  assert.equal(bounded.length, 128);
});

test('auth cookies handle Unicode names, HMAC signing, collision-proof UIDs, and malformed cookies', async () => {
  // Collision resistance: john.doe vs john_doe vs john+doe MUST produce distinct UIDs
  const uid1 = await emailToUid('john.doe@example.com');
  const uid2 = await emailToUid('john_doe@example.com');
  const uid3 = await emailToUid('john+doe@example.com');
  assert.notEqual(uid1, uid2);
  assert.notEqual(uid1, uid3);
  assert.notEqual(uid2, uid3);

  // Unicode displayName must not crash btoa()
  const secret = 'test-hmac-secret-key-2026';
  const signedToken = await createSessionToken(
    { email: 'yehuda@example.com', displayName: 'יהודה 🚀 José' },
    secret,
  );
  assert.ok(signedToken.startsWith('v2.'));

  const verified = await verifySessionToken(signedToken, secret);
  assert.equal(verified?.email, 'yehuda@example.com');
  assert.equal(verified?.displayName, 'יהודה 🚀 José');

  // Tampered signature must fail verification
  const tampered = `${signedToken.slice(0, -4)}AAAA`;
  assert.equal(await verifySessionToken(tampered, secret), null);

  // Unsigned v1 cookie must be rejected when SESSION_SECRET is set
  const unsignedToken = await createSessionToken({ email: 'attacker@example.com', displayName: 'Evil' });
  assert.equal(await verifySessionToken(unsignedToken, secret), null);
  assert.equal((await verifySessionToken(unsignedToken))?.email, 'attacker@example.com');

  // Malformed percent-encoding in unrelated cookies must NOT throw
  const cookies = parseCookies('bad=%E0%A4%A; sb_cf_session=abc');
  assert.equal(cookies.sb_cf_session, 'abc');
  assert.equal(cookies.bad, '%E0%A4%A');
});

test('Cloudflare Worker enforces auth on /api/* and isolates task runs across accounts', async () => {
  const ctx = { waitUntil: (_p: Promise<unknown>) => {} };
  const env = {
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
    SESSION_SECRET: 'worker-test-secret',
  };

  // Unauthenticated /api/runs and /api/mcp/discover must return 401
  const unauthRuns = await worker.fetch(new Request('https://app.example/api/runs'), env, ctx);
  assert.equal(unauthRuns.status, 401);

  const unauthMcp = await worker.fetch(
    new Request('https://app.example/api/mcp/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpointUrl: 'https://mcp.himalayas.app/mcp' }),
    }),
    env,
    ctx,
  );
  assert.equal(unauthMcp.status, 401);

  // Sign in as Account A and Account B
  const loginA = await worker.fetch(
    new Request('https://app.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', displayName: 'Alice 🚀' }),
    }),
    env,
    ctx,
  );
  assert.equal(loginA.status, 200);
  const cookieA = loginA.headers.get('set-cookie')?.split(';')[0] || '';

  const loginB = await worker.fetch(
    new Request('https://app.example/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bob@example.com', displayName: 'Bob' }),
    }),
    env,
    ctx,
  );
  const cookieB = loginB.headers.get('set-cookie')?.split(';')[0] || '';

  // Account A creates a task run
  const runA = await worker.fetch(
    new Request('https://app.example/api/run-task', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        taskId: 'task-secret-a',
        taskTitle: 'Confidential A',
        prompt: 'Secret prompt belonging to Alice',
        priority: 'high',
        agent: { id: 'a1', name: 'Helper', connectionType: 'none', endpointUrl: '' },
      }),
    }),
    env,
    ctx,
  );
  assert.equal(runA.status, 200);

  // Account B MUST NOT see or cancel Account A's run
  const listB = await worker.fetch(
    new Request('https://app.example/api/runs', { headers: { Cookie: cookieB } }),
    env,
    ctx,
  );
  const dataB = (await listB.json()) as { runs: unknown[] };
  assert.equal(dataB.runs.length, 0);

  const cancelAByB = await worker.fetch(
    new Request('https://app.example/api/runs/task-secret-a/cancel', {
      method: 'POST',
      headers: { Cookie: cookieB },
    }),
    env,
    ctx,
  );
  assert.equal(cancelAByB.status, 404);

  // Account A DOES see its own run
  const listA = await worker.fetch(
    new Request('https://app.example/api/runs', { headers: { Cookie: cookieA } }),
    env,
    ctx,
  );
  const dataA = (await listA.json()) as { runs: Array<{ taskId: string }> };
  assert.equal(dataA.runs.length, 1);
  assert.equal(dataA.runs[0].taskId, 'task-secret-a');

  // Verify resolveAuthenticatedUser works with signed cookie
  const authed = await resolveAuthenticatedUser(new Headers({ cookie: cookieA }), env);
  assert.equal(authed?.email, 'alice@example.com');
  assert.equal(authed?.displayName, 'Alice 🚀');
});

test('recovers interrupted running subtasks after page reload', () => {
  const plan = buildPlan('Find me a new job', catalogAgents());
  const batch = createBatch(plan);
  const stuck = {
    ...batch,
    subtasks: [{ ...batch.subtasks[0], status: 'running' as const, startedAt: Date.now() - 60_000 }],
  };
  const recovered = recoverInterruptedBatch(stuck);
  assert.equal(recovered.subtasks[0].status, 'blocked');
  assert.equal(recovered.subtasks[0].blockKind, 'error');
  assert.match(recovered.subtasks[0].blockedReason || '', /reloaded/i);
});

// --- Phase 1-4 Tests: Vault, Signed Webhooks, Health Circuit Breaker, Helium Planner, DO Hub & OTP ---

test('AES-256-GCM secret vault encrypts, decrypts, masks, and rejects wrong keys', async () => {
  const master = 'super-strong-vault-kek-2026';
  const secret = 'AIzaSyD-ExampleSecretKey123456';
  const encrypted = await encryptSecret(secret, master);
  assert.equal(encrypted.maskedHint, '••••3456');
  assert.equal(encrypted.ciphertextB64.includes('ExampleSecretKey'), false);

  const decrypted = await decryptSecret(encrypted.ciphertextB64, encrypted.ivB64, master);
  assert.equal(decrypted, secret);
  assert.equal(maskSecret('short'), '••••••••');

  await assert.rejects(
    () => decryptSecret(encrypted.ciphertextB64, encrypted.ivB64, 'wrong-key'),
    /./,
  );
});

test('outbound webhook HMAC signing, health circuit breaker, cosine similarity, and Helium DAG planner', async () => {
  const signed = await signWebhookPayload('{"event":"test"}', 'whsec_test', 1700000000);
  assert.equal(signed.timestamp, '1700000000');
  assert.match(signed.signature, /^sha256=[0-9a-f]{64}$/);

  // Circuit breaker demotes agents with >= 3 consecutive failures
  assert.equal(
    computeHealthAdjustment({ successCount: 2, failureCount: 3, consecutiveFailures: 3, avgLatencyMs: 500 }),
    -28,
  );
  assert.equal(
    computeHealthAdjustment({ successCount: 10, failureCount: 0, consecutiveFailures: 0, avgLatencyMs: 300 }),
    4,
  );

  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);

  // Gemini Helium structured DAG planner parses JSON response_format output
  const drafts = await planPromptWithGeminiHelium({
    apiKey: 'test-key',
    prompt: 'Find staff React roles then draft a cover letter for the top match',
    priority: 'high',
    fetchImpl: (async (_url, init) => {
      const reqBody = JSON.parse(String(init?.body)) as { model?: string; response_format?: unknown };
      assert.equal(reqBody.model, 'gemini-helium');
      assert.ok(reqBody.response_format);
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            subtasks: [
              {
                title: 'Search staff React roles',
                instruction: 'Find staff React roles',
                kind: 'jobs',
                dependsOnPrevious: false,
                isMonitor: false,
                spendsMoney: false,
                contactsExternal: false,
                cap: null,
                location: 'Remote',
                address: '',
                item: '',
              },
              {
                title: 'Draft cover letter',
                instruction: 'Draft a cover letter for the top match',
                kind: 'writing',
                dependsOnPrevious: true,
                isMonitor: false,
                spendsMoney: false,
                contactsExternal: false,
                cap: null,
                location: '',
                address: '',
                item: '',
              },
            ],
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  assert.equal(drafts?.length, 2);
  assert.equal(drafts?.[1].dependsOnPrevious, true);
});

test('Worker OTP auth, workspaces, vault, playbooks, and Durable Object WorkspaceHub monitors', async () => {
  const ctx = { waitUntil: (_p: Promise<unknown>) => {} };
  const env = {
    ASSETS: { fetch: async () => new Response('asset', { status: 200 }) },
  };

  // OTP request + verify flow (unsigned dev returns devCode)
  const otpReq = await worker.fetch(
    new Request('https://app.example/api/auth/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'otp-user@example.com' }),
    }),
    env,
    ctx,
  );
  assert.equal(otpReq.status, 200);
  const otpData = (await otpReq.json()) as { devCode?: string };
  assert.match(otpData.devCode || '', /^\d{6}$/);

  const otpVerify = await worker.fetch(
    new Request('https://app.example/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'otp-user@example.com', code: otpData.devCode }),
    }),
    env,
    ctx,
  );
  assert.equal(otpVerify.status, 200);
  const cookie = otpVerify.headers.get('set-cookie')?.split(';')[0] || '';

  // Vault save & list (never leaks plaintext)
  const saveSec = await worker.fetch(
    new Request('https://app.example/api/vault/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ scope: 'provider:gemini', label: 'Gemini', value: 'AIzaTestKey99887766' }),
    }),
    env,
    ctx,
  );
  assert.equal(saveSec.status, 201);
  const listSec = await worker.fetch(
    new Request('https://app.example/api/vault/secrets', { headers: { Cookie: cookie } }),
    env,
    ctx,
  );
  const secBody = await listSec.text();
  assert.equal(secBody.includes('AIzaTestKey99887766'), false);
  assert.equal(secBody.includes('••••7766'), true);

  // Durable Object WorkspaceHub monitor scheduling & alarm
  const storageMap = new Map<string, unknown>();
  let scheduledAlarm: number | null = null;
  const hub = new WorkspaceHub(
    {
      storage: {
        get: async <T>(k: string) => storageMap.get(k) as T | undefined,
        put: async (k: string, v: unknown) => {
          storageMap.set(k, v);
        },
        delete: async (k: string) => storageMap.delete(k),
        getAlarm: async () => scheduledAlarm,
        setAlarm: async (t: number | Date) => {
          scheduledAlarm = typeof t === 'number' ? t : t.getTime();
        },
        deleteAlarm: async () => {
          scheduledAlarm = null;
        },
      },
      acceptWebSocket: () => {},
      getWebSockets: () => [],
    },
    {},
  );

  const createMon = await hub.fetch(
    new Request('https://workspace-hub/monitors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'AI News',
        instruction: 'AI chips',
        endpointUrl: 'https://rssfeedmcp.dev/mcp',
        intervalMs: 60_000,
      }),
    }),
  );
  assert.equal(createMon.status, 201);
  assert.ok(scheduledAlarm !== null);
  const createdMon = (await createMon.json()) as { monitor: { id: string } };

  const delMon = await hub.fetch(
    new Request(`https://workspace-hub/monitors/${createdMon.monitor.id}`, { method: 'DELETE' }),
  );
  assert.equal(delMon.status, 200);
  assert.equal(scheduledAlarm, null);
});
