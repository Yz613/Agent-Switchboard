import { useEffect, useRef, useState } from 'react';
import { fetchTaskRun, startTaskRun } from '../lib/agentConnectors';
import { readProviderKeys, resolveApiKeyForAgent } from '../lib/agentKeys';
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
import type { AgentRecord, TaskPriority, TaskRunRecord, TaskStatus } from '../types';

interface MirrorHandlers {
  rosterIds: Set<string>;
  agents?: AgentRecord[];
  runsByTaskId?: Record<string, TaskRunRecord>;
  onRunStarted?: (run: TaskRunRecord) => void;
  onAssign: (subtask: LiveSubtask, priority: TaskPriority) => Promise<string>;
  onStatus: (taskId: string, status: TaskStatus) => Promise<void>;
}

const EXECUTABLE_MODES = new Set<LiveSubtask['mode']>(['mcp', 'api', 'webhook']);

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

  // Sync live streaming server runs (API / Webhook subtasks) onto PromptBoard cards
  const runsByTaskId = mirror?.runsByTaskId;
  useEffect(() => {
    if (!runsByTaskId) return;
    const batchesToPump = new Set<string>();
    const tasksToFinish: Array<{ batchId: string; subtaskId: string }> = [];
    let changed = false;

    const nextBatches = batchesRef.current.map((batch) => {
      let batchChanged = false;
      const nextSubtasks = batch.subtasks.map((subtask) => {
        if ((subtask.mode !== 'api' && subtask.mode !== 'webhook') || subtask.status !== 'running') {
          return subtask;
        }
        const runKey = subtask.serverRunId || subtask.firestoreTaskId || subtask.id;
        const run = runsByTaskId[runKey];
        if (!run) return subtask;

        if (run.status === 'running' || run.status === 'queued') {
          const nextOutput = typeof run.output === 'string' ? run.output : subtask.resultText;
          const lastLog = run.logs?.[run.logs.length - 1]?.message || subtask.lastStep;
          if (nextOutput !== subtask.resultText || lastLog !== subtask.lastStep) {
            batchChanged = true;
            return {
              ...subtask,
              resultText: nextOutput,
              lastStep: nextOutput ? `Streaming reply from ${subtask.agentName}...` : lastLog,
            };
          }
          return subtask;
        }

        if (run.status === 'completed') {
          batchChanged = true;
          inFlight.current.delete(subtask.id);
          batchesToPump.add(batch.id);
          tasksToFinish.push({ batchId: batch.id, subtaskId: subtask.id });
          const finalText = (run.output || '').trim() || `${subtask.agentName} finished without text output.`;
          return {
            ...subtask,
            status: 'done' as const,
            blockKind: null,
            blockedReason: null,
            lastStep: `Completed via ${run.mode}.`,
            resultText: finalText,
          };
        }

        if (run.status === 'failed' || run.status === 'cancelled') {
          batchChanged = true;
          inFlight.current.delete(subtask.id);
          batchesToPump.add(batch.id);
          return {
            ...subtask,
            status: 'blocked' as const,
            blockKind: 'error' as const,
            blockedReason: run.error || `${subtask.agentName} failed to complete this task.`,
            unblockAction: 'Try again',
            lastStep: run.status === 'cancelled' ? 'Cancelled.' : 'The run failed.',
            resultText: run.output || subtask.resultText,
          };
        }

        return subtask;
      });

      if (!batchChanged) return batch;
      changed = true;
      return resettleBatch({ ...batch, subtasks: nextSubtasks }, tokenFor);
    });

    if (changed) {
      commit(nextBatches);
      for (const item of tasksToFinish) {
        void mirrorFinish(item.batchId, item.subtaskId);
      }
      for (const batchId of batchesToPump) {
        void pump(batchId);
      }
    }
  }, [runsByTaskId]);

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
      EXECUTABLE_MODES.has(subtask.mode) &&
      subtask.status === 'queued' &&
      subtask.dependsOn.every((id) => batch.subtasks.find((item) => item.id === id)?.status === 'done') &&
      !inFlight.current.has(subtask.id)
    ));
    await Promise.all(ready.map((subtask) => runSubtask(batchId, subtask.id)));
  }

  function buildEffectiveInstruction(batchId: string, subtask: LiveSubtask): string {
    if (subtask.dependsOn.length === 0) return subtask.instruction;
    const batch = batchesRef.current.find((item) => item.id === batchId);
    if (!batch) return subtask.instruction;
    const depSections = subtask.dependsOn
      .map((depId) => batch.subtasks.find((item) => item.id === depId))
      .filter((dep): dep is LiveSubtask => Boolean(dep && dep.resultText.trim()))
      .map((dep) => `Result from earlier step (${dep.agentName} — ${dep.title}):\n${dep.resultText.trim().slice(0, 2000)}`);
    if (depSections.length === 0) return subtask.instruction;
    return `${subtask.instruction}\n\n${depSections.join('\n\n')}`;
  }

  async function pollServerRunUntilSettled(batchId: string, subtaskId: string, runId: string) {
    const maxPolls = 60;
    for (let i = 0; i < maxPolls; i += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, i < 5 ? 1000 : 2000));
      const current = findSubtask(batchId, subtaskId);
      if (!current || current.status !== 'running' || current.serverRunId !== runId) {
        return;
      }
      const fetched = await fetchTaskRun(runId).catch(() => null);
      if (!fetched) continue;
      mirrorRef.current?.onRunStarted?.(fetched);
      if (fetched.status === 'completed' || fetched.status === 'failed' || fetched.status === 'cancelled') {
        return;
      }
    }
  }

  async function runSubtask(batchId: string, subtaskId: string) {
    const initial = findSubtask(batchId, subtaskId);
    if (!initial || !EXECUTABLE_MODES.has(initial.mode) || inFlight.current.has(subtaskId)) return;
    if (initial.status !== 'queued' && initial.status !== 'monitoring') return;
    const guard = guardMcpSubtaskForRoster(initial, mirrorRef.current?.rosterIds);
    if (!guard.allowed) {
      writeSubtask(batchId, guard.blockedSubtask);
      refreshBatch(batchId);
      return;
    }
    inFlight.current.add(subtaskId);
    const startedAt = initial.startedAt ?? Date.now();
    const effectiveInstruction = buildEffectiveInstruction(batchId, initial);

    if (initial.mode === 'api' || initial.mode === 'webhook') {
      writeSubtask(batchId, {
        ...initial,
        status: 'running',
        startedAt,
        lastStep:
          initial.mode === 'webhook'
            ? `Sending task to ${initial.agentName} webhook...`
            : `Running on ${initial.agentName}...`,
        blockKind: null,
        blockedReason: null,
      });
      try {
        await mirrorStart(batchId, subtaskId);
        const latest = findSubtask(batchId, subtaskId) || initial;
        const batch = batchesRef.current.find((item) => item.id === batchId);
        const activeUid = uidRef.current;
        const agentRecord = mirrorRef.current?.agents?.find((a) => a.id === latest.agentId);
        const runTaskId = latest.firestoreTaskId || latest.id;
        const providerKeys = activeUid ? readProviderKeys(activeUid) : undefined;
        const apiKey = activeUid
          ? resolveApiKeyForAgent(activeUid, latest.agentId, agentRecord?.provider)
          : undefined;
        const run = await startTaskRun({
          taskId: runTaskId,
          taskTitle: latest.title,
          prompt: effectiveInstruction,
          priority: batch?.priority || 'medium',
          matchScore: latest.score,
          apiKey,
          providerKeys,
          agent: agentRecord ?? {
            id: latest.agentId,
            name: latest.agentName,
            tagline: latest.rationale,
            description: latest.rationale,
            capabilities: [],
            endpointUrl: latest.endpointUrl,
            connectionType: latest.connectionType,
            maxConcurrentTasks: 4,
          },
        });
        writeSubtask(batchId, {
          ...(findSubtask(batchId, subtaskId) || latest),
          serverRunId: run.taskId,
          lastStep:
            run.status === 'launched'
              ? `Opened launch configuration for ${latest.agentName}.`
              : `Dispatched to ${latest.agentName} (${run.mode})...`,
        });
        mirrorRef.current?.onRunStarted?.(run);
        if (run.status === 'completed') {
          writeSubtask(batchId, {
            ...(findSubtask(batchId, subtaskId) || latest),
            serverRunId: run.taskId,
            status: 'done',
            lastStep: `Completed via ${run.mode}.`,
            resultText: (run.output || '').trim() || `${latest.agentName} finished.`,
          });
          inFlight.current.delete(subtaskId);
          await mirrorFinish(batchId, subtaskId);
          refreshBatch(batchId);
          void pump(batchId);
        } else if (run.status === 'failed' || run.status === 'cancelled') {
          writeSubtask(batchId, {
            ...(findSubtask(batchId, subtaskId) || latest),
            serverRunId: run.taskId,
            status: 'blocked',
            blockKind: 'error',
            blockedReason: run.error || `${latest.agentName} failed to complete this task.`,
            unblockAction: 'Try again',
            lastStep: 'The run failed.',
          });
          inFlight.current.delete(subtaskId);
          refreshBatch(batchId);
          void pump(batchId);
        } else {
          // Keep inFlight set until run_update stream or fallback poll settles this run
          void pollServerRunUntilSettled(batchId, subtaskId, run.taskId);
        }
      } catch (error) {
        const current = findSubtask(batchId, subtaskId);
        if (current) {
          writeSubtask(batchId, {
            ...current,
            status: 'blocked',
            blockKind: 'error',
            blockedReason: error instanceof Error ? error.message : `Failed to run ${initial.agentName}.`,
            unblockAction: 'Try again',
            lastStep: 'The run failed.',
          });
        }
        inFlight.current.delete(subtaskId);
        refreshBatch(batchId);
        void pump(batchId);
      }
      return;
    }

    writeSubtask(batchId, {
      ...initial,
      status: 'running',
      startedAt,
      lastStep: 'Discovering tools.',
      blockKind: null,
      blockedReason: null,
    });
    try {
      await mirrorStart(batchId, subtaskId);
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
        arguments: buildToolArguments(effectiveInstruction, latest.kind, latest.inputs, chosen.inputSchema),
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
    const discovered = await postMcp('/api/mcp/discover', { endpointUrl: subtask.endpointUrl, token });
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

  async function mirrorStart(batchId: string, subtaskId: string) {
    const handlers = mirrorRef.current;
    const batch = batchesRef.current.find((item) => item.id === batchId);
    const subtask = batch?.subtasks.find((item) => item.id === subtaskId);
    if (!handlers || !batch || !subtask || !handlers.rosterIds.has(subtask.agentId) || subtask.firestoreTaskId) return;
    try {
      const taskId = await handlers.onAssign(subtask, batch.priority);
      const latest = findSubtask(batchId, subtaskId);
      if (latest) writeSubtask(batchId, { ...latest, firestoreTaskId: taskId });
      await handlers.onStatus(taskId, 'in_progress');
    } catch {
      // The card on this page is the record that matters if the workspace sync rejects the write.
    }
  }

  async function mirrorFinish(batchId: string, subtaskId: string) {
    const handlers = mirrorRef.current;
    const subtask = findSubtask(batchId, subtaskId);
    if (!handlers || !subtask?.firestoreTaskId || subtask.isMonitor) return;
    try {
      await handlers.onStatus(subtask.firestoreTaskId, 'completed');
    } catch {
      // Leave the visible result in place.
    }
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
    credentials: 'include',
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
