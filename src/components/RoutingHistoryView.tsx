import { useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import { RoutingLogRecord, TaskPriority } from '../types';
import { ActionIconButton } from './ui/ActionIconButton';

interface RoutingHistoryViewProps {
  logs: RoutingLogRecord[];
  loading: boolean;
  onReusePrompt: (prompt: string, priority: TaskPriority) => void;
  onDeleteLog: (logId: string) => Promise<void>;
  onGoToRouter: () => void;
}

const LOG_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function formatLogTime(log: RoutingLogRecord): string {
  const date = log.createdAt?.toDate();
  if (!date) return 'Just now';
  return LOG_TIME_FORMATTER.format(date);
}

export function formatDeleteLogLabel(prompt: string, assignedAgentName: string): string {
  const sanitizedPrompt = prompt.replace(/\s+/g, ' ').trim();
  const excerpt =
    sanitizedPrompt.length > 48
      ? `${sanitizedPrompt.slice(0, 48).trimEnd()}...`
      : sanitizedPrompt;
  const agent = assignedAgentName.replace(/\s+/g, ' ').trim() || 'unassigned agent';

  if (!excerpt) {
    return `Delete routing log assigned to ${agent}`;
  }

  return `Delete routing log "${excerpt}" assigned to ${agent}`;
}

export function RoutingHistoryView({
  logs,
  loading,
  onReusePrompt,
  onDeleteLog,
  onGoToRouter,
}: RoutingHistoryViewProps) {
  const [deletingId, setDeletingId] = useState<string | null>(null);

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
        {[1, 2, 3].map((row) => (
          <div key={row} className="p-5 space-y-2.5">
            <div className="h-4 w-2/3 bg-slate-200 rounded animate-pulse" />
            <div className="h-3.5 w-1/2 bg-slate-100 rounded animate-pulse" />
          </div>
        ))}
      </div>
    );
  }

  if (logs.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
        <h2 className="text-lg font-bold text-slate-950">No routing decisions logged yet</h2>
        <p className="mt-2 text-sm text-slate-600 max-w-md mx-auto">
          Every time you route and assign a task from the central command bar, Switchboard records
          the recommendation, match score, and final owner here.
        </p>
        <button
          type="button"
          onClick={onGoToRouter}
          className="mt-5 px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 rounded-xl hover:bg-slate-800 transition-colors cursor-pointer"
        >
          Route a task
        </button>
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
      {logs.map((log) => (
        <div
          key={log.id}
          className="p-5 flex flex-col md:flex-row md:items-start justify-between gap-4 hover:bg-slate-50/70 transition-colors"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
              <span className="font-mono tabular-nums">{formatLogTime(log)}</span>
              <span aria-hidden="true">·</span>
              <span>
                Assigned to <strong className="text-slate-900">{log.assignedAgentName}</strong>
              </span>
              {log.wasOverridden && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700">
                    Recommended {log.recommendedAgentName}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-slate-700">{log.matchScore}% match</span>
            </div>

            <p className="mt-2 text-sm font-semibold text-slate-950 leading-snug">{log.prompt}</p>
            {log.rationale && (
              <p className="mt-1 text-xs text-slate-600 leading-relaxed">{log.rationale}</p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onReusePrompt(log.prompt, log.priority)}
              className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 transition-colors whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Reuse prompt</span>
            </button>
            <ActionIconButton
              disabled={deletingId === log.id}
              onClick={async () => {
                setDeletingId(log.id);
                try {
                  await onDeleteLog(log.id);
                } finally {
                  setDeletingId(null);
                }
              }}
              accessibleLabel={formatDeleteLogLabel(log.prompt, log.assignedAgentName)}
              title="Delete routing log"
              className="h-8 w-8 inline-flex items-center justify-center text-slate-400 hover:text-red-700 rounded-lg hover:bg-red-50 disabled:opacity-60 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </ActionIconButton>
          </div>
        </div>
      ))}
    </div>
  );
}
