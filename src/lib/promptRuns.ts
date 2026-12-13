import type { TaskPriority } from '../types';
import {
  decideSpendApproval,
  diffFeed,
  sanitizeHttpsUrl,
  type AgentAlternative,
  type AgentChoice,
  type ApprovalReason,
  type FeedItem,
  type PlanInput,
  type PlannedSubtask,
  type RationaleSignals,
  type RoutePlan,
  type SubtaskKind,
} from './switchboardRouter';

export type LiveStatus = 'queued' | 'running' | 'waiting_approval' | 'monitoring' | 'done' | 'blocked';
export type BlockKind = 'launch' | 'missing_token' | 'no_executor' | 'error' | 'over_cap' | null;

export interface LiveApproval {
  item: string;
  total: string;
  address: string;
  recipient: string;
  message: string;
  cap: number | null;
  confirmedTotal: number | null;
  notice: string | null;
}

export interface LiveMonitor {
  intervalMs: number;
  lastCheckAt: number | null;
  newCount: number;
  seenIds: string[];
  latestItems: FeedItem[];
}

export interface LiveSubtask {
  id: string;
  title: string;
  instruction: string;
  kind: SubtaskKind;
  inputs: PlanInput[];
  successCondition: string;
  dependsOn: string[];
  requiresApproval: boolean;
  approvalReason: ApprovalReason | null;
  approved: boolean;
  isMonitor: boolean;
  recommendedAgentId?: string;
  recommendedAgentName?: string;
  agentId: string;
  agentName: string;
  connectionType: AgentChoice['connectionType'];
  endpointUrl: string;
  authRequired: boolean;
  mode: AgentChoice['mode'];
  score: number;
  rationale: string;
  rationaleSignals?: RationaleSignals;
  alternatives?: AgentAlternative[];
  launchUrl: string | null;
  status: LiveStatus;
  blockKind: BlockKind;
  blockedReason: string | null;
  unblockAction: string | null;
  lastStep: string;
  startedAt: number | null;
  resultText: string;
  resultLinks: string[];
  tools: Array<{ name: string; description: string }>;
  approval: LiveApproval | null;
  monitor: LiveMonitor | null;
  firestoreTaskId?: string;
}

export interface PromptBatch {
  id: string;
  prompt: string;
  priority: TaskPriority;
  createdAt: number;
  subtasks: LiveSubtask[];
}

export const MONITOR_INTERVALS = [
  { label: 'Every minute', ms: 60_000 },
  { label: 'Every 15 minutes', ms: 15 * 60_000 },
  { label: 'Every hour', ms: 60 * 60_000 },
] as const;

export function createBatch(
  plan: RoutePlan,
  now = Date.now(),
  hasTokenFor: (agentName: string, endpointUrl: string) => boolean = () => false,
): PromptBatch {
  const batchId = makeId('batch');
  const ids = plan.subtasks.map(() => makeId('task'));
  const subtasks = plan.subtasks.map((planned, index) => {
    const previousId = planned.dependsOnPrevious && index > 0 ? ids[index - 1] : null;
    return fromPlanned(planned, ids[index], previousId ? [previousId] : []);
  });
  const seeded = subtasks.map((subtask) =>
    settleSubtask(subtask, subtasks, hasTokenFor(subtask.agentName, subtask.endpointUrl)),
  );
  return {
    id: batchId,
    prompt: plan.prompt,
    priority: plan.priority,
    createdAt: now,
    subtasks: seeded.map((subtask) =>
      settleSubtask(subtask, seeded, hasTokenFor(subtask.agentName, subtask.endpointUrl)),
    ),
  };
}

export function settleSubtask(subtask: LiveSubtask, all: LiveSubtask[], hasToken: boolean): LiveSubtask {
  if (subtask.status === 'running' || subtask.status === 'monitoring' || subtask.status === 'done') {
    return subtask;
  }
  if (subtask.status === 'blocked' && (subtask.blockKind === 'error' || subtask.blockKind === 'no_executor')) {
    return subtask;
  }
  const deps = all.filter((other) => subtask.dependsOn.includes(other.id));
  if (deps.some((dep) => dep.status === 'blocked' && dep.blockKind !== 'launch')) {
    return {
      ...subtask,
      status: 'blocked',
      blockKind: 'error',
      blockedReason: `Waiting stopped because “${deps.find((dep) => dep.status === 'blocked')?.title || 'an earlier step'}” did not finish.`,
      unblockAction: 'Fix the earlier step',
      lastStep: 'Waiting on an earlier step that failed.',
    };
  }
  if (deps.some((dep) => dep.status !== 'done')) {
    const waitingOn = deps.filter((dep) => dep.status !== 'done').map((dep) => dep.title).join(', ');
    return {
      ...subtask,
      status: 'queued',
      blockKind: null,
      blockedReason: null,
      lastStep: `Waiting for ${waitingOn}.`,
    };
  }
  if (subtask.mode === 'launch') {
    return {
      ...subtask,
      status: 'blocked',
      blockKind: 'launch',
      blockedReason: `Opens in ${subtask.agentName}. This is a launch link, not a task Switchboard is running. The result does not come back.`,
      unblockAction: `Open ${subtask.agentName}`,
      lastStep: 'Waiting for you to open it.',
    };
  }
  if (subtask.mode === 'unassigned' || subtask.mode === 'capability_gap') {
    return {
      ...subtask,
      status: 'blocked',
      blockKind: 'no_executor',
      blockedReason: subtask.rationale,
      unblockAction: subtask.launchUrl ? 'Open it for me' : 'Connect an agent',
      lastStep: 'Nothing is running.',
    };
  }
  if (subtask.requiresApproval && !subtask.approved) {
    const overCap = subtask.blockKind === 'over_cap';
    return {
      ...subtask,
      status: 'waiting_approval',
      blockKind: overCap ? 'over_cap' : null,
      blockedReason: null,
      lastStep: overCap
        ? subtask.lastStep
        : 'Paused before it spends money, sends a message, or contacts someone.',
    };
  }
  if (subtask.authRequired && !hasToken) {
    return {
      ...subtask,
      status: 'blocked',
      blockKind: 'missing_token',
      blockedReason: `Paste the Bearer token for ${subtask.agentName}. Switchboard uses it for discovery and calls only, and never shows it back.`,
      unblockAction: 'Save token',
      lastStep: 'Blocked on authentication.',
    };
  }
  return {
    ...subtask,
    status: 'queued',
    blockKind: null,
    blockedReason: null,
    unblockAction: null,
    lastStep: subtask.lastStep === 'Discovering tools' ? subtask.lastStep : 'Queued to run.',
  };
}

export function filterPlanToCoveredSubtasks(plan: RoutePlan): RoutePlan {
  const covered: PlannedSubtask[] = [];
  let previousKept = false;
  for (const subtask of plan.subtasks) {
    if (subtask.assignment.mode === 'capability_gap') {
      previousKept = false;
      continue;
    }
    covered.push({
      ...subtask,
      dependsOnPrevious: subtask.dependsOnPrevious && previousKept,
    });
    previousKept = true;
  }
  return {
    ...plan,
    subtasks: covered,
    confirmReasons: plan.confirmReasons.filter((reason) => !/capability gap/i.test(reason)),
    needsConfirm: false,
  };
}

export function isAgentInRoster(
  agentId: string,
  rosterIds: ReadonlySet<string> | null | undefined,
): boolean {
  return Boolean(agentId && rosterIds && rosterIds.has(agentId));
}

export function guardMcpSubtaskForRoster(
  subtask: LiveSubtask,
  rosterIds: ReadonlySet<string> | null | undefined,
): { allowed: true } | { allowed: false; blockedSubtask: LiveSubtask } {
  if (isAgentInRoster(subtask.agentId, rosterIds)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    blockedSubtask: {
      ...subtask,
      status: 'blocked',
      blockKind: 'no_executor',
      blockedReason: `${subtask.agentName || 'This agent'} is not in your connected roster. Connect it before running MCP tools.`,
      unblockAction: 'Connect an agent',
      lastStep: 'Blocked: agent is not connected to your workspace roster.',
    },
  };
}

export function resettleBatch(batch: PromptBatch, hasTokenFor: (subtask: LiveSubtask) => boolean): PromptBatch {
  let subtasks = batch.subtasks.map((subtask) => settleSubtask(subtask, batch.subtasks, hasTokenFor(subtask)));
  subtasks = subtasks.map((subtask) => settleSubtask(subtask, subtasks, hasTokenFor(subtask)));
  return { ...batch, subtasks };
}

export function attemptSpendApproval(
  subtask: LiveSubtask,
  fields: { item: string; total: string; address: string; recipient: string; message: string },
): { subtask: LiveSubtask; proceed: boolean } {
  const approval = ensureApproval(subtask);
  const nextApproval: LiveApproval = {
    ...approval,
    item: fields.item,
    total: fields.total,
    address: fields.address,
    recipient: fields.recipient,
    message: fields.message,
  };

  if (subtask.approvalReason === 'spend') {
    const decision = decideSpendApproval({
      item: fields.item,
      total: parseMoney(fields.total),
      address: fields.address,
      cap: approval.cap,
      confirmedTotal: approval.confirmedTotal,
    });
    if (!decision.ok) {
      return {
        proceed: false,
        subtask: {
          ...subtask,
          status: 'waiting_approval',
          approved: false,
          blockKind: decision.code === 'over_cap' ? 'over_cap' : null,
          approval: { ...nextApproval, notice: decision.message },
          lastStep: decision.message,
        },
      };
    }
  } else if (!fields.recipient.trim() || !fields.message.trim()) {
    return {
      proceed: false,
      subtask: {
        ...subtask,
        status: 'waiting_approval',
        approved: false,
        approval: {
          ...nextApproval,
          notice: 'Approval needs the recipient and the exact message that will be sent.',
        },
        lastStep: 'Waiting for the recipient and the message.',
      },
    };
  }

  return {
    proceed: true,
    subtask: {
      ...subtask,
      approved: true,
      status: 'queued',
      blockKind: null,
      blockedReason: null,
      approval: { ...nextApproval, notice: null },
      lastStep: 'Approved. Starting the call.',
    },
  };
}

export function reconfirmSpend(subtask: LiveSubtask): { subtask: LiveSubtask; proceed: boolean } {
  const approval = ensureApproval(subtask);
  const total = parseMoney(approval.total);
  if (total == null) {
    return {
      proceed: false,
      subtask: {
        ...subtask,
        approval: { ...approval, notice: 'Enter the new total before confirming it.' },
      },
    };
  }
  return attemptSpendApproval(
    {
      ...subtask,
      approval: { ...approval, confirmedTotal: total, notice: null },
    },
    approval,
  );
}

export function applyMonitorItems(subtask: LiveSubtask, items: FeedItem[], now: number): LiveSubtask {
  const monitor = subtask.monitor || {
    intervalMs: 15 * 60_000,
    lastCheckAt: null,
    newCount: 0,
    seenIds: [],
    latestItems: [],
  };
  const safeItems = items.map((item) => ({
    ...item,
    url: sanitizeHttpsUrl(item.url),
  }));
  const diff = diffFeed(monitor.seenIds, safeItems);
  const summary = diff.newCount === 0
    ? 'No new items since the last check.'
    : diff.fresh.map((item) => item.url ? `${item.title}\n${item.url}` : item.title).join('\n\n');
  return {
    ...subtask,
    status: 'monitoring',
    blockKind: null,
    blockedReason: null,
    lastStep: diff.newCount === 0 ? 'Checked. Nothing new.' : `Checked. ${diff.newCount} new.`,
    resultText: summary,
    resultLinks: diff.fresh.map((item) => item.url).filter((url): url is string => Boolean(url)),
    monitor: {
      ...monitor,
      lastCheckAt: now,
      newCount: diff.newCount,
      seenIds: diff.seenIds,
      latestItems: diff.fresh,
    },
  };
}

export function statusLabel(subtask: LiveSubtask): string {
  if (subtask.blockKind === 'launch') return 'Launch link';
  if (subtask.blockKind === 'error' || (subtask.status === 'blocked' && subtask.blockKind !== 'missing_token' && subtask.blockKind !== 'no_executor' && subtask.blockKind !== 'over_cap')) {
    return 'Failed';
  }
  if (subtask.status === 'blocked') return 'Blocked';
  if (subtask.status === 'waiting_approval') return 'Waiting for approval';
  if (subtask.status === 'monitoring') return 'Monitoring';
  if (subtask.status === 'running') return 'Running';
  if (subtask.status === 'done') return 'Done';
  return 'Queued';
}

export function applySubtaskReassignment(
  subtask: LiveSubtask,
  alternative: AgentAlternative,
): LiveSubtask {
  if (alternative.agentId === subtask.agentId) return subtask;

  const currentSignals: RationaleSignals = subtask.rationaleSignals ?? {
    matchedDomain: null,
    matchedCapabilities: [],
    connectionBonus: 0,
    availability: 'available',
    scoreLead: null,
    runnerUpName: null,
    overrideBoost: 0,
  };

  const previousMode: AgentAlternative['mode'] =
    subtask.mode === 'capability_gap' ? 'unassigned' : subtask.mode;

  const previousAsAlt: AgentAlternative = {
    agentId: subtask.agentId,
    agentName: subtask.agentName,
    connectionType: subtask.connectionType,
    endpointUrl: subtask.endpointUrl,
    authRequired: subtask.authRequired,
    mode: previousMode,
    launchUrl: subtask.launchUrl,
    score: subtask.score,
    fitSummary: buildSummaryFromSignals(currentSignals, previousMode),
    rationale: subtask.rationale,
    rationaleSignals: currentSignals,
  };

  const existingAlternatives = Array.isArray(subtask.alternatives) ? subtask.alternatives : [];
  const nextAlternatives = [
    ...(subtask.agentId ? [previousAsAlt] : []),
    ...existingAlternatives.filter((entry) => entry.agentId !== alternative.agentId),
  ].sort((a, b) => b.score - a.score || a.agentName.localeCompare(b.agentName));

  return {
    ...subtask,
    recommendedAgentId: subtask.recommendedAgentId || subtask.agentId,
    recommendedAgentName: subtask.recommendedAgentName || subtask.agentName,
    agentId: alternative.agentId,
    agentName: alternative.agentName,
    connectionType: alternative.connectionType,
    endpointUrl: alternative.endpointUrl,
    authRequired: alternative.authRequired,
    mode: alternative.mode,
    score: alternative.score,
    rationale: alternative.rationale,
    rationaleSignals: alternative.rationaleSignals,
    alternatives: nextAlternatives,
    launchUrl: alternative.launchUrl,
    approved: subtask.requiresApproval ? false : subtask.approved,
    status: 'queued',
    blockKind: null,
    blockedReason: null,
    unblockAction: null,
    lastStep: `Switched to ${alternative.agentName}.`,
    startedAt: null,
    resultText: '',
    resultLinks: [],
    tools: [],
    monitor: subtask.monitor
      ? { ...subtask.monitor, lastCheckAt: null, newCount: 0, seenIds: [], latestItems: [] }
      : null,
  };
}

function buildSummaryFromSignals(
  signals: RationaleSignals,
  mode: AgentChoice['mode'],
): string {
  const bits: string[] = [];
  if (signals.matchedDomain) bits.push(`${signals.matchedDomain} fit`);
  else bits.push('Fallback');
  if (signals.matchedCapabilities.length > 0) bits.push(signals.matchedCapabilities.slice(0, 2).join(', '));
  bits.push(mode === 'mcp' ? 'MCP' : mode === 'launch' ? 'Launch' : 'Unassigned');
  if (signals.overrideBoost > 0) bits.push(`+${signals.overrideBoost} override`);
  bits.push(signals.availability);
  return bits.join(' · ');
}

function fromPlanned(planned: PlannedSubtask, id: string, dependsOn: string[]): LiveSubtask {
  const item = planned.inputs.find((input) => input.label === 'Item')?.value || planned.instruction;
  const address = planned.inputs.find((input) => input.label === 'Delivery address')?.value || '';
  return {
    id,
    title: planned.title,
    instruction: planned.instruction,
    kind: planned.kind,
    inputs: planned.inputs,
    successCondition: planned.successCondition,
    dependsOn,
    requiresApproval: planned.requiresApproval,
    approvalReason: planned.approvalReason,
    approved: false,
    isMonitor: planned.isMonitor,
    recommendedAgentId: planned.recommendedAgentId || planned.assignment.agentId,
    recommendedAgentName: planned.recommendedAgentName || planned.assignment.agentName,
    agentId: planned.assignment.agentId,
    agentName: planned.assignment.agentName,
    connectionType: planned.assignment.connectionType,
    endpointUrl: planned.assignment.endpointUrl,
    authRequired: planned.assignment.authRequired,
    mode: planned.assignment.mode,
    score: planned.assignment.score,
    rationale: planned.assignment.rationale,
    rationaleSignals: planned.assignment.rationaleSignals,
    alternatives: planned.alternatives,
    launchUrl: planned.assignment.launchUrl,
    status: 'queued',
    blockKind: null,
    blockedReason: null,
    unblockAction: null,
    lastStep: 'Split and assigned.',
    startedAt: null,
    resultText: '',
    resultLinks: [],
    tools: [],
    approval: planned.requiresApproval
      ? {
          item,
          total: '',
          address,
          recipient: '',
          message: planned.instruction,
          cap: planned.cap,
          confirmedTotal: null,
          notice: null,
        }
      : null,
    monitor: planned.isMonitor
      ? { intervalMs: 15 * 60_000, lastCheckAt: null, newCount: 0, seenIds: [], latestItems: [] }
      : null,
  };
}

function ensureApproval(subtask: LiveSubtask): LiveApproval {
  return subtask.approval || {
    item: subtask.instruction,
    total: '',
    address: '',
    recipient: '',
    message: subtask.instruction,
    cap: null,
    confirmedTotal: null,
    notice: null,
  };
}

function parseMoney(value: string): number | null {
  const match = value.replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null;
}

function makeId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
}
