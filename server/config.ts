/**
 * Server configuration — everything derived from environment variables is
 * parsed here (arch §2.1 `server/config.ts`, REQ-P0-11/P0-14).
 *
 * All process env access for the HTTP gateway is centralised here so the rest
 * of the codebase stays unit-test friendly and the entrypoint only needs to
 * export well-known names.
 */

import { resolve } from "node:path";

export interface ServerConfig {
  /** HTTP listen port (default 8080). */
  port: number;
  /** Listen host (default 0.0.0.0 inside a container). */
  host: string;
  /** Persistent data directory (the Docker /data volume). */
  dataDir: string;
  /** AES-256-GCM session encryption key (must be >= 32 bytes). */
  sessionKey: string;
  /** Optional explicit chromium executable path. */
  chromiumExecutablePath?: string;
  /** Upper bound (GB) for the upload spool before we refuse new tickets. */
  uploadSpoolGB: number;
  /** Max concurrent in-flight upload spool gigabytes before buffering warns. */
  maxInlineUploadBytes: number;
}

function readPort(): number {
  const raw = process.env.PORT || process.env.CLOUDBRIDGE_PORT || "8080";
  const port = Number.parseInt(raw, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`非法端口: ${raw}`);
  }
  return port;
}

function readSessionKey(): string {
  const key = process.env.CLOUDBRIDGE_SESSION_KEY || "";
  if (key.length < 32) {
    throw new Error(
      "缺少 CLOUDBRIDGE_SESSION_KEY（至少 32 字节）用于会话加密。"
      + "例如：CLOUDBRIDGE_SESSION_KEY=\"$(openssl rand -hex 32)\"。"
      + "密钥必须持久，否则已保存的登录会话无法解密。",
    );
  }
  return key;
}

function readDataDir(): string {
  const raw = process.env.CLOUDBRIDGE_DATA_DIR || process.env.DATA_DIR || "/data";
  return resolve(raw);
}

export function loadConfig(): ServerConfig {
  const uploadSpoolRaw = Number.parseInt(process.env.UPLOAD_SPOOL_GB || "4", 10);
  const port = readPort();
  const host = process.env.HOST || "0.0.0.0";
  const config: ServerConfig = {
    port,
    host,
    dataDir: readDataDir(),
    sessionKey: readSessionKey(),
    chromiumExecutablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined,
    uploadSpoolGB: Number.isFinite(uploadSpoolRaw) && uploadSpoolRaw > 0 ? uploadSpoolRaw : 4,
    maxInlineUploadBytes: 8 * 1024 * 1024,
  };
  return config;
}

/** Directory layout inside the data volume. */
export function dataLayout(dataDir: string): {
  root: string;
  logDir: string;
  spoolDir: string;
  stateFile: string;
  sessionsFile: string;
  xgjDir: string;
} {
  return {
    root: dataDir,
    logDir: resolve(dataDir, "logs"),
    spoolDir: resolve(dataDir, "spool"),
    stateFile: resolve(dataDir, "state.json"),
    sessionsFile: resolve(dataDir, "sessions.json"),
    xgjDir: resolve(dataDir, "xgj"),
  };
}