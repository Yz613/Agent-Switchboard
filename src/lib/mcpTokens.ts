const TOKEN_KEY = 'switchboard.mcpTokens';

export function mcpTokenKey(agentName: string, endpointUrl: string): string {
  return `${agentName.trim().toLowerCase()}|${endpointUrl.trim()}`;
}

function readMap(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY);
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

export function hasMcpToken(key: string): boolean {
  return Boolean(readMap()[key]);
}

export function readMcpToken(key: string): string | null {
  return readMap()[key] ?? null;
}

export function saveMcpToken(key: string, token: string): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  const next = readMap();
  next[key] = trimmed;
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify(next));
}

export function clearMcpToken(key: string): void {
  const next = readMap();
  delete next[key];
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify(next));
}
