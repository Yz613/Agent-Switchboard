export function parsePublicHttpsUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value || value.length > 500) {
    return { ok: false, error: 'A public https URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'That URL is not valid.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only public https endpoints can be called from Switchboard.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Put credentials in the token field, not in the URL.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const blocked =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    isPrivateIp(host);

  if (blocked) {
    return {
      ok: false,
      error: 'Private network and localhost targets are not reachable from Switchboard.',
    };
  }

  return { ok: true, url: parsed };
}

function isPrivateIp(host: string): boolean {
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const parts = ipv4.slice(1).map((part) => Number(part));
  if (parts.some((part) => part > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function redactSecrets(message: string, secret?: string, maxLength = 400): string {
  let out = message;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[token]');
  }
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, maxLength);
}
