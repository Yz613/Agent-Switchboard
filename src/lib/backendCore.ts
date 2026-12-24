import type { AgentRoutingInput, OverrideHint } from './routingEngine.ts';
import { routeLocally, routeWithGeminiDecision } from './routingEngine.ts';

const BLOCKED_HOSTS = new Set([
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

function isPrivateIpv4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a >= 224) return true;
  return false;
}

export function parsePublicHttpsUrlEdge(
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
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    /^\d+$/.test(host) ||
    /^0x[0-9a-f]+$/.test(host)
  ) {
    return { ok: false, error: 'Private network and localhost targets are not reachable from Switchboard.' };
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255 || isPrivateIpv4(a, b, c)) {
      return { ok: false, error: 'Private network and localhost targets are not reachable from Switchboard.' };
    }
  }
  if (host.includes(':')) {
    const clean = host.split('%')[0];
    if (
      clean === '::1' ||
      clean === '::' ||
      /^f[cd][0-9a-f]{2}:/.test(clean) ||
      /^fe[89ab][0-9a-f]:/.test(clean) ||
      clean.startsWith('::ffff:')
    ) {
      return { ok: false, error: 'Private network and localhost targets are not reachable from Switchboard.' };
    }
  }
  return { ok: true, url: parsed };
}

function redactSecrets(message: string, secret?: string): string {
  let out = message;
  if (secret && secret.length > 0) out = out.split(secret).join('[token]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [token]').slice(0, 400);
}

export const SESSION_COOKIE = 'sb_cf_session';
export const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
export const VALID_AVAILABILITY = new Set(['available', 'busy', 'offline']);

export type RunExecutionStatus = 'queued' | 'running' | 'completed' | 'failed' | 'launched' | 'cancelled';
export type RunnerMode = 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama' | 'webhook' | 'mcp' | 'web_launch' | 'local';
export type BackendConnectionType = 'none' | 'web_launch' | 'webhook' | 'mcp';

export interface BackendEnv {
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OPENAI_API_KEY?: string;
  OPENAI_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  XAI_API_KEY?: string;
  XAI_MODEL?: string;
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;
  SESSION_SECRET?: string;
  VAULT_KEK?: string;
  WEBHOOK_SIGNING_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  RESEND_API_KEY?: string;
  OTP_FROM_EMAIL?: string;
  REQUIRE_OTP?: string;
}

export interface AuthenticatedUser {
  uid: string;
  email: string;
  displayName: string;
  provider: 'cloudflare_access' | 'cloudflare_session';
}

export interface TaskRunRecord {
  taskId: string;
  ownerId: string;
  agentId: string;
  agentName: string;
  taskTitle: string;
  prompt: string;
  priority: string;
  connectionType: BackendConnectionType;
  endpointUrl: string;
  status: RunExecutionStatus;
  mode: RunnerMode;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  output?: string;
  error?: string;
  pipelineId?: string;
  pipelineStep?: number;
  pipelineTotal?: number;
  logs: { at: string; message: string }[];
}

export interface SanitizedRunAgent {
  id: string;
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
  endpointUrl: string;
  connectionType: BackendConnectionType;
  maxConcurrentTasks: number;
}

export interface ProviderMap {
  gemini: boolean;
  openai: boolean;
  anthropic: boolean;
  xai: boolean;
  ollama: boolean;
}

const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days
const MAX_PROVIDER_RESPONSE_BYTES = 512 * 1024;
const MAX_WEBHOOK_RESPONSE_BYTES = 32 * 1024;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const jwksCache = new Map<string, { fetchedAt: number; keys: JsonWebKey[] }>();

async function readBoundedText(response: Response, maxBytes = 512 * 1024): Promise<string> {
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

// --- UTF-8 safe Base64URL helpers ---

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeUtf8Base64Url(value: string): string {
  return toBase64Url(new TextEncoder().encode(value));
}

function decodeUtf8Base64Url(value: string): string {
  return new TextDecoder().decode(fromBase64Url(value));
}

// --- Collision-proof deterministic UID ---

export async function emailToUid(rawEmail: string): Promise<string> {
  const normalized = rawEmail.trim().toLowerCase();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  const hashBytes = new Uint8Array(digest);
  const hashHex = Array.from(hashBytes.slice(0, 5))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const slug = normalized.replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 48);
  return `cf_${slug}_${hashHex}`;
}

// --- Safe Cookie Parsing & HMAC-SHA256 Signed Sessions ---

export function parseCookies(cookieHeader: string | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

async function signHmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(sig);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function createSessionToken(
  payload: { email: string; displayName: string },
  secret?: string,
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS;
  const encoded = encodeUtf8Base64Url(
    JSON.stringify({
      email: payload.email.trim().toLowerCase(),
      displayName: payload.displayName.trim().slice(0, 100),
      exp,
    }),
  );
  const trimmedSecret = secret?.trim();
  if (!trimmedSecret) {
    return `v1.${encoded}`;
  }
  const sig = await signHmacSha256(trimmedSecret, encoded);
  return `v2.${encoded}.${toBase64Url(sig)}`;
}

export async function verifySessionToken(
  token: string,
  secret?: string,
): Promise<{ email: string; displayName: string } | null> {
  if (!token || token.length > 2048) return null;
  const trimmedSecret = secret?.trim();

  try {
    let jsonStr = '';
    if (token.startsWith('v2.')) {
      const parts = token.split('.');
      if (parts.length !== 3 || !trimmedSecret) return null;
      const [, encodedPayload, encodedSig] = parts;
      const expectedSig = await signHmacSha256(trimmedSecret, encodedPayload);
      const actualSig = fromBase64Url(encodedSig);
      if (!constantTimeEqual(expectedSig, actualSig)) return null;
      jsonStr = decodeUtf8Base64Url(encodedPayload);
    } else if (token.startsWith('v1.')) {
      // Fail closed if a signing secret is configured
      if (trimmedSecret) return null;
      jsonStr = decodeUtf8Base64Url(token.slice(3));
    } else {
      // Legacy base64 cookie format (only accepted when no signing secret is configured)
      if (trimmedSecret) return null;
      jsonStr = atob(token);
    }

    const decoded = JSON.parse(jsonStr) as {
      email?: unknown;
      displayName?: unknown;
      exp?: unknown;
    };
    const email = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
    if (!email || !EMAIL_REGEX.test(email)) return null;
    if (typeof decoded.exp === 'number' && decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    const displayName =
      typeof decoded.displayName === 'string' && decoded.displayName.trim()
        ? decoded.displayName.trim().slice(0, 100)
        : email.split('@')[0] || 'Workspace Owner';

    return { email, displayName };
  } catch {
    return null;
  }
}

export function buildSessionCookieHeader(
  token: string,
  isHttps: boolean,
  maxAge = SESSION_MAX_AGE_SECONDS,
): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
}

export function buildLogoutCookieHeader(isHttps: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`;
}

// --- Cloudflare Access JWT Verification (Web Crypto RS256) ---

async function verifyCloudflareAccessJwt(
  jwt: string,
  teamDomain: string,
  expectedAud: string,
): Promise<{ email: string } | null> {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(decodeUtf8Base64Url(parts[0])) as { kid?: string; alg?: string };
    const payload = JSON.parse(decodeUtf8Base64Url(parts[1])) as {
      email?: string;
      aud?: string | string[];
      iss?: string;
      exp?: number;
      nbf?: number;
    };

    if (header.alg !== 'RS256') return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;

    const cleanDomain = teamDomain.replace(/\/+$/, '');
    if (payload.iss !== cleanDomain) return null;
    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audList.includes(expectedAud)) return null;

    const certsUrl = `${cleanDomain}/cdn-cgi/access/certs`;
    let cached = jwksCache.get(certsUrl);
    if (!cached || Date.now() - cached.fetchedAt > 15 * 60_000) {
      const res = await fetch(certsUrl, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const body = (await res.json()) as { keys?: JsonWebKey[] };
      if (!Array.isArray(body.keys)) return null;
      cached = { fetchedAt: Date.now(), keys: body.keys };
      jwksCache.set(certsUrl, cached);
    }

    const matchingKeys = header.kid
      ? cached.keys.filter((k) => (k as JsonWebKey & { kid?: string }).kid === header.kid)
      : cached.keys;

    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = fromBase64Url(parts[2]);

    for (const jwk of matchingKeys) {
      const cryptoKey = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      const valid = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        cryptoKey,
        signature.buffer as ArrayBuffer,
        signedData,
      );
      if (valid) {
        const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
        return email && EMAIL_REGEX.test(email) ? { email } : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function resolveAuthenticatedUser(
  headers: { get(name: string): string | null | undefined },
  env: BackendEnv,
): Promise<AuthenticatedUser | null> {
  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN?.trim();
  const accessAud = env.CF_ACCESS_AUD?.trim();
  const accessJwt = headers.get('cf-access-jwt-assertion')?.trim();
  const accessEmailHeader = headers.get('cf-access-authenticated-user-email')?.trim().toLowerCase();

  // If Access JWT verification is configured, verify the cryptographic JWT strictly
  if (teamDomain && accessAud && accessJwt) {
    const verified = await verifyCloudflareAccessJwt(accessJwt, teamDomain, accessAud);
    if (verified) {
      const uid = await emailToUid(verified.email);
      return {
        uid,
        email: verified.email,
        displayName: verified.email.split('@')[0] || 'Workspace Owner',
        provider: 'cloudflare_access',
      };
    }
  } else if (!teamDomain && !accessAud && accessEmailHeader && EMAIL_REGEX.test(accessEmailHeader)) {
    const uid = await emailToUid(accessEmailHeader);
    return {
      uid,
      email: accessEmailHeader,
      displayName: accessEmailHeader.split('@')[0] || 'Workspace Owner',
      provider: 'cloudflare_access',
    };
  }

  const cookies = parseCookies(headers.get('cookie'));
  const rawSession = cookies[SESSION_COOKIE];
  if (!rawSession) return null;

  const verifiedSession = await verifySessionToken(rawSession, env.SESSION_SECRET);
  if (!verifiedSession) return null;

  const uid = await emailToUid(verifiedSession.email);
  return {
    uid,
    email: verifiedSession.email,
    displayName: verifiedSession.displayName,
    provider: 'cloudflare_session',
  };
}

export function isValidEmail(email: string): boolean {
  return email.length >= 3 && email.length <= 254 && EMAIL_REGEX.test(email);
}

// --- Provider Discovery & Normalization ---

export function getConfiguredProviders(env: BackendEnv): ProviderMap {
  return {
    gemini: Boolean(env.GEMINI_API_KEY?.trim()),
    openai: Boolean(env.OPENAI_API_KEY?.trim()),
    anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    xai: Boolean(env.XAI_API_KEY?.trim()),
    ollama: Boolean(env.OLLAMA_URL?.trim()),
  };
}

export function resolveGeminiModel(configured?: string): string {
  const model = configured?.trim();
  if (!model) return 'gemini-helium';
  // Upgrade deprecated legacy model names automatically per current Gemini API guidance
  if (/^gemini-(?:1\.5|2\.0|2\.5)-/i.test(model) || /^gemini-4-argon$/i.test(model)) {
    return 'gemini-helium';
  }
  return model;
}

export function selectRunnerMode(
  agent: Pick<SanitizedRunAgent, 'name' | 'endpointUrl' | 'connectionType'>,
  env: BackendEnv,
): RunnerMode {
  if (agent.connectionType === 'mcp' && agent.endpointUrl) return 'mcp';
  if (agent.connectionType === 'webhook' && agent.endpointUrl) return 'webhook';

  const lower = agent.name.toLowerCase();
  const providers = getConfiguredProviders(env);

  if ((lower.includes('claude') || lower.includes('anthropic')) && providers.anthropic) return 'anthropic';
  if ((lower.includes('chatgpt') || lower.includes('openai') || lower.includes('gpt')) && providers.openai) return 'openai';
  if (lower.includes('grok') && providers.xai) return 'xai';
  if (lower.includes('ollama') && providers.ollama) return 'ollama';
  if (lower.includes('gemini') && providers.gemini) return 'gemini';

  if (providers.gemini) return 'gemini';
  if (providers.openai) return 'openai';
  if (providers.anthropic) return 'anthropic';
  if (providers.xai) return 'xai';
  if (providers.ollama) return 'ollama';

  if (agent.connectionType === 'web_launch' && agent.endpointUrl) return 'web_launch';
  return 'local';
}

export function buildSystemPrompt(agent: {
  name: string;
  tagline: string;
  description: string;
  capabilities: string[];
}): string {
  return [
    `You are ${agent.name}, an assistant agent in Switchboard.`,
    agent.tagline ? `Role: ${agent.tagline}` : '',
    agent.description ? `Details: ${agent.description}` : '',
    agent.capabilities.length ? `Capabilities: ${agent.capabilities.join(', ')}` : '',
    'Execute the assigned task thoroughly and concisely. Use clear headings or bullet points where helpful.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildLocalExecutionBrief(
  agent: { name: string; tagline: string; capabilities: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
): string {
  const matchedCaps = agent.capabilities.slice(0, 3).join(', ') || 'General execution';
  return [
    `Agent: ${agent.name} (${agent.tagline || 'Assistant Agent'})`,
    `Task: ${taskTitle}`,
    `Priority: ${priority.toUpperCase()}`,
    `Active Capabilities: ${matchedCaps}`,
    '',
    'Execution Plan:',
    `1. Parsed request: "${prompt.slice(0, 240)}${prompt.length > 240 ? '...' : ''}"`,
    `2. Applied ${agent.name} workflow (${matchedCaps}).`,
    '3. Ready for review — connect an MCP server, HTTPS webhook, or configure GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / XAI_API_KEY for live autonomous output.',
  ].join('\n');
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  onRetry?: (attempt: number, status: number) => void,
): Promise<Response> {
  const maxAttempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal });
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        onRetry?.(attempt, response.status);
        const retryAfterSec = Number(response.headers.get('retry-after'));
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(3000, retryAfterSec * 1000)
            : 600 * Math.pow(2, attempt - 1);
        await sleepWithSignal(delayMs, signal);
        continue;
      }
      return response;
    } catch (err) {
      if (signal.aborted) throw err;
      lastError = err;
      if (attempt < maxAttempts) {
        await sleepWithSignal(600 * Math.pow(2, attempt - 1), signal);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Request failed after retries.');
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// --- Multi-Provider Autonomous Execution (Interactions API for Gemini!) ---

export async function executeAiProvider(
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama',
  env: BackendEnv,
  agent: { name: string; tagline: string; description: string; capabilities: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
  signal: AbortSignal,
  onRetry?: (attempt: number, status: number) => void,
): Promise<string> {
  const systemInstruction = buildSystemPrompt(agent);
  const userMessage = `Task: ${taskTitle}\nPriority: ${priority}\n\nRequest:\n${prompt}`;

  if (mode === 'gemini') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) throw new Error('GEMINI_API_KEY is not configured.');
    const model = resolveGeminiModel(env.GEMINI_MODEL);

    const res = await fetchWithRetry(
      'https://generativelanguage.googleapis.com/v1/interactions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          model,
          system_instruction: systemInstruction,
          input: userMessage,
          store: false,
        }),
      },
      signal,
      onRetry,
    );
    const raw = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
    const data = safeJsonParse(raw) as {
      output_text?: string;
      steps?: Array<{
        type?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(redactSecrets(data.error?.message || `Gemini API returned HTTP ${res.status}`, apiKey));
    }

    const text = extractGeminiInteractionText(data);
    if (!text) throw new Error('Gemini API returned an empty response.');
    return text;
  }

  if (mode === 'openai' || mode === 'xai') {
    const isXai = mode === 'xai';
    const apiKey = (isXai ? env.XAI_API_KEY : env.OPENAI_API_KEY)?.trim();
    if (!apiKey) throw new Error(`${mode.toUpperCase()} API key is not configured.`);
    const baseUrl = isXai
      ? 'https://api.x.ai/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const model = isXai
      ? env.XAI_MODEL?.trim() || 'grok-2-latest'
      : env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';

    const res = await fetchWithRetry(
      baseUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userMessage },
          ],
        }),
      },
      signal,
      onRetry,
    );
    const raw = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
    const data = safeJsonParse(raw) as {
      choices?: { message?: { content?: string } }[];
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(redactSecrets(data.error?.message || `${mode.toUpperCase()} API returned HTTP ${res.status}`, apiKey));
    }
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error(`${mode.toUpperCase()} API returned an empty response.`);
    return text;
  }

  if (mode === 'anthropic') {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured.');
    const model = env.ANTHROPIC_MODEL?.trim() || 'claude-3-5-sonnet-latest';
    const res = await fetchWithRetry(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          system: systemInstruction,
          messages: [{ role: 'user', content: userMessage }],
        }),
      },
      signal,
      onRetry,
    );
    const raw = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
    const data = safeJsonParse(raw) as {
      content?: { text?: string }[];
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(redactSecrets(data.error?.message || `Anthropic API returned HTTP ${res.status}`, apiKey));
    }
    const text = data.content?.map((c) => c.text || '').join('').trim();
    if (!text) throw new Error('Anthropic API returned an empty response.');
    return text;
  }

  // Ollama local model (Node/dev server)
  const ollamaBase = (env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const model = env.OLLAMA_MODEL?.trim() || 'llama3.2';
  const res = await fetchWithRetry(
    `${ollamaBase}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userMessage },
        ],
      }),
    },
    signal,
    onRetry,
  );
  const raw = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
  const data = safeJsonParse(raw) as { message?: { content?: string }; error?: string };
  if (!res.ok) throw new Error(data.error || `Ollama returned HTTP ${res.status}`);
  const text = data.message?.content?.trim();
  if (!text) throw new Error('Ollama returned an empty response.');
  return text;
}

function extractGeminiInteractionText(data: {
  output_text?: string;
  steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
}): string {
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  if (Array.isArray(data.steps)) {
    const modelOutputs = data.steps.filter((s) => s?.type === 'model_output');
    const lastOutput = modelOutputs[modelOutputs.length - 1];
    if (lastOutput && Array.isArray(lastOutput.content)) {
      const joined = lastOutput.content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('')
        .trim();
      if (joined) return joined;
    }
  }
  return '';
}

export async function executeAiProviderStream(
  mode: 'gemini' | 'openai' | 'anthropic' | 'xai' | 'ollama',
  env: BackendEnv,
  agent: { name: string; tagline: string; description: string; capabilities: string[] },
  taskTitle: string,
  prompt: string,
  priority: string,
  signal: AbortSignal,
  onDelta: (chunk: string) => void,
  onRetry?: (attempt: number, status: number) => void,
): Promise<string> {
  // Streaming fast-path for Gemini Interactions (`stream: true`) and OpenAI/xAI SSE
  if (mode === 'gemini') {
    const apiKey = env.GEMINI_API_KEY?.trim();
    if (!apiKey) throw new Error('GEMINI_API_KEY is not configured.');
    const model = resolveGeminiModel(env.GEMINI_MODEL);
    const systemInstruction = buildSystemPrompt(agent);
    const userMessage = `Task: ${taskTitle}\nPriority: ${priority}\n\nRequest:\n${prompt}`;

    const res = await fetchWithRetry(
      'https://generativelanguage.googleapis.com/v1/interactions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          model,
          system_instruction: systemInstruction,
          input: userMessage,
          store: false,
          stream: true,
        }),
      },
      signal,
      onRetry,
    );

    if (!res.ok) {
      const rawErr = await readBoundedText(res, 8192);
      const parsedErr = safeJsonParse(rawErr) as { error?: { message?: string } };
      throw new Error(redactSecrets(parsedErr.error?.message || `Gemini API returned HTTP ${res.status}`, apiKey));
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('text/event-stream') && res.body) {
      const full = await consumeSseDeltas(res.body, (dataJson) => {
        const event = safeJsonParse(dataJson) as {
          event_type?: string;
          delta?: { type?: string; text?: string };
        };
        if (event.event_type === 'step.delta' && event.delta?.type === 'text' && typeof event.delta.text === 'string') {
          return event.delta.text;
        }
        return '';
      }, onDelta);
      if (full.trim()) return full.trim();
    }
    // Fallback if server returned non-streaming JSON
    return executeAiProvider(mode, env, agent, taskTitle, prompt, priority, signal, onRetry);
  }

  if (mode === 'openai' || mode === 'xai') {
    const isXai = mode === 'xai';
    const apiKey = (isXai ? env.XAI_API_KEY : env.OPENAI_API_KEY)?.trim();
    if (!apiKey) throw new Error(`${mode.toUpperCase()} API key is not configured.`);
    const baseUrl = isXai
      ? 'https://api.x.ai/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const model = isXai
      ? env.XAI_MODEL?.trim() || 'grok-2-latest'
      : env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
    const systemInstruction = buildSystemPrompt(agent);
    const userMessage = `Task: ${taskTitle}\nPriority: ${priority}\n\nRequest:\n${prompt}`;

    const res = await fetchWithRetry(
      baseUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          stream: true,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userMessage },
          ],
        }),
      },
      signal,
      onRetry,
    );

    if (!res.ok) {
      const rawErr = await readBoundedText(res, 8192);
      const parsedErr = safeJsonParse(rawErr) as { error?: { message?: string } };
      throw new Error(redactSecrets(parsedErr.error?.message || `${mode.toUpperCase()} API returned HTTP ${res.status}`, apiKey));
    }

    if ((res.headers.get('content-type') || '').includes('text/event-stream') && res.body) {
      const full = await consumeSseDeltas(res.body, (dataJson) => {
        const chunk = safeJsonParse(dataJson) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        return chunk.choices?.[0]?.delta?.content || '';
      }, onDelta);
      if (full.trim()) return full.trim();
    }
  }

  const text = await executeAiProvider(mode, env, agent, taskTitle, prompt, priority, signal, onRetry);
  onDelta(text);
  return text;
}

async function consumeSseDeltas(
  body: ReadableStream<Uint8Array>,
  extractDelta: (jsonPayload: string) => string,
  onDelta: (chunk: string) => void,
  maxBytes = MAX_PROVIDER_RESPONSE_BYTES,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  let totalBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        const delta = extractDelta(payload);
        if (delta) {
          accumulated += delta;
          onDelta(delta);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return accumulated;
}

export function generateOtpCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

export async function signWebhookPayload(
  bodyText: string,
  signingSecret: string,
  timestampSec = Math.floor(Date.now() / 1000),
): Promise<{ timestamp: string; signature: string }> {
  const ts = String(timestampSec);
  const sigBytes = await signHmacSha256(signingSecret, `${ts}.${bodyText}`);
  const hex = Array.from(sigBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return { timestamp: ts, signature: `sha256=${hex}` };
}

// --- SSRF-Safe Webhook Dispatch ---

export async function dispatchWebhookSafe(params: {
  endpointUrl: string;
  agentName: string;
  taskId?: string;
  taskTitle?: string;
  prompt?: string;
  priority?: string;
  matchScore?: number;
  isTest?: boolean;
  signingSecret?: string;
  signal?: AbortSignal;
  onRetry?: (attempt: number, status: number) => void;
}): Promise<{ ok: true; statusCode: number; message: string; responseBody: string } | { ok: false; status: number; error: string }> {
  const checked = parsePublicHttpsUrlEdge(params.endpointUrl);
  if ('error' in checked) {
    return { ok: false, status: 400, error: checked.error };
  }

  const isTest = Boolean(params.isTest);
  const safeAgentName = String(params.agentName || 'Assistant Agent').slice(0, 60);
  const safeTitle = String(params.taskTitle || 'Assigned Task').slice(0, 160);
  const safePrompt = String(params.prompt || '').slice(0, 1000);

  const payload = isTest
    ? {
        event: 'switchboard.connection.test',
        agentName: safeAgentName,
        message: 'Connection verified from Switchboard.',
        sentAt: new Date().toISOString(),
      }
    : {
        event: 'switchboard.task.dispatched',
        taskId: params.taskId,
        agentName: safeAgentName,
        task: {
          title: safeTitle,
          prompt: safePrompt,
          priority: String(params.priority || 'medium'),
          matchScore: typeof params.matchScore === 'number' ? params.matchScore : null,
        },
        text: `[Switchboard -> ${safeAgentName}] ${safeTitle}\n${safePrompt}`,
        content: `[Switchboard -> ${safeAgentName}] ${safeTitle}\n${safePrompt}`,
        sentAt: new Date().toISOString(),
      };

  try {
    const signal = params.signal ?? AbortSignal.timeout(10_000);
    const bodyText = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'Switchboard-Webhook/1.1',
    };
    if (params.signingSecret?.trim()) {
      const signed = await signWebhookPayload(bodyText, params.signingSecret.trim());
      headers['X-Switchboard-Timestamp'] = signed.timestamp;
      headers['X-Switchboard-Signature-256'] = signed.signature;
    }
    const upstream = await fetchWithRetry(
      checked.url.toString(),
      {
        method: 'POST',
        headers,
        body: bodyText,
        redirect: 'error',
      },
      signal,
      params.onRetry,
    );

    const rawText = await readBoundedText(upstream, MAX_WEBHOOK_RESPONSE_BYTES);
    if (!upstream.ok) {
      const snippet = rawText.trim().slice(0, 180);
      return {
        ok: false,
        status: 502,
        error: `Endpoint returned HTTP ${upstream.status}${snippet ? `: ${snippet}` : ''}`,
      };
    }

    return {
      ok: true,
      statusCode: upstream.status,
      responseBody: rawText.trim().slice(0, 8000),
      message: isTest
        ? `Webhook responded with HTTP ${upstream.status}.`
        : `Dispatched to ${safeAgentName} (HTTP ${upstream.status}).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to reach webhook endpoint.';
    return { ok: false, status: 502, error: `Webhook delivery failed: ${msg}` };
  }
}

// --- Shared Request Sanitization & Hybrid Routing ---

export function sanitizeRoutingAgents(rawAgents: unknown): AgentRoutingInput[] {
  if (!Array.isArray(rawAgents)) return [];
  return rawAgents
    .slice(0, 50)
    .map((raw) => {
      const a = (raw ?? {}) as Record<string, unknown>;
      const conn = a.connectionType;
      return {
        id: String(a.id ?? '').slice(0, 128),
        name: String(a.name ?? '').slice(0, 60),
        tagline: String(a.tagline ?? '').slice(0, 120),
        description: String(a.description ?? '').slice(0, 600),
        capabilities: Array.isArray(a.capabilities)
          ? a.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
          : [],
        availability: (VALID_AVAILABILITY.has(String(a.availability))
          ? a.availability
          : 'available') as 'available' | 'busy' | 'offline',
        activeTaskCount: Math.max(0, Math.min(999, Number(a.activeTaskCount) || 0)),
        maxConcurrentTasks: Math.max(1, Math.min(20, Number(a.maxConcurrentTasks) || 4)),
        connectionType: (conn === 'webhook' || conn === 'web_launch' || conn === 'mcp'
          ? conn
          : 'none') as 'none' | 'web_launch' | 'webhook' | 'mcp',
        endpointUrl: String(a.endpointUrl ?? '').trim().slice(0, 300),
      };
    })
    .filter((a) => a.id.length > 0 && a.name.length > 0);
}

export function sanitizeOverrideHints(raw: unknown): OverrideHint[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 40)
    .filter(
      (h): h is OverrideHint =>
        Boolean(h && typeof h === 'object' && typeof (h as OverrideHint).prompt === 'string' && typeof (h as OverrideHint).assignedAgentId === 'string'),
    );
}

export function sanitizeRunAgent(raw: unknown): SanitizedRunAgent | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const id = String(a.id ?? '').trim().slice(0, 128);
  const name = String(a.name ?? '').trim().slice(0, 60);
  if (!id || !name) return null;
  const conn = a.connectionType;
  return {
    id,
    name,
    tagline: String(a.tagline ?? '').slice(0, 120),
    description: String(a.description ?? '').slice(0, 600),
    capabilities: Array.isArray(a.capabilities)
      ? a.capabilities.slice(0, 12).map((c) => String(c).slice(0, 40))
      : [],
    endpointUrl: String(a.endpointUrl ?? '').trim().slice(0, 300),
    connectionType:
      conn === 'webhook' || conn === 'web_launch' || conn === 'mcp' ? conn : 'none',
    maxConcurrentTasks: Math.max(1, Math.min(20, Number(a.maxConcurrentTasks) || 4)),
  };
}

export async function routeTaskHybrid(params: {
  prompt: string;
  priority: string;
  agents: AgentRoutingInput[];
  overrideHints: OverrideHint[];
  env: BackendEnv;
}) {
  if (params.env.GEMINI_API_KEY?.trim() && params.agents.length >= 2) {
    const aiDecision = await routeWithGeminiDecision({
      apiKey: params.env.GEMINI_API_KEY,
      prompt: params.prompt,
      priority: params.priority,
      agents: params.agents,
      overrideHints: params.overrideHints,
    });
    if (aiDecision) return aiDecision;
  }
  return routeLocally(params.prompt, params.priority, params.agents, params.overrideHints);
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
