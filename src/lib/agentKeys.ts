import type { AgentApiProvider } from '../types';

const PROVIDER_KEYS_PREFIX = 'switchboard.providerKeys.v1.';
const AGENT_KEYS_PREFIX = 'switchboard.agentKeys.v1.';

export interface ClientProviderKeys {
  gemini?: string;
  openai?: string;
  anthropic?: string;
  xai?: string;
  ollamaUrl?: string;
}

function safeReadJson(key: string): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function safeWriteJson(key: string, data: Record<string, string>): void {
  try {
    if (Object.keys(data).length === 0) {
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(data));
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function readProviderKeys(uid: string): ClientProviderKeys {
  if (!uid.trim()) return {};
  const map = safeReadJson(`${PROVIDER_KEYS_PREFIX}${encodeURIComponent(uid)}`);
  return {
    gemini: map.gemini || undefined,
    openai: map.openai || undefined,
    anthropic: map.anthropic || undefined,
    xai: map.xai || undefined,
    ollamaUrl: map.ollamaUrl || undefined,
  };
}

export function saveProviderKey(
  uid: string,
  provider: keyof ClientProviderKeys,
  value: string,
): void {
  if (!uid.trim()) return;
  const key = `${PROVIDER_KEYS_PREFIX}${encodeURIComponent(uid)}`;
  const next = safeReadJson(key);
  const trimmed = value.trim();
  if (trimmed) {
    next[provider] = trimmed;
  } else {
    delete next[provider];
  }
  safeWriteJson(key, next);
}

export function readAgentApiKey(uid: string, agentId: string): string | undefined {
  if (!uid.trim() || !agentId.trim()) return undefined;
  const map = safeReadJson(`${AGENT_KEYS_PREFIX}${encodeURIComponent(uid)}`);
  return map[agentId] || undefined;
}

export function saveAgentApiKey(uid: string, agentId: string, apiKey: string): void {
  if (!uid.trim() || !agentId.trim()) return;
  const key = `${AGENT_KEYS_PREFIX}${encodeURIComponent(uid)}`;
  const next = safeReadJson(key);
  const trimmed = apiKey.trim();
  if (trimmed) {
    next[agentId] = trimmed;
  } else {
    delete next[agentId];
  }
  safeWriteJson(key, next);
}

export function hasAgentApiKey(uid: string, agentId: string): boolean {
  return Boolean(readAgentApiKey(uid, agentId));
}

export function resolveApiKeyForAgent(
  uid: string,
  agentId: string,
  provider?: AgentApiProvider,
): string | undefined {
  const direct = readAgentApiKey(uid, agentId);
  if (direct) return direct;
  const providerKeys = readProviderKeys(uid);
  if (provider === 'openai') return providerKeys.openai;
  if (provider === 'anthropic') return providerKeys.anthropic;
  if (provider === 'gemini') return providerKeys.gemini;
  if (provider === 'xai') return providerKeys.xai;
  return undefined;
}

export function clearAllAgentKeys(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k && (k.startsWith(PROVIDER_KEYS_PREFIX) || k.startsWith(AGENT_KEYS_PREFIX))) {
        keys.push(k);
      }
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch {
    // Ignore storage errors
  }
}

export const DEFAULT_PROVIDER_MODELS: Record<AgentApiProvider, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
  xai: 'grok-3-mini',
  ollama: 'llama3.2',
  openai_compatible: 'gpt-4o-mini',
};

export const DEFAULT_PROVIDER_ENDPOINTS: Record<AgentApiProvider, string> = {
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  xai: 'https://api.x.ai/v1/chat/completions',
  ollama: 'http://127.0.0.1:11434/api/chat',
  openai_compatible: 'https://openrouter.ai/api/v1/chat/completions',
};
