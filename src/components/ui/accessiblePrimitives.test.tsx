import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActionIconButton } from './ActionIconButton';
import { ConnectionUrlField } from './ConnectionUrlField';
import { ExternalAgentLink } from './ExternalAgentLink';
import { RoutingHistoryView, formatDeleteLogLabel } from '../RoutingHistoryView';
import type { RoutingLogRecord } from '../../types';

// Compile-time checks: omitting required accessible naming props must fail TypeScript compilation.
export function verifyCompileTimeAccessiblePropContracts() {
  const missingAgentOnUrlField = (
    // @ts-expect-error agentName is required on ConnectionUrlField
    <ConnectionUrlField
      mode="web_launch"
      onModeChange={() => {}}
      url=""
      onUrlChange={() => {}}
    />
  );

  // @ts-expect-error agentName is required on ExternalAgentLink
  const missingAgentOnExternalLink = <ExternalAgentLink href="https://example.com" />;

  // @ts-expect-error accessibleLabel is required on ActionIconButton
  const missingLabelOnActionButton = <ActionIconButton>X</ActionIconButton>;

  return [missingAgentOnUrlField, missingAgentOnExternalLink, missingLabelOnActionButton];
}

test('ConnectionUrlField pairs explicit htmlFor labels with select and url input via useId', () => {
  const html = renderToStaticMarkup(
    <div>
      <ConnectionUrlField
        agentName="Claude"
        mode="web_launch"
        onModeChange={() => {}}
        url="https://claude.ai"
        onUrlChange={() => {}}
      />
      <ConnectionUrlField
        agentName="Linear Bot"
        mode="webhook"
        onModeChange={() => {}}
        url="https://hooks.example.com/linear"
        onUrlChange={() => {}}
      />
    </div>,
  );

  const labelFors = [...html.matchAll(/<label for="([^"]+)" class="sr-only">([^<]+)<\/label>/g)];
  assert.equal(labelFors.length, 4);

  const ids = labelFors.map((m) => m[1]);
  assert.equal(new Set(ids).size, 4, 'all generated IDs must be unique across instances');

  assert.equal(labelFors[0][2], 'Connection type for Claude');
  assert.equal(labelFors[1][2], 'Claude launch link URL');
  assert.equal(labelFors[2][2], 'Connection type for Linear Bot');
  assert.equal(labelFors[3][2], 'Linear Bot HTTPS webhook URL');

  assert.match(html, new RegExp(`<select id="${ids[0]}"`));
  assert.match(html, new RegExp(`<input id="${ids[1]}" type="url"`));
  assert.match(html, new RegExp(`<select id="${ids[2]}"`));
  assert.match(html, new RegExp(`<input id="${ids[3]}" type="url"`));
});

test('ConnectionUrlField updates URL label for MCP executor mode', () => {
  const html = renderToStaticMarkup(
    <ConnectionUrlField
      agentName="GitHub MCP"
      mode="mcp"
      onModeChange={() => {}}
      url=""
      onUrlChange={() => {}}
    />,
  );

  assert.match(html, /<label for="[^"]+" class="sr-only">GitHub MCP MCP executor URL<\/label>/);
});

test('ExternalAgentLink renders compact Open text, agent name, new-tab context, and aria-hidden icon', () => {
  const html = renderToStaticMarkup(
    <ExternalAgentLink href="https://claude.ai/new" agentName="Claude" />,
  );

  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /<span>Open<\/span>/);
  assert.match(html, /<span class="sr-only"> Claude \(opens in new tab\)<\/span>/);
  assert.match(html, /<svg[^>]*aria-hidden="true"/);
  assert.doesNotMatch(html, /aria-label=/);
});

test('ActionIconButton sets type="button" by default and maps accessibleLabel to aria-label', () => {
  const html = renderToStaticMarkup(
    <ActionIconButton accessibleLabel="Remove SQL" title="Remove SQL">
      <span>SQL</span>
    </ActionIconButton>,
  );

  assert.match(html, /<button type="button" aria-label="Remove SQL" title="Remove SQL">/);
});

test('formatDeleteLogLabel produces sanitized, unique labels with prompt excerpt and agent name', () => {
  const longPrompt = '   Draft   a quarterly\n\nproduct roadmap summary with key engineering milestones and risks   ';
  const label = formatDeleteLogLabel(longPrompt, 'Claude');

  assert.equal(
    label,
    'Delete routing log "Draft a quarterly product roadmap summary with k..." assigned to Claude',
  );
  assert.equal(
    formatDeleteLogLabel('   ', 'Perplexity'),
    'Delete routing log assigned to Perplexity',
  );
});

test('RoutingHistoryView renders distinct accessible delete labels and hides decorative icons', () => {
  const logs: RoutingLogRecord[] = [
    {
      id: 'log-1',
      ownerId: 'user-1',
      prompt: 'Audit SQL queries for slow joins',
      priority: 'high',
      recommendedAgentId: 'a1',
      recommendedAgentName: 'Claude',
      assignedAgentId: 'a1',
      assignedAgentName: 'Claude',
      matchScore: 94,
      rationale: 'Strong SQL match',
      wasOverridden: false,
      createdAt: null,
    },
    {
      id: 'log-2',
      ownerId: 'user-1',
      prompt: 'Summarize competitor launch notes',
      priority: 'medium',
      recommendedAgentId: 'a2',
      recommendedAgentName: 'Perplexity',
      assignedAgentId: 'a2',
      assignedAgentName: 'Perplexity',
      matchScore: 89,
      rationale: 'Strong research match',
      wasOverridden: false,
      createdAt: null,
    },
  ];

  const html = renderToStaticMarkup(
    <RoutingHistoryView
      logs={logs}
      loading={false}
      onReusePrompt={() => {}}
      onDeleteLog={async () => {}}
      onGoToRouter={() => {}}
    />,
  );

  assert.match(
    html,
    /aria-label="Delete routing log &quot;Audit SQL queries for slow joins&quot; assigned to Claude"/,
  );
  assert.match(
    html,
    /aria-label="Delete routing log &quot;Summarize competitor launch notes&quot; assigned to Perplexity"/,
  );
  assert.doesNotMatch(html, /aria-label="Delete routing log"/);
  assert.match(html, /<svg[^>]*aria-hidden="true"/);
});
