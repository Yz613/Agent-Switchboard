import assert from 'node:assert/strict';
import test from 'node:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { ElapsedTime, PromptBoard } from './PromptBoard';
import type { LiveSubtask, PromptBatch } from '../lib/promptRuns';

interface TestDomEnv {
  win: Window;
  container: HTMLElement;
  root: Root;
  activeIntervals: Map<number, { callback: () => void; delayMs: number }>;
  clearedIntervals: number[];
  setNow: (ms: number) => void;
  tickInterval: (deltaMs: number) => void;
  setHidden: (hidden: boolean) => void;
  cleanup: () => void;
}

function setupDomEnv(initialNow: number): TestDomEnv {
  const win = new Window();
  const prevGlobals: Record<string, unknown> = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    Event: globalThis.Event,
    sessionStorage: globalThis.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  const originalDateNow = Date.now;

  let currentNow = initialNow;
  let nextIntervalId = 1;
  const activeIntervals = new Map<number, { callback: () => void; delayMs: number }>();
  const clearedIntervals: number[] = [];
  let hidden = false;

  Object.defineProperty(win.document, 'hidden', {
    get: () => hidden,
    configurable: true,
  });

  win.setInterval = ((callback: () => void, delayMs = 0) => {
    const id = nextIntervalId++;
    activeIntervals.set(id, { callback, delayMs });
    return id;
  }) as unknown as typeof win.setInterval;

  win.clearInterval = ((id: number) => {
    clearedIntervals.push(id);
    activeIntervals.delete(id);
  }) as unknown as typeof win.clearInterval;

  Date.now = () => currentNow;

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    Event: win.Event,
    sessionStorage: win.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  return {
    win,
    container: container as unknown as HTMLElement,
    root,
    activeIntervals,
    clearedIntervals,
    setNow(ms: number) {
      currentNow = ms;
    },
    tickInterval(deltaMs: number) {
      currentNow += deltaMs;
      for (const entry of [...activeIntervals.values()]) {
        entry.callback();
      }
    },
    setHidden(nextHidden: boolean) {
      hidden = nextHidden;
      win.document.dispatchEvent(new win.Event('visibilitychange'));
    },
    cleanup() {
      act(() => {
        root.unmount();
      });
      Date.now = originalDateNow;
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, {
            value,
            configurable: true,
            writable: true,
          });
        }
      }
      win.close();
    },
  };
}

function makeBatch(status: LiveSubtask['status'], startedAt: number | null): PromptBatch[] {
  return [
    {
      id: 'batch-1',
      prompt: 'Find me a new job',
      priority: 'medium',
      createdAt: 1_000,
      subtasks: [
        {
          id: 'sub-1',
          title: 'Search jobs',
          instruction: 'Find staff roles',
          kind: 'jobs',
          inputs: [],
          successCondition: 'Jobs listed',
          dependsOn: [],
          requiresApproval: false,
          approvalReason: null,
          approved: true,
          isMonitor: false,
          agentId: 'agent-1',
          agentName: 'Himalayas',
          connectionType: 'mcp',
          endpointUrl: 'https://himalayas.example.com/mcp',
          authRequired: false,
          mode: 'mcp',
          score: 95,
          rationale: 'Best job executor',
          launchUrl: null,
          status,
          blockKind: null,
          blockedReason: null,
          unblockAction: null,
          lastStep: status === 'running' ? 'Calling search_jobs.' : 'Result is on this card.',
          startedAt,
          resultText: '',
          resultLinks: [],
          tools: [],
          approval: null,
          monitor: null,
        },
      ],
    },
  ];
}

const noop = () => {};

test('ElapsedTime ticks every second, pauses when hidden, refreshes on visibilitychange, and clears interval on unmount', () => {
  const env = setupDomEnv(10_000);
  try {
    act(() => {
      env.root.render(<ElapsedTime startedAt={10_000} />);
    });

    assert.equal(env.container.textContent, '0:00');
    assert.equal(env.activeIntervals.size, 1);
    assert.equal([...env.activeIntervals.values()][0].delayMs, 1000);

    act(() => {
      env.tickInterval(1000);
    });
    assert.equal(env.container.textContent, '0:01');

    act(() => {
      env.tickInterval(1000);
    });
    assert.equal(env.container.textContent, '0:02');

    // Hide tab -> interval paused
    act(() => {
      env.setHidden(true);
    });
    assert.equal(env.activeIntervals.size, 0);

    // Advance clock while hidden, then return to visible -> updates immediately and restarts interval
    env.setNow(17_000);
    act(() => {
      env.setHidden(false);
    });
    assert.equal(env.container.textContent, '0:07');
    assert.equal(env.activeIntervals.size, 1);

    // Unmount -> interval cleared
    act(() => {
      env.root.unmount();
    });
    assert.equal(env.activeIntervals.size, 0);
  } finally {
    env.cleanup();
  }
});

test('PromptBoard mounts ElapsedTime only while running, isolates ticks from parent, and clears interval when status leaves running', () => {
  const env = setupDomEnv(50_000);
  let parentRenders = 0;

  function TestHost({ status }: { status: LiveSubtask['status'] }) {
    parentRenders += 1;
    return (
      <PromptBoard
        batches={makeBatch(status, 50_000)}
        tokenEpoch={0}
        onApprove={noop}
        onReconfirm={noop}
        onOpenLaunch={noop}
        onRetry={noop}
        onContinue={noop}
        onDiscover={noop}
        onCheckNow={noop}
        onInterval={noop}
        onDismiss={noop}
        hasToken={() => false}
        onSaveToken={noop}
        onRemoveToken={noop}
      />
    );
  }

  try {
    act(() => {
      env.root.render(<TestHost status="running" />);
    });

    assert.equal(parentRenders, 1);
    assert.equal(env.activeIntervals.size, 1);
    assert.match(env.container.textContent || '', /0:00 · Calling search_jobs\./);

    // Tick 5 seconds: ElapsedTime updates, parent & PromptBoard do NOT re-render
    for (let i = 1; i <= 5; i += 1) {
      act(() => {
        env.tickInterval(1000);
      });
    }
    assert.match(env.container.textContent || '', /0:05 · Calling search_jobs\./);
    assert.equal(parentRenders, 1);

    // Transition status from 'running' to 'done' -> ElapsedTime unmounts and clears interval
    act(() => {
      env.root.render(<TestHost status="done" />);
    });
    assert.equal(parentRenders, 2);
    assert.equal(env.activeIntervals.size, 0);
    assert.doesNotMatch(env.container.textContent || '', /0:05 ·/);
    assert.match(env.container.textContent || '', /Result is on this card\./);
  } finally {
    env.cleanup();
  }
});
