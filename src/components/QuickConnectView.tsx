import React, { useState } from 'react';
import { Check, ExternalLink, Link2, Plus, Search, Send, Zap } from 'lucide-react';
import {
  ConnectorPreset,
  ONE_CLICK_CONNECTORS,
  QUICK_CONNECTION_STYLES,
  buildLaunchUrl,
  dispatchToAgentWebhook,
  findMatchingAgentForPreset,
  getHostDisplay,
  inspectMcpServer,
  resolveConnectionType,
} from '../lib/agentConnectors';
import { AgentConnectionType, AgentFormValues, AgentRecord } from '../types';

interface QuickConnectViewProps {
  agents: AgentRecord[];
  onQuickConnectPreset: (preset: ConnectorPreset) => Promise<void>;
  onCreateCustomAgent: (values: AgentFormValues) => Promise<void>;
  onUpdateAgentConnection: (
    agentId: string,
    endpointUrl: string,
    connectionType: AgentConnectionType,
  ) => Promise<void>;
  onSelectAgent: (agentId: string) => void;
}

export function QuickConnectView({
  agents,
  onQuickConnectPreset,
  onCreateCustomAgent,
  onUpdateAgentConnection,
  onSelectAgent,
}: QuickConnectViewProps) {
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [customName, setCustomName] = useState('');
  const [customTagline, setCustomTagline] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customMode, setCustomMode] = useState<'web_launch' | 'webhook' | 'mcp'>('web_launch');
  const [customSaving, setCustomSaving] = useState(false);
  const [testingCustom, setTestingCustom] = useState(false);
  const [discoveringMcp, setDiscoveringMcp] = useState(false);
  const [discoveredCapabilities, setDiscoveredCapabilities] = useState<string[]>([]);
  const [customFeedback, setCustomFeedback] = useState<{
    type: 'error' | 'success';
    text: string;
  } | null>(null);

  const [linkingAgentId, setLinkingAgentId] = useState<string | null>(null);
  const [inlineUrls, setInlineUrls] = useState<Record<string, string>>({});
  const [inlineModes, setInlineModes] = useState<Record<string, 'web_launch' | 'webhook' | 'mcp'>>({});
  const [inlineErrors, setInlineErrors] = useState<Record<string, string>>({});

  const unlinkedAgents = agents.filter((a) => resolveConnectionType(a) === 'none');

  const handlePresetClick = async (preset: ConnectorPreset) => {
    setConnectingId(preset.id);
    try {
      await onQuickConnectPreset(preset);
    } finally {
      setConnectingId(null);
    }
  };

  const handleDiscoverCustomMcp = async () => {
    const trimmed = customUrl.trim();
    if (!trimmed) {
      setCustomFeedback({ type: 'error', text: 'Paste an HTTPS MCP server URL first.' });
      return;
    }
    setDiscoveringMcp(true);
    setCustomFeedback(null);
    try {
      const info = await inspectMcpServer(trimmed);
      const caps = info.tools
        .map((t) => t.name.replace(/[_-]+/g, ' ').trim().slice(0, 40))
        .filter(Boolean)
        .slice(0, 10);
      setDiscoveredCapabilities(caps);
      if (!customName.trim() && info.serverName) {
        setCustomName(info.serverName.slice(0, 60));
      }
      setCustomFeedback({
        type: 'success',
        text: `Discovered ${info.tools.length} MCP tools on ${info.serverName}. Capabilities will be auto-imported when you connect.`,
      });
    } catch (err) {
      setCustomFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to discover MCP tools.',
      });
    } finally {
      setDiscoveringMcp(false);
    }
  };

  const handleTestCustomWebhook = async () => {
    const trimmed = customUrl.trim();
    if (!trimmed) {
      setCustomFeedback({ type: 'error', text: 'Paste an HTTPS webhook URL first.' });
      return;
    }
    setTestingCustom(true);
    setCustomFeedback(null);
    try {
      const result = await dispatchToAgentWebhook({
        endpointUrl: trimmed,
        agentName: customName.trim() || 'Custom Agent',
        isTest: true,
      });
      setCustomFeedback({ type: 'success', text: result.message });
    } catch (err) {
      setCustomFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to reach webhook.',
      });
    } finally {
      setTestingCustom(false);
    }
  };

  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = customName.trim();
    const url = customUrl.trim();
    if (!name) {
      setCustomFeedback({ type: 'error', text: 'Enter a name for your agent.' });
      return;
    }
    if (!url) {
      setCustomFeedback({ type: 'error', text: 'Paste your agent URL or HTTPS webhook.' });
      return;
    }
    try {
      const parsed = new URL(url.replaceAll('{{prompt}}', 'test'));
      if ((customMode === 'webhook' || customMode === 'mcp') && parsed.protocol !== 'https:') {
        setCustomFeedback({ type: 'error', text: 'Webhooks and MCP servers must use https://.' });
        return;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        setCustomFeedback({ type: 'error', text: 'URL must start with https:// or http://.' });
        return;
      }
    } catch {
      setCustomFeedback({ type: 'error', text: 'Enter a valid URL (e.g., https://...)' });
      return;
    }

    setCustomSaving(true);
    setCustomFeedback(null);
    try {
      const tagline =
        customTagline.trim() ||
        (customMode === 'webhook'
          ? 'Connected via live HTTPS webhook dispatch'
          : customMode === 'mcp'
            ? 'MCP executor. Switchboard calls it and shows the result here.'
            : `Launch link on ${getHostDisplay(url)}. The result stays in that app.`);

      await onCreateCustomAgent({
        name,
        tagline,
        description: `${name} is connected directly to Switchboard (${tagline}).`,
        capabilities:
          discoveredCapabilities.length > 0
            ? discoveredCapabilities
            : [
                name.slice(0, 40),
                customMode === 'webhook'
                  ? 'Webhook Automation'
                  : customMode === 'mcp'
                    ? 'MCP Executor'
                    : 'Web Assistant',
              ],
        availability: 'available',
        maxConcurrentTasks: 5,
        accentColor: 'blue',
        endpointUrl: url,
        connectionType: customMode,
      });
      setCustomName('');
      setCustomTagline('');
      setCustomUrl('');
      setDiscoveredCapabilities([]);
      setCustomFeedback({ type: 'success', text: `${name} connected and ready to receive tasks.` });
    } catch (err) {
      setCustomFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to connect agent.',
      });
    } finally {
      setCustomSaving(false);
    }
  };

  const handleInlineLink = async (agent: AgentRecord) => {
    const url = (inlineUrls[agent.id] || '').trim();
    const mode = inlineModes[agent.id] || 'web_launch';
    if (!url) return;
    try {
      const parsed = new URL(url.replaceAll('{{prompt}}', 'test'));
      if ((mode === 'webhook' || mode === 'mcp') && parsed.protocol !== 'https:') {
        setInlineErrors((prev) => ({
          ...prev,
          [agent.id]: 'Webhooks and MCP servers must use https://.',
        }));
        return;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        setInlineErrors((prev) => ({
          ...prev,
          [agent.id]: 'URL must start with https:// or http://.',
        }));
        return;
      }
    } catch {
      setInlineErrors((prev) => ({ ...prev, [agent.id]: 'Enter a valid URL (e.g., https://...).' }));
      return;
    }

    setInlineErrors((prev) => {
      const next = { ...prev };
      delete next[agent.id];
      return next;
    });
    setLinkingAgentId(agent.id);
    try {
      await onUpdateAgentConnection(agent.id, url, mode);
      setInlineUrls((prev) => ({ ...prev, [agent.id]: '' }));
    } finally {
      setLinkingAgentId(null);
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-950">One-Click Connections</h1>
        <p className="mt-1 text-sm text-slate-600">
          Connect a provider once. MCP executors run here and return a result. Launch links open
          another app only when you ask. Webhooks post the task and do not count as running it.
        </p>
      </div>

      {/* 1-Click Popular Agent Connectors */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900">Ready-to-Connect Agents</h2>
          <span className="text-xs text-slate-500">
            Click once to add and link directly to your workspace
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          {ONE_CLICK_CONNECTORS.map((preset) => {
            const existing = findMatchingAgentForPreset(preset, agents);
            const isLinked = existing ? resolveConnectionType(existing) !== 'none' : false;
            const launchHref = buildLaunchUrl(preset.agent.endpointUrl);
            const busy = connectingId === preset.id;

            return (
              <div
                key={preset.id}
                className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div
                      className={`w-10 h-10 rounded-lg border flex items-center justify-center text-xs font-bold shrink-0 ${QUICK_CONNECTION_STYLES[preset.agent.accentColor]}`}
                    >
                      {preset.agent.name.slice(0, 2).toUpperCase()}
                    </div>
                    <span
                      className={`text-xs font-medium ${
                        isLinked ? 'text-emerald-700' : 'text-slate-400'
                      }`}
                    >
                      {isLinked ? 'Connected' : preset.supportsPromptParam ? 'Auto-fill prompt' : 'Quick launch'}
                    </span>
                  </div>

                  <h3 className="mt-3.5 text-base font-bold text-slate-950">{preset.agent.name}</h3>
                  <p className="mt-1 text-xs text-slate-600 leading-relaxed line-clamp-2">
                    {preset.agent.tagline}
                  </p>
                  <p className="mt-2 text-xs font-mono text-slate-400 truncate">
                    {getHostDisplay(preset.agent.endpointUrl)}
                  </p>
                </div>

                <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                  {existing && isLinked ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onSelectAgent(existing.id)}
                        className="text-xs font-semibold text-slate-900 hover:text-blue-700 cursor-pointer whitespace-nowrap"
                      >
                        View tasks
                      </button>
                      {launchHref && (
                        <a
                          href={launchHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
                        >
                          <span>Open</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handlePresetClick(preset)}
                      className="w-full h-9 px-3 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {busy ? (
                        <span>Connecting...</span>
                      ) : existing ? (
                        <>
                          <Link2 className="w-3.5 h-3.5" />
                          <span>Link {preset.agent.name}</span>
                        </>
                      ) : (
                        <>
                          <Zap className="w-3.5 h-3.5" />
                          <span>Connect {preset.agent.name}</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Link Unconnected Starter / Custom Agents Inline */}
      {unlinkedAgents.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200">
            <h2 className="text-sm font-bold text-slate-950">
              Finish Connecting Agents Already in Your Roster
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Paste the web URL or HTTPS webhook for these agents so Switchboard can launch or
              dispatch tasks directly.
            </p>
          </div>
          <div className="divide-y divide-slate-200">
            {unlinkedAgents.map((agent) => (
              <div
                key={agent.id}
                className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
              >
                <div className="min-w-0 lg:w-56 shrink-0">
                  <button
                    type="button"
                    onClick={() => onSelectAgent(agent.id)}
                    className="text-sm font-bold text-slate-950 hover:text-blue-700 cursor-pointer"
                  >
                    {agent.name}
                  </button>
                  <p className="text-xs text-slate-500 truncate">{agent.tagline}</p>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1">
                  <select
                    aria-label={`Connection mode for ${agent.name}`}
                    value={inlineModes[agent.id] || 'web_launch'}
                    onChange={(e) =>
                      setInlineModes((prev) => ({
                        ...prev,
                        [agent.id]: e.target.value as 'web_launch' | 'webhook' | 'mcp',
                      }))
                    }
                    className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    <option value="web_launch">Launch link</option>
                    <option value="mcp">MCP executor</option>
                    <option value="webhook">HTTPS Webhook</option>
                  </select>
                  <input
                    type="url"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={inlineUrls[agent.id] || ''}
                    onChange={(e) => {
                      setInlineUrls((prev) => ({ ...prev, [agent.id]: e.target.value }));
                      if (inlineErrors[agent.id]) {
                        setInlineErrors((prev) => {
                          const next = { ...prev };
                          delete next[agent.id];
                          return next;
                        });
                      }
                    }}
                    placeholder={
                      (inlineModes[agent.id] || 'web_launch') === 'webhook'
                        ? 'https://hooks.example.com/agent'
                        : (inlineModes[agent.id] || 'web_launch') === 'mcp'
                          ? 'https://mcp.example.com/mcp'
                          : 'https://your-agent.app/?q={{prompt}}'
                    }
                    className="flex-1 h-9 px-3 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                  <button
                    type="button"
                    disabled={linkingAgentId === agent.id || !(inlineUrls[agent.id] || '').trim()}
                    onClick={() => void handleInlineLink(agent)}
                    className="h-9 px-3.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {linkingAgentId === agent.id ? 'Linking...' : 'Save Connection'}
                  </button>
                </div>
                {inlineErrors[agent.id] && (
                  <p role="alert" className="text-xs text-red-700">
                    {inlineErrors[agent.id]}
                  </p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Fast Custom Agent / Webhook Form */}
      <section className="bg-white border border-slate-200 rounded-xl p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-sm font-bold text-slate-950">
              Connect Any Custom Agent or Webhook
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Add a launch link, an MCP server, or an HTTPS webhook. Launch links can include{' '}
              <code className="font-mono text-slate-700">{'{{prompt}}'}</code> so the task is
              prefilled. Only MCP executors return a result to this page.
            </p>
          </div>
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start shrink-0">
            <button
              type="button"
              onClick={() => setCustomMode('web_launch')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                customMode === 'web_launch'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Web App URL
            </button>
            <button
              type="button"
              onClick={() => setCustomMode('webhook')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                customMode === 'webhook'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Live Webhook
            </button>
            <button
              type="button"
              onClick={() => setCustomMode('mcp')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                customMode === 'mcp'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              MCP Server
            </button>
          </div>
        </div>

        <form onSubmit={handleCustomSubmit} className="mt-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="quick-custom-name" className="block text-xs font-semibold text-slate-700">
                Agent name
              </label>
              <input
                id="quick-custom-name"
                type="text"
                maxLength={60}
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="e.g., Muse, Instinct, Ops Bot"
                className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div>
              <label htmlFor="quick-custom-role" className="block text-xs font-semibold text-slate-700">
                What it handles
              </label>
              <input
                id="quick-custom-role"
                type="text"
                maxLength={120}
                value={customTagline}
                onChange={(e) => setCustomTagline(e.target.value)}
                placeholder="e.g., Creative copy & launch campaigns"
                className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div>
              <label htmlFor="quick-custom-url" className="block text-xs font-semibold text-slate-700">
                {customMode === 'webhook' ? 'HTTPS Webhook URL' : customMode === 'mcp' ? 'MCP Server URL' : 'Agent Web URL'}
              </label>
              <input
                id="quick-custom-url"
                type="url"
                maxLength={300}
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                placeholder={
                  customMode === 'webhook'
                    ? 'https://hooks.zapier.com/...'
                    : customMode === 'mcp'
                      ? 'https://mcp.example.com/mcp'
                      : 'https://chatgpt.com/g/g-custom-id'
                }
                className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          {customFeedback && (
            <div
              role="status"
              className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                customFeedback.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              {customFeedback.type === 'success' && <Check className="w-3.5 h-3.5 shrink-0" />}
              <span>{customFeedback.text}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            {customMode === 'mcp' && (
              <button
                type="button"
                disabled={discoveringMcp || !customUrl.trim()}
                onClick={() => void handleDiscoverCustomMcp()}
                className="h-10 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Search className="w-3.5 h-3.5" />
                <span>{discoveringMcp ? 'Discovering...' : 'Discover MCP Tools'}</span>
              </button>
            )}
            {customMode === 'webhook' && (
              <button
                type="button"
                disabled={testingCustom || !customUrl.trim()}
                onClick={() => void handleTestCustomWebhook()}
                className="h-10 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{testingCustom ? 'Testing...' : 'Test Webhook'}</span>
              </button>
            )}
            <button
              type="submit"
              disabled={customSaving}
              className="h-10 px-4 inline-flex items-center gap-1.5 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>{customSaving ? 'Connecting...' : 'Connect Agent'}</span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
