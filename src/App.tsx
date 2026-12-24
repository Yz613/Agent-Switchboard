import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Download,
  ExternalLink,
  Link2,
  LogOut,
  Plus,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { AgentModal } from './components/AgentModal';
import { SignInScreen } from './components/SignInScreen';
import { PromptBoard } from './components/PromptBoard';
import { TaskCommandBar } from './components/TaskCommandBar';

const AgentDetailView = lazy(() =>
  import('./components/AgentDetailView').then((m) => ({ default: m.AgentDetailView })),
);
const QuickConnectView = lazy(() =>
  import('./components/QuickConnectView').then((m) => ({ default: m.QuickConnectView })),
);
const RoutingHistoryView = lazy(() =>
  import('./components/RoutingHistoryView').then((m) => ({ default: m.RoutingHistoryView })),
);
const TaskRunsView = lazy(() =>
  import('./components/TaskRunsView').then((m) => ({ default: m.TaskRunsView })),
);
const AutomationHubView = lazy(() =>
  import('./components/AutomationHubView').then((m) => ({ default: m.AutomationHubView })),
);
import {
  ConnectorPreset,
  ONE_CLICK_CONNECTORS,
  buildLaunchUrl,
  cancelTaskRun,
  completeTaskRun,
  findMatchingAgentForPreset,
  getHostDisplay,
  resolveConnectionType,
  startTaskRun,
  subscribeToRunStream,
} from './lib/agentConnectors';
import {
  CloudflareUser,
  assignRoutedTask,
  createAgent,
  deleteAgent,
  deleteRoutingLog,
  deleteTask,
  ensureUserProfile,
  exportWorkspaceJson,
  importWorkspaceJson,
  reassignTask,
  seedStarterRoster,
  subscribeToAgents,
  subscribeToRoutingLogs,
  subscribeToTasks,
  updateAgent,
  updateAgentAvailability,
  updateAgentConnection,
  updateTaskStatus,
} from './lib/workspaceStore';
import { clearAllMcpTokens, mcpTokenKey, readMcpToken } from './lib/mcpTokens';
import { usePromptRuns } from './hooks/usePromptRuns';
import { ACCENT_SWATCHES, AVAILABILITY_META } from './lib/starterAgents';
import {
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  AvailabilityStatus,
  ProviderStatusMap,
  RoutingLogRecord,
  TaskPriority,
  TaskRecord,
  TaskRunRecord,
  TaskStatus,
} from './types';

type TopSection = 'dashboard' | 'runs' | 'automations' | 'connections' | 'history';
type BoardFilter = 'all' | 'running' | 'available' | 'busy' | 'offline';

export default function App() {
  const [user, setUser] = useState<CloudflareUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profileReady, setProfileReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [logs, setLogs] = useState<RoutingLogRecord[]>([]);
  const [runsByTaskId, setRunsByTaskId] = useState<Record<string, TaskRunRecord>>({});
  const [providers, setProviders] = useState<ProviderStatusMap>({
    gemini: false,
    openai: false,
    anthropic: false,
    xai: false,
    ollama: false,
  });
  const [loadingAgents, setLoadingAgents] = useState(true);
  const [loadingTasks, setLoadingTasks] = useState(true);
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [section, setSection] = useState<TopSection>('dashboard');
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('all');

  const [draftPrompt, setDraftPrompt] = useState('');
  const [draftPriority, setDraftPriority] = useState<TaskPriority>('medium');

  const [modalOpen, setModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentRecord | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [quickConnectingId, setQuickConnectingId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('');
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
  };

  useEffect(() => {
    if (!toastMessage) return;
    const timer = window.setTimeout(() => setToastMessage(null), 3400);
    return () => window.clearTimeout(timer);
  }, [toastMessage]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/me', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : { user: null }))
      .then((data: { user?: CloudflareUser | null }) => {
        if (cancelled) return;
        setUser(data.user ?? null);
        setAuthReady(true);
      })
      .catch(() => {
        if (cancelled) return;
        setUser(null);
        setAuthReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const uid = user?.uid ?? null;
  const effectiveWorkspaceId = activeWorkspaceId || (uid ? `ws_${uid}` : '');

  useEffect(() => {
    if (!uid) {
      setWorkspaces([]);
      setActiveWorkspaceId('');
      return;
    }
    let cancelled = false;
    fetch('/api/workspaces', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { workspaces?: Array<{ id: string; name: string }>; activeWorkspaceId?: string } | null) => {
        if (cancelled || !data?.workspaces) return;
        setWorkspaces(data.workspaces);
        setActiveWorkspaceId((prev) => prev || data.activeWorkspaceId || data.workspaces![0]?.id || `ws_${uid}`);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [uid]);

  const runs = usePromptRuns(
    uid,
    uid
      ? {
          rosterIds: new Set(agents.map((agent) => agent.id)),
          onAssign: (subtask, priority) =>
            assignRoutedTask({
              uid,
              title: subtask.title,
              description: subtask.instruction,
              priority,
              recommendedAgentId: subtask.agentId,
              recommendedAgentName: subtask.agentName,
              assignedAgentId: subtask.agentId,
              assignedAgentName: subtask.agentName,
              matchScore: subtask.score,
              rationale: subtask.rationale,
            }),
          onStatus: (taskId, status) => updateTaskStatus(uid, taskId, status),
        }
      : null,
  );

  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;
    setProfileReady(false);
    setSyncError(null);

    ensureUserProfile(user)
      .then(() => {
        if (!cancelled) setProfileReady(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setSyncError(
            err instanceof Error ? err.message : 'Unable to initialize workspace profile.',
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [authReady, user]);

  useEffect(() => {
    if (!authReady || !profileReady || !uid) return;
    setLoadingAgents(true);
    setLoadingTasks(true);
    setLoadingLogs(true);

    const unsubAgents = subscribeToAgents(
      uid,
      (items) => {
        setAgents(items);
        setLoadingAgents(false);
      },
      (err) => {
        setSyncError(err.message);
        setLoadingAgents(false);
      },
    );

    const unsubTasks = subscribeToTasks(
      uid,
      (items) => {
        setTasks(items);
        setLoadingTasks(false);
      },
      (err) => {
        setSyncError(err.message);
        setLoadingTasks(false);
      },
    );

    const unsubLogs = subscribeToRoutingLogs(
      uid,
      (items) => {
        setLogs(items);
        setLoadingLogs(false);
      },
      (err) => {
        setSyncError(err.message);
        setLoadingLogs(false);
      },
    );

    return () => {
      unsubAgents();
      unsubTasks();
      unsubLogs();
    };
  }, [authReady, profileReady, uid]);

  useEffect(() => {
    if (!uid) return;
    return subscribeToRunStream({
      onSnapshot: (runs, nextProviders) => {
        setProviders(nextProviders);
        const nextMap: Record<string, TaskRunRecord> = {};
        for (const run of runs) {
          nextMap[run.taskId] = run;
        }
        setRunsByTaskId(nextMap);
      },
      onRunUpdate: (run) => {
        setRunsByTaskId((prev) => ({ ...prev, [run.taskId]: run }));
      },
      onRunChunk: (taskId, output) => {
        setRunsByTaskId((prev) => {
          const existing = prev[taskId];
          if (!existing) return prev;
          return { ...prev, [taskId]: { ...existing, output } };
        });
      },
    });
  }, [uid]);

  const overrideHints = useMemo(
    () =>
      logs
        .filter((l) => l.wasOverridden)
        .slice(0, 40)
        .map((l) => ({ prompt: l.prompt, assignedAgentId: l.assignedAgentId })),
    [logs],
  );

  // Sync completed server runs back to Firestore task status
  useEffect(() => {
    if (!uid) return;
    for (const task of tasks) {
      const run = runsByTaskId[task.id];
      if (run && run.status === 'completed' && task.status !== 'completed') {
        void updateTaskStatus(uid, task.id, 'completed');
      }
    }
  }, [uid, tasks, runsByTaskId]);

  const activeTasksByAgent = useMemo(() => {
    const map: Record<string, TaskRecord[]> = {};
    for (const task of tasks) {
      if (task.status !== 'completed') {
        if (!map[task.assignedAgentId]) map[task.assignedAgentId] = [];
        map[task.assignedAgentId].push(task);
      }
    }
    return map;
  }, [tasks]);

  const activeTaskCountByAgent = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [agentId, list] of Object.entries(activeTasksByAgent)) {
      counts[agentId] = list.length;
    }
    return counts;
  }, [activeTasksByAgent]);

  const totalRunningTasks = useMemo(
    () => tasks.filter((t) => t.status !== 'completed').length,
    [tasks],
  );

  const selectedAgent = useMemo(
    () => (selectedAgentId ? agents.find((a) => a.id === selectedAgentId) ?? null : null),
    [agents, selectedAgentId],
  );

  // Agents sorted with active work first so "what's running where" is unmistakable
  const visibleBoardAgents = useMemo(() => {
    const filtered = agents.filter((agent) => {
      if (boardFilter === 'running') return (activeTaskCountByAgent[agent.id] || 0) > 0;
      if (boardFilter === 'available') return agent.availability === 'available';
      if (boardFilter === 'busy') return agent.availability === 'busy';
      if (boardFilter === 'offline') return agent.availability === 'offline';
      return true;
    });
    return [...filtered].sort((a, b) => {
      const diff = (activeTaskCountByAgent[b.id] || 0) - (activeTaskCountByAgent[a.id] || 0);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
  }, [agents, boardFilter, activeTaskCountByAgent]);

  // Quick-connect presets not yet fully connected (shown right on dashboard for 1-click setup)
  const quickPresets = useMemo(
    () =>
      ONE_CLICK_CONNECTORS.filter((preset) => {
        const match = findMatchingAgentForPreset(preset, agents);
        return !match || resolveConnectionType(match) === 'none';
      }).slice(0, 5),
    [agents],
  );

  const handleSignIn = async (email: string, displayName?: string) => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, displayName }),
      });
      const data = (await res.json()) as { user?: CloudflareUser; error?: string };
      if (!res.ok || !data.user) {
        throw new Error(data.error || 'Unable to sign in.');
      }
      setUser(data.user);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    const wasAccess = user?.provider === 'cloudflare_access';
    const currentUid = uid;
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    if (currentUid) {
      clearAllMcpTokens(currentUid);
    }
    setUser(null);
    setProfileReady(false);
    setAgents([]);
    setTasks([]);
    setLogs([]);
    setRunsByTaskId({});
    setDraftPrompt('');
    setToastMessage(null);
    setSyncError(null);
    setSelectedAgentId(null);
    setLoadingAgents(true);
    setLoadingTasks(true);
    setLoadingLogs(true);
    if (wasAccess) {
      window.location.assign('/cdn-cgi/access/logout');
    }
  };

  const handleExportWorkspace = () => {
    if (!uid) return;
    const json = exportWorkspaceJson(uid);
    const blob = new Blob([json], { type: 'application/json' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `switchboard-workspace-${user?.email?.split('@')[0] || 'backup'}.json`;
    a.click();
    URL.revokeObjectURL(blobUrl);
    showToast('Exported workspace backup.');
  };

  const handleImportWorkspaceFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !uid) return;
    try {
      const text = await file.text();
      const summary = importWorkspaceJson(uid, text);
      showToast(
        `Imported ${summary.agentsAdded} agents, ${summary.tasksAdded} tasks, ${summary.logsAdded} logs.`,
      );
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Unable to import workspace backup.');
    }
  };

  const handleSeedStarter = async () => {
    if (!uid) return;
    setSeeding(true);
    try {
      await seedStarterRoster(uid);
      showToast('Starter roster loaded, including Muse, Grokbot, Fo, Himalayas, and RSS News.');
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed to load starter agents.');
    } finally {
      setSeeding(false);
    }
  };

  const handleQuickConnectPreset = async (preset: ConnectorPreset) => {
    if (!uid) return;
    setQuickConnectingId(preset.id);
    try {
      const existing = findMatchingAgentForPreset(preset, agents);
      if (existing) {
        await updateAgentConnection(
          uid,
          existing.id,
          preset.agent.endpointUrl,
          preset.agent.connectionType,
        );
        showToast(`Linked ${existing.name} to ${getHostDisplay(preset.agent.endpointUrl)}.`);
      } else {
        await createAgent(uid, preset.agent);
        showToast(`Connected ${preset.agent.name} — ready to route and launch tasks.`);
      }
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : `Failed to connect ${preset.agent.name}.`);
    } finally {
      setQuickConnectingId(null);
    }
  };

  const handleSaveAgent = async (values: AgentFormValues, editingId?: string) => {
    if (!uid) return;
    if (editingId) {
      await updateAgent(uid, editingId, values);
      showToast(`Updated ${values.name}.`);
    } else {
      const newId = await createAgent(uid, values);
      showToast(`Connected ${values.name}.`);
      if (section === 'dashboard' && selectedAgentId) {
        setSelectedAgentId(newId);
      }
    }
  };

  const handleDeleteAgent = async (agentId: string) => {
    if (!uid) return;
    const target = agents.find((a) => a.id === agentId);
    await deleteAgent(uid, agentId);
    if (selectedAgentId === agentId) {
      setSelectedAgentId(null);
    }
    showToast(`Removed ${target?.name || 'agent'}.`);
  };

  const handleChangeAvailability = async (agentId: string, availability: AvailabilityStatus) => {
    if (!uid) return;
    await updateAgentAvailability(uid, agentId, availability);
    const target = agents.find((a) => a.id === agentId);
    if (target) {
      showToast(`${target.name} marked ${AVAILABILITY_META[availability].label.toLowerCase()}.`);
    }
  };

  const handleUpdateAgentConnection = async (
    agentId: string,
    endpointUrl: string,
    connectionType: AgentConnectionType,
  ) => {
    if (!uid) return;
    await updateAgentConnection(uid, agentId, endpointUrl, connectionType);
  };

  const handleRunTask = async (
    task: TaskRecord,
    agent: AgentRecord,
    launchedInBrowser?: boolean,
  ) => {
    if (!uid) return;
    if (task.status !== 'in_progress') {
      await updateTaskStatus(uid, task.id, 'in_progress');
    }
    const mcpToken =
      resolveConnectionType(agent) === 'mcp'
        ? readMcpToken(mcpTokenKey(agent.name, agent.endpointUrl), uid) || undefined
        : undefined;
    const run = await startTaskRun({
      taskId: task.id,
      taskTitle: task.title,
      prompt: task.description || task.title,
      priority: task.priority,
      matchScore: task.matchScore,
      launchedInBrowser,
      mcpToken,
      agent,
    });
    setRunsByTaskId((prev) => ({ ...prev, [task.id]: run }));
    showToast(`Started "${task.title}" on ${agent.name}.`);
  };

  const handleCancelRun = async (taskId: string) => {
    const cancelledRun = await cancelTaskRun(taskId).catch(() => null);
    if (cancelledRun) {
      setRunsByTaskId((prev) => ({ ...prev, [taskId]: cancelledRun }));
    }
    showToast('Run cancelled.');
  };

  const handleChainToAgent = async (
    sourceTask: TaskRecord,
    output: string,
    targetAgent: AgentRecord,
  ) => {
    if (!uid) return;
    const chainedTitle = `Follow-up: ${sourceTask.title}`.slice(0, 160);
    const chainedPrompt = `Continue from ${sourceTask.assignedAgentName}'s output on "${sourceTask.title}":\n\n${output}`.slice(
      0,
      1000,
    );
    const taskId = await assignRoutedTask({
      uid,
      title: chainedTitle,
      description: chainedPrompt,
      priority: sourceTask.priority,
      recommendedAgentId: targetAgent.id,
      recommendedAgentName: targetAgent.name,
      assignedAgentId: targetAgent.id,
      assignedAgentName: targetAgent.name,
      matchScore: 100,
      rationale: `Chained from ${sourceTask.assignedAgentName}'s output.`,
      initialStatus: 'in_progress',
    });
    const mcpToken =
      resolveConnectionType(targetAgent) === 'mcp'
        ? readMcpToken(mcpTokenKey(targetAgent.name, targetAgent.endpointUrl), uid) || undefined
        : undefined;
    const run = await startTaskRun({
      taskId,
      taskTitle: chainedTitle,
      prompt: chainedPrompt,
      priority: sourceTask.priority,
      matchScore: 100,
      mcpToken,
      agent: targetAgent,
    });
    setRunsByTaskId((prev) => ({ ...prev, [taskId]: run }));
    showToast(`Chained output to ${targetAgent.name} and started run.`);
  };

  const handleRunPipeline = async (params: {
    prompt: string;
    priority: TaskPriority;
    steps: Array<{ taskId: string; taskTitle: string; agent: AgentRecord }>;
  }) => {
    if (!uid) return;
    const res = await fetch('/api/run-pipeline', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-switchboard-workspace': effectiveWorkspaceId,
      },
      credentials: 'include',
      body: JSON.stringify({
        prompt: params.prompt,
        priority: params.priority,
        steps: params.steps.map((s) => ({
          taskId: s.taskId,
          taskTitle: s.taskTitle,
          agent: {
            id: s.agent.id,
            name: s.agent.name,
            tagline: s.agent.tagline,
            description: s.agent.description,
            capabilities: s.agent.capabilities,
            endpointUrl: s.agent.endpointUrl,
            connectionType: resolveConnectionType(s.agent),
            maxConcurrentTasks: s.agent.maxConcurrentTasks,
          },
        })),
      }),
    });
    if (!res.ok) {
      showToast('Failed to start pipeline.');
      return;
    }
    setSection('runs');
    showToast(`Pipeline started (${params.steps.length} steps).`);
  };

  const handleCreateWorkspace = async () => {
    const name = window.prompt('New workspace name (e.g., Work, Team, Personal):');
    if (!name || !name.trim()) return;
    const res = await fetch('/api/workspaces', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ name: name.trim() }),
    });
    const data = (await res.json().catch(() => ({}))) as { workspace?: { id: string; name: string } };
    if (res.ok && data.workspace) {
      setWorkspaces((prev) => [...prev, data.workspace!]);
      setActiveWorkspaceId(data.workspace.id);
      showToast(`Switched to workspace "${data.workspace.name}".`);
    }
  };

  const handleDirectAssignTask = async (params: {
    title: string;
    description: string;
    priority: TaskPriority;
    agent: AgentRecord;
  }) => {
    if (!uid) return;
    const taskId = await assignRoutedTask({
      uid,
      title: params.title,
      description: params.description,
      priority: params.priority,
      recommendedAgentId: params.agent.id,
      recommendedAgentName: params.agent.name,
      assignedAgentId: params.agent.id,
      assignedAgentName: params.agent.name,
      matchScore: 100,
      rationale: `Assigned directly to ${params.agent.name}.`,
      initialStatus: 'in_progress',
    });
    const run = await startTaskRun({
      taskId,
      taskTitle: params.title,
      prompt: params.description || params.title,
      priority: params.priority,
      matchScore: 100,
      agent: params.agent,
    });
    setRunsByTaskId((prev) => ({ ...prev, [taskId]: run }));
    showToast(`Running "${params.title}" on ${params.agent.name}.`);
  };

  const handleUpdateTaskStatus = async (taskId: string, status: TaskStatus) => {
    if (!uid) return;
    await updateTaskStatus(uid, taskId, status);
    if (status === 'completed') {
      const updatedRun = await completeTaskRun(taskId).catch(() => null);
      if (updatedRun) {
        setRunsByTaskId((prev) => ({ ...prev, [taskId]: updatedRun }));
      }
      showToast('Task completed.');
    }
  };

  const handleReassignTask = async (taskId: string, agentId: string, agentName: string) => {
    if (!uid) return;
    await reassignTask(uid, taskId, agentId, agentName);
    showToast(`Moved task to ${agentName}.`);
  };

  const handleDeleteTask = async (taskId: string) => {
    if (!uid) return;
    await deleteTask(uid, taskId);
    showToast('Task removed.');
  };

  const handleDeleteLog = async (logId: string) => {
    if (!uid) return;
    await deleteRoutingLog(uid, logId);
    showToast('History entry removed.');
  };

  const handleReusePrompt = (prompt: string, priority: TaskPriority) => {
    setDraftPrompt(prompt);
    setDraftPriority(priority);
    setSelectedAgentId(null);
    setSection('dashboard');
  };

  const openAgentDetail = (agentId: string) => {
    setSelectedAgentId(agentId);
    setSection('dashboard');
  };

  const openCreateModal = () => {
    setEditingAgent(null);
    setModalOpen(true);
  };

  const openEditModal = (agent: AgentRecord) => {
    setEditingAgent(agent);
    setModalOpen(true);
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-sm text-slate-500">Loading Switchboard...</div>
      </div>
    );
  }

  if (!user) {
    return <SignInScreen onSignIn={handleSignIn} signingIn={signingIn} authError={authError} />;
  }

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      {/* Clean 3-Zone Top Bar */}
      <header className="sticky top-0 z-20 h-16 bg-white/95 backdrop-blur-xs border-b border-slate-200">
        <div className="max-w-6xl mx-auto h-full px-4 sm:px-8 flex items-center justify-between gap-6">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => {
              setSelectedAgentId(null);
              setSection('dashboard');
            }}
            className="text-lg font-bold tracking-tight text-slate-950 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Switchboard
          </button>

          {/* Zone 2: Concise Navigation Links */}
          <nav className="flex items-center gap-6 text-sm font-medium" aria-label="Primary navigation">
            {(
              [
                { id: 'dashboard', label: 'Dashboard' },
                { id: 'runs', label: 'Tasks & Runs' },
                { id: 'automations', label: 'Automations & Vault' },
                { id: 'connections', label: 'Connections' },
                { id: 'history', label: 'History' },
              ] as const
            ).map((nav) => {
              const active = section === nav.id;
              return (
                <button
                  key={nav.id}
                  type="button"
                  onClick={() => {
                    setSelectedAgentId(null);
                    setSection(nav.id);
                  }}
                  className={`py-5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'border-slate-950 text-slate-950 font-semibold'
                      : 'border-transparent text-slate-500 hover:text-slate-900'
                  }`}
                >
                  {nav.label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Primary Action + Account Controls */}
          <div className="flex items-center gap-2 shrink-0">
            {workspaces.length > 0 && (
              <select
                aria-label="Active workspace"
                value={effectiveWorkspaceId}
                onChange={(e) => {
                  if (e.target.value === '__new__') {
                    void handleCreateWorkspace();
                  } else {
                    setActiveWorkspaceId(e.target.value);
                  }
                }}
                className="hidden lg:block h-8 px-2 text-xs font-medium text-slate-700 bg-slate-100 border border-slate-200 rounded-lg max-w-[150px] cursor-pointer"
              >
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
                <option value="__new__">+ New workspace...</option>
              </select>
            )}
            <span
              title={`${user.displayName} (${user.email})`}
              className="hidden md:inline-flex items-center px-2.5 h-8 rounded-lg bg-slate-100 text-xs font-medium text-slate-700 max-w-[160px] truncate"
            >
              {user.email}
            </span>
            <button
              type="button"
              onClick={openCreateModal}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Agent</span>
            </button>
            <button
              type="button"
              onClick={handleExportWorkspace}
              aria-label="Export workspace backup"
              title="Export workspace JSON"
              className="h-9 w-9 inline-flex items-center justify-center text-slate-500 hover:text-slate-950 rounded-lg hover:bg-slate-100 transition-colors shrink-0 cursor-pointer"
            >
              <Download className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => importInputRef.current?.click()}
              aria-label="Import workspace backup"
              title="Import workspace JSON"
              className="h-9 w-9 inline-flex items-center justify-center text-slate-500 hover:text-slate-950 rounded-lg hover:bg-slate-100 transition-colors shrink-0 cursor-pointer"
            >
              <Upload className="w-4 h-4" />
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept="application/json"
              onChange={(e) => void handleImportWorkspaceFile(e)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => void handleSignOut()}
              aria-label="Sign out or switch account"
              title={`Sign out / switch account (${user.email || 'Account'})`}
              className="h-9 w-9 inline-flex items-center justify-center text-slate-500 hover:text-slate-950 rounded-lg hover:bg-slate-100 transition-colors shrink-0 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-8 py-8 space-y-8">
        {syncError && (
          <div
            role="alert"
            className="p-4 rounded-xl border border-red-200 bg-red-50 flex items-center justify-between gap-4 text-sm text-red-800"
          >
            <span className="break-words">{syncError}</span>
            <button
              type="button"
              onClick={() => setSyncError(null)}
              className="text-xs font-semibold text-red-900 hover:underline shrink-0 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* CENTRALIZED TASKS & LIVE RUNS VIEW */}
        {section === 'runs' && (
          <Suspense fallback={<div className="text-sm text-slate-500 py-8 text-center">Loading runs...</div>}>
            <TaskRunsView
              tasks={tasks}
              agents={agents}
              runsByTaskId={runsByTaskId}
              providers={providers}
              onRunTask={handleRunTask}
              onCancelRun={handleCancelRun}
              onChainToAgent={handleChainToAgent}
              onUpdateTaskStatus={handleUpdateTaskStatus}
              onReassignTask={handleReassignTask}
              onDeleteTask={handleDeleteTask}
              onSelectAgent={openAgentDetail}
              onNotify={showToast}
            />
          </Suspense>
        )}

        {/* AGENT DRILL-IN DETAIL VIEW */}
        {section === 'dashboard' && selectedAgent && (
          <Suspense fallback={<div className="text-sm text-slate-500 py-8 text-center">Loading agent...</div>}>
            <AgentDetailView
              key={selectedAgent.id}
              uid={uid}
              agent={selectedAgent}
              allAgents={agents}
              tasks={tasks}
              onBack={() => setSelectedAgentId(null)}
              onEditAgent={openEditModal}
              onChangeAvailability={handleChangeAvailability}
              onUpdateConnection={handleUpdateAgentConnection}
              onDirectAssignTask={handleDirectAssignTask}
              onUpdateTaskStatus={handleUpdateTaskStatus}
              onReassignTask={handleReassignTask}
              onDeleteTask={handleDeleteTask}
              onRouteSimilar={handleReusePrompt}
              onNotify={showToast}
            />
          </Suspense>
        )}

        {/* MAIN SIMPLIFIED DASHBOARD: COMMAND BAR + 1-CLICK CONNECT + WHAT'S RUNNING WHERE */}
        {section === 'dashboard' && !selectedAgent && (
          <>
            {/* 1. Central Task Router */}
            <div className="bg-white border border-slate-200 rounded-2xl px-5 py-7 sm:px-10 sm:py-8">
              <TaskCommandBar
                agents={agents}
                activeTaskCountByAgent={activeTaskCountByAgent}
                overrideHints={overrideHints}
                draftPrompt={draftPrompt}
                draftPriority={draftPriority}
                onDraftPromptChange={setDraftPrompt}
                onDraftPriorityChange={setDraftPriority}
                onStart={runs.start}
              />
            </div>

            <PromptBoard
              uid={uid}
              batches={runs.batches}
              now={runs.now}
              tokenEpoch={runs.tokenEpoch}
              onApprove={runs.approve}
              onReconfirm={runs.reconfirm}
              onOpenLaunch={runs.openLaunch}
              onDispatchWebhook={(batchId, subtaskId) => void runs.dispatchWebhook(batchId, subtaskId)}
              onRetry={runs.retry}
              onContinue={runs.continueWithoutDependency}
              onDiscover={(batchId, subtaskId) => void runs.discover(batchId, subtaskId)}
              onCheckNow={(batchId, subtaskId) => void runs.checkNow(batchId, subtaskId)}
              onInterval={runs.setMonitorInterval}
              onDismiss={runs.dismissBatch}
              onSaveToken={runs.saveToken}
              onRemoveToken={runs.removeToken}
            />

            {/* 2. One-Click Connect Bar right on the Dashboard */}
            {quickPresets.length > 0 && (
              <section className="bg-white border border-slate-200 rounded-xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 mr-1 whitespace-nowrap">
                    <Zap className="w-3.5 h-3.5 text-blue-600" />
                    <span>1-click connect:</span>
                  </span>
                  {quickPresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      disabled={quickConnectingId !== null}
                      onClick={() => void handleQuickConnectPreset(preset)}
                      className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200/80 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <Plus className="w-3 h-3 text-slate-500" />
                      <span>
                        {quickConnectingId === preset.id ? 'Connecting...' : preset.agent.name}
                      </span>
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setSection('connections')}
                  className="text-xs font-semibold text-blue-700 hover:text-blue-800 whitespace-nowrap cursor-pointer"
                >
                  All connections & webhooks →
                </button>
              </section>
            )}

            {/* 3. What's Running Where — Clickable Agent Lanes */}
            <section className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold tracking-tight text-slate-950">
                    What&apos;s running where
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500 font-mono tabular-nums">
                    {agents.length} {agents.length === 1 ? 'agent' : 'agents'} · {totalRunningTasks}{' '}
                    active {totalRunningTasks === 1 ? 'task' : 'tasks'} · Click any agent to inspect
                    all tasks
                  </p>
                </div>

                {agents.length > 0 && (
                  <div className="flex items-center gap-1 p-1 bg-slate-200/60 rounded-lg self-start overflow-x-auto max-w-full">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'running', label: 'Active work' },
                        { id: 'available', label: 'Available' },
                        { id: 'busy', label: 'Busy' },
                        { id: 'offline', label: 'Offline' },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setBoardFilter(f.id)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          boardFilter === f.id
                            ? 'bg-white text-slate-950 shadow-2xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {loadingAgents || loadingTasks ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {[1, 2, 3].map((i) => (
                    <div
                      key={i}
                      className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-lg bg-slate-200 animate-pulse" />
                        <div className="space-y-2 flex-1">
                          <div className="h-4 w-28 bg-slate-200 rounded animate-pulse" />
                          <div className="h-3 w-40 bg-slate-100 rounded animate-pulse" />
                        </div>
                      </div>
                      <div className="h-16 bg-slate-100 rounded-lg animate-pulse" />
                    </div>
                  ))}
                </div>
              ) : agents.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center">
                  <h3 className="text-base font-bold text-slate-950">
                    Connect your first assistant agent
                  </h3>
                  <p className="mt-1.5 text-sm text-slate-600 max-w-md mx-auto">
                    Click a tool in the 1-click bar, load the starter roster, or add an MCP
                    executor. Launch links stay an explicit open action.
                  </p>
                  <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                    <button
                      type="button"
                      disabled={seeding}
                      onClick={() => void handleSeedStarter()}
                      className="px-4 py-2.5 text-sm font-semibold text-white bg-blue-600 rounded-xl hover:bg-blue-700 disabled:opacity-60 transition-colors cursor-pointer"
                    >
                      {seeding ? 'Loading starter roster...' : 'Load Starter Roster'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSection('connections')}
                      className="px-4 py-2.5 text-sm font-semibold text-slate-800 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 transition-colors cursor-pointer"
                    >
                      Browse Connections
                    </button>
                  </div>
                </div>
              ) : visibleBoardAgents.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
                  <p className="text-sm font-medium text-slate-900">
                    No agents match this filter right now
                  </p>
                  <button
                    type="button"
                    onClick={() => setBoardFilter('all')}
                    className="mt-2 text-xs font-semibold text-blue-700 hover:text-blue-800 cursor-pointer"
                  >
                    Show all agents
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {visibleBoardAgents.map((agent) => {
                    const runningList = activeTasksByAgent[agent.id] || [];
                    const swatch = ACCENT_SWATCHES[agent.accentColor] || ACCENT_SWATCHES.blue;
                    const statusMeta = AVAILABILITY_META[agent.availability];
                    const connType = resolveConnectionType(agent);
                    const launchUrl =
                      connType === 'web_launch' ? buildLaunchUrl(agent.endpointUrl) : null;
                    const utilization = Math.min(
                      100,
                      Math.round(
                        (runningList.length / Math.max(1, agent.maxConcurrentTasks)) * 100,
                      ),
                    );

                    return (
                      <article
                        key={agent.id}
                        onClick={() => openAgentDetail(agent.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openAgentDetail(agent.id);
                          }
                        }}
                        className="group bg-white border border-slate-200 hover:border-slate-400 rounded-xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer text-left"
                      >
                        <div>
                          {/* Agent Header */}
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex items-center gap-3 min-w-0">
                              <div
                                className={`w-10 h-10 rounded-lg border flex items-center justify-center text-xs font-bold shrink-0 ${swatch.monogramBg} ${swatch.monogramText} ${swatch.border}`}
                              >
                                {agent.name.slice(0, 2).toUpperCase()}
                              </div>
                              <div className="min-w-0">
                                <h3 className="text-base font-bold text-slate-950 group-hover:text-blue-700 transition-colors truncate">
                                  {agent.name}
                                </h3>
                                <div className="flex items-center gap-1.5 text-xs">
                                  <span className={`font-semibold ${statusMeta.textClass}`}>
                                    {statusMeta.label}
                                  </span>
                                  <span className="text-slate-300" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="font-mono tabular-nums text-slate-600">
                                    {runningList.length}/{agent.maxConcurrentTasks}
                                  </span>
                                </div>
                              </div>
                            </div>

                            {connType !== 'none' ? (
                              <span className="text-[11px] font-mono text-slate-400 truncate max-w-[110px]">
                                {connType === 'webhook'
                                  ? 'Webhook'
                                  : connType === 'mcp'
                                    ? 'MCP'
                                    : getHostDisplay(agent.endpointUrl)}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 shrink-0">
                                <Link2 className="w-3 h-3" />
                                <span>Unlinked</span>
                              </span>
                            )}
                          </div>

                          {/* Thin capacity bar */}
                          <div className="mt-3 h-1 w-full bg-slate-100 rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                utilization >= 100
                                  ? 'bg-red-600'
                                  : utilization >= 75
                                    ? 'bg-amber-500'
                                    : runningList.length > 0
                                      ? 'bg-blue-600'
                                      : 'bg-slate-200'
                              }`}
                              style={{ width: `${Math.max(runningList.length > 0 ? 12 : 0, utilization)}%` }}
                            />
                          </div>

                          {/* Tasks Currently Running on This Agent */}
                          <div className="mt-4">
                            {runningList.length === 0 ? (
                              <p className="text-xs text-slate-400 py-2">
                                Idle — ready for a new task
                              </p>
                            ) : (
                              <div className="divide-y divide-slate-100">
                                {runningList.slice(0, 3).map((task) => (
                                  <div
                                    key={task.id}
                                    className="py-2 flex items-start justify-between gap-2.5"
                                  >
                                    <div className="min-w-0">
                                      <p className="text-xs font-semibold text-slate-900 line-clamp-1">
                                        {task.title}
                                      </p>
                                      <p className="text-[11px] text-slate-500">
                                        {task.status === 'in_progress' ? 'Running' : 'Queued'}
                                        {task.priority === 'urgent'
                                          ? ' · Urgent'
                                          : task.priority === 'high'
                                            ? ' · High'
                                            : ''}
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      title="Mark task done"
                                      aria-label={`Mark ${task.title} done`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleUpdateTaskStatus(task.id, 'completed');
                                      }}
                                      className="p-1 text-slate-400 hover:text-emerald-700 rounded hover:bg-emerald-50 shrink-0 cursor-pointer"
                                    >
                                      <CheckCircle2 className="w-4 h-4" />
                                    </button>
                                  </div>
                                ))}
                                {runningList.length > 3 && (
                                  <p className="pt-2 text-xs font-medium text-blue-700">
                                    +{runningList.length - 3} more running
                                  </p>
                                )}
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Card Footer */}
                        <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-1 font-medium text-slate-600 group-hover:text-slate-950">
                            <span>Inspect agent</span>
                            <ChevronRight className="w-3.5 h-3.5" />
                          </span>

                          {launchUrl && (
                            <a
                              href={launchUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-1 font-semibold text-blue-700 hover:text-blue-800 whitespace-nowrap"
                            >
                              <span>Open</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}

        {/* AUTOMATIONS, 24/7 MONITORS & SECRET VAULT */}
        {section === 'automations' && (
          <Suspense fallback={<div className="text-sm text-slate-500 py-8 text-center">Loading automations...</div>}>
            <AutomationHubView
              agents={agents}
              workspaceId={effectiveWorkspaceId}
              onRunPipeline={handleRunPipeline}
              onNotify={showToast}
            />
          </Suspense>
        )}

        {/* CONNECTIONS HUB */}
        {section === 'connections' && (
          <Suspense fallback={<div className="text-sm text-slate-500 py-8 text-center">Loading connections...</div>}>
            <QuickConnectView
              agents={agents}
              onQuickConnectPreset={handleQuickConnectPreset}
              onCreateCustomAgent={(values) => handleSaveAgent(values)}
              onUpdateAgentConnection={handleUpdateAgentConnection}
              onSelectAgent={openAgentDetail}
            />
          </Suspense>
        )}

        {/* ROUTING HISTORY */}
        {section === 'history' && (
          <div className="space-y-6">
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-slate-950">Routing History</h1>
              <p className="mt-1 text-sm text-slate-600">
                Past task recommendations and assignments synced to your account.
              </p>
            </div>
            <Suspense fallback={<div className="text-sm text-slate-500 py-8 text-center">Loading history...</div>}>
              <RoutingHistoryView
                logs={logs}
                loading={loadingLogs}
                onReusePrompt={handleReusePrompt}
                onDeleteLog={handleDeleteLog}
                onGoToRouter={() => {
                  setSelectedAgentId(null);
                  setSection('dashboard');
                }}
              />
            </Suspense>
          </div>
        )}
      </main>

      <AgentModal
        isOpen={modalOpen}
        editingAgent={editingAgent}
        activeTaskCount={editingAgent ? activeTaskCountByAgent[editingAgent.id] || 0 : 0}
        onClose={() => setModalOpen(false)}
        onSave={handleSaveAgent}
        onDelete={handleDeleteAgent}
      />

      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 max-w-sm bg-slate-900 text-white text-xs font-medium px-4 py-3 rounded-xl shadow-lg flex items-center gap-3"
        >
          <span>{toastMessage}</span>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            aria-label="Close notification"
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
