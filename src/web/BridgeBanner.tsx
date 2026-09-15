import { useEffect, useState } from "react";
import { wsClient } from "./wsClient";

/**
 * Degraded-mode banner (REQ-P0-1 "不再静默失效"). Rendered at the root in the
 * Web form only; subscribes to `bridge:status` and shows a non-blocking strip
 * when the WebSocket/server is unreachable. In desktop Electron there is no
 * wsClient so it stays hidden.
 */
export function BridgeBanner() {
  const [connected, setConnected] = useState<boolean | null>(null);

  useEffect(() => {
    const off = wsClient.on("bridge:status", (payload) => {
      const p = payload as { connected?: boolean };
      setConnected(p.connected ?? false);
    });
    return off;
  }, []);

  // Unknown yet, or desktop (no ws) → nothing to show.
  if (connected === null || connected === true) return null;

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        zIndex: 9999,
        background: "#b4543a",
        color: "#fff",
        textAlign: "center",
        padding: "8px 12px",
        fontSize: 14,
        boxShadow: "0 2px 8px rgba(0,0,0,.15)",
      }}
      role="alert"
    >
      云桥服务连接中断，正在重连…部分操作暂不可用。
    </div>
  );
}