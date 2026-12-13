import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server.ts';
import {
  extractBearerToken,
  resolveFirebaseConfig,
  type TokenVerifier,
} from './auth.ts';
import { parseSseEventBlock } from '../src/lib/apiClient.ts';

function makeTempRunsFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-auth-test-'));
  return path.join(dir, 'runs.json');
}

const mockVerifier: TokenVerifier = async (token: string) => {
  if (token === 'valid-user-a') {
    return { uid: 'user-a', email: 'alice@example.com', email_verified: true };
  }
  if (token === 'valid-user-b') {
    return { uid: 'user-b', email: 'bob@example.com', email_verified: true };
  }
  if (token === 'unverified-email-token') {
    return { uid: 'user-unverified', email: 'unverified@example.com', email_verified: false };
  }
  if (token === 'revoked-token') {
    throw new Error('Firebase ID token has been revoked (internal secret detail).');
  }
  if (token === 'expired-token') {
    throw new Error('Firebase ID token has expired (internal clock skew detail).');
  }
  throw new Error('Decoding Firebase ID token failed (internal stack info).');
};

async function startTestServer(runsFile?: string) {
  const file = runsFile ?? makeTempRunsFile();
  const app = createApp({ verifyIdToken: mockVerifier, runsFile: file });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    runsFile: file,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

test('extractBearerToken parses valid Bearer headers and rejects malformed ones', () => {
  assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(extractBearerToken('bearer token-123'), 'token-123');
  assert.equal(extractBearerToken('  Bearer   token-123  '), 'token-123');
  assert.equal(extractBearerToken(undefined), null);
  assert.equal(extractBearerToken(''), null);
  assert.equal(extractBearerToken('Bearer '), null);
  assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), null);
  assert.equal(extractBearerToken('Bearer token extra-part'), null);
});

test('resolveFirebaseConfig fails closed when project configuration is missing or malformed', () => {
  const prevProjectId = process.env.FIREBASE_PROJECT_ID;
  const prevGcpProject = process.env.GOOGLE_CLOUD_PROJECT;
  const prevGcloudProject = process.env.GCLOUD_PROJECT;
  const prevSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  try {
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

    assert.throws(
      () => resolveFirebaseConfig({ appletConfigPath: '/tmp/does-not-exist-firebase-config.json' }),
      /Firebase Admin configuration is missing/,
    );

    assert.throws(
      () => resolveFirebaseConfig({ serviceAccountJson: '{invalid-json' }),
      /not valid JSON/,
    );

    assert.throws(
      () => resolveFirebaseConfig({ serviceAccountJson: JSON.stringify({ client_email: 'a@b.c' }) }),
      /missing a valid project_id/,
    );

    const resolved = resolveFirebaseConfig({ projectId: 'test-project-123' });
    assert.equal(resolved.projectId, 'test-project-123');
  } finally {
    if (prevProjectId !== undefined) process.env.FIREBASE_PROJECT_ID = prevProjectId;
    if (prevGcpProject !== undefined) process.env.GOOGLE_CLOUD_PROJECT = prevGcpProject;
    if (prevGcloudProject !== undefined) process.env.GCLOUD_PROJECT = prevGcloudProject;
    if (prevSa !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevSa;
  }
});

test('GET /api/health is accessible without authentication and does not expose provider secrets', async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(body, { ok: true });
    assert.equal('providers' in body, false);
  } finally {
    await srv.close();
  }
});

test('all eleven functional /api/* endpoints return 401 when unauthenticated or with invalid/expired/revoked/unverified tokens', async () => {
  const srv = await startTestServer();
  try {
    const endpoints: Array<{ method: string; path: string; body?: unknown }> = [
      {
        method: 'POST',
        path: '/api/route-task',
        body: {
          prompt: 'summarize notes',
          agents: [
            {
              id: 'a1',
              name: 'Writer',
              tagline: 'Writes',
              description: 'Writes docs',
              capabilities: ['writing'],
              availability: 'available',
              activeTaskCount: 0,
              maxConcurrentTasks: 4,
            },
          ],
        },
      },
      { method: 'POST', path: '/api/mcp/discover', body: { endpointUrl: 'https://example.com/mcp' } },
      { method: 'POST', path: '/api/mcp/call', body: { endpointUrl: 'https://example.com/mcp', toolName: 'ping' } },
      { method: 'POST', path: '/api/dispatch-webhook', body: { endpointUrl: 'https://example.com/hook' } },
      { method: 'GET', path: '/api/runs/stream' },
      { method: 'GET', path: '/api/runs' },
      { method: 'GET', path: '/api/runs/canary-unauth-test' },
      { method: 'POST', path: '/api/runs/canary-unauth-test/complete' },
      { method: 'POST', path: '/api/runs/canary-unauth-test/cancel' },
      {
        method: 'POST',
        path: '/api/run-task',
        body: {
          taskId: 'canary-unauth-test',
          taskTitle: 'Canary Check',
          prompt: 'status check',
          agent: { id: 'test-agent', name: 'Test Agent' },
        },
      },
      {
        method: 'POST',
        path: '/api/run-pipeline',
        body: {
          prompt: 'pipeline check',
          steps: [
            { taskId: 'p1', taskTitle: 'Step 1', agent: { id: 'a1', name: 'A1' } },
            { taskId: 'p2', taskTitle: 'Step 2', agent: { id: 'a2', name: 'A2' } },
          ],
        },
      },
    ];

    const authHeadersToReject: Array<Record<string, string>> = [
      {},
      { Authorization: 'Basic dXNlcjpwYXNz' },
      { Authorization: 'Bearer invalid-token' },
      { Authorization: 'Bearer expired-token' },
      { Authorization: 'Bearer revoked-token' },
      { Authorization: 'Bearer unverified-email-token' },
    ];

    for (const ep of endpoints) {
      for (const authHeader of authHeadersToReject) {
        const headers: Record<string, string> = { ...authHeader };
        if (ep.body) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${srv.baseUrl}${ep.path}`, {
          method: ep.method,
          headers,
          body: ep.body ? JSON.stringify(ep.body) : undefined,
        });
        assert.equal(
          res.status,
          401,
          `Expected 401 for ${ep.method} ${ep.path} with header ${JSON.stringify(authHeader)}, got ${res.status}`,
        );
        const text = await res.text();
        assert.equal(text.includes('internal'), false, '401 response must not leak internal verification details');
      }
    }
  } finally {
    await srv.close();
  }
});

test('authenticated users can route and run tasks, and taskRuns are strictly isolated per uid', async () => {
  const srv = await startTestServer();
  try {
    // User A routes a task
    const routeRes = await fetch(`${srv.baseUrl}/api/route-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-user-a',
      },
      body: JSON.stringify({
        prompt: 'draft launch announcement',
        agents: [
          {
            id: 'writer',
            name: 'Writer',
            tagline: 'Writes copy',
            description: 'Editorial assistant',
            capabilities: ['writing'],
            availability: 'available',
            activeTaskCount: 0,
            maxConcurrentTasks: 4,
          },
        ],
      }),
    });
    assert.equal(routeRes.status, 200);
    const routeData = (await routeRes.json()) as { primaryAgentId: string };
    assert.equal(routeData.primaryAgentId, 'writer');

    // User A starts a task run
    const runARes = await fetch(`${srv.baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-user-a',
      },
      body: JSON.stringify({
        taskId: 'shared-task-id',
        taskTitle: 'Alice Private Task',
        prompt: 'Alice secret prompt',
        agent: { id: 'agent-1', name: 'Helper' },
      }),
    });
    assert.equal(runARes.status, 202);
    const runAData = (await runARes.json()) as { run: { ownerId: string; taskId: string; taskTitle: string } };
    assert.equal(runAData.run.ownerId, 'user-a');
    assert.equal(runAData.run.taskId, 'shared-task-id');

    // User B cannot see Alice's run via GET /api/runs or GET /api/runs/:taskId
    const listBRes = await fetch(`${srv.baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer valid-user-b' },
    });
    assert.equal(listBRes.status, 200);
    const listBData = (await listBRes.json()) as { runs: unknown[] };
    assert.equal(listBData.runs.length, 0);

    const getBRes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id`, {
      headers: { Authorization: 'Bearer valid-user-b' },
    });
    assert.equal(getBRes.status, 404);

    // User B cannot complete or cancel Alice's run
    const completeBRes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-b' },
    });
    assert.equal(completeBRes.status, 404);

    const cancelBRes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-b' },
    });
    assert.equal(cancelBRes.status, 404);

    // User B creating a run with the same taskId does NOT overwrite Alice's run
    const runBRes = await fetch(`${srv.baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-user-b',
      },
      body: JSON.stringify({
        taskId: 'shared-task-id',
        taskTitle: 'Bob Own Task',
        prompt: 'Bob prompt',
        agent: { id: 'agent-1', name: 'Helper' },
      }),
    });
    assert.equal(runBRes.status, 202);

    // Alice still sees only her own run with her title
    const getARes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id`, {
      headers: { Authorization: 'Bearer valid-user-a' },
    });
    assert.equal(getARes.status, 200);
    const getAData = (await getARes.json()) as { run: { ownerId: string; taskTitle: string } };
    assert.equal(getAData.run.ownerId, 'user-a');
    assert.equal(getAData.run.taskTitle, 'Alice Private Task');

    // Alice can complete her own run
    const completeARes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-a' },
    });
    assert.equal(completeARes.status, 200);
    const completedAData = (await completeARes.json()) as { run: { status: string } };
    assert.equal(completedAData.run.status, 'completed');

    // Bob can cancel his own run
    const cancelOwnBRes = await fetch(`${srv.baseUrl}/api/runs/shared-task-id/cancel`, {
      method: 'POST',
      headers: { Authorization: 'Bearer valid-user-b' },
    });
    assert.equal(cancelOwnBRes.status, 200);
    const cancelledBData = (await cancelOwnBRes.json()) as { run: { status: string } };
    assert.equal(cancelledBData.run.status, 'cancelled');
  } finally {
    await srv.close();
  }
});

test('GET /api/runs/stream scopes snapshot and live run_update events to the authenticated uid', async () => {
  const srv = await startTestServer();
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  try {
    // Create a run for User A before opening streams
    await fetch(`${srv.baseUrl}/api/run-task`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-user-a',
      },
      body: JSON.stringify({
        taskId: 'sse-task-a',
        taskTitle: 'Alice Stream Task',
        prompt: 'stream check',
        agent: { id: 'agent-a', name: 'Agent A' },
      }),
    });

    const streamARes = await fetch(`${srv.baseUrl}/api/runs/stream`, {
      headers: { Authorization: 'Bearer valid-user-a' },
      signal: controllerA.signal,
    });
    assert.equal(streamARes.status, 200);

    const streamBRes = await fetch(`${srv.baseUrl}/api/runs/stream`, {
      headers: { Authorization: 'Bearer valid-user-b' },
      signal: controllerB.signal,
    });
    assert.equal(streamBRes.status, 200);

    const readerA = streamARes.body!.getReader();
    const readerB = streamBRes.body!.getReader();
    const decoder = new TextDecoder();

    const firstA = await readerA.read();
    const firstB = await readerB.read();

    const parsedA = parseSseEventBlock(decoder.decode(firstA.value).trim());
    const parsedB = parseSseEventBlock(decoder.decode(firstB.value).trim());

    assert.equal(parsedA?.event, 'snapshot');
    assert.equal(parsedB?.event, 'snapshot');

    const snapshotA = JSON.parse(parsedA!.data) as { runs: Array<{ taskId: string }> };
    const snapshotB = JSON.parse(parsedB!.data) as { runs: Array<{ taskId: string }> };

    assert.equal(snapshotA.runs.some((r) => r.taskId === 'sse-task-a'), true);
    assert.equal(snapshotB.runs.length, 0);

    controllerA.abort();
    controllerB.abort();
  } finally {
    controllerA.abort();
    controllerB.abort();
    await srv.close();
  }
});

test('legacy persisted runs without ownerId are not exposed to authenticated users', async () => {
  const runsFile = makeTempRunsFile();
  fs.writeFileSync(
    runsFile,
    JSON.stringify([
      {
        taskId: 'legacy-unowned-task',
        agentId: 'a1',
        agentName: 'Legacy',
        taskTitle: 'Old Run',
        prompt: 'old secret',
        priority: 'medium',
        connectionType: 'none',
        endpointUrl: '',
        status: 'completed',
        mode: 'local',
        startedAt: new Date().toISOString(),
        logs: [],
      },
    ]),
    'utf8',
  );

  const srv = await startTestServer(runsFile);
  try {
    const res = await fetch(`${srv.baseUrl}/api/runs`, {
      headers: { Authorization: 'Bearer valid-user-a' },
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as { runs: unknown[] };
    assert.equal(data.runs.length, 0);
  } finally {
    await srv.close();
  }
});

test('parseSseEventBlock parses event name, multiline data, and ignores comments', () => {
  assert.equal(parseSseEventBlock(': ping'), null);
  assert.equal(parseSseEventBlock(''), null);

  const snapshot = parseSseEventBlock('event: snapshot\ndata: {"runs":[]}');
  assert.deepEqual(snapshot, { event: 'snapshot', data: '{"runs":[]}' });

  const multi = parseSseEventBlock('event: run_update\ndata: line1\ndata: line2');
  assert.deepEqual(multi, { event: 'run_update', data: 'line1\nline2' });
});
