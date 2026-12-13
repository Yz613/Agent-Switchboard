const LEGACY_TOKEN_KEY = 'switchboard.mcpTokens';
const TOKEN_KEY_PREFIX = 'switchboard.mcpTokens.v1.';

export function mcpTokenKey(agentName: string, endpointUrl: string, uid: string): string {
  const cleanUid = uid.trim();
  if (!cleanUid) return '';
  return `${encodeURIComponent(cleanUid)}|${agentName.trim().toLowerCase()}|${endpointUrl.trim()}`;
}

function parseScopedKey(key: string): { storageKey: string; entryKey: string } | null {
  const firstSep = key.indexOf('|');
  if (firstSep <= 0) return null;
  const uidPart = key.slice(0, firstSep);
  const entryKey = key.slice(firstSep + 1);
  if (!entryKey.includes('|')) return null;
  return {
    storageKey: `${TOKEN_KEY_PREFIX}${uidPart}`,
    entryKey,
  };
}

function readMap(storageKey: string): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(storageKey);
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
  const scoped = parseScopedKey(key);
  if (!scoped) return false;
  return Boolean(readMap(scoped.storageKey)[scoped.entryKey]);
}

export function readMcpToken(key: string): string | null {
  const scoped = parseScopedKey(key);
  if (!scoped) return null;
  return readMap(scoped.storageKey)[scoped.entryKey] ?? null;
}

export function saveMcpToken(key: string, token: string): void {
  const scoped = parseScopedKey(key);
  const trimmed = token.trim();
  if (!scoped || !trimmed) return;
  try {
    const next = readMap(scoped.storageKey);
    next[scoped.entryKey] = trimmed;
    sessionStorage.setItem(scoped.storageKey, JSON.stringify(next));
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function clearMcpToken(key: string): void {
  const scoped = parseScopedKey(key);
  if (!scoped) return;
  try {
    const next = readMap(scoped.storageKey);
    delete next[scoped.entryKey];
    if (Object.keys(next).length === 0) {
      sessionStorage.removeItem(scoped.storageKey);
    } else {
      sessionStorage.setItem(scoped.storageKey, JSON.stringify(next));
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function clearAllMcpTokens(): void {
  try {
    const keysToRemove = new Set<string>([LEGACY_TOKEN_KEY]);
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key && (key === LEGACY_TOKEN_KEY || key.startsWith(TOKEN_KEY_PREFIX))) {
        keysToRemove.add(key);
      }
    }
    for (const key of keysToRemove) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}
