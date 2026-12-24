import { useEffect, useState } from 'react';
import { ExternalLink, Send, X } from 'lucide-react';
import { hasMcpToken, mcpTokenKey } from '../lib/mcpTokens';
import { MONITOR_INTERVALS, statusLabel, type LiveSubtask, type PromptBatch } from '../lib/promptRuns';

interface ApprovalFields {
  item: string;
  total: string;
  address: string;
  recipient: string;
  message: string;
}

interface PromptBoardProps {
  uid: string | null;
  batches: PromptBatch[];
  now: number;
  tokenEpoch: number;
  onApprove: (batchId: string, subtaskId: string, fields: ApprovalFields) => void;
  onReconfirm: (batchId: string, subtaskId: string, latestFields?: ApprovalFields) => void;
  onOpenLaunch: (batchId: string, subtaskId: string) => void;
  onDispatchWebhook: (batchId: string, subtaskId: string) => void;
  onRetry: (batchId: string, subtaskId: string) => void;
  onContinue: (batchId: string, subtaskId: string) => void;
  onDiscover: (batchId: string, subtaskId: string) => void;
  onCheckNow: (batchId: string, subtaskId: string) => void;
  onInterval: (batchId: string, subtaskId: string, intervalMs: number) => void;
  onDismiss: (batchId: string) => void;
  onSaveToken: (agentName: string, endpointUrl: string, token: string) => void;
  onRemoveToken: (agentName: string, endpointUrl: string) => void;
}

export function PromptBoard(props: PromptBoardProps) {
  if (props.batches.length === 0) return null;
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-bold tracking-tight text-slate-950">On this page</h2>
        <p className="mt-0.5 text-xs text-slate-500">
          Every subtask stays here, grouped under the prompt that created it.
        </p>
      </div>
      {props.batches.map((batch) => (
        <article
          key={batch.id}
          className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 space-y-3"
        >
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-semibold text-slate-950">{batch.prompt}</p>
            <button
              type="button"
              onClick={() => props.onDismiss(batch.id)}
              aria-label="Remove this request from the page"
              className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid gap-3">
            {batch.subtasks.map((subtask) => (
              <SubtaskCard key={subtask.id} batchId={batch.id} subtask={subtask} {...props} />
            ))}
          </div>
        </article>
      ))}
    </section>
  );
}

function SubtaskCard({
  uid,
  batchId,
  subtask,
  now,
  tokenEpoch,
  onApprove,
  onReconfirm,
  onOpenLaunch,
  onDispatchWebhook,
  onRetry,
  onContinue,
  onDiscover,
  onCheckNow,
  onInterval,
  onSaveToken,
  onRemoveToken,
}: PromptBoardProps & { batchId: string; subtask: LiveSubtask }) {
  const label = statusLabel(subtask);
  const elapsed =
    subtask.startedAt && subtask.status === 'running' ? formatElapsed(now - subtask.startedAt) : null;
  const savedToken =
    tokenEpoch >= 0 && hasMcpToken(mcpTokenKey(subtask.agentName, subtask.endpointUrl), uid);
  const waitingOnDependency =
    subtask.status === 'queued' && subtask.lastStep.startsWith('Waiting for');

  return (
    <div className="border border-slate-200 rounded-xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-slate-950">{subtask.title}</h3>
        <span className={`text-[11px] font-semibold rounded-md px-2 py-0.5 ${chipClass(subtask)}`}>
          {label}
        </span>
      </div>
      <p className="mt-1 text-xs text-slate-600">
        {subtask.agentName}
        {subtask.mode === 'mcp'
          ? ' · MCP executor'
          : subtask.mode === 'webhook'
            ? ' · Webhook'
            : subtask.mode === 'launch'
              ? ' · Launch link'
              : ''}
      </p>
      <p className="mt-1 text-xs text-slate-500">{subtask.rationale}</p>
      <p className="mt-2 text-xs text-slate-700">
        {elapsed ? `${elapsed} · ` : ''}
        {subtask.lastStep}
      </p>

      {subtask.inputs.length > 0 && (
        <dl className="mt-2 grid gap-0.5">
          {subtask.inputs.map((input) => (
            <div key={input.label} className="text-xs text-slate-600">
              <dt className="inline font-semibold text-slate-700">{input.label}: </dt>
              <dd className="inline">{input.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {subtask.status === 'waiting_approval' && subtask.approval && (
        <ApprovalForm
          subtask={subtask}
          onApprove={(fields) => onApprove(batchId, subtask.id, fields)}
          onReconfirm={(fields) => onReconfirm(batchId, subtask.id, fields)}
        />
      )}

      {(subtask.blockKind === 'missing_token' ||
        (subtask.authRequired && subtask.status === 'waiting_approval')) && (
        <TokenEditor
          agentName={subtask.agentName}
          endpointUrl={subtask.endpointUrl}
          saved={savedToken}
          onSave={onSaveToken}
          onRemove={onRemoveToken}
        />
      )}

      {subtask.blockedReason && subtask.status === 'blocked' && (
        <p className="mt-3 text-sm text-slate-800">{subtask.blockedReason}</p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {subtask.launchUrl &&
          (subtask.blockKind === 'launch' || subtask.blockKind === 'no_executor') && (
            <button
              type="button"
              onClick={() => onOpenLaunch(batchId, subtask.id)}
              className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
            >
              <span>{subtask.unblockAction || 'Open it for me'}</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
        {subtask.blockKind === 'webhook' && subtask.endpointUrl && (
          <button
            type="button"
            onClick={() => onDispatchWebhook(batchId, subtask.id)}
            className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{subtask.unblockAction || `Send to ${subtask.agentName}`}</span>
          </button>
        )}
        {subtask.blockKind === 'error' && (
          <button
            type="button"
            onClick={() => onRetry(batchId, subtask.id)}
            className="h-8 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg cursor-pointer"
          >
            Try again
          </button>
        )}
        {waitingOnDependency && (
          <button
            type="button"
            onClick={() => onContinue(batchId, subtask.id)}
            className="h-8 px-3 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-lg cursor-pointer"
          >
            Continue without that result
          </button>
        )}
        {subtask.mode === 'mcp' && subtask.endpointUrl && (
          <button
            type="button"
            onClick={() => onDiscover(batchId, subtask.id)}
            className="h-8 px-3 text-xs font-semibold text-slate-700 bg-slate-100 rounded-lg cursor-pointer"
          >
            Discover tools
          </button>
        )}
        {subtask.status === 'monitoring' && (
          <button
            type="button"
            onClick={() => onCheckNow(batchId, subtask.id)}
            className="h-8 px-3 text-xs font-semibold text-white bg-blue-600 rounded-lg cursor-pointer"
          >
            Check now
          </button>
        )}
      </div>

      {subtask.tools.length > 0 && (
        <ul className="mt-3 text-xs text-slate-600 space-y-1">
          {subtask.tools.slice(0, 8).map((tool) => (
            <li key={tool.name}>
              <span className="font-semibold text-slate-800">{tool.name}</span>
              {tool.description ? ` — ${tool.description}` : ''}
            </li>
          ))}
        </ul>
      )}

      {subtask.monitor && (subtask.status === 'monitoring' || subtask.status === 'running') && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-600">
          <label htmlFor={`interval-${subtask.id}`}>Check</label>
          <select
            id={`interval-${subtask.id}`}
            value={subtask.monitor.intervalMs}
            onChange={(event) => onInterval(batchId, subtask.id, Number(event.target.value))}
            className="h-8 px-2 bg-white border border-slate-300 rounded-lg"
          >
            {MONITOR_INTERVALS.map((interval) => (
              <option key={interval.ms} value={interval.ms}>
                {interval.label}
              </option>
            ))}
          </select>
          <span>
            Last check {subtask.monitor.lastCheckAt ? formatClock(subtask.monitor.lastCheckAt) : 'not yet'}
            {' · '}
            {subtask.monitor.newCount} new
          </span>
        </div>
      )}

      {subtask.resultText && (
        <div className="mt-3 rounded-lg bg-slate-50 border border-slate-200 p-3">
          <p className="text-xs font-semibold text-slate-500">Result</p>
          <p className="mt-1 text-sm text-slate-900 whitespace-pre-wrap break-words">
            {subtask.resultText}
          </p>
          {subtask.resultLinks.length > 0 && (
            <ul className="mt-2 space-y-1">
              {subtask.resultLinks.map((link) => (
                <li key={link}>
                  <a
                    href={link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-medium text-blue-700 hover:text-blue-800 break-all"
                  >
                    {link}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] text-slate-400">Done when: {subtask.successCondition}</p>
    </div>
  );
}

function ApprovalForm({
  subtask,
  onApprove,
  onReconfirm,
}: {
  subtask: LiveSubtask;
  onApprove: (fields: ApprovalFields) => void;
  onReconfirm: (fields: ApprovalFields) => void;
}) {
  const approval = subtask.approval;
  const [item, setItem] = useState(approval?.item || '');
  const [total, setTotal] = useState(approval?.total || '');
  const [address, setAddress] = useState(approval?.address || '');
  const [recipient, setRecipient] = useState(approval?.recipient || '');
  const [message, setMessage] = useState(approval?.message || subtask.instruction);

  useEffect(() => {
    setItem(approval?.item || '');
    setTotal(approval?.total || '');
    setAddress(approval?.address || '');
    setRecipient(approval?.recipient || '');
    setMessage(approval?.message || subtask.instruction);
  }, [subtask.id]);

  if (!approval) return null;
  const spend = subtask.approvalReason === 'spend';
  const currentFields = (): ApprovalFields => ({ item, total, address, recipient, message });

  return (
    <form
      className="mt-3 grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        onApprove(currentFields());
      }}
    >
      <p className="text-xs font-semibold text-amber-800">
        {spend
          ? 'Nothing is ordered until you approve the exact item, total, and delivery address.'
          : 'Nothing is sent until you approve the recipient and the message.'}
      </p>
      {spend ? (
        <>
          <Field label="Item" name="item" value={item} onChange={setItem} />
          <Field
            label="Total price"
            name="total"
            inputMode="decimal"
            value={total}
            onChange={setTotal}
            placeholder="25.00"
          />
          <Field
            label="Delivery address"
            name="address"
            autoComplete="street-address"
            value={address}
            onChange={setAddress}
          />
          {approval.cap != null && <p className="text-xs text-slate-600">Price cap ${approval.cap}</p>}
        </>
      ) : (
        <>
          <Field label="Recipient" name="recipient" value={recipient} onChange={setRecipient} />
          <label className="text-xs font-semibold text-slate-700">
            Message
            <textarea
              name="message"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              rows={3}
              className="mt-1 w-full px-3 py-2 text-sm font-normal text-slate-900 border border-slate-300 rounded-lg"
            />
          </label>
        </>
      )}
      {approval.notice && (
        <p role="alert" className="text-xs text-red-700">
          {approval.notice}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          className="h-8 px-3 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
        >
          Approve
        </button>
        {subtask.blockKind === 'over_cap' && (
          <button
            type="button"
            onClick={() => onReconfirm(currentFields())}
            className="h-8 px-3 text-xs font-semibold text-white bg-amber-700 rounded-lg cursor-pointer"
          >
            Confirm the new total
          </button>
        )}
      </div>
    </form>
  );
}

function TokenEditor({
  agentName,
  endpointUrl,
  saved,
  onSave,
  onRemove,
}: {
  agentName: string;
  endpointUrl: string;
  saved: boolean;
  onSave: (agentName: string, endpointUrl: string, token: string) => void;
  onRemove: (agentName: string, endpointUrl: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [tokenError, setTokenError] = useState<string | null>(null);
  return (
    <form
      className="mt-3 grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!draft.trim()) {
          setTokenError('Paste a non-empty Bearer token before saving.');
          return;
        }
        setTokenError(null);
        onSave(agentName, endpointUrl, draft);
        setDraft('');
      }}
    >
      <label className="flex-1 text-xs font-semibold text-slate-700">
        {agentName} bearer token
        <input
          type="password"
          name="mcp_token"
          autoComplete="off"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            if (tokenError) setTokenError(null);
          }}
          placeholder={saved ? 'Replace the saved token' : 'Paste the token here'}
          className="mt-1 w-full h-9 px-3 text-sm font-normal border border-slate-300 rounded-lg"
        />
      </label>
      {tokenError && (
        <p role="alert" className="text-xs text-red-700">
          {tokenError}
        </p>
      )}
      <div className="flex items-end gap-2">
        <button
          type="submit"
          className="h-9 px-3 text-xs font-semibold text-white bg-slate-900 rounded-lg cursor-pointer"
        >
          Save token
        </button>
        {saved && (
          <button
            type="button"
            onClick={() => onRemove(agentName, endpointUrl)}
            className="h-9 px-3 text-xs font-semibold text-slate-700 cursor-pointer"
          >
            Remove
          </button>
        )}
      </div>
      <p className="text-[11px] text-slate-500 sm:col-span-2">
        {saved
          ? 'A token is saved for this account session and is not shown again.'
          : 'Used for discovery and calls only. It is never shown again after you save it.'}
      </p>
    </form>
  );
}

function Field({
  label,
  name,
  value,
  onChange,
  placeholder,
  inputMode,
  autoComplete,
}: {
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode'];
  autoComplete?: string;
}) {
  return (
    <label className="text-xs font-semibold text-slate-700">
      {label}
      <input
        name={name}
        inputMode={inputMode}
        autoComplete={autoComplete}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="mt-1 w-full h-9 px-3 text-sm font-normal text-slate-900 border border-slate-300 rounded-lg"
      />
    </label>
  );
}

function chipClass(subtask: LiveSubtask): string {
  if (subtask.blockKind === 'launch') return 'text-violet-800 bg-violet-50';
  if (subtask.blockKind === 'webhook') return 'text-emerald-800 bg-emerald-50';
  if (subtask.status === 'done') return 'text-emerald-800 bg-emerald-50';
  if (subtask.status === 'running' || subtask.status === 'monitoring') return 'text-blue-800 bg-blue-50';
  if (subtask.status === 'waiting_approval') return 'text-amber-800 bg-amber-50';
  if (subtask.status === 'blocked') return 'text-red-800 bg-red-50';
  return 'text-slate-700 bg-slate-100';
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function formatClock(stamp: number): string {
  return new Date(stamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
