import { Timestamp } from 'firebase/firestore';

export type AvailabilityStatus = 'available' | 'busy' | 'offline';
export type AgentAccentColor = 'blue' | 'emerald' | 'amber' | 'violet' | 'rose' | 'slate';
export type AgentConnectionType = 'none' | 'web_launch' | 'webhook' | 'mcp' | 'api';
export type AgentApiProvider =
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'xai'
  | 'ollama'
  | 'openai_compatible';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskStatus = 'queued' | 'in_progress' | 'completed';
export type WorkspaceView = 'overview' | 'agents' | 'tasks' | 'history';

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
  provider?: AgentApiProvider;
  model?: string;
  systemPrompt?: string;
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
  provider?: AgentApiProvider;
  model?: string;
  systemPrompt?: string;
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
  mode:
    | 'gemini'
    | 'openai'
    | 'anthropic'
    | 'xai'
    | 'ollama'
    | 'openai_compatible'
    | 'mcp'
    | 'webhook'
    | 'web_launch'
    | 'local';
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

export type BusSenderType = 'user' | 'agent' | 'system';
export type BusMessageStatus = 'streaming' | 'complete' | 'error';

export interface BusMessage {
  id: string;
  channelId: string;
  senderType: BusSenderType;
  senderId: string;
  senderName: string;
  senderColor?: AgentAccentColor;
  targetAgentId?: string;
  targetAgentName?: string;
  content: string;
  status: BusMessageStatus;
  mode?: string;
  replyToId?: string;
  handoffDepth?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BusChannel {
  id: string;
  name: string;
  description?: string;
  participantAgentIds: string[];
  createdAt: string;
}

export interface AgentTypingState {
  channelId: string;
  messageId: string;
  agentId: string;
  agentName: string;
  status: 'typing' | 'idle';
  updatedAt: string;
}

export interface AgentConnectionTestResult {
  ok: boolean;
  connectionType: AgentConnectionType;
  provider?: string;
  model?: string;
  latencyMs: number;
  message: string;
  tools?: MCPToolInfo[];
}
