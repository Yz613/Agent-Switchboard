import type { AgentRecord, AgentTypingState, BusChannel, BusMessage } from '../types';
import { readMcpToken, mcpTokenKey } from './mcpTokens';
import { readProviderKeys, resolveApiKeyForAgent } from './agentKeys';
import { openHubStream } from './hubStream';

export const DEFAULT_CHANNEL: BusChannel = {
  id: 'general',
  name: 'Switchboard Lobby',
  description: 'All connected agents can receive tasks, stream live replies, and message each other here.',
  participantAgentIds: [],
  createdAt: new Date(0).toISOString(),
};

/**
 * Finds all `@AgentName` mentions in a message, matching against the connected roster.
 * Longest agent names are matched first so `@Notion AI` matches before `@Notion`.
 */
export function extractMentionedAgents<T extends Pick<AgentRecord, 'id' | 'name'>>(
  text: string,
  agents: T[],
  excludeAgentId?: string,
): T[] {
  if (!text.trim() || agents.length === 0) return [];
  let remaining = text.toLowerCase();
  const sorted = [...agents]
    .filter((a) => a.id !== excludeAgentId && a.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);

  const matched: T[] = [];
  const matchedIds = new Set<string>();

  for (const agent of sorted) {
    const cleanName = agent.name.trim().toLowerCase();
    const compactName = cleanName.replace(/\s+/g, '');
    const candidates = compactName !== cleanName ? [cleanName, compactName] : [cleanName];
    for (const candidate of candidates) {
      const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`@${escaped}(?![a-z0-9_-])`, 'gi');
      if (regex.test(remaining) && !matchedIds.has(agent.id)) {
        matched.push(agent);
        matchedIds.add(agent.id);
        remaining = remaining.replace(regex, ' ');
        break;
      }
    }
  }
  return matched;
}

export interface SerializedBusAgent {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  availability: string;
  accentColor: string;
  endpointUrl: string;
  connectionType: string;
  provider?: string;
  model?: string;
  systemPrompt?: string;
  apiKey?: string;
  mcpToken?: string;
}

export function serializeAgentsForServer(
  agents: AgentRecord[],
  uid: string,
): SerializedBusAgent[] {
  return agents.map((agent) => {
    const mcpToken =
      agent.connectionType === 'mcp' && agent.endpointUrl
        ? readMcpToken(mcpTokenKey(agent.name, agent.endpointUrl, uid)) || undefined
        : undefined;
    const apiKey = resolveApiKeyForAgent(uid, agent.id, agent.provider);
    return {
      id: agent.id,
      name: agent.name,
      tagline: agent.tagline,
      description: agent.description,
      capabilities: agent.capabilities,
      availability: agent.availability,
      accentColor: agent.accentColor,
      endpointUrl: agent.endpointUrl,
      connectionType: agent.connectionType || 'none',
      provider: agent.provider,
      model: agent.model,
      systemPrompt: agent.systemPrompt,
      apiKey,
      mcpToken,
    };
  });
}

export async function sendBusMessage(params: {
  uid: string;
  channelId: string;
  content: string;
  agents: AgentRecord[];
  targetAgentIds?: string[];
  maxHandoffs?: number;
  collaborate?: boolean;
  rounds?: number;
  senderName?: string;
  replyToId?: string;
}): Promise<{ ok: boolean; sessionId: string; userMessage: BusMessage }> {
  const providerKeys = readProviderKeys(params.uid);
  const response = await fetch('/api/bus/send', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channelId: params.channelId,
      content: params.content,
      senderName: params.senderName || 'You',
      targetAgentIds: params.targetAgentIds,
      maxHandoffs: params.maxHandoffs ?? 4,
      collaborate: Boolean(params.collaborate),
      rounds: params.rounds ?? 2,
      replyToId: params.replyToId,
      agents: serializeAgentsForServer(params.agents, params.uid),
      providerKeys,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    sessionId?: string;
    userMessage?: BusMessage;
    error?: string;
  };
  if (!response.ok || !data.ok || !data.userMessage) {
    throw new Error(data.error || 'Failed to send message to agents.');
  }
  return {
    ok: true,
    sessionId: data.sessionId || '',
    userMessage: data.userMessage,
  };
}

export async function forwardBusMessage(params: {
  uid: string;
  channelId: string;
  sourceMessageId: string;
  targetAgentId: string;
  note?: string;
  agents: AgentRecord[];
  maxHandoffs?: number;
}): Promise<{ ok: boolean; sessionId: string }> {
  const providerKeys = readProviderKeys(params.uid);
  const response = await fetch('/api/bus/forward', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      channelId: params.channelId,
      sourceMessageId: params.sourceMessageId,
      targetAgentId: params.targetAgentId,
      note: params.note,
      maxHandoffs: params.maxHandoffs ?? 3,
      agents: serializeAgentsForServer(params.agents, params.uid),
      providerKeys,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    sessionId?: string;
    error?: string;
  };
  if (!response.ok || !data.ok) {
    throw new Error(data.error || 'Failed to forward message.');
  }
  return { ok: true, sessionId: data.sessionId || '' };
}

export async function stopBusSession(channelId: string): Promise<void> {
  await fetch(`/api/bus/channels/${encodeURIComponent(channelId)}/stop`, {
    method: 'POST',
    credentials: 'include',
  }).catch(() => {});
}

export async function clearBusChannel(channelId: string): Promise<void> {
  await fetch(`/api/bus/channels/${encodeURIComponent(channelId)}/clear`, {
    method: 'POST',
    credentials: 'include',
  }).catch(() => {});
}

export function subscribeToBusStream(handlers: {
  onSnapshot: (messages: BusMessage[], typing: AgentTypingState[]) => void;
  onMessageUpsert: (message: BusMessage) => void;
  onMessageDelta: (payload: {
    channelId: string;
    messageId: string;
    delta: string;
    content: string;
  }) => void;
  onTyping: (state: AgentTypingState) => void;
  onChannelCleared: (channelId: string) => void;
  onWorkspaceUpdated?: (updatedAt: number) => void;
}): () => void {
  return openHubStream('bus', {
    snapshot: (data) => {
      const payload = (data ?? {}) as { messages?: BusMessage[]; typing?: AgentTypingState[] };
      handlers.onSnapshot(
        Array.isArray(payload.messages) ? payload.messages : [],
        Array.isArray(payload.typing) ? payload.typing : [],
      );
    },
    message_upsert: (data) => {
      const payload = data as { message?: BusMessage };
      if (payload?.message) handlers.onMessageUpsert(payload.message);
    },
    message_delta: (data) => {
      const payload = data as { channelId: string; messageId: string; delta: string; content: string };
      if (payload?.messageId) handlers.onMessageDelta(payload);
    },
    agent_typing: (data) => {
      const payload = data as AgentTypingState;
      if (payload?.agentId) handlers.onTyping(payload);
    },
    channel_cleared: (data) => {
      const payload = data as { channelId?: string };
      if (payload?.channelId) handlers.onChannelCleared(payload.channelId);
    },
    workspace_updated: (data) => {
      const payload = data as { updatedAt?: number };
      if (typeof payload?.updatedAt === 'number') handlers.onWorkspaceUpdated?.(payload.updatedAt);
    },
  });
}

export interface AgentReplyHook {
  url: string;
  token: string;
}

export async function fetchAgentReplyHook(agentId: string, rotate = false): Promise<AgentReplyHook> {
  const response = await fetch(`/api/hub/agents/${encodeURIComponent(agentId)}/hook${rotate ? '/rotate' : ''}`, {
    method: rotate ? 'POST' : 'GET',
    credentials: 'include',
  });
  const data = (await response.json().catch(() => ({}))) as Partial<AgentReplyHook> & { error?: string };
  if (!response.ok || !data.url || !data.token) {
    throw new Error(data.error || 'Could not load the reply URL for this agent.');
  }
  return { url: data.url, token: data.token };
}
