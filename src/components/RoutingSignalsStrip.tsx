import type { AgentAlternative, AgentChoice, RationaleSignals } from '../lib/switchboardRouter';

export function formatAgentMetaLine(params: {
  agentName: string;
  mode: AgentChoice['mode'];
  score: number;
  signals?: RationaleSignals;
}): string {
  const { agentName, mode, score, signals } = params;
  const modeLabel =
    mode === 'mcp'
      ? 'MCP executor'
      : mode === 'launch'
        ? 'Launch link'
        : mode === 'capability_gap'
          ? 'Capability gap'
          : 'No executor';
  const lead = signals?.scoreLead != null && signals.scoreLead > 0 ? ` (+${signals.scoreLead} lead)` : '';
  return `${agentName} · ${modeLabel} · Score ${score}${lead}`;
}

export function FitSignalChips({
  signals,
  overriddenFrom,
}: {
  signals?: RationaleSignals;
  overriddenFrom?: string | null;
}) {
  if (!signals && !overriddenFrom) return null;

  const hasDomain = Boolean(signals?.matchedDomain);
  const hasCaps = Boolean(signals && signals.matchedCapabilities.length > 0);
  const hasOverrideBoost = Boolean(signals && signals.overrideBoost > 0);
  const nonAvailable = signals && signals.availability !== 'available';

  if (!hasDomain && !hasCaps && !hasOverrideBoost && !nonAvailable && !overriddenFrom) {
    return null;
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {signals?.matchedDomain && (
        <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[11px] font-medium">
          Domain: {signals.matchedDomain}
        </span>
      )}
      {signals && signals.matchedCapabilities.length > 0 && (
        <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[11px] font-medium">
          Capabilities: {signals.matchedCapabilities.join(', ')}
        </span>
      )}
      {signals && signals.overrideBoost > 0 && (
        <span className="px-2 py-0.5 rounded-full bg-violet-100 text-violet-800 text-[11px] font-medium">
          Boosted by past override (+{signals.overrideBoost})
        </span>
      )}
      {nonAvailable && signals && (
        <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-medium capitalize">
          Status: {signals.availability}
        </span>
      )}
      {overriddenFrom && (
        <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-medium">
          Overridden (was {overriddenFrom})
        </span>
      )}
    </div>
  );
}

export function AgentSwitcherStrip({
  currentAgentName,
  currentScore,
  alternatives,
  onSelect,
}: {
  currentAgentName: string;
  currentScore: number;
  alternatives: AgentAlternative[];
  onSelect: (alternative: AgentAlternative) => void;
}) {
  if (alternatives.length === 0) return null;

  return (
    <div className="mt-3 pt-2.5 border-t border-slate-200/80 flex flex-wrap items-center gap-1.5">
      <span className="text-xs font-medium text-slate-500 mr-1">Switch agent:</span>
      <span
        aria-current="true"
        className="px-2.5 py-1 rounded-full bg-slate-900 text-white text-xs font-medium tabular-nums"
      >
        {currentAgentName} ({currentScore})
      </span>
      {alternatives.map((alt) => {
        const modeTag = alt.mode === 'mcp' ? 'MCP' : alt.mode === 'launch' ? 'Launch' : 'Offline';
        return (
          <button
            key={alt.agentId}
            type="button"
            title={alt.fitSummary}
            onClick={() => onSelect(alt)}
            className="px-2.5 py-1 rounded-full border border-slate-200 bg-white text-slate-700 hover:text-slate-950 hover:bg-slate-50 hover:border-slate-300 text-xs font-medium tabular-nums transition-colors cursor-pointer"
          >
            {alt.agentName} · {modeTag} ({alt.score})
          </button>
        );
      })}
    </div>
  );
}
