import type { AppState, Account, ProviderId } from "../electron/types";

declare global {
  interface Window {
    cloudBridge?: {
      getState: () => Promise<AppState>;
      setState: (state: AppState) => Promise<AppState>;
      connectBrowser: (port?: number) => Promise<boolean>;
      openLogin: (providerId: ProviderId) => Promise<boolean>;
      captureAccount: (providerId: ProviderId) => Promise<Account>;
      logoutAccount: (accountId: string) => Promise<AppState>;
      validateAccount: (accountId: string) => Promise<{ state: AppState; status: Account["status"]; message: string }>;
      onAccountCaptured: (callback: (account: Account) => void) => () => void;
      onLoginStatus: (callback: (status: { providerId: ProviderId; state: "waiting" | "success" | "error"; message: string }) => void) => () => void;
      listFiles: (providerId: ProviderId, parentId: string, accountId?: string, providerParentId?: string) => Promise<import("../electron/types").RemoteItem[]>;
      mutateFile: (providerId: ProviderId, operation: "delete" | "mkdir" | "rename" | "copy", input: { path: string; newPath?: string; newName?: string; fileId?: string; driveId?: string; parentFileId?: string; targetDriveId?: string; targetPath?: string; fileIds?: string[]; paths?: string[]; newNames?: string[] }, accountId?: string) => Promise<boolean>;
      createShare: (providerId: ProviderId, input: { file: import("../electron/types").RemoteItem; expireDays: number; isPublic: boolean; password?: string }, accountId: string) => Promise<{ url: string; password?: string; shareId?: string }>;
      listShares: (providerId: ProviderId, accountId: string) => Promise<import("../electron/types").ShareRecord[]>;
      cancelShare: (providerId: ProviderId, shareId: string, accountId: string) => Promise<boolean>;
      pickFiles: () => Promise<string[]>;
      uploadFile: (providerId: ProviderId, input: { filePath: string; parentId?: string; parentPath?: string; taskId?: string }, accountId: string) => Promise<boolean>;
      transferFile: (input: { sourceProviderId: ProviderId; sourceAccountKey: string; sourceFile: import("../electron/types").RemoteItem; targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string; taskId?: string }) => Promise<boolean>;
      onUploadProgress: (callback: (progress: { taskId?: string; providerId: ProviderId; accountId: string; phase: "preparing" | "hashing" | "uploading" | "committing"; uploadedBytes: number; totalBytes: number; partIndex?: number; partCount?: number }) => void) => () => void;
      openExternal: (url: string) => Promise<void>;
    };
  }
}

export {};
