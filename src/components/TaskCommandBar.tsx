import { useMemo, useState } from 'react';
import { ArrowRight, X } from 'lucide-react';
import { EXAMPLE_ROUTING_PROMPTS } from '../lib/starterAgents';
import type { OverrideHint } from '../lib/capabilityScoring';
import { buildPlan, rosterForRouting, type RoutePlan } from '../lib/switchboardRouter';
import type { AgentRecord, TaskPriority } from '../types';

interface TaskCommandBarProps {
  agents: AgentRecord[];
  activeTaskCountByAgent?: Record<string, number>;
  overrideHints?: OverrideHint[];
  draftPrompt: string;
  draftPriority: TaskPriority;
  onDraftPromptChange: (value: string) => void;
  onDraftPriorityChange: (value: TaskPriority) => void;
  onStart: (plan: RoutePlan) => void;
}

export function TaskCommandBar({
  agents,
  activeTaskCountByAgent,
  overrideHints,
  draftPrompt,
  draftPriority,
  onDraftPromptChange,
  onDraftPriorityChange,
  onStart,
}: TaskCommandBarProps) {
  const [plan, setPlan] = useState<RoutePlan | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const roster = useMemo(
    () =>
      rosterForRouting(
        agents.map((agent) => ({
          id: agent.id,
          name: agent.name,
          tagline: agent.tagline,
          description: agent.description,
          capabilities: agent.capabilities,
          connectionType: agent.connectionType,
          endpointUrl: agent.endpointUrl,
          availability: agent.availability,
          maxConcurrentTasks: agent.maxConcurrentTasks,
        })),
        activeTaskCountByAgent,
      ),
    [agents, activeTaskCountByAgent],
  );

  const routePrompt = (prompt: string, priority: TaskPriority) => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setErrorMessage('Describe what you want done. Switchboard will split it from there.');
      setPlan(null);
      return;
    }
    const next = buildPlan(trimmed, roster, priority, { overrideHints });
    setErrorMessage(null);
    if (next.needsConfirm) {
      setPlan(next);
      return;
    }
    setPlan(null);
    onDraftPromptChange('');
    onStart(next);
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
        <div className="bg-white border border-slate-300 rounded-2xl shadow-xs focus-within:border-blue-600 focus-within:ring-4 focus-within:ring-blue-600/10 transition-all">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 p-2 sm:pl-4">
            <input
              type="text"
              value={draftPrompt}
              onChange={(event) => onDraftPromptChange(event.target.value)}
              maxLength={1000}
              placeholder="Find me a new job, monitor news about X, and order Y on Amazon"
              aria-label="Describe what you want done"
              className="w-full py-2 text-sm sm:text-base text-slate-900 placeholder:text-slate-400 bg-transparent focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-100 shrink-0">
              <label htmlFor="router-priority" className="sr-only">Task priority</label>
              <select
                id="router-priority"
                value={draftPriority}
                onChange={(event) => onDraftPriorityChange(event.target.value as TaskPriority)}
                className="h-10 px-3 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 cursor-pointer"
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

      {!plan && (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-2 gap-y-1.5">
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
              className="px-2.5 py-1 text-xs font-medium text-slate-600 hover:text-slate-950 bg-slate-100 hover:bg-slate-200/80 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="mt-4 text-sm text-red-700">{errorMessage}</p>
      )}

      {plan && (
        <div className="mt-5 bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 text-left">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-950">Confirm this split</h2>
              <p className="mt-1 text-sm text-slate-600">
                {plan.subtasks.length} {plan.subtasks.length === 1 ? 'subtask' : 'subtasks'}. One
                approval covers the batch. Orders and messages still pause again before anything is sent.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPlan(null)}
              aria-label="Dismiss split"
              className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <ul className="mt-4 space-y-3">
            {plan.confirmReasons.map((reason) => (
              <li key={reason} className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                {reason}
              </li>
            ))}
          </ul>
          <ol className="mt-4 space-y-3">
            {plan.subtasks.map((subtask, index) => (
              <li key={`${subtask.title}-${index}`} className="border border-slate-200 rounded-xl p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-950">{subtask.title}</h3>
                  <ConnectionBadge mode={subtask.assignment.mode} name={subtask.assignment.agentName} />
                </div>
                <p className="mt-1.5 text-xs text-slate-600">{subtask.assignment.rationale}</p>
                {subtask.assignment.matchedCapabilities && subtask.assignment.matchedCapabilities.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {subtask.assignment.matchedCapabilities.map((cap) => (
                      <span
                        key={cap}
                        className="text-[11px] font-medium text-slate-700 bg-slate-100 border border-slate-200 rounded-md px-1.5 py-0.5"
                      >
                        {cap}
                      </span>
                    ))}
                  </div>
                )}
                {subtask.assignment.mode === 'unassigned' &&
                  subtask.assignment.recommendedConnectors &&
                  subtask.assignment.recommendedConnectors.length > 0 && (
                    <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
                      <span className="font-semibold">Suggested connectors: </span>
                      {subtask.assignment.recommendedConnectors
                        .map((connector) =>
                          connector.matchedCapabilities.length > 0
                            ? `${connector.name} (${connector.matchedCapabilities.join(', ')})`
                            : connector.name,
                        )
                        .join(' · ')}
                    </div>
                  )}
                <p className="mt-2 text-xs text-slate-500">Done when: {subtask.successCondition}</p>
                <dl className="mt-2 grid gap-1">
                  {subtask.inputs.map((input) => (
                    <div key={input.label} className="text-xs text-slate-700">
                      <dt className="inline font-semibold">{input.label}: </dt>
                      <dd className="inline">{input.value}</dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ol>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={() => {
                const confirmed = plan;
                setPlan(null);
                onDraftPromptChange('');
                onStart(confirmed);
              }}
              className="h-10 px-4 text-sm font-semibold text-white bg-blue-600 rounded-xl hover:bg-blue-700 cursor-pointer"
            >
              Approve and run
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function ConnectionBadge({ mode, name }: { mode: RoutePlan['subtasks'][number]['assignment']['mode']; name: string }) {
  if (mode === 'mcp') {
    return <span className="text-[11px] font-semibold text-blue-800 bg-blue-50 border border-blue-200 rounded-md px-1.5 py-0.5">{name} · MCP</span>;
  }
  if (mode === 'webhook') {
    return <span className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-1.5 py-0.5">{name} · Webhook</span>;
  }
  if (mode === 'local') {
    return <span className="text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-1.5 py-0.5">{name} · Local</span>;
  }
  if (mode === 'launch') {
    return <span className="text-[11px] font-semibold text-violet-800 bg-violet-50 border border-violet-200 rounded-md px-1.5 py-0.5">Opens in {name}</span>;
  }
  return <span className="text-[11px] font-semibold text-slate-700 bg-slate-100 border border-slate-200 rounded-md px-1.5 py-0.5">Capability gap</span>;
}
