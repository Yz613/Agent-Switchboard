import { useId } from 'react';

export type ConnectionMode = 'web_launch' | 'webhook' | 'mcp';

export interface ConnectionUrlFieldProps {
  /** Agent name used to construct distinct programmatic labels for the mode select and URL input. */
  agentName: string;
  mode: ConnectionMode;
  onModeChange: (mode: ConnectionMode) => void;
  url: string;
  onUrlChange: (url: string) => void;
  /** Optional custom placeholder for the URL input. Defaults to a mode-specific example URL. */
  placeholder?: string;
  /** Optional custom accessible label for the connection type selector. */
  modeLabel?: string;
  /** Optional custom accessible label for the URL input. */
  urlLabel?: string;
  disabled?: boolean;
}

const MODE_URL_LABEL: Record<ConnectionMode, string> = {
  web_launch: 'launch link URL',
  mcp: 'MCP executor URL',
  webhook: 'HTTPS webhook URL',
};

const DEFAULT_PLACEHOLDERS: Record<ConnectionMode, string> = {
  web_launch: 'https://your-agent.app/?q={{prompt}}',
  mcp: 'https://mcp.example.com/mcp',
  webhook: 'https://hooks.example.com/dispatch',
};

export function ConnectionUrlField({
  agentName,
  mode,
  onModeChange,
  url,
  onUrlChange,
  placeholder,
  modeLabel,
  urlLabel,
  disabled = false,
}: ConnectionUrlFieldProps) {
  const modeId = useId();
  const urlId = useId();

  const resolvedModeLabel = modeLabel ?? `Connection type for ${agentName}`;
  const resolvedUrlLabel = urlLabel ?? `${agentName} ${MODE_URL_LABEL[mode]}`;
  const resolvedPlaceholder = placeholder ?? DEFAULT_PLACEHOLDERS[mode];

  return (
    <>
      <label htmlFor={modeId} className="sr-only">
        {resolvedModeLabel}
      </label>
      <select
        id={modeId}
        value={mode}
        disabled={disabled}
        onChange={(e) => onModeChange(e.target.value as ConnectionMode)}
        className="h-9 px-2.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 cursor-pointer"
      >
        <option value="web_launch">Launch link</option>
        <option value="mcp">MCP executor</option>
        <option value="webhook">HTTPS Webhook</option>
      </select>
      <label htmlFor={urlId} className="sr-only">
        {resolvedUrlLabel}
      </label>
      <input
        id={urlId}
        type="url"
        value={url}
        disabled={disabled}
        onChange={(e) => onUrlChange(e.target.value)}
        placeholder={resolvedPlaceholder}
        className="flex-1 h-9 px-3 text-xs text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
      />
    </>
  );
}
