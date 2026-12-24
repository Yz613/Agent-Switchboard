import React, { useEffect, useRef, useState } from 'react';
import { Check, Plus, Send, Trash2, X } from 'lucide-react';
import {
  ONE_CLICK_CONNECTORS,
  dispatchToAgentWebhook,
  resolveConnectionType,
} from '../lib/agentConnectors';
import { ACCENT_SWATCHES } from '../lib/starterAgents';
import {
  AgentAccentColor,
  AgentConnectionType,
  AgentFormValues,
  AgentRecord,
  AvailabilityStatus,
} from '../types';

interface AgentModalProps {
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
};

const COLOR_OPTIONS: AgentAccentColor[] = ['blue', 'emerald', 'amber', 'violet', 'rose', 'slate'];

export function AgentModal({
  isOpen,
  editingAgent,
  activeTaskCount,
  onClose,
  onSave,
  onDelete,
}: AgentModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const [form, setForm] = useState<AgentFormValues>(DEFAULT_VALUES);
  const [capabilityInput, setCapabilityInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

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
      });
    } else {
      setForm(DEFAULT_VALUES);
    }
    setCapabilityInput('');
    setConfirmDelete(false);
    setTestNotice(null);
    setError(null);
  }, [isOpen, editingAgent]);

  const isPointerOutside = (e: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const rect = dialog.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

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

  const handleTestWebhook = async () => {
    const trimmed = form.endpointUrl.trim();
    if (!trimmed) {
      setError('Enter an HTTPS webhook URL to test.');
      return;
    }
    setTestingWebhook(true);
    setError(null);
    setTestNotice(null);
    try {
      const res = await dispatchToAgentWebhook({
        endpointUrl: trimmed,
        agentName: form.name.trim() || 'Assistant Agent',
        isTest: true,
      });
      setTestNotice(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Webhook test failed.');
    } finally {
      setTestingWebhook(false);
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
    let resolvedType: AgentConnectionType = 'none';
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
        resolvedType = form.connectionType === 'webhook'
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

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby="agent-modal-title"
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        if (isOpen) onClose();
      }}
      onPointerDown={(e) => {
        if (dialogRef.current && !('closedBy' in HTMLDialogElement.prototype)) {
          pressedOutsideRef.current = isPointerOutside(e, dialogRef.current);
        }
      }}
      onPointerUp={(e) => {
        if (
          dialogRef.current &&
          !('closedBy' in HTMLDialogElement.prototype) &&
          pressedOutsideRef.current &&
          isPointerOutside(e, dialogRef.current)
        ) {
          dialogRef.current.close();
        }
        pressedOutsideRef.current = false;
      }}
      className="m-auto p-0 bg-transparent border-0 max-w-xl w-[calc(100%-2rem)] overflow-visible"
    >
      <div className="bg-white border border-slate-200 rounded-2xl w-full overflow-hidden shadow-lg">
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
          <div>
            <h1 id="agent-modal-title" className="text-lg font-bold text-slate-950">
              {editingAgent ? `Edit ${editingAgent.name}` : 'Connect Assistant Agent'}
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              Pick a preset or configure a custom agent URL, webhook, and capabilities.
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

          {error && (
            <div role="alert" className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-800">
              {error}
            </div>
          )}

          {testNotice && (
            <div
              role="status"
              className="p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-800 flex items-center gap-2"
            >
              <Check className="w-3.5 h-3.5 shrink-0" />
              <span>{testNotice}</span>
            </div>
          )}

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
                placeholder="e.g., Grokbot, Muse, Instinct"
                className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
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
                className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              >
                <option value="available">Available</option>
                <option value="busy">Busy</option>
                <option value="offline">Offline</option>
              </select>
            </div>
          </div>

          <div className="space-y-2.5 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="agent-url" className="text-xs font-semibold text-slate-700">
                Direct connection
              </label>
              <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded-md">
                {(
                  [
                    ['web_launch', 'Launch link'],
                    ['mcp', 'MCP'],
                    ['webhook', 'Webhook'],
                  ] as const
                ).map(([type, label]) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setForm((prev) => ({ ...prev, connectionType: type }))}
                    className={`px-2 py-1 text-xs font-medium rounded cursor-pointer ${
                      (form.connectionType === 'none' ? 'web_launch' : form.connectionType) === type
                        ? 'bg-white text-slate-950 shadow-2xs'
                        : 'text-slate-600'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <input
                id="agent-url"
                name="endpointUrl"
                type="url"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={300}
                value={form.endpointUrl}
                onChange={(e) =>
                  setForm((prev) => ({
                    ...prev,
                    endpointUrl: e.target.value,
                    connectionType:
                      prev.connectionType === 'none' && e.target.value.trim() !== ''
                        ? 'web_launch'
                        : prev.connectionType,
                  }))
                }
                placeholder={
                  form.connectionType === 'webhook'
                    ? 'https://hooks.zapier.com/hooks/catch/...'
                    : form.connectionType === 'mcp'
                      ? 'https://mcp.example.com/mcp'
                      : 'https://grok.com/?q={{prompt}}'
                }
                className="flex-1 px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
              {form.connectionType === 'webhook' && (
                <button
                  type="button"
                  disabled={testingWebhook || !form.endpointUrl.trim()}
                  onClick={() => void handleTestWebhook()}
                  className="px-3 py-2 inline-flex items-center gap-1 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingWebhook ? 'Testing...' : 'Test'}</span>
                </button>
              )}
            </div>
            <p className="text-[11px] text-slate-500">
              {form.connectionType === 'webhook'
                ? 'A webhook is not auto-run. Switchboard only posts to it when you send the task.'
                : form.connectionType === 'mcp'
                  ? 'Switchboard calls this server and shows the result here. Launch links are never treated as running.'
                  : 'Include {{prompt}} so the task is prefilled. The result does not return to Switchboard.'}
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
              className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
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
              className="mt-1.5 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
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
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addCapability();
                  }
                }}
                placeholder="Type a skill (e.g., Copywriting, SQL, Triage) and press Add"
                className="flex-1 px-3 py-2 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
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
              <span className="block text-xs font-semibold text-slate-700">Monogram tone</span>
              <div className="mt-2 flex items-center gap-2">
                {COLOR_OPTIONS.map((color) => {
                  const swatch = ACCENT_SWATCHES[color];
                  const selected = form.accentColor === color;
                  return (
                    <button
                      key={color}
                      type="button"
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
    </dialog>
  );
}
