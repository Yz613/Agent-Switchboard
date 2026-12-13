import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Link2,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Send,
  Trash2,
} from 'lucide-react';
import {
  ONE_CLICK_CONNECTORS,
  buildLaunchUrl,
  copyPromptToClipboard,
  dispatchToAgentWebhook,
  getHostDisplay,
  inspectMcpServer,
  resolveConnectionType,
} from '../lib/agentConnectors';
import { clearMcpToken, hasMcpToken, mcpTokenKey, readMcpToken, saveMcpToken } from '../lib/mcpTokens';
import { ACCENT_SWATCHES, AVAILABILITY_META } from '../lib/starterAgents';
import {
  AgentConnectionType,
  AgentRecord,
  AvailabilityStatus,
  MCPToolInfo,
  TaskPriority,
  TaskRecord,
  TaskStatus,
} from '../types';

interface AgentDetailViewProps {
  agent: AgentRecord;
  allAgents: AgentRecord[];
  tasks: TaskRecord[];
  onBack: () => void;
  onEditAgent: (agent: AgentRecord) => void;
  onChangeAvailability: (agentId: string, availability: AvailabilityStatus) => Promise<void>;
  onUpdateConnection: (
    agentId: string,
    endpointUrl: string,
    connectionType: AgentConnectionType,
  ) => Promise<void>;
  onPersistMcpTools: (agentId: string, tools: MCPToolInfo[]) => Promise<void>;
  onDirectAssignTask: (params: {
    title: string;
    description: string;
    priority: TaskPriority;
    agent: AgentRecord;
  }) => Promise<void>;
  onUpdateTaskStatus: (taskId: string, status: TaskStatus) => Promise<void>;
  onReassignTask: (taskId: string, agentId: string, agentName: string) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onRouteSimilar: (prompt: string, priority: TaskPriority) => void;
  onNotify: (message: string) => void;
}

type DetailTab = 'active' | 'completed' | 'all';

function formatTaskTime(task: TaskRecord): string {
  const date = task.createdAt?.toDate();
  if (!date) return 'Just now';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function AgentDetailView({
  agent,
  allAgents,
  tasks,
  onBack,
  onEditAgent,
  onChangeAvailability,
  onUpdateConnection,
  onPersistMcpTools,
  onDirectAssignTask,
  onUpdateTaskStatus,
  onReassignTask,
  onDeleteTask,
  onRouteSimilar,
  onNotify,
}: AgentDetailViewProps) {
  const [tab, setTab] = useState<DetailTab>('active');
  const [newTaskText, setNewTaskText] = useState('');
  const [newTaskPriority, setNewTaskPriority] = useState<TaskPriority>('medium');
  const [addingTask, setAddingTask] = useState(false);

  const [editingLink, setEditingLink] = useState(false);
  const [linkUrl, setLinkUrl] = useState(agent.endpointUrl || '');
  const [linkType, setLinkType] = useState<'web_launch' | 'webhook' | 'mcp'>(
    resolveConnectionType(agent) === 'webhook'
      ? 'webhook'
      : resolveConnectionType(agent) === 'mcp'
        ? 'mcp'
        : 'web_launch',
  );
  const [savingLink, setSavingLink] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [dispatchingTaskId, setDispatchingTaskId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenSaved, setTokenSaved] = useState(false);
  const [localDiscovered, setLocalDiscovered] = useState<{ agentId: string; tools: MCPToolInfo[] } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const verifiedTools: MCPToolInfo[] =
    localDiscovered?.agentId === agent.id
      ? localDiscovered.tools
      : Array.isArray(agent.verifiedMcpTools)
        ? agent.verifiedMcpTools
        : [];
  const inspectedAtLabel = useMemo(() => {
    const date = agent.mcpInspectedAt?.toDate?.();
    if (!date) return localDiscovered?.agentId === agent.id ? 'Verified just now' : null;
    return `Verified ${new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(date)}`;
  }, [agent.mcpInspectedAt, agent.id, localDiscovered]);

  const connectionType = resolveConnectionType(agent);
  const baseLaunchUrl = connectionType === 'web_launch' ? buildLaunchUrl(agent.endpointUrl) : null;
  const swatch = ACCENT_SWATCHES[agent.accentColor] || ACCENT_SWATCHES.blue;
  const statusMeta = AVAILABILITY_META[agent.availability];

  const agentTasks = useMemo(
    () => tasks.filter((t) => t.assignedAgentId === agent.id),
    [tasks, agent.id],
  );
  const activeTasks = useMemo(
    () => agentTasks.filter((t) => t.status !== 'completed'),
    [agentTasks],
  );
  const completedTasks = useMemo(
    () => agentTasks.filter((t) => t.status === 'completed'),
    [agentTasks],
  );

  const visibleTasks =
    tab === 'active' ? activeTasks : tab === 'completed' ? completedTasks : agentTasks;

  const utilization = Math.min(
    100,
    Math.round((activeTasks.length / Math.max(1, agent.maxConcurrentTasks)) * 100),
  );

  const handleDirectAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newTaskText.trim();
    if (!trimmed) return;
    setAddingTask(true);
    try {
      await onDirectAssignTask({
        title: trimmed.slice(0, 120),
        description: trimmed,
        priority: newTaskPriority,
        agent,
      });
      setNewTaskText('');
    } finally {
      setAddingTask(false);
    }
  };

  const handleSaveConnection = async (
    nextUrl: string,
    nextType: AgentConnectionType,
  ) => {
    setSavingLink(true);
    try {
      await onUpdateConnection(agent.id, nextUrl, nextType);
      setLinkUrl(nextUrl);
      if (nextType === 'web_launch' || nextType === 'webhook' || nextType === 'mcp') {
        setLinkType(nextType);
      }
      setEditingLink(false);
      onNotify(
        nextUrl.trim()
          ? `${agent.name} connected to ${getHostDisplay(nextUrl)}.`
          : `Disconnected external link from ${agent.name}.`,
      );
    } finally {
      setSavingLink(false);
    }
  };

  const handleWebhookDispatch = async (task: TaskRecord) => {
    if (connectionType !== 'webhook' || !agent.endpointUrl) return;
    setDispatchingTaskId(task.id);
    try {
      const result = await dispatchToAgentWebhook({
        endpointUrl: agent.endpointUrl,
        agentName: agent.name,
        taskTitle: task.title,
        prompt: task.description || task.title,
        priority: task.priority,
        matchScore: task.matchScore,
      });
      if (task.status === 'queued') {
        await onUpdateTaskStatus(task.id, 'in_progress');
      }
      onNotify(result.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Webhook dispatch failed.');
    } finally {
      setDispatchingTaskId(null);
    }
  };

  const handleTestWebhook = async () => {
    const targetUrl = editingLink ? linkUrl.trim() : agent.endpointUrl;
    if (!targetUrl) return;
    setTestingWebhook(true);
    try {
      const result = await dispatchToAgentWebhook({
        endpointUrl: targetUrl,
        agentName: agent.name,
        isTest: true,
      });
      onNotify(result.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Webhook test failed.');
    } finally {
      setTestingWebhook(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-950 transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to all agents</span>
        </button>

        <button
          type="button"
          onClick={() => onEditAgent(agent)}
          className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer"
        >
          <Pencil className="w-3.5 h-3.5" />
          <span>Edit profile</span>
        </button>
      </div>

      {/* Agent Header & Live Status */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-6">
          <div className="flex items-start gap-4 min-w-0">
            <div
              className={`w-12 h-12 rounded-xl border flex items-center justify-center text-base font-bold shrink-0 ${swatch.monogramBg} ${swatch.monogramText} ${swatch.border}`}
            >
              {agent.name.slice(0, 2).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <h1 className="text-2xl font-bold tracking-tight text-slate-950">{agent.name}</h1>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className={`text-xs font-semibold ${statusMeta.textClass}`}>
                  {statusMeta.label}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="text-xs font-mono tabular-nums text-slate-600">
                  {activeTasks.length} / {agent.maxConcurrentTasks} running
                </span>
              </div>
              <p className="mt-1 text-sm text-slate-700">{agent.tagline}</p>
              <p className="mt-2 text-xs text-slate-500 leading-relaxed max-w-2xl">
                {agent.description}
              </p>
              <p className="mt-2.5 text-xs text-slate-600">{agent.capabilities.join(' · ')}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="w-32">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>Capacity</span>
                <span className="font-mono tabular-nums font-semibold text-slate-900">
                  {utilization}%
                </span>
              </div>
              <div className="mt-1.5 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full ${
                    utilization >= 100
                      ? 'bg-red-600'
                      : utilization >= 75
                        ? 'bg-amber-500'
                        : 'bg-slate-900'
                  }`}
                  style={{ width: `${utilization}%` }}
                />
              </div>
            </div>

            <select
              aria-label={`Availability for ${agent.name}`}
              value={agent.availability}
              onChange={(e) =>
                void onChangeAvailability(agent.id, e.target.value as AvailabilityStatus)
              }
              className="h-9 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
            >
              <option value="available">Available</option>
              <option value="busy">Busy</option>
              <option value="offline">Offline</option>
            </select>
          </div>
        </div>

        {/* Direct Connection Strip */}
        <div className="mt-6 pt-5 border-t border-slate-200">
          {!editingLink && connectionType !== 'none' ? (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                <span className="font-semibold text-emerald-700">
                  {connectionType === 'webhook'
                    ? 'Webhook connected'
                    : connectionType === 'mcp'
                      ? 'MCP executor'
                      : 'Launch link connected'}
                </span>
                <span className="text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono text-slate-600 break-all">
                  {getHostDisplay(agent.endpointUrl)}
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {baseLaunchUrl && (
                  <a
                    href={baseLaunchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap"
                  >
                    <span>Open {agent.name}</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
                {connectionType === 'webhook' && (
                  <button
                    type="button"
                    disabled={testingWebhook}
                    onClick={() => void handleTestWebhook()}
                    className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{testingWebhook ? 'Testing...' : 'Test webhook'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setLinkUrl(agent.endpointUrl || '');
                    setLinkType(
                      connectionType === 'webhook' ? 'webhook' : connectionType === 'mcp' ? 'mcp' : 'web_launch',
                    );
                    setEditingLink(true);
                  }}
                  className="h-8 px-3 text-xs font-medium text-slate-600 hover:text-slate-950 rounded-lg cursor-pointer whitespace-nowrap"
                >
                  Change link
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">
                  {connectionType === 'none'
                    ? `Connect ${agent.name} to its actual tool or webhook`
                    : `Update ${agent.name} connection`}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-slate-400">1-click link:</span>
                  {ONE_CLICK_CONNECTORS.slice(0, 5).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={savingLink}
                      onClick={() =>
                        void handleSaveConnection(preset.agent.endpointUrl, preset.agent.connectionType)
                      }
                      className="px-2 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {preset.agent.name}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <select
                  aria-label="Connection type"
                  value={linkType}
                  onChange={(e) => setLinkType(e.target.value as 'web_launch' | 'webhook' | 'mcp')}
                  className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
                >
                  <option value="web_launch">Launch link</option>
                  <option value="mcp">MCP executor</option>
                  <option value="webhook">HTTPS Webhook</option>
                </select>
                <input
                  type="url"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  placeholder={
                    linkType === 'webhook'
                      ? 'https://hooks.example.com/dispatch'
                      : linkType === 'mcp'
                        ? 'https://mcp.example.com/mcp'
                        : 'https://grok.com/?q={{prompt}}'
                  }
                  className="flex-1 h-9 px-3 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                />
                <button
                  type="button"
                  disabled={savingLink || !linkUrl.trim()}
                  onClick={() => void handleSaveConnection(linkUrl, linkType)}
                  className="h-9 px-3.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  <span>{savingLink ? 'Saving...' : 'Connect'}</span>
                </button>
                {editingLink && (
                  <button
                    type="button"
                    onClick={() => setEditingLink(false)}
                    className="h-9 px-3 text-xs font-medium text-slate-600 hover:text-slate-950 cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}
          {connectionType === 'mcp' && (
            <form
              className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                if (!tokenDraft.trim()) return;
                saveMcpToken(mcpTokenKey(agent.name, agent.endpointUrl), tokenDraft);
                setTokenDraft('');
                setTokenSaved(true);
                onNotify(`Token saved for ${agent.name}. It will not be shown again.`);
              }}
            >
              <label className="text-xs font-semibold text-slate-700">
                Bearer token
                <input
                  type="password"
                  autoComplete="off"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                  placeholder={hasMcpToken(mcpTokenKey(agent.name, agent.endpointUrl)) || tokenSaved ? 'Replace the saved token' : 'Paste the token here'}
                  className="mt-1 w-full h-9 px-3 text-sm font-normal border border-slate-300 rounded-lg"
                />
              </label>
              <div className="flex gap-2">
                <button type="submit" className="h-9 px-3 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer">
                  Save token
                </button>
                <button
                  type="button"
                  disabled={discovering}
                  onClick={() => {
                    setDiscovering(true);
                    setDiscoverError(null);
                    const token = readMcpToken(mcpTokenKey(agent.name, agent.endpointUrl)) || undefined;
                    void inspectMcpServer(agent.endpointUrl, token)
                      .then(async (result) => {
                        setLocalDiscovered({ agentId: agent.id, tools: result.tools });
                        await onPersistMcpTools(agent.id, result.tools);
                        onNotify(
                          result.tools.length > 0
                            ? `Verified ${result.tools.length} tools for ${agent.name}.`
                            : `${agent.name} responded with no tools.`,
                        );
                      })
                      .catch((error) => {
                        setDiscoverError(
                          error instanceof Error ? error.message : 'Discovery failed.',
                        );
                      })
                      .finally(() => setDiscovering(false));
                  }}
                  className="h-9 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  {discovering ? 'Discovering...' : 'Discover tools'}
                </button>
                {(tokenSaved || hasMcpToken(mcpTokenKey(agent.name, agent.endpointUrl))) && (
                  <button
                    type="button"
                    onClick={() => {
                      clearMcpToken(mcpTokenKey(agent.name, agent.endpointUrl));
                      setTokenSaved(false);
                      onNotify(`Removed the saved token for ${agent.name}.`);
                    }}
                    className="h-9 px-3 text-xs font-semibold text-slate-600 cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </div>
              <p className="sm:col-span-2 text-[11px] text-slate-500">
                {(tokenSaved || hasMcpToken(mcpTokenKey(agent.name, agent.endpointUrl)))
                  ? 'A token is saved for this browser session. It is used for discovery and calls only, and it is never shown again.'
                  : 'Leave this blank if the server does not need a token. Switchboard never displays a saved token.'}
              </p>
              {discoverError && <p className="sm:col-span-2 text-xs text-red-700">{discoverError}</p>}
              {inspectedAtLabel && (
                <p className="sm:col-span-2 text-[11px] font-medium text-emerald-700">
                  {inspectedAtLabel} · {verifiedTools.length} {verifiedTools.length === 1 ? 'tool' : 'tools'} saved for routing
                </p>
              )}
              {verifiedTools.length > 0 && (
                <ul className="sm:col-span-2 text-xs text-slate-700 space-y-1">
                  {verifiedTools.map((tool) => (
                    <li key={tool.name}>
                      <span className="font-medium text-slate-900">{tool.name}</span>
                      {tool.description ? <span className="text-slate-600"> — {tool.description}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </form>
          )}
        </div>
      </section>

      {/* Running Tasks Section */}
      <section className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-950">
              Tasks on {agent.name}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Everything currently running, queued, or completed by this agent
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start">
            {(
              [
                { id: 'active', label: 'Running & Queued', count: activeTasks.length },
                { id: 'completed', label: 'Completed', count: completedTasks.length },
                { id: 'all', label: 'All', count: agentTasks.length },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  tab === item.id
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}{' '}
                <span className="font-mono tabular-nums text-slate-400 ml-1">{item.count}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Direct Quick Assign Bar */}
        <form
          onSubmit={handleDirectAdd}
          className="px-6 py-3.5 bg-slate-50/70 border-b border-slate-200 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5"
        >
          <input
            type="text"
            value={newTaskText}
            onChange={(e) => setNewTaskText(e.target.value)}
            maxLength={1000}
            placeholder={`Assign a task directly to ${agent.name}...`}
            aria-label={`Assign a task directly to ${agent.name}`}
            className="flex-1 h-9 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
          />
          <div className="flex items-center gap-2 shrink-0">
            <select
              aria-label="Direct task priority"
              value={newTaskPriority}
              onChange={(e) => setNewTaskPriority(e.target.value as TaskPriority)}
              className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
            >
              <option value="low">Low</option>
              <option value="medium">Normal</option>
              <option value="high">High</option>
              <option value="urgent">Urgent</option>
            </select>
            <button
              type="submit"
              disabled={addingTask || !newTaskText.trim()}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{addingTask ? 'Adding...' : 'Add task'}</span>
            </button>
          </div>
        </form>

        {visibleTasks.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-semibold text-slate-900">
              {tab === 'active'
                ? `${agent.name} has no running tasks right now`
                : 'No tasks in this view yet'}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Add a task above or route one from the main command bar.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200">
            {visibleTasks.map((task) => {
              const isCompleted = task.status === 'completed';
              const isBusy = busyTaskId === task.id;
              const taskLaunchUrl =
                connectionType === 'web_launch'
                  ? buildLaunchUrl(agent.endpointUrl, task.description || task.title)
                  : null;

              return (
                <div
                  key={task.id}
                  className="px-6 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-slate-50/60 transition-colors"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                      <span
                        className={
                          task.status === 'in_progress'
                            ? 'font-semibold text-blue-700'
                            : task.status === 'completed'
                              ? 'font-semibold text-emerald-700'
                              : 'font-medium text-slate-700'
                        }
                      >
                        {task.status === 'in_progress'
                          ? 'Running'
                          : task.status === 'completed'
                            ? 'Completed'
                            : 'Queued'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={
                          task.priority === 'urgent'
                            ? 'font-semibold text-red-700'
                            : task.priority === 'high'
                              ? 'font-semibold text-amber-700'
                              : 'text-slate-600'
                        }
                      >
                        {task.priority === 'medium'
                          ? 'Normal'
                          : task.priority.charAt(0).toUpperCase() + task.priority.slice(1)}{' '}
                        priority
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">{formatTaskTime(task)}</span>
                      {task.matchScore > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{task.matchScore}% fit</span>
                        </>
                      )}
                    </div>

                    <p
                      className={`mt-1 text-sm font-semibold ${
                        isCompleted ? 'text-slate-500 line-through' : 'text-slate-950'
                      }`}
                    >
                      {task.title}
                    </p>
                    {task.description && task.description !== task.title && (
                      <p className="mt-0.5 text-xs text-slate-600 leading-relaxed">
                        {task.description}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!isCompleted && taskLaunchUrl && (
                      <a
                        href={taskLaunchUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => {
                          void copyPromptToClipboard(task.description || task.title);
                          if (task.status === 'queued') {
                            void onUpdateTaskStatus(task.id, 'in_progress');
                          }
                          onNotify(`Prompt copied & launching ${agent.name}.`);
                        }}
                        className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors whitespace-nowrap"
                      >
                        <span>Launch</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}

                    {!isCompleted && connectionType === 'webhook' && (
                      <button
                        type="button"
                        disabled={dispatchingTaskId === task.id}
                        onClick={() => void handleWebhookDispatch(task)}
                        className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 disabled:opacity-60 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>{dispatchingTaskId === task.id ? 'Sending...' : 'Send webhook'}</span>
                      </button>
                    )}

                    {task.status === 'queued' && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={async () => {
                          setBusyTaskId(task.id);
                          try {
                            await onUpdateTaskStatus(task.id, 'in_progress');
                          } finally {
                            setBusyTaskId(null);
                          }
                        }}
                        className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                      >
                        <Play className="w-3 h-3" />
                        <span>Start</span>
                      </button>
                    )}

                    {!isCompleted && (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={async () => {
                            setBusyTaskId(task.id);
                            try {
                              await onUpdateTaskStatus(task.id, 'completed');
                            } finally {
                              setBusyTaskId(null);
                            }
                          }}
                          className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Done</span>
                        </button>

                        {allAgents.length > 1 && (
                          <select
                            aria-label={`Move ${task.title} to another agent`}
                            value={agent.id}
                            disabled={isBusy}
                            onChange={async (e) => {
                              const next = allAgents.find((a) => a.id === e.target.value);
                              if (!next || next.id === agent.id) return;
                              setBusyTaskId(task.id);
                              try {
                                await onReassignTask(task.id, next.id, next.name);
                              } finally {
                                setBusyTaskId(null);
                              }
                            }}
                            className="h-8 px-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
                          >
                            {allAgents.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.id === agent.id ? 'Move to...' : opt.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </>
                    )}

                    {isCompleted && (
                      <button
                        type="button"
                        onClick={() => onRouteSimilar(task.description || task.title, task.priority)}
                        className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Run again</span>
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={async () => {
                        setBusyTaskId(task.id);
                        try {
                          await onDeleteTask(task.id);
                        } finally {
                          setBusyTaskId(null);
                        }
                      }}
                      aria-label={`Delete ${task.title}`}
                      className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-red-700 rounded-lg hover:bg-red-50 disabled:opacity-60 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
