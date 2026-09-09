import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray } from "electron";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { LocalStore } from "./storage.js";
import { captureProviderSession, cancelProviderShare, connectBrowser, createProviderShare, getActiveSessionPayload, listProviderFiles, listProviderShares, loginLog, logoutProviderSession, mutateProviderFile, openProviderLogin, transferProviderFile, uploadProviderFile, validateProviderSession, type LoginStatus } from "./browser.js";
import { providerNames } from "./providers/index.js";
import type { ProviderId } from "./types.js";

const hasSingleInstance = app.requestSingleInstanceLock();
if (!hasSingleInstance) app.quit();

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let store: LocalStore;
let isQuitting = false;
const debugPort = 9222;

function createWindow(): void {
  mainWindow = new BrowserWindow({ width: 1440, height: 900, minWidth: 1120, minHeight: 720, backgroundColor: "#f5f7fb", title: "云桥", webPreferences: { preload: join(app.getAppPath(), "dist-electron-preload/preload.js"), contextIsolation: true, nodeIntegration: false } });
  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    console.error("renderer did-fail-load", { errorCode, errorDescription, validatedURL });
  });
  mainWindow.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    if (level >= 2) console.error("renderer console", { level, message, line, sourceId });
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error("renderer process gone", details);
  });
  if (process.env.VITE_DEV_SERVER_URL) void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL); else void mainWindow.loadFile(join(app.getAppPath(), "dist/index.html"));
  mainWindow.on("close", (event) => { if (!isQuitting) { event.preventDefault(); mainWindow?.hide(); } });
}

function createTray(): void {
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip("云桥 CloudBridge");
  tray.setContextMenu(Menu.buildFromTemplate([{ label: "打开云桥", click: () => mainWindow?.show() }, { type: "separator" }, { label: "退出", click: () => { isQuitting = true; app.quit(); } }]));
  tray.on("double-click", () => mainWindow?.show());
}

if (!hasSingleInstance) throw new Error("云桥已有实例正在运行");

app.whenReady().then(() => {
  loginLog("app_ready", { appPath: app.getAppPath(), userData: app.getPath("userData") });
  Menu.setApplicationMenu(null);
  store = new LocalStore();
  // Keep stale account rows visible, but mark them expired when DPAPI cannot
  // decrypt their session. Otherwise every operation fails later as if the
  // provider API were broken.
  const startupState = store.getState();
  let startupStateChanged = false;
  for (const account of startupState.accounts) {
    if (account.status !== "connected") continue;
    if (!store.loadSession(account.id)) {
      account.status = "expired";
      account.updatedAt = new Date().toISOString();
      startupStateChanged = true;
    }
  }
  if (startupStateChanged) store.setState(startupState);
  const loadAccountSession = (accountId: string): string | null => {
    const session = store.loadSession(accountId);
    if (session) return session;
    const state = store.getState();
    const account = state.accounts.find((item) => item.id === accountId);
    if (account && account.status === "connected") {
      account.status = "expired";
      account.updatedAt = new Date().toISOString();
      store.setState(state);
    }
    return null;
  };
  const setAccountStatus = (accountId: string, status: import("./types.js").Account["status"]) => {
    const state = store.getState();
    const account = state.accounts.find((item) => item.id === accountId);
    if (!account) return state;
    state.accounts = state.accounts.map((item) => item.id === accountId ? { ...item, status, updatedAt: new Date().toISOString() } : item);
    return store.setState(state);
  };
  const isAuthenticationError = (error: unknown) => /登录.*(?:失效|过期)|重新登录|令牌不存在|accesstokeninvalid|unauthori[sz]ed|未登录/i.test(error instanceof Error ? error.message : String(error));
  createWindow();
  createTray();
  ipcMain.handle("state:get", () => store.getState());
  ipcMain.handle("state:set", (_event, state) => {
    if (!state || typeof state !== "object" || !Array.isArray((state as { accounts?: unknown }).accounts) || !Array.isArray((state as { tasks?: unknown }).tasks)) throw new Error("本地状态格式无效");
    return store.setState(state);
  });
  ipcMain.handle("browser:connect", async (_event, port = debugPort) => { await connectBrowser(Number(port)); return true; });
  const saveCapturedAccount = async (providerId: ProviderId, session: Awaited<ReturnType<typeof captureProviderSession>>) => {
    const now = new Date().toISOString();
    const identityKey = session.userName || session.accountName || session.driveId || JSON.stringify((session.cookies || []).map((cookie) => {
      const item = cookie as { name?: string; value?: string };
      return [item.name, item.value];
    }));
    const fingerprint = createHash("sha256").update(`${providerId}:${identityKey}`).digest("hex").slice(0, 20);
    const accountId = `${providerId}-${fingerprint}`;
    const identity = session as { accountName?: string; userName?: string; driveId?: string };
    const account = { id: accountId, providerId, displayName: identity.accountName || identity.userName || `${providerNames[providerId]}账号`, nickname: identity.userName || "扫码登录", status: "connected" as const, createdAt: now, updatedAt: now };
    store.saveSession(account.id, JSON.stringify(session));
    const state = store.getState();
    const existing = state.accounts.find((item) => item.id === account.id);
    state.accounts = existing
      ? state.accounts.map((item) => item.id === account.id ? { ...item, status: "connected", updatedAt: now } : item)
      : [...state.accounts, account];
    store.setState(state);
    return existing ? state.accounts.find((item) => item.id === account.id) : account;
  };
  const syncCapturedRoot = async (providerId: ProviderId, accountId: string, session: Awaited<ReturnType<typeof captureProviderSession>>) => {
    const liveFiles = await listProviderFiles(providerId, "root", JSON.stringify(session), accountId);
    const state = store.getState();
    state.files = [...state.files.filter((file) => file.accountId !== accountId), ...liveFiles.map((file) => ({ ...file, accountId, parentId: "root" }))];
    store.setState(state);
    return liveFiles.length;
  };
  ipcMain.handle("browser:open-login", async (_event, providerId: ProviderId) => {
    const sendStatus = (status: LoginStatus) => mainWindow?.webContents.send("account:login-status", status);
    await openProviderLogin(providerId, async (session) => {
      const account = await saveCapturedAccount(providerId, session);
      if (!account) throw new Error(`${providerNames[providerId]}账号保存失败`);
      // Notify the renderer as soon as the credential is safely persisted.
      // Reading the first directory is a separate step and must not make a
      // successful QR login look like it did nothing.
      loginLog("account_saved_after_qr", { providerId, accountId: account.id });
      mainWindow?.webContents.send("account:captured", account);
      try {
        const count = await syncCapturedRoot(providerId, account.id, session);
        sendStatus({ providerId, state: "success", message: `${providerNames[providerId]}登录成功，已自动保存并读取 ${count} 个根目录项目` });
      } catch (error) {
        const message = error instanceof Error ? error.message : "文件列表读取失败";
        sendStatus({ providerId, state: "error", message: `${providerNames[providerId]}已登录，但文件列表读取失败：${message}` });
      }
    }, sendStatus);
    sendStatus({ providerId, state: "waiting", message: `${providerNames[providerId]}二维码已打开，等待扫码确认` });
    return true;
  });
  ipcMain.handle("account:capture", async (_event, providerId: ProviderId) => saveCapturedAccount(providerId, await captureProviderSession(providerId)));
  ipcMain.handle("account:logout", async (_event, accountId: string) => {
    const account = store.getState().accounts.find((item) => item.id === accountId);
    if (account) await logoutProviderSession(account.providerId);
    store.deleteSession(accountId);
    const state = store.getState();
    state.accounts = state.accounts.filter((account) => account.id !== accountId);
    state.files = state.files.filter((file) => file.accountId !== accountId);
    state.shareQueue = state.shareQueue.filter((file) => file.accountId !== accountId);
    store.setState(state);
    return state;
  });
  ipcMain.handle("account:validate", async (_event, accountId: string) => {
    const state = store.getState();
    const account = state.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error("账号不存在或已移除");
    const session = loadAccountSession(accountId);
    if (!session) {
      const next = setAccountStatus(accountId, "expired");
      return { state: next, status: "expired" as const, message: `${providerNames[account.providerId]}登录已失效，请重新登录` };
    }
    try {
      const refreshedSession = await validateProviderSession(account.providerId, session, accountId);
      store.saveSession(accountId, refreshedSession);
      const next = setAccountStatus(accountId, "connected");
      loginLog("account_validation", { providerId: account.providerId, accountId, status: "connected" });
      return { state: next, status: "connected" as const, message: `${providerNames[account.providerId]}连接有效` };
    } catch (error) {
      const message = error instanceof Error ? error.message : "会话校验请求失败";
      const expired = /登录已失效|重新登录|令牌不存在|accesstokeninvalid|unauthori[sz]ed/i.test(message);
      const status = expired ? "expired" as const : "error" as const;
      const next = setAccountStatus(accountId, status);
      loginLog("account_validation", { providerId: account.providerId, accountId, status, message: expired ? "authentication_failed" : "request_failed" });
      return { state: next, status, message: expired ? `${providerNames[account.providerId]}登录已失效，请重新登录` : `${providerNames[account.providerId]}连接验证失败，请检查网络后重试` };
    }
  });
  ipcMain.handle("files:list", async (_event, providerId: ProviderId, parentId: string, accountId?: string, providerParentId?: string) => {
    loginLog("files_ipc_start", { providerId, parentId, accountIdPresent: Boolean(accountId), providerParentIdPresent: Boolean(providerParentId) });
    try {
      const session = accountId ? loadAccountSession(accountId) : null;
      loginLog("session_load", { providerId, accountIdPresent: Boolean(accountId), sessionPresent: Boolean(session), sessionLength: session?.length || 0 });
      const result = await listProviderFiles(providerId, parentId, session || undefined, accountId || providerId, providerParentId);
      // providerRequest may rotate an Aliyun access token while listing. Save
      // the rotated session immediately so the next refresh/restart does not
      // fall back to the expired token from the previous request.
      const refreshedSession = getActiveSessionPayload(accountId);
      if (accountId && refreshedSession) store.saveSession(accountId, refreshedSession);
      loginLog("files_ipc_done", { providerId, parentId, count: result.length });
      return result;
    } catch (error) {
      loginLog("files_ipc_error", { providerId, parentId, message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
      throw error;
    }
  });
  ipcMain.handle("files:mutate", async (_event, providerId: ProviderId, operation: "delete" | "mkdir" | "rename" | "copy", input: { path: string; newPath?: string; newName?: string; fileId?: string; driveId?: string; parentFileId?: string; targetDriveId?: string; targetPath?: string; fileIds?: string[]; paths?: string[]; newNames?: string[] }, accountId?: string) => {
    loginLog("files_mutate_ipc_start", {
      providerId,
      operation,
      accountIdPresent: Boolean(accountId),
      pathLength: input.path?.length || 0,
      parentFileIdPresent: Boolean(input.parentFileId),
      parentFileIdLength: input.parentFileId?.length || 0,
    });
    try {
      const session = accountId ? loadAccountSession(accountId) : null;
      loginLog("session_load", { providerId, operation, accountIdPresent: Boolean(accountId), sessionPresent: Boolean(session), sessionLength: session?.length || 0 });
      await mutateProviderFile(providerId, operation, input, session || undefined, accountId || providerId);
      const refreshedSession = getActiveSessionPayload(accountId);
      if (accountId && refreshedSession) store.saveSession(accountId, refreshedSession);
      loginLog("files_mutate_ipc_done", { providerId, operation });
      return true;
    } catch (error) {
      loginLog("files_mutate_ipc_error", { providerId, operation, message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
      throw error;
    }
  });
  ipcMain.handle("files:pick", async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { title: "选择要上传的文件", properties: ["openFile", "multiSelections"] });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle("files:upload", async (_event, providerId: ProviderId, input: { filePath: string; parentId?: string; parentPath?: string; taskId?: string }, accountId: string) => {
    const session = loadAccountSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    try {
      await uploadProviderFile(providerId, input, session, accountId, (progress) => {
        mainWindow?.webContents.send("files:upload-progress", { taskId: input.taskId, providerId, accountId, ...progress });
      });
      const refreshedSession = getActiveSessionPayload(accountId);
      if (refreshedSession) store.saveSession(accountId, refreshedSession);
      return true;
    } catch (error) {
      if (isAuthenticationError(error)) setAccountStatus(accountId, "expired");
      loginLog("upload_error", { providerId, accountId, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
      throw error;
    }
  });
  ipcMain.handle("files:transfer", async (_event, input: import("./browser.js").ProviderTransferInput) => {
    const sourceSession = loadAccountSession(input.sourceAccountKey);
    const targetSession = loadAccountSession(input.targetAccountKey);
    if (!sourceSession || !targetSession) throw new Error("转存所需的源或目标账号会话不存在，请重新登录");
    try {
      await transferProviderFile({ ...input, sourceSessionPayload: sourceSession, targetSessionPayload: targetSession }, (progress) => {
        mainWindow?.webContents.send("files:upload-progress", { taskId: input.taskId, providerId: input.targetProviderId, accountId: input.targetAccountKey, ...progress });
      });
      const sourceRefreshed = getActiveSessionPayload(input.sourceAccountKey);
      const targetRefreshed = getActiveSessionPayload(input.targetAccountKey);
      if (sourceRefreshed) store.saveSession(input.sourceAccountKey, sourceRefreshed);
      if (targetRefreshed) store.saveSession(input.targetAccountKey, targetRefreshed);
      return true;
    } catch (error) {
      if (isAuthenticationError(error)) {
        setAccountStatus(input.sourceAccountKey, "expired");
        setAccountStatus(input.targetAccountKey, "expired");
      }
      loginLog("transfer_error", { sourceProviderId: input.sourceProviderId, targetProviderId: input.targetProviderId, sourceAccountKey: input.sourceAccountKey, targetAccountKey: input.targetAccountKey, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
      throw error;
    }
  });
  ipcMain.handle("share:create", async (_event, providerId: ProviderId, input: { file: import("./types.js").RemoteItem; expireDays: number; isPublic: boolean; password?: string }, accountId: string) => {
    const session = loadAccountSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    try {
      const result = await createProviderShare(providerId, input, session, accountId);
      const refreshedSession = getActiveSessionPayload(accountId);
      if (refreshedSession) store.saveSession(accountId, refreshedSession);
      return result;
    } catch (error) {
      if (isAuthenticationError(error)) setAccountStatus(accountId, "expired");
      throw error;
    }
  });
  ipcMain.handle("share:list", async (_event, providerId: ProviderId, accountId: string) => {
    const session = loadAccountSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    try {
      const result = await listProviderShares(providerId, session, accountId);
      const refreshedSession = getActiveSessionPayload(accountId);
      if (refreshedSession) store.saveSession(accountId, refreshedSession);
      return result;
    } catch (error) {
      if (isAuthenticationError(error)) setAccountStatus(accountId, "expired");
      throw error;
    }
  });
  ipcMain.handle("share:cancel", async (_event, providerId: ProviderId, shareId: string, accountId: string) => {
    const session = loadAccountSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    try {
      const result = await cancelProviderShare(providerId, shareId, session, accountId);
      const refreshedSession = getActiveSessionPayload(accountId);
      if (refreshedSession) store.saveSession(accountId, refreshedSession);
      return result;
    } catch (error) {
      if (isAuthenticationError(error)) setAccountStatus(accountId, "expired");
      throw error;
    }
  });
  ipcMain.handle("external:open", (_event, url: string) => shell.openExternal(url));
  app.on("activate", () => mainWindow?.show());
});

app.on("second-instance", () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
});

app.on("window-all-closed", () => { /* tray keeps the background task host alive */ });
