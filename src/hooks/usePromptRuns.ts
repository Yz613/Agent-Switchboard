import { useEffect, useRef, useState } from 'react';
import { clearMcpToken, hasMcpToken, mcpTokenKey, readMcpToken, saveMcpToken } from '../lib/mcpTokens';
import { createMonitorSchedule } from '../lib/monitorScheduler';
import { buildToolArguments, extractFeedItems, pickTool, type RoutePlan } from '../lib/switchboardRouter';
import {
  applyMonitorItems,
  attemptSpendApproval,
  createBatch,
  guardMcpSubtaskForRoster,
  reconfirmSpend,
  resettleBatch,
  type LiveSubtask,
  type PromptBatch,
} from '../lib/promptRuns';
import type { TaskPriority, TaskStatus } from '../types';

export interface MirrorHandlers {
  rosterIds: Set<string>;
  onAssign: (subtask: LiveSubtask, priority: TaskPriority) => Promise<string>;
  onStatus: (taskId: string, status: TaskStatus) => Promise<void>;
}

interface MirrorCoordinatorDeps {
  getHandlers: () => MirrorHandlers | null;
  getBatch: (batchId: string) => PromptBatch | undefined;
  findSubtask: (batchId: string, subtaskId: string) => LiveSubtask | undefined;
  writeSubtask: (batchId: string, subtask: LiveSubtask) => void;
}

export function createMirrorCoordinator(deps: MirrorCoordinatorDeps) {
  const inFlightMirrors = new Map<string, Promise<string | null>>();

  const keyFor = (batchId: string, subtaskId: string) => `${batchId}:${subtaskId}`;

  function mirrorStart(batchId: string, subtaskId: string): Promise<string | null> | null {
    const handlers = deps.getHandlers();
    const batch = deps.getBatch(batchId);
    const subtask = batch?.subtasks.find((item) => item.id === subtaskId);
    if (!handlers || !batch || !subtask || !handlers.rosterIds.has(subtask.agentId) || subtask.firestoreTaskId) {
      return null;
    }

    const key = keyFor(batchId, subtaskId);
    const existing = inFlightMirrors.get(key);
    if (existing) return existing;

    let promise!: Promise<string | null>;
    promise = (async (): Promise<string | null> => {
      try {
        const taskId = await handlers.onAssign(subtask, batch.priority);
        const latest = deps.findSubtask(batchId, subtaskId);
        if (latest) deps.writeSubtask(batchId, { ...latest, firestoreTaskId: taskId });
        return taskId;
      } catch {
        // The card on this page is the record that matters if the workspace sync rejects the write.
        return null;
      } finally {
        if (inFlightMirrors.get(key) === promise) {
          inFlightMirrors.delete(key);
        }
      }
    })();

    inFlightMirrors.set(key, promise);
    return promise;
  }

  async function mirrorFinish(batchId: string, subtaskId: string): Promise<void> {
    const key = keyFor(batchId, subtaskId);
    const pending = inFlightMirrors.get(key);
    const mirroredTaskId = pending ? await pending : null;
    const handlers = deps.getHandlers();
    const subtask = deps.findSubtask(batchId, subtaskId);
    const taskId = subtask?.firestoreTaskId || mirroredTaskId;
    if (!handlers || !taskId || subtask?.isMonitor) return;
    try {
      await handlers.onStatus(taskId, 'completed');
    } catch {
      // Leave the visible result in place.
    }
  }

  return { mirrorStart, mirrorFinish };
}

interface McpToolPayload {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { type?: string }> };
}

export function usePromptRuns(uid: string | null, mirror: MirrorHandlers | null) {
  const [batches, setBatches] = useState<PromptBatch[]>([]);
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  const batchesRef = useRef<PromptBatch[]>([]);
  const inFlight = useRef(new Set<string>());
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;
  const mirrorCoordinatorRef = useRef<ReturnType<typeof createMirrorCoordinator> | null>(null);
  if (!mirrorCoordinatorRef.current) {
    mirrorCoordinatorRef.current = createMirrorCoordinator({
      getHandlers: () => mirrorRef.current,
      getBatch: (batchId) => batchesRef.current.find((item) => item.id === batchId),
      findSubtask: (batchId, subtaskId) => findSubtask(batchId, subtaskId),
      writeSubtask: (batchId, subtask) => writeSubtask(batchId, subtask),
    });
  }
  const uidRef = useRef(uid);
  uidRef.current = uid;

  useEffect(() => {
    if (!uid) {
      batchesRef.current = [];
      setBatches([]);
      setHydrated(false);
      return;
    }
    try {
      const raw = localStorage.getItem(storageKey(uid));
      const parsed = raw ? (JSON.parse(raw) as PromptBatch[]) : [];
      const next = Array.isArray(parsed) ? parsed.slice(0, 15) : [];
      batchesRef.current = next;
      setBatches(next);
    } catch {
      batchesRef.current = [];
      setBatches([]);
    }
    setHydrated(true);
  }, [uid]);

  useEffect(() => {
    if (!uid || !hydrated) return;
    localStorage.setItem(storageKey(uid), JSON.stringify(batches.slice(0, 15)));
  }, [uid, hydrated, batches]);

  useEffect(() => {
    return createMonitorSchedule({
      getBatches: () => batchesRef.current,
      onDue: (batchId, subtaskId) => {
        void runSubtask(batchId, subtaskId);
      },
    });
  }, [batches]);

  const commit = (next: PromptBatch[]) => {
    batchesRef.current = next;
    setBatches(next);
  };

  const replaceBatch = (batchId: string, batch: PromptBatch) => {
    commit(batchesRef.current.map((item) => (item.id === batchId ? batch : item)));
  };

  const tokenFor = (subtask: LiveSubtask) => {
    const activeUid = uidRef.current;
    if (!activeUid) return false;
    return hasMcpToken(mcpTokenKey(subtask.agentName, subtask.endpointUrl, activeUid));
  };

  const refreshBatch = (batchId: string) => {
    const current = batchesRef.current.find((batch) => batch.id === batchId);
    if (!current) return;
    replaceBatch(batchId, resettleBatch(current, tokenFor));
  };

  const start = (plan: RoutePlan) => {
    const activeUid = uidRef.current;
    const batch = createBatch(plan, Date.now(), (agentName, endpointUrl) =>
      activeUid ? hasMcpToken(mcpTokenKey(agentName, endpointUrl, activeUid)) : false,
    );
    commit([batch, ...batchesRef.current].slice(0, 15));
    void pump(batch.id);
    return batch.id;
  };

  const saveToken = (agentName: string, endpointUrl: string, token: string) => {
    const activeUid = uidRef.current;
    if (!activeUid) return;
    const key = mcpTokenKey(agentName, endpointUrl, activeUid);
    if (token.trim()) saveMcpToken(key, token);
    setTokenEpoch((value) => value + 1);
    commit(batchesRef.current.map((batch) => resettleBatch(batch, tokenFor)));
    for (const batch of batchesRef.current) void pump(batch.id);
  };

  const removeToken = (agentName: string, endpointUrl: string) => {
    const activeUid = uidRef.current;
    if (!activeUid) return;
    clearMcpToken(mcpTokenKey(agentName, endpointUrl, activeUid));
    setTokenEpoch((value) => value + 1);
    commit(batchesRef.current.map((batch) => resettleBatch(batch, tokenFor)));
  };

  const approve = (
    batchId: string,
    subtaskId: string,
    fields: { item: string; total: string; address: string; recipient: string; message: string },
  ) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    const decision = attemptSpendApproval(subtask, fields);
    writeSubtask(batchId, decision.subtask);
    refreshBatch(batchId);
    if (decision.proceed) void pump(batchId);
  };

  const reconfirm = (batchId: string, subtaskId: string) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    const decision = reconfirmSpend(subtask);
    writeSubtask(batchId, decision.subtask);
    refreshBatch(batchId);
    if (decision.proceed) void pump(batchId);
  };

  const openLaunch = (batchId: string, subtaskId: string) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask?.launchUrl) return;
    window.open(subtask.launchUrl, '_blank', 'noopener,noreferrer');
    writeSubtask(batchId, {
      ...subtask,
      status: 'blocked',
      blockKind: subtask.mode === 'launch' ? 'launch' : subtask.blockKind,
      lastStep: `Opened ${subtask.agentName}. Switchboard is not running this, and the result stays there.`,
      blockedReason: `Opened in ${subtask.agentName}. This was not marked done, because the result does not return to Switchboard.`,
    });
  };

  const retry = (batchId: string, subtaskId: string) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    writeSubtask(batchId, {
      ...subtask,
      status: 'queued',
      blockKind: null,
      blockedReason: null,
      lastStep: 'Queued to retry.',
    });
    refreshBatch(batchId);
    void pump(batchId);
  };

  const continueWithoutDependency = (batchId: string, subtaskId: string) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    writeSubtask(batchId, { ...subtask, dependsOn: [], lastStep: 'Continuing without the earlier result.' });
    refreshBatch(batchId);
    void pump(batchId);
  };

  const setMonitorInterval = (batchId: string, subtaskId: string, intervalMs: number) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask?.monitor) return;
    writeSubtask(batchId, { ...subtask, monitor: { ...subtask.monitor, intervalMs } });
  };

  const dismissBatch = (batchId: string) => {
    commit(batchesRef.current.filter((batch) => batch.id !== batchId));
  };

  async function pump(batchId: string) {
    const batch = batchesRef.current.find((item) => item.id === batchId);
    if (!batch) return;
    const ready = batch.subtasks.filter((subtask) => (
      subtask.mode === 'mcp' &&
      subtask.status === 'queued' &&
      subtask.dependsOn.every((id) => batch.subtasks.find((item) => item.id === id)?.status === 'done') &&
      !inFlight.current.has(subtask.id)
    ));
    await Promise.all(ready.map((subtask) => runSubtask(batchId, subtask.id)));
  }

  async function runSubtask(batchId: string, subtaskId: string) {
    const initial = findSubtask(batchId, subtaskId);
    if (!initial || initial.mode !== 'mcp' || inFlight.current.has(subtaskId)) return;
    if (initial.status !== 'queued' && initial.status !== 'monitoring') return;
    const guard = guardMcpSubtaskForRoster(initial, mirrorRef.current?.rosterIds);
    if (!guard.allowed) {
      writeSubtask(batchId, guard.blockedSubtask);
      refreshBatch(batchId);
      return;
    }
    inFlight.current.add(subtaskId);
    const startedAt = initial.startedAt ?? Date.now();
    writeSubtask(batchId, {
      ...initial,
      status: 'running',
      startedAt,
      lastStep: 'Discovering tools.',
      blockKind: null,
      blockedReason: null,
    });
    try {
      void mirrorStart(batchId, subtaskId);
      const latest = findSubtask(batchId, subtaskId) || initial;
      const activeUid = uidRef.current;
      const token = activeUid
        ? readMcpToken(mcpTokenKey(latest.agentName, latest.endpointUrl, activeUid)) || undefined
        : undefined;
      const discovered = await postMcp('/api/mcp/discover', {
        endpointUrl: latest.endpointUrl,
        token,
      });
      if (!discovered.ok || !Array.isArray(discovered.tools)) {
        throw new Error(textField(discovered.error, 'Tool discovery failed.'));
      }
      const tools = (discovered.tools as McpToolPayload[]).map((tool) => ({
        name: String(tool.name || ''),
        description: String(tool.description || ''),
        inputSchema: tool.inputSchema,
      })).filter((tool) => tool.name);
      writeSubtask(batchId, {
        ...(findSubtask(batchId, subtaskId) || latest),
        tools: tools.map(({ name, description }) => ({ name, description })),
        lastStep: 'Choosing a tool.',
      });
      const chosen = pickTool(tools, latest.kind);
      if (!chosen) throw new Error(`${latest.agentName} did not list a tool that can run this.`);
      writeSubtask(batchId, {
        ...(findSubtask(batchId, subtaskId) || latest),
        lastStep: `Calling ${chosen.name}.`,
      });
      const called = await postMcp('/api/mcp/call', {
        endpointUrl: latest.endpointUrl,
        token,
        toolName: chosen.name,
        arguments: buildToolArguments(latest.instruction, latest.kind, latest.inputs, chosen.inputSchema),
      });
      if (!called.ok) throw new Error(textField(called.error, 'The tool call failed.'));
      if (called.isError) throw new Error(textField(called.text, 'The tool reported a failure.'));
      const current = findSubtask(batchId, subtaskId) || latest;
      if (current.isMonitor) {
        writeSubtask(batchId, applyMonitorItems(current, extractFeedItems(textField(called.text, '')), Date.now()));
      } else {
        writeSubtask(batchId, {
          ...current,
          status: 'done',
          lastStep: 'Result is on this card.',
          resultText: textField(called.text, 'The tool finished without any text.'),
          resultLinks: Array.isArray(called.links) ? called.links.filter((link) => typeof link === 'string') : [],
        });
        await mirrorFinish(batchId, subtaskId);
      }
    } catch (error) {
      const current = findSubtask(batchId, subtaskId);
      if (current) {
        writeSubtask(batchId, {
          ...current,
          status: 'blocked',
          blockKind: 'error',
          blockedReason: error instanceof Error ? error.message : 'The tool call failed.',
          unblockAction: 'Try again',
          lastStep: 'The call failed.',
        });
      }
    } finally {
      inFlight.current.delete(subtaskId);
      refreshBatch(batchId);
      void pump(batchId);
    }
  }

  async function discover(batchId: string, subtaskId: string) {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    const guard = guardMcpSubtaskForRoster(subtask, mirrorRef.current?.rosterIds);
    if (!guard.allowed) {
      writeSubtask(batchId, guard.blockedSubtask);
      refreshBatch(batchId);
      return;
    }
    const activeUid = uidRef.current;
    const token = activeUid
      ? readMcpToken(mcpTokenKey(subtask.agentName, subtask.endpointUrl, activeUid)) || undefined
      : undefined;
    writeSubtask(batchId, { ...subtask, lastStep: 'Discovering tools.' });
    const discovered = await postMcp('/api/mcp/discover', {
      endpointUrl: subtask.endpointUrl,
      token,
      forceRefresh: true,
    });
    const current = findSubtask(batchId, subtaskId) || subtask;
    if (!discovered.ok || !Array.isArray(discovered.tools)) {
      writeSubtask(batchId, {
        ...current,
        lastStep: textField(discovered.error, 'Tool discovery failed.'),
      });
      return;
    }
    const tools = (discovered.tools as McpToolPayload[])
      .map((tool) => ({ name: String(tool.name || ''), description: String(tool.description || '') }))
      .filter((tool) => tool.name);
    writeSubtask(batchId, {
      ...current,
      tools,
      lastStep: tools.length ? `Discovered ${tools.length} tools.` : 'The server listed no tools.',
    });
  }

  function findSubtask(batchId: string, subtaskId: string) {
    return batchesRef.current.find((batch) => batch.id === batchId)?.subtasks.find((subtask) => subtask.id === subtaskId);
  }

  function writeSubtask(batchId: string, subtask: LiveSubtask) {
    const batch = batchesRef.current.find((item) => item.id === batchId);
    if (!batch) return;
    replaceBatch(batchId, {
      ...batch,
      subtasks: batch.subtasks.map((item) => (item.id === subtask.id ? subtask : item)),
    });
  }

  function mirrorStart(batchId: string, subtaskId: string) {
    return mirrorCoordinatorRef.current?.mirrorStart(batchId, subtaskId) ?? null;
  }

  async function mirrorFinish(batchId: string, subtaskId: string) {
    await mirrorCoordinatorRef.current?.mirrorFinish(batchId, subtaskId);
  }

  return {
    batches,
    tokenEpoch,
    start,
    saveToken,
    removeToken,
    approve,
    reconfirm,
    openLaunch,
    retry,
    continueWithoutDependency,
    setMonitorInterval,
    dismissBatch,
    discover,
    checkNow: runSubtask,
    hasToken: (agentName: string, endpointUrl: string) => {
      void tokenEpoch;
      const activeUid = uidRef.current;
      if (!activeUid) return false;
      return hasMcpToken(mcpTokenKey(agentName, endpointUrl, activeUid));
    },
  };
}

async function postMcp(url: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  delete payload.token;
  if (!response.ok && payload.ok !== false) {
    return { ok: false, error: String(payload.error || `Request failed with HTTP ${response.status}.`) };
  }
  return payload;
}

function storageKey(uid: string) {
  return `switchboard.promptBatches.v1.${uid}`;
}

function textField(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}
