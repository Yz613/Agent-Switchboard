import React, { useEffect, useState } from 'react';
import { Bell, KeyRound, Play, Plus, RefreshCw, Shield, Trash2, Workflow } from 'lucide-react';
import type {
  PlaybookRecord,
  PlaybookStep,
  ServerMonitorRecord,
  VaultSecretMetadata,
} from '../lib/d1Store';
import { resolveConnectionType } from '../lib/agentConnectors';
import type { AgentRecord, TaskPriority } from '../types';

type HubTab = 'playbooks' | 'monitors' | 'vault';

interface AutomationHubViewProps {
  agents: AgentRecord[];
  workspaceId: string;
  onRunPipeline: (params: {
    prompt: string;
    priority: TaskPriority;
    steps: Array<{ taskId: string; taskTitle: string; agent: AgentRecord }>;
  }) => Promise<void>;
  onNotify: (msg: string) => void;
}

const VAULT_PRESET_SCOPES = [
  { scope: 'provider:gemini', label: 'Gemini API Key (BYOK)' },
  { scope: 'provider:openai', label: 'OpenAI API Key (BYOK)' },
  { scope: 'provider:anthropic', label: 'Anthropic API Key (BYOK)' },
  { scope: 'provider:xai', label: 'xAI Grok API Key (BYOK)' },
  { scope: 'webhook:signing_secret', label: 'Outbound Webhook Signing Secret' },
] as const;

export function AutomationHubView({
  agents,
  workspaceId,
  onRunPipeline,
  onNotify,
}: AutomationHubViewProps) {
  const [tab, setTab] = useState<HubTab>('playbooks');

  // Playbooks state
  const [playbooks, setPlaybooks] = useState<PlaybookRecord[]>([]);
  const [pbName, setPbName] = useState('');
  const [pbPrompt, setPbPrompt] = useState('');
  const [pbStep1Agent, setPbStep1Agent] = useState('');
  const [pbStep2Agent, setPbStep2Agent] = useState('');
  const [savingPb, setSavingPb] = useState(false);

  // Monitors state
  const [monitors, setMonitors] = useState<ServerMonitorRecord[]>([]);
  const [monTitle, setMonTitle] = useState('');
  const [monInstruction, setMonInstruction] = useState('');
  const [monEndpoint, setMonEndpoint] = useState('https://rssfeedmcp.dev/mcp');
  const [monInterval, setMonInterval] = useState(15 * 60_000);
  const [monWebhook, setMonWebhook] = useState('');
  const [savingMon, setSavingMon] = useState(false);
  const [checkingMonId, setCheckingMonId] = useState<string | null>(null);

  // Vault state
  const [secrets, setSecrets] = useState<VaultSecretMetadata[]>([]);
  const [vaultEncrypted, setVaultEncrypted] = useState(false);
  const [vaultScope, setVaultScope] = useState<string>(VAULT_PRESET_SCOPES[0].scope);
  const [vaultCustomScope, setVaultCustomScope] = useState('');
  const [vaultValue, setVaultValue] = useState('');
  const [savingVault, setSavingVault] = useState(false);

  const headers = {
    'Content-Type': 'application/json',
    'x-switchboard-workspace': workspaceId,
  };

  useEffect(() => {
    if (agents.length >= 2 && !pbStep1Agent && !pbStep2Agent) {
      setPbStep1Agent(agents[0].id);
      setPbStep2Agent(agents[1].id);
    }
  }, [agents, pbStep1Agent, pbStep2Agent]);

  const loadAll = () => {
    void fetch('/api/playbooks', { credentials: 'include', headers: { 'x-switchboard-workspace': workspaceId } })
      .then((r) => (r.ok ? r.json() : { playbooks: [] }))
      .then((d: { playbooks?: PlaybookRecord[] }) => setPlaybooks(d.playbooks ?? []))
      .catch(() => {});

    void fetch('/api/monitors', { credentials: 'include', headers: { 'x-switchboard-workspace': workspaceId } })
      .then((r) => (r.ok ? r.json() : { monitors: [] }))
      .then((d: { monitors?: ServerMonitorRecord[] }) => setMonitors(d.monitors ?? []))
      .catch(() => {});

    void fetch('/api/vault/secrets', { credentials: 'include', headers: { 'x-switchboard-workspace': workspaceId } })
      .then((r) => (r.ok ? r.json() : { secrets: [], encrypted: false }))
      .then((d: { secrets?: VaultSecretMetadata[]; encrypted?: boolean }) => {
        setSecrets(d.secrets ?? []);
        setVaultEncrypted(Boolean(d.encrypted));
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadAll();
  }, [workspaceId]);

  const handleSavePlaybook = async (e: React.FormEvent) => {
    e.preventDefault();
    const a1 = agents.find((a) => a.id === pbStep1Agent);
    const a2 = agents.find((a) => a.id === pbStep2Agent);
    if (!pbName.trim() || !pbPrompt.trim() || !a1 || !a2) {
      onNotify('Pick a name, prompt, and 2 agents for the playbook.');
      return;
    }
    setSavingPb(true);
    try {
      const steps: PlaybookStep[] = [
        { agentId: a1.id, agentName: a1.name, taskTitle: `${pbName.trim()} — Step 1 (${a1.name})` },
        { agentId: a2.id, agentName: a2.name, taskTitle: `${pbName.trim()} — Step 2 (${a2.name})` },
      ];
      const res = await fetch('/api/playbooks', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          name: pbName.trim(),
          promptTemplate: pbPrompt.trim(),
          steps,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { playbook?: PlaybookRecord; error?: string };
      if (!res.ok || !data.playbook) throw new Error(data.error || 'Failed to save playbook.');
      setPlaybooks((prev) => [data.playbook!, ...prev.filter((p) => p.id !== data.playbook!.id)]);
      setPbName('');
      setPbPrompt('');
      onNotify(`Saved playbook "${data.playbook.name}".`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to save playbook.');
    } finally {
      setSavingPb(false);
    }
  };

  const handleRunPlaybook = async (pb: PlaybookRecord) => {
    const resolved = pb.steps
      .map((step) => {
        const agent = agents.find((a) => a.id === step.agentId || a.name === step.agentName);
        if (!agent) return null;
        return {
          taskId: `task_${crypto.randomUUID().slice(0, 10)}`,
          taskTitle: step.taskTitle,
          agent,
        };
      })
      .filter((x): x is { taskId: string; taskTitle: string; agent: AgentRecord } => x !== null);

    if (resolved.length < 2) {
      onNotify('Connect the agents referenced by this playbook first.');
      return;
    }
    await onRunPipeline({ prompt: pb.promptTemplate, priority: 'medium', steps: resolved });
  };

  const handleDeletePlaybook = async (id: string) => {
    await fetch(`/api/playbooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers,
    });
    setPlaybooks((prev) => prev.filter((p) => p.id !== id));
    onNotify('Playbook removed.');
  };

  const handleSaveMonitor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!monTitle.trim() || !monInstruction.trim() || !monEndpoint.trim()) return;
    setSavingMon(true);
    try {
      const res = await fetch('/api/monitors', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          title: monTitle.trim(),
          instruction: monInstruction.trim(),
          agentId: 'rss-news',
          agentName: 'RSS News',
          endpointUrl: monEndpoint.trim(),
          intervalMs: monInterval,
          alertWebhookUrl: monWebhook.trim(),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { monitor?: ServerMonitorRecord; error?: string };
      if (!res.ok || !data.monitor) throw new Error(data.error || 'Failed to create monitor.');
      setMonitors((prev) => [data.monitor!, ...prev]);
      setMonTitle('');
      setMonInstruction('');
      setMonWebhook('');
      onNotify(`24/7 monitor "${data.monitor.title}" scheduled.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to create monitor.');
    } finally {
      setSavingMon(false);
    }
  };

  const handleCheckMonitor = async (id: string) => {
    setCheckingMonId(id);
    try {
      const res = await fetch(`/api/monitors/${encodeURIComponent(id)}/check`, {
        method: 'POST',
        credentials: 'include',
        headers,
      });
      const data = (await res.json().catch(() => ({}))) as { monitor?: ServerMonitorRecord };
      if (res.ok && data.monitor) {
        setMonitors((prev) => prev.map((m) => (m.id === id ? data.monitor! : m)));
        onNotify(`Checked monitor: ${data.monitor.lastNewCount} new items.`);
      }
    } finally {
      setCheckingMonId(null);
    }
  };

  const handleDeleteMonitor = async (id: string) => {
    await fetch(`/api/monitors/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers,
    });
    setMonitors((prev) => prev.filter((m) => m.id !== id));
    onNotify('Monitor deleted.');
  };

  const handleSaveSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetScope = vaultScope === 'custom' ? `mcp:${vaultCustomScope.trim()}` : vaultScope;
    const preset = VAULT_PRESET_SCOPES.find((p) => p.scope === targetScope);
    const label = preset ? preset.label : `MCP Token (${vaultCustomScope.trim()})`;
    if (!targetScope || !vaultValue.trim()) return;
    setSavingVault(true);
    try {
      const res = await fetch('/api/vault/secrets', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ scope: targetScope, label, value: vaultValue.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { secret?: VaultSecretMetadata; error?: string };
      if (!res.ok || !data.secret) throw new Error(data.error || 'Failed to save secret.');
      setSecrets((prev) => [data.secret!, ...prev.filter((s) => s.scope !== data.secret!.scope)]);
      setVaultValue('');
      setVaultCustomScope('');
      onNotify(`Saved ${label} to workspace vault.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to save secret.');
    } finally {
      setSavingVault(false);
    }
  };

  const handleDeleteSecret = async (scope: string) => {
    await fetch(`/api/vault/secrets/${encodeURIComponent(scope)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers,
    });
    setSecrets((prev) => prev.filter((s) => s.scope !== scope));
    onNotify('Secret removed from vault.');
  };

  const mcpAgents = agents.filter((a) => resolveConnectionType(a) === 'mcp');

  return (
    <section className="w-full max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-950">
          Automations, Monitors & Vault
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Multi-step agent playbooks, 24/7 Durable Object background monitors, and AES-256-GCM
          encrypted per-workspace API keys.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        {(
          [
            { id: 'playbooks', label: 'Playbooks', icon: Workflow, count: playbooks.length },
            { id: 'monitors', label: '24/7 Monitors', icon: Bell, count: monitors.length },
            { id: 'vault', label: 'Secret Vault (BYOK)', icon: KeyRound, count: secrets.length },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`px-3.5 py-2 rounded-lg text-xs font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors ${
                tab === item.id
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-600 hover:text-slate-950 hover:bg-slate-100'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{item.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded text-[11px] font-mono ${
                  tab === item.id ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
                }`}
              >
                {item.count}
              </span>
            </button>
          );
        })}
      </div>

      {tab === 'playbooks' && (
        <div className="space-y-6">
          <form
            onSubmit={handleSavePlaybook}
            className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4"
          >
            <h2 className="text-sm font-bold text-slate-950">Create a 2-Step Agent Playbook</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <input
                type="text"
                required
                maxLength={80}
                value={pbName}
                onChange={(e) => setPbName(e.target.value)}
                placeholder="Playbook name (e.g., Research -> Draft)"
                className="h-10 px-3 text-sm border border-slate-300 rounded-lg"
              />
              <select
                aria-label="Step 1 agent"
                value={pbStep1Agent}
                onChange={(e) => setPbStep1Agent(e.target.value)}
                className="h-10 px-3 text-xs font-medium border border-slate-300 rounded-lg bg-white"
              >
                <option value="">Step 1 agent...</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    1. {a.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Step 2 agent"
                value={pbStep2Agent}
                onChange={(e) => setPbStep2Agent(e.target.value)}
                className="h-10 px-3 text-xs font-medium border border-slate-300 rounded-lg bg-white"
              >
                <option value="">Step 2 agent...</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    2. {a.name}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              required
              rows={2}
              maxLength={2000}
              value={pbPrompt}
              onChange={(e) => setPbPrompt(e.target.value)}
              placeholder="Prompt template passed into Step 1 (Step 1 output is automatically piped into Step 2)..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingPb}
                className="h-9 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{savingPb ? 'Saving...' : 'Save Playbook'}</span>
              </button>
            </div>
          </form>

          {playbooks.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500">
              No saved playbooks yet. Create one above to chain agents in 1 click.
            </div>
          ) : (
            <div className="grid gap-3">
              {playbooks.map((pb) => (
                <div
                  key={pb.id}
                  className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-slate-950">{pb.name}</h3>
                    <p className="mt-1 text-xs text-slate-600 line-clamp-2">{pb.promptTemplate}</p>
                    <p className="mt-1.5 text-[11px] font-mono text-slate-500">
                      {pb.steps.map((s) => s.agentName).join(' → ')}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleRunPlaybook(pb)}
                      className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      <span>Run Pipeline</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeletePlaybook(pb.id)}
                      aria-label={`Delete ${pb.name}`}
                      className="h-9 w-9 inline-flex items-center justify-center text-slate-400 hover:text-red-700 rounded-lg hover:bg-red-50 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'monitors' && (
        <div className="space-y-6">
          <form
            onSubmit={handleSaveMonitor}
            className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4"
          >
            <h2 className="text-sm font-bold text-slate-950">Schedule a 24/7 Background Monitor</h2>
            <p className="text-xs text-slate-500">
              Runs on Cloudflare Durable Object Alarms even when your browser tab is closed,
              deduplicating seen items and optionally alerting a webhook.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <input
                type="text"
                required
                value={monTitle}
                onChange={(e) => setMonTitle(e.target.value)}
                placeholder="Monitor title (e.g., AI Chips News)"
                className="h-10 px-3 text-sm border border-slate-300 rounded-lg"
              />
              <input
                type="text"
                required
                value={monInstruction}
                onChange={(e) => setMonInstruction(e.target.value)}
                placeholder="Topic or search query (e.g., NVIDIA and TPU news)"
                className="h-10 px-3 text-sm border border-slate-300 rounded-lg"
              />
              <input
                type="url"
                required
                value={monEndpoint}
                onChange={(e) => setMonEndpoint(e.target.value)}
                placeholder="MCP server URL (https://rssfeedmcp.dev/mcp)"
                className="h-10 px-3 text-xs font-mono border border-slate-300 rounded-lg"
              />
              <div className="flex gap-2">
                <select
                  aria-label="Check interval"
                  value={monInterval}
                  onChange={(e) => setMonInterval(Number(e.target.value))}
                  className="h-10 px-3 text-xs font-medium border border-slate-300 rounded-lg bg-white"
                >
                  <option value={60_000}>Every minute</option>
                  <option value={15 * 60_000}>Every 15 minutes</option>
                  <option value={60 * 60_000}>Every hour</option>
                </select>
                <input
                  type="url"
                  value={monWebhook}
                  onChange={(e) => setMonWebhook(e.target.value)}
                  placeholder="Optional alert webhook https://..."
                  className="flex-1 h-10 px-3 text-xs border border-slate-300 rounded-lg"
                />
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingMon}
                className="h-9 px-4 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{savingMon ? 'Scheduling...' : 'Create 24/7 Monitor'}</span>
              </button>
            </div>
          </form>

          {monitors.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500">
              No background monitors scheduled yet.
            </div>
          ) : (
            <div className="grid gap-3">
              {monitors.map((mon) => (
                <div
                  key={mon.id}
                  className="bg-white border border-slate-200 rounded-xl p-4 space-y-2"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-bold text-slate-950">{mon.title}</h3>
                      <p className="text-xs text-slate-600">{mon.instruction}</p>
                      <p className="mt-1 text-[11px] font-mono text-slate-400">
                        {mon.endpointUrl} · Every {Math.round(mon.intervalMs / 60_000)}m ·{' '}
                        {mon.lastNewCount} new
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={checkingMonId === mon.id}
                        onClick={() => void handleCheckMonitor(mon.id)}
                        className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${checkingMonId === mon.id ? 'animate-spin' : ''}`}
                        />
                        <span>Check now</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteMonitor(mon.id)}
                        aria-label={`Delete ${mon.title}`}
                        className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-red-700 rounded-lg hover:bg-red-50 cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                  {mon.lastSummary && (
                    <p className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-lg p-2.5 whitespace-pre-wrap">
                      {mon.lastSummary}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'vault' && (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-slate-950">
                  Workspace Secret Vault (BYOK & MCP Tokens)
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Keys are scoped strictly to this workspace and never returned in plaintext after
                  saving.
                </p>
              </div>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                  vaultEncrypted
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}
              >
                <Shield className="w-3 h-3" />
                {vaultEncrypted ? 'AES-256-GCM Encrypted (D1)' : 'Session Memory Vault'}
              </span>
            </div>

            <form onSubmit={handleSaveSecret} className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <select
                aria-label="Secret type"
                value={vaultScope}
                onChange={(e) => setVaultScope(e.target.value)}
                className="h-10 px-3 text-xs font-medium border border-slate-300 rounded-lg bg-white"
              >
                {VAULT_PRESET_SCOPES.map((p) => (
                  <option key={p.scope} value={p.scope}>
                    {p.label}
                  </option>
                ))}
                {mcpAgents.map((a) => (
                  <option key={a.id} value={`mcp:${a.endpointUrl}`}>
                    MCP Token: {a.name}
                  </option>
                ))}
                <option value="custom">Custom MCP Endpoint Token...</option>
              </select>

              {vaultScope === 'custom' && (
                <input
                  type="url"
                  required
                  value={vaultCustomScope}
                  onChange={(e) => setVaultCustomScope(e.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                  className="h-10 px-3 text-xs font-mono border border-slate-300 rounded-lg"
                />
              )}

              <input
                type="password"
                required
                autoComplete="off"
                value={vaultValue}
                onChange={(e) => setVaultValue(e.target.value)}
                placeholder="Paste API key or Bearer token"
                className="h-10 px-3 text-sm border border-slate-300 rounded-lg"
              />

              <button
                type="submit"
                disabled={savingVault || !vaultValue.trim()}
                className="h-10 px-4 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {savingVault ? 'Encrypting...' : 'Save to Vault'}
              </button>
            </form>
          </div>

          {secrets.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500">
              No workspace keys saved yet. Add a Gemini, OpenAI, Anthropic, or MCP key above.
            </div>
          ) : (
            <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
              {secrets.map((sec) => (
                <div key={sec.scope} className="px-5 py-3.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900">{sec.label}</p>
                    <p className="text-xs font-mono text-slate-500">
                      {sec.scope} · {sec.maskedHint}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteSecret(sec.scope)}
                    aria-label={`Remove ${sec.label}`}
                    className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-red-700 rounded-lg hover:bg-red-50 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
