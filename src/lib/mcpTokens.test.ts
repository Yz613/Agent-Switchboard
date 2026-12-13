import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMcpToken, hasMcpToken, mcpTokenKey, readMcpToken, saveMcpToken } from './mcpTokens';

const TOKEN_KEY = 'switchboard.mcpTokens';

class MemoryStorage implements Storage {
  private store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

test('caches parsed token map on unchanged sessionStorage and invalidates on writes', () => {
  const originalStorage = globalThis.sessionStorage;
  const originalParse = JSON.parse;
  const storage = new MemoryStorage();
  let parseCount = 0;

  Object.defineProperty(globalThis, 'sessionStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });

  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCount += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;

  try {
    const keyA = mcpTokenKey('Fo', 'https://fo.example.com/mcp');
    const keyB = mcpTokenKey('Himalayas', 'https://himalayas.example.com/mcp');

    // Seed sessionStorage directly and verify repeated hasMcpToken calls only parse once
    storage.setItem(TOKEN_KEY, JSON.stringify({ [keyA]: 'secret-a' }));
    parseCount = 0;

    for (let i = 0; i < 100; i += 1) {
      assert.equal(hasMcpToken(keyA), true);
      assert.equal(hasMcpToken(keyB), false);
    }
    assert.equal(parseCount, 1);
    assert.equal(readMcpToken(keyA), 'secret-a');
    assert.equal(parseCount, 1);

    // saveMcpToken updates storage and cache without needing extra JSON.parse
    saveMcpToken(keyB, 'secret-b');
    assert.equal(hasMcpToken(keyB), true);
    assert.equal(readMcpToken(keyB), 'secret-b');
    assert.equal(parseCount, 1);

    // clearMcpToken updates storage and cache
    clearMcpToken(keyA);
    assert.equal(hasMcpToken(keyA), false);
    assert.equal(readMcpToken(keyA), null);
    assert.equal(hasMcpToken(keyB), true);
    assert.equal(parseCount, 1);

    // Direct sessionStorage.setItem invalidates the cache on next read
    storage.setItem(TOKEN_KEY, JSON.stringify({ [keyA]: 'external-token' }));
    assert.equal(hasMcpToken(keyA), true);
    assert.equal(readMcpToken(keyA), 'external-token');
    assert.equal(hasMcpToken(keyB), false);
    assert.equal(parseCount, 2);

    // Subsequent reads with the new external value hit cache again
    for (let i = 0; i < 20; i += 1) {
      assert.equal(hasMcpToken(keyA), true);
    }
    assert.equal(parseCount, 2);
  } finally {
    JSON.parse = originalParse;
    if (originalStorage === undefined) {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: originalStorage,
        configurable: true,
        writable: true,
      });
    }
  }
});
