import React, { useState } from 'react';
import { Check, ExternalLink, KeyRound, Link2, Plus, Send, Zap } from 'lucide-react';
import { InlineFeedback } from './InlineFeedback';
import {
  ConnectorPreset,
  ONE_CLICK_CONNECTORS,
  QUICK_CONNECTION_STYLES,
  buildLaunchUrl,
  findMatchingAgentForPreset,
  getHostDisplay,
  resolveConnectionType,
  testAgentConnection,
} from '../lib/agentConnectors';
import {
  ClientProviderKeys,
  DEFAULT_PROVIDER_ENDPOINTS,
  DEFAULT_PROVIDER_MODELS,
  readProviderKeys,
  saveProviderKey,
} from '../lib/agentKeys';
import {
  AgentApiProvider,
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  ProviderStatusMap,
} from '../types';
import { SegmentedControl } from './ui/SegmentedControl';

interface QuickConnectViewProps {
  uid: string;
  agents: AgentRecord[];
  providers: ProviderStatusMap;
  onQuickConnectPreset: (preset: ConnectorPreset) => Promise<void>;
  onCreateCustomAgent: (values: AgentFormValues) => Promise<void>;
  onUpdateAgentConnection: (
    agentId: string,
    endpointUrl: string,
    connectionType: AgentConnectionType,
  ) => Promise<void>;
  onSelectAgent: (agentId: string) => void;
  onNotify?: (message: string) => void;
}

const PROVIDER_KEY_FIELDS: {
  key: keyof ClientProviderKeys;
  label: string;
  placeholder: string;
  serverKey: keyof ProviderStatusMap;
  isUrl?: boolean;
}[] = [
  { key: 'openai', label: 'OpenAI API Key', placeholder: 'sk-...', serverKey: 'openai' },
  { key: 'anthropic', label: 'Anthropic API Key', placeholder: 'sk-ant-...', serverKey: 'anthropic' },
  { key: 'gemini', label: 'Google Gemini API Key', placeholder: 'AIza...', serverKey: 'gemini' },
  { key: 'xai', label: 'xAI (Grok) API Key', placeholder: 'xai-...', serverKey: 'xai' },
  {
    key: 'ollamaUrl',
    label: 'Ollama Local URL',
    placeholder: 'http://127.0.0.1:11434',
    serverKey: 'ollama',
    isUrl: true,
  },
];

export function QuickConnectView({
  uid,
  agents,
  providers,
  onQuickConnectPreset,
  onCreateCustomAgent,
  onUpdateAgentConnection,
  onSelectAgent,
  onNotify,
}: QuickConnectViewProps) {
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [keyEpoch, setKeyEpoch] = useState(0);

  const [customName, setCustomName] = useState('');
  const [customTagline, setCustomTagline] = useState('');
  const [customUrl, setCustomUrl] = useState('');
  const [customMode, setCustomMode] = useState<'api' | 'mcp' | 'webhook' | 'web_launch'>('api');
  const [customProvider, setCustomProvider] = useState<AgentApiProvider>('openai');
  const [customModel, setCustomModel] = useState(DEFAULT_PROVIDER_MODELS.openai);
  const [customSystemPrompt, setCustomSystemPrompt] = useState('');
  const [customSaving, setCustomSaving] = useState(false);
  const [testingCustom, setTestingCustom] = useState(false);
  const [customFeedback, setCustomFeedback] = useState<{
    type: 'error' | 'success';
    text: string;
  } | null>(null);

  const [linkingAgentId, setLinkingAgentId] = useState<string | null>(null);
  const [inlineUrls, setInlineUrls] = useState<Record<string, string>>({});
  const [inlineModes, setInlineModes] = useState<Record<string, 'web_launch' | 'webhook' | 'mcp'>>({});

  const savedSessionKeys = keyEpoch >= 0 ? readProviderKeys(uid) : {};
  const unlinkedAgents = agents.filter((a) => resolveConnectionType(a) === 'none');

  const handleSaveProviderKey = (field: (typeof PROVIDER_KEY_FIELDS)[number]) => {
    const val = (keyDrafts[field.key] || '').trim();
    saveProviderKey(uid, field.key, val);
    setKeyDrafts((prev) => ({ ...prev, [field.key]: '' }));
    setKeyEpoch((e) => e + 1);
    onNotify?.(
      val
        ? `Saved ${field.label} for this browser session.`
        : `Cleared ${field.label} from this session.`,
    );
  };

  const handlePresetClick = async (preset: ConnectorPreset) => {
    setConnectingId(preset.id);
    try {
      await onQuickConnectPreset(preset);
    } finally {
      setConnectingId(null);
    }
  };

  const handleTestCustom = async () => {
    setTestingCustom(true);
    setCustomFeedback(null);
    try {
      const result = await testAgentConnection({
        agent: {
          id: 'test_preview',
          name: customName.trim() || 'Custom Agent',
          endpointUrl:
            customMode === 'api'
              ? customUrl.trim() || DEFAULT_PROVIDER_ENDPOINTS[customProvider]
              : customUrl.trim(),
          connectionType: customMode,
          provider: customMode === 'api' ? customProvider : undefined,
          model: customMode === 'api' ? customModel.trim() || DEFAULT_PROVIDER_MODELS[customProvider] : undefined,
        },
        providerKeys: readProviderKeys(uid),
      });
      setCustomFeedback({
        type: result.ok ? 'success' : 'error',
        text: `${result.message}${result.latencyMs ? ` (${result.latencyMs}ms)` : ''}`,
      });
    } catch (err) {
      setCustomFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Connection test failed.',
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

    if (customMode !== 'api') {
      if (!url) {
        setCustomFeedback({ type: 'error', text: 'Paste your agent URL, MCP server, or HTTPS webhook.' });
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
    }

    setCustomSaving(true);
    setCustomFeedback(null);
    try {
      const finalUrl =
        customMode === 'api'
          ? url || DEFAULT_PROVIDER_ENDPOINTS[customProvider]
          : url;
      const tagline =
        customTagline.trim() ||
        (customMode === 'api'
          ? `Direct ${customProvider.toUpperCase()} API (${customModel.trim() || DEFAULT_PROVIDER_MODELS[customProvider]})`
          : customMode === 'webhook'
            ? 'Connected via live HTTPS webhook dispatch'
            : customMode === 'mcp'
              ? 'MCP executor. Switchboard calls it and shows the result here.'
              : `Launch link on ${getHostDisplay(finalUrl)}. The result stays in that app.`);

      await onCreateCustomAgent({
        name,
        tagline,
        description: `${name} is connected directly to Switchboard (${tagline}).`,
        capabilities: [
          name.slice(0, 40),
          customMode === 'api'
            ? 'Live AI API'
            : customMode === 'webhook'
              ? 'Webhook Automation'
              : customMode === 'mcp'
                ? 'MCP Executor'
                : 'Web Assistant',
        ],
        availability: 'available',
        maxConcurrentTasks: 5,
        accentColor: customMode === 'api' ? 'emerald' : 'blue',
        endpointUrl: finalUrl,
        connectionType: customMode,
        provider: customMode === 'api' ? customProvider : undefined,
        model: customMode === 'api' ? customModel.trim() || DEFAULT_PROVIDER_MODELS[customProvider] : undefined,
        systemPrompt: customMode === 'api' && customSystemPrompt.trim() ? customSystemPrompt.trim() : undefined,
      });
      setCustomName('');
      setCustomTagline('');
      setCustomUrl('');
      setCustomSystemPrompt('');
      setCustomFeedback({ type: 'success', text: `${name} connected and ready to stream live responses.` });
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
        <h1 className="text-2xl font-bold tracking-tight text-slate-950">Connections & Live API Keys</h1>
        <p className="mt-1 text-sm text-slate-600">
          Add a provider API key below (stored only in your browser session) or connect MCP servers and webhooks so every agent streams live feedback directly into Switchboard.
        </p>
      </div>

      {/* Live AI Provider Keys (Session) */}
      <section className="bg-white border border-slate-200 rounded-2xl p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-bold text-slate-950">Live AI Provider Keys (Browser Session)</h2>
          </div>
          <span className="text-xs text-slate-500">
            Stored in sessionStorage only — cleared when you sign out or close the tab
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {PROVIDER_KEY_FIELDS.map((field) => {
            const hasSession = Boolean(savedSessionKeys[field.key]);
            const hasServer = Boolean(providers[field.serverKey]);
            const isReady = hasSession || hasServer;
            return (
              <div
                key={field.key}
                className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={`provider-key-${field.key}`} className="text-xs font-semibold text-slate-800">
                    {field.label}
                  </label>
                  <span
                    className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${
                      isReady
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-slate-200 text-slate-500'
                    }`}
                  >
                    {hasSession ? 'Session key set' : hasServer ? 'Server .env set' : 'Not set'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    id={`provider-key-${field.key}`}
                    type={field.isUrl ? 'url' : 'password'}
                    autoComplete="off"
                    value={keyDrafts[field.key] || ''}
                    onChange={(e) =>
                      setKeyDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    placeholder={hasSession ? 'Replace saved key...' : field.placeholder}
                    className="flex-1 h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                  />
                  <button
                    type="button"
                    onClick={() => handleSaveProviderKey(field)}
                    className="h-8 px-2.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 cursor-pointer shrink-0"
                  >
                    {(keyDrafts[field.key] || '').trim() ? 'Save' : hasSession ? 'Clear' : 'Save'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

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
                      {isLinked
                        ? 'Connected'
                        : preset.agent.provider
                          ? 'Live API ready'
                          : preset.supportsPromptParam
                            ? 'Auto-fill prompt'
                            : 'Quick launch'}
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
                        Configure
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
              Paste the web URL, MCP server, or HTTPS webhook for these agents.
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
                    className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:border-blue-600 cursor-pointer"
                  >
                    <option value="web_launch">Launch link</option>
                    <option value="mcp">MCP executor</option>
                    <option value="webhook">HTTPS Webhook</option>
                  </select>
                  <input
                    type="url"
                    value={inlineUrls[agent.id] || ''}
                    onChange={(e) =>
                      setInlineUrls((prev) => ({ ...prev, [agent.id]: e.target.value }))
                    }
                    placeholder={
                      (inlineModes[agent.id] || 'web_launch') === 'webhook'
                        ? 'https://hooks.example.com/agent'
                        : 'https://your-agent.app/?q={{prompt}}'
                    }
                    className="flex-1 h-9 px-3 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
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
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Fast Custom Agent / API / MCP / Webhook Form */}
      <section className="bg-white border border-slate-200 rounded-xl p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-sm font-bold text-slate-950">
              Connect Any Custom Agent, AI API, MCP Server, or Webhook
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Direct AI API, MCP, and bidirectional Webhooks stream live responses directly into Switchboard and can message other agents.
            </p>
          </div>
          <SegmentedControl
            ariaLabel="Custom connection mode"
            variant="surface"
            className="shrink-0"
            value={customMode}
            onChange={setCustomMode}
            options={
              [
                { id: 'api', label: 'Direct AI API' },
                { id: 'mcp', label: 'MCP Server' },
                { id: 'webhook', label: 'Live Webhook' },
                { id: 'web_launch', label: 'Web URL' },
              ] as const
            }
          />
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
                placeholder="e.g., Researcher, Code Reviewer, Ops Bot"
                className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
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
                placeholder="e.g., Architecture review & debugging"
                className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              />
            </div>

            {customMode === 'api' ? (
              <div>
                <label htmlFor="quick-custom-provider" className="block text-xs font-semibold text-slate-700">
                  AI Provider
                </label>
                <select
                  id="quick-custom-provider"
                  value={customProvider}
                  onChange={(e) => {
                    const next = e.target.value as AgentApiProvider;
                    setCustomProvider(next);
                    setCustomModel(DEFAULT_PROVIDER_MODELS[next]);
                  }}
                  className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                >
                  <option value="openai">OpenAI</option>
                  <option value="anthropic">Anthropic (Claude)</option>
                  <option value="gemini">Google Gemini</option>
                  <option value="xai">xAI (Grok)</option>
                  <option value="ollama">Ollama (Local)</option>
                  <option value="openai_compatible">OpenAI-Compatible (OpenRouter, Groq, vLLM)</option>
                </select>
              </div>
            ) : (
              <div>
                <label htmlFor="quick-custom-url" className="block text-xs font-semibold text-slate-700">
                  {customMode === 'webhook'
                    ? 'HTTPS Webhook URL'
                    : customMode === 'mcp'
                      ? 'MCP Server URL'
                      : 'Agent Web URL'}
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
                  className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                />
              </div>
            )}
          </div>

          {customMode === 'api' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label htmlFor="quick-custom-model" className="block text-xs font-semibold text-slate-700">
                  Model ID
                </label>
                <input
                  id="quick-custom-model"
                  type="text"
                  maxLength={120}
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  placeholder={DEFAULT_PROVIDER_MODELS[customProvider]}
                  className="mt-1.5 w-full h-10 px-3 text-sm font-mono text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                />
              </div>
              <div>
                <label htmlFor="quick-custom-api-url" className="block text-xs font-semibold text-slate-700">
                  Custom Endpoint URL (optional)
                </label>
                <input
                  id="quick-custom-api-url"
                  type="url"
                  maxLength={300}
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder={DEFAULT_PROVIDER_ENDPOINTS[customProvider]}
                  className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                />
              </div>
              <div className="md:col-span-2">
                <label htmlFor="quick-custom-system" className="block text-xs font-semibold text-slate-700">
                  System instructions (optional)
                </label>
                <input
                  id="quick-custom-system"
                  type="text"
                  maxLength={800}
                  value={customSystemPrompt}
                  onChange={(e) => setCustomSystemPrompt(e.target.value)}
                  placeholder="e.g., You are a concise staff engineer. Hand off copywriting tasks to @Claude."
                  className="mt-1.5 w-full h-10 px-3 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                />
              </div>
            </div>
          )}

          <InlineFeedback
            variant="error"
            layout="banner"
            message={customFeedback?.type === 'error' ? customFeedback.text : null}
          />
          <InlineFeedback
            variant="status"
            layout="banner"
            message={customFeedback?.type === 'success' ? customFeedback.text : null}
            icon={<Check className="w-3.5 h-3.5 shrink-0" />}
          />

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            {customMode !== 'web_launch' && (
              <button
                type="button"
                disabled={testingCustom || (customMode !== 'api' && !customUrl.trim())}
                onClick={() => void handleTestCustom()}
                className="h-10 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{testingCustom ? 'Testing...' : 'Test Connection'}</span>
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
