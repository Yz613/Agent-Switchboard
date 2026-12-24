import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionToken,
  emailToUid,
  parseCookies,
  resolveGeminiModel,
  signWebhookPayload,
  verifySessionToken,
} from './backendCore.ts';
import {
  computeHealthAdjustment,
  cosineSimilarity,
  planPromptWithGeminiHelium,
  routeLocally,
  routeWithGeminiDecision,
} from './routingEngine.ts';
import { decryptSecret, encryptSecret, maskSecret } from './secretVault.ts';
import { WorkspaceHub } from './workspaceHub.ts';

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

test('signed cookies handle Unicode names, HMAC verification, collision-proof UIDs, and malformed cookies', async () => {
  const uid1 = await emailToUid('john.doe@example.com');
  const uid2 = await emailToUid('john_doe@example.com');
  assert.notEqual(uid1, uid2);

  const secret = 'test-hmac-secret-2026';
  const signed = await createSessionToken({ email: 'yehuda@example.com', displayName: 'יהודה 🚀' }, secret);
  assert.ok(signed.startsWith('v2.'));
  const verified = await verifySessionToken(signed, secret);
  assert.equal(verified?.displayName, 'יהודה 🚀');
  assert.equal(await verifySessionToken(`${signed.slice(0, -4)}AAAA`, secret), null);

  const cookies = parseCookies('bad=%E0%A4%A; sb_cf_session=abc');
  assert.equal(cookies.sb_cf_session, 'abc');
});

test('hybrid routing, Gemini Decision 2, Helium DAG planner, webhook signing, and health circuit breaker', async () => {
  const signed = await signWebhookPayload('{"event":"test"}', 'whsec_test', 1700000000);
  assert.match(signed.signature, /^sha256=[0-9a-f]{64}$/);
  assert.equal(resolveGeminiModel('gemini-2.5-flash'), 'gemini-helium');
  assert.equal(
    computeHealthAdjustment({ successCount: 2, failureCount: 3, consecutiveFailures: 3, avgLatencyMs: 500 }),
    -28,
  );
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-6);

  const agents = [
    {
      id: 'forge',
      name: 'Forge',
      tagline: 'Engineering specs and debugging',
      description: 'Code review and API debugging',
      capabilities: ['Code Review', 'Debugging'],
      availability: 'available' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 4,
    },
    {
      id: 'ledger',
      name: 'Ledger',
      tagline: 'Finance and vendor audits',
      description: 'SaaS renewals and cost audits',
      capabilities: ['Vendor Evaluation', 'Cost Audit'],
      availability: 'available' as const,
      activeTaskCount: 0,
      maxConcurrentTasks: 4,
    },
  ];

  const local = routeLocally('Compare SaaS vendor renewals and cost audit', 'medium', agents);
  assert.equal(local.primaryAgentId, 'ledger');

  const decision = await routeWithGeminiDecision({
    apiKey: 'test-key',
    prompt: 'Debug API latency',
    priority: 'urgent',
    agents,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          answers: {
            best_agent: {
              type: 'choice',
              choice: 'forge',
              confidence: 0.95,
              probabilities: { forge: 0.95, ledger: 0.05 },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(decision?.primaryAgentId, 'forge');

  const drafts = await planPromptWithGeminiHelium({
    apiKey: 'test-key',
    prompt: 'Find staff React roles then draft a cover letter',
    priority: 'high',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            subtasks: [
              {
                title: 'Find roles',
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
            ],
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch,
  });
  assert.equal(drafts?.length, 1);
});

test('WorkspaceHub Durable Object schedules and clears monitor alarms', async () => {
  const storageMap = new Map<string, unknown>();
  let scheduledAlarm: number | null = null;
  const hub = new WorkspaceHub(
    {
      storage: {
        get: async <T>(k: string) => storageMap.get(k) as T | undefined,
        put: async (k: string, v: unknown) => { storageMap.set(k, v); },
        delete: async (k: string) => storageMap.delete(k),
        getAlarm: async () => scheduledAlarm,
        setAlarm: async (t: number | Date) => { scheduledAlarm = typeof t === 'number' ? t : t.getTime(); },
        deleteAlarm: async () => { scheduledAlarm = null; },
      },
      acceptWebSocket: () => {},
      getWebSockets: () => [],
    },
    {},
  );
  const created = await hub.fetch(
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
  assert.equal(created.status, 201);
  assert.ok(scheduledAlarm !== null);
  const { monitor } = (await created.json()) as { monitor: { id: string } };
  await hub.fetch(new Request(`https://workspace-hub/monitors/${monitor.id}`, { method: 'DELETE' }));
  assert.equal(scheduledAlarm, null);
});
