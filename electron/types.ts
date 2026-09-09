export type ProviderId = "baidu" | "aliyun" | "quark";

export type ProviderCapabilities = {
  loginMode: "official" | "browser" | "hybrid";
  upload: boolean;
  remoteDownload: boolean;
  directCopy: boolean;
  share: boolean;
  customExpire: boolean;
  customPassword: boolean;
  publicPrivateMode: boolean;
  batchShare: boolean;
};

export type Account = {
  id: string;
  providerId: ProviderId;
  displayName: string;
  nickname?: string;
  storageUsed?: number;
  storageTotal?: number;
  status: "connected" | "expired" | "error";
  createdAt: string;
  updatedAt: string;
};

export type RemoteItem = {
  id: string;
  accountId: string;
  parentId: string | null;
  name: string;
  type: "file" | "folder";
  size?: number;
  modifiedAt?: string;
  providerMeta?: Record<string, string>;
};

export type OperationTarget = {
  accountId: string;
  providerId: ProviderId;
  parentId: string;
  parentPath: string;
};

export type TaskType = "upload" | "transfer" | "share";
export type TaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "retrying"
  | "succeeded"
  | "partial_failed"
  | "failed"
  | "canceled";

export type Task = {
  id: string;
  type: TaskType;
  status: TaskStatus;
  title: string;
  source?: string;
  targets: OperationTarget[];
  progress: number;
  errorCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ShareResult = {
  id: string;
  taskId: string;
  accountId: string;
  providerId: ProviderId;
  fileId: string;
  fileName: string;
  url?: string;
  password?: string;
  status: "succeeded" | "failed" | "unsupported";
  error?: string;
};

export type ShareRecord = {
  id: string;
  accountId: string;
  providerId: ProviderId;
  fileName: string;
  url?: string;
  password?: string;
  viewCount?: number;
  createdAt?: string;
  expiresAt?: string;
  status: "active" | "expired" | "canceled" | "unknown";
};

export type AppState = {
  accounts: Account[];
  files: RemoteItem[];
  shareQueue: RemoteItem[];
  tasks: Task[];
  shareResults: ShareResult[];
};
