import assert from 'node:assert/strict';
import test from 'node:test';
import { createMonitorSchedule, getDueMonitors, getNextMonitorDueAt } from './monitorScheduler';
import type { LiveSubtask, PromptBatch } from './promptRuns';

function makeSubtask(overrides: Partial<LiveSubtask> = {}): LiveSubtask {
  return {
    id: overrides.id ?? 'sub-1',
    title: 'Monitor news',
    instruction: 'Monitor news about X',
    kind: 'news',
    inputs: [],
    successCondition: 'Feed checked',
    dependsOn: [],
    requiresApproval: false,
    approvalReason: null,
    approved: true,
    isMonitor: true,
    agentId: 'agent-1',
    agentName: 'RSS News',
    connectionType: 'mcp',
    endpointUrl: 'https://news.example.com/mcp',
    authRequired: false,
    mode: 'mcp',
    score: 90,
    rationale: 'Best match',
    launchUrl: null,
    status: 'monitoring',
    blockKind: null,
    blockedReason: null,
    unblockAction: null,
    lastStep: 'Watching feed.',
    startedAt: 1_000,
    resultText: '',
    resultLinks: [],
    tools: [],
    approval: null,
    monitor: {
      intervalMs: 60_000,
      lastCheckAt: 10_000,
      newCount: 0,
      seenIds: [],
      latestItems: [],
    },
    ...overrides,
  };
}

function makeBatch(id: string, subtasks: LiveSubtask[]): PromptBatch {
  return {
    id,
    prompt: 'Monitor news',
    priority: 'medium',
    createdAt: 1_000,
    subtasks,
  };
}

interface FakeTimerEnv {
  now: number;
  hidden: boolean;
  timers: Map<number, { callback: () => void; delayMs: number; fireAt: number }>;
  clearedIds: number[];
  visibilityListeners: Set<() => void>;
  scheduledCount: number;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (id: number) => void;
  addVisibilityListener: (listener: () => void) => () => void;
  advanceTo: (targetNow: number) => void;
  setHidden: (nextHidden: boolean) => void;
}

function createFakeTimerEnv(startNow: number): FakeTimerEnv {
  let nextId = 1;
  const env: FakeTimerEnv = {
    now: startNow,
    hidden: false,
    timers: new Map(),
    clearedIds: [],
    visibilityListeners: new Set(),
    scheduledCount: 0,
    setTimeout(callback, delayMs) {
      const id = nextId++;
      env.scheduledCount += 1;
      env.timers.set(id, { callback, delayMs, fireAt: env.now + delayMs });
      return id;
    },
    clearTimeout(id) {
      env.clearedIds.push(id);
      env.timers.delete(id);
    },
    addVisibilityListener(listener) {
      env.visibilityListeners.add(listener);
      return () => {
        env.visibilityListeners.delete(listener);
      };
    },
    advanceTo(targetNow) {
      env.now = targetNow;
      for (const [id, entry] of [...env.timers.entries()]) {
        if (entry.fireAt <= env.now) {
          env.timers.delete(id);
          entry.callback();
        }
      }
    },
    setHidden(nextHidden) {
      env.hidden = nextHidden;
      for (const listener of [...env.visibilityListeners]) {
        listener();
      }
    },
  };
  return env;
}

test('schedules no timer and registers no listener when no monitoring subtasks exist', () => {
  const env = createFakeTimerEnv(50_000);
  const batches: PromptBatch[] = [
    makeBatch('b1', [
      makeSubtask({ id: 'done-1', status: 'done', monitor: null }),
      makeSubtask({ id: 'running-1', status: 'running' }),
      makeSubtask({
        id: 'mon-no-check',
        status: 'monitoring',
        monitor: { intervalMs: 60_000, lastCheckAt: null, newCount: 0, seenIds: [], latestItems: [] },
      }),
    ]),
  ];

  const triggered: Array<[string, string]> = [];
  const dispose = createMonitorSchedule({
    getBatches: () => batches,
    onDue: (batchId, subtaskId) => triggered.push([batchId, subtaskId]),
    now: () => env.now,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    isHidden: () => env.hidden,
    addVisibilityListener: env.addVisibilityListener,
  });

  assert.equal(getNextMonitorDueAt(batches), null);
  assert.equal(env.scheduledCount, 0);
  assert.equal(env.timers.size, 0);
  assert.equal(env.visibilityListeners.size, 0);
  assert.equal(triggered.length, 0);
  dispose();
});

test('schedules a single setTimeout for the earliest lastCheckAt + intervalMs and triggers due subtasks', () => {
  const env = createFakeTimerEnv(20_000);
  const batches: PromptBatch[] = [
    makeBatch('b1', [
      makeSubtask({
        id: 'slow',
        monitor: { intervalMs: 15 * 60_000, lastCheckAt: 10_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
      makeSubtask({
        id: 'fast',
        monitor: { intervalMs: 60_000, lastCheckAt: 15_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
    ]),
  ];

  const triggered: Array<[string, string]> = [];
  const dispose = createMonitorSchedule({
    getBatches: () => batches,
    onDue: (batchId, subtaskId) => {
      triggered.push([batchId, subtaskId]);
    },
    now: () => env.now,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    isHidden: () => env.hidden,
    addVisibilityListener: env.addVisibilityListener,
  });

  // Earliest due is fast: 15_000 + 60_000 = 75_000 -> delay = 55_000
  assert.equal(env.timers.size, 1);
  const [firstTimer] = [...env.timers.values()];
  assert.equal(firstTimer.delayMs, 55_000);

  // Advance to 75_000 -> fast triggers, then next timer is scheduled for slow (910_000 - 75_000 = 835_000)
  env.advanceTo(75_000);
  assert.deepEqual(triggered, [['b1', 'fast']]);
  assert.equal(env.timers.size, 1);
  const [secondTimer] = [...env.timers.values()];
  assert.equal(secondTimer.delayMs, 910_000 - 75_000);

  dispose();
  assert.equal(env.timers.size, 0);
  assert.equal(env.visibilityListeners.size, 0);
});

test('reschedules timer when intervalMs changes', () => {
  const env = createFakeTimerEnv(20_000);
  let batches: PromptBatch[] = [
    makeBatch('b1', [
      makeSubtask({
        id: 'mon-1',
        monitor: { intervalMs: 15 * 60_000, lastCheckAt: 10_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
    ]),
  ];

  const triggered: Array<[string, string]> = [];
  const schedule = () =>
    createMonitorSchedule({
      getBatches: () => batches,
      onDue: (batchId, subtaskId) => triggered.push([batchId, subtaskId]),
      now: () => env.now,
      setTimeout: env.setTimeout,
      clearTimeout: env.clearTimeout,
      isHidden: () => env.hidden,
      addVisibilityListener: env.addVisibilityListener,
    });

  let dispose = schedule();
  assert.equal(env.timers.size, 1);
  assert.equal([...env.timers.values()][0].delayMs, 890_000);

  // Change intervalMs from 15 minutes to 1 minute -> dispose old effect and re-run
  batches = [
    makeBatch('b1', [
      makeSubtask({
        id: 'mon-1',
        monitor: { intervalMs: 60_000, lastCheckAt: 10_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
    ]),
  ];
  dispose();
  dispose = schedule();

  assert.equal(env.timers.size, 1);
  // New due is 10_000 + 60_000 = 70_000 -> delay = 50_000
  assert.equal([...env.timers.values()][0].delayMs, 50_000);
  assert.equal(env.clearedIds.length, 1);

  env.advanceTo(70_000);
  assert.deepEqual(triggered, [['b1', 'mon-1']]);
  dispose();
});

test('visibilitychange runs overdue monitors immediately on return and reschedules remaining monitors', () => {
  const env = createFakeTimerEnv(20_000);
  const batches: PromptBatch[] = [
    makeBatch('b1', [
      makeSubtask({
        id: 'overdue',
        monitor: { intervalMs: 60_000, lastCheckAt: 10_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
      makeSubtask({
        id: 'later',
        monitor: { intervalMs: 15 * 60_000, lastCheckAt: 10_000, newCount: 0, seenIds: [], latestItems: [] },
      }),
    ]),
  ];

  const triggered: Array<[string, string]> = [];
  const dispose = createMonitorSchedule({
    getBatches: () => batches,
    onDue: (batchId, subtaskId) => triggered.push([batchId, subtaskId]),
    now: () => env.now,
    setTimeout: env.setTimeout,
    clearTimeout: env.clearTimeout,
    isHidden: () => env.hidden,
    addVisibilityListener: env.addVisibilityListener,
  });

  // Tab becomes hidden and time jumps past the overdue monitor's due timestamp (70_000) without timer firing
  env.setHidden(true);
  env.now = 100_000;
  assert.equal(triggered.length, 0);

  // Tab becomes visible again -> overdue monitor runs immediately and later monitor is rescheduled
  env.setHidden(false);
  assert.deepEqual(triggered, [['b1', 'overdue']]);
  assert.equal(getDueMonitors(batches, 100_000).length, 1);
  assert.equal(env.timers.size, 1);
  assert.equal([...env.timers.values()][0].delayMs, 910_000 - 100_000);

  dispose();
});
