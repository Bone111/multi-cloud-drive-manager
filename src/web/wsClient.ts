/**
 * WebSocket client + event dispatch for the CloudBridge Web bridge. Subscribes
 * to the `/ws` hub and routes events ("account:captured", "account:login-status",
 * "files:upload-progress", "xgj:status-changed", "bridge:status", "task:changed")
 * to registered handlers. Auto-reconnects with a small backoff and notifies
 * listeners of connectivity so the UI can show a "service disconnected" banner.
 */

export type BridgeEvent =
  | "account:login-status"
  | "account:login-qr"
  | "account:captured"
  | "files:upload-progress"
  | "xgj:status-changed"
  /** 闲管家登录窗口的画面（二维码 + 整页截图）。 */
  | "xgj:login-frame"
  | "bridge:status"
  | "task:changed";

type Handler = (payload: unknown) => void;

function wsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${window.location.host}/ws`;
}

export class WsClient {
  private socket: WebSocket | null = null;
  private readonly handlers = new Map<BridgeEvent, Set<Handler>>();
  private reconnectTimer: number | null = null;
  private retry = 0;
  private closedByUser = false;

  /** Register a handler; returns an unsubscribe function. */
  on(event: BridgeEvent, handler: Handler): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  connect(): void {
    this.closedByUser = false;
    this.open();
  }

  private open(): void {
    const url = wsUrl();
    const ws = new WebSocket(url);
    this.socket = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.dispatch("bridge:status", { connected: true });
    };
    ws.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data));
        if (frame && typeof frame.event === "string") this.dispatch(frame.event, frame.payload);
      } catch { /* drop malformed frame */ }
    };
    ws.onclose = () => {
      this.dispatch("bridge:status", { connected: false });
      if (this.closedByUser) return;
      const delay = Math.min(1000 * 2 ** this.retry, 15_000);
      this.retry += 1;
      this.reconnectTimer = window.setTimeout(() => this.open(), delay);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch { /* ignore */ }
    };
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
  }

  get isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private dispatch(event: string, payload: unknown): void {
    const set = this.handlers.get(event as BridgeEvent);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch { /* a broken handler must not break the bus */ }
    }
  }
}

export const wsClient = new WsClient();