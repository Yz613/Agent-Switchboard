import React, { useEffect, useState } from 'react';
import { ArrowRight, Check, ExternalLink, RefreshCw, Search, Send, X } from 'lucide-react';
import {
  buildLaunchUrl,
  copyPromptToClipboard,
  dispatchToAgentWebhook,
  resolveConnectionType,
} from '../lib/agentConnectors';
import {
  ACCENT_SWATCHES,
  AVAILABILITY_META,
  EXAMPLE_ROUTING_PROMPTS,
} from '../lib/starterAgents';
import {
  AgentRecord,
  RoutingRecommendation,
  TaskPriority,
} from '../types';

interface TaskCommandBarProps {
  agents: AgentRecord[];
  activeTaskCountByAgent: Record<string, number>;
  draftPrompt: string;
  draftPriority: TaskPriority;
  onDraftPromptChange: (value: string) => void;
  onDraftPriorityChange: (value: TaskPriority) => void;
  onAssign: (params: {
    title: string;
    description: string;
    priority: TaskPriority;
    recommendedAgentId: string;
    recommendedAgentName: string;
    assignedAgentId: string;
    assignedAgentName: string;
    matchScore: number;
    rationale: string;
  }) => Promise<void>;
  onSelectAgent: (agentId: string) => void;
  onOpenConnectAgent: () => void;
  onNotify: (msg: string) => void;
}

export function TaskCommandBar({
  agents,
  activeTaskCountByAgent,
  draftPrompt,
  draftPriority,
  onDraftPromptChange,
  onDraftPriorityChange,
  onAssign,
  onSelectAgent,
  onOpenConnectAgent,
  onNotify,
}: TaskCommandBarProps) {
  const [routing, setRouting] = useState(false);
  const [assigningAgentId, setAssigningAgentId] = useState<string | null>(null);
  const [recommendation, setRecommendation] = useState<RoutingRecommendation | null>(null);
  const [editableTitle, setEditableTitle] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (recommendation) {
      setEditableTitle(recommendation.suggestedTaskTitle);
    }
  }, [recommendation]);

  const agentMap = new Map(agents.map((a) => [a.id, a]));

  const runRoute = async (promptToRoute: string, priorityToRoute: TaskPriority) => {
    const trimmed = promptToRoute.trim();
    if (!trimmed) {
      setErrorMessage('Enter a task description so Switchboard can recommend the right agent.');
      return;
    }
    if (agents.length === 0) {
      setErrorMessage('Connect at least one agent below before routing a task.');
      return;
    }

    setRouting(true);
    setErrorMessage(null);
    setRecommendation(null);

    try {
      const response = await fetch('/api/route-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: trimmed,
          priority: priorityToRoute,
          agents: agents.map((agent) => ({
            id: agent.id,
            name: agent.name,
            tagline: agent.tagline,
            description: agent.description,
            capabilities: agent.capabilities,
            availability: agent.availability,
            activeTaskCount: activeTaskCountByAgent[agent.id] || 0,
            maxConcurrentTasks: agent.maxConcurrentTasks,
          })),
        }),
      });

      const payload = (await response.json()) as Partial<RoutingRecommendation> & { error?: string };

      if (!response.ok) {
        throw new Error(payload.error || 'Unable to route task right now.');
      }

      if (!payload.primaryAgentId || !agentMap.has(payload.primaryAgentId)) {
        throw new Error('Recommended agent is no longer in your roster. Please retry.');
      }

      setRecommendation({
        prompt: trimmed,
        priority: priorityToRoute,
        suggestedTaskTitle: payload.suggestedTaskTitle || trimmed.slice(0, 80),
        primaryAgentId: payload.primaryAgentId,
        matchScore: payload.matchScore ?? 85,
        capabilityScore: payload.capabilityScore ?? 85,
        availabilityScore: payload.availabilityScore ?? 85,
        rationale: payload.rationale || 'Best balance of capabilities and current availability.',
        alternatives: Array.isArray(payload.alternatives) ? payload.alternatives : [],
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to route task.');
    } finally {
      setRouting(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runRoute(draftPrompt, draftPriority);
  };

  const handleAssignTo = async (
    targetAgentId: string,
    overrideScore?: number,
    options?: { alsoDispatchWebhook?: boolean; silentToast?: boolean },
  ) => {
    if (!recommendation) return;
    const primaryAgent = agentMap.get(recommendation.primaryAgentId);
    const targetAgent = agentMap.get(targetAgentId);
    if (!primaryAgent || !targetAgent) {
      setErrorMessage('That agent is no longer available in your roster.');
      return;
    }

    const finalTitle = editableTitle.trim() || recommendation.suggestedTaskTitle;
    const finalScore = overrideScore ?? recommendation.matchScore;

    setAssigningAgentId(targetAgentId);
    setErrorMessage(null);
    try {
      await onAssign({
        title: finalTitle,
        description: recommendation.prompt,
        priority: recommendation.priority,
        recommendedAgentId: primaryAgent.id,
        recommendedAgentName: primaryAgent.name,
        assignedAgentId: targetAgent.id,
        assignedAgentName: targetAgent.name,
        matchScore: finalScore,
        rationale: recommendation.rationale,
      });

      if (
        options?.alsoDispatchWebhook &&
        resolveConnectionType(targetAgent) === 'webhook' &&
        targetAgent.endpointUrl
      ) {
        const res = await dispatchToAgentWebhook({
          endpointUrl: targetAgent.endpointUrl,
          agentName: targetAgent.name,
          taskTitle: finalTitle,
          prompt: recommendation.prompt,
          priority: recommendation.priority,
          matchScore: finalScore,
        });
        onNotify(res.message);
      }

      setRecommendation(null);
      onDraftPromptChange('');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to assign task.');
    } finally {
      setAssigningAgentId(null);
    }
  };

  const primaryAgent = recommendation ? agentMap.get(recommendation.primaryAgentId) : undefined;
  const primaryActive = primaryAgent ? activeTaskCountByAgent[primaryAgent.id] || 0 : 0;
  const primaryConnType = primaryAgent ? resolveConnectionType(primaryAgent) : 'none';
  const primaryLaunchUrl =
    primaryAgent && recommendation && primaryConnType === 'web_launch'
      ? buildLaunchUrl(primaryAgent.endpointUrl, recommendation.prompt)
      : null;

  return (
    <section className="w-full max-w-4xl mx-auto">
      <div className="text-center">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-950">
          Route a new task
        </h1>
        <p className="mt-1.5 text-sm text-slate-600">
          Type what you need done—Switchboard picks the best-fit agent based on skills and live
          workload.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="mt-5">
        <div className="bg-white border border-slate-300 rounded-2xl shadow-xs focus-within:border-blue-600 focus-within:ring-4 focus-within:ring-blue-600/10 transition-all">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 p-2 sm:pl-4">
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <Search className="w-5 h-5 text-slate-400 shrink-0" />
              <input
                type="text"
                value={draftPrompt}
                onChange={(e) => onDraftPromptChange(e.target.value)}
                maxLength={1000}
                placeholder="Describe a task to route to the right agent..."
                aria-label="Describe a new task to route"
                className="w-full py-2 text-sm sm:text-base text-slate-900 placeholder:text-slate-400 bg-transparent focus:outline-none"
              />
              {draftPrompt && (
                <button
                  type="button"
                  onClick={() => {
                    onDraftPromptChange('');
                    setRecommendation(null);
                    setErrorMessage(null);
                  }}
                  aria-label="Clear task input"
                  className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 shrink-0">
              <label htmlFor="router-priority" className="sr-only">
                Task priority
              </label>
              <select
                id="router-priority"
                value={draftPriority}
                onChange={(e) => onDraftPriorityChange(e.target.value as TaskPriority)}
                className="h-10 px-3 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 cursor-pointer"
              >
                <option value="low">Low</option>
                <option value="medium">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>

              <button
                type="submit"
                disabled={routing || !draftPrompt.trim()}
                className="h-10 px-4 inline-flex items-center gap-2 text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>{routing ? 'Routing...' : 'Recommend'}</span>
                {!routing && <ArrowRight className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      </form>

      {agents.length > 0 && !recommendation && !routing && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-2 gap-y-1.5">
          <span className="text-xs text-slate-400">Try:</span>
          {EXAMPLE_ROUTING_PROMPTS.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => {
                onDraftPromptChange(item.prompt);
                onDraftPriorityChange(item.priority);
                void runRoute(item.prompt, item.priority);
              }}
              className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-950 bg-slate-100 hover:bg-slate-200/80 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mt-4 p-3.5 rounded-xl border border-red-200 bg-red-50 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <p className="text-xs sm:text-sm text-red-800">{errorMessage}</p>
          <div className="flex items-center gap-2 shrink-0">
            {agents.length === 0 ? (
              <button
                type="button"
                onClick={onOpenConnectAgent}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer whitespace-nowrap"
              >
                Connect agent
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void runRoute(draftPrompt, draftPriority)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-900 bg-white border border-red-200 rounded-lg hover:bg-red-100/60 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>
      )}

      {routing && (
        <div
          aria-live="polite"
          className="mt-5 bg-white border border-slate-200 rounded-2xl p-6 space-y-4"
        >
          <div className="flex items-center justify-between">
            <div className="h-4 w-36 bg-slate-200 rounded animate-pulse" />
            <div className="h-4 w-24 bg-slate-100 rounded animate-pulse" />
          </div>
          <div className="flex items-start gap-4">
            <div className="w-11 h-11 rounded-xl bg-slate-200 animate-pulse shrink-0" />
            <div className="flex-1 space-y-2.5">
              <div className="h-5 w-44 bg-slate-200 rounded animate-pulse" />
              <div className="h-4 w-full bg-slate-100 rounded animate-pulse" />
            </div>
          </div>
        </div>
      )}

      {recommendation && primaryAgent && !routing && (
        <div
          aria-live="polite"
          className="mt-5 bg-white border border-slate-200 rounded-2xl overflow-hidden"
        >
          <div className="p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span className="font-semibold text-blue-700">Recommended Owner</span>
              <div className="flex items-center gap-2 font-mono tabular-nums">
                <span className="font-semibold text-slate-900">
                  {recommendation.matchScore}% match
                </span>
                <span aria-hidden="true">·</span>
                <span>Skills {recommendation.capabilityScore}%</span>
                <span aria-hidden="true">·</span>
                <span>Availability {recommendation.availabilityScore}%</span>
              </div>
            </div>

            <div className="mt-4 flex flex-col sm:flex-row sm:items-start justify-between gap-5">
              <div className="flex items-start gap-4 min-w-0">
                <div
                  className={`w-11 h-11 rounded-xl border flex items-center justify-center font-semibold text-base shrink-0 ${ACCENT_SWATCHES[primaryAgent.accentColor].monogramBg} ${ACCENT_SWATCHES[primaryAgent.accentColor].monogramText} ${ACCENT_SWATCHES[primaryAgent.accentColor].border}`}
                >
                  {primaryAgent.name.slice(0, 2).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <button
                      type="button"
                      onClick={() => onSelectAgent(primaryAgent.id)}
                      className="text-lg font-bold text-slate-950 hover:text-blue-700 transition-colors cursor-pointer"
                    >
                      {primaryAgent.name}
                    </button>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={`text-xs font-semibold ${AVAILABILITY_META[primaryAgent.availability].textClass}`}
                    >
                      {AVAILABILITY_META[primaryAgent.availability].label}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-xs font-mono tabular-nums text-slate-600">
                      {primaryActive} / {primaryAgent.maxConcurrentTasks} running
                    </span>
                  </div>
                  <p className="mt-1.5 text-sm text-slate-800 leading-relaxed">
                    {recommendation.rationale}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap sm:flex-col items-stretch sm:items-end gap-2 shrink-0">
                {primaryLaunchUrl ? (
                  <>
                    <a
                      href={primaryLaunchUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => {
                        void copyPromptToClipboard(recommendation.prompt);
                        void handleAssignTo(primaryAgent.id, recommendation.matchScore);
                        onNotify(`Assigned & launching ${primaryAgent.name} (prompt copied).`);
                      }}
                      className="px-4 py-2.5 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-blue-600 rounded-xl hover:bg-blue-700 transition-colors whitespace-nowrap"
                    >
                      <span>Assign & Open {primaryAgent.name}</span>
                      <ExternalLink className="w-4 h-4" />
                    </a>
                    <button
                      type="button"
                      disabled={assigningAgentId !== null}
                      onClick={() => void handleAssignTo(primaryAgent.id, recommendation.matchScore)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-950 cursor-pointer whitespace-nowrap"
                    >
                      {assigningAgentId === primaryAgent.id ? 'Assigning...' : 'Assign to queue only'}
                    </button>
                  </>
                ) : primaryConnType === 'webhook' ? (
                  <>
                    <button
                      type="button"
                      disabled={assigningAgentId !== null}
                      onClick={() =>
                        void handleAssignTo(primaryAgent.id, recommendation.matchScore, {
                          alsoDispatchWebhook: true,
                        })
                      }
                      className="px-4 py-2.5 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-blue-600 rounded-xl hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <Send className="w-4 h-4" />
                      <span>
                        {assigningAgentId === primaryAgent.id
                          ? 'Dispatching...'
                          : `Assign & Send to ${primaryAgent.name}`}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={assigningAgentId !== null}
                      onClick={() => void handleAssignTo(primaryAgent.id, recommendation.matchScore)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-950 cursor-pointer whitespace-nowrap"
                    >
                      Assign to queue only
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={assigningAgentId !== null}
                    onClick={() => void handleAssignTo(primaryAgent.id, recommendation.matchScore)}
                    className="px-4 py-2.5 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-blue-600 rounded-xl hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <Check className="w-4 h-4" />
                    <span>
                      {assigningAgentId === primaryAgent.id
                        ? 'Assigning...'
                        : `Assign to ${primaryAgent.name}`}
                    </span>
                  </button>
                )}
              </div>
            </div>

            <div className="mt-4 pt-4 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center gap-3">
              <label
                htmlFor="editable-task-title"
                className="text-xs font-medium text-slate-500 whitespace-nowrap shrink-0"
              >
                Task title
              </label>
              <input
                id="editable-task-title"
                type="text"
                value={editableTitle}
                onChange={(e) => setEditableTitle(e.target.value)}
                maxLength={160}
                className="flex-1 px-3 py-1.5 text-sm text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
              />
              <button
                type="button"
                onClick={() => setRecommendation(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>

          {recommendation.alternatives.length > 0 && (
            <div className="bg-slate-50 border-t border-slate-200 px-6 py-4">
              <p className="text-xs font-semibold text-slate-600">Alternatives</p>
              <div className="mt-2 divide-y divide-slate-200">
                {recommendation.alternatives.map((alt) => {
                  const altAgent = agentMap.get(alt.agentId);
                  if (!altAgent) return null;
                  const altActive = activeTaskCountByAgent[altAgent.id] || 0;
                  return (
                    <div
                      key={alt.agentId}
                      className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                          <span className="font-semibold text-slate-900">{altAgent.name}</span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono tabular-nums text-slate-700">
                            {alt.matchScore}% match
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className={AVAILABILITY_META[altAgent.availability].textClass}>
                            {AVAILABILITY_META[altAgent.availability].label}
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono tabular-nums text-slate-500">
                            {altActive} / {altAgent.maxConcurrentTasks} running
                          </span>
                        </div>
                        <p className="mt-0.5 text-xs text-slate-600">{alt.tradeoffNote}</p>
                      </div>
                      <button
                        type="button"
                        disabled={assigningAgentId !== null}
                        onClick={() => void handleAssignTo(altAgent.id, alt.matchScore)}
                        className="px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {assigningAgentId === altAgent.id ? 'Assigning...' : `Assign to ${altAgent.name}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
