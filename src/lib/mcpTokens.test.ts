import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearAllMcpTokens,
  clearMcpToken,
  hasMcpToken,
  mcpTokenKey,
  readMcpToken,
  resetMcpTokenCache,
  saveMcpToken,
} from './mcpTokens';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function withMockSessionStorage(storage: Storage, fn: () => void) {
  const original = globalThis.sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  try {
    fn();
  } finally {
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: original,
      configurable: true,
      writable: true,
    });
  }
}

test('isolates MCP tokens across different Firebase users on the same endpoint', () => {
  const storage = createMemoryStorage();
  withMockSessionStorage(storage, () => {
    const keyA = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-a');
    const keyB = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-b');

    assert.notEqual(keyA, keyB);
    saveMcpToken(keyA, 'canary-user-a-token');

    assert.equal(hasMcpToken(keyA), true);
    assert.equal(readMcpToken(keyA), 'canary-user-a-token');

    assert.equal(hasMcpToken(keyB), false);
    assert.equal(readMcpToken(keyB), null);
    assert.equal(storage.getItem('switchboard.mcpTokens'), null);
    assert.ok(storage.getItem('switchboard.mcpTokens.v1.uid-user-a'));
  });
});

test('supports single-user save, update, and clear without leaving empty storage entries', () => {
  const storage = createMemoryStorage();
  withMockSessionStorage(storage, () => {
    const key = mcpTokenKey('  Fo ', ' https://mcp.api.wajo.ai/fo ', 'uid-user-a');
    saveMcpToken(key, '  token-1  ');
    assert.equal(readMcpToken(key), 'token-1');

    saveMcpToken(key, 'token-2');
    assert.equal(readMcpToken(key), 'token-2');

    clearMcpToken(key);
    assert.equal(hasMcpToken(key), false);
    assert.equal(readMcpToken(key), null);
    assert.equal(storage.getItem('switchboard.mcpTokens.v1.uid-user-a'), null);
  });
});

test('rejects blank uid and unscoped keys', () => {
  const storage = createMemoryStorage();
  withMockSessionStorage(storage, () => {
    assert.equal(mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', '   '), '');

    const unscoped = 'fo|https://mcp.api.wajo.ai/fo';
    saveMcpToken(unscoped, 'should-not-save');
    assert.equal(hasMcpToken(unscoped), false);
    assert.equal(readMcpToken(unscoped), null);
    assert.equal(storage.length, 0);
  });
});

test('clearAllMcpTokens removes all scoped user keys and legacy unscoped key while preserving unrelated keys', () => {
  const storage = createMemoryStorage();
  withMockSessionStorage(storage, () => {
    storage.setItem(
      'switchboard.mcpTokens',
      JSON.stringify({ 'fo|https://mcp.api.wajo.ai/fo': 'legacy-token' }),
    );
    storage.setItem('unrelated.key', 'keep-me');

    const keyA = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-a');
    const keyB = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-b');
    saveMcpToken(keyA, 'token-a');
    saveMcpToken(keyB, 'token-b');

    clearAllMcpTokens();

    assert.equal(storage.getItem('switchboard.mcpTokens'), null);
    assert.equal(readMcpToken(keyA), null);
    assert.equal(readMcpToken(keyB), null);
    assert.equal(storage.getItem('switchboard.mcpTokens.v1.uid-user-a'), null);
    assert.equal(storage.getItem('switchboard.mcpTokens.v1.uid-user-b'), null);
    assert.equal(storage.getItem('unrelated.key'), 'keep-me');
  });
});

test('does not throw when sessionStorage is restricted', () => {
  const throwingStorage = {
    get length(): number {
      throw new Error('SecurityError');
    },
    clear() {
      throw new Error('SecurityError');
    },
    getItem() {
      throw new Error('SecurityError');
    },
    key() {
      throw new Error('SecurityError');
    },
    removeItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('SecurityError');
    },
  } as unknown as Storage;

  withMockSessionStorage(throwingStorage, () => {
    const key = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-a');
    assert.doesNotThrow(() => saveMcpToken(key, 'secret'));
    assert.equal(hasMcpToken(key), false);
    assert.equal(readMcpToken(key), null);
    assert.doesNotThrow(() => clearMcpToken(key));
    assert.doesNotThrow(() => clearAllMcpTokens());
  });
});

test('hydrates lazily once per user storage key and serves subsequent reads from memory', () => {
  const map = new Map<string, string>();
  let getItemCalls = 0;
  let setItemCalls = 0;
  let removeItemCalls = 0;
  const key = mcpTokenKey('Fo', 'https://mcp.api.wajo.ai/fo', 'uid-user-a');
  const storageKey = 'switchboard.mcpTokens.v1.uid-user-a';
  map.set(storageKey, JSON.stringify({ 'fo|https://mcp.api.wajo.ai/fo': 'initial-secret' }));

  const instrumentedStorage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      getItemCalls += 1;
      return map.has(k) ? map.get(k)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(k: string) {
      removeItemCalls += 1;
      map.delete(k);
    },
    setItem(k: string, value: string) {
      setItemCalls += 1;
      map.set(k, String(value));
    },
  };

  withMockSessionStorage(instrumentedStorage, () => {
    resetMcpTokenCache();
    assert.equal(hasMcpToken(key), true);
    assert.equal(readMcpToken(key), 'initial-secret');
    assert.equal(hasMcpToken(key), true);
    assert.equal(getItemCalls, 1);

    saveMcpToken(key, '  updated-secret  ');
    assert.equal(readMcpToken(key), 'updated-secret');
    assert.equal(hasMcpToken(key), true);
    assert.equal(getItemCalls, 1);
    assert.equal(setItemCalls, 1);
    assert.equal(
      JSON.parse(map.get(storageKey) || '{}')['fo|https://mcp.api.wajo.ai/fo'],
      'updated-secret',
    );

    clearMcpToken(key);
    assert.equal(hasMcpToken(key), false);
    assert.equal(readMcpToken(key), null);
    assert.equal(getItemCalls, 1);
    assert.equal(removeItemCalls, 1);
    assert.equal(map.has(storageKey), false);
  });
});
