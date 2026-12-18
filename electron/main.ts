import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray } from "electron";
import { createHash } from "node:crypto";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { LocalStore } from "./storage.js";
import { captureProviderSession, cancelProviderShare, cancelProviderShares, connectBrowser, createProviderShare, expandUploadPaths, getActiveSessionPayload, importYun139Credential, listProviderFiles, listProviderShares, loginLog, logoutProviderSession, mutateProviderFile, openProviderLogin, providerAccountInfo, transferProviderFile, transferProviderFileToTargets, uploadLocalPathsToProvider, uploadProviderFile, validateProviderSession, type LoginStatus } from "./browser.js";
import { providerNames } from "./providers/index.js";
import { sessionBelongsToProvider, sessionOwner } from "./sessionOwnership.js";
import { onXgjStatusChange, xgjApplyPostscript, xgjCopyConsignSetting, xgjLoginFrame, xgjLoginInput, xgjLogout, xgjOpenLogin, xgjReadConfig, xgjReadConsigns, xgjSaveConfig, xgjStatus } from "./xgjSync.js";
import { checkShareHealthBatch, type HealthCheckRequest } from "./shareHealth.js";
import type { ProviderId, ShareHealthResult } from "./types.js";

const hasSingleInstance = app.requestSingleInstanceLock();
if (!hasSingleInstance) app.quit();

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let store: LocalStore;
let isQuitting = false;
const debugPort = 9222;

/**
 * 闲管家的签名 WASM 会检测自动化特征：`navigator.webdriver === true` 时它**不报错**，
 * 只是安静地返回一个假签名 `"emsc"`，于是每一个接口都回「安全验证失败」、页面整片白屏，
 * 看起来极像"登录失效"。关掉 Chromium 的 AutomationControlled 特性即可 ——
 * 这个开关**必须在 app ready 之前**加上，之后再加就晚了。
 *
 * 顺带一提：Electron 默认并不会打开它（实测 `navigator.webdriver` 就是 false），
 * 但这里显式关掉，免得将来某个调试开关或命令行参数把它带起来。
 */
app.commandLine.appendSwitch("disable-blink-features", "AutomationControlled");

/**
 * Remove temp files left behind by a transfer that was killed mid-download.
 *
 * A transfer streams the source file into `%TEMP%\cloudbridge-<uuid>-<name>` and
 * deletes it in a `finally`, which never runs when the process dies. Nothing can
 * resume such a partial file (the provider download link is single-use), so they
 * are pure disk waste — and on a throttled account that waste can be gigabytes.
 * The single-instance lock guarantees no other instance is downloading here.
 */
function cleanStaleTransferTempFiles(): void {
  try {
    const tempDir = app.getPath("temp");
    let removed = 0;
    for (const entry of readdirSync(tempDir)) {
      if (!entry.startsWith("cloudbridge-")) continue;
      const full = join(tempDir, entry);
      try {
        if (!statSync(full).isFile()) continue;
        unlinkSync(full);
        removed += 1;
      } catch { /* a locked or already removed file is not worth reporting */ }
    }
    if (removed) loginLog("startup_temp_cleanup", { removed });
  } catch (error) {
    loginLog("startup_temp_cleanup_failed", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
  }
}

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
    const session = store.loadSession(account.id);
    // 归属自检对**所有**账号都做，不能只在 connected 上做：被写坏的条目往往正卡在 error
    // 状态上（校验一直失败），只查 connected 恰好会漏掉它，脏数据就一直躺在盘上。
    if (session && !sessionBelongsToProvider(session, account.providerId)) {
      // 历史版本存在一个竞态：阿里云 restore 的 1~2 秒窗口里，并发的
      // getActiveSessionPayload(别的账号键) 会读到错配的会话，把阿里云的凭据写进夸克的
      // 存储键（详见 browser.ts 的 activateSession）。这种条目既用不了也修不回来，留着只会
      // 让每次校验都报一句看不懂的 request_failed —— 直接丢掉并把账号标成需要重新登录。
      const sessionProvider: string | null = sessionOwner(session);
      store.deleteSession(account.id);
      account.status = "expired";
      account.updatedAt = new Date().toISOString();
      startupStateChanged = true;
      loginLog("startup_session_owner_mismatch", { accountId: account.id, accountProvider: account.providerId, sessionProvider });
      continue;
    }
    if (account.status !== "connected") continue;
    if (!session) {
      account.status = "expired";
      account.updatedAt = new Date().toISOString();
      startupStateChanged = true;
    }
  }
  if (startupStateChanged) store.setState(startupState);
  // The transfer/share loops live in the renderer, so nothing survives a
  // restart. Any task still marked queued/running/retrying/paused on disk is
  // stale: flag it as interrupted so the task centre never shows a "running"
  // row that is not actually moving, and so the renderer can offer to continue
  // it from the plan that was persisted before the first download.
  let staleTaskCount = 0;
  for (const task of startupState.tasks) {
    if (task.status !== "queued" && task.status !== "running" && task.status !== "retrying" && task.status !== "paused") continue;
    task.status = "interrupted";
    task.updatedAt = new Date().toISOString();
    staleTaskCount += 1;
  }
  if (staleTaskCount) {
    store.setState(startupState);
    loginLog("startup_tasks_interrupted", { count: staleTaskCount });
  }
  cleanStaleTransferTempFiles();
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
    }, sendStatus, (qr) => mainWindow?.webContents.send("account:login-qr", qr));
    sendStatus({ providerId, state: "waiting", message: `${providerNames[providerId]}二维码已打开，等待扫码确认` });
    return true;
  });
  // 中国移动云盘专用：粘贴 Authorization 凭据登录。不走登录窗口（官方登录页被短信
  // 验证码 + 阿里云滑块锁死，扫码也没有可直调的二维码接口）。凭据由渲染层弹窗收集。
  ipcMain.handle("yun139:import-credential", async (_event, raw: string) => {
    const session = await importYun139Credential(raw);
    const account = await saveCapturedAccount("yun139", session);
    if (!account) throw new Error("中国移动云盘账号保存失败");
    loginLog("account_saved_after_credential", { providerId: "yun139", accountId: account.id });
    mainWindow?.webContents.send("account:captured", account);
    try {
      const count = await syncCapturedRoot("yun139", account.id, session);
      mainWindow?.webContents.send("account:login-status", { providerId: "yun139", state: "success", message: `中国移动云盘登录成功，已读取 ${count} 个根目录项目` });
    } catch (error) {
      const message = error instanceof Error ? error.message : "文件列表读取失败";
      mainWindow?.webContents.send("account:login-status", { providerId: "yun139", state: "error", message: `中国移动云盘已保存凭据，但文件列表读取失败：${message}` });
    }
    return account;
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
    state.transferQueue = state.transferQueue.filter((file) => file.accountId !== accountId);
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
      const expired = /登录已失效|重新登录|令牌不存在|会话数据无效|accesstokeninvalid|unauthori[sz]ed/i.test(message);
      const status = expired ? "expired" as const : "error" as const;
      const next = setAccountStatus(accountId, status);
      loginLog("account_validation", { providerId: account.providerId, accountId, status, message: expired ? "authentication_failed" : "request_failed" });
      return { state: next, status, message: expired ? `${providerNames[account.providerId]}登录已失效，请重新登录` : `${providerNames[account.providerId]}连接验证失败，请检查网络后重试` };
    }
  });
  /**
   * 读某个账号的账号信息：容量占用（侧栏的"所有云盘合计"与右栏「当前账号」卡的容量条）
   * 与会员等级（「当前账号」卡上的那个标志）。
   *
   * 刻意**不**因为一次读取失败就把账号标成 expired：这是"顺带显示的附加信息"，
   * 任何一家接口偶发 5xx 都会让它失败；账号状态该由真实凭据校验（account:validate）
   * 和文件列表这条主链决定。失败原因如实返回，界面点名展示并提供重试。
   *
   * 会员等级读不到时 `membership` 为 null（主进程内部已经吞掉异常并记日志），
   * 只有容量失败才会走到下面的 catch。
   */
  ipcMain.handle("account:info", async (_event, accountId: string) => {
    const account = store.getState().accounts.find((item) => item.id === accountId);
    if (!account) return { ok: false as const, message: "账号不存在或已移除" };
    const session = loadAccountSession(accountId);
    if (!session) return { ok: false as const, message: `${providerNames[account.providerId]}登录已失效，请重新登录` };
    // 边界不变量：读凭据前先确认这份会话真的属于这个账号键，否则宁可报失效也不要用
    // 别的账号的令牌去打接口（历史上夸克键里躺过阿里云会话，见 sessionOwnership.ts）。
    if (!sessionBelongsToProvider(session, account.providerId)) {
      loginLog("storage_session_owner_mismatch", { accountId, accountProvider: account.providerId });
      return { ok: false as const, message: `${providerNames[account.providerId]}登录已失效，请重新登录` };
    }
    try {
      const result = await providerAccountInfo(account.providerId, session, accountId);
      if (result.sessionPayload) store.saveSession(accountId, result.sessionPayload);
      loginLog("account_info", {
        providerId: account.providerId,
        accountId,
        total: result.storage?.total ?? null,
        used: result.storage?.used ?? null,
        membership: result.membership?.kind ?? null,
        membershipCode: result.membership?.code ?? null,
      });
      return { ok: true as const, storage: result.storage, membership: result.membership };
    } catch (error) {
      const message = error instanceof Error ? error.message : "账号信息读取请求失败";
      loginLog("account_info_error", { providerId: account.providerId, accountId, message: message.slice(0, 200) });
      return { ok: false as const, message };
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
  ipcMain.handle("files:expand-upload-paths", async (_event, input: { paths: string[] }) => {
    // Expansion is separated from the upload so the renderer can persist a
    // per-file plan (and therefore a truthful file count) before the first byte
    // moves, exactly like the transfer flow does.
    const result = await expandUploadPaths(input.paths || []);
    loginLog("upload_paths_scan", { requested: (input.paths || []).length, entries: result.entries.length, truncated: result.truncated });
    return result;
  });
  ipcMain.handle("files:upload-paths", async (_event, providerId: ProviderId, input: import("./browser.js").ProviderUploadPathsInput, accountId: string) => {
    const session = loadAccountSession(accountId);
    if (!session) throw new Error(`${providerNames[providerId]}账号会话不存在，请重新登录`);
    try {
      const result = await uploadLocalPathsToProvider(providerId, input, session, accountId, (progress) => {
        mainWindow?.webContents.send("files:upload-progress", { taskId: input.taskId, providerId, accountId, ...progress });
      });
      const refreshedSession = getActiveSessionPayload(accountId);
      if (refreshedSession) store.saveSession(accountId, refreshedSession);
      return result;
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
  ipcMain.handle("files:transfer-batch", async (_event, input: import("./browser.js").ProviderTransferBatchInput) => {
    const sourceSession = loadAccountSession(input.sourceAccountKey);
    if (!sourceSession) throw new Error("转存所需的源账号会话不存在，请重新登录");
    const targets = input.targets.map((target) => {
      const session = loadAccountSession(target.targetAccountKey);
      if (!session) throw new Error("转存所需的目标账号会话不存在，请重新登录");
      return { ...target, targetSessionPayload: session };
    });
    try {
      const result = await transferProviderFileToTargets({ ...input, sourceSessionPayload: sourceSession, targets }, (progress) => {
        mainWindow?.webContents.send("files:upload-progress", {
          taskId: input.taskId,
          providerId: progress.targetProviderId || input.sourceProviderId,
          accountId: progress.targetAccountKey || input.sourceAccountKey,
          ...progress,
        });
      });
      for (const accountKey of [input.sourceAccountKey, ...input.targets.map((target) => target.targetAccountKey)]) {
        const refreshed = getActiveSessionPayload(accountKey);
        if (refreshed) store.saveSession(accountKey, refreshed);
      }
      for (const failure of result.failures) {
        loginLog("transfer_error", { sourceProviderId: input.sourceProviderId, targetAccountKey: failure.targetAccountKey, sourceAccountKey: input.sourceAccountKey, message: failure.message.slice(0, 200) });
        if (isAuthenticationError(new Error(failure.message))) setAccountStatus(failure.targetAccountKey, "expired");
      }
      return result;
    } catch (error) {
      if (isAuthenticationError(error)) setAccountStatus(input.sourceAccountKey, "expired");
      loginLog("transfer_error", { sourceProviderId: input.sourceProviderId, sourceAccountKey: input.sourceAccountKey, targetCount: targets.length, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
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
  /**
   * 「一键取消失效分享」：一次处理多个账号的批量目标。
   *
   * 串行处理每个目标，不 `Promise.all`：阿里/夸克的会话恢复要独占同一个隐藏窗口，
   * 并发跑只会互相把窗口导航走（这正是当初并行刷新踩过的坑，见 listProviderShares 的注释），
   * 而每个目标的分享数量本来就不大。单个账号失败不影响其它账号继续清。
   */
  ipcMain.handle("share:cancel-batch", async (_event, targets: import("./types.js").ShareCancelTarget[]) => {
    const outcome: import("./types.js").ShareCancelOutcome = { canceled: [], failures: [] };
    for (const target of targets || []) {
      const shareIds = (target?.shareIds || []).filter((id) => typeof id === "string" && id);
      if (!shareIds.length) continue;
      const failAll = (message: string) => {
        outcome.failures.push(...shareIds.map((shareId) => ({ accountId: target.accountId, providerId: target.providerId, shareId, message })));
      };
      const session = loadAccountSession(target.accountId);
      if (!session) {
        failAll(`${providerNames[target.providerId]}账号会话不存在，请重新登录`);
        continue;
      }
      try {
        const result = await cancelProviderShares(target.providerId, shareIds, session, target.accountId);
        const refreshedSession = getActiveSessionPayload(target.accountId);
        if (refreshedSession) store.saveSession(target.accountId, refreshedSession);
        outcome.canceled.push(...result.canceled.map((shareId) => ({ accountId: target.accountId, shareId })));
        for (const failure of result.failures) {
          // 逐条失败里也藏着登录态失效（同一批里第一条就 401）→ 与 transfer-batch 同样的处理。
          if (isAuthenticationError(new Error(failure.message))) setAccountStatus(target.accountId, "expired");
          loginLog("share_cancel_error", { providerId: target.providerId, accountId: target.accountId, message: failure.message.slice(0, 200) });
          outcome.failures.push({ accountId: target.accountId, providerId: target.providerId, shareId: failure.shareId, message: failure.message });
        }
      } catch (error) {
        // 整批都没发出去（会话失效 / 隐藏窗口不可用）→ 该账号这一批全记失败，其它账号不受影响。
        if (isAuthenticationError(error)) setAccountStatus(target.accountId, "expired");
        const message = error instanceof Error ? error.message : "取消分享失败";
        loginLog("share_cancel_error", { providerId: target.providerId, accountId: target.accountId, batch: true, message: message.slice(0, 200) });
        failAll(message);
      }
    }
    return outcome;
  });
  /**
   * 「分享链接健康度检查」：主动探测一批分享链接现在能否从外部访问。
   *
   * 与 `share:list` 同一套会话纪律：按账号会话缺失 → 抛（外层标 expired）；但**探测失败本身
   * 不抛**—— 单条网络错误/未知码/拿不准都在 shareHealth.ts 里归 `unknown` 结果返回，健康
   * 检查不该因为一条链接查不出来就把整批打断。
   */
  const runHealthCheck = async (targets: Array<{ providerId: ProviderId; accountId: string; shareId: string; url?: string; passcode?: string }>): Promise<ShareHealthResult[]> => {
    const sessions = new Map<string, string>();
    const requests: HealthCheckRequest[] = [];
    for (const target of targets || []) {
      if (!target || !target.shareId) continue;
      let payload = sessions.get(target.accountId);
      if (payload === undefined) {
        const loaded = loadAccountSession(target.accountId);
        if (!loaded) throw new Error(`${providerNames[target.providerId]}账号会话不存在，请重新登录`);
        payload = loaded;
        sessions.set(target.accountId, payload);
      }
      requests.push({ providerId: target.providerId, accountId: target.accountId, shareId: target.shareId, url: target.url, passcode: target.passcode, sessionPayload: payload });
    }
    const results = await checkShareHealthBatch(requests);
    for (const accountId of sessions.keys()) {
      const refreshed = getActiveSessionPayload(accountId);
      if (refreshed) store.saveSession(accountId, refreshed);
    }
    return results;
  };
  const wrapHealthErrors = async (targets: Array<{ providerId: ProviderId; accountId: string; shareId: string; url?: string; passcode?: string }>): Promise<ShareHealthResult[]> => {
    try {
      return await runHealthCheck(targets || []);
    } catch (error) {
      // 只有"账号会话缺失"才抛到这里；探测失败本身不走这条（已归 unknown 结果）。
      const accountId = targets?.[0]?.accountId || (targets || [])[0]?.accountId;
      if (isAuthenticationError(error) && accountId) setAccountStatus(accountId, "expired");
      throw error;
    }
  };
  ipcMain.handle("share:health-check-batch", async (_event, targets: import("./types.js").ShareHealthCheckTarget[]) => {
    return await wrapHealthErrors(targets || []);
  });
  ipcMain.handle("share:health-check", async (_event, record: import("./types.js").ShareHealthCheckTarget, accountId?: string) => {
    const target = { ...(record || {}), accountId: accountId || record?.accountId } as import("./types.js").ShareHealthCheckTarget;
    const results = await wrapHealthErrors(target?.shareId ? [target] : []);
    return results[0];
  });
  /**
   * 闲管家（goofish.pro）发货附言同步。
   *
   * 它跟四家网盘那套账号/任务模型是**两回事**：没有账号条目、不参与任务中心、
   * 登录态落在自己的持久化分区里（`persist:xgj`）。所以这里只做一层薄转发，
   * 真正的逻辑（隐藏窗口、webpack 注入、状态机）都在 electron/xgjSync.ts。
   *
   * 状态变化走事件而不是轮询：登录窗口是用户自己在里面操作几分钟的，把那个时长
   * 挂在一次 IPC 上会让界面一直转圈。
   */
  onXgjStatusChange((status) => mainWindow?.webContents.send("xgj:status-changed", status));
  ipcMain.handle("xgj:status", () => xgjStatus());
  // 登录窗口跑的是一张无头页面（electron/pwWindow.ts 的 facade），没有屏幕可显示，
  // 所以"打开窗口"= 把画面推给渲染层；渲染层再把点击/输入发回来，凑成一个小型远程窗口。
  ipcMain.handle("xgj:open-login", () => xgjOpenLogin((frame) => mainWindow?.webContents.send("xgj:login-frame", frame)));
  ipcMain.handle("xgj:login-frame", () => xgjLoginFrame());
  ipcMain.handle("xgj:login-input", (_event, input) => xgjLoginInput(input));
  ipcMain.handle("xgj:logout", () => xgjLogout());
  ipcMain.handle("xgj:config", () => xgjReadConfig());
  ipcMain.handle("xgj:config-save", (_event, config) => xgjSaveConfig(config));
  ipcMain.handle("xgj:read", () => xgjReadConsigns());
  ipcMain.handle("xgj:apply", (_event, items) => xgjApplyPostscript(items || []));
  ipcMain.handle("xgj:copy", (_event, productIds: number[], postscript: string) =>
    xgjCopyConsignSetting(Array.isArray(productIds) ? productIds.map(Number).filter(Boolean) : [], String(postscript || "")));
  ipcMain.handle("external:open", (_event, url: string) => shell.openExternal(url));
  app.on("activate", () => mainWindow?.show());
});

app.on("second-instance", () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
});

app.on("window-all-closed", () => { /* tray keeps the background task host alive */ });
