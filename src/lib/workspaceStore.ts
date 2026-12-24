import {
  AgentFormValues,
  AgentRecord,
  AvailabilityStatus,
  RoutingLogRecord,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  TimestampLike,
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

export interface RememberedAccount {
  uid: string;
  email: string;
  displayName: string;
  lastUsedAt: string;
}

interface StoredWorkspace {
  profile: UserProfile;
  agents: AgentRecord[];
  tasks: TaskRecord[];
  logs: RoutingLogRecord[];
}

const MAX_STORED_TASKS = 250;
const MAX_STORED_LOGS = 200;
const ACCOUNTS_KEY = 'switchboard_accounts_v1';

const listenersByUid = new Map<string, Set<() => void>>();
let storageListenerAttached = false;

function storageKey(uid: string) {
  return `switchboard_workspace_v1_${uid}`;
}

function ensureStorageListener() {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (event) => {
    if (!event.key || !event.key.startsWith('switchboard_workspace_v1_')) return;
    const uid = event.key.slice('switchboard_workspace_v1_'.length);
    const listeners = listenersByUid.get(uid);
    if (listeners) {
      for (const fn of listeners) fn();
    }
  });
}

export function timestampToDate(value: TimestampLike): Date | null {
  if (!value) return null;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value === 'object' && typeof value.toDate === 'function') {
    const d = value.toDate();
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatRecordTime(value: TimestampLike): string {
  const date = timestampToDate(value);
  if (!date) return 'Just now';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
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

function pruneWorkspace(ws: StoredWorkspace): StoredWorkspace {
  // Always keep every active (non-completed) task; trim oldest completed tasks beyond cap
  let tasks = ws.tasks;
  if (tasks.length > MAX_STORED_TASKS) {
    const active = tasks.filter((t) => t.status !== 'completed');
    const completed = tasks.filter((t) => t.status === 'completed');
    const remainingSlots = Math.max(0, MAX_STORED_TASKS - active.length);
    tasks = [...active, ...completed.slice(0, remainingSlots)];
  }
  const logs = ws.logs.length > MAX_STORED_LOGS ? ws.logs.slice(0, MAX_STORED_LOGS) : ws.logs;
  return { ...ws, tasks, logs };
}

function writeWorkspace(uid: string, ws: StoredWorkspace) {
  const pruned = pruneWorkspace(ws);
  try {
    window.localStorage.setItem(storageKey(uid), JSON.stringify(pruned));
  } catch (err) {
    // Retry once with aggressive completed-task/log trim before surfacing quota error
    try {
      const compact: StoredWorkspace = {
        ...pruned,
        tasks: pruned.tasks.filter((t) => t.status !== 'completed').concat(
          pruned.tasks.filter((t) => t.status === 'completed').slice(0, 40),
        ),
        logs: pruned.logs.slice(0, 50),
      };
      window.localStorage.setItem(storageKey(uid), JSON.stringify(compact));
    } catch {
      throw new Error(
        err instanceof Error
          ? `Browser storage is full — export and clear old history (${err.message}).`
          : 'Browser storage is full — export and clear old history.',
      );
    }
  }
  const listeners = listenersByUid.get(uid);
  if (listeners) {
    for (const fn of listeners) fn();
  }
}

function subscribe(uid: string, cb: () => void): () => void {
  ensureStorageListener();
  let set = listenersByUid.get(uid);
  if (!set) {
    set = new Set();
    listenersByUid.set(uid, set);
  }
  set.add(cb);
  cb();
  return () => {
    set?.delete(cb);
    if (set && set.size === 0) {
      listenersByUid.delete(uid);
    }
  };
}

function newId(prefix: string) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// --- Multi-Account Directory Helpers (metadata only, zero secrets) ---

export function listRememberedAccounts(): RememberedAccount[] {
  try {
    const raw = window.localStorage.getItem(ACCOUNTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (entry): entry is RememberedAccount =>
          Boolean(
            entry &&
              typeof entry === 'object' &&
              typeof (entry as RememberedAccount).uid === 'string' &&
              typeof (entry as RememberedAccount).email === 'string',
          ),
      )
      .slice(0, 10);
  } catch {
    return [];
  }
}

export function rememberAccount(user: CloudflareUser): void {
  try {
    const existing = listRememberedAccounts().filter((a) => a.email !== user.email.toLowerCase());
    const next: RememberedAccount[] = [
      {
        uid: user.uid,
        email: user.email.toLowerCase(),
        displayName: user.displayName || user.email.split('@')[0] || 'Workspace Owner',
        lastUsedAt: new Date().toISOString(),
      },
      ...existing,
    ].slice(0, 10);
    window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(next));
  } catch {
    // Non-critical metadata
  }
}

export function forgetRememberedAccount(email: string): void {
  try {
    const next = listRememberedAccounts().filter((a) => a.email !== email.toLowerCase());
    window.localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(next));
  } catch {
    // Non-critical metadata
  }
}

// --- Portable Workspace Export / Import ---

export function exportWorkspaceJson(uid: string): string {
  const ws = readWorkspace(uid);
  return JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      agents: ws.agents,
      tasks: ws.tasks,
      logs: ws.logs,
    },
    null,
    2,
  );
}

export function importWorkspaceJson(
  uid: string,
  jsonText: string,
): { agentsAdded: number; tasksAdded: number; logsAdded: number } {
  const parsed = JSON.parse(jsonText) as Partial<StoredWorkspace>;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid workspace backup file.');
  }
  const ws = readWorkspace(uid);
  const existingAgentIds = new Set(ws.agents.map((a) => a.id));
  const existingTaskIds = new Set(ws.tasks.map((t) => t.id));
  const existingLogIds = new Set(ws.logs.map((l) => l.id));
  const now = new Date().toISOString();

  let agentsAdded = 0;
  if (Array.isArray(parsed.agents)) {
    for (const raw of parsed.agents.slice(0, 50)) {
      if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') continue;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId('agent');
      if (existingAgentIds.has(id)) continue;
      const clean = sanitizeAgentForm({
        name: raw.name,
        tagline: String(raw.tagline || raw.name),
        description: String(raw.description || raw.tagline || raw.name),
        capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.map(String) : ['General Assistance'],
        availability: raw.availability === 'busy' || raw.availability === 'offline' ? raw.availability : 'available',
        maxConcurrentTasks: Number(raw.maxConcurrentTasks) || 4,
        accentColor: raw.accentColor || 'blue',
        endpointUrl: String(raw.endpointUrl || ''),
        connectionType: raw.connectionType || 'none',
      });
      ws.agents.push({
        id,
        ownerId: uid,
        ...clean,
        createdAt: raw.createdAt || now,
        updatedAt: now,
      });
      existingAgentIds.add(id);
      agentsAdded += 1;
    }
  }

  let tasksAdded = 0;
  if (Array.isArray(parsed.tasks)) {
    for (const raw of parsed.tasks.slice(0, MAX_STORED_TASKS)) {
      if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string') continue;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId('task');
      if (existingTaskIds.has(id)) continue;
      ws.tasks.push({
        ...raw,
        id,
        ownerId: uid,
        createdAt: raw.createdAt || now,
        updatedAt: raw.updatedAt || now,
      });
      existingTaskIds.add(id);
      tasksAdded += 1;
    }
  }

  let logsAdded = 0;
  if (Array.isArray(parsed.logs)) {
    for (const raw of parsed.logs.slice(0, MAX_STORED_LOGS)) {
      if (!raw || typeof raw !== 'object' || typeof raw.prompt !== 'string') continue;
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId('log');
      if (existingLogIds.has(id)) continue;
      ws.logs.push({
        ...raw,
        id,
        ownerId: uid,
        createdAt: raw.createdAt || now,
      });
      existingLogIds.add(id);
      logsAdded += 1;
    }
  }

  writeWorkspace(uid, ws);
  return { agentsAdded, tasksAdded, logsAdded };
}

// --- Workspace CRUD ---

export async function ensureUserProfile(user: CloudflareUser): Promise<UserProfile> {
  // Seamlessly migrate legacy collision-prone localStorage workspaces on first sign-in
  // ONLY when the legacy workspace email matches this exact account email.
  if (typeof window !== 'undefined' && !window.localStorage.getItem(storageKey(user.uid))) {
    const normalizedEmail = user.email.trim().toLowerCase();
    const legacyUid = `cf_${normalizedEmail.replace(/[^a-z0-9]/g, '_')}`;
    if (legacyUid !== user.uid) {
      try {
        const legacyRaw = window.localStorage.getItem(storageKey(legacyUid));
        if (legacyRaw) {
          const legacyWs = JSON.parse(legacyRaw) as Partial<StoredWorkspace>;
          const legacyEmail = legacyWs.profile?.email?.trim().toLowerCase() || '';
          if (!legacyEmail || legacyEmail === normalizedEmail) {
            const migrated: StoredWorkspace = {
              profile: {
                uid: user.uid,
                displayName: legacyWs.profile?.displayName || user.displayName,
                email: normalizedEmail,
                photoURL: legacyWs.profile?.photoURL || user.photoURL || '',
                starterSeeded: Boolean(legacyWs.profile?.starterSeeded),
                createdAt: legacyWs.profile?.createdAt,
                updatedAt: new Date().toISOString(),
              },
              agents: (Array.isArray(legacyWs.agents) ? legacyWs.agents : []).map((a) => ({
                ...a,
                ownerId: user.uid,
              })),
              tasks: (Array.isArray(legacyWs.tasks) ? legacyWs.tasks : []).map((t) => ({
                ...t,
                ownerId: user.uid,
              })),
              logs: (Array.isArray(legacyWs.logs) ? legacyWs.logs : []).map((l) => ({
                ...l,
                ownerId: user.uid,
              })),
            };
            writeWorkspace(user.uid, migrated);
            const legacyBatches = window.localStorage.getItem(`switchboard.promptBatches.v1.${legacyUid}`);
            if (legacyBatches && !window.localStorage.getItem(`switchboard.promptBatches.v1.${user.uid}`)) {
              window.localStorage.setItem(`switchboard.promptBatches.v1.${user.uid}`, legacyBatches);
            }
          }
        }
      } catch {
        // Non-fatal migration skip
      }
    }
  }

  const ws = readWorkspace(user.uid);
  const now = new Date().toISOString();
  ws.profile = {
    ...ws.profile,
    uid: user.uid,
    displayName: (user.displayName || user.email.split('@')[0] || 'Workspace Owner').slice(0, 100),
    email: user.email,
    photoURL: user.photoURL || '',
    createdAt: ws.profile.createdAt || now,
    updatedAt: now,
  };
  writeWorkspace(user.uid, ws);
  rememberAccount(user);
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
  const now = new Date().toISOString();
  for (const template of STARTER_AGENTS) {
    if (existingIds.has(template.slugId)) continue;
    const clean = sanitizeAgentForm(template);
    ws.agents.push({
      id: template.slugId,
      ownerId: uid,
      ...clean,
      createdAt: now,
      updatedAt: now,
    });
  }
  ws.profile.starterSeeded = true;
  ws.profile.updatedAt = now;
  writeWorkspace(uid, ws);
}

export async function createAgent(uid: string, values: AgentFormValues): Promise<string> {
  const ws = readWorkspace(uid);
  const id = newId('agent');
  const clean = sanitizeAgentForm(values);
  const now = new Date().toISOString();
  ws.agents.push({ id, ownerId: uid, ...clean, createdAt: now, updatedAt: now });
  writeWorkspace(uid, ws);
  return id;
}

export async function updateAgent(uid: string, agentId: string, values: AgentFormValues): Promise<void> {
  const ws = readWorkspace(uid);
  const clean = sanitizeAgentForm(values);
  const now = new Date().toISOString();
  ws.agents = ws.agents.map((a) => (a.id === agentId ? { ...a, ...clean, updatedAt: now } : a));
  writeWorkspace(uid, ws);
}

export async function updateAgentAvailability(
  uid: string,
  agentId: string,
  availability: AvailabilityStatus,
): Promise<void> {
  const ws = readWorkspace(uid);
  const now = new Date().toISOString();
  ws.agents = ws.agents.map((a) => (a.id === agentId ? { ...a, availability, updatedAt: now } : a));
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
  const now = new Date().toISOString();
  ws.agents = ws.agents.map((a) =>
    a.id === agentId ? { ...a, endpointUrl: cleanUrl, connectionType: resolvedType, updatedAt: now } : a,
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
  const now = new Date().toISOString();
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
    createdAt: now,
    updatedAt: now,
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
    createdAt: now,
  });

  writeWorkspace(params.uid, ws);
  return taskId;
}

export async function updateTaskStatus(uid: string, taskId: string, status: TaskStatus): Promise<void> {
  const ws = readWorkspace(uid);
  const now = new Date().toISOString();
  ws.tasks = ws.tasks.map((t) => (t.id === taskId ? { ...t, status, updatedAt: now } : t));
  writeWorkspace(uid, ws);
}

export async function reassignTask(
  uid: string,
  taskId: string,
  assignedAgentId: string,
  assignedAgentName: string,
): Promise<void> {
  const ws = readWorkspace(uid);
  const now = new Date().toISOString();
  const targetTask = ws.tasks.find((t) => t.id === taskId);
  ws.tasks = ws.tasks.map((t) =>
    t.id === taskId
      ? { ...t, assignedAgentId, assignedAgentName: assignedAgentName.trim().slice(0, 60), updatedAt: now }
      : t,
  );
  // Record manual reassignment as a learned override hint so future AI routing adapts!
  if (targetTask && targetTask.assignedAgentId !== assignedAgentId) {
    ws.logs.unshift({
      id: newId('log'),
      ownerId: uid,
      prompt: (targetTask.description || targetTask.title).slice(0, 1000),
      priority: targetTask.priority,
      recommendedAgentId: targetTask.assignedAgentId,
      recommendedAgentName: targetTask.assignedAgentName,
      assignedAgentId,
      assignedAgentName: assignedAgentName.trim().slice(0, 60),
      matchScore: targetTask.matchScore,
      rationale: `Manually reassigned from ${targetTask.assignedAgentName} to ${assignedAgentName.trim().slice(0, 60)}.`,
      wasOverridden: true,
      createdAt: now,
    });
  }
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
