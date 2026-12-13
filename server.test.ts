import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, afterEach, before, beforeEach } from 'node:test';
import {
  MAX_TASK_RUNS,
  PERSIST_DEBOUNCE_MS,
  RunExecutionStatus,
  TaskRunRecord,
  compareRunsByStartedAtDesc,
  configureRunPersistence,
  createApiApp,
  createApp,
  flushPersistedRuns,
  persistRuns,
  pruneTaskRuns,
  taskRuns,
  toRunSummary,
  toTaskRunSummary,
  updateRun,
  upsertTaskRun,
} from './server.ts';

function makeIndexedRun(
  index: number,
  overrides: Partial<TaskRunRecord> = {},
): TaskRunRecord {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  const completedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index + 1)).toISOString();
  return {
    taskId: `task-${index}`,
    agentId: `agent-${index % 5}`,
    agentName: `Agent ${index % 5}`,
    taskTitle: `Task Title ${index}`,
    prompt: `Prompt payload for task ${index} ${'x'.repeat(200)}`,
    priority: 'medium',
    connectionType: 'none',
    endpointUrl: '',
    status: 'completed',
    mode: 'local',
    startedAt,
    completedAt,
    durationMs: 1000,
    output: `Output payload for task ${index} ${'y'.repeat(500)}`,
    logs: [
      { at: startedAt, message: `Started task ${index}` },
      { at: completedAt, message: `Completed task ${index}` },
    ],
    ...overrides,
  };
}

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

let server: http.Server;
let baseUrl = '';
let tempDir = '';
let tempRunsFile = '';

before(async () => {
  const app = createApiApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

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

test('upsertTaskRun caps taskRuns at MAX_TASK_RUNS (200) by evicting oldest terminal runs', () => {
  assert.equal(MAX_TASK_RUNS, 200);

  for (let i = 0; i < 250; i += 1) {
    upsertTaskRun(makeIndexedRun(i));
  }

  assert.equal(taskRuns.size, 200);
  // Oldest 50 runs (0..49) should be evicted
  for (let i = 0; i < 50; i += 1) {
    assert.equal(taskRuns.has(`task-${i}`), false, `expected task-${i} to be evicted`);
  }
  // Newest 200 runs (50..249) should remain
  for (let i = 50; i < 250; i += 1) {
    assert.equal(taskRuns.has(`task-${i}`), true, `expected task-${i} to be retained`);
  }
});

test('upsertTaskRun protects active running and queued runs from eviction', () => {
  // Insert oldest active runs first
  upsertTaskRun(makeIndexedRun(0, { taskId: 'active-running', status: 'running', completedAt: undefined }));
  upsertTaskRun(makeIndexedRun(1, { taskId: 'active-queued', status: 'queued', completedAt: undefined }));

  // Insert 205 newer terminal runs
  for (let i = 2; i < 207; i += 1) {
    upsertTaskRun(makeIndexedRun(i, { status: i % 2 === 0 ? 'completed' : 'failed' }));
  }

  assert.equal(taskRuns.size, 200);
  assert.equal(taskRuns.has('active-running'), true);
  assert.equal(taskRuns.has('active-queued'), true);

  // Oldest 7 terminal runs (indices 2..8) should be evicted instead of the active runs
  for (let i = 2; i < 9; i += 1) {
    assert.equal(taskRuns.has(`task-${i}`), false, `expected terminal task-${i} to be evicted`);
  }
  assert.equal(taskRuns.has('task-9'), true);
  assert.equal(taskRuns.has('task-206'), true);
});

test('toTaskRunSummary preserves metadata fields and omits output, prompt, and logs', () => {
  const fullRun = makeIndexedRun(1, {
    error: 'Timeout occurred',
    pipelineId: 'pipe-1',
    pipelineStep: 2,
    pipelineTotal: 3,
  });

  const summary = toTaskRunSummary(fullRun);

  assert.deepEqual(summary, {
    taskId: fullRun.taskId,
    agentId: fullRun.agentId,
    agentName: fullRun.agentName,
    taskTitle: fullRun.taskTitle,
    priority: fullRun.priority,
    connectionType: fullRun.connectionType,
    endpointUrl: fullRun.endpointUrl,
    status: fullRun.status,
    mode: fullRun.mode,
    startedAt: fullRun.startedAt,
    completedAt: fullRun.completedAt,
    durationMs: fullRun.durationMs,
    error: 'Timeout occurred',
    pipelineId: 'pipe-1',
    pipelineStep: 2,
    pipelineTotal: 3,
  });
  assert.equal('output' in summary, false);
  assert.equal('prompt' in summary, false);
  assert.equal('logs' in summary, false);
});

test('GET /api/runs returns sorted summary records without output, prompt, or logs', async () => {
  upsertTaskRun(makeIndexedRun(1));
  upsertTaskRun(makeIndexedRun(2));

  const res = await fetch(`${baseUrl}/api/runs`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { runs: Record<string, unknown>[] };

  assert.equal(body.runs.length, 2);
  assert.equal(body.runs[0].taskId, 'task-2');
  assert.equal(body.runs[1].taskId, 'task-1');

  for (const run of body.runs) {
    assert.equal('output' in run, false);
    assert.equal('prompt' in run, false);
    assert.equal('logs' in run, false);
    assert.equal(typeof run.status, 'string');
    assert.equal(typeof run.startedAt, 'string');
  }
});

test('GET /api/runs/stream emits snapshot event with projected summaries', async () => {
  upsertTaskRun(makeIndexedRun(10));
  upsertTaskRun(makeIndexedRun(20));

  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/api/runs/stream`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (!buffer.includes('\n\n')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  controller.abort();

  const frame = buffer.split('\n\n')[0];
  assert.match(frame, /^event: snapshot\n/);
  const dataLine = frame
    .split('\n')
    .find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'expected data line in snapshot SSE frame');

  const payload = JSON.parse(dataLine.slice('data: '.length)) as {
    runs: Record<string, unknown>[];
  };
  assert.equal(payload.runs.length, 2);
  assert.equal(payload.runs[0].taskId, 'task-20');
  assert.equal(payload.runs[1].taskId, 'task-10');
  for (const run of payload.runs) {
    assert.equal('output' in run, false);
    assert.equal('prompt' in run, false);
    assert.equal('logs' in run, false);
  }
});

test('GET /api/runs/:taskId returns full record for retained runs and 404 for evicted or missing runs', async () => {
  for (let i = 0; i < 205; i += 1) {
    upsertTaskRun(makeIndexedRun(i));
  }

  // Retained run returns full record with prompt, output, and logs
  const okRes = await fetch(`${baseUrl}/api/runs/task-204`);
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { run: TaskRunRecord };
  assert.equal(okBody.run.taskId, 'task-204');
  assert.match(okBody.run.prompt, /Prompt payload for task 204/);
  assert.match(okBody.run.output ?? '', /Output payload for task 204/);
  assert.equal(okBody.run.logs.length, 2);

  // Evicted run returns 404
  const evictedRes = await fetch(`${baseUrl}/api/runs/task-0`);
  assert.equal(evictedRes.status, 404);

  // Unknown run returns 404
  const missingRes = await fetch(`${baseUrl}/api/runs/does-not-exist`);
  assert.equal(missingRes.status, 404);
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
  const localServer = http.createServer(app);
  await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const address = localServer.address();
  assert.ok(address && typeof address !== 'string');
  const localBaseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. GET /api/runs omits output and sorts newest-first
    const listRes = await fetch(`${localBaseUrl}/api/runs`);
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
    const detailRes = await fetch(`${localBaseUrl}/api/runs/run-new`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as { run: TaskRunRecord };
    assert.equal(detailJson.run.taskId, 'run-new');
    assert.equal(detailJson.run.output, largeOutput);

    // 3. GET /api/runs/:unknown returns 404
    const missingRes = await fetch(`${localBaseUrl}/api/runs/does-not-exist`);
    assert.equal(missingRes.status, 404);

    // 4. GET /api/runs/stream emits snapshot without output, and run_update with full output
    const controller = new AbortController();
    const sseRes = await fetch(`${localBaseUrl}/api/runs/stream`, { signal: controller.signal });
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
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
  }
});
