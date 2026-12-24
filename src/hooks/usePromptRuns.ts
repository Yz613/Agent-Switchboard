import { useEffect, useMemo, useRef, useState } from 'react';
import { dispatchToAgentWebhook } from '../lib/agentConnectors';
import {
  clearMcpToken,
  hasMcpToken,
  mcpTokenKey,
  readMcpToken,
  saveMcpToken,
  setMcpTokenScope,
} from '../lib/mcpTokens';
import {
  buildToolArguments,
  extractFeedItems,
  pickTool,
  type RoutePlan,
} from '../lib/switchboardRouter';
import {
  applyMonitorItems,
  attemptSpendApproval,
  createBatch,
  parseMoney,
  reconfirmSpend,
  recoverInterruptedBatch,
  resettleBatch,
  type LiveSubtask,
  type PromptBatch,
} from '../lib/promptRuns';
import type { TaskPriority, TaskStatus } from '../types';

interface MirrorHandlers {
  rosterIds: Set<string>;
  onAssign: (subtask: LiveSubtask, priority: TaskPriority) => Promise<string>;
  onStatus: (taskId: string, status: TaskStatus) => Promise<void>;
}

interface McpToolPayload {
  name: string;
  description: string;
  inputSchema?: {
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
}

const TOOL_CACHE_TTL_MS = 5 * 60_000;

export function usePromptRuns(uid: string | null, mirror: MirrorHandlers | null) {
  const [batches, setBatches] = useState<PromptBatch[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  const uidRef = useRef<string | null>(uid);
  const batchesRef = useRef<PromptBatch[]>([]);
  const inFlight = useRef(new Set<string>());
  const controllersRef = useRef(new Map<string, AbortController>());
  const toolCacheRef = useRef(new Map<string, { fetchedAt: number; tools: McpToolPayload[] }>());
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;

  // Hydrate & isolate per account; abort any in-flight work from previous account
  useEffect(() => {
    uidRef.current = uid;
    setMcpTokenScope(uid);
    toolCacheRef.current.clear();

    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
    inFlight.current.clear();

    if (!uid) {
      batchesRef.current = [];
      setBatches([]);
      setHydrated(false);
      return;
    }
    try {
      const raw = localStorage.getItem(storageKey(uid));
      const parsed = raw ? (JSON.parse(raw) as PromptBatch[]) : [];
      const next = Array.isArray(parsed)
        ? parsed.slice(0, 15).map((batch) => recoverInterruptedBatch(batch))
        : [];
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
    try {
      localStorage.setItem(storageKey(uid), JSON.stringify(batches.slice(0, 15)));
    } catch {
      // Ignore storage quota errors for ephemeral prompt cards
    }
  }, [uid, hydrated, batches]);

  // Only tick the 1s clock when at least one subtask is actively running or monitoring!
  const hasActiveTimers = useMemo(
    () =>
      batches.some((batch) =>
        batch.subtasks.some((s) => s.status === 'running' || s.status === 'monitoring'),
      ),
    [batches],
  );

  useEffect(() => {
    if (!hasActiveTimers) return;
    const timer = window.setInterval(() => {
      const stamp = Date.now();
      setNow(stamp);
      for (const batch of batchesRef.current) {
        for (const subtask of batch.subtasks) {
          if (subtask.status !== 'monitoring' || !subtask.monitor?.lastCheckAt) continue;
          if (stamp - subtask.monitor.lastCheckAt < subtask.monitor.intervalMs) continue;
          void runSubtask(batch.id, subtask.id);
        }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveTimers]);

  const commit = (next: PromptBatch[]) => {
    batchesRef.current = next;
    setBatches(next);
  };

  const replaceBatch = (batchId: string, batch: PromptBatch) => {
    commit(batchesRef.current.map((item) => (item.id === batchId ? batch : item)));
  };

  const tokenFor = (subtask: LiveSubtask) =>
    hasMcpToken(mcpTokenKey(subtask.agentName, subtask.endpointUrl), uidRef.current);

  const refreshBatch = (batchId: string) => {
    const current = batchesRef.current.find((batch) => batch.id === batchId);
    if (!current) return;
    replaceBatch(batchId, resettleBatch(current, tokenFor));
  };

  const start = (plan: RoutePlan) => {
    const batch = createBatch(plan, Date.now(), (agentName, endpointUrl) =>
      hasMcpToken(mcpTokenKey(agentName, endpointUrl), uidRef.current),
    );
    commit([batch, ...batchesRef.current].slice(0, 15));
    void pump(batch.id);
    return batch.id;
  };

  const saveToken = (agentName: string, endpointUrl: string, token: string) => {
    const key = mcpTokenKey(agentName, endpointUrl);
    if (token.trim()) saveMcpToken(key, token, uidRef.current);
    toolCacheRef.current.delete(key);
    setTokenEpoch((value) => value + 1);
    commit(batchesRef.current.map((batch) => resettleBatch(batch, tokenFor)));
    for (const batch of batchesRef.current) void pump(batch.id);
  };

  const removeToken = (agentName: string, endpointUrl: string) => {
    const key = mcpTokenKey(agentName, endpointUrl);
    clearMcpToken(key, uidRef.current);
    toolCacheRef.current.delete(key);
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

  const reconfirm = (
    batchId: string,
    subtaskId: string,
    latestFields?: { item: string; total: string; address: string; recipient: string; message: string },
  ) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    const decision = reconfirmSpend(subtask, latestFields);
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

  const dispatchWebhook = async (batchId: string, subtaskId: string) => {
    const runUid = uidRef.current;
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask || !subtask.endpointUrl || inFlight.current.has(subtaskId)) return;
    inFlight.current.add(subtaskId);
    writeSubtask(batchId, {
      ...subtask,
      status: 'running',
      startedAt: Date.now(),
      blockKind: null,
      blockedReason: null,
      lastStep: `Sending webhook to ${subtask.agentName}...`,
    });
    try {
      await mirrorStart(batchId, subtaskId);
      const batch = batchesRef.current.find((b) => b.id === batchId);
      const res = await dispatchToAgentWebhook({
        endpointUrl: subtask.endpointUrl,
        agentName: subtask.agentName,
        taskTitle: subtask.title,
        prompt: subtask.instruction,
        priority: batch?.priority ?? 'medium',
        matchScore: subtask.score,
      });
      if (uidRef.current !== runUid) return;
      const current = findSubtask(batchId, subtaskId) || subtask;
      writeSubtask(batchId, {
        ...current,
        status: 'done',
        blockKind: null,
        blockedReason: null,
        lastStep: 'Webhook dispatched.',
        resultText: res.message,
      });
      await mirrorFinish(batchId, subtaskId);
    } catch (error) {
      if (uidRef.current !== runUid) return;
      const current = findSubtask(batchId, subtaskId);
      if (current) {
        writeSubtask(batchId, {
          ...current,
          status: 'blocked',
          blockKind: 'error',
          blockedReason: error instanceof Error ? error.message : 'Webhook dispatch failed.',
          unblockAction: 'Try again',
          lastStep: 'Webhook delivery failed.',
        });
      }
    } finally {
      inFlight.current.delete(subtaskId);
      if (uidRef.current === runUid) {
        refreshBatch(batchId);
        void pump(batchId);
      }
    }
  };

  const retry = (batchId: string, subtaskId: string) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    if (subtask.mode === 'webhook') {
      void dispatchWebhook(batchId, subtaskId);
      return;
    }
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
    writeSubtask(batchId, {
      ...subtask,
      dependsOn: [],
      lastStep: 'Continuing without the earlier result.',
    });
    refreshBatch(batchId);
    void pump(batchId);
  };

  const setMonitorInterval = (batchId: string, subtaskId: string, intervalMs: number) => {
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask?.monitor) return;
    writeSubtask(batchId, { ...subtask, monitor: { ...subtask.monitor, intervalMs } });
  };

  const dismissBatch = (batchId: string) => {
    const batch = batchesRef.current.find((b) => b.id === batchId);
    if (batch) {
      for (const s of batch.subtasks) {
        const controller = controllersRef.current.get(s.id);
        if (controller) {
          controller.abort();
          controllersRef.current.delete(s.id);
        }
      }
    }
    commit(batchesRef.current.filter((item) => item.id !== batchId));
  };

  async function pump(batchId: string) {
    const batch = batchesRef.current.find((item) => item.id === batchId);
    if (!batch) return;
    const ready = batch.subtasks.filter(
      (subtask) =>
        subtask.mode === 'mcp' &&
        subtask.status === 'queued' &&
        subtask.dependsOn.every(
          (id) => batch.subtasks.find((item) => item.id === id)?.status === 'done',
        ) &&
        !inFlight.current.has(subtask.id),
    );
    await Promise.all(ready.map((subtask) => runSubtask(batchId, subtask.id)));
  }

  async function runSubtask(batchId: string, subtaskId: string) {
    const runUid = uidRef.current;
    const initial = findSubtask(batchId, subtaskId);
    if (!initial || initial.mode !== 'mcp' || inFlight.current.has(subtaskId)) return;
    if (initial.status !== 'queued' && initial.status !== 'monitoring') return;

    const controller = new AbortController();
    controllersRef.current.set(subtaskId, controller);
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
      await mirrorStart(batchId, subtaskId);
      if (uidRef.current !== runUid || controller.signal.aborted) return;

      const latest = findSubtask(batchId, subtaskId) || initial;
      const cacheKey = mcpTokenKey(latest.agentName, latest.endpointUrl);
      const token = readMcpToken(cacheKey, runUid) || undefined;

      // Reuse recently discovered tool schemas (cuts monitor/retry latency in half!)
      const cached = toolCacheRef.current.get(cacheKey);
      let tools: McpToolPayload[];
      if (cached && Date.now() - cached.fetchedAt < TOOL_CACHE_TTL_MS && cached.tools.length > 0) {
        tools = cached.tools;
      } else {
        const discovered = await postMcp(
          '/api/mcp/discover',
          { endpointUrl: latest.endpointUrl, token },
          controller.signal,
        );
        if (uidRef.current !== runUid || controller.signal.aborted) return;
        if (!discovered.ok || !Array.isArray(discovered.tools)) {
          throw new Error(textField(discovered.error, 'Tool discovery failed.'));
        }
        tools = (discovered.tools as McpToolPayload[])
          .map((tool) => ({
            name: String(tool.name || ''),
            description: String(tool.description || ''),
            inputSchema: tool.inputSchema,
          }))
          .filter((tool) => tool.name);
        if (tools.length > 0) {
          toolCacheRef.current.set(cacheKey, { fetchedAt: Date.now(), tools });
        }
      }

      writeSubtask(batchId, {
        ...(findSubtask(batchId, subtaskId) || latest),
        tools: tools.map(({ name, description }) => ({ name, description })),
        lastStep: 'Choosing a tool.',
      });

      const chosen = pickTool(tools, latest.kind, latest.instruction);
      if (!chosen) throw new Error(`${latest.agentName} did not list a tool that can run this.`);

      // Collect upstream dependency outputs & user-approved fields to pass to the MCP tool!
      const batch = batchesRef.current.find((b) => b.id === batchId);
      const previousOutput = latest.dependsOn
        .map((depId) => batch?.subtasks.find((s) => s.id === depId)?.resultText?.trim())
        .filter((text): text is string => Boolean(text))
        .join('\n\n');

      const approvedFields =
        latest.approved && latest.approval
          ? {
              item: latest.approval.item,
              total: parseMoney(latest.approval.total),
              address: latest.approval.address,
              recipient: latest.approval.recipient,
              message: latest.approval.message,
            }
          : undefined;

      writeSubtask(batchId, {
        ...(findSubtask(batchId, subtaskId) || latest),
        lastStep: `Calling ${chosen.name}.`,
      });

      const called = await postMcp(
        '/api/mcp/call',
        {
          endpointUrl: latest.endpointUrl,
          token,
          toolName: chosen.name,
          arguments: buildToolArguments(
            latest.instruction,
            latest.kind,
            latest.inputs,
            chosen.inputSchema,
            { approvedFields, previousOutput: previousOutput || undefined },
          ),
        },
        controller.signal,
      );
      if (uidRef.current !== runUid || controller.signal.aborted) return;

      if (!called.ok) throw new Error(textField(called.error, 'The tool call failed.'));
      if (called.isError) throw new Error(textField(called.text, 'The tool reported a failure.'));

      const current = findSubtask(batchId, subtaskId) || latest;
      if (current.isMonitor) {
        writeSubtask(
          batchId,
          applyMonitorItems(current, extractFeedItems(textField(called.text, '')), Date.now()),
        );
      } else {
        writeSubtask(batchId, {
          ...current,
          status: 'done',
          lastStep: 'Result is on this card.',
          resultText: textField(called.text, 'The tool finished without any text.'),
          resultLinks: Array.isArray(called.links)
            ? called.links.filter((link) => typeof link === 'string')
            : [],
        });
        await mirrorFinish(batchId, subtaskId);
      }
    } catch (error) {
      if (uidRef.current !== runUid || controller.signal.aborted) return;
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
      controllersRef.current.delete(subtaskId);
      inFlight.current.delete(subtaskId);
      if (uidRef.current === runUid) {
        refreshBatch(batchId);
        void pump(batchId);
      }
    }
  }

  async function discover(batchId: string, subtaskId: string) {
    const runUid = uidRef.current;
    const subtask = findSubtask(batchId, subtaskId);
    if (!subtask) return;
    const cacheKey = mcpTokenKey(subtask.agentName, subtask.endpointUrl);
    const token = readMcpToken(cacheKey, runUid) || undefined;
    writeSubtask(batchId, { ...subtask, lastStep: 'Discovering tools.' });
    const discovered = await postMcp('/api/mcp/discover', {
      endpointUrl: subtask.endpointUrl,
      token,
    });
    if (uidRef.current !== runUid) return;
    const current = findSubtask(batchId, subtaskId) || subtask;
    if (!discovered.ok || !Array.isArray(discovered.tools)) {
      writeSubtask(batchId, {
        ...current,
        lastStep: textField(discovered.error, 'Tool discovery failed.'),
      });
      return;
    }
    const tools = (discovered.tools as McpToolPayload[])
      .map((tool) => ({
        name: String(tool.name || ''),
        description: String(tool.description || ''),
        inputSchema: tool.inputSchema,
      }))
      .filter((tool) => tool.name);
    if (tools.length > 0) {
      toolCacheRef.current.set(cacheKey, { fetchedAt: Date.now(), tools });
    }
    writeSubtask(batchId, {
      ...current,
      tools: tools.map(({ name, description }) => ({ name, description })),
      lastStep: tools.length ? `Discovered ${tools.length} tools.` : 'The server listed no tools.',
    });
  }

  function findSubtask(batchId: string, subtaskId: string) {
    return batchesRef.current
      .find((batch) => batch.id === batchId)
      ?.subtasks.find((subtask) => subtask.id === subtaskId);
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
    if (!handlers || !batch || !subtask || !handlers.rosterIds.has(subtask.agentId) || subtask.firestoreTaskId) {
      return;
    }
    try {
      const taskId = await handlers.onAssign(subtask, batch.priority);
      const latest = findSubtask(batchId, subtaskId);
      if (latest) writeSubtask(batchId, { ...latest, firestoreTaskId: taskId });
      await handlers.onStatus(taskId, 'in_progress');
    } catch {
      // The card on this page is the record that matters if workspace sync rejects the write.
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
    now,
    tokenEpoch,
    start,
    saveToken,
    removeToken,
    approve,
    reconfirm,
    openLaunch,
    dispatchWebhook,
    retry,
    continueWithoutDependency,
    setMonitorInterval,
    dismissBatch,
    discover,
    checkNow: runSubtask,
    hasToken: (agentName: string, endpointUrl: string) => {
      void tokenEpoch;
      return hasMcpToken(mcpTokenKey(agentName, endpointUrl), uidRef.current);
    },
  };
}

async function postMcp(
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
    signal,
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  delete payload.token;
  if (!response.ok && payload.ok !== false) {
    return {
      ok: false,
      error: String(payload.error || `Request failed with HTTP ${response.status}.`),
    };
  }
  return payload;
}

function storageKey(uid: string) {
  return `switchboard.promptBatches.v1.${uid}`;
}

function textField(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}
