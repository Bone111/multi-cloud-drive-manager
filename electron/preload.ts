import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("cloudBridge", {
  getState: () => ipcRenderer.invoke("state:get"),
  setState: (state: unknown) => ipcRenderer.invoke("state:set", state),
  connectBrowser: (port?: number) => ipcRenderer.invoke("browser:connect", port),
  openLogin: (providerId: string) => ipcRenderer.invoke("browser:open-login", providerId),
  /**
   * 中国移动云盘登录：用户在自己浏览器登录 yun.139.com 后，把 authorization
   * （或整条 Cookie）粘贴进来。没有登录窗口、不用扫码、不用短信。
   */
  yun139Import: (credential: string) => ipcRenderer.invoke("yun139:import-credential", credential) as Promise<import("./types.js").Account>,
  captureAccount: (providerId: string) => ipcRenderer.invoke("account:capture", providerId),
  logoutAccount: (accountId: string) => ipcRenderer.invoke("account:logout", accountId),
  validateAccount: (accountId: string) => ipcRenderer.invoke("account:validate", accountId),
  // 容量与会员等级都是"顺带显示"的信息，失败不抛异常而是返回 {ok:false,message}，
  // 免得侧栏一个数字读不到就把整屏弹上错误通知。
  accountInfo: (accountId: string) => ipcRenderer.invoke("account:info", accountId) as Promise<{ ok: true; storage: import("./types.js").AccountStorage | null; membership: import("./types.js").AccountMembership | null } | { ok: false; message: string }>,
  onAccountCaptured: (callback: (account: import("./types.js").Account) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, account: import("./types.js").Account) => callback(account);
    ipcRenderer.on("account:captured", listener);
    return () => ipcRenderer.removeListener("account:captured", listener);
  },
  onLoginStatus: (callback: (status: import("./browser.js").LoginStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: import("./browser.js").LoginStatus) => callback(status);
    ipcRenderer.on("account:login-status", listener);
    return () => ipcRenderer.removeListener("account:login-status", listener);
  },
  // App.tsx subscribes to this unconditionally on mount. Electron shows the QR in a
  // dedicated login window (no account:login-qr IPC is emitted), so this is a no-op
  // subscription that keeps the renderer from crashing when the method is missing.
  onLoginQr: (callback: (qr: { providerId: string; image: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, qr: { providerId: string; image: string }) => callback(qr);
    ipcRenderer.on("account:login-qr", listener);
    return () => ipcRenderer.removeListener("account:login-qr", listener);
  },
  listFiles: (providerId: string, parentId: string, accountId?: string, providerParentId?: string) => ipcRenderer.invoke("files:list", providerId, parentId, accountId, providerParentId),
  mutateFile: (providerId: string, operation: string, input: { path: string; newPath?: string; newName?: string; fileId?: string; driveId?: string; parentFileId?: string; targetDriveId?: string; targetPath?: string; fileIds?: string[]; paths?: string[]; newNames?: string[] }, accountId?: string) => ipcRenderer.invoke("files:mutate", providerId, operation, input, accountId),
  createShare: (providerId: string, input: { file: import("./types.js").RemoteItem; expireDays: number; isPublic: boolean; password?: string }, accountId: string) => ipcRenderer.invoke("share:create", providerId, input, accountId),
  listShares: (providerId: string, accountId: string) => ipcRenderer.invoke("share:list", providerId, accountId),
  cancelShare: (providerId: string, shareId: string, accountId: string) => ipcRenderer.invoke("share:cancel", providerId, shareId, accountId),
  cancelShares: (targets: Array<import("./types.js").ShareCancelTarget>) => ipcRenderer.invoke("share:cancel-batch", targets),
  checkShareHealth: (record: import("./types.js").ShareHealthCheckTarget, accountId?: string) => ipcRenderer.invoke("share:health-check", record, accountId) as Promise<import("./types.js").ShareHealthResult>,
  checkShareHealthBatch: (targets: Array<import("./types.js").ShareHealthCheckTarget>) => ipcRenderer.invoke("share:health-check-batch", targets) as Promise<Array<import("./types.js").ShareHealthResult>>,
  pickFiles: () => ipcRenderer.invoke("files:pick"),
  // Electron 32+ removed File.path; webUtils.getPathForFile is the supported way
  // to recover the real local path of a file dropped onto the window. It throws
  // for non-File arguments and returns "" for File objects built in JS, so both
  // cases fall back to an empty string and the UI reports it.
  getDroppedFilePath: (file: Parameters<typeof webUtils.getPathForFile>[0]) => {
    try {
      const legacy = (file as unknown as { path?: string } | null)?.path;
      if (typeof legacy === "string" && legacy) return legacy;
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  uploadFile: (providerId: string, input: { filePath: string; parentId?: string; parentPath?: string; taskId?: string }, accountId: string) => ipcRenderer.invoke("files:upload", providerId, input, accountId),
  expandUploadPaths: (paths: string[]) => ipcRenderer.invoke("files:expand-upload-paths", { paths }),
  uploadLocalPaths: (providerId: string, input: { paths: string[]; parentId?: string; parentPath?: string; taskId?: string; entries?: import("./localUploadPaths.js").LocalUploadEntry[] }, accountId: string) => ipcRenderer.invoke("files:upload-paths", providerId, input, accountId),
  transferFile: (input: { sourceProviderId: string; sourceSessionPayload?: string; sourceAccountKey: string; sourceFile: import("./types.js").RemoteItem; targetProviderId: string; targetSessionPayload?: string; targetAccountKey: string; targetParentId: string; targetParentPath: string; taskId?: string }) => ipcRenderer.invoke("files:transfer", input),
  transferFileToTargets: (input: { sourceProviderId: string; sourceAccountKey: string; sourceFile: import("./types.js").RemoteItem; targets: Array<{ targetProviderId: string; targetAccountKey: string; targetParentId: string; targetParentPath: string }>; taskId?: string }) => ipcRenderer.invoke("files:transfer-batch", input),
  onUploadProgress: (callback: (progress: import("./browser.js").UploadProgress & { taskId?: string; providerId: string; accountId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: import("./browser.js").UploadProgress & { taskId?: string; providerId: string; accountId: string }) => callback(progress);
    ipcRenderer.on("files:upload-progress", listener);
    return () => ipcRenderer.removeListener("files:upload-progress", listener);
  },
  openExternal: (url: string) => ipcRenderer.invoke("external:open", url),
  /**
   * 闲管家（goofish.pro）发货附言同步。
   *
   * 与四家网盘分开命名空间：它没有账号条目、不参与任务中心，登录态也在自己的
   * 持久化分区里（`persist:xgj`），不属于 `cloudBridge` 的账号模型。
   */
  xgj: {
    status: () => ipcRenderer.invoke("xgj:status") as Promise<import("./types.js").XgjStatus>,
    openLogin: () => ipcRenderer.invoke("xgj:open-login") as Promise<import("./types.js").XgjStatus>,
    logout: () => ipcRenderer.invoke("xgj:logout") as Promise<import("./types.js").XgjStatus>,
    readConfig: () => ipcRenderer.invoke("xgj:config") as Promise<import("./types.js").XgjSyncConfig | null>,
    saveConfig: (config: import("./types.js").XgjSyncConfig) => ipcRenderer.invoke("xgj:config-save", config) as Promise<import("./types.js").XgjSyncConfig>,
    readConsigns: () => ipcRenderer.invoke("xgj:read") as Promise<import("./types.js").XgjReadResult>,
    applyPostscript: (items: import("./types.js").XgjApplyItem[]) => ipcRenderer.invoke("xgj:apply", items) as Promise<import("./types.js").XgjApplyOutcome>,
    copyConsign: (productIds: number[], postscript: string) => ipcRenderer.invoke("xgj:copy", productIds, postscript) as Promise<import("./types.js").XgjCopyOutcome>,
    onStatusChanged: (callback: (status: import("./types.js").XgjStatus) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, status: import("./types.js").XgjStatus) => callback(status);
      ipcRenderer.on("xgj:status-changed", listener);
      return () => ipcRenderer.removeListener("xgj:status-changed", listener);
    },
    /**
     * 登录窗口的画面（二维码 + 整页截图）。桌面端也没有可见的登录窗口 ——
     * 它是 pwWindow 那张无头页面，所以和 Docker 端一样靠这里把画面送到界面。
     */
    onLoginFrame: (callback: (frame: import("./types.js").XgjLoginFrame) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, frame: import("./types.js").XgjLoginFrame) => callback(frame);
      ipcRenderer.on("xgj:login-frame", listener);
      return () => ipcRenderer.removeListener("xgj:login-frame", listener);
    },
    /** 手动取一帧整页画面（「刷新画面」、以及每次远程操作之后）。 */
    loginFrame: () => ipcRenderer.invoke("xgj:login-frame") as Promise<import("./types.js").XgjLoginFrame | null>,
    /** 把界面上的点击/输入转成登录窗口里的可信输入。 */
    sendLoginInput: (input: import("./types.js").XgjLoginInput) => ipcRenderer.invoke("xgj:login-input", input) as Promise<boolean>,
  },
});
