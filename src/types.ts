export type AvailabilityStatus = 'available' | 'busy' | 'offline';
export type AgentAccentColor = 'blue' | 'emerald' | 'amber' | 'violet' | 'rose' | 'slate';
export type AgentConnectionType = 'none' | 'web_launch' | 'webhook' | 'mcp';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskStatus = 'queued' | 'in_progress' | 'completed';
export type WorkspaceView = 'overview' | 'agents' | 'tasks' | 'history';

export type TimestampLike =
  | string
  | number
  | { toDate(): Date; toMillis?: () => number }
  | null
  | undefined;

export interface MCPToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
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
  createdAt?: TimestampLike;
  updatedAt?: TimestampLike;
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
  createdAt?: TimestampLike;
  updatedAt?: TimestampLike;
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
  createdAt?: TimestampLike;
  updatedAt?: TimestampLike;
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
  createdAt?: TimestampLike;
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
  engine?: 'gemini-decision-2' | 'hybrid-local';
  confidence?: number;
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
  ownerId?: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: AgentConnectionType;
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama' | 'webhook' | 'mcp' | 'web_launch' | 'local';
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
