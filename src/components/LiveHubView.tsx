import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Bot,
  Check,
  Copy,
  Hash,
  MessageSquare,
  Plus,
  Radio,
  Send,
  Square,
  Trash2,
  Users,
  Webhook,
} from 'lucide-react';
import {
  DEFAULT_CHANNEL,
  clearBusChannel,
  fetchAgentReplyHook,
  forwardBusMessage,
  sendBusMessage,
  stopBusSession,
  type AgentReplyHook,
} from '../lib/agentBus';
import { resolveConnectionType } from '../lib/agentConnectors';
import { ACCENT_SWATCHES } from '../lib/starterAgents';
import type {
  AgentRecord,
  AgentTypingState,
  BusChannel,
  BusMessage,
  ProviderStatusMap,
} from '../types';
import { readProviderKeys } from '../lib/agentKeys';

interface LiveHubViewProps {
  uid: string;
  userName: string;
  agents: AgentRecord[];
  messages: BusMessage[];
  typingStates: AgentTypingState[];
  providers: ProviderStatusMap;
  onOpenConnections: () => void;
  onSelectAgent: (agentId: string) => void;
  onNotify: (message: string) => void;
}

const TIME_FMT = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
});

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return TIME_FMT.format(date);
}

function getConnectionBadge(agent: AgentRecord): { label: string; tone: string } {
  const type = resolveConnectionType(agent);
  if (type === 'api') {
    return {
      label: agent.provider ? agent.provider.toUpperCase() : 'API',
      tone: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    };
  }
  if (type === 'mcp') {
    return { label: 'MCP', tone: 'bg-blue-50 text-blue-700 border-blue-200' };
  }
  if (type === 'webhook') {
    return { label: 'Webhook', tone: 'bg-violet-50 text-violet-700 border-violet-200' };
  }
  if (type === 'web_launch') {
    return { label: 'Launch', tone: 'bg-slate-100 text-slate-600 border-slate-200' };
  }
  return { label: 'Unlinked', tone: 'bg-slate-50 text-slate-400 border-slate-200' };
}

export function LiveHubView({
  uid,
  userName,
  agents,
  messages,
  typingStates,
  providers,
  onOpenConnections,
  onSelectAgent,
  onNotify,
}: LiveHubViewProps) {
  const [channels, setChannels] = useState<BusChannel[]>([DEFAULT_CHANNEL]);
  const [activeChannelId, setActiveChannelId] = useState<string>(DEFAULT_CHANNEL.id);
  const [newChannelName, setNewChannelName] = useState('');
  const [addingChannel, setAddingChannel] = useState(false);

  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [collaborate, setCollaborate] = useState(false);
  const [rounds, setRounds] = useState(2);
  const [maxHandoffs, setMaxHandoffs] = useState(4);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [forwardingId, setForwardingId] = useState<string | null>(null);
  const [showWebhookHelp, setShowWebhookHelp] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [hookAgentId, setHookAgentId] = useState('');
  const [hook, setHook] = useState<AgentReplyHook | null>(null);
  const [hookError, setHookError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);

  const activeChannel = useMemo(() => {
    const found = channels.find((c) => c.id === activeChannelId);
    if (found) return found;
    if (activeChannelId.startsWith('dm:')) {
      const targetId = activeChannelId.slice(3);
      const agent = agents.find((a) => a.id === targetId);
      if (agent) {
        return {
          id: activeChannelId,
          name: agent.name,
          description: agent.tagline || 'Direct live channel',
          participantAgentIds: [agent.id],
          createdAt: new Date(0).toISOString(),
        };
      }
    }
    return DEFAULT_CHANNEL;
  }, [channels, activeChannelId, agents]);

  const channelMessages = useMemo(
    () =>
      messages
        .filter((m) => m.channelId === activeChannelId)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()),
    [messages, activeChannelId],
  );

  const channelTyping = useMemo(
    () => typingStates.filter((t) => t.status === 'typing' && t.channelId === activeChannelId),
    [typingStates, activeChannelId],
  );

  const typingByAgentId = useMemo(() => {
    const map = new Set<string>();
    for (const t of typingStates) {
      if (t.status === 'typing') map.add(t.agentId);
    }
    return map;
  }, [typingStates]);

  const hasAnyLiveProvider = useMemo(() => {
    const clientKeys = readProviderKeys(uid);
    const serverReady =
      providers.gemini || providers.openai || providers.anthropic || providers.xai || providers.ollama;
    const clientReady = Boolean(
      clientKeys.gemini ||
        clientKeys.openai ||
        clientKeys.anthropic ||
        clientKeys.xai ||
        clientKeys.ollamaUrl,
    );
    const anyDirectAgent = agents.some((a) => {
      const t = resolveConnectionType(a);
      return t === 'api' || t === 'mcp' || t === 'webhook';
    });
    return serverReady || clientReady || anyDirectAgent;
  }, [uid, providers, agents]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [channelMessages.length, channelMessages[channelMessages.length - 1]?.content, channelTyping.length]);

  const toggleTargetAgent = (agentId: string) => {
    setSelectedAgentIds((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId],
    );
  };

  const handleOpenDm = (agent: AgentRecord) => {
    const dmId = `dm:${agent.id}`;
    setActiveChannelId(dmId);
    setSelectedAgentIds([agent.id]);
    setCollaborate(false);
  };

  const handleCreateChannel = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newChannelName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    if (!cleaned) return;
    if (!channels.some((c) => c.id === cleaned)) {
      const next: BusChannel = {
        id: cleaned,
        name: newChannelName.trim().slice(0, 40),
        description: 'Custom multi-agent channel',
        participantAgentIds: [],
        createdAt: new Date().toISOString(),
      };
      setChannels((prev) => [...prev, next]);
    }
    setActiveChannelId(cleaned);
    setNewChannelName('');
    setAddingChannel(false);
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = draft.trim();
    if (!content || sending) return;
    if (agents.length === 0) {
      onNotify('Add or connect at least one agent first.');
      return;
    }

    const effectiveTargets = activeChannelId.startsWith('dm:')
      ? [activeChannelId.slice(3)]
      : selectedAgentIds.length > 0
        ? selectedAgentIds
        : undefined;

    setSending(true);
    setDraft('');
    try {
      await sendBusMessage({
        uid,
        channelId: activeChannelId,
        content,
        agents,
        targetAgentIds: effectiveTargets,
        maxHandoffs,
        collaborate: collaborate && (effectiveTargets?.length ?? 0) >= 2,
        rounds,
        senderName: userName || 'You',
      });
    } catch (err) {
      setDraft(content);
      onNotify(err instanceof Error ? err.message : 'Failed to send message.');
    } finally {
      setSending(false);
    }
  };

  const handleForward = async (sourceMessageId: string, targetAgentId: string) => {
    if (!targetAgentId) return;
    setForwardingId(sourceMessageId);
    try {
      await forwardBusMessage({
        uid,
        channelId: activeChannelId,
        sourceMessageId,
        targetAgentId,
        agents,
        maxHandoffs,
      });
      const target = agents.find((a) => a.id === targetAgentId);
      onNotify(`Forwarded message to ${target?.name || 'agent'}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to forward message.');
    } finally {
      setForwardingId(null);
    }
  };

  const handleStop = async () => {
    await stopBusSession(activeChannelId);
    onNotify('Stopped active agent stream.');
  };

  const handleClear = async () => {
    await clearBusChannel(activeChannelId);
    onNotify(`Cleared #${activeChannel.name}.`);
  };

  const hookAgent = agents.find((a) => a.id === hookAgentId) ?? agents.find((a) => resolveConnectionType(a) === 'webhook') ?? agents[0];

  useEffect(() => {
    if (!showWebhookHelp || !hookAgent) return;
    let cancelled = false;
    setHook(null);
    setHookError(null);
    fetchAgentReplyHook(hookAgent.id)
      .then((next) => {
        if (!cancelled) setHook(next);
      })
      .catch((err) => {
        if (!cancelled) setHookError(err instanceof Error ? err.message : 'Could not load the reply URL.');
      });
    return () => {
      cancelled = true;
    };
  }, [showWebhookHelp, hookAgent?.id]);

  const inboundCurl = hook
    ? `curl -X POST ${hook.url} \\
  -H "Authorization: Bearer ${hook.token}" \\
  -H "Content-Type: application/json" \\
  -d '{"channelId":"${activeChannelId}","content":"Finished analysis! @Claude please review."}'`
    : '';

  const handleCopyCurl = () => {
    if (!inboundCurl) return;
    void navigator.clipboard?.writeText(inboundCurl);
    setCopiedCurl(true);
    window.setTimeout(() => setCopiedCurl(false), 1800);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 flex items-center gap-2">
            <span>Live Switchboard Hub</span>
            {typingStates.some((t) => t.status === 'typing') && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Live
              </span>
            )}
          </h1>
          <p className="mt-0.5 text-sm text-slate-600">
            Watch every agent type in real time, chat with any agent, and let agents hand off work to each other with <code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded">@AgentName</code>.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowWebhookHelp((prev) => !prev)}
            className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
          >
            <Webhook className="w-3.5 h-3.5" />
            <span>Bot reply URLs</span>
          </button>
          <button
            type="button"
            onClick={onOpenConnections}
            className="h-9 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer"
          >
            <Radio className="w-3.5 h-3.5" />
            <span>API Keys & Connections</span>
          </button>
        </div>
      </div>

      {!hasAnyLiveProvider && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-900">
          <span>
            No live AI provider key, MCP server, or webhook is configured yet. Add an OpenAI, Anthropic, Gemini, xAI, or Ollama connection so agents stream real responses here.
          </span>
          <button
            type="button"
            onClick={onOpenConnections}
            className="font-semibold text-amber-950 underline hover:no-underline whitespace-nowrap cursor-pointer"
          >
            Configure API Keys →
          </button>
        </div>
      )}

      {showWebhookHelp && (
        <div className="bg-slate-900 text-slate-100 rounded-xl p-4 space-y-2.5 text-xs">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
            <div>
              <p className="font-semibold text-white">Let your own bots reply into this hub</p>
              <p className="text-slate-400 mt-0.5 max-w-2xl">
                When Switchboard sends a webhook bot a message, the request includes a <code className="text-emerald-300">reply</code> URL and token. A bot that answers later posts{' '}
                <code className="text-emerald-300">{'{"messageId", "content"}'}</code> there and the reply lands in the right thread. Bots can also post new messages or{' '}
                <code className="text-emerald-300">"isTyping": true</code> at any time. Mentioning <code className="text-emerald-300">@AgentName</code> hands the reply to that agent.
              </p>
            </div>
            <label className="flex items-center gap-2 shrink-0 text-slate-300">
              <span>Bot</span>
              <select
                aria-label="Bot to show the reply URL for"
                value={hookAgent?.id ?? ''}
                onChange={(e) => setHookAgentId(e.target.value)}
                className="h-8 px-2 text-xs text-slate-900 bg-white rounded-lg cursor-pointer"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {hookError && <p className="text-red-300">{hookError}</p>}
          {!hookError && !hook && hookAgent && <p className="text-slate-400">Loading reply URL...</p>}
          {hook && (
            <>
              <pre className="p-3 bg-slate-950 rounded-lg overflow-x-auto font-mono text-[11px] text-slate-200 leading-relaxed">
                {inboundCurl}
              </pre>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleCopyCurl}
                  className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-900 bg-white rounded-lg hover:bg-slate-100 cursor-pointer"
                >
                  {copiedCurl ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCurl ? 'Copied' : 'Copy curl'}</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Unified Workspace Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-4 min-h-[600px]">
        {/* Left Sidebar: Channels + Agent Roster */}
        <aside className="bg-white border border-slate-200 rounded-2xl p-4 flex flex-col gap-5">
          {/* Channels */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Channels
              </span>
              <button
                type="button"
                onClick={() => setAddingChannel((prev) => !prev)}
                className="p-1 text-slate-400 hover:text-slate-900 rounded cursor-pointer"
                title="New channel"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </div>

            {addingChannel && (
              <form onSubmit={handleCreateChannel} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={newChannelName}
                  onChange={(e) => setNewChannelName(e.target.value)}
                  placeholder="e.g. launch-team"
                  className="flex-1 h-8 px-2 text-xs border border-slate-300 rounded-lg focus:border-blue-600"
                />
                <button
                  type="submit"
                  className="h-8 px-2 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
                >
                  Add
                </button>
              </form>
            )}

            <div className="space-y-1">
              {channels.map((ch) => {
                const active = activeChannelId === ch.id;
                const count = messages.filter((m) => m.channelId === ch.id).length;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => setActiveChannelId(ch.id)}
                    className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <Hash className="w-3.5 h-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{ch.name}</span>
                    </span>
                    {count > 0 && (
                      <span
                        className={`text-[10px] font-mono px-1.5 py-0.5 rounded-full ${
                          active ? 'bg-white/20 text-white' : 'bg-slate-200/80 text-slate-600'
                        }`}
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Connected Agents Roster */}
          <div className="space-y-2 flex-1 min-h-0 overflow-y-auto">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Agents ({agents.length})
              </span>
              <span className="text-[10px] text-slate-400">Click to DM</span>
            </div>

            {agents.length === 0 ? (
              <p className="text-xs text-slate-400 py-2">No agents connected yet.</p>
            ) : (
              <div className="space-y-1">
                {agents.map((agent) => {
                  const swatch = ACCENT_SWATCHES[agent.accentColor] || ACCENT_SWATCHES.blue;
                  const badge = getConnectionBadge(agent);
                  const isTyping = typingByAgentId.has(agent.id);
                  const isActiveDm = activeChannelId === `dm:${agent.id}`;
                  return (
                    <div
                      key={agent.id}
                      className={`group rounded-lg px-2 py-2 flex items-center justify-between gap-2 transition-colors ${
                        isActiveDm ? 'bg-blue-50 border border-blue-200' : 'hover:bg-slate-50'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => handleOpenDm(agent)}
                        className="flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div
                          className={`w-7 h-7 rounded-md border flex items-center justify-center text-[10px] font-bold shrink-0 ${swatch.monogramBg} ${swatch.monogramText} ${swatch.border}`}
                        >
                          {agent.name.slice(0, 2).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-slate-900 truncate">
                            {agent.name}
                          </p>
                          {isTyping ? (
                            <p className="text-[10px] font-semibold text-emerald-700 flex items-center gap-1">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                              Typing...
                            </p>
                          ) : (
                            <span
                              className={`inline-block mt-0.5 px-1.5 py-0.2 rounded border text-[9px] font-semibold ${badge.tone}`}
                            >
                              {badge.label}
                            </span>
                          )}
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => onSelectAgent(agent.id)}
                        title={`Configure ${agent.name}`}
                        className="opacity-0 group-hover:opacity-100 text-[10px] font-medium text-slate-400 hover:text-slate-900 px-1 cursor-pointer"
                      >
                        Config
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        {/* Main Live Stream & Composer */}
        <section className="bg-white border border-slate-200 rounded-2xl flex flex-col overflow-hidden min-h-[600px] max-h-[75vh]">
          {/* Channel Header */}
          <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                {activeChannelId.startsWith('dm:') ? (
                  <Bot className="w-4 h-4 text-blue-600 shrink-0" />
                ) : (
                  <Hash className="w-4 h-4 text-slate-400 shrink-0" />
                )}
                <h2 className="text-sm font-bold text-slate-950 truncate">{activeChannel.name}</h2>
              </div>
              <p className="text-xs text-slate-500 truncate mt-0.5">{activeChannel.description}</p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {channelTyping.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleStop()}
                  className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>Stop</span>
                </button>
              )}
              {channelMessages.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-950 rounded-lg hover:bg-slate-100 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          {/* Live Message Feed */}
          <div ref={scrollRef} className="flex-1 overflow-y-auto p-5 space-y-4 bg-slate-50/40">
            {channelMessages.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center py-12 px-4">
                <div className="w-11 h-11 rounded-2xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500">
                  <MessageSquare className="w-5 h-5" />
                </div>
                <p className="mt-3 text-sm font-bold text-slate-900">
                  Start a live agent conversation
                </p>
                <p className="mt-1 text-xs text-slate-500 max-w-md">
                  Just type a task: Switchboard routes it to the best connected agent and every reply comes back here. To pick agents yourself, select them below or mention them with{' '}
                  <code className="font-mono bg-slate-100 px-1 rounded">@AgentName</code>. Agents can also mention each other to pass work back and forth.
                </p>
              </div>
            ) : (
              channelMessages.map((msg) => {
                if (msg.senderType === 'system') {
                  return (
                    <div key={msg.id} className="flex justify-center">
                      <p className="max-w-[90%] px-3 py-1.5 text-[11px] font-medium text-slate-600 bg-slate-100 border border-slate-200 rounded-full text-center">
                        {msg.content}
                      </p>
                    </div>
                  );
                }
                const isUser = msg.senderType === 'user';
                const swatch =
                  ACCENT_SWATCHES[msg.senderColor || 'blue'] || ACCENT_SWATCHES.blue;
                const otherAgents = agents.filter((a) => a.id !== msg.senderId);

                return (
                  <div
                    key={msg.id}
                    className={`flex gap-3 ${isUser ? 'justify-end' : 'justify-start'}`}
                  >
                    {!isUser && (
                      <div
                        className={`w-8 h-8 rounded-lg border flex items-center justify-center text-xs font-bold shrink-0 mt-0.5 ${swatch.monogramBg} ${swatch.monogramText} ${swatch.border}`}
                      >
                        {msg.senderName.slice(0, 2).toUpperCase()}
                      </div>
                    )}

                    <div
                      className={`max-w-[82%] rounded-2xl px-4 py-3 border ${
                        isUser
                          ? 'bg-slate-900 text-white border-slate-900'
                          : msg.status === 'error'
                            ? 'bg-red-50 border-red-200 text-red-950'
                            : 'bg-white border-slate-200 text-slate-900'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] mb-1">
                        <span className={`font-bold ${isUser ? 'text-white' : 'text-slate-900'}`}>
                          {msg.senderName}
                        </span>
                        {msg.targetAgentName && (
                          <span className="inline-flex items-center gap-1 text-blue-600 font-semibold">
                            <ArrowRight className="w-3 h-3" />
                            <span>{msg.targetAgentName}</span>
                          </span>
                        )}
                        {msg.mode && !isUser && (
                          <span className="px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 font-mono text-[10px] uppercase">
                            {msg.mode}
                          </span>
                        )}
                        {msg.status === 'streaming' && (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            typing
                          </span>
                        )}
                        <span className={isUser ? 'text-slate-400' : 'text-slate-400'}>
                          {formatTime(msg.createdAt)}
                        </span>
                      </div>

                      <div className="text-sm whitespace-pre-wrap break-words leading-relaxed">
                        {msg.content || (msg.status === 'streaming' ? '...' : '')}
                      </div>

                      {!isUser && msg.status === 'complete' && otherAgents.length > 0 && (
                        <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-end gap-2">
                          <select
                            aria-label={`Forward ${msg.senderName}'s reply to another agent`}
                            disabled={forwardingId === msg.id}
                            defaultValue=""
                            onChange={(e) => {
                              const nextTarget = e.target.value;
                              e.target.value = '';
                              if (nextTarget) void handleForward(msg.id, nextTarget);
                            }}
                            className="h-7 px-2 text-[11px] font-medium text-slate-600 bg-slate-50 border border-slate-200 rounded-md hover:border-slate-300 cursor-pointer"
                          >
                            <option value="">
                              {forwardingId === msg.id ? 'Forwarding...' : 'Forward to agent ▾'}
                            </option>
                            {otherAgents.map((peer) => (
                              <option key={peer.id} value={peer.id}>
                                Send to @{peer.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}

            {/* Live Typing Indicator Strip */}
            {channelTyping.length > 0 && (
              <div className="flex items-center gap-2 text-xs text-emerald-700 font-medium pl-11">
                <span className="inline-flex gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce" />
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce [animation-delay:120ms]" />
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-bounce [animation-delay:240ms]" />
                </span>
                <span>
                  {channelTyping.map((t) => t.agentName).join(', ')}{' '}
                  {channelTyping.length === 1 ? 'is' : 'are'} typing...
                </span>
              </div>
            )}
          </div>

          {/* Composer & Multi-Agent Controls */}
          <form onSubmit={handleSend} className="p-4 border-t border-slate-200 bg-white space-y-3">
            {/* Target Agent Chips & Collaboration Controls */}
            {!activeChannelId.startsWith('dm:') && agents.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500 mr-1">To:</span>
                  {agents.map((agent) => {
                    const selected = selectedAgentIds.includes(agent.id);
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() => toggleTargetAgent(agent.id)}
                        className={`px-2 py-1 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                          selected
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        @{agent.name}
                      </button>
                    );
                  })}
                  {selectedAgentIds.length === 0 && (
                    <span className="text-[11px] text-slate-400">
                      (Auto-route or type @AgentName)
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs">
                  {selectedAgentIds.length >= 2 && (
                    <label className="inline-flex items-center gap-1.5 font-medium text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={collaborate}
                        onChange={(e) => setCollaborate(e.target.checked)}
                        className="rounded accent-blue-600"
                      />
                      <Users className="w-3.5 h-3.5 text-blue-600" />
                      <span>Collaborate</span>
                      {collaborate && (
                        <select
                          aria-label="Collaboration rounds"
                          value={rounds}
                          onChange={(e) => setRounds(Number(e.target.value))}
                          className="ml-1 h-6 px-1.5 text-[11px] border border-slate-200 rounded bg-slate-50"
                        >
                          <option value={1}>1 round</option>
                          <option value={2}>2 rounds</option>
                          <option value={3}>3 rounds</option>
                        </select>
                      )}
                    </label>
                  )}

                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                    <span>Auto-handoffs:</span>
                    <select
                      aria-label="Max automatic agent handoffs"
                      value={maxHandoffs}
                      onChange={(e) => setMaxHandoffs(Number(e.target.value))}
                      className="h-6 px-1.5 text-[11px] font-medium text-slate-700 border border-slate-200 rounded bg-slate-50 cursor-pointer"
                    >
                      <option value={0}>Off</option>
                      <option value={2}>Up to 2</option>
                      <option value={4}>Up to 4</option>
                      <option value={6}>Up to 6</option>
                    </select>
                  </label>
                </div>
              </div>
            )}

            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend(e);
                  }
                }}
                placeholder={
                  activeChannelId.startsWith('dm:')
                    ? `Message ${activeChannel.name}... (Enter to send)`
                    : 'Message your agents... Use @AgentName to target or let agents hand off to each other (Enter to send)'
                }
                className="flex-1 px-3.5 py-2.5 text-sm text-slate-900 bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:border-blue-600 resize-none"
              />
              <button
                type="submit"
                disabled={sending || !draft.trim()}
                className="h-11 px-4 inline-flex items-center gap-1.5 text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer shrink-0"
              >
                <Send className="w-4 h-4" />
                <span>{sending ? 'Sending...' : 'Send'}</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
