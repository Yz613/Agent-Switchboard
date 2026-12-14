import type { AgentRecord, AgentTypingState, BusChannel, BusMessage } from '../types';
import { readMcpToken, mcpTokenKey } from './mcpTokens';
import { readProviderKeys, resolveApiKeyForAgent } from './agentKeys';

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
  }).catch(() => {});
}

export async function clearBusChannel(channelId: string): Promise<void> {
  await fetch(`/api/bus/channels/${encodeURIComponent(channelId)}/clear`, {
    method: 'POST',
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
}): () => void {
  const source = new EventSource('/api/bus/stream');

  source.addEventListener('snapshot', (event) => {
    try {
      const payload = JSON.parse((event as MessageEvent).data) as {
        messages?: BusMessage[];
        typing?: AgentTypingState[];
      };
      handlers.onSnapshot(
        Array.isArray(payload.messages) ? payload.messages : [],
        Array.isArray(payload.typing) ? payload.typing : [],
      );
    } catch {
      // Ignore malformed SSE payload
    }
  });

  source.addEventListener('message_upsert', (event) => {
    try {
      const payload = JSON.parse((event as MessageEvent).data) as { message?: BusMessage };
      if (payload.message) handlers.onMessageUpsert(payload.message);
    } catch {
      // Ignore
    }
  });

  source.addEventListener('message_delta', (event) => {
    try {
      const payload = JSON.parse((event as MessageEvent).data) as {
        channelId: string;
        messageId: string;
        delta: string;
        content: string;
      };
      if (payload.messageId) handlers.onMessageDelta(payload);
    } catch {
      // Ignore
    }
  });

  source.addEventListener('agent_typing', (event) => {
    try {
      const payload = JSON.parse((event as MessageEvent).data) as AgentTypingState;
      if (payload.agentId) handlers.onTyping(payload);
    } catch {
      // Ignore
    }
  });

  source.addEventListener('channel_cleared', (event) => {
    try {
      const payload = JSON.parse((event as MessageEvent).data) as { channelId?: string };
      if (payload.channelId) handlers.onChannelCleared(payload.channelId);
    } catch {
      // Ignore
    }
  });

  return () => {
    source.close();
  };
}
