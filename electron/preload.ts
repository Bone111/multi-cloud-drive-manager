import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("cloudBridge", {
  getState: () => ipcRenderer.invoke("state:get"),
  setState: (state: unknown) => ipcRenderer.invoke("state:set", state),
  connectBrowser: (port?: number) => ipcRenderer.invoke("browser:connect", port),
  openLogin: (providerId: string) => ipcRenderer.invoke("browser:open-login", providerId),
  captureAccount: (providerId: string) => ipcRenderer.invoke("account:capture", providerId),
  logoutAccount: (accountId: string) => ipcRenderer.invoke("account:logout", accountId),
  validateAccount: (accountId: string) => ipcRenderer.invoke("account:validate", accountId),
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
  listFiles: (providerId: string, parentId: string, accountId?: string, providerParentId?: string) => ipcRenderer.invoke("files:list", providerId, parentId, accountId, providerParentId),
  mutateFile: (providerId: string, operation: string, input: { path: string; newPath?: string; newName?: string; fileId?: string; driveId?: string; parentFileId?: string; targetDriveId?: string; targetPath?: string; fileIds?: string[]; paths?: string[]; newNames?: string[] }, accountId?: string) => ipcRenderer.invoke("files:mutate", providerId, operation, input, accountId),
  createShare: (providerId: string, input: { file: import("./types.js").RemoteItem; expireDays: number; isPublic: boolean; password?: string }, accountId: string) => ipcRenderer.invoke("share:create", providerId, input, accountId),
  listShares: (providerId: string, accountId: string) => ipcRenderer.invoke("share:list", providerId, accountId),
  cancelShare: (providerId: string, shareId: string, accountId: string) => ipcRenderer.invoke("share:cancel", providerId, shareId, accountId),
  pickFiles: () => ipcRenderer.invoke("files:pick"),
  uploadFile: (providerId: string, input: { filePath: string; parentId?: string; parentPath?: string; taskId?: string }, accountId: string) => ipcRenderer.invoke("files:upload", providerId, input, accountId),
  transferFile: (input: { sourceProviderId: string; sourceSessionPayload?: string; sourceAccountKey: string; sourceFile: import("./types.js").RemoteItem; targetProviderId: string; targetSessionPayload?: string; targetAccountKey: string; targetParentId: string; targetParentPath: string; taskId?: string }) => ipcRenderer.invoke("files:transfer", input),
  onUploadProgress: (callback: (progress: import("./browser.js").UploadProgress & { taskId?: string; providerId: string; accountId: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: import("./browser.js").UploadProgress & { taskId?: string; providerId: string; accountId: string }) => callback(progress);
    ipcRenderer.on("files:upload-progress", listener);
    return () => ipcRenderer.removeListener("files:upload-progress", listener);
  },
  openExternal: (url: string) => ipcRenderer.invoke("external:open", url),
});
