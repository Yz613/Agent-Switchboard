const LEGACY_TOKEN_KEY = 'switchboard.mcpTokens';
const TOKEN_KEY_PREFIX = 'switchboard.mcpTokens.v1.';

let cachedStorage: Storage | null = null;
const cacheByStorageKey = new Map<string, Record<string, string>>();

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

function getStorage(): Storage | null {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return null;
    if (cachedStorage !== storage) {
      cachedStorage = storage;
      cacheByStorageKey.clear();
    }
    return storage;
  } catch {
    return null;
  }
}

function getCachedMap(storage: Storage, storageKey: string): Record<string, string> {
  const existing = cacheByStorageKey.get(storageKey);
  if (existing) return existing;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) {
      const empty: Record<string, string> = {};
      cacheByStorageKey.set(storageKey, empty);
      return empty;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const empty: Record<string, string> = {};
      cacheByStorageKey.set(storageKey, empty);
      return empty;
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    cacheByStorageKey.set(storageKey, out);
    return out;
  } catch {
    return {};
  }
}

export function hasMcpToken(key: string): boolean {
  const scoped = parseScopedKey(key);
  if (!scoped) return false;
  const storage = getStorage();
  if (!storage) return false;
  return Boolean(getCachedMap(storage, scoped.storageKey)[scoped.entryKey]);
}

export function readMcpToken(key: string): string | null {
  const scoped = parseScopedKey(key);
  if (!scoped) return null;
  const storage = getStorage();
  if (!storage) return null;
  return getCachedMap(storage, scoped.storageKey)[scoped.entryKey] ?? null;
}

export function saveMcpToken(key: string, token: string): void {
  const scoped = parseScopedKey(key);
  const trimmed = token.trim();
  if (!scoped || !trimmed) return;
  try {
    const storage = getStorage();
    if (!storage) return;
    const next = { ...getCachedMap(storage, scoped.storageKey), [scoped.entryKey]: trimmed };
    storage.setItem(scoped.storageKey, JSON.stringify(next));
    cacheByStorageKey.set(scoped.storageKey, next);
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function clearMcpToken(key: string): void {
  const scoped = parseScopedKey(key);
  if (!scoped) return;
  try {
    const storage = getStorage();
    if (!storage) return;
    const next = { ...getCachedMap(storage, scoped.storageKey) };
    delete next[scoped.entryKey];
    if (Object.keys(next).length === 0) {
      storage.removeItem(scoped.storageKey);
      cacheByStorageKey.set(scoped.storageKey, {});
    } else {
      storage.setItem(scoped.storageKey, JSON.stringify(next));
      cacheByStorageKey.set(scoped.storageKey, next);
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function clearAllMcpTokens(): void {
  cacheByStorageKey.clear();
  try {
    const storage = getStorage();
    if (!storage) return;
    const keysToRemove = new Set<string>([LEGACY_TOKEN_KEY]);
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && (key === LEGACY_TOKEN_KEY || key.startsWith(TOKEN_KEY_PREFIX))) {
        keysToRemove.add(key);
      }
    }
    for (const key of keysToRemove) {
      storage.removeItem(key);
    }
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export function resetMcpTokenCache(): void {
  cachedStorage = null;
  cacheByStorageKey.clear();
}
