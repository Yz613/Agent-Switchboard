export class AuthRequiredError extends Error {
  constructor(message = 'Your session has expired. Please sign in again.') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

type AuthExpiredListener = (message: string) => void;
const authExpiredListeners = new Set<AuthExpiredListener>();

export function onAuthExpired(listener: AuthExpiredListener): () => void {
  authExpiredListeners.add(listener);
  return () => {
    authExpiredListeners.delete(listener);
  };
}

function notifyAuthExpired(message: string) {
  for (const listener of authExpiredListeners) {
    try {
      listener(message);
    } catch {
      // Ignore listener errors
    }
  }
}

async function getOptionalIdToken(forceRefresh = false): Promise<string | null> {
  const { auth } = await import('./firebase');
  const currentUser = auth.currentUser;
  if (!currentUser) {
    return null;
  }

  try {
    return await currentUser.getIdToken(forceRefresh);
  } catch {
    const message = 'Your session expired. Please sign in again.';
    notifyAuthExpired(message);
    throw new AuthRequiredError(message);
  }
}

export async function authenticatedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const token = await getOptionalIdToken(false);
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(input, {
    credentials: 'include',
    ...init,
    headers,
  });

  if (response.status !== 401) {
    return response;
  }

  if (token) {
    // Attempt one forced refresh in case the cached token expired or rotated
    const refreshedToken = await getOptionalIdToken(true);
    if (refreshedToken) {
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set('Authorization', `Bearer ${refreshedToken}`);

      const retryResponse = await fetch(input, {
        credentials: 'include',
        ...init,
        headers: retryHeaders,
      });

      if (retryResponse.status === 401) {
        notifyAuthExpired('Your session expired. Please sign in again.');
      }

      return retryResponse;
    }
  }

  notifyAuthExpired('Your session expired. Please sign in again.');
  return response;
}

export interface ParsedSseEvent {
  event: string;
  data: string;
}

export function parseSseEventBlock(block: string): ParsedSseEvent | null {
  const lines = block.split(/\r?\n/);
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  return {
    event: eventName,
    data: dataLines.join('\n'),
  };
}
