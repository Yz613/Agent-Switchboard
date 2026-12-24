const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '0.0.0.0',
  '::',
  '::1',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
  '100.100.100.200',
]);

const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa', '.localdomain'];

export function isBlockedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (isPrivateOrReservedIpv4(host)) return true;
  if (isPrivateOrReservedIpv6(host)) return true;
  if (isNonStandardNumericHost(host)) return true;
  return false;
}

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

  if (isBlockedHost(parsed.hostname)) {
    return {
      ok: false,
      error: 'Private network and localhost targets are not reachable from Switchboard.',
    };
  }

  return { ok: true, url: parsed };
}

function isPrivateOrReservedIpv4(host: string): boolean {
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const parts = ipv4.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  return isPrivateIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Carrier-grade NAT (RFC 6598) & Alibaba metadata
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved (includes 255.255.255.255)
  void d;
  return false;
}

function isPrivateOrReservedIpv6(host: string): boolean {
  if (!host.includes(':')) return false;
  const zoneFree = host.split('%')[0];

  // Expand IPv4-embedded IPv6 tail if present (e.g. ::ffff:127.0.0.1)
  let normalized = zoneFree;
  const embeddedV4 = normalized.match(/:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (embeddedV4) {
    const octets = embeddedV4.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = normalized.slice(0, embeddedV4.index) + `:${hi}:${lo}`;
  }

  const groups = expandIpv6(normalized);
  if (!groups) return true; // Malformed IPv6 is treated as unsafe

  const allZero = groups.every((g) => g === 0);
  if (allZero) return true; // :: unspecified

  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true; // ::1

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  const isV4Compat = groups.slice(0, 6).every((g) => g === 0) && (groups[6] !== 0 || groups[7] > 1);
  if (isV4Mapped || isV4Compat) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    if (isPrivateIpv4Octets(a, b, c, d)) return true;
  }

  // Unique local addresses (fc00::/7 -> fc00..fdff)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local (fe80::/10 -> fe80..febf) and deprecated site-local (fec0::/10)
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((groups[0] & 0xff00) === 0xff00) return true;
  // 6to4 (2002::/16) embedding private IPv4
  if (groups[0] === 0x2002) {
    const a = (groups[1] >> 8) & 0xff;
    const b = groups[1] & 0xff;
    const c = (groups[2] >> 8) & 0xff;
    const d = groups[2] & 0xff;
    if (isPrivateIpv4Octets(a, b, c, d)) return true;
  }
  // Documentation range (2001:db8::/32)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;

  return false;
}

function expandIpv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;

  const fillCount = halves.length === 2 ? 8 - left.length - right.length : 0;
  const raw = [...left, ...Array<string>(fillCount).fill('0'), ...right];
  if (raw.length !== 8) return null;

  const parsed: number[] = [];
  for (const part of raw) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    parsed.push(parseInt(part, 16));
  }
  return parsed;
}

function isNonStandardNumericHost(host: string): boolean {
  // Single integer (e.g. 2130706433) or hex/octal dotted forms
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) return true;
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(0x[0-9a-f]+|\d+)$/.test(p))) {
    // Standard 4-part decimal IPv4 is already checked by isPrivateOrReservedIpv4; block shorthand/octal/hex
    if (parts.length < 4) return true;
    if (parts.some((p) => p.startsWith('0x') || (p.length > 1 && p.startsWith('0')))) return true;
  }
  return false;
}

export async function readBoundedText(response: Response, maxBytes = 512 * 1024): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let result = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        const remaining = Math.max(0, maxBytes - totalBytes);
        if (remaining > 0) {
          result += decoder.decode(value.subarray(0, remaining), { stream: false });
        }
        await reader.cancel().catch(() => {});
        break;
      }
      totalBytes += value.byteLength;
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return result;
}

export function redactSecrets(message: string, secret?: string): string {
  let out = message;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[token]');
  }
  return out
    .replace(/Bearer\s+\S+/gi, 'Bearer [token]')
    .replace(/(api[_-]?key|token|secret|password)\s*[=:]\s*[^\s&"',;]+/gi, '$1=[redacted]')
    .slice(0, 400);
}
