const TOKEN_KEY = 'switchboard.mcpTokens';

let cachedMap: Record<string, string> | null = null;

export function mcpTokenKey(agentName: string, endpointUrl: string): string {
  return `${agentName.trim().toLowerCase()}|${endpointUrl.trim()}`;
}

function loadMapFromStorage(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function getCache(): Record<string, string> {
  if (cachedMap === null) {
    cachedMap = loadMapFromStorage();
  }
  return cachedMap;
}

function persistCache(map: Record<string, string>): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify(map));
  } catch {
    // Keep the in-memory cache usable even if sessionStorage is unavailable or full.
  }
}

export function hasMcpToken(key: string): boolean {
  return Boolean(getCache()[key]);
}

export function readMcpToken(key: string): string | null {
  return getCache()[key] ?? null;
}

export function saveMcpToken(key: string, token: string): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  const next = getCache();
  next[key] = trimmed;
  persistCache(next);
}

export function clearMcpToken(key: string): void {
  const next = getCache();
  delete next[key];
  persistCache(next);
}

export function resetMcpTokenCache(): void {
  cachedMap = null;
}
