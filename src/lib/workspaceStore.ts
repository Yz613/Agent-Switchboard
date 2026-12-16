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
  updatedAt?: number;
}

const listenersByUid = new Map<string, Set<() => void>>();
const pushTimers = new Map<string, number>();
const PUSH_DEBOUNCE_MS = 800;
let serverSyncAvailable = true;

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
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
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

function storeLocally(uid: string, ws: StoredWorkspace) {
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

function writeWorkspace(uid: string, ws: StoredWorkspace) {
  ws.updatedAt = Date.now();
  storeLocally(uid, ws);
  schedulePush(uid);
}

function schedulePush(uid: string) {
  if (!serverSyncAvailable) return;
  window.clearTimeout(pushTimers.get(uid));
  pushTimers.set(
    uid,
    window.setTimeout(() => {
      pushTimers.delete(uid);
      void pushWorkspace(uid);
    }, PUSH_DEBOUNCE_MS),
  );
}

async function pushWorkspace(uid: string): Promise<void> {
  const ws = readWorkspace(uid);
  const { updatedAt, ...workspace } = ws;
  try {
    const res = await fetch('/api/workspace', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspace, updatedAt: updatedAt ?? Date.now() }),
    });
    if (res.status === 409) await pullWorkspace(uid);
    else if (res.status === 404 || res.status === 405) serverSyncAvailable = false;
  } catch {
    // Offline: the next local change pushes the latest copy again.
  }
}

/**
 * Brings this browser's copy in line with the server copy, newest edit wins, so agents and
 * history follow the user across browsers and devices.
 */
export async function pullWorkspace(uid: string): Promise<void> {
  if (!serverSyncAvailable) return;
  let server: { workspace?: Partial<StoredWorkspace> | null; updatedAt?: number };
  try {
    const res = await fetch('/api/workspace', { credentials: 'include' });
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    if (!res.ok || !isJson) {
      if (res.status === 404 || res.status === 405 || !isJson) serverSyncAvailable = false;
      return;
    }
    server = (await res.json()) as typeof server;
  } catch {
    return;
  }
  const local = readWorkspace(uid);
  const serverUpdatedAt = Number(server.updatedAt) || 0;
  const localUpdatedAt = local.updatedAt ?? 0;
  if (server.workspace && serverUpdatedAt > localUpdatedAt) {
    storeLocally(uid, {
      profile: server.workspace.profile ?? local.profile,
      agents: Array.isArray(server.workspace.agents) ? server.workspace.agents : [],
      tasks: Array.isArray(server.workspace.tasks) ? server.workspace.tasks : [],
      logs: Array.isArray(server.workspace.logs) ? server.workspace.logs : [],
      updatedAt: serverUpdatedAt,
    });
  } else if (localUpdatedAt > serverUpdatedAt) {
    await pushWorkspace(uid);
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
  await pullWorkspace(user.uid);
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
  connectionType: 'none' | 'web_launch' | 'webhook' | 'mcp' | 'api',
  extra?: { provider?: AgentFormValues['provider']; model?: string },
): Promise<void> {
  const ws = readWorkspace(uid);
  const cleanUrl = endpointUrl.trim().slice(0, 300);
  const resolvedType = connectionType === 'api' ? 'api' : !cleanUrl ? 'none' : connectionType;
  ws.agents = ws.agents.map((a) =>
    a.id === agentId
      ? {
          ...a,
          endpointUrl: cleanUrl,
          connectionType: resolvedType,
          ...(extra?.provider !== undefined ? { provider: extra.provider } : {}),
          ...(extra?.model !== undefined ? { model: extra.model } : {}),
        }
      : a,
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

export async function deleteRoutingLog(uid: string, logId: string): Promise<void> {
  const ws = readWorkspace(uid);
  ws.logs = ws.logs.filter((l) => l.id !== logId);
  writeWorkspace(uid, ws);
}
