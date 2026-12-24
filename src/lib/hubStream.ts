export type HubStreamKind = 'bus' | 'runs';
export type HubEventHandlers = Record<string, (data: unknown) => void>;

const KEEPALIVE_MS = 25_000;
const MAX_BACKOFF_MS = 15_000;

/**
 * Subscribes to the workspace hub's live events. Uses the Durable Object WebSocket in production
 * and falls back to the Node dev server's Server-Sent Events stream when no WebSocket is offered.
 * Reconnects with backoff; every reconnect delivers a fresh `snapshot` event.
 */
export function openHubStream(kind: HubStreamKind, handlers: HubEventHandlers): () => void {
  let closed = false;
  let socket: WebSocket | null = null;
  let eventSource: EventSource | null = null;
  let keepalive: number | undefined;
  let retryTimer: number | undefined;
  let attempt = 0;

  const dispatch = (event: string, data: unknown) => {
    try {
      handlers[event]?.(data);
    } catch {
      // A bad frame must not tear down the stream.
    }
  };

  let triedSse = false;

  const scheduleReconnect = () => {
    attempt += 1;
    const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(attempt, 5));
    retryTimer = window.setTimeout(connect, delay);
  };

  const fallBackToSse = () => {
    if (closed || eventSource) return;
    triedSse = true;
    const source = new EventSource(`/api/${kind}/stream`);
    eventSource = source;
    for (const event of Object.keys(handlers)) {
      source.addEventListener(event, (e) => {
        try {
          dispatch(event, JSON.parse((e as MessageEvent).data));
        } catch {
          // Ignore malformed SSE payloads.
        }
      });
    }
    source.addEventListener('error', () => {
      if (source.readyState !== EventSource.CLOSED) return;
      eventSource = null;
      if (!closed) scheduleReconnect();
    });
  };

  const connect = () => {
    if (closed) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/api/hub/ws?stream=${kind}`);
    socket = ws;
    let opened = false;

    ws.addEventListener('open', () => {
      opened = true;
      attempt = 0;
      keepalive = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, KEEPALIVE_MS);
    });

    ws.addEventListener('message', (e) => {
      if (typeof e.data !== 'string' || e.data === 'pong') return;
      try {
        const frame = JSON.parse(e.data) as { event?: string; data?: unknown };
        if (frame.event) dispatch(frame.event, frame.data);
      } catch {
        // Ignore malformed frames.
      }
    });

    ws.addEventListener('close', () => {
      window.clearInterval(keepalive);
      if (closed) return;
      if (!opened && !triedSse) {
        fallBackToSse();
        return;
      }
      scheduleReconnect();
    });
  };

  connect();

  return () => {
    closed = true;
    window.clearInterval(keepalive);
    window.clearTimeout(retryTimer);
    socket?.close();
    eventSource?.close();
  };
}
