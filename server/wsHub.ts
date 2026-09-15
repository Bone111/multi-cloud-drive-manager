/**
 * WebSocket push hub — the Web replacement for Electron's `webContents.send`
 * (arch §3.3). The HTTP gateway and the task executor push events here and it
 * broadcasts them to every connected WebSocket client. Event names stay the
 * same as the IPC channels so the UI's `window.cloudBridge.onXxx` subscriptions
 * keep working over the shim.
 *
 * QoS is deliberately simple: events are fire-and-forget broadcast; the client
 * re-syncs critical state by fetching `GET /api/state` after a reconnect. That
 * keeps us consistent with "QoS-0 events + state reconcile" in the arch.
 */

import type { FastifyInstance } from "fastify";

export type HubEventName =
  | "account:login-status"
  | "account:login-qr"
  | "account:captured"
  | "files:upload-progress"
  | "xgj:status-changed"
  /** 闲管家登录窗口的画面（二维码 + 整页截图）。见 electron/types.ts 的 XgjLoginFrame。 */
  | "xgj:login-frame"
  | "bridge:status"
  | "task:changed";

export type HubEventListener = (event: HubEventName, payload: unknown) => void;

export interface WsLikeSocket {
  send(data: string): void;
  readyState: number;
  close(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

export class WsHub {
  private readonly sockets = new Set<WsLikeSocket>();
  private readonly listeners = new Set<HubEventListener>();
  private connected = false;

  /** Attach a freshly accepted WebSocket connection to the hub. */
  attach(connection: WsLikeSocket): void {
    const socket = connection;
    this.sockets.add(socket);
    this.connected = true;
    try {
      socket.send(JSON.stringify({ event: "bridge:status", payload: { connected: true } }));
    } catch { /* not ready yet */ }
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.connected = this.sockets.size > 0;
      this.emitLocal("bridge:status", { connected: this.connected });
    });
    socket.on("error", () => {
      this.sockets.delete(socket);
      this.connected = this.sockets.size > 0;
    });
    this.emitLocal("bridge:status", { connected: true });
  }

  /** Push an event to all connected clients. */
  push(event: HubEventName, payload: unknown): void {
    const frame = JSON.stringify({ event, payload });
    for (const socket of this.sockets) {
      try {
        if (socket.readyState === 1) socket.send(frame);
      } catch { /* drop for a dead socket */ }
    }
    this.emitLocal(event, payload);
  }

  /** Register a local (in-process) listener — used to forward to the hub-level. */
  on(event: HubEventName | "*", callback: HubEventListener): () => void {
    const wrapped: HubEventListener = (e, p) => {
      if (event === "*" || e === event) callback(e, p);
    };
    this.listeners.add(wrapped);
    return () => this.listeners.delete(wrapped);
  }

  isConnected(): boolean {
    return this.connected;
  }

  closeAll(): void {
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch { /* ignore */ }
    }
    this.sockets.clear();
    this.connected = false;
  }

  private emitLocal(event: HubEventName, payload: unknown): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event, payload);
      } catch { /* listener exceptions must not break the hub */ }
    }
  }
}

/** Register the /ws route on a Fastify instance. */
export function registerWebsocketRoute(app: FastifyInstance, hub: WsHub): void {
  // @fastify/websocket v11 passes the raw WebSocket to the handler.
  app.get("/ws", { websocket: true }, (connection) => hub.attach(connection as unknown as WsLikeSocket));
}