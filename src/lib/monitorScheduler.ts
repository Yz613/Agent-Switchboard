import type { PromptBatch } from './promptRuns';

export interface DueMonitor {
  batchId: string;
  subtaskId: string;
}

export function getDueMonitors(batches: PromptBatch[], now: number): DueMonitor[] {
  const due: DueMonitor[] = [];
  for (const batch of batches) {
    for (const subtask of batch.subtasks) {
      if (subtask.status !== 'monitoring' || subtask.monitor?.lastCheckAt == null) continue;
      if (subtask.monitor.lastCheckAt + subtask.monitor.intervalMs <= now) {
        due.push({ batchId: batch.id, subtaskId: subtask.id });
      }
    }
  }
  return due;
}

export function getNextMonitorDueAt(
  batches: PromptBatch[],
  excludeKeys?: ReadonlySet<string>,
): number | null {
  let earliest: number | null = null;
  for (const batch of batches) {
    for (const subtask of batch.subtasks) {
      if (subtask.status !== 'monitoring' || subtask.monitor?.lastCheckAt == null) continue;
      if (excludeKeys?.has(`${batch.id}:${subtask.id}`)) continue;
      const dueAt = subtask.monitor.lastCheckAt + subtask.monitor.intervalMs;
      if (earliest === null || dueAt < earliest) {
        earliest = dueAt;
      }
    }
  }
  return earliest;
}

export interface MonitorScheduleDeps {
  getBatches: () => PromptBatch[];
  onDue: (batchId: string, subtaskId: string) => void;
  now?: () => number;
  setTimeout?: (callback: () => void, delayMs: number) => number;
  clearTimeout?: (id: number) => void;
  isHidden?: () => boolean;
  addVisibilityListener?: (listener: () => void) => () => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export function createMonitorSchedule(deps: MonitorScheduleDeps): () => void {
  const nowFn = deps.now ?? (() => Date.now());
  const setTimeoutFn =
    deps.setTimeout ?? ((callback: () => void, delayMs: number) => window.setTimeout(callback, delayMs));
  const clearTimeoutFn = deps.clearTimeout ?? ((id: number) => window.clearTimeout(id));
  const isHiddenFn = deps.isHidden ?? (() => (typeof document !== 'undefined' ? document.hidden : false));
  const addVisibilityListener =
    deps.addVisibilityListener ??
    ((listener: () => void) => {
      if (typeof document === 'undefined') return () => {};
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    });

  const initialDueAt = getNextMonitorDueAt(deps.getBatches());
  if (initialDueAt === null) {
    return () => {};
  }

  let timerId: number | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeoutFn(timerId);
      timerId = null;
    }
  };

  const scheduleNext = (excludeKeys?: ReadonlySet<string>, minDelayMs = 0) => {
    if (disposed) return;
    clearTimer();
    const nextDueAt = getNextMonitorDueAt(deps.getBatches(), excludeKeys);
    if (nextDueAt === null) return;
    const rawDelay = Math.max(minDelayMs, nextDueAt - nowFn());
    const delay = Math.min(MAX_TIMEOUT_MS, rawDelay);
    timerId = setTimeoutFn(fireDue, delay);
  };

  const fireDue = () => {
    if (disposed) return;
    timerId = null;
    const currentNow = nowFn();
    const due = getDueMonitors(deps.getBatches(), currentNow);
    const firedKeys = new Set<string>();
    for (const item of due) {
      firedKeys.add(`${item.batchId}:${item.subtaskId}`);
      deps.onDue(item.batchId, item.subtaskId);
    }
    if (due.length > 0) {
      scheduleNext(firedKeys);
    } else {
      // Timer fired slightly early; wait at least 1ms before re-checking.
      scheduleNext(undefined, 1);
    }
  };

  const handleVisibilityChange = () => {
    if (disposed || isHiddenFn()) return;
    clearTimer();
    const currentNow = nowFn();
    const due = getDueMonitors(deps.getBatches(), currentNow);
    const firedKeys = new Set<string>();
    for (const item of due) {
      firedKeys.add(`${item.batchId}:${item.subtaskId}`);
      deps.onDue(item.batchId, item.subtaskId);
    }
    scheduleNext(firedKeys);
  };

  scheduleNext();
  const removeVisibilityListener = addVisibilityListener(handleVisibilityChange);

  return () => {
    disposed = true;
    clearTimer();
    removeVisibilityListener();
  };
}
