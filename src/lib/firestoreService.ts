import { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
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
import { OperationType, db, handleFirestoreError } from './firebase';
import { STARTER_AGENTS, sanitizeAgentForm } from './starterAgents';

export async function ensureUserProfile(user: User): Promise<UserProfile> {
  const path = `users/${user.uid}`;
  const userRef = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(userRef);
    const safeDisplayName = (user.displayName || user.email?.split('@')[0] || 'Workspace Owner')
      .trim()
      .slice(0, 100);
    const safeEmail = (user.email || 'owner@switchboard.local').trim().slice(0, 254);
    const safePhotoURL = (user.photoURL || '').trim().slice(0, 500);

    if (!snap.exists()) {
      const profilePayload = {
        uid: user.uid,
        displayName: safeDisplayName,
        email: safeEmail,
        photoURL: safePhotoURL,
        starterSeeded: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(userRef, profilePayload);
      return {
        uid: user.uid,
        displayName: safeDisplayName,
        email: safeEmail,
        photoURL: safePhotoURL,
        starterSeeded: false,
      };
    }

    const existing = snap.data() as UserProfile;
    if (existing.displayName !== safeDisplayName || existing.photoURL !== safePhotoURL) {
      await updateDoc(userRef, {
        displayName: safeDisplayName,
        photoURL: safePhotoURL,
        starterSeeded: Boolean(existing.starterSeeded),
        updatedAt: serverTimestamp(),
      });
    }
    return {
      ...existing,
      displayName: safeDisplayName,
      photoURL: safePhotoURL,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeToAgents(
  uid: string,
  onUpdate: (agents: AgentRecord[]) => void,
  onError: (err: Error) => void,
): () => void {
  const path = `users/${uid}/agents`;
  const q = query(collection(db, 'users', uid, 'agents'), where('ownerId', '==', uid), limit(50));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: AgentRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<AgentRecord, 'id'>),
      }));
      items.sort((a, b) => a.name.localeCompare(b.name));
      onUpdate(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    },
  );
}

export function subscribeToTasks(
  uid: string,
  onUpdate: (tasks: TaskRecord[]) => void,
  onError: (err: Error) => void,
): () => void {
  const path = `users/${uid}/tasks`;
  const q = query(collection(db, 'users', uid, 'tasks'), where('ownerId', '==', uid), limit(100));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: TaskRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<TaskRecord, 'id'>),
      }));
      items.sort((a, b) => (b.createdAt?.toMillis() ?? Date.now()) - (a.createdAt?.toMillis() ?? Date.now()));
      onUpdate(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    },
  );
}

export function subscribeToRoutingLogs(
  uid: string,
  onUpdate: (logs: RoutingLogRecord[]) => void,
  onError: (err: Error) => void,
): () => void {
  const path = `users/${uid}/routingLogs`;
  const q = query(collection(db, 'users', uid, 'routingLogs'), where('ownerId', '==', uid), limit(60));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: RoutingLogRecord[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<RoutingLogRecord, 'id'>),
      }));
      items.sort((a, b) => (b.createdAt?.toMillis() ?? Date.now()) - (a.createdAt?.toMillis() ?? Date.now()));
      onUpdate(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    },
  );
}

export async function seedStarterRoster(uid: string): Promise<void> {
  const path = `users/${uid}/agents`;
  try {
    const batch = writeBatch(db);
    for (const template of STARTER_AGENTS) {
      const clean = sanitizeAgentForm(template);
      const agentRef = doc(db, 'users', uid, 'agents', template.slugId);
      batch.set(agentRef, {
        ownerId: uid,
        ...clean,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    const userRef = doc(db, 'users', uid);
    batch.update(userRef, {
      starterSeeded: true,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function createAgent(uid: string, values: AgentFormValues): Promise<string> {
  const clean = sanitizeAgentForm(values);
  const agentRef = doc(collection(db, 'users', uid, 'agents'));
  const path = `users/${uid}/agents/${agentRef.id}`;
  try {
    await setDoc(agentRef, {
      ownerId: uid,
      ...clean,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return agentRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateAgent(uid: string, agentId: string, values: AgentFormValues): Promise<void> {
  const clean = sanitizeAgentForm(values);
  const path = `users/${uid}/agents/${agentId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'agents', agentId), {
      ...clean,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateAgentAvailability(
  uid: string,
  agentId: string,
  availability: AvailabilityStatus,
): Promise<void> {
  const path = `users/${uid}/agents/${agentId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'agents', agentId), {
      availability,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateAgentConnection(
  uid: string,
  agentId: string,
  endpointUrl: string,
  connectionType: 'none' | 'web_launch' | 'webhook' | 'mcp',
): Promise<void> {
  const path = `users/${uid}/agents/${agentId}`;
  const cleanUrl = endpointUrl.trim().slice(0, 300);
  const resolvedType = !cleanUrl ? 'none' : connectionType;
  try {
    await updateDoc(doc(db, 'users', uid, 'agents', agentId), {
      endpointUrl: cleanUrl,
      connectionType: resolvedType,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteAgent(uid: string, agentId: string): Promise<void> {
  const path = `users/${uid}/agents/${agentId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'agents', agentId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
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
  const {
    uid,
    title,
    description,
    priority,
    recommendedAgentId,
    recommendedAgentName,
    assignedAgentId,
    assignedAgentName,
    matchScore,
    rationale,
    initialStatus = 'queued',
  } = params;

  const taskRef = doc(collection(db, 'users', uid, 'tasks'));
  const logRef = doc(collection(db, 'users', uid, 'routingLogs'));
  const path = `users/${uid}/tasks/${taskRef.id}`;

  const safeTitle = title.trim().slice(0, 160) || description.trim().slice(0, 160) || 'Untitled task';
  const safeDescription = description.trim().slice(0, 1000);
  const safePrompt = (description.trim() || safeTitle).slice(0, 1000);
  const safeScore = Math.max(0, Math.min(100, Math.round(matchScore)));
  const safeRationale = rationale.trim().slice(0, 500);

  try {
    const batch = writeBatch(db);
    batch.set(taskRef, {
      ownerId: uid,
      title: safeTitle,
      description: safeDescription,
      priority,
      status: initialStatus,
      assignedAgentId,
      assignedAgentName: assignedAgentName.trim().slice(0, 60),
      matchScore: safeScore,
      routingRationale: safeRationale,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(logRef, {
      ownerId: uid,
      prompt: safePrompt,
      priority,
      recommendedAgentId,
      recommendedAgentName: recommendedAgentName.trim().slice(0, 60),
      assignedAgentId,
      assignedAgentName: assignedAgentName.trim().slice(0, 60),
      matchScore: safeScore,
      rationale: safeRationale,
      wasOverridden: recommendedAgentId !== assignedAgentId,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return taskRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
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
  const {
    uid,
    prompt,
    priority,
    recommendedAgentId,
    recommendedAgentName,
    assignedAgentId,
    assignedAgentName,
    matchScore,
    rationale,
  } = params;

  const logRef = doc(collection(db, 'users', uid, 'routingLogs'));
  const path = `users/${uid}/routingLogs/${logRef.id}`;
  const safePrompt = prompt.trim().slice(0, 1000) || 'Untitled task';
  const safeScore = Math.max(0, Math.min(100, Math.round(matchScore)));
  const safeRationale = rationale.trim().slice(0, 500);

  try {
    await setDoc(logRef, {
      ownerId: uid,
      prompt: safePrompt,
      priority,
      recommendedAgentId,
      recommendedAgentName: recommendedAgentName.trim().slice(0, 60),
      assignedAgentId,
      assignedAgentName: assignedAgentName.trim().slice(0, 60),
      matchScore: safeScore,
      rationale: safeRationale,
      wasOverridden: recommendedAgentId !== assignedAgentId,
      createdAt: serverTimestamp(),
    });
    return logRef.id;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateTaskStatus(uid: string, taskId: string, status: TaskStatus): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'tasks', taskId), {
      status,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function reassignTask(
  uid: string,
  taskId: string,
  assignedAgentId: string,
  assignedAgentName: string,
): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'tasks', taskId), {
      assignedAgentId,
      assignedAgentName: assignedAgentName.trim().slice(0, 60),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateTaskPriority(uid: string, taskId: string, priority: TaskPriority): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'tasks', taskId), {
      priority,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteTask(uid: string, taskId: string): Promise<void> {
  const path = `users/${uid}/tasks/${taskId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'tasks', taskId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteRoutingLog(uid: string, logId: string): Promise<void> {
  const path = `users/${uid}/routingLogs/${logId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'routingLogs', logId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
