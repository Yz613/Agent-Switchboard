import React, { useEffect, useId, useState } from 'react';
import { Check, Plus, Send, Trash2, X } from 'lucide-react';
import { InlineFeedback } from './InlineFeedback';
import {
  ONE_CLICK_CONNECTORS,
  resolveConnectionType,
  testAgentConnection,
} from '../lib/agentConnectors';
import {
  DEFAULT_PROVIDER_ENDPOINTS,
  DEFAULT_PROVIDER_MODELS,
  readProviderKeys,
} from '../lib/agentKeys';
import { ACCENT_SWATCHES } from '../lib/starterAgents';
import {
  AgentAccentColor,
  AgentApiProvider,
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  AvailabilityStatus,
} from '../types';
import { SegmentedControl } from './ui/SegmentedControl';

interface AgentModalProps {
  uid?: string;
  isOpen: boolean;
  editingAgent: AgentRecord | null;
  activeTaskCount: number;
  onClose: () => void;
  onSave: (values: AgentFormValues, editingId?: string) => Promise<void>;
  onDelete?: (agentId: string) => Promise<void>;
}

const DEFAULT_VALUES: AgentFormValues = {
  name: '',
  tagline: '',
  description: '',
  capabilities: [],
  availability: 'available',
  maxConcurrentTasks: 4,
  accentColor: 'blue',
  endpointUrl: '',
  connectionType: 'none',
  provider: undefined,
  model: '',
  systemPrompt: '',
};

const COLOR_OPTIONS: AgentAccentColor[] = ['blue', 'emerald', 'amber', 'violet', 'rose', 'slate'];

export function AgentModal({
  uid = '',
  isOpen,
  editingAgent,
  activeTaskCount,
  onClose,
  onSave,
  onDelete,
}: AgentModalProps) {
  const monogramLabelId = useId();
  const [form, setForm] = useState<AgentFormValues>(DEFAULT_VALUES);
  const [capabilityInput, setCapabilityInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    if (editingAgent) {
      setForm({
        name: editingAgent.name,
        tagline: editingAgent.tagline,
        description: editingAgent.description,
        capabilities: [...editingAgent.capabilities],
        availability: editingAgent.availability,
        maxConcurrentTasks: editingAgent.maxConcurrentTasks,
        accentColor: editingAgent.accentColor,
        endpointUrl: editingAgent.endpointUrl || '',
        connectionType: resolveConnectionType(editingAgent),
        provider: editingAgent.provider,
        model: editingAgent.model || '',
        systemPrompt: editingAgent.systemPrompt || '',
      });
    } else {
      setForm(DEFAULT_VALUES);
    }
    setCapabilityInput('');
    setConfirmDelete(false);
    setTestNotice(null);
    setError(null);
  }, [isOpen, editingAgent]);

  if (!isOpen) return null;

  const addCapability = () => {
    const cleaned = capabilityInput.trim().slice(0, 40);
    if (!cleaned) return;
    if (form.capabilities.length >= 12) {
      setError('An agent can list up to 12 capabilities.');
      return;
    }
    if (!form.capabilities.some((c) => c.toLowerCase() === cleaned.toLowerCase())) {
      setForm((prev) => ({ ...prev, capabilities: [...prev.capabilities, cleaned] }));
    }
    setCapabilityInput('');
    setError(null);
  };

  const removeCapability = (cap: string) => {
    setForm((prev) => ({
      ...prev,
      capabilities: prev.capabilities.filter((item) => item !== cap),
    }));
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setError(null);
    setTestNotice(null);
    try {
      const provider = form.provider || 'openai';
      const res = await testAgentConnection({
        agent: {
          id: editingAgent?.id || 'modal_test',
          name: form.name.trim() || 'Assistant Agent',
          endpointUrl:
            form.connectionType === 'api'
              ? form.endpointUrl.trim() || DEFAULT_PROVIDER_ENDPOINTS[provider]
              : form.endpointUrl.trim(),
          connectionType: form.connectionType === 'none' ? 'api' : form.connectionType,
          provider: form.connectionType === 'api' ? provider : undefined,
          model: form.connectionType === 'api' ? form.model?.trim() || DEFAULT_PROVIDER_MODELS[provider] : undefined,
        },
        providerKeys: uid ? readProviderKeys(uid) : undefined,
      });
      if (res.ok) {
        setTestNotice(`${res.message}${res.latencyMs ? ` (${res.latencyMs}ms)` : ''}`);
      } else {
        setError(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection test failed.');
    } finally {
      setTestingConn(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const pendingCap = capabilityInput.trim().slice(0, 40);
    const mergedCaps =
      pendingCap && form.capabilities.length < 12 && !form.capabilities.includes(pendingCap)
        ? [...form.capabilities, pendingCap]
        : form.capabilities;

    if (!form.name.trim()) {
      setError('Agent name is required.');
      return;
    }
    if (!form.tagline.trim()) {
      setError('Add a short specialization summary.');
      return;
    }
    if (!form.description.trim()) {
      setError('Describe what tasks this agent handles best.');
      return;
    }
    if (mergedCaps.length === 0) {
      setError('Add at least one capability so the router can match tasks accurately.');
      return;
    }

    const cleanUrl = form.endpointUrl.trim();
    let resolvedType: AgentConnectionType = form.connectionType;

    if (resolvedType === 'api') {
      const provider = form.provider || 'openai';
      const fallbackUrl = cleanUrl || DEFAULT_PROVIDER_ENDPOINTS[provider];
      setSaving(true);
      setError(null);
      try {
        await onSave(
          {
            ...form,
            capabilities: mergedCaps,
            endpointUrl: fallbackUrl,
            connectionType: 'api',
            provider,
            model: form.model?.trim() || DEFAULT_PROVIDER_MODELS[provider],
            systemPrompt: form.systemPrompt?.trim() || undefined,
          },
          editingAgent?.id,
        );
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to save agent.');
      } finally {
        setSaving(false);
      }
      return;
    }

    resolvedType = 'none';
    if (cleanUrl) {
      try {
        const parsed = new URL(cleanUrl.replaceAll('{{prompt}}', 'test'));
        if ((form.connectionType === 'webhook' || form.connectionType === 'mcp') && parsed.protocol !== 'https:') {
          setError('Webhook and MCP endpoints must start with https://.');
          return;
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          setError('Agent URL must start with https:// or http://.');
          return;
        }
        resolvedType =
          form.connectionType === 'webhook'
            ? 'webhook'
            : form.connectionType === 'mcp'
              ? 'mcp'
              : 'web_launch';
      } catch {
        setError('Enter a valid URL (e.g., https://grok.com/?q={{prompt}}) or leave it blank.');
        return;
      }
    }

    setSaving(true);
    setError(null);
    try {
      await onSave(
        {
          ...form,
          capabilities: mergedCaps,
          endpointUrl: cleanUrl,
          connectionType: resolvedType,
          systemPrompt: form.systemPrompt?.trim() || undefined,
        },
        editingAgent?.id,
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save agent.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!editingAgent || !onDelete) return;
    setDeleting(true);
    setError(null);
    try {
      await onDelete(editingAgent.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove agent.');
    } finally {
      setDeleting(false);
    }
  };

  const activeConnTab = form.connectionType === 'none' ? 'api' : form.connectionType;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="agent-modal-title"
    >
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-xl my-8 overflow-hidden shadow-lg">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h2 id="agent-modal-title" className="text-lg font-bold text-slate-950">
              {editingAgent ? `Edit ${editingAgent.name}` : 'Connect Assistant Agent'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Connect via live AI API, MCP server, webhook, or web launch link.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-2 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[75vh] overflow-y-auto">
          {!editingAgent && (
            <div>
              <span className="block text-xs font-semibold text-slate-500">
                Quick-fill from popular agents
              </span>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {ONE_CLICK_CONNECTORS.slice(0, 6).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setForm({ ...preset.agent });
                      setError(null);
                      setTestNotice(null);
                    }}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {preset.agent.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <InlineFeedback variant="error" layout="banner" message={error} />

          <InlineFeedback
            variant="status"
            layout="banner"
            message={testNotice}
            icon={<Check className="w-3.5 h-3.5 shrink-0" />}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="agent-name" className="block text-xs font-semibold text-slate-700">
                Agent name
              </label>
              <input
                id="agent-name"
                type="text"
                required
                maxLength={60}
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder="e.g., Grokbot, Claude, Ops Bot"
                className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              />
            </div>

            <div>
              <label htmlFor="agent-availability" className="block text-xs font-semibold text-slate-700">
                Current availability
              </label>
              <select
                id="agent-availability"
                value={form.availability}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    availability: e.target.value as AvailabilityStatus,
                  }))
                }
                className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              >
                <option value="available">Available</option>
                <option value="busy">Busy</option>
                <option value="offline">Offline</option>
              </select>
            </div>
          </div>

          <div className="space-y-2.5 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="agent-url" className="text-xs font-semibold text-slate-700">
                Connection mode
              </label>
              <SegmentedControl
                ariaLabel="Direct connection type"
                variant="compact"
                value={activeConnTab}
                onChange={(type) =>
                  setForm((prev) => ({
                    ...prev,
                    connectionType: type,
                    provider: type === 'api' ? prev.provider || 'openai' : prev.provider,
                    model:
                      type === 'api'
                        ? prev.model || DEFAULT_PROVIDER_MODELS[prev.provider || 'openai']
                        : prev.model,
                  }))
                }
                options={
                  [
                    { id: 'api', label: 'AI API' },
                    { id: 'mcp', label: 'MCP' },
                    { id: 'webhook', label: 'Webhook' },
                    { id: 'web_launch', label: 'Launch' },
                  ] as const
                }
              />
            </div>

            {activeConnTab === 'api' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <select
                  aria-label="AI Provider"
                  value={form.provider || 'openai'}
                  onChange={(e) => {
                    const next = e.target.value as AgentApiProvider;
                    setForm((prev) => ({
                      ...prev,
                      connectionType: 'api',
                      provider: next,
                      model: DEFAULT_PROVIDER_MODELS[next],
                    }));
                  }}
                  className="px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                >
                  <option value="openai">OpenAI</option>
                  <option value="anthropic">Anthropic (Claude)</option>
                  <option value="gemini">Google Gemini</option>
                  <option value="xai">xAI (Grok)</option>
                  <option value="ollama">Ollama (Local)</option>
                  <option value="openai_compatible">OpenAI-Compatible</option>
                </select>
                <input
                  type="text"
                  aria-label="Model ID"
                  value={form.model || ''}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, connectionType: 'api', model: e.target.value }))
                  }
                  placeholder={DEFAULT_PROVIDER_MODELS[form.provider || 'openai']}
                  className="px-3 py-2 text-sm font-mono text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
                />
              </div>
            )}

            <div className="flex items-center gap-2">
              <input
                id="agent-url"
                type="url"
                maxLength={300}
                value={form.endpointUrl}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    endpointUrl: e.target.value,
                    connectionType:
                      prev.connectionType === 'api'
                        ? 'api'
                        : e.target.value.trim() === ''
                          ? 'none'
                          : prev.connectionType === 'webhook' || prev.connectionType === 'mcp'
                            ? prev.connectionType
                            : 'web_launch',
                  }))
                }
                placeholder={
                  activeConnTab === 'api'
                    ? `Optional custom endpoint (${DEFAULT_PROVIDER_ENDPOINTS[form.provider || 'openai']})`
                    : activeConnTab === 'webhook'
                      ? 'https://hooks.zapier.com/hooks/catch/...'
                      : activeConnTab === 'mcp'
                        ? 'https://mcp.example.com/mcp'
                        : 'https://grok.com/?q={{prompt}}'
                }
                className="flex-1 px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              />
              {activeConnTab !== 'web_launch' && (
                <button
                  type="button"
                  disabled={testingConn || (activeConnTab !== 'api' && !form.endpointUrl.trim())}
                  onClick={() => void handleTestConnection()}
                  className="px-3 py-2 inline-flex items-center gap-1 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingConn ? 'Testing...' : 'Test'}</span>
                </button>
              )}
            </div>

            {activeConnTab === 'api' && (
              <input
                type="text"
                maxLength={800}
                value={form.systemPrompt || ''}
                onChange={(e) => setForm((prev) => ({ ...prev, systemPrompt: e.target.value }))}
                placeholder="Optional custom system prompt / persona for this agent"
                className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              />
            )}

            <p className="text-[11px] text-slate-500">
              {activeConnTab === 'api'
                ? 'Streams live responses directly inside Switchboard using your session or .env API key, and can @mention peer agents.'
                : activeConnTab === 'webhook'
                  ? 'Posts tasks/messages to your HTTPS webhook and displays any returned reply in Switchboard.'
                  : activeConnTab === 'mcp'
                    ? 'Switchboard discovers and calls tools on this MCP server and returns results live.'
                    : 'Include {{prompt}} so the task is prefilled when opened in a new tab.'}
            </p>
          </div>

          <div>
            <label htmlFor="agent-tagline" className="block text-xs font-semibold text-slate-700">
              Specialization summary
            </label>
            <input
              id="agent-tagline"
              type="text"
              required
              maxLength={120}
              value={form.tagline}
              onChange={(e) => setForm((prev) => ({ ...prev, tagline: e.target.value }))}
              placeholder="e.g., Real-time research, technical synthesis, and market intelligence"
              className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
            />
          </div>

          <div>
            <label htmlFor="agent-description" className="block text-xs font-semibold text-slate-700">
              Routing guidance & strengths
            </label>
            <textarea
              id="agent-description"
              required
              rows={2}
              maxLength={600}
              value={form.description}
              onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="Explain when this agent should own a task."
              className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600 resize-none"
            />
          </div>

          <div>
            <label htmlFor="agent-capability-input" className="block text-xs font-semibold text-slate-700">
              Capabilities ({form.capabilities.length} / 12)
            </label>
            <div className="mt-1.5 flex items-center gap-2">
              <input
                id="agent-capability-input"
                type="text"
                maxLength={40}
                value={capabilityInput}
                onChange={(e) => setCapabilityInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addCapability();
                  }
                }}
                placeholder="Type a skill (e.g., Copywriting, SQL, Triage) and press Add"
                className="flex-1 px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:border-blue-600"
              />
              <button
                type="button"
                onClick={addCapability}
                className="px-3 py-2 inline-flex items-center gap-1 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            </div>

            {form.capabilities.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-2">
                {form.capabilities.map((cap) => (
                  <button
                    key={cap}
                    type="button"
                    onClick={() => removeCapability(cap)}
                    title={`Remove ${cap}`}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-red-50 hover:text-red-700 rounded-md transition-colors cursor-pointer"
                  >
                    <span>{cap}</span>
                    <X className="w-3 h-3" />
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="agent-capacity" className="block text-xs font-semibold text-slate-700">
                Max concurrent tasks
              </label>
              <div className="mt-1.5 flex items-center gap-3">
                <input
                  id="agent-capacity"
                  type="range"
                  min={1}
                  max={20}
                  value={form.maxConcurrentTasks}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      maxConcurrentTasks: Number(e.target.value),
                    }))
                  }
                  className="flex-1 accent-blue-600"
                />
                <span className="w-10 text-right text-sm font-mono tabular-nums font-semibold text-slate-900">
                  {form.maxConcurrentTasks}
                </span>
              </div>
            </div>

            <div>
              <span id={monogramLabelId} className="block text-xs font-semibold text-slate-700">
                Monogram tone
              </span>
              <div
                role="group"
                aria-labelledby={monogramLabelId}
                className="mt-2 flex items-center gap-2"
              >
                {COLOR_OPTIONS.map((color) => {
                  const swatch = ACCENT_SWATCHES[color];
                  const selected = form.accentColor === color;
                  return (
                    <button
                      key={color}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setForm((prev) => ({ ...prev, accentColor: color }))}
                      aria-label={`Select ${swatch.label} tone`}
                      className={`w-7 h-7 rounded-lg border text-xs font-bold flex items-center justify-center transition-all cursor-pointer ${swatch.monogramBg} ${swatch.monogramText} ${
                        selected ? 'ring-2 ring-slate-900 ring-offset-1 border-slate-400' : swatch.border
                      }`}
                    >
                      {(form.name.trim()[0] || 'A').toUpperCase()}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
            {editingAgent && onDelete ? (
              <div>
                {activeTaskCount > 0 ? (
                  <p className="text-xs text-slate-500">
                    Reassign or complete {activeTaskCount} active {activeTaskCount === 1 ? 'task' : 'tasks'} before removing.
                  </p>
                ) : confirmDelete ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => void handleDelete()}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-60 cursor-pointer"
                    >
                      {deleting ? 'Removing...' : 'Confirm remove'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 hover:text-red-800 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove agent</span>
                  </button>
                )}
              </div>
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-slate-700 hover:text-slate-950 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 text-sm font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
              >
                {saving ? 'Saving...' : editingAgent ? 'Save Changes' : 'Connect Agent'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
