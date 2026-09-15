/**
 * Server-side session orchestration (arch §3.4/§2.1 `server/sessionService.ts`).
 *
 * This is the HTTP/Web counterpart of the account/session glue that used to
 * live in `electron/main.ts`. It keeps three invariants that the desktop app
 * learned the hard way (see `electron/sessionOwnership.ts` + `browser.ts`):
 *
 *   1. **Ownership first** — before any session is used it is checked against
 *      the account it belongs to; bad entries are dropped, not used.
 *   2. **Account-level serial queue** — anything that navigates the shared
 *      hidden page / restores a session for `accountId` runs sequentially per
 *      account, so concurrent HTTP calls cannot steal each other's navigation.
 *   3. **Refresh-writeback discipline** — after a request, the freshly rotated
 *      payload is written back (`runWithSession`), so stale tokens never
 *      overwrite fresh ones.
 */

import { createHash } from "node:crypto";
import { LocalStore } from "./store.js";
import {
  captureProviderSession,
  getActiveSessionPayload,
  logoutProviderSession,
  validateProviderSession,
  type CapturedProviderSession,
} from "../electron/browser.js";
import { providerNames } from "../electron/providers/index.js";
import { sessionBelongsToProvider, sessionOwner } from "../electron/sessionOwnership.js";
import type { Account, AppState, ProviderId } from "../electron/types.js";

export class SessionService {
  private readonly store: LocalStore;
  /** accountId → FIFO of queued promises (per-account serial queue). */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(store: LocalStore) {
    this.store = store;
  }

  /* ------------------------------------------------------------- state ---- */

  getState(): AppState {
    return this.store.getState();
  }

  setState(state: AppState): AppState {
    return this.store.setState(state);
  }

  getAccount(accountId: string): Account | undefined {
    return this.store.getState().accounts.find((item) => item.id === accountId);
  }

  loadSession(accountId: string): string | null {
    const session = this.store.loadSession(accountId);
    if (session) return session;
    const state = this.store.getState();
    const account = state.accounts.find((item) => item.id === accountId);
    if (account && account.status === "connected") {
      account.status = "expired";
      account.updatedAt = new Date().toISOString();
      this.store.setState(state);
    }
    return null;
  }

  setAccountStatus(accountId: string, status: Account["status"]): AppState {
    const state = this.store.getState();
    const account = state.accounts.find((item) => item.id === accountId);
    if (!account) return state;
    state.accounts = state.accounts.map((item) => (item.id === accountId ? { ...item, status, updatedAt: new Date().toISOString() } : item));
    return this.store.setState(state);
  }

  isAuthenticationError(error: unknown): boolean {
    // 会话缺失 / 请先登录 也算“认证语义”，好让网关把这些归到 401/SESSION_MISSING。
    return /请先登录|尚未登录|请登录|未登录|需要登录|会话缺失|会话不存在|重新登录|登录已失效|登录已过期|令牌不存在|accesstokeninvalid|unauthori[sz]ed/i.test(error instanceof Error ? error.message : String(error));
  }

  /* ------------------------------------------------------------- boot ---- */

  /**
   * Startup reconciliation copied from desktop `main.ts`: mark sessions whose
   * owner does not match as expired, mark stale queued/running tasks as
   * interrupted (the server interpreter takes over from a fresh boot).
   */
  boot(): { staleTasks: number; ownerMismatches: number } {
    const state = this.store.getState();
    let changed = false;
    let ownerMismatches = 0;
    for (const account of state.accounts) {
      const session = this.store.loadSession(account.id);
      if (session && !sessionBelongsToProvider(session, account.providerId)) {
        const sessionProvider: string | null = sessionOwner(session);
        this.store.deleteSession(account.id);
        account.status = "expired";
        account.updatedAt = new Date().toISOString();
        changed = true;
        ownerMismatches += 1;
        continue;
      }
      if (account.status !== "connected") continue;
      if (!session) {
        account.status = "expired";
        account.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    let staleTasks = 0;
    for (const task of state.tasks) {
      if (task.status !== "queued" && task.status !== "running" && task.status !== "retrying" && task.status !== "paused") continue;
      task.status = "interrupted";
      task.updatedAt = new Date().toISOString();
      staleTasks += 1;
    }
    if (changed || staleTasks > 0) this.store.setState(state);
    return { staleTasks, ownerMismatches };
  }

  /* --------------------------------------------------- account lifecycle -- */

  async saveCapturedAccount(providerId: ProviderId, session: CapturedProviderSession): Promise<Account> {
    const now = new Date().toISOString();
    const identityKey = session.userName || session.accountName || session.driveId || JSON.stringify((session.cookies || []).map((cookie) => {
      const item = cookie as { name?: string; value?: string };
      return [item.name, item.value];
    }));
    const fingerprint = createHash("sha256").update(`${providerId}:${identityKey}`).digest("hex").slice(0, 20);
    const accountId = `${providerId}-${fingerprint}`;
    const identity = session as { accountName?: string; userName?: string; driveId?: string };
    const account: Account = {
      id: accountId,
      providerId,
      displayName: identity.accountName || identity.userName || `${providerNames[providerId]}账号`,
      nickname: identity.userName || "扫码登录",
      status: "connected",
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveSession(account.id, JSON.stringify(session));
    const state = this.store.getState();
    const existing = state.accounts.find((item) => item.id === account.id);
    state.accounts = existing
      ? state.accounts.map((item) => (item.id === account.id ? { ...item, status: "connected", updatedAt: now } : item))
      : [...state.accounts, account];
    this.store.setState(state);
    return existing ? state.accounts.find((item) => item.id === account.id) as Account : account;
  }

  async captureProviderSessionSafe(providerId: ProviderId): Promise<CapturedProviderSession> {
    return await captureProviderSession(providerId);
  }

  async logoutAccount(accountId: string): Promise<AppState> {
    const account = this.store.getState().accounts.find((item) => item.id === accountId);
    if (account) await logoutProviderSession(account.providerId);
    this.store.deleteSession(accountId);
    const state = this.store.getState();
    state.accounts = state.accounts.filter((item) => item.id !== accountId);
    state.files = state.files.filter((file) => file.accountId !== accountId);
    state.shareQueue = state.shareQueue.filter((file) => file.accountId !== accountId);
    state.transferQueue = state.transferQueue.filter((file) => file.accountId !== accountId);
    this.store.setState(state);
    return state;
  }

  async validateAccount(accountId: string): Promise<{ state: AppState; status: Account["status"]; message: string }> {
    const account = this.store.getState().accounts.find((item) => item.id === accountId);
    if (!account) throw new Error("账号不存在或已移除");
    const session = this.loadSession(accountId);
    if (!session) {
      const next = this.setAccountStatus(accountId, "expired");
      return { state: next, status: "expired", message: `${providerNames[account.providerId]}登录已失效，请重新登录` };
    }
    try {
      const refreshed = await validateProviderSession(account.providerId, session, accountId);
      this.store.saveSession(accountId, refreshed);
      const next = this.setAccountStatus(accountId, "connected");
      return { state: next, status: "connected", message: `${providerNames[account.providerId]}连接有效` };
    } catch (error) {
      const message = error instanceof Error ? error.message : "会话校验请求失败";
      const expired = /登录已失效|重新登录|令牌不存在|会话数据无效|accesstokeninvalid|unauthori[sz]ed/i.test(message);
      const status = expired ? "expired" : "error";
      const next = this.setAccountStatus(accountId, status);
      return { state: next, status, message: expired ? `${providerNames[account.providerId]}登录已失效，请重新登录` : `${providerNames[account.providerId]}连接验证失败，请检查网络后重试` };
    }
  }

  /* ------------------------------------------- serial queue + write-back -- */

  /**
   * Run `fn` for `accountId` inside its per-account serial queue and, after it
   * settles, write back any freshly rotated session payload. Returns the
   * function's value, or throws the function's error.
   */
  async runWithSession<T>(accountId: string, fn: (payload: string) => Promise<T>): Promise<T> {
    return this.enqueue(accountId, async () => {
      const payload = this.loadSession(accountId);
      if (!payload) throw new Error("账号会话不存在，请重新登录");
      const result = await fn(payload);
      const refreshed = getActiveSessionPayload(accountId);
      if (refreshed && accountId) this.store.saveSession(accountId, refreshed);
      return result;
    });
  }

  /** Enqueue work for an account Id in FIFO order. */
  enqueue<T>(accountId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(accountId) || Promise.resolve();
    const run = prev.then(task, task);
    this.queues.set(accountId, run.catch(() => undefined));
    const cleanup = () => {
      if (this.queues.get(accountId) === run) this.queues.delete(accountId);
    };
    run.then(cleanup, cleanup);
    return run;
  }

  /* ------------------------------------------------------- helpers -------- */

  /** Read-only session load + ownership guard (throws if owner mismatch). */
  loadSessionChecked(accountId: string, providerId: ProviderId): string {
    const session = this.loadSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    if (!sessionBelongsToProvider(session, providerId)) {
      throw new Error(`${providerNames[providerId]}登录已失效，请重新登录`);
    }
    return session;
  }
}