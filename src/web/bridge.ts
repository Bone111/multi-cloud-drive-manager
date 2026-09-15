/**
 * CloudBridge Web bridge — a same-name shim for `window.cloudBridge`.
 *
 * In the Docker/Web form there is no Electron preload injecting the IPC bridge,
 * so this module installs an HTTP/WebSocket client under the exact same
 * `window.cloudBridge` shape the UI already calls. `src/App.tsx` keeps its ~38
 * `window.cloudBridge.*` calls unchanged (arch §2.2, REQ-P0-1).
 *
 * Web-only differences (arch §5):
 *   - `pickFiles` / `getDroppedFilePath` collect real `File` objects into a
 *     private registry so `uploadLocalPaths` can stream them from the browser.
 *   - `expandUploadPaths` rebuilds the upload entries from that registry instead
 *     of scanning the disk, and the extra `expandDroppedItems` walks a dropped
 *     folder through `webkitGetAsEntry()`.
 *   - `openExternal` opens a new tab instead of shell.openExternal.
 *   - `uploadLocalPaths` hashes what it can; the `/upload` endpoints do the rest.
 */

import { http, request } from "./httpClient";
import { wsClient, type BridgeEvent } from "./wsClient";
import { uuid } from "../uuid";
import type {
  AppState,
  Account,
  ProviderId,
  RemoteItem,
  ShareRecord,
  ShareCancelTarget,
  ShareCancelOutcome,
  ShareHealthCheckTarget,
  ShareHealthResult,
} from "../../electron/types";
import type { LocalUploadEntry } from "../../electron/localUploadPaths";

/** A browser `File` plus the folder it must land in, relative to the drop root. */
type RegisteredFile = { file: File; relativeDir: string; name: string };

/** Registry of real File objects, keyed by `relativeDir/name`, for uploads. */
const fileRegistry = new Map<string, RegisteredFile>();

/** Bounds mirroring `electron/localUploadPaths.ts`, applied to the browser-side walk. */
const droppedUploadFileLimit = 2000;
const droppedUploadDepthLimit = 24;

/** Same key shape as the desktop entry id: the path relative to the drop root. */
function fileKey(relativeDir: string, name: string): string {
  return relativeDir ? `${relativeDir}/${name}` : name;
}

function registerFile(file: File, relativeDir = ""): void {
  fileRegistry.set(fileKey(relativeDir, file.name), { file, relativeDir, name: file.name });
}

function registerFiles(files: File[], relativeDir = ""): void {
  for (const file of files) registerFile(file, relativeDir);
}

/**
 * Resolves the key the UI hands back — `file.name` for a drop, `webkitRelativePath`
 * for a pick — to the File registered when the user dropped or chose it. The
 * bare-name fallback covers a pick that reported a relative path while the File
 * was registered under its name.
 */
function lookupFile(key: string): RegisteredFile | undefined {
  return fileRegistry.get(key) || fileRegistry.get(key.split(/[\\/]/).pop() || key);
}

/** Web-side `filePath` is an identity, not a disk path: nothing here reads the disk. */
function entryFrom(record: RegisteredFile, filePath: string): LocalUploadEntry {
  return { id: fileKey(record.relativeDir, record.name), filePath, name: record.name, relativeDir: record.relativeDir, size: record.file.size };
}

function fileFromEntry(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

/** `readEntries` yields at most 100 entries per call, so keep reading until it returns none. */
function readDirectory(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries((batch) => {
        if (!batch.length) { resolve(all); return; }
        all.push(...batch);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

/**
 * Web form of `expandUploadPaths`.
 *
 * The desktop app expands a dropped path by scanning the disk. A browser has no
 * such path, so the entries are rebuilt from the `File` objects the drop handler
 * registered, keeping the id (and therefore the plan rows and progress events)
 * identical to the desktop shape. Without this the UI saw an empty expansion and
 * every drag-and-drop died with "拖入的内容里没有可上传的文件".
 */
function expandRegisteredFiles(paths: string[]): { entries: LocalUploadEntry[]; truncated: boolean } {
  const entries: LocalUploadEntry[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const key of paths) {
    if (entries.length >= droppedUploadFileLimit) { truncated = true; break; }
    const record = lookupFile(key);
    if (!record) continue;
    const entry = entryFrom(record, key);
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return { entries, truncated };
}

/**
 * Expands a drop's `DataTransferItem` list, folders included.
 *
 * `dataTransfer.files` carries the dropped directory itself but never its
 * contents, so a folder drop must be walked through `webkitGetAsEntry()` — the
 * browser counterpart of the desktop's disk scan. Bounded by the same limits and
 * keyed exactly like `expandRegisteredFiles`, so both routes feed one plan.
 */
async function expandDroppedItems(items: DataTransferItem[]): Promise<{ entries: LocalUploadEntry[]; truncated: boolean }> {
  const entries: LocalUploadEntry[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const push = (file: File, relativeDir: string): void => {
    const id = fileKey(relativeDir, file.name);
    if (seen.has(id)) return;
    seen.add(id);
    registerFile(file, relativeDir);
    entries.push({ id, filePath: id, name: file.name, relativeDir, size: file.size });
  };

  const walk = async (entry: FileSystemEntry, entryPath: string, depth: number): Promise<void> => {
    if (truncated) return;
    if (entries.length >= droppedUploadFileLimit || depth > droppedUploadDepthLimit) { truncated = true; return; }
    if (entry.isFile) {
      const separator = entryPath.lastIndexOf("/");
      try {
        push(await fileFromEntry(entry as FileSystemFileEntry), separator < 0 ? "" : entryPath.slice(0, separator));
      } catch { /* 读不到字节的项（权限/目录占位）直接跳过，不拖垮整次拖拽 */ }
      return;
    }
    if (!entry.isDirectory) return;
    let children: FileSystemEntry[] = [];
    try { children = await readDirectory((entry as FileSystemDirectoryEntry).createReader()); } catch { children = []; }
    for (const child of children) {
      await walk(child, `${entryPath}/${child.name}`, depth + 1);
      if (truncated) return;
    }
  };

  for (const item of items) {
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    // Programmatically built `DataTransfer`s (tests) have no filesystem entry;
    // the caller then falls back to the by-name registry route.
    if (!entry) continue;
    await walk(entry, entry.name, 0);
    if (truncated) break;
  }
  return { entries, truncated };
}

async function uploadEntities(
  providerId: ProviderId,
  entries: LocalUploadEntry[],
  parentId: string,
  parentPath: string,
  accountId: string,
  taskId: string,
): Promise<{ uploaded: number; uploadedIds: string[]; failed: Array<{ id: string; path: string; message: string }>; truncated: boolean; listingLag: string[] }> {
  const result = {
    uploaded: 0,
    uploadedIds: [] as string[],
    failed: [] as Array<{ id: string; path: string; message: string }>,
    truncated: false,
    listingLag: [] as string[],
  };
  if (!entries.length) return result;

  // 1) Reserve a spool ticket on the server.
  const ticket = await http.post<{ taskId: string; uploadURL: string }>("/api/upload/tickets", {
    taskId,
    providerId,
    accountId,
    parentId,
    parentPath,
    files: entries.map((entry) => ({ id: entry.id, name: entry.name, relativeDir: entry.relativeDir, size: entry.size })),
  });

  // 2) Stream each browser File that we actually have into the spool.
  for (const entry of entries) {
    const record = lookupFile(fileKey(entry.relativeDir, entry.name));
    if (!record) {
      result.failed.push({ id: entry.id, path: entry.relativeDir ? `${entry.relativeDir}/${entry.name}` : entry.name, message: "浏览器未能提供该文件字节" });
      continue;
    }
    const form = new FormData();
    form.append("file", record.file, encodeURIComponent(entry.id));
    try {
      const resp = await fetch(`/api/upload/stream/${ticket.taskId}`, { method: "POST", body: form });
      if (!resp.ok) {
        result.failed.push({ id: entry.id, path: entry.relativeDir ? `${entry.relativeDir}/${entry.name}` : entry.name, message: "上传分片失败" });
      }
    } catch {
      result.failed.push({ id: entry.id, path: entry.relativeDir ? `${entry.relativeDir}/${entry.name}` : entry.name, message: "上传分片网络失败" });
    }
  }

  // 3) Finalize: point protocol layer at the spooled paths.
  try {
    const finalize = await http.post<{ uploaded: number; uploadedIds: string[]; failed: Array<{ id: string; path: string; message: string }>; truncated: boolean; listingLag: string[] }>(
      "/api/upload/paths",
      { taskId: ticket.taskId, providerId, accountId, parentId, parentPath },
    );
    for (const id of finalize.uploadedIds) result.uploadedIds.push(id);
    result.uploaded += finalize.uploaded;
    result.failed.push(...finalize.failed);
    result.listingLag.push(...finalize.listingLag);
  } catch (error) {
    result.failed.push(...entries.map((entry) => ({ id: entry.id, path: entry.relativeDir ? `${entry.relativeDir}/${entry.name}` : entry.name, message: error instanceof Error ? error.message : "上传失败" })));
  }
  return result;
}

export function installBridge(): void {
  if (typeof window === "undefined") return;
  if (window.cloudBridge) return; // Electron preload already present.
  if (!(window.location.protocol === "http:" || window.location.protocol === "https:")) return;

  const bridge = createWebBridge();
  Object.defineProperty(window, "cloudBridge", { value: bridge, configurable: true });
  wsClient.connect();
}

function createWebBridge(): NonNullable<Window["cloudBridge"]> {
  return {
    getState: () => http.get<AppState>("/api/state"),
    setState: (state) => http.put<AppState>("/api/state", state),
    connectBrowser: () => http.post<boolean>("/api/browser/connect").then(() => true),

    openLogin: (providerId) => http.post<boolean>(`/api/auth/${providerId}/login`).then(() => true),
    // 中国移动云盘：无登录窗口、无扫码/短信，用户粘贴 authorization 凭据直接换账号。
    // 服务端包了 { ok, account }，这里拆出 account，与 Electron 那侧返回值保持一致。
    yun139Import: (credential) =>
      http.post<{ ok: boolean; account: Account }>(`/api/auth/yun139/import`, { credential }).then((result) => result.account),
    captureAccount: (providerId) => http.post<Account>(`/api/auth/${providerId}/capture`),
    logoutAccount: (accountId) => http.post<AppState>(`/api/accounts/${accountId}/logout`),
    validateAccount: (accountId) => http.post<{ state: AppState; status: Account["status"]; message: string }>(`/api/accounts/${accountId}/validate`),
    accountInfo: (accountId) => http.get<{ ok: true; storage: import("../../electron/types").AccountStorage | null; membership: import("../../electron/types").AccountMembership | null } | { ok: false; message: string }>(`/api/accounts/${accountId}/info`),

    onAccountCaptured: (cb) => subscribe("account:captured", cb),
    onLoginStatus: (cb) => subscribe<{ providerId: ProviderId; state: "waiting" | "success" | "error"; message: string }>("account:login-status", cb),
    onLoginQr: (cb) => subscribe<{ providerId: ProviderId; image: string }>("account:login-qr", cb),

    listFiles: (providerId, parentId, accountId, providerParentId) =>
      http.post<RemoteItem[]>(`/api/providers/${providerId}/files/list`, { parentId, accountId, providerParentId }),
    mutateFile: (providerId, operation, input, accountId) =>
      http.post<boolean>(`/api/providers/${providerId}/files/mutate`, { operation, input, accountId }),

    createShare: (providerId, input, accountId) =>
      http.post<{ url: string; password?: string; shareId?: string }>(`/api/providers/${providerId}/shares`, { ...input, accountId }),
    // `fresh` 让"刷新官方记录"按钮穿透服务端的短 TTL 缓存：进视图时的自动读取可以吃缓存
    // （阿里一次冷读 5~15s），用户明确要求刷新时不给旧结果。
    listShares: (providerId, accountId, options) => http.get<ShareRecord[]>(`/api/providers/${providerId}/shares?accountId=${encodeURIComponent(accountId)}${options?.fresh ? "&fresh=1" : ""}`),
    cancelShare: (providerId, shareId, accountId) => http.post<boolean>(`/api/providers/${providerId}/shares/${encodeURIComponent(shareId)}/cancel`, { accountId }),
    cancelShares: (targets) => http.post<ShareCancelOutcome>("/api/shares/cancel-batch", { targets }),
    checkShareHealth: (record, accountId) => http.post<ShareHealthResult>("/api/shares/health", { record, accountId }),
    checkShareHealthBatch: (targets) => http.post<ShareHealthResult[]>("/api/shares/health-batch", { targets }),

    pickFiles: async (): Promise<string[]> => {
      const files = await pickBrowserFiles({ multiple: true });
      registerFiles(files);
      return files.map((file) => file.webkitRelativePath || file.name);
    },
    getDroppedFilePath: (file: File): string => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      registerFile(file, rel ? rel.slice(0, rel.lastIndexOf("/")) : "");
      return file.name;
    },
    expandUploadPaths: async (paths) => expandRegisteredFiles(paths),
    // 浏览器专有：拖入的可能是文件夹，`dataTransfer.files` 拿不到里面的文件，
    // 只能靠 webkitGetAsEntry 递归。桌面端没有这个方法（App 里是可选的）。
    expandDroppedItems: (items) => expandDroppedItems(items),
    uploadFile: async () => false,
    uploadLocalPaths: async (providerId, input, accountId) => {
      const entries = input.entries?.length
        ? input.entries
        : input.paths.map((p, index) => ({ id: String(index), filePath: p, name: p.split(/[\\/]/).pop() || p, relativeDir: "", size: 0 }));
      return await uploadEntities(providerId, entries, input.parentId || "root", input.parentPath || "", accountId, input.taskId || uuid());
    },

    transferFile: (input) => http.post<boolean>("/api/transfer", input),
    transferFileToTargets: (input) => http.post<{ completed: number; failures: Array<{ targetAccountKey: string; message: string }> }>("/api/transfer/batch", input),
    onUploadProgress: (cb) => subscribe("files:upload-progress", cb as (p: unknown) => void),

    openExternal: async (url) => {
      window.open(url, "_blank", "noopener");
    },
    uploadBridgeMode: "web",

    xgj: {
      status: () => http.get<import("../../electron/types").XgjStatus>("/api/xgj/status"),
      openLogin: () => http.post<import("../../electron/types").XgjStatus>("/api/xgj/login"),
      logout: () => http.post<import("../../electron/types").XgjStatus>("/api/xgj/logout"),
      readConfig: () => http.get<import("../../electron/types").XgjSyncConfig | null>("/api/xgj/config"),
      saveConfig: (config) => http.put<import("../../electron/types").XgjSyncConfig>("/api/xgj/config", config),
      readConsigns: () => http.get<import("../../electron/types").XgjReadResult>("/api/xgj/consigns"),
      applyPostscript: (items) => http.post<import("../../electron/types").XgjApplyOutcome>("/api/xgj/apply", { items }),
      copyConsign: (productIds, postscript) =>
        http.post<import("../../electron/types").XgjCopyOutcome>("/api/xgj/copy", { productIds, postscript }),
      onStatusChanged: (cb) => subscribe("xgj:status-changed", cb),
      // 容器里没有可见的登录窗口（服务端跑的是无头页面），画面顺着 WS 推过来。
      onLoginFrame: (cb) => subscribe("xgj:login-frame", cb),
      loginFrame: () => http.get<import("../../electron/types").XgjLoginFrame | null>("/api/xgj/login-frame"),
      sendLoginInput: (input) => http.post<boolean>("/api/xgj/login-input", input),
    },
  };
}

function subscribe<T>(event: BridgeEvent, cb: (payload: T) => void): () => void {
  return wsClient.on(event, (payload) => cb(payload as T));
}

function pickBrowserFiles(options: { multiple?: boolean; accept?: string }): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    if (options.multiple) input.multiple = true;
    if (options.accept) input.accept = options.accept;
    input.style.display = "none";
    document.body.appendChild(input);
    input.onchange = () => {
      const files = input.files ? Array.from(input.files) : [];
      input.remove();
      resolve(files);
    };
    input.onerror = () => {
      input.remove();
      reject(new Error("文件选择失败"));
    };
    input.click();
  });
}