import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before, beforeEach } from 'node:test';
import type { AddressInfo } from 'node:net';
import {
  MAX_TASK_RUNS,
  TaskRunRecord,
  createApiApp,
  taskRuns,
  toTaskRunSummary,
  upsertTaskRun,
} from './server.ts';

function makeRun(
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

let server: http.Server;
let baseUrl = '';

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

beforeEach(() => {
  taskRuns.clear();
});

test('upsertTaskRun caps taskRuns at MAX_TASK_RUNS (200) by evicting oldest terminal runs', () => {
  assert.equal(MAX_TASK_RUNS, 200);

  for (let i = 0; i < 250; i += 1) {
    upsertTaskRun(makeRun(i));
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
  upsertTaskRun(makeRun(0, { taskId: 'active-running', status: 'running', completedAt: undefined }));
  upsertTaskRun(makeRun(1, { taskId: 'active-queued', status: 'queued', completedAt: undefined }));

  // Insert 205 newer terminal runs
  for (let i = 2; i < 207; i += 1) {
    upsertTaskRun(makeRun(i, { status: i % 2 === 0 ? 'completed' : 'failed' }));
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
  const fullRun = makeRun(1, {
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
  upsertTaskRun(makeRun(1));
  upsertTaskRun(makeRun(2));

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
  upsertTaskRun(makeRun(10));
  upsertTaskRun(makeRun(20));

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
    upsertTaskRun(makeRun(i));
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
