export const PRIVATE_NETWORK_ERROR =
  'Private network and localhost targets are not reachable from Switchboard.';

export interface ParsePublicHttpsUrlOptions {
  maxLength?: number;
}

export function normalizeHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIndex = host.indexOf('%');
  if (zoneIndex !== -1) {
    host = host.slice(0, zoneIndex);
  }
  host = host.replace(/\.+$/, '');
  return host;
}

export function parseIpv4(ip: string): [number, number, number, number] | null {
  const match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

export function parseIpv6(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  const zoneIndex = ip.indexOf('%');
  if (zoneIndex !== -1) {
    ip = ip.slice(0, zoneIndex);
  }
  if (!ip.includes(':')) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes('.')) {
        // Embedded IPv4 is only valid as the final token
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4(token);
        if (!ipv4) return null;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]);
    const right = parseSegmentList(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const groups = parseSegmentList(ip);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

export function isIpLiteral(host: string): boolean {
  const normalized = normalizeHostname(host);
  return parseIpv4(normalized) !== null || parseIpv6(normalized) !== null;
}

function isPublicIpv4(parts: [number, number, number, number]): boolean {
  const [a, b, c] = parts;
  if (a === 0) return false; // 0.0.0.0/8 unspecified / "this" network
  if (a === 10) return false; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

function isPublicIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // IPv4-mapped IPv6 ::ffff:0:0/96: delegate to IPv4 public range check
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPublicIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }

  // Reject unique-local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8),
  // loopback/unspecified (::/96), NAT64, and any address outside globally
  // routable unicast 2000::/3.
  if ((g0 & 0xe000) !== 0x2000) return false;

  // Reject special-purpose non-global allocations within 2000::/3:
  if (g0 === 0x2001 && g1 === 0x0000) return false; // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false; // 2001:2::/48 benchmarking
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return false; // 2002::/16 6to4

  return true;
}

export function isPublicIp(rawIp: string): boolean {
  const normalized = normalizeHostname(rawIp);
  const ipv4 = parseIpv4(normalized);
  if (ipv4) return isPublicIpv4(ipv4);
  const ipv6 = parseIpv6(normalized);
  if (ipv6) return isPublicIpv6(ipv6);
  return false;
}

export function isNonPublicIp(ip: string): boolean {
  const normalized = normalizeHostname(ip);
  if (!isIpLiteral(normalized)) return false;
  return !isPublicIp(normalized);
}

export function parsePublicHttpsUrl(
  raw: string,
  options: ParsePublicHttpsUrlOptions = {},
): { ok: true; url: URL; normalizedHost: string } | { ok: false; error: string } {
  const maxLength = options.maxLength ?? 500;
  const value = raw.trim();
  if (!value || value.length > maxLength) {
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

  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    return { ok: false, error: 'That URL is not valid.' };
  }

  const blockedName =
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost');

  const blockedIp =
    (isIpLiteral(host) && !isPublicIp(host)) ||
    // Reject malformed bracketed/colon hostnames that did not parse as valid public IPv6
    (parsed.hostname.includes(':') && !isPublicIp(host));

  if (blockedName || blockedIp) {
    return {
      ok: false,
      error: PRIVATE_NETWORK_ERROR,
    };
  }

  return { ok: true, url: parsed, normalizedHost: host };
}

export function redactSecrets(message: string, secret?: string, maxLength = 400): string {
  let out = message;
  if (secret && secret.length > 0) {
    out = out.split(secret).join('[token]');
  }
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, maxLength);
}
