import { isIP } from 'node:net';

export const PRIVATE_NETWORK_ERROR =
  'Private network and localhost targets are not reachable from Switchboard.';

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

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  const blocked =
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    isNonPublicIp(host);

  if (blocked) {
    return {
      ok: false,
      error: PRIVATE_NETWORK_ERROR,
    };
  }

  return { ok: true, url: parsed };
}

export function isNonPublicIp(ip: string): boolean {
  const cleaned = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0];
  const family = isIP(cleaned);
  if (family === 4) {
    return isNonPublicIpv4(cleaned);
  }
  if (family === 6) {
    return isNonPublicIpv6(cleaned);
  }
  return false;
}

function isNonPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  return isNonPublicIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
}

function isNonPublicIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918 private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918 private)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast and 240.0.0.0/4+ reserved/broadcast
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  let normalized = ip;
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4Part = normalized.slice(lastColon + 1);
    const octets = ipv4Part.split('.').map((part) => Number(part));
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null;
    }
    const g1 = ((octets[0] << 8) | octets[1]).toString(16);
    const g2 = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${g1}:${g2}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
    if (groups.length !== 8) return null;
  }

  const parsed = groups.map((group) => parseInt(group, 16));
  if (parsed.some((value) => Number.isNaN(value) || value < 0 || value > 0xffff)) {
    return null;
  }
  return parsed;
}

function isNonPublicIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g) return true;

  // :: (unspecified), ::1 (loopback), and deprecated IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const a = (g[6] >> 8) & 0xff;
    const b = g[6] & 0xff;
    const c = (g[7] >> 8) & 0xff;
    const d = g[7] & 0xff;
    return isNonPublicIpv4Octets(a, b, c, d);
  }

  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const a = (g[6] >> 8) & 0xff;
    const b = g[6] & 0xff;
    const c = (g[7] >> 8) & 0xff;
    const d = g[7] & 0xff;
    return isNonPublicIpv4Octets(a, b, c, d);
  }

  // NAT64 local-use prefix 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;

  // Discard-only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // Unique-local fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // Deprecated site-local fec0::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function redactSecrets(message: string, secret?: string, maxLength = 400): string {
  let out = message;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[token]');
  }
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, maxLength);
}
