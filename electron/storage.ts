import { app, safeStorage } from "electron";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppState } from "./types.js";

const initialState: AppState = { accounts: [], files: [], shareQueue: [], transferQueue: [], tasks: [], shareResults: [] };

export class LocalStore {
  private readonly statePath: string;
  private readonly sessionPath: string;
  private state: AppState;
  private readonly sessionCache = new Map<string, string>();

  constructor() {
    const dataDir = join(app.getPath("userData"), "data");
    mkdirSync(dataDir, { recursive: true });
    this.statePath = join(dataDir, "state.json");
    this.sessionPath = join(dataDir, "sessions.json");
    this.state = this.readState();
  }

  getState(): AppState { return structuredClone(this.state); }
  setState(state: AppState): AppState { this.state = state; this.persist(); return this.getState(); }
  saveSession(accountId: string, payload: string): void {
    const sessions = existsSync(this.sessionPath) ? JSON.parse(readFileSync(this.sessionPath, "utf8")) as Record<string, string> : {};
    const encrypted = protectWithWindowsDpapi(payload);
    const safeEncoded = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(payload).toString("base64") : null;
    sessions[accountId] = encrypted ? `dpapi:${encrypted}` : safeEncoded ? `safe:${safeEncoded}` : Buffer.from(payload).toString("base64");
    writeFileSync(this.sessionPath, JSON.stringify(sessions), { mode: 0o600 });
    this.sessionCache.set(accountId, payload);
  }
  deleteSession(accountId: string): void {
    this.sessionCache.delete(accountId);
    if (!existsSync(this.sessionPath)) return;
    try {
      const sessions = JSON.parse(readFileSync(this.sessionPath, "utf8")) as Record<string, string>;
      delete sessions[accountId];
      writeFileSync(this.sessionPath, JSON.stringify(sessions), { mode: 0o600 });
    } catch { /* a corrupt session file is handled as empty on the next load */ }
  }
  loadSession(accountId: string): string | null {
    const cached = this.sessionCache.get(accountId);
    if (cached) return cached;
    if (!existsSync(this.sessionPath)) return null;
    let encoded: string | undefined;
    try {
      const sessions = JSON.parse(readFileSync(this.sessionPath, "utf8")) as Record<string, string>;
      encoded = sessions[accountId];
      if (!encoded) {
        console.error("session missing", { accountId, availableKeys: Object.keys(sessions).length });
        return null;
      }
      let payload: string | null = null;
      if (encoded.startsWith("dpapi:")) {
        payload = unprotectWithWindowsDpapi(encoded.slice("dpapi:".length));
      } else {
        const encrypted = Buffer.from(encoded.startsWith("safe:") ? encoded.slice("safe:".length) : encoded, "base64");
        payload = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(encrypted) : Buffer.from(encrypted).toString();
      }
      if (!payload) return null;
      this.sessionCache.set(accountId, payload);
      return payload || null;
    } catch (error) {
      const detail = { accountId, encryptionAvailable: safeStorage.isEncryptionAvailable(), message: error instanceof Error ? error.message : String(error) };
      console.error("session load failed", detail);
      try { appendFileSync(join(app.getPath("userData"), "logs", "app.log"), `${JSON.stringify({ time: new Date().toISOString(), event: "session_load_failed", ...detail })}\n`, { encoding: "utf8" }); } catch { /* diagnostics must not break file access */ }
      // Older builds could write base64 JSON while DPAPI was unavailable. Keep
      // those sessions usable and migrate them to encrypted storage on read.
      if (encoded) {
        try {
          const legacy = Buffer.from(encoded, "base64").toString("utf8");
          const parsed = JSON.parse(legacy) as { providerId?: string };
          if (parsed && typeof parsed === "object" && typeof parsed.providerId === "string") {
            this.saveSession(accountId, legacy);
            return legacy;
          }
        } catch { /* not a legacy plaintext session */ }
      }
      return null;
    }
  }
  private readState(): AppState {
    if (!existsSync(this.statePath)) return initialState;
    try {
      const saved = { ...initialState, ...JSON.parse(readFileSync(this.statePath, "utf8")) } as AppState;
      if (!Array.isArray(saved.transferQueue)) saved.transferQueue = [];
      // Remove the old UI demo data. Real accounts never use the demo- prefix.
      const accounts = saved.accounts.filter((account) => !account.id.startsWith("demo-"));
      const demoIds = new Set(saved.accounts.filter((account) => account.id.startsWith("demo-")).map((account) => account.id));
      const state = {
        ...saved,
        accounts,
        files: saved.files.filter((file) => !demoIds.has(file.accountId)),
        shareQueue: saved.shareQueue.filter((file) => !demoIds.has(file.accountId)),
        transferQueue: saved.transferQueue.filter((file) => !demoIds.has(file.accountId)),
      };
      if (demoIds.size) writeFileSync(this.statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
      return state;
    } catch { return initialState; }
  }
  private persist(): void { writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), { mode: 0o600 }); }
}

function runWindowsDpapi(mode: "protect" | "unprotect", input: string): string | null {
  if (process.platform !== "win32") return null;
  const script = mode === "protect"
    ? "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$raw=[Console]::In.ReadToEnd();$bytes=[Convert]::FromBase64String($raw);$out=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($out))"
    : "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$raw=[Console]::In.ReadToEnd();$bytes=[Convert]::FromBase64String($raw);$out=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($out))";
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || result.error) return null;
  const output = String(result.stdout || "").trim();
  return output || null;
}

function protectWithWindowsDpapi(payload: string): string | null {
  return runWindowsDpapi("protect", Buffer.from(payload, "utf8").toString("base64"));
}

function unprotectWithWindowsDpapi(encoded: string): string | null {
  const output = runWindowsDpapi("unprotect", encoded);
  if (!output) return null;
  try { return Buffer.from(output, "base64").toString("utf8") || null; } catch { return null; }
}
