import { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Loader2,
  Play,
  RotateCcw,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  buildLaunchUrl,
  copyPromptToClipboard,
  fetchTaskRun,
  resolveConnectionType,
} from '../lib/agentConnectors';
import { resolveExecutionMode } from '../lib/agentExecution';
import { readProviderKeys, resolveApiKeyForAgent } from '../lib/agentKeys';
import { ACCENT_SWATCHES } from '../lib/starterAgents';
import { AgentRecord, ProviderStatusMap, TaskRecord, TaskRunRecord, TaskStatus } from '../types';
import { DisclosureButton } from './ui/DisclosureButton';
import { SegmentedControl } from './ui/SegmentedControl';

type TaskFilter = 'all' | 'running' | 'queued' | 'completed' | 'failed';

interface TaskRunsViewProps {
  uid?: string;
  tasks: TaskRecord[];
  agents: AgentRecord[];
  runsByTaskId: Record<string, TaskRunRecord>;
  providers: ProviderStatusMap;
  onRunLoaded?: (run: TaskRunRecord) => void;
  onRunTask: (task: TaskRecord, agent: AgentRecord, launchedInBrowser?: boolean) => Promise<void>;
  onCancelRun: (taskId: string) => Promise<void>;
  onChainToAgent: (sourceTask: TaskRecord, output: string, targetAgent: AgentRecord) => Promise<void>;
  onUpdateTaskStatus: (taskId: string, status: TaskStatus) => Promise<void>;
  onReassignTask: (taskId: string, agentId: string, agentName: string) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onSelectAgent: (agentId: string) => void;
  onNotify: (msg: string) => void;
}

const PRIORITY_STYLES: Record<string, string> = {
  urgent: 'bg-red-50 text-red-700 border-red-200',
  high: 'bg-amber-50 text-amber-700 border-amber-200',
  medium: 'bg-slate-100 text-slate-700 border-slate-200',
  low: 'bg-slate-50 text-slate-500 border-slate-200',
};

export function TaskRunsView({
  uid,
  tasks,
  agents,
  runsByTaskId,
  providers,
  onRunLoaded,
  onRunTask,
  onCancelRun,
  onChainToAgent,
  onUpdateTaskStatus,
  onReassignTask,
  onDeleteTask,
  onSelectAgent,
  onNotify,
}: TaskRunsViewProps) {
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [startingTaskId, setStartingTaskId] = useState<string | null>(null);
  const [loadedRunsByTaskId, setLoadedRunsByTaskId] = useState<Record<string, TaskRunRecord>>({});
  const [loadingRunByTaskId, setLoadingRunByTaskId] = useState<Record<string, boolean>>({});
  const [runLoadErrorByTaskId, setRunLoadErrorByTaskId] = useState<Record<string, string>>({});
  const [fetchedRunKeyByTaskId, setFetchedRunKeyByTaskId] = useState<Record<string, string>>({});

  const clientProviderKeys = useMemo(() => (uid ? readProviderKeys(uid) : {}), [uid]);
  const activeProviderNames = useMemo(() => {
    const names = new Set<string>();
    for (const [name, active] of Object.entries(providers) as [keyof ProviderStatusMap, boolean][]) {
      if (active) names.add(name.toUpperCase());
    }
    if (clientProviderKeys.gemini) names.add('GEMINI');
    if (clientProviderKeys.openai) names.add('OPENAI');
    if (clientProviderKeys.anthropic) names.add('ANTHROPIC');
    if (clientProviderKeys.xai) names.add('XAI');
    if (clientProviderKeys.ollamaUrl) names.add('OLLAMA');
    return [...names];
  }, [providers, clientProviderKeys]);
  const hasAutonomousProvider = activeProviderNames.length > 0;

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const counts = useMemo(() => {
    let running = 0;
    let queued = 0;
    let completed = 0;
    let failed = 0;
    for (const task of tasks) {
      const run = runsByTaskId[task.id];
      if (run?.status === 'failed') {
        failed += 1;
      } else if (run?.status === 'running' || task.status === 'in_progress') {
        running += 1;
      } else if (task.status === 'completed' || run?.status === 'completed') {
        completed += 1;
      } else {
        queued += 1;
      }
    }
    return { all: tasks.length, running, queued, completed, failed };
  }, [tasks, runsByTaskId]);

  const filteredTasks = useMemo(() => {
    return tasks.filter((task) => {
      const run = runsByTaskId[task.id];
      if (filter === 'all') return true;
      if (filter === 'failed') return run?.status === 'failed';
      if (filter === 'running') {
        return run?.status !== 'failed' && (run?.status === 'running' || task.status === 'in_progress');
      }
      if (filter === 'completed') {
        return run?.status !== 'failed' && (task.status === 'completed' || run?.status === 'completed');
      }
      return task.status === 'queued' && !run;
    });
  }, [tasks, runsByTaskId, filter]);

  const getMergedRun = (taskId: string): TaskRunRecord | undefined => {
    const base = runsByTaskId[taskId];
    const loaded = loadedRunsByTaskId[taskId];
    if (!base) return loaded;
    if (
      base.output === undefined &&
      loaded &&
      loaded.startedAt === base.startedAt &&
      loaded.output !== undefined
    ) {
      return { ...base, output: loaded.output };
    }
    return base;
  };

  const handleToggleExpand = (taskId: string) => {
    if (expandedTaskId === taskId) {
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId(taskId);

    const run = getMergedRun(taskId);
    if (
      !run ||
      run.output !== undefined ||
      run.error ||
      run.status === 'running' ||
      run.status === 'queued' ||
      loadingRunByTaskId[taskId]
    ) {
      return;
    }

    const fetchKey = `${run.startedAt}:${run.status}`;
    if (fetchedRunKeyByTaskId[taskId] === fetchKey) {
      return;
    }

    setLoadingRunByTaskId((prev) => ({ ...prev, [taskId]: true }));
    setRunLoadErrorByTaskId((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });

    void fetchTaskRun(taskId)
      .then((fullRun) => {
        if (!fullRun) {
          setRunLoadErrorByTaskId((prev) => ({
            ...prev,
            [taskId]:
              'Full run output is no longer available on the server (it may have been evicted from recent history).',
          }));
          return;
        }
        setFetchedRunKeyByTaskId((prev) => ({ ...prev, [taskId]: fetchKey }));
        setLoadedRunsByTaskId((prev) => ({ ...prev, [taskId]: fullRun }));
        onRunLoaded?.(fullRun);
      })
      .catch((err) => {
        setRunLoadErrorByTaskId((prev) => ({
          ...prev,
          [taskId]:
            err instanceof Error
              ? `Could not load run output: ${err.message}`
              : 'Could not load run output due to a network error.',
        }));
      })
      .finally(() => {
        setLoadingRunByTaskId((prev) => ({ ...prev, [taskId]: false }));
      });
  };

  const handleRun = async (task: TaskRecord, agent: AgentRecord | undefined) => {
    if (!agent) {
      onNotify('Assigned agent is no longer in your roster. Reassign this task first.');
      return;
    }
    setStartingTaskId(task.id);
    setExpandedTaskId(task.id);
    setRunLoadErrorByTaskId((prev) => {
      if (!(task.id in prev)) return prev;
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    setFetchedRunKeyByTaskId((prev) => {
      if (!(task.id in prev)) return prev;
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    try {
      let launchedInBrowser = false;
      const serverKeys = {
        gemini: providers.gemini ? '__server__' : undefined,
        openai: providers.openai ? '__server__' : undefined,
        anthropic: providers.anthropic ? '__server__' : undefined,
        xai: providers.xai ? '__server__' : undefined,
        ollamaUrl: providers.ollama ? 'http://127.0.0.1:11434' : undefined,
      };
      const agentApiKey = uid ? resolveApiKeyForAgent(uid, agent.id, agent.provider) : undefined;
      const effectiveMode = resolveExecutionMode(
        { ...agent, apiKey: agentApiKey },
        serverKeys,
        clientProviderKeys,
      ).mode;
      if (effectiveMode === 'web_launch') {
        const launchUrl = buildLaunchUrl(agent.endpointUrl, task.description || task.title);
        if (launchUrl) {
          void copyPromptToClipboard(task.description || task.title);
          const popup = window.open(launchUrl, '_blank', 'noopener,noreferrer');
          launchedInBrowser = Boolean(popup);
        }
      }
      await onRunTask(task, agent, launchedInBrowser);
    } finally {
      setStartingTaskId(null);
    }
  };

  return (
    <section className="w-full max-w-5xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-950">Tasks & Live Runs</h1>
          <p className="mt-1 text-sm text-slate-600">
            Centralized status, outputs, and execution logs across all connected agents.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-medium ${
              hasAutonomousProvider
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-slate-100 text-slate-600 border-slate-200'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${hasAutonomousProvider ? 'bg-emerald-500' : 'bg-slate-400'}`}
            />
            {hasAutonomousProvider
              ? `Live AI: ${activeProviderNames.join(', ')}`
              : 'Runner: Webhooks + Web Launch + Local'}
          </span>
        </div>
      </div>

      <SegmentedControl
        ariaLabel="Filter tasks by status"
        variant="pills"
        value={filter}
        onChange={setFilter}
        options={
          [
            { id: 'all', label: 'All', count: counts.all },
            { id: 'running', label: 'Running', count: counts.running },
            { id: 'queued', label: 'Queued', count: counts.queued },
            { id: 'completed', label: 'Completed', count: counts.completed },
            { id: 'failed', label: 'Failed', count: counts.failed },
          ] as const
        }
      />

      {filteredTasks.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center">
          <Terminal className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="mt-3 text-sm font-semibold text-slate-800">No tasks in this view yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Use the Route & Run bar on the Dashboard to dispatch a task to the right agent.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredTasks.map((task) => {
            const agent = agentMap.get(task.assignedAgentId);
            const run = getMergedRun(task.id);
            const isExpanded = expandedTaskId === task.id;
            const detailsId = `task-details-${task.id}`;
            const isLoadingRun = Boolean(loadingRunByTaskId[task.id]);
            const runLoadError = runLoadErrorByTaskId[task.id];
            const isRunning = run?.status === 'running' || startingTaskId === task.id;
            const isFailed = run?.status === 'failed';
            const isLaunched = run?.status === 'launched' && task.status !== 'completed';
            const isCompleted = !isRunning && !isFailed && (task.status === 'completed' || run?.status === 'completed');
            const swatch = agent ? ACCENT_SWATCHES[agent.accentColor] : ACCENT_SWATCHES.slate;
            const launchUrl =
              agent && resolveConnectionType(agent) === 'web_launch'
                ? buildLaunchUrl(agent.endpointUrl, task.description || task.title)
                : null;

            return (
              <div
                key={task.id}
                className="bg-white border border-slate-200 rounded-2xl overflow-hidden transition-shadow hover:shadow-xs"
              >
                <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-3.5 min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => agent && onSelectAgent(agent.id)}
                      className={`w-10 h-10 rounded-xl border flex items-center justify-center font-semibold text-sm shrink-0 cursor-pointer ${swatch.monogramBg} ${swatch.monogramText} ${swatch.border}`}
                      title={`View ${task.assignedAgentName}`}
                    >
                      {task.assignedAgentName.slice(0, 2).toUpperCase()}
                    </button>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <DisclosureButton
                          expanded={isExpanded}
                          controlsId={detailsId}
                          onToggle={() => handleToggleExpand(task.id)}
                          className="text-sm sm:text-base font-semibold text-slate-950 hover:text-blue-700 text-left truncate cursor-pointer"
                        >
                          {task.title}
                        </DisclosureButton>

                        {isRunning ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            Running
                          </span>
                        ) : isFailed ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-50 text-red-700 border border-red-200">
                            <AlertCircle className="w-3 h-3" />
                            Failed
                          </span>
                        ) : isLaunched ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                            <ExternalLink className="w-3 h-3" />
                            Launched
                          </span>
                        ) : isCompleted ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3" />
                            Completed
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                            <Clock className="w-3 h-3" />
                            Queued
                          </span>
                        )}

                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium border capitalize ${
                            PRIORITY_STYLES[task.priority] || PRIORITY_STYLES.medium
                          }`}
                        >
                          {task.priority}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500">
                        <button
                          type="button"
                          onClick={() => agent && onSelectAgent(agent.id)}
                          className="font-medium text-slate-700 hover:text-blue-700 cursor-pointer"
                        >
                          {task.assignedAgentName}
                        </button>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{task.matchScore}% match</span>
                        {run?.mode && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="uppercase text-[10px] font-semibold tracking-wide text-slate-500">
                              {run.mode.replace('_', ' ')}
                            </span>
                          </>
                        )}
                        {run?.durationMs != null && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {(run.durationMs / 1000).toFixed(1)}s
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {isRunning || run?.status === 'queued' ? (
                      <button
                        type="button"
                        onClick={() => void onCancelRun(task.id)}
                        className="px-3 py-1.5 inline-flex items-center gap-1.5 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        <span>Cancel</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={!agent}
                        onClick={() => void handleRun(task, agent)}
                        className="px-3 py-1.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        {run ? <RotateCcw className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                        <span>{run ? 'Re-run' : 'Run Now'}</span>
                      </button>
                    )}

                    {!isCompleted && (
                      <button
                        type="button"
                        onClick={() => void onUpdateTaskStatus(task.id, 'completed')}
                        className="px-2.5 py-1.5 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Done
                      </button>
                    )}

                    <DisclosureButton
                      expanded={isExpanded}
                      controlsId={detailsId}
                      onToggle={() => handleToggleExpand(task.id)}
                      aria-label={isExpanded ? 'Collapse details' : 'Expand details'}
                      className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
                    >
                      {isExpanded ? (
                        <ChevronUp className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="w-4 h-4" aria-hidden="true" />
                      )}
                    </DisclosureButton>
                  </div>
                </div>

                {isExpanded && (
                  <div
                    id={detailsId}
                    className="border-t border-slate-100 bg-slate-50/70 p-4 sm:p-5 space-y-4"
                  >
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          Task Prompt
                        </div>
                        <p className="text-sm text-slate-800 bg-white border border-slate-200 rounded-xl p-3 whitespace-pre-wrap">
                          {task.description || task.title}
                        </p>
                        {task.routingRationale && (
                          <p className="text-xs text-slate-500">
                            <span className="font-semibold text-slate-700">Routing rationale:</span>{' '}
                            {task.routingRationale}
                          </p>
                        )}
                      </div>

                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          Agent Output
                        </div>
                        {run?.error ? (
                          <div className="text-xs text-red-800 bg-red-50 border border-red-200 rounded-xl p-3 whitespace-pre-wrap font-mono">
                            {run.error}
                          </div>
                        ) : isLoadingRun ? (
                          <div className="text-xs text-slate-600 bg-white border border-slate-200 rounded-xl p-3 flex items-center gap-2">
                            <Loader2 className="w-4 h-4 animate-spin shrink-0 text-slate-400" />
                            <span>Loading run output...</span>
                          </div>
                        ) : runLoadError ? (
                          <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                            <span>{runLoadError}</span>
                          </div>
                        ) : run?.output ? (
                          <div className="text-xs sm:text-sm text-slate-800 bg-white border border-slate-200 rounded-xl p-3 whitespace-pre-wrap max-h-72 overflow-y-auto">
                            {run.output}
                          </div>
                        ) : isRunning ? (
                          <div className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-xl p-3 flex items-center gap-2">
                            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                            <span>Executing on {task.assignedAgentName}...</span>
                          </div>
                        ) : (
                          <div className="text-xs text-slate-500 bg-white border border-slate-200 rounded-xl p-3">
                            No execution output yet. Click <strong>Run Now</strong> to execute on{' '}
                            {task.assignedAgentName}.
                          </div>
                        )}
                      </div>
                    </div>

                    {run?.logs && run.logs.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          Execution Log
                        </div>
                        <div className="bg-slate-900 text-slate-100 rounded-xl p-3 font-mono text-xs space-y-1 max-h-40 overflow-y-auto">
                          {run.logs.map((entry, idx) => (
                            <div key={`${entry.at}-${idx}`} className="flex items-start gap-2">
                              <span className="text-slate-400 shrink-0">
                                {new Date(entry.at).toLocaleTimeString()}
                              </span>
                              <span className="text-slate-100 break-words">{entry.message}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200/80">
                      <div className="flex flex-wrap items-center gap-2">
                        {launchUrl && (
                          <a
                            href={launchUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={() => {
                              void copyPromptToClipboard(task.description || task.title);
                              onNotify(`Opening ${task.assignedAgentName} (prompt copied).`);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors"
                          >
                            <span>Open {task.assignedAgentName}</span>
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        )}

                        {run?.output && agents.length > 0 && (
                          <div className="inline-flex items-center gap-1.5">
                            <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                            <select
                              aria-label="Chain output to next agent"
                              defaultValue=""
                              onChange={(e) => {
                                const nextAgent = agentMap.get(e.target.value);
                                if (nextAgent && run.output) {
                                  void onChainToAgent(task, run.output, nextAgent);
                                  e.target.value = '';
                                }
                              }}
                              className="px-2.5 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg cursor-pointer"
                            >
                              <option value="" disabled>
                                Chain output to agent...
                              </option>
                              {agents.map((a) => (
                                <option key={a.id} value={a.id}>
                                  Run on {a.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                        {agents.length > 1 && (
                          <select
                            aria-label="Reassign task to another agent"
                            value={task.assignedAgentId}
                            onChange={(e) => {
                              const nextAgent = agentMap.get(e.target.value);
                              if (nextAgent) {
                                void onReassignTask(task.id, nextAgent.id, nextAgent.name);
                              }
                            }}
                            className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg cursor-pointer"
                          >
                            {agents.map((a) => (
                              <option key={a.id} value={a.id}>
                                Agent: {a.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => void onDeleteTask(task.id)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-red-600 hover:text-red-700 hover:bg-red-50 rounded-lg transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
