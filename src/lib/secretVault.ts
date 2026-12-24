import { fromBase64Url, toBase64Url } from './backendCore.ts';

export interface EncryptedSecret {
  ciphertextB64: string;
  ivB64: string;
  maskedHint: string;
}

export function maskSecret(plaintext: string): string {
  const clean = plaintext.trim();
  if (clean.length < 10) return '••••••••';
  return `••••${clean.slice(-4)}`;
}

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`switchboard-vault-v1:${masterSecret}`),
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(
  plaintext: string,
  masterSecret: string,
): Promise<EncryptedSecret> {
  const clean = plaintext.trim();
  if (!clean) {
    throw new Error('Secret value cannot be empty.');
  }
  if (!masterSecret.trim()) {
    throw new Error('Vault encryption key is not configured.');
  }
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const key = await deriveAesKey(masterSecret.trim());
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(clean),
  );
  return {
    ciphertextB64: toBase64Url(new Uint8Array(encrypted)),
    ivB64: toBase64Url(iv),
    maskedHint: maskSecret(clean),
  };
}

export async function decryptSecret(
  ciphertextB64: string,
  ivB64: string,
  masterSecret: string,
): Promise<string> {
  if (!masterSecret.trim()) {
    throw new Error('Vault encryption key is not configured.');
  }
  const key = await deriveAesKey(masterSecret.trim());
  const iv = fromBase64Url(ivB64);
  const ciphertext = fromBase64Url(ciphertextB64);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    ciphertext.buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(decrypted);
}
