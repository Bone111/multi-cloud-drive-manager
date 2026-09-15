import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { installBridge } from "./web/bridge";
import { BridgeBanner } from "./web/BridgeBanner";
import "./styles.css";

// Web form: install the HTTP/WebSocket cloudBridge shim before the app mounts.
// Desktop Electron keeps its preload-injected bridge (installBridge no-ops).
installBridge();

const root = document.getElementById("root");
if (!root) throw new Error("找不到应用挂载节点");

createRoot(root).render(<React.StrictMode><BridgeBanner /><App /></React.StrictMode>);
