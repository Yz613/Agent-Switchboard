import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveExecutionMode, type ExecutableAgent } from './agentExecution';
import {
  buildMcpToolArgs,
  chooseAutoRoute,
  generateReplyToken,
  isSpendCapableAgent,
  parseInboundPayload,
  parseWebhookReply,
  pickMcpToolForPrompt,
  readBearerToken,
  tokensMatch,
} from './hubLogic';

const writer: ExecutableAgent = {
  id: 'writer',
  name: 'Claude',
  tagline: 'Long-form writing',
  description: 'Drafts and edits.',
  capabilities: ['Writing', 'Editorial Review'],
  connectionType: 'api',
  provider: 'anthropic',
};

const coder: ExecutableAgent = {
  id: 'coder',
  name: 'Forge',
  tagline: 'Engineering specs and code review',
  description: 'Debugging plans and API specs.',
  capabilities: ['Code Review', 'Debugging'],
  connectionType: 'webhook',
  endpointUrl: 'https://hooks.example.com/forge',
};

const jobs: ExecutableAgent = {
  id: 'jobs',
  name: 'Himalayas',
  tagline: 'Remote job search.',
  description: 'Finds remote roles.',
  capabilities: ['Job Search', 'Remote Roles'],
  connectionType: 'mcp',
  endpointUrl: 'https://mcp.himalayas.app/mcp',
};

const buyer: ExecutableAgent = {
  id: 'buyer',
  name: 'Fo',
  tagline: 'Buys, books, calls, and emails.',
  description: 'Approval before any spend.',
  capabilities: ['Purchases', 'Bookings'],
  connectionType: 'mcp',
  endpointUrl: 'https://mcp.api.wajo.ai/fo',
};

const muse: ExecutableAgent = {
  id: 'muse',
  name: 'Muse',
  tagline: 'Writing and advice.',
  description: 'Opens in Muse.',
  capabilities: ['Writing', 'Drafting'],
  connectionType: 'web_launch',
  endpointUrl: 'https://muse.ai/chat?prompt={{prompt}}',
};

const persona: ExecutableAgent = {
  id: 'instinct',
  name: 'Instinct',
  tagline: 'Rapid triage',
  description: 'Decision framing.',
  capabilities: ['Rapid Triage'],
  connectionType: 'none',
};

describe('chooseAutoRoute', () => {
  it('routes a coding request to the matching webhook bot', () => {
    const route = chooseAutoRoute('Please debug this failing API script', [writer, coder, jobs], { anthropic: 'k' });
    assert.equal(route.kind, 'routed');
    assert.equal(route.kind === 'routed' && route.agent.id, 'coder');
    assert.match(route.note, /Forge/);
  });

  it('routes a writing request to the chat agent with the skill', () => {
    const route = chooseAutoRoute('Draft a launch announcement email', [writer, coder, jobs], { anthropic: 'k' });
    assert.equal(route.kind === 'routed' && route.agent.id, 'writer');
  });

  it('routes a job search to the job MCP server', () => {
    const route = chooseAutoRoute('Find remote jobs for a product designer', [writer, coder, jobs], { anthropic: 'k' });
    assert.equal(route.kind === 'routed' && route.agent.id, 'jobs');
  });

  it('sends small talk to a chat agent, never to a tool bot', () => {
    const route = chooseAutoRoute('hey there', [coder, jobs, writer], { anthropic: 'k' });
    assert.equal(route.kind === 'routed' && route.agent.id, 'writer');
  });

  it('never auto-routes to an MCP bot that can spend money', () => {
    const route = chooseAutoRoute('Buy and order a new keyboard', [buyer, writer], { anthropic: 'k' });
    assert.equal(route.kind === 'routed' && route.agent.id, 'writer');
  });

  it('explains what to connect when nothing can reply', () => {
    const route = chooseAutoRoute('Draft a memo', [muse, persona], {});
    assert.equal(route.kind, 'unroutable');
    assert.match(route.note, /API key/);
    assert.match(route.note, /Muse only open/);
  });

  it('declines when only tool bots exist and none match', () => {
    const route = chooseAutoRoute('hello', [coder, jobs], {});
    assert.equal(route.kind, 'unroutable');
  });
});

describe('resolveExecutionMode for launch-link agents', () => {
  it('does not let another vendor answer as a launch-link agent', () => {
    assert.equal(resolveExecutionMode(muse, { gemini: 'g' }).mode, 'web_launch');
  });

  it('still powers persona agents with any configured model', () => {
    assert.equal(resolveExecutionMode(persona, { gemini: 'g' }).mode, 'gemini');
  });
});

describe('isSpendCapableAgent', () => {
  it('flags purchasing bots and leaves research bots alone', () => {
    assert.equal(isSpendCapableAgent(buyer), true);
    assert.equal(isSpendCapableAgent(jobs), false);
  });
});

describe('pickMcpToolForPrompt', () => {
  it('picks the tool that matches the request instead of the first one', () => {
    const tool = pickMcpToolForPrompt(
      [
        { name: 'get_company', description: 'Look up a company profile' },
        { name: 'search_jobs', description: 'Search remote job listings' },
      ],
      'find remote jobs in design',
    );
    assert.equal(tool?.name, 'search_jobs');
  });

  it('falls back to the first tool when nothing overlaps', () => {
    const tool = pickMcpToolForPrompt([{ name: 'a', description: '' }, { name: 'b', description: '' }], 'zzz');
    assert.equal(tool?.name, 'a');
  });

  it('avoids destructive or unsatisfied-required tools in favor of search tools', () => {
    const tool = pickMcpToolForPrompt(
      [
        {
          name: 'get_jobs',
          description: 'Browse latest remote job listings',
          inputSchema: { properties: { page: { type: 'integer' }, country: { type: 'string' } } },
        },
        {
          name: 'delete_conversation',
          description: 'Delete a job conversation',
          inputSchema: { properties: { room_name: { type: 'string' } }, required: ['room_name'] },
        },
        {
          name: 'search_jobs',
          description: 'Search remote job listings by keyword',
          inputSchema: { properties: { keyword: { type: 'string' }, page: { type: 'integer' } } },
        },
      ],
      'Find remote react jobs',
    );
    assert.equal(tool?.name, 'search_jobs');
  });
});

describe('buildMcpToolArgs', () => {
  it('populates keyword with a concise search term and never writes strings into integer fields', () => {
    const searchArgs = buildMcpToolArgs(
      {
        name: 'search_jobs',
        description: 'Search remote job listings',
        inputSchema: { properties: { page: { type: 'integer' }, keyword: { type: 'string' } } },
      },
      'Find me remote react jobs',
    );
    assert.deepEqual(searchArgs, { keyword: 'react' });

    const pageOnlyArgs = buildMcpToolArgs(
      {
        name: 'get_jobs',
        description: 'Browse jobs',
        inputSchema: { properties: { page: { type: 'integer' }, worldwide: { type: 'boolean' } } },
      },
      'Find remote jobs',
    );
    assert.deepEqual(pageOnlyArgs, {});
  });
});

describe('parseWebhookReply', () => {
  it('reads a synchronous reply', () => {
    assert.equal(parseWebhookReply(JSON.stringify({ reply: 'Done' }), 200), 'Done');
    assert.equal(parseWebhookReply('Plain answer', 200), 'Plain answer');
  });

  it('treats acknowledgements as waiting for a later reply', () => {
    assert.equal(parseWebhookReply('', 200), undefined);
    assert.equal(parseWebhookReply('accepted', 202), undefined);
    assert.equal(parseWebhookReply(JSON.stringify({ ok: true, queued: true }), 200), undefined);
  });
});

describe('parseInboundPayload', () => {
  it('accepts the common reply field names and clamps fields', () => {
    const payload = parseInboundPayload({ messageId: 'm1', output: ' result ', status: 'bogus', channelId: 'x'.repeat(100) });
    assert.equal(payload.content, 'result');
    assert.equal(payload.messageId, 'm1');
    assert.equal(payload.status, 'complete');
    assert.equal(payload.channelId?.length, 64);
  });

  it('keeps typing-only updates', () => {
    const payload = parseInboundPayload({ isTyping: true });
    assert.equal(payload.isTyping, true);
    assert.equal(payload.content, '');
  });
});

describe('reply tokens', () => {
  it('generates distinct tokens and compares them exactly', () => {
    const a = generateReplyToken();
    const b = generateReplyToken();
    assert.notEqual(a, b);
    assert.ok(tokensMatch(a, a));
    assert.ok(!tokensMatch(a, b));
    assert.ok(!tokensMatch(a, ''));
  });

  it('reads Bearer headers', () => {
    assert.equal(readBearerToken('Bearer abc'), 'abc');
    assert.equal(readBearerToken('bearer  xyz '), 'xyz');
    assert.equal(readBearerToken(null), '');
  });
});
