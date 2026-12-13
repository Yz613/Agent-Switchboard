const TOKEN_KEY = 'switchboard.mcpTokens';

export function mcpTokenKey(agentName: string, endpointUrl: string): string {
  return `${agentName.trim().toLowerCase()}|${endpointUrl.trim()}`;
}

let cachedRaw: string | null | undefined = undefined;
let cachedMap: Record<string, string> = {};

function readMap(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
    if (raw === cachedRaw) return cachedMap;
    if (!raw) {
      cachedRaw = raw;
      cachedMap = {};
      return cachedMap;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      cachedRaw = raw;
      cachedMap = {};
      return cachedMap;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    cachedRaw = raw;
    cachedMap = out;
    return cachedMap;
  } catch {
    cachedRaw = undefined;
    cachedMap = {};
    return {};
  }
}

export function hasMcpToken(key: string): boolean {
  return Boolean(readMap()[key]);
}

export function readMcpToken(key: string): string | null {
  return readMap()[key] ?? null;
}

export function saveMcpToken(key: string, token: string): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  const next = { ...readMap(), [key]: trimmed };
  const serialized = JSON.stringify(next);
  sessionStorage.setItem(TOKEN_KEY, serialized);
  cachedRaw = serialized;
  cachedMap = next;
}

export function clearMcpToken(key: string): void {
  const next = { ...readMap() };
  delete next[key];
  const serialized = JSON.stringify(next);
  sessionStorage.setItem(TOKEN_KEY, serialized);
  cachedRaw = serialized;
  cachedMap = next;
}
