import type { AppState, Account, ProviderId } from "../electron/types";

declare global {
  interface Window {
    cloudBridge?: {
      getState: () => Promise<AppState>;
      setState: (state: AppState) => Promise<AppState>;
      connectBrowser: (port?: number) => Promise<boolean>;
      openLogin: (providerId: ProviderId) => Promise<boolean>;
      /**
       * 中国移动云盘登录：把浏览器里 yun.139.com 的 authorization（或整条 Cookie）
       * 粘贴进凭据框，直接换成一个已连接的账号。不开窗口、不用扫码、不用短信。
       */
      yun139Import: (credential: string) => Promise<Account>;
      captureAccount: (providerId: ProviderId) => Promise<Account>;
      logoutAccount: (accountId: string) => Promise<AppState>;
      validateAccount: (accountId: string) => Promise<{ state: AppState; status: Account["status"]; message: string }>;
      accountInfo: (accountId: string) => Promise<{ ok: true; storage: import("../electron/types").AccountStorage | null; membership: import("../electron/types").AccountMembership | null } | { ok: false; message: string }>;
      onAccountCaptured: (callback: (account: Account) => void) => () => void;
      onLoginStatus: (callback: (status: { providerId: ProviderId; state: "waiting" | "success" | "error"; message: string }) => void) => () => void;
      onLoginQr: (callback: (qr: { providerId: ProviderId; image: string }) => void) => () => void;
      listFiles: (providerId: ProviderId, parentId: string, accountId?: string, providerParentId?: string) => Promise<import("../electron/types").RemoteItem[]>;
      mutateFile: (providerId: ProviderId, operation: "delete" | "mkdir" | "rename" | "copy", input: { path: string; newPath?: string; newName?: string; fileId?: string; driveId?: string; parentFileId?: string; targetDriveId?: string; targetPath?: string; fileIds?: string[]; paths?: string[]; newNames?: string[] }, accountId?: string) => Promise<boolean>;
      createShare: (providerId: ProviderId, input: { file: import("../electron/types").RemoteItem; expireDays: number; isPublic: boolean; password?: string }, accountId: string) => Promise<{ url: string; password?: string; shareId?: string }>;
      listShares: (providerId: ProviderId, accountId: string, options?: { fresh?: boolean }) => Promise<import("../electron/types").ShareRecord[]>;
      cancelShare: (providerId: ProviderId, shareId: string, accountId: string) => Promise<boolean>;
      cancelShares: (targets: Array<import("../electron/types").ShareCancelTarget>) => Promise<import("../electron/types").ShareCancelOutcome>;
      checkShareHealth: (record: import("../electron/types").ShareHealthCheckTarget, accountId?: string) => Promise<import("../electron/types").ShareHealthResult>;
      checkShareHealthBatch: (targets: Array<import("../electron/types").ShareHealthCheckTarget>) => Promise<Array<import("../electron/types").ShareHealthResult>>;
      pickFiles: () => Promise<string[]>;
      getDroppedFilePath: (file: File) => string;
      expandUploadPaths: (paths: string[]) => Promise<{ entries: import("../electron/localUploadPaths").LocalUploadEntry[]; truncated: boolean }>;
      /**
       * Web form only: expand a drop's `DataTransferItem[]` into entries, walking
       * dropped folders through `webkitGetAsEntry()`（浏览器里 `dataTransfer.files`
       * 只给目录本身，拿不到里面的文件）。桌面端没有这个方法，调用处必须判空。
       */
      expandDroppedItems?: (items: DataTransferItem[]) => Promise<{ entries: import("../electron/localUploadPaths").LocalUploadEntry[]; truncated: boolean }>;
      uploadFile: (providerId: ProviderId, input: { filePath: string; parentId?: string; parentPath?: string; taskId?: string }, accountId: string) => Promise<boolean>;
      uploadLocalPaths: (providerId: ProviderId, input: { paths: string[]; parentId?: string; parentPath?: string; taskId?: string; entries?: import("../electron/localUploadPaths").LocalUploadEntry[] }, accountId: string) => Promise<{ uploaded: number; uploadedIds: string[]; failed: Array<{ id: string; path: string; message: string }>; truncated: boolean; listingLag: string[] }>;
      transferFile: (input: { sourceProviderId: ProviderId; sourceAccountKey: string; sourceFile: import("../electron/types").RemoteItem; targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string; taskId?: string }) => Promise<boolean>;
      transferFileToTargets: (input: { sourceProviderId: ProviderId; sourceAccountKey: string; sourceFile: import("../electron/types").RemoteItem; targets: Array<{ targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string }>; taskId?: string }) => Promise<{ completed: number; failures: Array<{ targetAccountKey: string; message: string }> }>;
      onUploadProgress: (callback: (progress: { taskId?: string; providerId: ProviderId; accountId: string; phase: "preparing" | "hashing" | "uploading" | "committing" | "downloading"; uploadedBytes: number; totalBytes: number; partIndex?: number; partCount?: number; filePercent?: number; planFileId?: string; downloadedBytes?: number; bytesPerSecond?: number }) => void) => () => void;
      openExternal: (url: string) => Promise<void>;
      /** Web form only: marks that this bridge uploads from browser File bytes. */
      uploadBridgeMode?: "web" | "desktop";
      /** Web form only: re-attach an already-run `installBridge()` (used on HMR). */
      webConnected?: boolean;
      /** 闲管家发货附言同步。独立命名空间，理由见 electron/xgjSync.ts 顶部注释。 */
      xgj: {
        status: () => Promise<import("../electron/types").XgjStatus>;
        openLogin: () => Promise<import("../electron/types").XgjStatus>;
        logout: () => Promise<import("../electron/types").XgjStatus>;
        readConfig: () => Promise<import("../electron/types").XgjSyncConfig | null>;
        saveConfig: (config: import("../electron/types").XgjSyncConfig) => Promise<import("../electron/types").XgjSyncConfig>;
        readConsigns: () => Promise<import("../electron/types").XgjReadResult>;
        applyPostscript: (items: import("../electron/types").XgjApplyItem[]) => Promise<import("../electron/types").XgjApplyOutcome>;
        /** 把模板商品的整套发货设置复制到勾选的、还没设置发货的销售中商品上。 */
        copyConsign: (productIds: number[], postscript: string) => Promise<import("../electron/types").XgjCopyOutcome>;
        onStatusChanged: (callback: (status: import("../electron/types").XgjStatus) => void) => () => void;
        /**
         * 登录窗口的画面（二维码 + 整页截图）。
         *
         * 桌面端与 Web 端都**没有可见的登录窗口** —— 它是一张无头页面，
         * 所以两边都靠这个订阅把窗口内容送到界面上来。
         */
        onLoginFrame: (callback: (frame: import("../electron/types").XgjLoginFrame) => void) => () => void;
        /** 手动取一帧整页画面（「刷新画面」/ 每次远程操作之后）。 */
        loginFrame: () => Promise<import("../electron/types").XgjLoginFrame | null>;
        /** 把界面上的操作（点击坐标 / 文本 / 按键）转成登录窗口里的可信输入。 */
        sendLoginInput: (input: import("../electron/types").XgjLoginInput) => Promise<boolean>;
      };
    };
  }
}

export {};
