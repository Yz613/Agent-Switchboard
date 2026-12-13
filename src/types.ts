import { Timestamp } from 'firebase/firestore';

export type AvailabilityStatus = 'available' | 'busy' | 'offline';
export type AgentAccentColor = 'blue' | 'emerald' | 'amber' | 'violet' | 'rose' | 'slate';
export type AgentConnectionType = 'none' | 'web_launch' | 'webhook' | 'mcp';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskStatus = 'queued' | 'in_progress' | 'completed';
export type WorkspaceView = 'overview' | 'agents' | 'tasks' | 'history';

export interface MCPToolInputSchema {
  type?: string;
  properties?: Record<string, { type?: string; description?: string }>;
  required?: string[];
  [key: string]: unknown;
}

export interface MCPToolInfo {
  name: string;
  description: string;
  inputSchema?: MCPToolInputSchema;
}

export interface MCPInspectResult {
  ok: boolean;
  serverName: string;
  serverVersion: string;
  protocolVersion: string;
  tools: MCPToolInfo[];
}

export interface UserProfile {
  uid: string;
  displayName: string;
  email: string;
  photoURL: string;
  starterSeeded: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface AgentRecord {
  id: string;
  ownerId: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: AvailabilityStatus;
  maxConcurrentTasks: number;
  accentColor: AgentAccentColor;
  endpointUrl: string;
  connectionType?: AgentConnectionType;
  verifiedMcpTools?: MCPToolInfo[];
  mcpInspectedAt?: Timestamp | string | null;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface AgentFormValues {
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: AvailabilityStatus;
  maxConcurrentTasks: number;
  accentColor: AgentAccentColor;
  endpointUrl: string;
  connectionType: AgentConnectionType;
}

export interface TaskRecord {
  id: string;
  ownerId: string;
  title: string;
  description: string;
  priority: TaskPriority;
  status: TaskStatus;
  assignedAgentId: string;
  assignedAgentName: string;
  matchScore: number;
  routingRationale: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface RoutingLogRecord {
  id: string;
  ownerId: string;
  prompt: string;
  priority: TaskPriority;
  recommendedAgentId: string;
  recommendedAgentName: string;
  assignedAgentId: string;
  assignedAgentName: string;
  matchScore: number;
  rationale: string;
  wasOverridden: boolean;
  createdAt?: Timestamp | null;
}

export interface RoutingAlternative {
  agentId: string;
  matchScore: number;
  tradeoffNote: string;
}

export interface RoutingRecommendation {
  prompt: string;
  priority: TaskPriority;
  suggestedTaskTitle: string;
  primaryAgentId: string;
  matchScore: number;
  capabilityScore: number;
  availabilityScore: number;
  rationale: string;
  alternatives: RoutingAlternative[];
}

export type RunExecutionStatus = 'queued' | 'running' | 'completed' | 'failed' | 'launched' | 'cancelled';

export interface ProviderStatusMap {
  gemini: boolean;
  openai: boolean;
  anthropic: boolean;
  xai: boolean;
  ollama: boolean;
}

export interface TaskRunRecord {
  taskId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama' | 'webhook' | 'web_launch' | 'local';
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  output?: string;
  error?: string;
  pipelineId?: string;
  pipelineStep?: number;
  pipelineTotal?: number;
  logs: { at: string; message: string }[];
}
