import dns from 'node:dns/promises';
import { isIpLiteral, isPublicIp, parsePublicHttpsUrl } from './publicUrl.ts';

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<ResolvedAddress[]>;

export interface ValidateWebhookUrlOptions {
  maxLength?: number;
  lookup?: DnsLookupAllFn;
}

export type WebhookValidationResult =
  | { ok: true; url: URL; addresses: ResolvedAddress[] }
  | { ok: false; error: string };

export class WebhookSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSecurityError';
  }
}

export async function validateWebhookUrl(
  raw: string,
  options: ValidateWebhookUrlOptions = {},
): Promise<WebhookValidationResult> {
  const checked = parsePublicHttpsUrl(raw, { maxLength: options.maxLength ?? 300 });
  if (!checked.ok) {
    return checked;
  }

  const { url, normalizedHost } = checked;

  if (isIpLiteral(normalizedHost)) {
    if (!isPublicIp(normalizedHost)) {
      return {
        ok: false,
        error: 'Private network and localhost targets are not reachable from Switchboard.',
      };
    }
    return {
      ok: true,
      url,
      addresses: [{ address: normalizedHost, family: normalizedHost.includes(':') ? 6 : 4 }],
    };
  }

  const lookupFn: DnsLookupAllFn =
    options.lookup ??
    ((hostname, opts) => dns.lookup(hostname, opts) as Promise<ResolvedAddress[]>);

  let records: ResolvedAddress[];
  try {
    records = await lookupFn(normalizedHost, { all: true, verbatim: true });
  } catch {
    return {
      ok: false,
      error: 'Webhook hostname could not be resolved to a public IP address.',
    };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return {
      ok: false,
      error: 'Webhook hostname could not be resolved to a public IP address.',
    };
  }

  for (const record of records) {
    if (!record || typeof record.address !== 'string' || !isPublicIp(record.address)) {
      return {
        ok: false,
        error: 'Private network and localhost targets are not reachable from Switchboard.',
      };
    }
  }

  return { ok: true, url, addresses: records };
}

export function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const messages: string[] = [error.message];
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    messages.push(cause.message);
  } else if (cause && typeof cause === 'object' && 'message' in cause) {
    messages.push(String((cause as { message?: unknown }).message ?? ''));
  }
  return messages.some((msg) => /redirect/i.test(msg));
}

export function formatWebhookFetchError(error: unknown): string {
  if (error instanceof WebhookSecurityError) {
    return error.message;
  }
  if (isRedirectFetchError(error)) {
    return 'Webhook redirects are not permitted.';
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'Webhook request timed out.';
  }
  return 'Unable to reach webhook endpoint.';
}
