export interface ProviderKeysInput {
  gemini?: string;
  openai?: string;
  anthropic?: string;
  xai?: string;
  ollamaUrl?: string;
}

export interface ExecutableAgent {
  id: string;
  name: string;
  tagline?: string;
  description?: string;
  capabilities?: string[];
  accentColor?: string;
  endpointUrl?: string;
  connectionType?: 'none' | 'web_launch' | 'webhook' | 'mcp' | 'api';
  provider?: 'openai' | 'anthropic' | 'gemini' | 'xai' | 'ollama' | 'openai_compatible';
  model?: string;
  systemPrompt?: string;
  apiKey?: string;
  mcpToken?: string;
}

export type ExecutionMode =
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'xai'
  | 'ollama'
  | 'openai_compatible'
  | 'mcp'
  | 'webhook'
  | 'web_launch'
  | 'local';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export const LIVE_CHAT_MODES = new Set<ExecutionMode>([
  'gemini',
  'openai',
  'anthropic',
  'xai',
  'ollama',
  'openai_compatible',
]);

export function isLiveExecutableMode(mode: ExecutionMode): boolean {
  return LIVE_CHAT_MODES.has(mode) || mode === 'mcp' || mode === 'webhook';
}

/**
 * Merges consecutive turns with the same role and guarantees a valid starting `user` turn.
 * Anthropic Messages API and Gemini require alternating user/assistant turns.
 */
export function normalizeChatTurns(turns: ChatTurn[], fallbackUserPrompt?: string): ChatTurn[] {
  const merged: ChatTurn[] = [];
  for (const turn of turns) {
    const content = turn.content.trim();
    if (!content) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.role === turn.role) {
      if (prev.content !== content && !prev.content.endsWith(content)) {
        prev.content = `${prev.content}\n\n${content}`;
      }
    } else {
      merged.push({ role: turn.role, content });
    }
  }

  if (merged.length === 0 && fallbackUserPrompt?.trim()) {
    merged.push({ role: 'user', content: fallbackUserPrompt.trim() });
  }

  if (merged.length > 0 && merged[0].role === 'assistant') {
    merged.unshift({ role: 'user', content: 'Continue the conversation based on the thread below.' });
  }

  return merged;
}

export function describeMissingExecutionConfig(agent: ExecutableAgent): string {
  const providerLabels: Record<NonNullable<ExecutableAgent['provider']>, string> = {
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    gemini: 'Google Gemini',
    xai: 'xAI (Grok)',
    ollama: 'Ollama',
    openai_compatible: 'OpenAI-compatible',
  };
  if (agent.provider) {
    const label = providerLabels[agent.provider];
    return `${agent.name} needs ${agent.provider === 'ollama' ? 'an Ollama URL' : `a ${label} API key`} to reply live in Switchboard. Add it in Connections or on ${agent.name}'s settings page.`;
  }
  return `${agent.name} has no live API key, MCP server, or webhook configured. Add a provider API key in Connections or configure an MCP/Webhook endpoint.`;
}

function isCustomApiUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : undefined;
}

export function resolveExecutionMode(
  agent: ExecutableAgent,
  envKeys: ProviderKeysInput,
  clientKeys?: ProviderKeysInput,
): { mode: ExecutionMode; apiKey?: string; endpointUrl?: string; model?: string } {
  const mergedKeys: ProviderKeysInput = {
    gemini: clientKeys?.gemini?.trim() || envKeys.gemini?.trim() || undefined,
    openai: clientKeys?.openai?.trim() || envKeys.openai?.trim() || undefined,
    anthropic: clientKeys?.anthropic?.trim() || envKeys.anthropic?.trim() || undefined,
    xai: clientKeys?.xai?.trim() || envKeys.xai?.trim() || undefined,
    ollamaUrl: clientKeys?.ollamaUrl?.trim() || envKeys.ollamaUrl?.trim() || undefined,
  };

  if (agent.connectionType === 'mcp' && agent.endpointUrl?.trim()) {
    return { mode: 'mcp', endpointUrl: agent.endpointUrl.trim() };
  }

  if (agent.connectionType === 'webhook' && agent.endpointUrl?.trim()) {
    return { mode: 'webhook', endpointUrl: agent.endpointUrl.trim(), apiKey: agent.apiKey?.trim() || undefined };
  }

  const customApiEndpoint = agent.connectionType === 'api' ? isCustomApiUrl(agent.endpointUrl) : undefined;

  // Explicit API provider configured on the agent
  if (agent.connectionType === 'api' || agent.provider) {
    const provider = agent.provider;
    if (provider === 'openai_compatible') {
      const ep = isCustomApiUrl(agent.endpointUrl) || 'https://openrouter.ai/api/v1/chat/completions';
      return {
        mode: 'openai_compatible',
        apiKey: agent.apiKey?.trim() || mergedKeys.openai,
        endpointUrl: ep,
        model: agent.model?.trim() || 'gpt-4o-mini',
      };
    }
    if (provider === 'openai' && (agent.apiKey?.trim() || mergedKeys.openai)) {
      return {
        mode: 'openai',
        apiKey: agent.apiKey?.trim() || mergedKeys.openai,
        endpointUrl: customApiEndpoint,
        model: agent.model?.trim() || 'gpt-4o-mini',
      };
    }
    if (provider === 'anthropic' && (agent.apiKey?.trim() || mergedKeys.anthropic)) {
      return {
        mode: 'anthropic',
        apiKey: agent.apiKey?.trim() || mergedKeys.anthropic,
        endpointUrl: customApiEndpoint,
        model: agent.model?.trim() || 'claude-sonnet-4-20250514',
      };
    }
    if (provider === 'gemini' && (agent.apiKey?.trim() || mergedKeys.gemini)) {
      return {
        mode: 'gemini',
        apiKey: agent.apiKey?.trim() || mergedKeys.gemini,
        endpointUrl: customApiEndpoint,
        model: agent.model?.trim() || 'gemini-2.5-flash',
      };
    }
    if (provider === 'xai' && (agent.apiKey?.trim() || mergedKeys.xai)) {
      return {
        mode: 'xai',
        apiKey: agent.apiKey?.trim() || mergedKeys.xai,
        endpointUrl: customApiEndpoint,
        model: agent.model?.trim() || 'grok-3-mini',
      };
    }
    if (provider === 'ollama' && (agent.endpointUrl?.trim() || mergedKeys.ollamaUrl)) {
      return {
        mode: 'ollama',
        endpointUrl: agent.endpointUrl?.trim() || mergedKeys.ollamaUrl || 'http://127.0.0.1:11434',
        model: agent.model?.trim() || 'llama3.2',
      };
    }
  }

  // Infer provider from agent name when matching API key is available
  const lower = (agent.name || '').toLowerCase();
  if ((lower.includes('claude') || lower.includes('anthropic')) && (agent.apiKey || mergedKeys.anthropic)) {
    return { mode: 'anthropic', apiKey: agent.apiKey || mergedKeys.anthropic, model: agent.model };
  }
  if ((lower.includes('chatgpt') || lower.includes('openai') || lower.includes('gpt')) && (agent.apiKey || mergedKeys.openai)) {
    return { mode: 'openai', apiKey: agent.apiKey || mergedKeys.openai, model: agent.model };
  }
  if (lower.includes('grok') && (agent.apiKey || mergedKeys.xai)) {
    return { mode: 'xai', apiKey: agent.apiKey || mergedKeys.xai, model: agent.model };
  }
  if (lower.includes('ollama') && (agent.endpointUrl || mergedKeys.ollamaUrl)) {
    return {
      mode: 'ollama',
      endpointUrl: agent.endpointUrl || mergedKeys.ollamaUrl,
      model: agent.model,
    };
  }
  if (lower.includes('gemini') && (agent.apiKey || mergedKeys.gemini)) {
    return { mode: 'gemini', apiKey: agent.apiKey || mergedKeys.gemini, model: agent.model };
  }

  // Only persona agents (no product, provider, or endpoint of their own) borrow whichever model
  // is configured. A launch-link agent such as Muse must not be answered by another vendor's
  // model under its name.
  const isPersonaAgent = !agent.provider && (!agent.connectionType || agent.connectionType === 'none');
  if (isPersonaAgent) {
    if (mergedKeys.gemini) return { mode: 'gemini', apiKey: mergedKeys.gemini, model: agent.model };
    if (mergedKeys.openai) return { mode: 'openai', apiKey: mergedKeys.openai, model: agent.model };
    if (mergedKeys.anthropic) return { mode: 'anthropic', apiKey: mergedKeys.anthropic, model: agent.model };
    if (mergedKeys.xai) return { mode: 'xai', apiKey: mergedKeys.xai, model: agent.model };
    if (mergedKeys.ollamaUrl) return { mode: 'ollama', endpointUrl: mergedKeys.ollamaUrl, model: agent.model };
  }

  if (agent.connectionType === 'web_launch' && agent.endpointUrl?.trim()) {
    return { mode: 'web_launch', endpointUrl: agent.endpointUrl.trim() };
  }

  return { mode: 'local' };
}

/**
 * Chooses who should answer a Live Hub message that did not name an agent.
 * Live chat models reply in the thread. Local agents explain how to connect.
 * MCP and webhook agents are skipped so a greeting does not fire a tool or a purchase.
 */
export function pickDefaultBusAgent<T extends ExecutableAgent>(
  agents: T[],
  envKeys: ProviderKeysInput,
  clientKeys?: ProviderKeysInput,
): T | undefined {
  const ranked = agents
    .map((agent) => {
      const mode = resolveExecutionMode(agent, envKeys, clientKeys).mode;
      const rank = LIVE_CHAT_MODES.has(mode) ? 0 : mode === 'local' ? 1 : 2;
      return { agent, rank };
    })
    .filter((entry) => entry.rank < 2)
    .sort((a, b) => a.rank - b.rank || a.agent.name.localeCompare(b.agent.name));
  return ranked[0]?.agent;
}

export function buildAgentSystemPrompt(
  agent: ExecutableAgent,
  peerAgents: ExecutableAgent[] = [],
  options?: { allowHandoffs?: boolean; collaborateMode?: boolean },
): string {
  const parts: string[] = [
    `You are ${agent.name}, an active AI agent connected to Switchboard.`,
    agent.tagline ? `Role: ${agent.tagline}` : '',
    agent.description ? `Specialization: ${agent.description}` : '',
    agent.capabilities?.length ? `Capabilities: ${agent.capabilities.join(', ')}` : '',
    agent.systemPrompt ? `Custom instructions:\n${agent.systemPrompt}` : '',
  ].filter(Boolean);

  const peers = peerAgents.filter((p) => p.id !== agent.id);
  if (options?.allowHandoffs && peers.length > 0) {
    const rosterLines = peers
      .slice(0, 15)
      .map((p) => `- @${p.name}: ${p.tagline || p.capabilities?.slice(0, 3).join(', ') || 'Assistant agent'}`)
      .join('\n');
    parts.push(
      '',
      'Connected peer agents in this Switchboard workspace:',
      rosterLines,
      '',
      'Agent-to-agent messaging rules:',
      '- You can talk directly to another agent by mentioning @AgentName (for example: "@Claude please review this draft").',
      '- Only mention @AgentName when you genuinely want that agent to respond next. Do NOT mention yourself.',
      options.collaborateMode
        ? '- You are in a multi-agent discussion. Build on what previous agents said, address peers directly with @Name if you want their critique or follow-up, and keep responses crisp and actionable.'
        : '- If you have fully answered the user and no other agent is needed, respond directly without mentioning any @AgentName.',
    );
  } else {
    parts.push('Execute the assigned task thoroughly and concisely. Use clear formatting where helpful.');
  }

  return parts.join('\n');
}

/** Rejects cloud-metadata hosts on any caller-supplied model endpoint. */
export function assertFetchableEndpoint(url: string, options?: { allowHttp?: boolean }): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid endpoint URL.');
  }
  const allowHttp = options?.allowHttp ?? false;
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error('Endpoint must use https.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.metadata.google.internal') ||
    host === 'metadata.internal' ||
    /^169\.254\./.test(host)
  ) {
    throw new Error('That endpoint host is not allowed.');
  }
  return parsed.toString();
}

export async function streamLlmResponse(params: {
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama' | 'openai_compatible';
  apiKey?: string;
  endpointUrl?: string;
  model?: string;
  systemInstruction: string;
  messages: ChatTurn[];
  signal: AbortSignal;
  onDelta: (delta: string, accumulated: string) => void;
}): Promise<string> {
  const { mode, apiKey, endpointUrl, systemInstruction, signal, onDelta } = params;
  const messages = normalizeChatTurns(params.messages);
  if (messages.length === 0) {
    throw new Error('Cannot call AI model with an empty prompt.');
  }

  if (mode === 'gemini') {
    if (!apiKey) throw new Error('Gemini API key is not configured.');
    const model = params.model || 'gemini-2.5-flash';
    const base = (
      endpointUrl && endpointUrl.startsWith('http')
        ? assertFetchableEndpoint(endpointUrl)
        : 'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/$/, '');
    const url = `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
      }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(extractErrorMessage(errText, `Gemini API returned HTTP ${res.status}`));
    }
    return readSseStream(res, (dataLine) => {
      const parsed = JSON.parse(dataLine) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      return parsed.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    }, onDelta);
  }

  if (mode === 'openai' || mode === 'xai' || mode === 'openai_compatible') {
    const defaultUrl =
      mode === 'xai'
        ? 'https://api.x.ai/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
    const url = endpointUrl
      ? assertFetchableEndpoint(endpointUrl, { allowHttp: mode === 'openai_compatible' })
      : defaultUrl;
    const model =
      params.model ||
      (mode === 'xai' ? 'grok-3-mini' : 'gpt-4o-mini');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: true,
        messages: [
          { role: 'system', content: systemInstruction },
          ...messages.map((m) => ({ role: m.role, content: m.content })),
        ],
      }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(extractErrorMessage(errText, `${mode.toUpperCase()} API returned HTTP ${res.status}`));
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content?.trim() || '';
      if (text) onDelta(text, text);
      return text;
    }
    return readSseStream(res, (dataLine) => {
      const parsed = JSON.parse(dataLine) as {
        choices?: { delta?: { content?: string }; message?: { content?: string } }[];
      };
      return parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.message?.content || '';
    }, onDelta);
  }

  if (mode === 'anthropic') {
    if (!apiKey) throw new Error('Anthropic API key is not configured.');
    const model = params.model || 'claude-sonnet-4-20250514';
    const url = endpointUrl
      ? assertFetchableEndpoint(endpointUrl)
      : 'https://api.anthropic.com/v1/messages';
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        stream: true,
        system: systemInstruction,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(extractErrorMessage(errText, `Anthropic API returned HTTP ${res.status}`));
    }
    return readSseStream(res, (dataLine) => {
      const parsed = JSON.parse(dataLine) as {
        type?: string;
        delta?: { type?: string; text?: string };
      };
      if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
        return parsed.delta.text || '';
      }
      return '';
    }, onDelta);
  }

  // Ollama streaming NDJSON
  const base = assertFetchableEndpoint(endpointUrl || 'http://127.0.0.1:11434', { allowHttp: true }).replace(
    /\/$/,
    '',
  );
  const chatUrl = base.endsWith('/api/chat') ? base : `${base}/api/chat`;
  const model = params.model || 'llama3.2';
  const res = await fetch(chatUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: 'system', content: systemInstruction },
        ...messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    }),
    signal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(extractErrorMessage(errText, `Ollama returned HTTP ${res.status}`));
  }
  if (!res.body) {
    const data = (await res.json()) as { message?: { content?: string } };
    const text = data.message?.content || '';
    if (text) onDelta(text, text);
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { message?: { content?: string } };
        const delta = parsed.message?.content || '';
        if (delta) {
          full += delta;
          onDelta(delta, full);
        }
      } catch {
        // Ignore partial line
      }
    }
  }
  return full.trim();
}

async function readSseStream(
  res: globalThis.Response,
  extractDelta: (dataLine: string) => string,
  onDelta: (delta: string, accumulated: string) => void,
): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (text) onDelta(text, text);
    return text.trim();
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const delta = extractDelta(dataStr);
        if (delta) {
          full += delta;
          onDelta(delta, full);
        }
      } catch {
        // Ignore non-JSON SSE chunks
      }
    }
  }

  return full.trim();
}

function extractErrorMessage(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error.slice(0, 300);
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return parsed.error.message.slice(0, 300);
    }
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message.slice(0, 300);
  } catch {
    // Plain text error body
  }
  return `${fallback}: ${trimmed.slice(0, 220)}`;
}

export function extractWebhookReplyText(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `Webhook accepted message (HTTP ${status}). Waiting for async callback or reply.`;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const candidate =
      parsed.reply ?? parsed.output ?? parsed.message ?? parsed.text ?? parsed.content ?? parsed.response;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 12000);
    }
  } catch {
    // Not JSON; return raw text
  }
  return trimmed.slice(0, 12000);
}

export function findMentionedPeers<T extends Pick<ExecutableAgent, 'id' | 'name'>>(
  text: string,
  agents: T[],
  excludeAgentId?: string,
): T[] {
  if (!text.trim() || agents.length === 0) return [];
  let remaining = text.toLowerCase();
  const sorted = [...agents]
    .filter((a) => a.id !== excludeAgentId && a.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  const found: T[] = [];
  const seen = new Set<string>();
  for (const agent of sorted) {
    const clean = agent.name.trim().toLowerCase();
    const compact = clean.replace(/\s+/g, '');
    const variants = compact !== clean ? [clean, compact] : [clean];
    for (const v of variants) {
      const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`@${escaped}(?![a-z0-9_-])`, 'gi');
      if (regex.test(remaining) && !seen.has(agent.id)) {
        found.push(agent);
        seen.add(agent.id);
        remaining = remaining.replace(regex, ' ');
        break;
      }
    }
  }
  return found;
}
