import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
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
  resolveConnectionType,
  testAgentConnection,
} from '../lib/agentConnectors';
import {
  hasAgentApiKey,
  readAgentApiKey,
  readProviderKeys,
  saveAgentApiKey,
} from '../lib/agentKeys';
import { fetchAgentReplyHook, type AgentReplyHook } from '../lib/agentBus';
import { clearMcpToken, hasMcpToken, mcpTokenKey, readMcpToken, saveMcpToken } from '../lib/mcpTokens';
import { ACCENT_SWATCHES, AVAILABILITY_META } from '../lib/starterAgents';
import { InlineFeedback } from './InlineFeedback';
import { CapacityBar } from './ui/CapacityBar';
import { SegmentedControl } from './ui/SegmentedControl';
import {
  AgentConnectionType,
  AgentRecord,
  AvailabilityStatus,
  TaskPriority,
  TaskRecord,
  TaskStatus,
} from '../types';

interface AgentDetailViewProps {
  uid: string;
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

const TASK_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function formatTaskTime(task: TaskRecord): string {
  const date = task.createdAt?.toDate();
  if (!date) return 'Just now';
  return TASK_TIME_FORMATTER.format(date);
}

export function AgentDetailView({
  uid,
  agent,
  allAgents,
  tasks,
  onBack,
  onEditAgent,
  onChangeAvailability,
  onUpdateConnection,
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
  const [testingConn, setTestingConn] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [apiKeyEpoch, setApiKeyEpoch] = useState(0);
  const [copiedInbound, setCopiedInbound] = useState(false);
  const [dispatchingTaskId, setDispatchingTaskId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [discoveredTools, setDiscoveredTools] = useState<string[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const connectionType = resolveConnectionType(agent);
  const tokenKey = mcpTokenKey(agent.name, agent.endpointUrl, uid);
  const hasSavedToken = tokenEpoch >= 0 && hasMcpToken(tokenKey);
  const hasSavedApiKey = apiKeyEpoch >= 0 && hasAgentApiKey(uid, agent.id);
  const [replyHook, setReplyHook] = useState<AgentReplyHook | null>(null);
  const [replyHookError, setReplyHookError] = useState<string | null>(null);
  const [showReplyToken, setShowReplyToken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setReplyHook(null);
    setReplyHookError(null);
    setShowReplyToken(false);
    fetchAgentReplyHook(agent.id)
      .then((hook) => {
        if (!cancelled) setReplyHook(hook);
      })
      .catch((err) => {
        if (!cancelled) setReplyHookError(err instanceof Error ? err.message : 'Could not load the reply URL.');
      });
    return () => {
      cancelled = true;
    };
  }, [agent.id]);

  const rotateReplyToken = async () => {
    try {
      setReplyHook(await fetchAgentReplyHook(agent.id, true));
      setShowReplyToken(true);
      onNotify(`New reply token for ${agent.name}. Update it in your bot; the old one no longer works.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not rotate the reply token.');
    }
  };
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

  const handleTestConnection = async () => {
    setTestingConn(true);
    try {
      const result = await testAgentConnection({
        agent: {
          ...agent,
          endpointUrl: editingLink ? linkUrl.trim() : agent.endpointUrl,
        },
        apiKey: readAgentApiKey(uid, agent.id),
        mcpToken: connectionType === 'mcp' ? readMcpToken(tokenKey) || undefined : undefined,
        providerKeys: readProviderKeys(uid),
      });
      onNotify(`${result.ok ? 'Connected: ' : 'Error: '}${result.message}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Connection test failed.');
    } finally {
      setTestingConn(false);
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
              <CapacityBar
                label={`${agent.name} capacity`}
                running={activeTasks.length}
                max={agent.maxConcurrentTasks}
                size="md"
                tone="slate"
                className="mt-1.5"
              />
            </div>

            <select
              aria-label={`Availability for ${agent.name}`}
              value={agent.availability}
              onChange={(e) =>
                void onChangeAvailability(agent.id, e.target.value as AvailabilityStatus)
              }
              className="h-9 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg focus:border-blue-600 cursor-pointer"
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
                  {connectionType === 'api'
                    ? `Live API (${(agent.provider || 'api').toUpperCase()}${agent.model ? ` · ${agent.model}` : ''})`
                    : connectionType === 'webhook'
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
                {(connectionType === 'api' ||
                  connectionType === 'mcp' ||
                  connectionType === 'webhook' ||
                  Boolean(agent.provider)) && (
                  <button
                    type="button"
                    disabled={testingConn}
                    onClick={() => void handleTestConnection()}
                    className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-60 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{testingConn ? 'Testing...' : 'Test connection'}</span>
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
                  className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:border-blue-600 cursor-pointer"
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
                  className="flex-1 h-9 px-3 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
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
          {(connectionType === 'api' || connectionType === 'webhook' || Boolean(agent.provider)) && (
            <form
              className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                saveAgentApiKey(uid, agent.id, apiKeyDraft);
                setApiKeyDraft('');
                setApiKeyEpoch((v) => v + 1);
                onNotify(
                  apiKeyDraft.trim()
                    ? `Saved session API key for ${agent.name}.`
                    : `Cleared session API key for ${agent.name}.`,
                );
              }}
            >
              <label className="text-xs font-semibold text-slate-700">
                Agent-specific API key / Bearer token (optional — overrides provider key)
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  placeholder={hasSavedApiKey ? 'Replace saved session key' : 'Paste API key or bearer token'}
                  className="mt-1 w-full h-9 px-3 text-sm font-normal border border-slate-300 rounded-lg"
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="submit"
                  className="h-9 px-3 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
                >
                  {apiKeyDraft.trim() ? 'Save key' : hasSavedApiKey ? 'Clear key' : 'Save key'}
                </button>
              </div>
            </form>
          )}

          <div className="mt-4 pt-3 border-t border-slate-100 space-y-2 text-xs">
            <p className="text-slate-600">
              <span className="font-semibold text-slate-700">Reply URL for this bot. </span>
              Switchboard includes it with every webhook it sends. Your bot can also post here at any time with the token as a Bearer header; the reply shows up in the Live Hub.
            </p>
            {replyHookError && <p className="text-red-700">{replyHookError}</p>}
            {replyHook && (
              <div className="grid gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono text-[11px] text-slate-600 break-all">{replyHook.url}</code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(replyHook.url);
                      setCopiedInbound(true);
                      window.setTimeout(() => setCopiedInbound(false), 1800);
                    }}
                    className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md shrink-0 cursor-pointer"
                  >
                    {copiedInbound ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedInbound ? 'Copied' : 'Copy URL'}</span>
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono text-[11px] text-slate-600 break-all">
                    Token: {showReplyToken ? replyHook.token : '••••••••••••'}
                  </code>
                  <div className="flex gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowReplyToken((v) => !v)}
                      className="h-7 px-2.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                    >
                      {showReplyToken ? 'Hide' : 'Show'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard?.writeText(replyHook.token)}
                      className="h-7 px-2.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                    >
                      Copy token
                    </button>
                    <button
                      type="button"
                      onClick={() => void rotateReplyToken()}
                      className="h-7 px-2.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer"
                    >
                      Rotate
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {connectionType === 'mcp' && (
            <form
              className="mt-4 grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                if (!tokenDraft.trim()) return;
                saveMcpToken(tokenKey, tokenDraft);
                setTokenDraft('');
                setTokenEpoch((value) => value + 1);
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
                  placeholder={hasSavedToken ? 'Replace the saved token' : 'Paste the token here'}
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
                    const token = readMcpToken(tokenKey) || undefined;
                    void fetch('/api/mcp/discover', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ endpointUrl: agent.endpointUrl, token }),
                    })
                      .then(async (response) => response.json() as Promise<{ ok?: boolean; tools?: { name: string }[]; error?: string }>)
                      .then((payload) => {
                        if (!payload.ok) {
                          setDiscoverError(payload.error || 'Discovery failed.');
                          setDiscoveredTools([]);
                          return;
                        }
                        setDiscoveredTools((payload.tools || []).map((tool) => tool.name).filter(Boolean));
                      })
                      .catch(() => setDiscoverError('Discovery failed.'))
                      .finally(() => setDiscovering(false));
                  }}
                  className="h-9 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg cursor-pointer"
                >
                  {discovering ? 'Discovering...' : 'Discover tools'}
                </button>
                {hasSavedToken && (
                  <button
                    type="button"
                    onClick={() => {
                      clearMcpToken(tokenKey);
                      setTokenEpoch((value) => value + 1);
                      onNotify(`Removed the saved token for ${agent.name}.`);
                    }}
                    className="h-9 px-3 text-xs font-semibold text-slate-600 cursor-pointer"
                  >
                    Remove
                  </button>
                )}
              </div>
              <p className="sm:col-span-2 text-[11px] text-slate-500">
                {hasSavedToken
                  ? 'A token is saved for this browser session. It is used for discovery and calls only, and it is never shown again.'
                  : 'Leave this blank if the server does not need a token. Switchboard never displays a saved token.'}
              </p>
              <InlineFeedback
                variant="error"
                layout="text"
                message={discoverError}
                className="sm:col-span-2"
              />
              {discoveredTools.length > 0 && (
                <ul className="sm:col-span-2 text-xs text-slate-700 space-y-1">
                  {discoveredTools.map((name) => (
                    <li key={name} className="font-medium">{name}</li>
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

          <SegmentedControl
            ariaLabel={`Filter tasks for ${agent.name}`}
            variant="surface"
            value={tab}
            onChange={setTab}
            options={
              [
                { id: 'active', label: 'Running & Queued', count: activeTasks.length },
                { id: 'completed', label: 'Completed', count: completedTasks.length },
                { id: 'all', label: 'All', count: agentTasks.length },
              ] as const
            }
          />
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
            className="flex-1 h-9 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
          />
          <div className="flex items-center gap-2 shrink-0">
            <select
              aria-label="Direct task priority"
              value={newTaskPriority}
              onChange={(e) => setNewTaskPriority(e.target.value as TaskPriority)}
              className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg focus:border-blue-600 cursor-pointer"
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
                            className="h-8 px-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg focus:border-blue-600 cursor-pointer"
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
