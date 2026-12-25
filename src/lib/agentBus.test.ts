import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractMentionedAgents } from './agentBus';
import {
  assertFetchableEndpoint,
  buildAgentSystemPrompt,
  describeMissingExecutionConfig,
  extractWebhookReplyText,
  findMentionedPeers,
  normalizeChatTurns,
  pickDefaultBusAgent,
  resolveExecutionMode,
  type ExecutableAgent,
} from './agentExecution';

const sampleAgents: ExecutableAgent[] = [
  {
    id: 'a1',
    name: 'Claude',
    tagline: 'Architecture & writing',
    description: 'Deep reasoning and editorial drafting.',
    capabilities: ['Writing', 'Architecture'],
    connectionType: 'api',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
  },
  {
    id: 'a2',
    name: 'Notion AI',
    tagline: 'Docs & SOPs',
    description: 'Workspace documentation.',
    capabilities: ['Documentation'],
    connectionType: 'web_launch',
    endpointUrl: 'https://www.notion.so',
  },
  {
    id: 'a3',
    name: 'Notion',
    tagline: 'Short name collision test',
    description: 'Shorter name.',
    capabilities: ['Notes'],
    connectionType: 'none',
  },
  {
    id: 'a4',
    name: 'MCP Runner',
    tagline: 'Live MCP tools',
    description: 'Executes MCP tools.',
    capabilities: ['Tools'],
    connectionType: 'mcp',
    endpointUrl: 'https://mcp.example.com/mcp',
  },
  {
    id: 'a5',
    name: 'Ops Webhook',
    tagline: 'Webhook bot',
    description: 'External webhook bot.',
    capabilities: ['Automation'],
    connectionType: 'webhook',
    endpointUrl: 'https://hooks.example.com/agent',
  },
];

describe('extractMentionedAgents & findMentionedPeers', () => {
  it('matches longest multi-word agent names before shorter prefixes', () => {
    const found = extractMentionedAgents('Hey @Notion AI please update the doc', sampleAgents);
    assert.deepEqual(
      found.map((a) => a.id),
      ['a2'],
    );
  });

  it('supports compact @AgentName without spaces and excludes self', () => {
    const found = findMentionedPeers(
      'I finished drafting, handing off to @Claude and @NotionAI for review.',
      sampleAgents,
      'a1',
    );
    assert.deepEqual(
      found.map((a) => a.id),
      ['a2'],
    );
  });

  it('ignores partial word matches', () => {
    const found = findMentionedPeers('Contact user@claudette.example.com', sampleAgents);
    assert.equal(found.length, 0);
  });
});

describe('resolveExecutionMode', () => {
  it('routes MCP agents to mcp mode', () => {
    const resolved = resolveExecutionMode(sampleAgents[3], {});
    assert.equal(resolved.mode, 'mcp');
    assert.equal(resolved.endpointUrl, 'https://mcp.example.com/mcp');
  });

  it('routes Webhook agents to webhook mode', () => {
    const resolved = resolveExecutionMode(sampleAgents[4], {});
    assert.equal(resolved.mode, 'webhook');
    assert.equal(resolved.endpointUrl, 'https://hooks.example.com/agent');
  });

  it('prefers client session API keys over server env keys', () => {
    const resolved = resolveExecutionMode(
      sampleAgents[0],
      { anthropic: 'server-key' },
      { anthropic: 'session-key' },
    );
    assert.equal(resolved.mode, 'anthropic');
    assert.equal(resolved.apiKey, 'session-key');
  });

  it('infers provider from agent name when matching key is available', () => {
    const gptAgent: ExecutableAgent = {
      id: 'gpt',
      name: 'ChatGPT',
      connectionType: 'web_launch',
      endpointUrl: 'https://chatgpt.com/?q={{prompt}}',
    };
    const resolved = resolveExecutionMode(gptAgent, { openai: 'sk-test' });
    assert.equal(resolved.mode, 'openai');
    assert.equal(resolved.apiKey, 'sk-test');
  });

  it('preserves custom API endpoint URLs on direct API agents', () => {
    const customOpenAi: ExecutableAgent = {
      id: 'custom-oa',
      name: 'Proxy GPT',
      connectionType: 'api',
      provider: 'openai',
      endpointUrl: 'https://proxy.example.com/v1/chat/completions',
      model: 'gpt-4o',
    };
    const resolved = resolveExecutionMode(customOpenAi, { openai: 'sk-test' });
    assert.equal(resolved.mode, 'openai');
    assert.equal(resolved.endpointUrl, 'https://proxy.example.com/v1/chat/completions');
    assert.equal(resolved.model, 'gpt-4o');
  });
});

describe('normalizeChatTurns & describeMissingExecutionConfig', () => {
  it('merges consecutive same-role turns, drops duplicates, and ensures a leading user turn', () => {
    const turns = normalizeChatTurns([
      { role: 'assistant', content: 'Earlier thought' },
      { role: 'user', content: '[You]: Draft a memo' },
      { role: 'user', content: '[Forge]: Here is context' },
      { role: 'user', content: '[Forge]: Here is context' },
    ]);
    assert.equal(turns.length, 3);
    assert.equal(turns[0].role, 'user');
    assert.equal(turns[1].role, 'assistant');
    assert.equal(turns[2].role, 'user');
    assert.match(turns[2].content, /Draft a memo/);
    assert.match(turns[2].content, /Here is context/);
    assert.equal(turns[2].content.match(/Here is context/g)?.length, 1);
  });

  it('names the specific missing provider key', () => {
    assert.match(
      describeMissingExecutionConfig({ id: 'g', name: 'Grokbot', provider: 'xai' }),
      /xAI \(Grok\) API key/,
    );
  });
});

describe('pickDefaultBusAgent', () => {
  it('skips MCP and webhook agents when nobody was named', () => {
    const chosen = pickDefaultBusAgent(
      [sampleAgents[3], sampleAgents[4], sampleAgents[2]],
      {},
    );
    assert.equal(chosen?.id, 'a3');
  });

  it('prefers a live API agent when a provider key is available', () => {
    const chosen = pickDefaultBusAgent(sampleAgents, { anthropic: 'session-key' });
    assert.equal(chosen?.id, 'a1');
  });
});

describe('buildAgentSystemPrompt', () => {
  it('injects peer agent names and @mention handoff instructions', () => {
    const prompt = buildAgentSystemPrompt(sampleAgents[0], sampleAgents, { allowHandoffs: true });
    assert.ok(prompt.includes('Claude'));
    assert.ok(prompt.includes('@Notion AI'));
    assert.ok(prompt.includes('@MCP Runner'));
  });
});

describe('assertFetchableEndpoint', () => {
  it('allows public https endpoints and local ollama http', () => {
    assert.equal(
      assertFetchableEndpoint('https://openrouter.ai/api/v1/chat/completions'),
      'https://openrouter.ai/api/v1/chat/completions',
    );
    assert.ok(assertFetchableEndpoint('http://127.0.0.1:11434/api/chat', { allowHttp: true }).includes('127.0.0.1'));
  });

  it('rejects cloud metadata hosts', () => {
    assert.throws(
      () => assertFetchableEndpoint('http://169.254.169.254/latest/meta-data', { allowHttp: true }),
      /not allowed/,
    );
    assert.throws(() => assertFetchableEndpoint('http://example.com'), /https/);
  });
});

describe('extractWebhookReplyText', () => {
  it('extracts JSON reply fields cleanly', () => {
    assert.equal(
      extractWebhookReplyText(JSON.stringify({ reply: 'Done! @Claude review please.' }), 200),
      'Done! @Claude review please.',
    );
    assert.equal(
      extractWebhookReplyText(JSON.stringify({ output: 'Task complete' }), 200),
      'Task complete',
    );
  });

  it('handles plain text and empty responses gracefully', () => {
    assert.equal(extractWebhookReplyText('Plain response', 200), 'Plain response');
    assert.ok(extractWebhookReplyText('', 202).includes('202'));
  });
});
