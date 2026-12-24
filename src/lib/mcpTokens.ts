const TOKEN_KEY_PREFIX = 'switchboard.mcpTokens.v2.';
const LEGACY_TOKEN_KEY = 'switchboard.mcpTokens';

let activeScopeUid = 'anonymous';

export function setMcpTokenScope(uid: string | null): void {
  activeScopeUid = uid && uid.trim() ? uid.trim() : 'anonymous';
  // Clean up legacy unscoped storage so tokens never bleed across accounts
  try {
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Ignore storage access errors in SSR/private contexts
  }
}

export function mcpTokenKey(agentName: string, endpointUrl: string): string {
  return `${agentName.trim().toLowerCase()}|${endpointUrl.trim()}`;
}

function storageKey(uid?: string | null): string {
  const scope = uid && uid.trim() ? uid.trim() : activeScopeUid;
  return `${TOKEN_KEY_PREFIX}${scope}`;
}

function readMap(uid?: string | null): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(storageKey(uid));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function hasMcpToken(key: string, uid?: string | null): boolean {
  return Boolean(readMap(uid)[key]);
}

export function readMcpToken(key: string, uid?: string | null): string | null {
  return readMap(uid)[key] ?? null;
}

export function saveMcpToken(key: string, token: string, uid?: string | null): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  try {
    const next = readMap(uid);
    next[key] = trimmed;
    sessionStorage.setItem(storageKey(uid), JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearMcpToken(key: string, uid?: string | null): void {
  try {
    const next = readMap(uid);
    delete next[key];
    sessionStorage.setItem(storageKey(uid), JSON.stringify(next));
  } catch {
    // Ignore storage access errors
  }
}

export function clearAllMcpTokens(uid?: string | null): void {
  try {
    sessionStorage.removeItem(storageKey(uid));
    sessionStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {
    // Ignore storage access errors
  }
}
