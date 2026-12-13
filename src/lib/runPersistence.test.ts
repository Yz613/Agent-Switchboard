import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createRunPersister, type RunPersisterFs } from './runPersistence';

interface TestRun {
  taskId: string;
  startedAt: string;
  status: string;
  output?: string;
}

function makeRun(index: number, timestampMs: number, outputBytes = 0): TestRun {
  return {
    taskId: `task-${index}`,
    startedAt: new Date(timestampMs).toISOString(),
    status: 'completed',
    ...(outputBytes > 0 ? { output: 'x'.repeat(outputBytes) } : {}),
  };
}

function makeTempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-persist-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('coalesces rapid schedule() bursts into a single compact JSON write', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>();

  let writeCount = 0;
  let renameCount = 0;
  const wrappedFs: RunPersisterFs = {
    writeFile: async (p, data, enc) => {
      writeCount += 1;
      await fs.promises.writeFile(p, data, enc);
    },
    rename: async (oldPath, newPath) => {
      renameCount += 1;
      await fs.promises.rename(oldPath, newPath);
    },
    unlink: (p) => fs.promises.unlink(p),
  };

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 40,
    fsPromises: wrappedFs,
  });
  t.after(() => persister.dispose());

  for (let i = 0; i < 30; i++) {
    runs.set(`task-${i}`, makeRun(i, 1_700_000_000_000 + i * 1000));
    persister.schedule();
  }

  // Wait for debounce + async write to complete
  await new Promise((resolve) => setTimeout(resolve, 120));
  await persister.flush();

  assert.equal(writeCount, 1);
  assert.equal(renameCount, 1);

  const raw = await fs.promises.readFile(filePath, 'utf8');
  assert.equal(raw.includes('\n'), false, 'persisted JSON should be compact (no pretty-print newlines)');
  const parsed = JSON.parse(raw) as TestRun[];
  assert.equal(parsed.length, 30);
  assert.equal(parsed[0].taskId, 'task-29');
  assert.equal(parsed[29].taskId, 'task-0');

  // Verify no leftover temp files
  const entries = await fs.promises.readdir(dir);
  assert.deepEqual(entries, ['.switchboard-runs.json']);
});

test('enforces single-flight ordering and runs one follow-up write when updated mid-flight', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>();

  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  let writeCalls = 0;
  let releaseFirstWrite: (() => void) | null = null;
  let firstWriteStartedResolve: (() => void) | null = null;
  const firstWriteStarted = new Promise<void>((resolve) => {
    firstWriteStartedResolve = resolve;
  });

  const controlledFs: RunPersisterFs = {
    writeFile: async (p, data, enc) => {
      writeCalls += 1;
      activeWrites += 1;
      maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
      try {
        if (writeCalls === 1) {
          firstWriteStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        await fs.promises.writeFile(p, data, enc);
      } finally {
        activeWrites -= 1;
      }
    },
    rename: (oldPath, newPath) => fs.promises.rename(oldPath, newPath),
    unlink: (p) => fs.promises.unlink(p),
  };

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 10,
    fsPromises: controlledFs,
  });
  t.after(() => persister.dispose());

  runs.set('task-1', makeRun(1, 1_700_000_001_000));
  persister.schedule();

  // Wait until the first write is in flight
  await firstWriteStarted;
  assert.equal(writeCalls, 1);

  // Queue multiple mutations while the first write is still in flight
  runs.set('task-2', makeRun(2, 1_700_000_002_000));
  persister.schedule();
  runs.set('task-3', makeRun(3, 1_700_000_003_000));
  persister.schedule();
  runs.set('task-4', makeRun(4, 1_700_000_004_000));
  persister.schedule();

  // Still only one write in flight
  assert.equal(writeCalls, 1);
  assert.equal(maxConcurrentWrites, 1);

  // Release the first write and await completion via flush()
  releaseFirstWrite!();
  await persister.flush();

  assert.equal(maxConcurrentWrites, 1, 'overlapping writes must never run concurrently');
  assert.equal(writeCalls, 2, 'mutations during in-flight write should coalesce into one follow-up write');

  const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as TestRun[];
  assert.deepEqual(
    parsed.map((r) => r.taskId),
    ['task-4', 'task-3', 'task-2', 'task-1'],
  );
});

test('cleans up temporary file and logs warning on atomic rename failure', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>([['task-1', makeRun(1, 1_700_000_001_000)]]);

  const warnings: { message: string; err: unknown }[] = [];
  let shouldFailRename = true;
  const failingFs: RunPersisterFs = {
    writeFile: (p, data, enc) => fs.promises.writeFile(p, data, enc),
    rename: async (oldPath, newPath) => {
      if (shouldFailRename) {
        throw new Error('simulated rename failure');
      }
      await fs.promises.rename(oldPath, newPath);
    },
    unlink: (p) => fs.promises.unlink(p),
  };

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 10,
    fsPromises: failingFs,
    warn: (message, err) => warnings.push({ message, err }),
  });
  t.after(() => persister.dispose());

  persister.schedule();
  await persister.flush();

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].message, 'Could not persist runs:');
  assert.match(String(warnings[0].err), /simulated rename failure/);

  // Temp file must be cleaned up
  const entriesAfterFailure = await fs.promises.readdir(dir);
  assert.deepEqual(entriesAfterFailure, []);

  // Subsequent writes should recover cleanly
  shouldFailRename = false;
  runs.set('task-2', makeRun(2, 1_700_000_002_000));
  persister.schedule();
  await persister.flush();

  const entriesAfterRecovery = await fs.promises.readdir(dir);
  assert.deepEqual(entriesAfterRecovery, ['.switchboard-runs.json']);
  const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as TestRun[];
  assert.equal(parsed.length, 2);
});

test('sorts runs by startedAt descending and enforces the 200-run cap', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>();

  // Insert 250 runs in scrambled timestamp order
  for (let i = 0; i < 250; i++) {
    const scrambledIndex = (i * 73) % 250;
    runs.set(`task-${scrambledIndex}`, makeRun(scrambledIndex, 1_700_000_000_000 + scrambledIndex * 1000));
  }

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 150,
  });
  t.after(() => persister.dispose());

  persister.schedule();
  await persister.flush();

  const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as TestRun[];
  assert.equal(parsed.length, 200);
  assert.equal(parsed[0].taskId, 'task-249');
  assert.equal(parsed[199].taskId, 'task-50');

  for (let i = 1; i < parsed.length; i++) {
    const prev = new Date(parsed[i - 1].startedAt).getTime();
    const curr = new Date(parsed[i].startedAt).getTime();
    assert.ok(prev >= curr, `expected descending order at index ${i}`);
  }
});

test('flush() persists immediately for shutdown and dispose() cancels pending timers', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>([['task-1', makeRun(1, 1_700_000_001_000)]]);

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 60_000,
  });

  persister.schedule();
  const start = performance.now();
  await persister.flush();
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 1000, `flush() should not wait for debounce timer (took ${elapsedMs.toFixed(2)} ms)`);
  const parsed = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as TestRun[];
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].taskId, 'task-1');

  // After dispose(), further schedule() calls are ignored and no write occurs
  persister.dispose();
  runs.set('task-2', makeRun(2, 1_700_000_002_000));
  persister.schedule();
  await persister.flush();

  const parsedAfterDispose = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as TestRun[];
  assert.equal(parsedAfterDispose.length, 1);
});

test('regression: schedule() never calls fs.writeFileSync and completes synchronously in under 1 ms at 200 runs', async (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, '.switchboard-runs.json');
  const runs = new Map<string, TestRun>();
  for (let i = 0; i < 200; i++) {
    runs.set(`task-${i}`, makeRun(i, 1_700_000_000_000 + i * 1000, 12 * 1024));
  }

  const writeFileSyncMock = t.mock.method(fs, 'writeFileSync');

  const persister = createRunPersister({
    filePath,
    getRuns: () => runs.values(),
    debounceMs: 150,
  });
  t.after(() => persister.dispose());

  // Measure synchronous blocking across 25 calls
  const durationsMs: number[] = [];
  for (let i = 0; i < 25; i++) {
    const t0 = performance.now();
    persister.schedule();
    durationsMs.push(performance.now() - t0);
  }

  durationsMs.sort((a, b) => a - b);
  const medianMs = durationsMs[Math.floor(durationsMs.length / 2)];
  const maxMs = durationsMs[durationsMs.length - 1];

  assert.equal(writeFileSyncMock.mock.callCount(), 0, 'schedule() must not call fs.writeFileSync');
  assert.ok(medianMs < 1, `expected median schedule() < 1 ms, got ${medianMs.toFixed(4)} ms`);
  assert.ok(maxMs < 5, `expected max schedule() < 5 ms, got ${maxMs.toFixed(4)} ms`);

  await persister.flush();
  assert.equal(writeFileSyncMock.mock.callCount(), 0, 'flush() must not call fs.writeFileSync');
});
