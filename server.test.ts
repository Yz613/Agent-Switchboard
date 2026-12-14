import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import {
  MAX_TASK_RUNS,
  PERSIST_DEBOUNCE_MS,
  RunExecutionStatus,
  TaskRunRecord,
  compareRunsByStartedAtDesc,
  configureRunPersistence,
  createApp,
  flushPersistedRuns,
  persistRuns,
  pruneTaskRuns,
  taskRuns,
  toRunSummary,
  updateRun,
} from './server.ts';

function makeRun(
  taskId: string,
  overrides: Partial<TaskRunRecord> = {},
): TaskRunRecord {
  return {
    taskId,
    agentId: 'agent-1',
    agentName: 'Researcher',
    taskTitle: `Task ${taskId}`,
    prompt: `Prompt for ${taskId}`,
    priority: 'medium',
    connectionType: 'none',
    endpointUrl: '',
    status: 'completed',
    mode: 'local',
    startedAt: '2026-01-01T00:00:00.000Z',
    output: `Output for ${taskId}`,
    logs: [{ at: '2026-01-01T00:00:00.000Z', message: 'Started' }],
    ...overrides,
  };
}

let tempDir = '';
let tempRunsFile = '';

beforeEach(async () => {
  await flushPersistedRuns();
  taskRuns.clear();
  tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'switchboard-runs-test-'));
  tempRunsFile = path.join(tempDir, '.switchboard-runs.json');
  configureRunPersistence({ filePath: tempRunsFile, debounceMs: 40 });
});

afterEach(async () => {
  await flushPersistedRuns();
  taskRuns.clear();
  configureRunPersistence({ debounceMs: PERSIST_DEBOUNCE_MS });
  if (tempDir) {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

test('debounced atomic writes coalesce rapid updates and write compact JSON', async () => {
  for (let i = 0; i < 5; i++) {
    const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    updateRun(makeRun(`task-${i}`, { startedAt, output: `payload-${i}` }));
  }

  // Should not have written synchronously before the debounce window
  assert.equal(fs.existsSync(tempRunsFile), false);

  await new Promise((resolve) => setTimeout(resolve, 120));
  await flushPersistedRuns();

  assert.equal(fs.existsSync(tempRunsFile), true);
  assert.equal(fs.existsSync(`${tempRunsFile}.tmp`), false);

  const raw = await fs.promises.readFile(tempRunsFile, 'utf8');
  assert.equal(raw.includes('\n  '), false, 'persisted JSON should be compact without indentation');

  const parsed = JSON.parse(raw) as TaskRunRecord[];
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0].taskId, 'task-4');
  assert.equal(parsed[4].taskId, 'task-0');
});

test('overlapping flushes queue cleanly and persist the latest mutation', async () => {
  taskRuns.set('task-a', makeRun('task-a', { startedAt: '2026-01-01T00:00:01.000Z', output: 'v1' }));
  persistRuns();

  const firstFlush = flushPersistedRuns();
  // Mutate while the first flush is in flight
  taskRuns.set('task-a', makeRun('task-a', { startedAt: '2026-01-01T00:00:01.000Z', output: 'v2' }));
  taskRuns.set('task-b', makeRun('task-b', { startedAt: '2026-01-01T00:00:02.000Z', output: 'new' }));
  persistRuns();

  await firstFlush;
  await flushPersistedRuns();

  const parsed = JSON.parse(await fs.promises.readFile(tempRunsFile, 'utf8')) as TaskRunRecord[];
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].taskId, 'task-b');
  assert.equal(parsed[1].taskId, 'task-a');
  assert.equal(parsed[1].output, 'v2');
});

test('pruneTaskRuns caps at 200 entries and evicts oldest terminal runs while preserving active runs', () => {
  const activeStatuses: RunExecutionStatus[] = ['running', 'queued', 'running', 'queued', 'running'];
  for (let i = 0; i < activeStatuses.length; i++) {
    const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    taskRuns.set(`active-${i}`, makeRun(`active-${i}`, { status: activeStatuses[i], startedAt }));
  }

  const terminalStatuses: RunExecutionStatus[] = ['completed', 'failed', 'cancelled', 'launched'];
  for (let i = 0; i < 205; i++) {
    const startedAt = new Date(Date.UTC(2026, 0, 1, 1, 0, i)).toISOString();
    const status = terminalStatuses[i % terminalStatuses.length];
    taskRuns.set(`term-${i}`, makeRun(`term-${i}`, { status, startedAt }));
  }

  assert.equal(taskRuns.size, 210);
  pruneTaskRuns(MAX_TASK_RUNS);
  assert.equal(taskRuns.size, MAX_TASK_RUNS);

  // All 5 active runs remain even though their startedAt is older than all terminal runs
  for (let i = 0; i < activeStatuses.length; i++) {
    assert.equal(taskRuns.has(`active-${i}`), true, `active-${i} should be preserved`);
  }

  // The 10 oldest terminal runs (term-0 .. term-9) should be evicted
  for (let i = 0; i < 10; i++) {
    assert.equal(taskRuns.has(`term-${i}`), false, `term-${i} should be evicted`);
  }

  // The remaining 195 newest terminal runs (term-10 .. term-204) should be retained
  for (let i = 10; i < 205; i++) {
    assert.equal(taskRuns.has(`term-${i}`), true, `term-${i} should be retained`);
  }
});

test('compareRunsByStartedAtDesc and toRunSummary handle ISO timestamps and omit output', () => {
  const older = makeRun('older', { startedAt: '2026-01-01T00:00:00.000Z', output: 'hello' });
  const newer = makeRun('newer', { startedAt: '2026-01-01T00:05:00.000Z', output: 'world' });
  const sorted = [older, newer].sort(compareRunsByStartedAtDesc);
  assert.deepEqual(
    sorted.map((r) => r.taskId),
    ['newer', 'older'],
  );

  const summary = toRunSummary(newer);
  assert.equal('output' in summary, false);
  assert.equal(summary.taskId, 'newer');
  assert.equal(newer.output, 'world');
});

test('GET /api/runs and SSE snapshot omit output while GET /api/runs/:taskId and run_update include it', async () => {
  const largeOutput = 'x'.repeat(12_000);
  taskRuns.set(
    'run-old',
    makeRun('run-old', { startedAt: '2026-01-01T00:00:01.000Z', output: largeOutput }),
  );
  taskRuns.set(
    'run-new',
    makeRun('run-new', { startedAt: '2026-01-01T00:00:02.000Z', output: largeOutput }),
  );

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. GET /api/runs omits output and sorts newest-first
    const listRes = await fetch(`${baseUrl}/api/runs`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { runs: TaskRunRecord[] };
    assert.deepEqual(
      listJson.runs.map((r) => r.taskId),
      ['run-new', 'run-old'],
    );
    for (const run of listJson.runs) {
      assert.equal('output' in run, false, 'GET /api/runs should omit output');
    }

    // 2. GET /api/runs/:taskId returns full output
    const detailRes = await fetch(`${baseUrl}/api/runs/run-new`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as { run: TaskRunRecord };
    assert.equal(detailJson.run.taskId, 'run-new');
    assert.equal(detailJson.run.output, largeOutput);

    // 3. GET /api/runs/:unknown returns 404
    const missingRes = await fetch(`${baseUrl}/api/runs/does-not-exist`);
    assert.equal(missingRes.status, 404);

    // 4. GET /api/runs/stream emits snapshot without output, and run_update with full output
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/runs/stream`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    let buffer = '';
    const readNextFrame = async (): Promise<{ event: string; data: unknown }> => {
      while (true) {
        const idx = buffer.indexOf('\n\n');
        if (idx !== -1) {
          const rawFrame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = '';
          let dataStr = '';
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7).trim();
            if (line.startsWith('data: ')) dataStr += line.slice(6);
          }
          if (event) {
            return { event, data: JSON.parse(dataStr) };
          }
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE stream closed before expected frame');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    const snapshotFrame = await readNextFrame();
    assert.equal(snapshotFrame.event, 'snapshot');
    const snapshotData = snapshotFrame.data as { runs: TaskRunRecord[] };
    assert.equal(snapshotData.runs.length, 2);
    for (const run of snapshotData.runs) {
      assert.equal('output' in run, false, 'SSE snapshot should omit output');
    }

    const updated = makeRun('run-live', {
      startedAt: '2026-01-01T00:00:03.000Z',
      status: 'completed',
      output: 'live full output',
    });
    updateRun(updated, 'Finished');

    const updateFrame = await readNextFrame();
    assert.equal(updateFrame.event, 'run_update');
    const updateData = updateFrame.data as { run: TaskRunRecord };
    assert.equal(updateData.run.taskId, 'run-live');
    assert.equal(updateData.run.output, 'live full output');

    controller.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('POST /api/bus/send stores the user message and a local agent replies', async () => {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const channelId = `bus-test-${Date.now()}`;

  try {
    const sendRes = await fetch(`${baseUrl}/api/bus/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channelId,
        content: 'Hello from the test bench',
        senderName: 'Tester',
        agents: [
          {
            id: 'fo',
            name: 'Fo',
            tagline: 'Buys things',
            description: 'Real-world errands outside Switchboard.',
            capabilities: ['Purchases'],
            connectionType: 'mcp',
            endpointUrl: 'https://mcp.api.wajo.ai/fo',
          },
          {
            id: 'local-1',
            name: 'Desk Agent',
            tagline: 'Local only',
            description: 'Not connected',
            capabilities: ['Notes'],
            connectionType: 'none',
            endpointUrl: '',
          },
        ],
      }),
    });
    assert.equal(sendRes.status, 202);
    const sent = (await sendRes.json()) as {
      ok: boolean;
      userMessage: { content: string; channelId: string };
    };
    assert.equal(sent.ok, true);
    assert.equal(sent.userMessage.content, 'Hello from the test bench');
    assert.equal(sent.userMessage.channelId, channelId);

    let agentReply = '';
    for (let i = 0; i < 20; i += 1) {
      const listRes = await fetch(`${baseUrl}/api/bus/messages?channelId=${encodeURIComponent(channelId)}`);
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()) as {
        messages: { senderType: string; content: string; status: string }[];
      };
      const reply = list.messages.find((m) => m.senderType === 'agent' && m.status === 'complete');
      if (reply) {
        agentReply = reply.content;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.match(agentReply, /Desk Agent received your message/);
    assert.match(agentReply, /isn't connected/);
    assert.doesNotMatch(agentReply, /Discovering MCP/);

    const clearRes = await fetch(`${baseUrl}/api/bus/channels/${encodeURIComponent(channelId)}/clear`, {
      method: 'POST',
    });
    assert.equal(clearRes.status, 200);
    const after = await fetch(`${baseUrl}/api/bus/messages?channelId=${encodeURIComponent(channelId)}`);
    const afterJson = (await after.json()) as { messages: unknown[] };
    assert.equal(afterJson.messages.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
