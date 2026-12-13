import { useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, ArrowRight, ExternalLink, X } from 'lucide-react';
import type { ConnectorPreset } from '../lib/agentConnectors';
import { filterPlanToCoveredSubtasks } from '../lib/promptRuns';
import { InlineFeedback } from './InlineFeedback';
import { EXAMPLE_ROUTING_PROMPTS } from '../lib/starterAgents';
import {
  buildPlan,
  rosterForRouting,
  swapPlannedSubtaskAgent,
  type AgentAlternative,
  type OverrideHint,
  type RoutePlan,
} from '../lib/switchboardRouter';
import type { AgentRecord, TaskPriority } from '../types';
import { AgentSwitcherStrip, FitSignalChips, formatAgentMetaLine } from './RoutingSignalsStrip';

interface TaskCommandBarProps {
  agents: AgentRecord[];
  overrideHints?: OverrideHint[];
  activeTaskCountByAgent?: Record<string, number>;
  draftPrompt: string;
  draftPriority: TaskPriority;
  onDraftPromptChange: (value: string) => void;
  onDraftPriorityChange: (value: TaskPriority) => void;
  onStart: (plan: RoutePlan) => void;
  onQuickConnectPreset: (preset: ConnectorPreset) => Promise<void>;
  quickConnectingId?: string | null;
  onOpenConnections?: () => void;
}

export function TaskCommandBar({
  agents,
  overrideHints = [],
  activeTaskCountByAgent,
  draftPrompt,
  draftPriority,
  onDraftPromptChange,
  onDraftPriorityChange,
  onStart,
  onQuickConnectPreset,
  quickConnectingId = null,
  onOpenConnections,
}: TaskCommandBarProps) {
  const [pendingReview, setPendingReview] = useState<{ prompt: string; priority: TaskPriority } | null>(null);
  const [swappedAgents, setSwappedAgents] = useState<Record<number, string>>({});
  const [reviewBeforeRun, setReviewBeforeRun] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const roster = useMemo(
    () => rosterForRouting(agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      description: agent.description,
      capabilities: agent.capabilities,
      connectionType: agent.connectionType,
      endpointUrl: agent.endpointUrl,
      availability: agent.availability,
      maxConcurrentTasks: agent.maxConcurrentTasks,
      activeTaskCount: activeTaskCountByAgent?.[agent.id] ?? 0,
    }))),
    [agents, activeTaskCountByAgent],
  );

  const basePlan = useMemo(
    () => (pendingReview ? buildPlan(pendingReview.prompt, roster, pendingReview.priority, overrideHints) : null),
    [pendingReview, roster, overrideHints],
  );

  const plan = useMemo(() => {
    if (!basePlan) return null;
    if (Object.keys(swappedAgents).length === 0) return basePlan;
    return {
      ...basePlan,
      subtasks: basePlan.subtasks.map((subtask, index) => {
        const chosenId = swappedAgents[index];
        if (!chosenId || chosenId === subtask.assignment.agentId) return subtask;
        const alt = subtask.alternatives.find((entry) => entry.agentId === chosenId);
        return alt ? swapPlannedSubtaskAgent(subtask, alt) : subtask;
      }),
    };
  }, [basePlan, swappedAgents]);

  const coveredCount = useMemo(
    () => (plan ? plan.subtasks.filter((subtask) => subtask.assignment.mode !== 'capability_gap').length : 0),
    [plan],
  );

  const gapCount = useMemo(
    () => (plan ? plan.subtasks.filter((subtask) => subtask.assignment.mode === 'capability_gap').length : 0),
    [plan],
  );

  const routePrompt = (prompt: string, priority: TaskPriority) => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setErrorMessage('Describe what you want done. Switchboard will split it from there.');
      setPendingReview(null);
      setSwappedAgents({});
      return;
    }
    const next = buildPlan(trimmed, roster, priority, overrideHints);
    setErrorMessage(null);
    if (next.needsConfirm || reviewBeforeRun) {
      setSwappedAgents({});
      setPendingReview({ prompt: trimmed, priority });
      return;
    }
    setPendingReview(null);
    setSwappedAgents({});
    onDraftPromptChange('');
    onStart(next);
  };

  const handleSwapPlannedAgent = (subtaskIndex: number, alternative: AgentAlternative) => {
    setSwappedAgents((current) => ({
      ...current,
      [subtaskIndex]: alternative.agentId,
    }));
  };

  const handlePrimaryAction = () => {
    if (!plan || coveredCount === 0) return;
    const planToRun = gapCount > 0 ? filterPlanToCoveredSubtasks(plan) : plan;
    setPendingReview(null);
    setSwappedAgents({});
    onDraftPromptChange('');
    onStart(planToRun);
  };

  return (
    <section className="w-full max-w-4xl mx-auto">
      <div className="text-center">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-950">
          One place to ask
        </h1>
        <p className="mt-1.5 text-sm text-slate-600">
          Switchboard splits the request, sends each part to an agent that can run it, and keeps
          every result on this page.
        </p>
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          routePrompt(draftPrompt, draftPriority);
        }}
        className="mt-5"
      >
        <div className="bg-white border border-slate-300 rounded-2xl shadow-xs focus-within:border-blue-600 focus-within:ring-4 focus-within:ring-blue-600/10 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-[var(--focus-ring-color)] has-[input:focus-visible]:outline-offset-[var(--focus-ring-offset)] transition-all">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 p-2 sm:pl-4">
            <input
              type="text"
              value={draftPrompt}
              onChange={(event) => onDraftPromptChange(event.target.value)}
              maxLength={1000}
              placeholder="Find me a new job, monitor news about X, and order Y on Amazon"
              aria-label="Describe what you want done"
              className="w-full py-2 text-sm sm:text-base text-slate-900 placeholder:text-slate-400 bg-transparent focus-visible:outline-2 focus-visible:outline-transparent"
            />
            <div className="flex items-center justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 shrink-0">
              <label htmlFor="router-priority" className="sr-only">Task priority</label>
              <select
                id="router-priority"
                value={draftPriority}
                onChange={(event) => onDraftPriorityChange(event.target.value as TaskPriority)}
                className="h-10 px-3 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 cursor-pointer"
              >
                <option value="low">Low</option>
                <option value="medium">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
              <button
                type="submit"
                disabled={!draftPrompt.trim()}
                className="h-10 px-4 inline-flex items-center gap-2 text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>Route</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </form>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={reviewBeforeRun}
            aria-label="Review before run"
            onClick={() => setReviewBeforeRun((prev) => !prev)}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
              reviewBeforeRun
                ? 'bg-slate-900 border-slate-900'
                : 'bg-slate-100 border-slate-300'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                reviewBeforeRun
                  ? 'translate-x-4.5 bg-white'
                  : 'translate-x-0.5 bg-slate-500'
              }`}
            />
          </button>
          <span className="text-xs font-medium text-slate-600">Review before run</span>
        </div>

        {!plan && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="text-xs text-slate-400">Try:</span>
            {EXAMPLE_ROUTING_PROMPTS.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => {
                  onDraftPromptChange(item.prompt);
                  onDraftPriorityChange(item.priority);
                  routePrompt(item.prompt, item.priority);
                }}
                className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-950 bg-slate-100 hover:bg-slate-200/80 rounded-full transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <InlineFeedback
        variant="error"
        layout="text"
        message={errorMessage}
        className="mt-4 text-sm"
      />

      {plan && (
        <div className="mt-5 bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 text-left">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-950">Confirm this split</h2>
              {gapCount === 0 && (
                <p className="mt-1 text-sm text-slate-600">
                  {plan.confirmReasons.length > 0
                    ? `All ${plan.subtasks.length} ${plan.subtasks.length === 1 ? 'subtask is' : 'subtasks are'} covered. Orders and messages still pause again before anything is sent.`
                    : 'Review before run is enabled. Inspect fit signals or swap agents before starting.'}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs font-medium text-slate-500">
                {plan.subtasks.length} {plan.subtasks.length === 1 ? 'subtask' : 'subtasks'} detected
              </span>
              <button
                type="button"
                onClick={() => {
                  setPendingReview(null);
                  setSwappedAgents({});
                }}
                aria-label="Dismiss split"
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {plan.confirmReasons.length > 0 && (
            <ul className="mt-3 space-y-2">
              {plan.confirmReasons.map((reason) => {
                const isGapNotice = /capability gap/i.test(reason);
                return (
                  <li
                    key={reason}
                    className={`flex items-start gap-2.5 text-xs rounded-lg px-3.5 py-2.5 border ${
                      isGapNotice
                        ? 'bg-slate-50 border-slate-200 text-slate-800'
                        : 'bg-amber-50 border-amber-200 text-amber-800'
                    }`}
                  >
                    <AlertTriangle
                      className={`w-4 h-4 mt-0.5 shrink-0 ${isGapNotice ? 'text-red-600' : 'text-amber-600'}`}
                    />
                    <span>{reason}</span>
                  </li>
                );
              })}
            </ul>
          )}

          <ol className="mt-4 space-y-3">
            {plan.subtasks.map((subtask, index) => {
              const isGap = subtask.assignment.mode === 'capability_gap';
              const overriddenFrom =
                subtask.recommendedAgentId && subtask.recommendedAgentId !== subtask.assignment.agentId
                  ? subtask.recommendedAgentName
                  : null;
              return (
                <li key={`${subtask.title}-${index}`} className="border border-slate-200 rounded-xl p-4 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-slate-100 text-slate-700 text-[11px] font-semibold shrink-0">
                        {index + 1}
                      </span>
                      <h3 className="text-sm font-semibold text-slate-950">{subtask.title}</h3>
                    </div>
                    <ConnectionBadge mode={subtask.assignment.mode} name={subtask.assignment.agentName} />
                  </div>

                  {!isGap && (
                    <div className="mt-1 sm:ml-7">
                      <p className="text-xs text-slate-600 tabular-nums">
                        {formatAgentMetaLine({
                          agentName: subtask.assignment.agentName,
                          mode: subtask.assignment.mode,
                          score: subtask.assignment.score,
                          signals: subtask.assignment.rationaleSignals,
                        })}
                      </p>
                      <FitSignalChips
                        signals={subtask.assignment.rationaleSignals}
                        overriddenFrom={overriddenFrom}
                      />
                    </div>
                  )}

                  <p className="mt-2 sm:ml-7 text-xs text-slate-600">{subtask.assignment.rationale}</p>

                  {!isGap && (
                    <div className="sm:ml-7">
                      <AgentSwitcherStrip
                        currentAgentName={subtask.assignment.agentName}
                        currentScore={subtask.assignment.score}
                        alternatives={subtask.alternatives}
                        onSelect={(alternative) => handleSwapPlannedAgent(index, alternative)}
                      />
                    </div>
                  )}

                  {isGap && subtask.recommendations.length > 0 && (
                    <div className="mt-3 sm:ml-7 bg-slate-50/80 border border-slate-200 rounded-xl p-3">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
                        Recommended external agents
                      </div>
                      <div className="space-y-2">
                        {subtask.recommendations.map((rec) => {
                          const isConnecting = quickConnectingId === rec.preset.id;
                          return (
                            <div
                              key={rec.preset.id}
                              className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-white border border-slate-200 rounded-lg px-3 py-2"
                            >
                              <div className="flex flex-wrap items-center gap-2 min-w-0">
                                <span className="text-sm font-semibold text-slate-950">
                                  {rec.preset.agent.name}
                                </span>
                                {rec.protocolLabel === 'MCP' ? (
                                  <span className="inline-flex items-center bg-blue-50 text-blue-700 border border-blue-200 text-[11px] font-semibold px-2 py-0.5 rounded-full">
                                    MCP
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 bg-violet-50 text-violet-700 border border-violet-200 text-[11px] font-semibold px-2 py-0.5 rounded-full">
                                    <span>Launch link</span>
                                    <ExternalLink className="w-3 h-3" />
                                  </span>
                                )}
                                <span className="text-xs text-slate-500">{rec.host}</span>
                                {rec.matchedCapabilities.length > 0 && (
                                  <>
                                    <span className="text-slate-300" aria-hidden="true">•</span>
                                    <span className="text-xs text-slate-500">
                                      {rec.matchedCapabilities.join(', ')}
                                    </span>
                                  </>
                                )}
                              </div>
                              <button
                                type="button"
                                disabled={Boolean(quickConnectingId)}
                                onClick={() => void onQuickConnectPreset(rec.preset)}
                                className="h-8 px-3 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                {isConnecting ? 'Connecting...' : 'Connect & assign'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {!isGap && (
                    <div className="mt-2.5 sm:ml-7 space-y-1.5">
                      <p className="text-xs text-slate-500">Done when: {subtask.successCondition}</p>
                      <dl className="grid gap-0.5">
                        {subtask.inputs.map((input) => (
                          <div key={input.label} className="text-xs text-slate-700">
                            <dt className="inline font-semibold">{input.label}: </dt>
                            <dd className="inline">{input.value}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>

          <div className="mt-4 pt-4 border-t border-slate-200 flex flex-wrap items-center justify-end gap-2.5">
            {gapCount > 0 && onOpenConnections && (
              <button
                type="button"
                onClick={onOpenConnections}
                className="h-10 px-4 text-sm font-medium text-slate-800 bg-white hover:bg-slate-50 border border-slate-300 rounded-xl transition-colors cursor-pointer"
              >
                Open Connections
              </button>
            )}
            <button
              type="button"
              disabled={coveredCount === 0}
              onClick={handlePrimaryAction}
              className={`h-10 px-4 text-sm font-semibold rounded-xl transition-colors ${
                coveredCount === 0
                  ? 'bg-blue-100 text-blue-600 cursor-not-allowed'
                  : 'bg-blue-600 text-white hover:bg-blue-700 cursor-pointer'
              }`}
            >
              {gapCount > 0 && coveredCount > 0 ? 'Run covered subtasks only' : 'Approve and run'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function ConnectionBadge({ mode, name }: { mode: RoutePlan['subtasks'][number]['assignment']['mode']; name: string }) {
  if (mode === 'capability_gap') {
    return (
      <span className="inline-flex items-center gap-1 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2.5 py-0.5">
        <AlertCircle className="w-3.5 h-3.5" />
        <span>Capability gap</span>
      </span>
    );
  }
  if (mode === 'mcp') {
    return (
      <span className="text-[11px] font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-full px-2.5 py-0.5">
        {name} · MCP
      </span>
    );
  }
  if (mode === 'launch') {
    return (
      <span className="text-[11px] font-semibold text-violet-800 bg-violet-50 border border-violet-200 rounded-full px-2.5 py-0.5">
        Opens in {name}
      </span>
    );
  }
  return (
    <span className="text-[11px] font-semibold text-slate-700 bg-slate-100 border border-slate-200 rounded-full px-2.5 py-0.5">
      No MCP executor
    </span>
  );
}
