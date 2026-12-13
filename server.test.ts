import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, VerifiedUserToken } from './server.ts';

const MOCK_TOKENS: Record<string, VerifiedUserToken> = {
  'user-a-canary-token': { uid: 'uid-a', email_verified: true },
  'user-b-canary-token': { uid: 'uid-b', email_verified: true },
  'unverified-token': { uid: 'uid-unverified', email_verified: false },
};

async function mockVerifyIdToken(token: string): Promise<VerifiedUserToken> {
  const user = MOCK_TOKENS[token];
  if (!user) {
    throw new Error('Invalid token');
  }
  return user;
}

async function startTestServer(runsFile: string) {
  const app = await createApp({
    verifyIdToken: mockVerifyIdToken,
    runsFile,
    enableVite: false,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeTempRunsFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-runs-test-'));
  return path.join(dir, name);
}

test('rejects unauthenticated, malformed, invalid, and unverified requests with HTTP 401', async () => {
  const runsFile = makeTempRunsFile('auth.json');
  const { baseUrl, close } = await startTestServer(runsFile);

  try {
    const endpoints: { method: string; path: string; body?: unknown }[] = [
      { method: 'GET', path: '/api/runs' },
      { method: 'GET', path: '/api/runs/stream' },
      { method: 'GET', path: '/api/runs/task-1' },
      { method: 'POST', path: '/api/runs/task-1/complete' },
      { method: 'POST', path: '/api/runs/task-1/cancel' },
      {
        method: 'POST',
        path: '/api/run-task',
        body: {
          taskId: 'task-1',
          taskTitle: 'Test',
          prompt: 'Hello',
          agent: { id: 'a1', name: 'Agent 1' },
        },
      },
      {
        method: 'POST',
        path: '/api/run-pipeline',
        body: {
          prompt: 'Hello',
          steps: [
            { taskId: 's1', taskTitle: 'Step 1', agent: { id: 'a1', name: 'Agent 1' } },
            { taskId: 's2', taskTitle: 'Step 2', agent: { id: 'a2', name: 'Agent 2' } },
          ],
        },
      },
    ];

    const badAuthHeaders: (string | undefined)[] = [
      undefined,
      'Basic abc123',
      'Bearer ',
      'Bearer invalid-token',
      'Bearer unverified-token',
    ];

    for (const endpoint of endpoints) {
      for (const authHeader of badAuthHeaders) {
        const headers: Record<string, string> = {};
        if (endpoint.body) headers['Content-Type'] = 'application/json';
        if (authHeader !== undefined) headers.Authorization = authHeader;

        const res = await fetch(`${baseUrl}${endpoint.path}`, {
          method: endpoint.method,
          headers,
          body: endpoint.body ? JSON.stringify(endpoint.body) : undefined,
        });
        assert.equal(
          res.status,
          401,
          `Expected 401 for ${endpoint.method} ${endpoint.path} with auth=${String(authHeader)}, got ${res.status}`,
        );
      }
    }
  } finally {
    await close();
    fs.rmSync(path.dirname(runsFile), { recursive: true, force: true });
  }
});

test('isolates runs, mutations, overwrites, and SSE streams between distinct tenants', async () => {
  const runsFile = makeTempRunsFile('isolation.json');
  const { baseUrl, close } = await startTestServer(runsFile);

  const sseControllerB = new AbortController();
  const sseControllerA = new AbortController();
  let sseOutputB = '';
  let sseOutputA = '';

  try {
    // Client B opens SSE stream before Client A creates a run
    const sseResB = await fetch(`${baseUrl}/api/runs/stream`, {
      headers: { Authorization: 'Bearer user-b-canary-token' },
      signal: sseControllerB.signal,
    });
    assert.equal(sseResB.status, 200);
    assert.ok(sseResB.body);

    const readerB = sseResB.body.getReader();
    const decoder = new TextDecoder();
    const readLoopB = (async () => {
      try {
        while (true) {
          const { value, done } = await readerB.read();
          if (done) break;
          sseOutputB += decoder.decode(value, { stream: true });
        }
      } catch {
        // Expected on abort
      }
    })();

    // Client A opens SSE stream
    const sseResA = await fetch(`${baseUrl}/api/runs/stream`, {
      headers: { Authorization: 'Bearer user-a-canary-token' },
      signal: sseControllerA.signal,
    });
    assert.equal(sseResA.status, 200);
    assert.ok(sseResA.body);

    const readerA = sseResA.body.getReader();
    const readLoopA = (async () => {
      try {
        while (true) {
          const { value, done } = await readerA.read();
          if (done) break;
          sseOutputA += decoder.decode(value, { stream: true });
        }
      } catch {
        // Expected on abort
      }
    })();

    // Client A creates a run (also attempting to spoof ownerId in body)
    const canaryPrompt = 'CANARY_TENANT_A_PRIVATE_PROMPT_9f3c';
    const createResA = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-a-canary-token',
      },
      body: JSON.stringify({
        taskId: 'user-a-canary-run-001',
        ownerId: 'uid-b',
        userId: 'uid-b',
        taskTitle: 'Tenant A',
        prompt: canaryPrompt,
        priority: 'medium',
        agent: {
          id: 'agent-tenant-a',
          name: 'Tenant A Agent',
          connectionType: 'web_launch',
          endpointUrl: 'https://example.com/agent',
        },
      }),
    });
    assert.equal(createResA.status, 202);
    const createdA = (await createResA.json()) as { run: { ownerId: string; taskId: string; status: string } };
    assert.equal(createdA.run.ownerId, 'uid-a');
    assert.equal(createdA.run.taskId, 'user-a-canary-run-001');

    // Allow SSE events to flush
    await new Promise((r) => setTimeout(r, 150));

    // Client B cannot list Client A's run
    const listResB = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(listResB.status, 200);
    const listDataB = (await listResB.json()) as { runs: unknown[] };
    assert.equal(listDataB.runs.length, 0);

    // Client B cannot fetch Client A's run by taskId
    const getResB = await fetch(`${baseUrl}/api/runs/user-a-canary-run-001`, {
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(getResB.status, 404);

    // Client B cannot complete Client A's run
    const completeResB = await fetch(`${baseUrl}/api/runs/user-a-canary-run-001/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(completeResB.status, 404);

    // Client B cannot cancel Client A's run
    const cancelResB = await fetch(`${baseUrl}/api/runs/user-a-canary-run-001/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(cancelResB.status, 404);

    // Client B creating a run with the SAME taskId does not overwrite Client A's run
    const createResB = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-b-canary-token',
      },
      body: JSON.stringify({
        taskId: 'user-a-canary-run-001',
        taskTitle: 'Tenant B Same Task ID',
        prompt: 'TENANT_B_PROMPT',
        priority: 'low',
        agent: {
          id: 'agent-tenant-b',
          name: 'Tenant B Agent',
          connectionType: 'web_launch',
          endpointUrl: 'https://example.com/agent-b',
        },
      }),
    });
    assert.equal(createResB.status, 202);
    const createdB = (await createResB.json()) as { run: { ownerId: string } };
    assert.equal(createdB.run.ownerId, 'uid-b');

    // Client A still sees its own intact run (status 'launched', original prompt)
    const getResA = await fetch(`${baseUrl}/api/runs/user-a-canary-run-001`, {
      headers: { Authorization: 'Bearer user-a-canary-token' },
    });
    assert.equal(getResA.status, 200);
    const dataA = (await getResA.json()) as { run: { ownerId: string; prompt: string; status: string } };
    assert.equal(dataA.run.ownerId, 'uid-a');
    assert.equal(dataA.run.prompt, canaryPrompt);
    assert.equal(dataA.run.status, 'launched');

    // Client B pipeline runs are isolated from Client A
    const pipeResB = await fetch(`${baseUrl}/api/run-pipeline`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-b-canary-token',
      },
      body: JSON.stringify({
        prompt: 'TENANT_B_PIPELINE_SECRET',
        priority: 'medium',
        steps: [
          {
            taskId: 'pipe-step-1',
            taskTitle: 'Step 1',
            agent: {
              id: 'agent-b1',
              name: 'Agent B1',
              connectionType: 'web_launch',
              endpointUrl: 'https://example.com/b1',
            },
          },
          {
            taskId: 'pipe-step-2',
            taskTitle: 'Step 2',
            agent: {
              id: 'agent-b2',
              name: 'Agent B2',
              connectionType: 'web_launch',
              endpointUrl: 'https://example.com/b2',
            },
          },
        ],
      }),
    });
    assert.equal(pipeResB.status, 202);
    await new Promise((r) => setTimeout(r, 150));

    const listResA = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer user-a-canary-token' },
    });
    const listDataA = (await listResA.json()) as { runs: { taskId: string; ownerId: string }[] };
    assert.deepEqual(
      listDataA.runs.map((r) => r.taskId),
      ['user-a-canary-run-001'],
    );
    assert.ok(listDataA.runs.every((r) => r.ownerId === 'uid-a'));

    // Verify SSE streams: B never received A's canary, A never received B's prompt or pipeline
    assert.ok(sseOutputA.includes(canaryPrompt), 'Client A SSE stream should receive its own run');
    assert.ok(!sseOutputA.includes('TENANT_B_PROMPT'), 'Client A SSE stream must not receive Client B runs');
    assert.ok(!sseOutputA.includes('TENANT_B_PIPELINE_SECRET'), 'Client A SSE stream must not receive Client B pipeline');
    assert.ok(!sseOutputB.includes(canaryPrompt), 'Client B SSE stream must not receive Client A canary');
    assert.ok(sseOutputB.includes('TENANT_B_PROMPT'), 'Client B SSE stream should receive its own run');

    sseControllerA.abort();
    sseControllerB.abort();
    await Promise.all([readLoopA, readLoopB]);
  } finally {
    sseControllerA.abort();
    sseControllerB.abort();
    await close();
    fs.rmSync(path.dirname(runsFile), { recursive: true, force: true });
  }
});

test('scopes agent concurrency slots per ownerId so tenants cannot starve each other', async () => {
  const runsFile = makeTempRunsFile('concurrency.json');
  const { baseUrl, close } = await startTestServer(runsFile);

  try {
    // Tenant A occupies the single slot (maxConcurrentTasks: 1) on shared-agent-1 (local mode takes ~450ms)
    const resA = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-a-canary-token',
      },
      body: JSON.stringify({
        taskId: 'slot-a-1',
        taskTitle: 'A Slot 1',
        prompt: 'Run local brief for A',
        agent: {
          id: 'shared-agent-1',
          name: 'Shared Agent',
          connectionType: 'none',
          maxConcurrentTasks: 1,
        },
      }),
    });
    assert.equal(resA.status, 202);
    const dataA = (await resA.json()) as { run: { status: string } };
    assert.equal(dataA.run.status, 'running');

    // Tenant A's second task on the same agent IS queued
    const resA2 = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-a-canary-token',
      },
      body: JSON.stringify({
        taskId: 'slot-a-2',
        taskTitle: 'A Slot 2',
        prompt: 'Queued for A',
        agent: {
          id: 'shared-agent-1',
          name: 'Shared Agent',
          connectionType: 'none',
          maxConcurrentTasks: 1,
        },
      }),
    });
    assert.equal(resA2.status, 202);
    const dataA2 = (await resA2.json()) as { run: { status: string } };
    assert.equal(dataA2.run.status, 'queued');

    // Tenant B's first task on the SAME agentId starts immediately (NOT queued)
    const resB = await fetch(`${baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer user-b-canary-token',
      },
      body: JSON.stringify({
        taskId: 'slot-b-1',
        taskTitle: 'B Slot 1',
        prompt: 'Run local brief for B',
        agent: {
          id: 'shared-agent-1',
          name: 'Shared Agent',
          connectionType: 'none',
          maxConcurrentTasks: 1,
        },
      }),
    });
    assert.equal(resB.status, 202);
    const dataB = (await resB.json()) as { run: { status: string } };
    assert.equal(dataB.run.status, 'running');

    // Wait for local runs to settle before closing
    await new Promise((r) => setTimeout(r, 1100));
  } finally {
    await close();
    fs.rmSync(path.dirname(runsFile), { recursive: true, force: true });
  }
});

test('ignores legacy persisted runs lacking a valid ownerId', async () => {
  const runsFile = makeTempRunsFile('legacy.json');
  fs.writeFileSync(
    runsFile,
    JSON.stringify([
      {
        taskId: 'legacy-unowned-1',
        agentId: 'a1',
        agentName: 'Agent 1',
        taskTitle: 'Legacy Without Owner',
        prompt: 'SECRET_LEGACY_DATA',
        priority: 'medium',
        connectionType: 'none',
        endpointUrl: '',
        status: 'completed',
        mode: 'local',
        startedAt: '2026-01-01T00:00:00.000Z',
        logs: [],
      },
      {
        taskId: 'legacy-empty-owner-2',
        ownerId: '   ',
        agentId: 'a1',
        agentName: 'Agent 1',
        taskTitle: 'Legacy Empty Owner',
        prompt: 'SECRET_LEGACY_EMPTY_OWNER',
        priority: 'medium',
        connectionType: 'none',
        endpointUrl: '',
        status: 'completed',
        mode: 'local',
        startedAt: '2026-01-01T00:00:00.000Z',
        logs: [],
      },
      {
        taskId: 'owned-by-a-1',
        ownerId: 'uid-a',
        agentId: 'a1',
        agentName: 'Agent 1',
        taskTitle: 'Owned Run',
        prompt: 'OWNED_PROMPT',
        priority: 'medium',
        connectionType: 'none',
        endpointUrl: '',
        status: 'running',
        mode: 'local',
        startedAt: '2026-01-02T00:00:00.000Z',
        logs: [],
      },
    ]),
    'utf8',
  );

  const { baseUrl, close } = await startTestServer(runsFile);

  try {
    const resA = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer user-a-canary-token' },
    });
    assert.equal(resA.status, 200);
    const dataA = (await resA.json()) as { runs: { taskId: string; status: string; ownerId: string }[] };
    assert.equal(dataA.runs.length, 1);
    assert.equal(dataA.runs[0].taskId, 'owned-by-a-1');
    assert.equal(dataA.runs[0].ownerId, 'uid-a');
    assert.equal(dataA.runs[0].status, 'failed');

    const resB = await fetch(`${baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(resB.status, 200);
    const dataB = (await resB.json()) as { runs: unknown[] };
    assert.equal(dataB.runs.length, 0);

    const legacyLookupA = await fetch(`${baseUrl}/api/runs/legacy-unowned-1`, {
      headers: { Authorization: 'Bearer user-a-canary-token' },
    });
    assert.equal(legacyLookupA.status, 404);

    const legacyLookupB = await fetch(`${baseUrl}/api/runs/legacy-empty-owner-2`, {
      headers: { Authorization: 'Bearer user-b-canary-token' },
    });
    assert.equal(legacyLookupB.status, 404);
  } finally {
    await close();
    fs.rmSync(path.dirname(runsFile), { recursive: true, force: true });
  }
});
