/**
 * Linux / container session store — a drop-in Linux replacement for
 * `electron/storage.ts` (which uses Windows DPAPI / safeStorage / powershell).
 *
 * The API mirrors `LocalStore` so `server/sessionService.ts` can swap it in
 * without touching call sites (REQ-P0-11/P0-13). Sessions are encrypted with
 * AES-256-GCM using the `CLOUDBRIDGE_SESSION_KEY` env key; that key must be
 * supplied and persisted (the Docker volume keeps state.json / sessions.json).
 *
 * Format of an encrypted value: `cbg1:<ivBase64>:<cipherBase64>:<tagBase64>`.
 * state.json is unencrypted JSON (no credentials live there).
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataLayout } from "./config.js";
import type { AppState } from "../electron/types.js";

const initialState: AppState = { accounts: [], files: [], shareQueue: [], transferQueue: [], tasks: [], shareResults: [] };

const SES_PREFIX = "cbg1:";

/** Normalise an arbitrary-length session key to exactly 32 bytes (SHA-256),
 *  because `aes-256-gcm` rejects keys that aren't 32 bytes. This both fixes
 *  the previous "Invalid key length" crash (35-char keys) and lets users use
 *  short memorable keys. NOTE: changing the CLOUDBRIDGE_SESSION_KEY invalidates
 *  already-saved sessions. */
function deriveAesKey(sessionKey: string): Buffer {
  return createHash("sha256").update(sessionKey, "utf8").digest();
}

export class LocalStore {
  private readonly stateFile: string;
  private readonly sessionsFile: string;
  private readonly logDir: string;
  private readonly key: Buffer;
  private state: AppState;
  private readonly sessionCache = new Map<string, string>();

  constructor(dataDir: string, sessionKey: string) {
    const layout = dataLayout(dataDir);
    this.stateFile = layout.stateFile;
    this.sessionsFile = layout.sessionsFile;
    this.logDir = layout.logDir;
    for (const dir of [layout.root, layout.logDir, layout.spoolDir, layout.xgjDir]) {
      mkdirSync(dir, { recursive: true });
    }
    this.key = deriveAesKey(sessionKey);
    this.state = this.readState();
  }

  getState(): AppState {
    return structuredClone(this.state);
  }

  setState(state: AppState): AppState {
    this.state = state;
    this.persist();
    return this.getState();
  }

  saveSession(accountId: string, payload: string): void {
    const sessions = this.readSessionsMap();
    sessions[accountId] = this.encrypt(payload);
    this.writeSessionsMap(sessions);
    this.sessionCache.set(accountId, payload);
  }

  deleteSession(accountId: string): void {
    this.sessionCache.delete(accountId);
    const sessions = this.readSessionsMap();
    delete sessions[accountId];
    this.writeSessionsMap(sessions);
  }

  loadSession(accountId: string): string | null {
    const cached = this.sessionCache.get(accountId);
    if (cached) return cached;
    const sessions = this.readSessionsMap();
    const encoded = sessions[accountId];
    if (!encoded) return null;
    try {
      const payload = this.decrypt(encoded);
      if (payload === null) return null;
      this.sessionCache.set(accountId, payload);
      return payload;
    } catch (error) {
      this.appendLog({ event: "session_load_failed", accountId, message: error instanceof Error ? error.message.slice(0, 200) : String(error) });
      return null;
    }
  }

  /* ------------------------------------------------------- AES-256-GCM ---- */

  /** Normalise an arbitrary-length session key to exactly 32 bytes (SHA-256),
   *  because `aes-256-gcm` rejects keys that aren't 32 bytes. This both fixes
   *  the previous "Invalid key length" crash (35-char keys) and lets users use
   *  short memorable keys. NOTE: changing the key invalidates saved sessions. */
  private static deriveAesKey(sessionKey: string): Buffer {
    return createHash("sha256").update(sessionKey, "utf8").digest();
  }

  private encrypt(payload: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${SES_PREFIX}${iv.toString("base64")}:${ciphertext.toString("base64")}:${tag.toString("base64")}`;
  }

  private decrypt(encoded: string): string | null {
    if (!encoded.startsWith(SES_PREFIX)) return null;
    const body = encoded.slice(SES_PREFIX.length);
    const [ivB64, cipherB64, tagB64] = body.split(":");
    if (!ivB64 || !cipherB64 || !tagB64) return null;
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(cipherB64, "base64")), decipher.final()]);
    return plain.toString("utf8");
  }

  /* ------------------------------------------------------------- disk ---- */

  private readSessionsMap(): Record<string, string> {
    if (!existsSync(this.sessionsFile)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.sessionsFile, "utf8")) as Record<string, string>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private writeSessionsMap(sessions: Record<string, string>): void {
    writeFileSync(this.sessionsFile, JSON.stringify(sessions), { mode: 0o600 });
  }

  private readState(): AppState {
    if (!existsSync(this.stateFile)) return initialState;
    try {
      const saved = { ...initialState, ...JSON.parse(readFileSync(this.stateFile, "utf8")) } as AppState;
      if (!Array.isArray(saved.transferQueue)) saved.transferQueue = [];
      const accounts = saved.accounts.filter((account) => !account.id.startsWith("demo-"));
      const demoIds = new Set(saved.accounts.filter((account) => account.id.startsWith("demo-")).map((account) => account.id));
      return {
        ...saved,
        accounts,
        files: saved.files.filter((file) => !demoIds.has(file.accountId)),
        shareQueue: saved.shareQueue.filter((file) => !demoIds.has(file.accountId)),
        transferQueue: saved.transferQueue.filter((file) => !demoIds.has(file.accountId)),
      };
    } catch {
      return initialState;
    }
  }

  private persist(): void {
    writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  private appendLog(entry: Record<string, unknown>): void {
    try {
      writeFileSync(
        join(this.logDir, "server.log"),
        `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`,
        { encoding: "utf8", flag: "a" },
      );
    } catch { /* diagnostics must not break storage */ }
  }
}