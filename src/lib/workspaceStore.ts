import {
  AgentFormValues,
  AgentRecord,
  AvailabilityStatus,
  RoutingLogRecord,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  UserProfile,
} from '../types';
import { STARTER_AGENTS, sanitizeAgentForm } from './starterAgents';

export interface CloudflareUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  provider?: 'cloudflare_access' | 'cloudflare_session';
}

interface StoredWorkspace {
  profile: UserProfile;
  agents: AgentRecord[];
  tasks: TaskRecord[];
  logs: RoutingLogRecord[];
}

const listenersByUid = new Map<string, Set<() => void>>();

function storageKey(uid: string) {
  return `switchboard_workspace_v1_${uid}`;
}

function readWorkspace(uid: string): StoredWorkspace {
  try {
    const raw = window.localStorage.getItem(storageKey(uid));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredWorkspace>;
      return {
        profile: parsed.profile ?? {
          uid,
          displayName: 'Workspace Owner',
          email: '',
          photoURL: '',
          starterSeeded: false,
        },
        agents: Array.isArray(parsed.agents) ? parsed.agents : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return {
    profile: {
      uid,
      displayName: 'Workspace Owner',
      email: '',
      photoURL: '',
      starterSeeded: false,
    },
    agents: [],
    tasks: [],
    logs: [],
  };
}

function writeWorkspace(uid: string, ws: StoredWorkspace) {
  try {
    window.localStorage.setItem(storageKey(uid), JSON.stringify(ws));
  } catch {
    // Ignore storage quota errors
  }
  const listeners = listenersByUid.get(uid);
  if (listeners) {
    for (const fn of listeners) fn();
  }
}

function subscribe(uid: string, cb: () => void): () => void {
  let set = listenersByUid.get(uid);
  if (!set) {
    set = new Set();
    listenersByUid.set(uid, set);
  }
  set.add(cb);
  cb();
  return () => {
    set?.delete(cb);
  };
}

function newId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function ensureUserProfile(user: CloudflareUser): Promise<UserProfile> {
  const ws = readWorkspace(user.uid);
  ws.profile = {
    ...ws.profile,
    uid: user.uid,
    displayName: (user.displayName || user.email.split('@')[0] || 'Workspace Owner').slice(0, 100),
    email: user.email,
    photoURL: user.photoURL || '',
  };
  writeWorkspace(user.uid, ws);
  return ws.profile;
}

export function subscribeToAgents(
  uid: string,
  onUpdate: (agents: AgentRecord[]) => void,
  _onError: (err: Error) => void,
): () => void {
  return subscribe(uid, () => {
    const items = [...readWorkspace(uid).agents].sort((a, b) => a.name.localeCompare(b.name));
    onUpdate(items);
  });
}

export function subscribeToTasks(
  uid: string,
  onUpdate: (tasks: TaskRecord[]) => void,
  _onError: (err: Error) => void,
): () => void {
  return subscribe(uid, () => {
    onUpdate([...readWorkspace(uid).tasks]);
  });
}

export function subscribeToRoutingLogs(
  uid: string,
  onUpdate: (logs: RoutingLogRecord[]) => void,
  _onError: (err: Error) => void,
): () => void {
  return subscribe(uid, () => {
    onUpdate([...readWorkspace(uid).logs]);
  });
}

export async function seedStarterRoster(uid: string): Promise<void> {
  const ws = readWorkspace(uid);
  const existingIds = new Set(ws.agents.map((a) => a.id));
  for (const template of STARTER_AGENTS) {
    if (existingIds.has(template.slugId)) continue;
    const clean = sanitizeAgentForm(template);
    ws.agents.push({
      id: template.slugId,
      ownerId: uid,
      ...clean,
    });
  }
  ws.profile.starterSeeded = true;
  writeWorkspace(uid, ws);
}

export async function createAgent(uid: string, values: AgentFormValues): Promise<string> {
  const ws = readWorkspace(uid);
  const id = newId('agent');
  const clean = sanitizeAgentForm(values);
  ws.agents.push({ id, ownerId: uid, ...clean });
  writeWorkspace(uid, ws);
  return id;
}

export async function updateAgent(uid: string, agentId: string, values: AgentFormValues): Promise<void> {
  const ws = readWorkspace(uid);
  const clean = sanitizeAgentForm(values);
  ws.agents = ws.agents.map((a) => (a.id === agentId ? { ...a, ...clean } : a));
  writeWorkspace(uid, ws);
}

export async function updateAgentAvailability(
  uid: string,
  agentId: string,
  availability: AvailabilityStatus,
): Promise<void> {
  const ws = readWorkspace(uid);
  ws.agents = ws.agents.map((a) => (a.id === agentId ? { ...a, availability } : a));
  writeWorkspace(uid, ws);
}

export async function updateAgentConnection(
  uid: string,
  agentId: string,
  endpointUrl: string,
  connectionType: 'none' | 'web_launch' | 'webhook' | 'mcp',
): Promise<void> {
  const ws = readWorkspace(uid);
  const cleanUrl = endpointUrl.trim().slice(0, 300);
  const resolvedType = !cleanUrl ? 'none' : connectionType;
  ws.agents = ws.agents.map((a) =>
    a.id === agentId ? { ...a, endpointUrl: cleanUrl, connectionType: resolvedType } : a,
  );
  writeWorkspace(uid, ws);
}

export async function deleteAgent(uid: string, agentId: string): Promise<void> {
  const ws = readWorkspace(uid);
  ws.agents = ws.agents.filter((a) => a.id !== agentId);
  writeWorkspace(uid, ws);
}

export async function assignRoutedTask(params: {
  uid: string;
  title: string;
  description: string;
  priority: TaskPriority;
  recommendedAgentId: string;
  recommendedAgentName: string;
  assignedAgentId: string;
  assignedAgentName: string;
  matchScore: number;
  rationale: string;
  initialStatus?: TaskStatus;
}): Promise<string> {
  const ws = readWorkspace(params.uid);
  const taskId = newId('task');
  const logId = newId('log');
  const safeTitle = params.title.trim().slice(0, 160) || 'Untitled task';
  const safeDescription = params.description.trim().slice(0, 1000);
  const safeScore = Math.max(0, Math.min(100, Math.round(params.matchScore)));

  ws.tasks.unshift({
    id: taskId,
    ownerId: params.uid,
    title: safeTitle,
    description: safeDescription,
    priority: params.priority,
    status: params.initialStatus ?? 'queued',
    assignedAgentId: params.assignedAgentId,
    assignedAgentName: params.assignedAgentName.trim().slice(0, 60),
    matchScore: safeScore,
    routingRationale: params.rationale.trim().slice(0, 500),
  });

  ws.logs.unshift({
    id: logId,
    ownerId: params.uid,
    prompt: (safeDescription || safeTitle).slice(0, 1000),
    priority: params.priority,
    recommendedAgentId: params.recommendedAgentId,
    recommendedAgentName: params.recommendedAgentName.trim().slice(0, 60),
    assignedAgentId: params.assignedAgentId,
    assignedAgentName: params.assignedAgentName.trim().slice(0, 60),
    matchScore: safeScore,
    rationale: params.rationale.trim().slice(0, 500),
    wasOverridden: params.recommendedAgentId !== params.assignedAgentId,
  });

  writeWorkspace(params.uid, ws);
  return taskId;
}

export async function updateTaskStatus(uid: string, taskId: string, status: TaskStatus): Promise<void> {
  const ws = readWorkspace(uid);
  ws.tasks = ws.tasks.map((t) => (t.id === taskId ? { ...t, status } : t));
  writeWorkspace(uid, ws);
}

export async function reassignTask(
  uid: string,
  taskId: string,
  assignedAgentId: string,
  assignedAgentName: string,
): Promise<void> {
  const ws = readWorkspace(uid);
  ws.tasks = ws.tasks.map((t) =>
    t.id === taskId
      ? { ...t, assignedAgentId, assignedAgentName: assignedAgentName.trim().slice(0, 60) }
      : t,
  );
  writeWorkspace(uid, ws);
}

export async function deleteTask(uid: string, taskId: string): Promise<void> {
  const ws = readWorkspace(uid);
  ws.tasks = ws.tasks.filter((t) => t.id !== taskId);
  writeWorkspace(uid, ws);
}

export async function recordRoutingLog(params: {
  uid: string;
  prompt: string;
  priority: TaskPriority;
  recommendedAgentId: string;
  recommendedAgentName: string;
  assignedAgentId: string;
  assignedAgentName: string;
  matchScore: number;
  rationale: string;
}): Promise<string> {
  const ws = readWorkspace(params.uid);
  const logId = newId('log');
  const safeScore = Math.max(0, Math.min(100, Math.round(params.matchScore)));
  ws.logs.unshift({
    id: logId,
    ownerId: params.uid,
    prompt: params.prompt.trim().slice(0, 1000) || 'Untitled task',
    priority: params.priority,
    recommendedAgentId: params.recommendedAgentId,
    recommendedAgentName: params.recommendedAgentName.trim().slice(0, 60),
    assignedAgentId: params.assignedAgentId,
    assignedAgentName: params.assignedAgentName.trim().slice(0, 60),
    matchScore: safeScore,
    rationale: params.rationale.trim().slice(0, 500),
    wasOverridden: params.recommendedAgentId !== params.assignedAgentId,
  });
  writeWorkspace(params.uid, ws);
  return logId;
}

export async function deleteRoutingLog(uid: string, logId: string): Promise<void> {
  const ws = readWorkspace(uid);
  ws.logs = ws.logs.filter((l) => l.id !== logId);
  writeWorkspace(uid, ws);
}
