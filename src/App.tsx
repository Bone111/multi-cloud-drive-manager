import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive, ArrowDownToLine, ArrowLeft, ArrowRight, Check, ChevronDown, Clipboard, Cloud, Copy, Database,
  Download, ExternalLink, File, FileArchive, FileText, Folder, FolderPlus, FolderTree, HardDrive,
  Link2, ListChecks, LoaderCircle, LogIn, MoreHorizontal, Move, Pause, Pencil, Play, Plus, RefreshCw, Search,
  Send, Settings, Share2, ShieldCheck, Trash2, Upload, Users, X, Zap,
} from "lucide-react";
import type { Account, AppState, ProviderId, RemoteItem, ShareRecord, ShareResult, Task, TaskStatus } from "../electron/types";
import { aggregateTargetStatuses, formatShareLine, nextStatus } from "./taskEngine";

const providers: { id: ProviderId; name: string; short: string; color: string; initials: string }[] = [
  { id: "baidu", name: "百度网盘", short: "百度", color: "#3978f6", initials: "度" },
  { id: "aliyun", name: "阿里云盘", short: "阿里", color: "#f59b26", initials: "阿" },
  { id: "quark", name: "夸克网盘", short: "夸克", color: "#5d6df5", initials: "夸" },
];

const emptyState: AppState = { accounts: [], files: [], shareQueue: [], tasks: [], shareResults: [] };
const providerFor = (id: ProviderId) => providers.find((provider) => provider.id === id)!;
const formatBytes = (value?: number) => {
  if (!value) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${(value / 1024 ** index).toFixed(index > 2 ? 1 : 0)} ${units[index]}`;
};
const formatDate = (value?: string) => value ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "-";
const taskLabel: Record<TaskStatus, string> = { queued: "排队中", running: "执行中", paused: "已暂停", retrying: "重试中", succeeded: "已完成", partial_failed: "部分失败", failed: "失败", canceled: "已取消" };
type ClipboardItem = { file: RemoteItem; providerId: ProviderId; accountId: string };
type UploadProgressContext = { taskId: string; completed: number; total: number; fileProgress: number } | null;
type TransferPlanItem = { sourceFile: RemoteItem; target: Task["targets"][number] };
const generatedSharePassword = () => {
  const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => characters[value % characters.length]).join("");
};
const isLoginError = (error: unknown) => /登录.*(?:失效|过期)|重新登录|令牌不存在|accesstokeninvalid|unauthori[sz]ed|未登录/i.test(error instanceof Error ? error.message : String(error));

function IconButton({ label, children, onClick, active = false, disabled = false }: { label: string; children: React.ReactNode; onClick?: () => void; active?: boolean; disabled?: boolean }) {
  return <button className={`icon-button ${active ? "active" : ""}`} title={label} aria-label={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

function App() {
  const [state, setState] = useState<AppState>(emptyState);
  const [providerId, setProviderId] = useState<ProviderId>("baidu");
  const [accountId, setAccountId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState("/");
  const [activeView, setActiveView] = useState<"files" | "shares" | "myShares" | "tasks" | "accounts">("files");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("已连接本地任务引擎");
  const [operation, setOperation] = useState("分享列表");
  const [shareDays, setShareDays] = useState("永久");
  const [shareMode, setShareMode] = useState("私密");
  const [sharePassword, setSharePassword] = useState("");
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginStarted, setLoginStarted] = useState(false);
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [transferDialogOpen, setTransferDialogOpen] = useState(false);
  const [transferTargetAccountId, setTransferTargetAccountId] = useState("");
  const [transferFileIds, setTransferFileIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [clipboardItems, setClipboardItems] = useState<ClipboardItem[]>([]);
  const [shareRecords, setShareRecords] = useState<ShareRecord[]>([]);
  const [shareRecordsLoading, setShareRecordsLoading] = useState(false);
  const [shareRefreshProgress, setShareRefreshProgress] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; file?: RemoteItem } | null>(null);
  const [refreshingAccountId, setRefreshingAccountId] = useState("");
  const folderIdsRef = useRef<Record<string, string>>({});
  const refreshInFlightRef = useRef(false);
  const shareRefreshInFlightRef = useRef(false);
  const uploadProgressRef = useRef<UploadProgressContext>(null);
  const pausedTaskIdsRef = useRef(new Set<string>());
  const refreshFilesRef = useRef<((targetProvider: ProviderId, targetAccountId: string, targetPath: string, baseState: AppState) => Promise<RemoteItem[] | undefined>) | null>(null);
  const [activeTaskIds, setActiveTaskIds] = useState<string[]>([]);

  useEffect(() => {
    void (async () => {
      const saved = await window.cloudBridge?.getState();
      const next = saved || emptyState;
      setState(next);
      const firstAccount = next.accounts.find((account) => account.providerId === providerId && account.status === "connected");
      setAccountId(firstAccount?.id || "");
      setStateLoaded(true);
    })();
  }, []);

  useEffect(() => {
    return window.cloudBridge?.onUploadProgress((progress) => {
      const context = uploadProgressRef.current;
      if (!context || progress.taskId !== context.taskId || !progress.totalBytes) return;
      const completedPercent = Math.min(100, Math.round((progress.uploadedBytes / progress.totalBytes) * 100));
      const phasePercent = progress.phase === "hashing"
        ? Math.round(completedPercent * 0.15)
        : progress.phase === "uploading"
          ? 15 + Math.round(completedPercent * 0.8)
          : progress.phase === "committing" ? 98 : Math.max(context.fileProgress, 2);
      context.fileProgress = Math.max(context.fileProgress, phasePercent);
      const taskProgress = Math.round(((context.completed * 100) + context.fileProgress) / context.total);
      setState((current) => ({
        ...current,
        tasks: current.tasks.map((task) => task.id === context.taskId ? { ...task, progress: taskProgress, updatedAt: new Date().toISOString() } : task),
      }));
    }) || undefined;
  }, []);

  // Always re-read the selected cloud root. This prevents a persisted listing
  // from the old Aliyun backup drive being shown after startup or switching
  // accounts.
  useEffect(() => {
    if (!stateLoaded || !accountId) return;
    void refreshFilesRef.current?.(providerId, accountId, "/", state);
  }, [accountId, providerId, stateLoaded]);

  const persist = async (next: AppState) => {
    setState(next);
    await window.cloudBridge?.setState(next);
  };

  const waitForTaskResume = async (taskId: string) => {
    while (pausedTaskIdsRef.current.has(taskId)) await new Promise((resolve) => setTimeout(resolve, 150));
  };

  const setTaskPaused = async (taskId: string, pause: boolean) => {
    const saved = await window.cloudBridge?.getState();
    const base = saved || state;
    const event = pause ? "pause" : "resume";
    let changed = false;
    const now = new Date().toISOString();
    const next = {
      ...base,
      tasks: base.tasks.map((task) => {
        if (task.id !== taskId) return task;
        const status = nextStatus(task.status, event);
        changed ||= status !== task.status;
        return status === task.status ? task : { ...task, status, updatedAt: now };
      }),
    };
    if (!changed) return;
    if (pause) pausedTaskIdsRef.current.add(taskId); else pausedTaskIdsRef.current.delete(taskId);
    await persist(next);
    setNotice(pause ? "任务将在当前请求结束后暂停" : "任务已继续执行");
  };

  const clearTasks = async () => {
    if (!state.tasks.length) { setNotice("当前没有可清除的任务记录"); return; }
    if (activeTaskIds.length) { setNotice("请先暂停或等待运行中的任务完成"); return; }
    if (!window.confirm("确定清除全部任务记录吗？已执行的云盘操作不会被撤销。")) return;
    await persist({ ...state, tasks: [] });
    setNotice("已清除全部任务记录");
  };

  const accounts = state.accounts;
  const activeAccounts = accounts.filter((account) => account.providerId === providerId && account.status === "connected");
  const activeAccount = accounts.find((account) => account.id === accountId && account.status === "connected") || activeAccounts[0];
  const folderKey = (targetProvider: ProviderId, targetAccountId: string | undefined, targetPath: string) => `${targetProvider}:${targetAccountId || ""}:${targetPath}`;
  const currentParentId = currentPath === "/" ? "root" : currentPath;
  const files = useMemo(() => state.files.filter((file) => file.accountId === activeAccount?.id && file.parentId === currentParentId && file.name.toLowerCase().includes(search.toLowerCase())), [state.files, activeAccount?.id, currentParentId, search]);
  const selectedFiles = state.files.filter((file) => selected.includes(file.id));
  const transferFiles = state.files.filter((file) => transferFileIds.includes(file.id));
  const provider = providerFor(providerId);
  const completedTasks = state.tasks.filter((task) => task.status === "succeeded").length;
  const transferCandidates = accounts.filter((account) => account.status === "connected" && !transferFiles.some((file) => file.accountId === account.id));

  useEffect(() => {
    const close = () => setContextMenu(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("click", close); window.removeEventListener("keydown", escape); };
  }, []);

  const refreshFiles = async (targetProvider = providerId, targetAccountId = activeAccount?.id, targetPath = currentPath, baseState = state, targetProviderParentId?: string): Promise<RemoteItem[] | undefined> => {
    if (!targetAccountId) { setNotice(`请先登录${providerFor(targetProvider).name}`); return undefined; }
    if (refreshInFlightRef.current) return undefined;
    refreshInFlightRef.current = true;
    setBusy(true);
    try {
      const providerFolderId = targetPath === "/"
        ? undefined
        : targetProviderParentId || folderIdsRef.current[folderKey(targetProvider, targetAccountId, targetPath)];
      const liveFiles = await window.cloudBridge?.listFiles(targetProvider, targetPath, targetAccountId, providerFolderId);
      if (!liveFiles) throw new Error("文件列表接口未加载，请重启应用");
      const files = liveFiles.map((file) => ({ ...file, accountId: targetAccountId, parentId: targetPath === "/" ? "root" : targetPath }));
      files.filter((file) => file.type === "folder").forEach((file) => {
        const path = file.providerMeta?.path;
        const fileId = file.providerMeta?.fileId;
        if (path && fileId) folderIdsRef.current[folderKey(targetProvider, targetAccountId, path)] = fileId;
      });
      const next = { ...baseState, files: [...baseState.files.filter((file) => file.accountId !== targetAccountId), ...files] };
      await persist(next);
      setNotice(`已刷新${providerFor(targetProvider).name}文件列表，共 ${files.length} 项`);
      return files;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "文件列表刷新失败");
      return undefined;
    } finally {
      refreshInFlightRef.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    const unsubscribe = window.cloudBridge?.onAccountCaptured((account) => {
      void (async () => {
        const saved = await window.cloudBridge?.getState();
        const next = { ...(saved || state), accounts: [...(saved || state).accounts.filter((item) => item.id !== account.id), account] };
        setState(next);
        setAccountId(account.id);
        setProviderId(account.providerId);
        setCurrentPath("/");
        setSelected([]);
        setLoginStarted(false);
        setLoginOpen(false);
        setNotice(`${providerFor(account.providerId).name}已自动登录并保存，正在读取文件列表...`);
        await refreshFilesRef.current?.(account.providerId, account.id, "/", next);
      })();
    });
    return unsubscribe;
  }, [providerId]);

  useEffect(() => {
    const unsubscribe = window.cloudBridge?.onLoginStatus((status) => {
      if (status.providerId === providerId) setNotice(status.message);
    });
    return unsubscribe;
  }, [providerId]);

  refreshFilesRef.current = refreshFiles;

  const setProvider = (next: ProviderId) => {
    setProviderId(next);
    const nextAccount = accounts.find((account) => account.providerId === next && account.status === "connected");
    setAccountId(nextAccount?.id || "");
    setCurrentPath("/");
    setSelected([]);
  };

  const remotePath = (file: RemoteItem) => file.providerMeta?.path || (currentPath === "/" ? `/${file.name}` : `${currentPath}/${file.name}`);
  const remoteFileId = (file: RemoteItem) => file.providerMeta?.fileId || file.providerMeta?.fsId || file.id;
  const remoteDriveId = (file: RemoteItem) => file.providerMeta?.driveId;
  const currentProviderFolderId = () => currentPath === "/"
    ? providerId === "aliyun" ? "root" : "0"
    : folderIdsRef.current[folderKey(providerId, activeAccount?.id, currentPath)] || currentPath;

  const copyToInternalClipboard = (file?: RemoteItem) => {
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}`); return; }
    const candidates = file && selected.includes(file.id) ? selectedFiles : file ? [file] : selectedFiles;
    if (!candidates.length) { setNotice("请先选择文件"); return; }
    setClipboardItems(candidates.map((item) => ({ file: item, providerId, accountId: activeAccount.id })));
    setContextMenu(null);
    setNotice(`已复制 ${candidates.length} 个项目，可在当前网盘同一账号下粘贴`);
  };

  const pasteFromInternalClipboard = async () => {
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}`); return; }
    if (!clipboardItems.length) { setNotice("剪贴板为空"); return; }
    const incompatible = clipboardItems.find((item) => item.providerId !== providerId || item.accountId !== activeAccount.id);
    if (incompatible) { setNotice("当前复制内容来自其他网盘或账号，请使用转存功能"); setContextMenu(null); return; }
    setBusy(true);
    try {
      const parentFileId = currentProviderFolderId();
      const targetPath = currentPath === "/" ? "/" : currentPath;
      const sameDirectoryCopy = clipboardItems.map((item) => remotePath(item.file)).every((sourcePath) => {
        const separator = sourcePath.lastIndexOf("/");
        return (sourcePath.slice(0, separator) || "/") === targetPath;
      });
      const newNames = sameDirectoryCopy
        ? clipboardItems.map((item) => `${item.file.name} - 副本`)
        : undefined;
      const before = await refreshFiles(providerId, activeAccount.id, currentPath);
      const beforeCount = before?.length || 0;
      const succeeded: string[] = [];
      const failed: string[] = [];
      try {
        await window.cloudBridge?.mutateFile(providerId, "copy", {
          path: remotePath(clipboardItems[0].file),
          paths: clipboardItems.map((item) => remotePath(item.file)),
          fileId: remoteFileId(clipboardItems[0].file),
          fileIds: clipboardItems.map((item) => remoteFileId(item.file)),
          driveId: remoteDriveId(clipboardItems[0].file),
          targetPath,
          parentFileId,
          targetDriveId: remoteDriveId(clipboardItems[0].file),
          newName: newNames?.[0],
          newNames,
        }, activeAccount.id);
        succeeded.push(...clipboardItems.map((item) => item.file.name));
      } catch (error) {
        failed.push(`${clipboardItems.map((item) => item.file.name).join("、")}（${error instanceof Error ? error.message : "复制失败"}）`);
      }
      setContextMenu(null);
      if (!succeeded.length) {
        setNotice(`粘贴失败：${failed.slice(0, 2).join("；") || "云盘接口未确认复制"}`);
        return;
      }
      const liveFiles = await refreshUntil((items) => items.length > beforeCount, 6);
      const confirmed = liveFiles && liveFiles.length > beforeCount;
      if (failed.length || !confirmed) {
        const details = [...failed, ...(!confirmed ? ["目录刷新后数量未增加，云端未确认复制"] : [])].slice(0, 3).join("；");
        setNotice(`已提交 ${succeeded.length} 项，复核失败 ${failed.length + (confirmed ? 0 : 1)} 项：${details}`);
      } else {
        setNotice(`已粘贴 ${succeeded.length} 个项目，云端已同步`);
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "粘贴失败，云盘未同步");
    } finally { setBusy(false); }
  };

  const refreshAfterMutation = async (account: Account, path: string, baseState: AppState, removed: RemoteItem[]) => {
    let liveFiles: RemoteItem[] | undefined;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      liveFiles = await refreshFiles(account.providerId, account.id, path, baseState);
      const stillPresent = liveFiles?.some((item) => removed.some((target) => remoteFileId(item) === remoteFileId(target) || remotePath(item) === remotePath(target)));
      if (!stillPresent) return { confirmed: true };
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return { confirmed: !liveFiles?.some((item) => removed.some((target) => remoteFileId(item) === remoteFileId(target) || remotePath(item) === remotePath(target))) };
  };

  const refreshUntil = async (predicate: (items: RemoteItem[]) => boolean, attempts = 4) => {
    let liveFiles: RemoteItem[] | undefined;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      liveFiles = await refreshFiles(providerId, activeAccount?.id, currentPath);
      if (liveFiles && predicate(liveFiles)) return liveFiles;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return liveFiles;
  };

  const openFolder = async (file: RemoteItem) => {
    if (file.type !== "folder") return;
    const path = remotePath(file);
    setCurrentPath(path);
    setSelected([]);
    await refreshFiles(providerId, activeAccount?.id, path, state, file.providerMeta?.fileId);
  };

  const goUp = async () => {
    if (currentPath === "/") { setNotice("已在根目录"); return; }
    const parent = currentPath.slice(0, currentPath.lastIndexOf("/")) || "/";
    setCurrentPath(parent);
    setSelected([]);
    await refreshFiles(providerId, activeAccount?.id, parent, state, parent === "/" ? undefined : folderIdsRef.current[folderKey(providerId, activeAccount?.id, parent)]);
  };

  const createFolder = async (requestedName?: string) => {
    setContextMenu(null);
    const name = requestedName?.trim();
    if (!name || !activeAccount?.id) return;
    const path = currentPath === "/" ? `/${name}` : `${currentPath}/${name}`;
    console.info("mkdir_ui_start", {
      providerId,
      accountIdPresent: Boolean(activeAccount.id),
      pathLength: path.length,
      parentFileIdPresent: Boolean(currentProviderFolderId()),
      parentFileIdLength: currentProviderFolderId().length,
    });
    setBusy(true);
    try {
      if (!window.cloudBridge) throw new Error("应用接口未加载，请重启应用");
      await window.cloudBridge.mutateFile(providerId, "mkdir", { path, parentFileId: currentProviderFolderId() }, activeAccount.id);
      const liveFiles = await refreshUntil((items) => items.some((item) => item.type === "folder" && item.name === name));
      if (liveFiles?.some((item) => item.type === "folder" && item.name === name)) {
        setNotice(`已在${provider.name}创建文件夹“${name}”`);
      } else {
        setNotice(`${provider.name}已接受新建请求，但列表暂未确认“${name}”，请稍后刷新`);
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : "新建文件夹失败"); }
    finally { setBusy(false); }
  };

  const createFolderFromUi = () => {
    setContextMenu(null);
    setFolderName("");
    setFolderDialogOpen(true);
  };

  const submitFolderDialog = () => {
    const name = folderName.trim();
    if (!name) { setNotice("请输入文件夹名称"); return; }
    setFolderDialogOpen(false);
    void createFolder(name);
  };

  const addToShareQueue = async (fileIds = selected) => {
    const filesToAdd = state.files.filter((file) => fileIds.includes(file.id));
    if (!filesToAdd.length) { setNotice("请先勾选文件"); return; }
    const queue = [...state.shareQueue];
    filesToAdd.forEach((file) => { if (!queue.some((item) => item.id === file.id)) queue.push(file); });
    await persist({ ...state, shareQueue: queue });
    setNotice(`已加入 ${filesToAdd.length} 个文件到分享列表`);
    setSelected([]);
    setActiveView("shares");
  };

  const confirmOperation = async () => {
    if (operation === "分享列表") {
      await addToShareQueue();
      return;
    }
    if (operation === "转存列表") {
      openTransferDialog();
      return;
    }
    if (operation === "上传任务") {
      await pickLocalFiles();
      return;
    }
    setNotice("请先选择操作类型");
  };

  const openTransferDialog = (fileIds = selected) => {
    const filesToTransfer = state.files.filter((file) => fileIds.includes(file.id));
    if (!filesToTransfer.length) { setNotice("请先勾选需要转存的文件"); return; }
    const candidates = accounts.filter((account) => account.status === "connected" && !filesToTransfer.some((file) => file.accountId === account.id));
    if (!candidates.length) { setNotice("请先连接一个不同于源文件的目标网盘账号"); return; }
    setTransferFileIds(filesToTransfer.map((file) => file.id));
    setTransferTargetAccountId(candidates[0].id);
    setTransferDialogOpen(true);
  };

  const startTransfer = async () => {
    if (!transferFiles.length) { setNotice("本次转存文件已不存在，请重新选择"); setTransferDialogOpen(false); return; }
    const target = accounts.find((account) => account.id === transferTargetAccountId && account.status === "connected");
    if (!target || transferFiles.some((file) => file.accountId === target.id)) { setNotice("请选择有效的目标网盘账号"); return; }
    const parentId = target.providerId === "aliyun" ? "root" : "0";
    const targets = [{ accountId: target.id, providerId: target.providerId, parentId, parentPath: "/" }];
    const task: Task = { id: crypto.randomUUID(), type: "transfer", title: `转存到${providerFor(target.providerId).name}`, source: transferFiles.map((file) => file.name).join(", "), targets, progress: 0, errorCount: 0, status: "queued", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const queuedState = { ...state, tasks: [task, ...state.tasks] };
    await persist(queuedState);
    setTransferDialogOpen(false);
    setNotice(`已加入转存任务：${providerFor(target.providerId).name}`);
    setSelected((current) => current.filter((fileId) => !transferFileIds.includes(fileId)));
    setActiveView("tasks");
    void runTransferTask(task, transferFiles, targets, queuedState);
  };

  const transferPath = (file: RemoteItem) => file.providerMeta?.path || `/${file.name}`;
  const transferFileId = (file: RemoteItem) => file.providerMeta?.fileId || file.providerMeta?.fsId || file.id;

  const ensureTransferFolder = async (target: Task["targets"][number], parentId: string, parentPath: string, name: string) => {
    const path = `${parentPath === "/" ? "" : parentPath}/${name}`;
    const list = async () => {
      const files = await window.cloudBridge?.listFiles(target.providerId, parentPath, target.accountId, parentId);
      if (!files) throw new Error("文件列表接口未加载，请重启应用");
      const existing = files.find((file) => file.name === name);
      if (existing?.type === "file") throw new Error(`目标目录已存在同名文件“${name}”`);
      return existing;
    };
    const existing = await list();
    if (existing) return transferFileId(existing);
    await window.cloudBridge?.mutateFile(target.providerId, "mkdir", { path, parentFileId: parentId }, target.accountId);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const created = await list();
      if (created) return transferFileId(created);
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`目标网盘未确认创建目录“${name}”`);
  };

  const buildTransferPlan = async (sourceFiles: RemoteItem[], targets: Task["targets"]) => {
    const plan: TransferPlanItem[] = [];
    let failures = 0;
    const visit = async (sourceFile: RemoteItem, target: Task["targets"][number], parentId: string, parentPath: string): Promise<void> => {
      const sourceAccount = accounts.find((account) => account.id === sourceFile.accountId && account.status === "connected");
      if (!sourceAccount) { failures += 1; return; }
      if (sourceFile.type === "file") {
        plan.push({ sourceFile, target: { ...target, parentId, parentPath } });
        return;
      }
      try {
        const targetFolderId = await ensureTransferFolder(target, parentId, parentPath, sourceFile.name);
        const targetFolderPath = `${parentPath === "/" ? "" : parentPath}/${sourceFile.name}`;
        const children = await window.cloudBridge?.listFiles(sourceAccount.providerId, transferPath(sourceFile), sourceAccount.id, transferFileId(sourceFile));
        if (!children) throw new Error("源目录读取失败");
        for (const child of children) await visit(child, target, targetFolderId, targetFolderPath);
      } catch (error) {
        failures += 1;
        setNotice(error instanceof Error ? error.message : `目录“${sourceFile.name}”转存失败`);
      }
    };
    for (const sourceFile of sourceFiles) for (const target of targets) await visit(sourceFile, target, target.parentId, target.parentPath);
    return { plan, failures };
  };

  const deleteFile = async (fileId: string) => {
    const file = state.files.find((item) => item.id === fileId);
    if (!file) return;
    setContextMenu(null);
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}，删除必须同步真实云盘`); return; }
    if (!window.confirm(`确定从${provider.name}删除“${file.name}”吗？文件会按平台规则进入云盘回收站或被删除。`)) return;
    setBusy(true);
    try {
      await window.cloudBridge?.mutateFile(providerId, "delete", { path: remotePath(file), fileId: remoteFileId(file), driveId: remoteDriveId(file) }, activeAccount.id);
      const next = { ...state, shareQueue: state.shareQueue.filter((item) => item.id !== fileId) };
      await persist(next);
      setSelected((current) => current.filter((id) => id !== fileId));
      await refreshAfterMutation(activeAccount, currentPath, next, [file]);
      setNotice(`已从${provider.name}删除“${file.name}”`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "删除失败，网盘未同步"); }
    finally { setBusy(false); }
  };

  const deleteSelectedFiles = async () => {
    if (!selected.length) { setNotice("请先勾选文件"); return; }
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}，删除必须同步真实云盘`); return; }
    const selectedItems = state.files.filter((file) => selected.includes(file.id));
    if (!window.confirm(`确定从${provider.name}删除选中的 ${selectedItems.length} 项吗？操作会同步到真实云盘。`)) return;
    setBusy(true);
    try {
      const succeeded: RemoteItem[] = [];
      const failed: string[] = [];
      try {
        await window.cloudBridge?.mutateFile(providerId, "delete", {
          path: remotePath(selectedItems[0]),
          paths: selectedItems.map((file) => remotePath(file)),
          fileId: remoteFileId(selectedItems[0]),
          fileIds: selectedItems.map((file) => remoteFileId(file)),
          driveId: remoteDriveId(selectedItems[0]),
        }, activeAccount.id);
        succeeded.push(...selectedItems);
      } catch (error) {
        failed.push(`${selectedItems.map((file) => file.name).join("、")}（${error instanceof Error ? error.message : "删除失败"}）`);
      }
      const succeededIds = new Set(succeeded.map((file) => file.id));
      const next = { ...state, shareQueue: state.shareQueue.filter((file) => !succeededIds.has(file.id)) };
      await persist(next);
      setSelected([]);
      await refreshAfterMutation(activeAccount, currentPath, next, succeeded);
      if (failed.length) {
        setNotice(`已同步删除 ${succeeded.length} 项，失败 ${failed.length} 项：${failed.slice(0, 2).join("；")}`);
      } else {
        setNotice(`已从${provider.name}同步删除 ${succeeded.length} 项`);
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : "批量删除失败，网盘未同步"); }
    finally { setBusy(false); }
  };

  const renameFile = async (fileId: string) => {
    const file = state.files.find((item) => item.id === fileId);
    if (!file) return;
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}，重命名必须同步真实云盘`); return; }
    const name = window.prompt("输入新名称", file.name)?.trim();
    if (!name || name === file.name) return;
    setBusy(true);
    try {
      const from = remotePath(file);
      const to = `${from.slice(0, from.lastIndexOf("/")) || ""}/${name}`;
      await window.cloudBridge?.mutateFile(providerId, "rename", { path: from, newPath: to, newName: name, fileId: remoteFileId(file), driveId: remoteDriveId(file) }, activeAccount.id);
      const next = { ...state, files: state.files.map((item) => item.id === fileId ? { ...item, name, providerMeta: item.providerMeta ? { ...item.providerMeta, path: `${remotePath(file).slice(0, remotePath(file).lastIndexOf("/")) || ""}/${name}` } : undefined } : item), shareQueue: state.shareQueue.map((item) => item.id === fileId ? { ...item, name } : item) };
      await persist(next);
      await refreshFiles(providerId, activeAccount.id, currentPath, next);
      setNotice(`已在${provider.name}重命名为“${name}”`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "重命名失败，网盘未同步"); }
    finally { setBusy(false); }
  };

  const runTransferTask = async (task: Task, sourceFiles: RemoteItem[], targets: Task["targets"], queuedState: AppState) => {
    setActiveTaskIds((current) => [...current, task.id]);
    setBusy(true);
    let workingState: AppState = { ...queuedState, tasks: queuedState.tasks.map((item) => item.id === task.id ? { ...item, status: "running", updatedAt: new Date().toISOString() } : item) };
    await persist(workingState);
    let completed = 0;
    setNotice("正在解析目录结构...");
    let prepared: Awaited<ReturnType<typeof buildTransferPlan>> | null = null;
    let failed = 0;
    let total = 0;
    try {
      prepared = await buildTransferPlan(sourceFiles, targets);
      failed = prepared.failures;
      total = prepared.plan.length + prepared.failures;
      for (const { sourceFile, target } of prepared.plan) {
        const sourceAccount = accounts.find((account) => account.id === sourceFile.accountId);
        if (!sourceAccount) { failed += 1; completed += 1; continue; }
        await waitForTaskResume(task.id);
        uploadProgressRef.current = { taskId: task.id, completed, total: Math.max(total, 1), fileProgress: 0 };
        try {
          await window.cloudBridge?.transferFile({
            sourceProviderId: sourceAccount.providerId,
            sourceAccountKey: sourceAccount.id,
            sourceFile,
            targetProviderId: target.providerId,
            targetAccountKey: target.accountId,
            targetParentId: target.parentId,
            targetParentPath: target.parentPath,
            taskId: task.id,
          });
        } catch (error) {
          failed += 1;
          if (isLoginError(error)) {
            workingState = { ...workingState, accounts: workingState.accounts.map((account) => account.id === target.accountId || account.id === sourceAccount.id ? { ...account, status: "expired", updatedAt: new Date().toISOString() } : account) };
          }
        }
        completed += 1;
        const progress = total ? Math.round((completed / total) * 100) : 100;
        workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? { ...item, status: pausedTaskIdsRef.current.has(task.id) ? "paused" : "running", progress, errorCount: failed, updatedAt: new Date().toISOString() } : item) };
        await persist(workingState);
      }
      const status: TaskStatus = failed === 0 ? "succeeded" : failed >= Math.max(total, 1) ? "failed" : "partial_failed";
      const finalTask = { ...task, status, progress: 100, errorCount: failed, updatedAt: new Date().toISOString() };
      workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? finalTask : item) };
      await persist(workingState);
      setNotice(failed ? `转存完成：成功 ${Math.max(0, prepared.plan.length - (failed - prepared.failures))} 个文件，失败 ${failed} 项` : prepared.plan.length ? `已完成 ${prepared.plan.length} 个文件转存` : "已完成空目录转存");

      // Uploading does not update the renderer cache. Refresh each destination
      // from the final persisted task state so the completed task remains visible.
      for (const target of targets) {
        await refreshFiles(target.providerId, target.accountId, target.parentPath, workingState, target.parentId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "转存任务失败";
      const finalTask: Task = { ...task, status: prepared?.plan.length ? "partial_failed" : "failed", progress: total ? Math.round((completed / total) * 100) : 0, errorCount: Math.max(1, failed), updatedAt: new Date().toISOString() };
      workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? finalTask : item) };
      await persist(workingState);
      setNotice(`转存失败：${message}`);
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      uploadProgressRef.current = null;
      setBusy(false);
    }
  };

  const startBatchShare = async () => {
    if (!state.shareQueue.length) { setNotice("分享列表为空"); return; }
    const task: Task = { id: crypto.randomUUID(), type: "share", title: "批量生成官方分享链接", source: `${state.shareQueue.length} 个文件`, targets: accounts.filter((account) => account.status === "connected").map((account) => ({ accountId: account.id, providerId: account.providerId, parentId: "root", parentPath: "/" })), progress: 0, errorCount: 0, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const days = shareDays === "永久" ? 0 : Number.parseInt(shareDays, 10) || 0;
    const queue = [...state.shareQueue];
    const previousResults = state.shareResults;
    const results: ShareResult[] = [];
    let workingState: AppState = { ...state, tasks: [task, ...state.tasks] };
    setActiveTaskIds((current) => [...current, task.id]);
    setBusy(true);
    await persist(workingState);
    try {
      for (const [index, file] of queue.entries()) {
        await waitForTaskResume(task.id);
        const account = accounts.find((item) => item.id === file.accountId);
        const providerId = account?.providerId;
        const password = sharePassword.trim() || generatedSharePassword();
        let result: ShareResult = { id: crypto.randomUUID(), taskId: task.id, accountId: file.accountId, providerId: providerId || "quark", fileId: file.id, fileName: file.name, status: "failed", error: "账号不存在或已移除" };
        if (account && providerId && account.status === "connected") {
          try {
            const shared = await window.cloudBridge?.createShare(providerId, { file, expireDays: days, isPublic: shareMode === "公开", password }, account.id);
            if (!shared?.url) throw new Error("云盘接口未返回官方分享链接");
            result = { ...result, providerId, status: "succeeded", url: shared.url, password: shared.password };
          } catch (error) {
            result = { ...result, providerId, status: "failed", error: error instanceof Error ? error.message : "创建官方分享链接失败" };
            if (isLoginError(error)) {
              workingState = {
                ...workingState,
                accounts: workingState.accounts.map((item) => item.id === account.id ? { ...item, status: "expired", updatedAt: new Date().toISOString() } : item),
              };
            }
          }
        }
        results.push(result);
        const progress = Math.round(((index + 1) / queue.length) * 100);
        workingState = { ...workingState, tasks: [{ ...task, progress, errorCount: results.filter((item) => item.status !== "succeeded").length, status: pausedTaskIdsRef.current.has(task.id) ? "paused" : "running", updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)], shareResults: [...results, ...previousResults] };
        await persist(workingState);
      }
      const failed = results.filter((item) => item.status !== "succeeded").length;
      const completed = { ...task, status: failed ? (failed === results.length ? "failed" : "partial_failed") as TaskStatus : "succeeded", progress: 100, errorCount: failed, updatedAt: new Date().toISOString() };
      await persist({ ...workingState, tasks: [completed, ...workingState.tasks.filter((item) => item.id !== task.id)], shareResults: [...results, ...previousResults] });
      setNotice(failed ? `已生成 ${results.length - failed} 条官方链接，${failed} 个失败` : `已生成 ${results.length} 条云盘官方分享链接`);
      setActiveView("shares");
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      setBusy(false);
    }
  };

  const copyResults = async () => {
    const lines = state.shareResults.filter((result) => result.status === "succeeded" && result.url).map((result) => formatShareLine(result.url!, result.password));
    if (!lines.length) { setNotice("当前没有可复制的官方分享结果"); return; }
    await navigator.clipboard.writeText(lines.join("\n"));
    setNotice(`已复制 ${lines.length} 条分享结果`);
  };

  const removeShareQueueItem = async (fileId: string) => {
    const file = state.shareQueue.find((item) => item.id === fileId);
    if (!file) return;
    await persist({ ...state, shareQueue: state.shareQueue.filter((item) => item.id !== fileId) });
    setNotice(`已从分享列表移除“${file.name}”`);
  };

  const removeShareResult = async (resultId: string) => {
    await persist({ ...state, shareResults: state.shareResults.filter((result) => result.id !== resultId) });
    setNotice("已删除该分享结果");
  };

  const clearShareResults = async () => {
    if (!state.shareResults.length) { setNotice("当前没有可清除的分享结果"); return; }
    await persist({ ...state, shareResults: [] });
    setNotice("已清除全部分享结果");
  };

  const refreshShareRecords = async () => {
    const connected = accounts;
    if (!connected.length) { setShareRecords([]); setNotice("请先登录至少一个网盘账号"); return; }
    if (shareRefreshInFlightRef.current) return;
    shareRefreshInFlightRef.current = true;
    setShareRecordsLoading(true);
    let latestRecords = shareRecords.filter((record) => connected.some((account) => account.id === record.accountId));
    setShareRecords((current) => current.filter((record) => connected.some((account) => account.id === record.accountId)));
    const errors: string[] = [];
    try {
      for (const [index, account] of connected.entries()) {
        const providerName = providerFor(account.providerId).name;
        setShareRefreshProgress(`正在读取 ${providerName}（${index + 1}/${connected.length}）`);
        try {
          const incoming = await window.cloudBridge?.listShares(account.providerId, account.id) || [];
          // Replace only this account as soon as its official response arrives.
          // Other providers keep their existing rows visible while they load.
          setShareRecords((current) => {
            latestRecords = [
            ...current.filter((record) => record.accountId !== account.id),
            ...incoming,
            ].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
            return latestRecords;
          });
        }
        catch (error) { errors.push(`${providerFor(account.providerId).name}：${error instanceof Error ? error.message : "获取失败"}`); }
      }
      setNotice(errors.length ? `已读取 ${latestRecords.length} 条分享记录；${errors.join("；")}` : `已刷新 ${latestRecords.length} 条官方分享记录`);
    } finally {
      shareRefreshInFlightRef.current = false;
      setShareRecordsLoading(false);
      setShareRefreshProgress("");
    }
  };

  const cancelShareRecord = async (record: ShareRecord) => {
    if (!window.confirm(`确定取消${providerFor(record.providerId).name}的分享“${record.fileName}”吗？`)) return;
    setShareRecordsLoading(true);
    try {
      await window.cloudBridge?.cancelShare(record.providerId, record.id, record.accountId);
      setShareRecords((current) => current.map((item) => item.id === record.id && item.accountId === record.accountId ? { ...item, status: "canceled" } : item));
      setNotice(`已取消${providerFor(record.providerId).name}分享`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "取消分享失败"); }
    finally { setShareRecordsLoading(false); }
  };

  const connectLogin = async () => {
    setBusy(true);
    try {
      await window.cloudBridge?.openLogin(providerId);
      setLoginStarted(true);
      setNotice(`${provider.name}官方二维码已打开，扫码确认后会自动保存账号`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "浏览器连接失败"); }
    setBusy(false);
  };

  const captureAccount = async () => {
    setBusy(true);
    try {
      const account = await window.cloudBridge?.captureAccount(providerId);
      if (account) {
        const next = { ...state, accounts: [...state.accounts.filter((item) => item.id !== account.id), account] };
        await persist(next);
        setAccountId(account.id);
        setNotice(`${provider.name}账号已保存，正在读取文件列表...`);
        setLoginStarted(false);
        setLoginOpen(false);
        await refreshFiles(providerId, account.id, "/", next);
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : "账号采集失败"); }
    setBusy(false);
  };

  const refreshAccount = async (account: Account) => {
    if (refreshingAccountId) return;
    setRefreshingAccountId(account.id);
    setNotice(`正在验证${providerFor(account.providerId).name}登录状态...`);
    try {
      const result = await window.cloudBridge?.validateAccount(account.id);
      if (!result) throw new Error("账号验证接口未加载，请重启应用");
      setState(result.state);
      setNotice(result.message);
      if (result.status === "expired" && account.id === accountId) setAccountId("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "账号验证失败");
    } finally {
      setRefreshingAccountId("");
    }
  };

  const pickLocalFiles = async () => {
    const paths = await window.cloudBridge?.pickFiles();
    if (!paths?.length) return;
    if (!activeAccount) { setNotice(`请先选择已登录的${provider.name}账号`); return; }
    const target = { accountId: activeAccount.id, providerId: activeAccount.providerId, parentId: currentPath === "/" ? "root" : folderIdsRef.current[folderKey(providerId, activeAccount.id, currentPath)] || currentPath, parentPath: currentPath };
    const targets = [target];
    const targetProvider = providerFor(target.providerId);
    const task: Task = { id: crypto.randomUUID(), type: "upload", title: `本地文件上传到${targetProvider.name}`, source: paths.map((path) => path.split(/[\\/]/).pop()).join(", "), targets, progress: 0, errorCount: 0, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    let workingState: AppState = { ...state, tasks: [task, ...state.tasks] };
    setActiveTaskIds((current) => [...current, task.id]);
    setBusy(true);
    setActiveView("tasks");
    await persist(workingState);
    let completed = 0;
    let failed = 0;
    const total = paths.length * targets.length;
    try {
      for (const path of paths) {
        for (const target of targets) {
          await waitForTaskResume(task.id);
          uploadProgressRef.current = { taskId: task.id, completed, total, fileProgress: 0 };
          try {
            await window.cloudBridge?.uploadFile(target.providerId, { filePath: path, parentId: target.parentId, parentPath: target.parentPath, taskId: task.id }, target.accountId);
          } catch (error) {
            failed += 1;
            if (isLoginError(error)) workingState = { ...workingState, accounts: workingState.accounts.map((account) => account.id === target.accountId ? { ...account, status: "expired", updatedAt: new Date().toISOString() } : account) };
          }
          completed += 1;
          const progress = Math.round((completed / total) * 100);
          workingState = { ...workingState, tasks: [{ ...task, status: pausedTaskIdsRef.current.has(task.id) ? "paused" : "running", progress, errorCount: failed, updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)] };
          await persist(workingState);
        }
      }
      const status: TaskStatus = failed === 0 ? "succeeded" : failed === total ? "failed" : "partial_failed";
      await persist({ ...workingState, tasks: [{ ...task, status, progress: 100, errorCount: failed, updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)] });
      setNotice(failed ? `${targetProvider.name}上传完成：成功 ${total - failed} 个文件，失败 ${failed} 个文件` : `已上传 ${paths.length} 个文件到${targetProvider.name}`);
      if (activeAccount) await refreshFiles(providerId, activeAccount.id, currentPath, workingState, currentPath === "/" ? undefined : folderIdsRef.current[folderKey(providerId, activeAccount.id, currentPath)]);
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      uploadProgressRef.current = null;
      setBusy(false);
    }
  };

  return <div className="app-shell">
    <aside className="sidebar pantools-sidebar">
      <div className="account-summary"><span className="account-avatar">云</span><div><strong>{accounts.length} 个账号</strong><small>{formatBytes(activeAccount?.storageUsed)} / {formatBytes(activeAccount?.storageTotal)}</small></div></div>
      <button className="add-account-button" onClick={() => setLoginOpen(true)}><Plus size={16} />添加账号</button>
      <nav className="side-nav pantools-nav">
        <button className={activeView === "files" ? "active" : ""} onClick={() => setActiveView("files")}><HardDrive size={17} />文件管理</button>
        <button className={activeView === "shares" ? "active" : ""} onClick={() => setActiveView("shares")}><Share2 size={17} />批量分享<span className="nav-count">{state.shareQueue.length || ""}</span></button>
        <button onClick={() => { setActiveView("files"); setOperation("转存列表"); setNotice("勾选文件后点击确认，选择目标网盘"); }}><Send size={17} />批量转存</button>
        <button onClick={() => setNotice("请在文件管理中选择文件，再使用重命名操作")}><Pencil size={17} />批量重命名</button>
        <button onClick={() => setNotice("请在文件管理中选择文件，再加入复制任务")}><Copy size={17} />批量复制</button>
        <button onClick={() => setNotice("请在文件管理中选择文件，再加入移动任务")}><Move size={17} />批量移动</button>
        <button className={activeView === "myShares" ? "active" : ""} onClick={() => { setActiveView("myShares"); void refreshShareRecords(); }}><Link2 size={17} />我的分享</button>
        <button onClick={() => setNotice("链接检测将在平台适配完成后开放")}><Check size={17} />链接检测</button>
        <button className={activeView === "tasks" ? "active" : ""} onClick={() => setActiveView("tasks")}><ListChecks size={17} />链接任务</button>
        <button onClick={() => setNotice("链接监控不在首版范围内")}><RefreshCw size={17} />链接监控</button>
        <button onClick={() => setNotice("群组管理与同步不在首版范围内")}><Users size={17} />群组管理 / 同步</button>
        <button onClick={() => setNotice("回收站将在平台文件适配完成后开放")}><Trash2 size={17} />回收站</button>
        <button className={activeView === "accounts" ? "active" : ""} onClick={() => setActiveView("accounts")}><Users size={17} />账号池</button>
        <button onClick={() => setNotice("资源库不在首版范围内")}><Archive size={17} />资源库</button>
        <button onClick={() => void pickLocalFiles()}><Upload size={17} />同步上传 / 下载</button>
        <button onClick={() => setNotice("在线管理将在平台适配完成后开放")}><Cloud size={17} />在线管理</button>
      </nav>
      <div className="sidebar-footer"><button onClick={() => setNotice("使用反馈：请记录操作步骤与错误提示")}>其它 / 反馈</button><button onClick={() => setNotice("设置功能将在真实平台适配完成后开放")}><Settings size={16} />设置</button></div>
    </aside>

    <main className="main-panel">
      <header className="topbar pantools-topbar"><div className="header-select"><span className="provider-logo small" style={{ background: provider.color }}>{provider.initials}</span><select value={providerId} onChange={(event) => setProvider(event.target.value as ProviderId)}>{providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><div className="header-select"><Users size={15} /><select value={activeAccount?.id || ""} onChange={(event) => { setAccountId(event.target.value); setCurrentPath("/"); setSelected([]); }}><option value="">{activeAccounts.length ? "请选择账号" : "未登录"}</option>{activeAccounts.map((account) => <option key={account.id} value={account.id}>{account.displayName}</option>)}</select></div>{!activeAccount && <button className="top-login-button" onClick={() => setLoginOpen(true)}><LogIn size={14} />登录{provider.short}</button>}<div className="header-search"><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="输入关键词，多个用逗号分割" /><button onClick={() => setNotice(search ? `已按“${search}”筛选` : "请输入关键词")}>搜索</button></div><label className="multi-search"><input type="checkbox" onChange={(event) => setNotice(event.target.checked ? "多账号搜索已启用" : "多账号搜索已关闭")} />多账号搜索</label><div className="top-actions"><IconButton label="刷新文件列表" disabled={busy} onClick={() => void refreshFiles()}><RefreshCw className={busy ? "spin" : ""} size={17} /></IconButton><IconButton label="添加账号" onClick={() => setLoginOpen(true)}><Plus size={17} /></IconButton></div></header>

      {activeView === "files" && <section className="workspace pantools-workspace" onClick={() => setContextMenu(null)} onContextMenu={(event) => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY }); }}><div className="pathbar pantools-pathbar"><IconButton label="返回上级" onClick={() => void goUp()}><ArrowLeft size={16} /></IconButton><IconButton label="刷新" disabled={busy} onClick={() => void refreshFiles()}><RefreshCw className={busy ? "spin" : ""} size={16} /></IconButton><IconButton label="首页" onClick={() => { setCurrentPath("/"); setSelected([]); void refreshFiles(providerId, activeAccount?.id, "/"); }}><Folder size={16} /></IconButton><IconButton label="新建文件夹" disabled={busy || !activeAccount?.id} onClick={createFolderFromUi}><FolderPlus size={16} /></IconButton><span>{currentPath === "/" ? "首页" : currentPath}</span><ChevronDown size={14} /></div>
        <div className="file-actions"><select value={operation} onChange={(event) => setOperation(event.target.value)}><option>请选择操作类型</option><option>分享列表</option><option>转存列表</option><option>上传任务</option></select><button className="button secondary operation-confirm" disabled={busy || !selected.length || operation === "请选择操作类型"} onClick={() => void confirmOperation()}><Check size={14} />确认</button><button className="button primary transfer-action" disabled={busy || !selected.length} onClick={() => openTransferDialog()}><Send size={14} />转存{selected.length ? `（${selected.length}）` : ""}</button><button className="button secondary" disabled={busy || !selected.length} onClick={() => copyToInternalClipboard()}>复制{selected.length ? `（${selected.length}）` : ""}</button><button className="button secondary" disabled={busy || !clipboardItems.length} onClick={() => void pasteFromInternalClipboard()}>粘贴</button><button className="danger-button" disabled={busy || !selected.length} onClick={() => void deleteSelectedFiles()}>删除选中{selected.length ? `（${selected.length}）` : ""}</button><span className="file-actions-spacer" /> <button className="button secondary" disabled={busy} onClick={() => void pickLocalFiles()}><Upload size={15} />上传</button></div>
        <div className="table-wrap pantools-table" onContextMenu={(event) => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY }); }}><table><thead><tr><th className="check-cell"><input type="checkbox" checked={!!files.length && selected.length === files.length} onChange={(event) => setSelected(event.target.checked ? files.map((file) => file.id) : [])} /></th><th>文件名</th><th>大小</th><th>修改时间</th><th className="action-cell">操作</th></tr></thead><tbody>{files.map((file) => <tr key={file.id} className={selected.includes(file.id) ? "row-selected" : ""} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); setContextMenu({ x: event.clientX, y: event.clientY, file }); }}><td className="check-cell"><input type="checkbox" disabled={busy} checked={selected.includes(file.id)} onChange={() => setSelected((current) => current.includes(file.id) ? current.filter((id) => id !== file.id) : [...current, file.id])} /></td><td><button className={`file-name file-name-button ${file.type === "folder" ? "folder-name-button" : ""}`} disabled={busy} onClick={() => void openFolder(file)} title={file.type === "folder" ? "点击进入文件夹" : file.name}>{file.type === "folder" ? <Folder className="folder-icon" size={20} fill="#ffcb45" /> : file.name.endsWith(".zip") || file.name.endsWith(".7z") ? <FileArchive className="file-icon orange" size={19} /> : file.name.endsWith(".pdf") ? <FileText className="file-icon red" size={19} /> : <File className="file-icon" size={19} />}<span>{file.name}</span></button></td><td className="muted-cell">{formatBytes(file.size)}</td><td className="muted-cell">{formatDate(file.modifiedAt)}</td><td className="row-actions"><button disabled={busy} onClick={() => openTransferDialog([file.id])}>转存</button><button disabled={busy} onClick={() => void addToShareQueue([file.id])}>分享</button><button disabled={busy} onClick={() => void renameFile(file.id)}>重命名</button><button className="danger-button small" disabled={busy} onClick={() => void deleteFile(file.id)}>删除</button></td></tr>)}{!files.length && <tr><td colSpan={5} className="empty-state"><Database size={28} /><strong>当前目录没有匹配文件</strong><span>尝试调整搜索关键词或切换账号</span></td></tr>}</tbody></table></div>
        {contextMenu && <div className="context-menu" style={{ left: contextMenu.x, top: contextMenu.y }} onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.preventDefault()}><button onClick={() => copyToInternalClipboard(contextMenu.file)} disabled={busy || (!contextMenu.file && !selected.length)}>复制</button><button onClick={() => void pasteFromInternalClipboard()} disabled={busy || !clipboardItems.length}>粘贴</button><button onClick={createFolderFromUi} disabled={busy || !activeAccount?.id}>新建文件夹</button>{contextMenu.file && <><div className="context-divider" /><button className="context-danger" onClick={() => void deleteFile(contextMenu.file!.id)} disabled={busy}>删除</button></>}</div>}
        <div className="bottom-bar pantools-bottom"><div><button className="button primary" disabled={busy || !selected.length} onClick={() => openTransferDialog()}><Send size={15} />转存到网盘</button><button className="button success" onClick={() => setNotice("目录树将在平台文件适配完成后生成")}><FolderTree size={15} />生成目录树</button><select><option>请选择加入的遍历类型</option><option>仅当前目录</option><option>递归保留目录结构</option></select></div><div><button className="button success" onClick={() => setNotice("快速存转链接需各平台适配器完成后开放")}><Link2 size={15} />快速存转链接</button><button className="button secondary" onClick={() => setNotice("导出任务日志功能将在下一步加入")}><Download size={15} />导出</button><button className="button ghost" onClick={() => setNotice("当前没有运行中的任务")}>停止</button><button className="button success" onClick={() => setSelected(files.map((file) => file.id))}>获取全部</button></div></div>
      </section>}

      {activeView === "shares" && <ShareView state={state} setActiveView={setActiveView} startBatchShare={startBatchShare} copyResults={copyResults} removeShareQueueItem={removeShareQueueItem} removeShareResult={removeShareResult} clearShareResults={clearShareResults} setNotice={setNotice} shareDays={shareDays} setShareDays={setShareDays} shareMode={shareMode} setShareMode={setShareMode} sharePassword={sharePassword} setSharePassword={setSharePassword} />}
      {activeView === "myShares" && <MySharesView records={shareRecords} loading={shareRecordsLoading} progress={shareRefreshProgress} refresh={refreshShareRecords} cancel={cancelShareRecord} setNotice={setNotice} />}
      {activeView === "tasks" && <TaskView tasks={state.tasks} busy={busy} activeTaskIds={activeTaskIds} setTaskPaused={setTaskPaused} clearTasks={clearTasks} />}
      {activeView === "accounts" && <AccountView accounts={accounts} setProvider={setProvider} openLogin={() => setLoginOpen(true)} onRefresh={refreshAccount} refreshingAccountId={refreshingAccountId} onRelogin={(account) => { setProvider(account.providerId); setLoginOpen(true); }} onLogout={(account) => {
        void (async () => {
          if (!window.confirm(`确定退出“${account.displayName}”吗？本机保存的登录会话也会删除。`)) return;
          const next = await window.cloudBridge?.logoutAccount(account.id);
          if (!next) return;
          setState(next);
          if (account.id === accountId) setAccountId(next.accounts.find((item) => item.providerId === providerId)?.id || "");
          setNotice(`${providerFor(account.providerId).name}账号已退出，本地会话已删除`);
        })();
      }} />}
    </main>

    <aside className="right-rail"><div className="rail-head"><strong>今日概览</strong><span>09月07日</span></div><div className="metric-grid"><div><span className="metric-icon blue"><Zap size={15} /></span><strong>{completedTasks}</strong><small>已完成任务</small></div><div><span className="metric-icon green"><Share2 size={15} /></span><strong>{state.shareResults.filter((result) => result.status === "succeeded").length}</strong><small>已生成分享</small></div></div><div className="rail-section"><div className="rail-title">任务状态 <button onClick={() => setActiveView("tasks")}>查看全部 <ArrowRight size={13} /></button></div>{state.tasks.slice(0, 3).map((task) => <div className="mini-task" key={task.id}><span className={`task-dot ${task.status}`} /><div><strong>{task.title}</strong><small>{taskLabel[task.status]} · {task.progress}%</small></div><span className="mini-progress"><i style={{ width: `${task.progress}%` }} /></span></div>)}{!state.tasks.length && <div className="rail-empty">还没有运行中的任务</div>}</div><div className="rail-section safety-card"><div className="safety-icon"><ShieldCheck size={19} /></div><div><strong>本地安全存储</strong><p>账号会话使用 Windows DPAPI 加密，数据不会上传服务器。</p></div></div><div className="rail-section quick-actions"><div className="rail-title">快捷操作</div><button onClick={() => setActiveView("files")}><Upload size={16} />上传到多个网盘<ArrowRight size={14} /></button><button onClick={() => setActiveView("shares")}><Link2 size={16} />复制分享结果<ArrowRight size={14} /></button><button onClick={() => setLoginOpen(true)}><LogIn size={16} />连接新账号<ArrowRight size={14} /></button></div></aside>

    <div className="toast"><span className="toast-dot" />{notice}</div>
      {transferDialogOpen && <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setTransferDialogOpen(false)}><div className="modal transfer-modal"><div className="modal-head"><div><div className="eyebrow">转存任务</div><h2>选择目标网盘</h2></div><IconButton label="关闭" onClick={() => setTransferDialogOpen(false)}><X size={18} /></IconButton></div><div className="transfer-summary"><strong>{transferFiles.length}</strong><span>个已选项目</span><span className="summary-divider" /><span>文件夹会保留原目录结构</span></div><div className="transfer-targets">{transferCandidates.map((account) => { const targetProvider = providerFor(account.providerId); const selectedTarget = transferTargetAccountId === account.id; return <label className={`transfer-target ${selectedTarget ? "selected" : ""}`} key={account.id}><input type="radio" name="transfer-target" value={account.id} checked={selectedTarget} onChange={() => setTransferTargetAccountId(account.id)} /><span className="provider-logo" style={{ background: targetProvider.color }}>{targetProvider.initials}</span><span className="transfer-target-copy"><strong>{targetProvider.name}</strong><small>{account.displayName}</small></span><span className="transfer-target-check"><Check size={15} /></span></label>; })}</div><div className="modal-note"><ShieldCheck size={17} /><span>文件会在本机临时中转；目录会先在目标网盘创建。进度和失败数量会实时写入任务中心。</span></div><div className="modal-actions"><button className="button secondary" onClick={() => setTransferDialogOpen(false)}>取消</button><button className="button primary" disabled={busy || !transferTargetAccountId} onClick={() => void startTransfer()}><Send size={16} />开始转存</button></div></div></div>}
      {folderDialogOpen && <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setFolderDialogOpen(false)}><div className="modal folder-modal"><div className="modal-head"><div><div className="eyebrow">文件管理</div><h2>新建文件夹</h2></div><IconButton label="关闭" onClick={() => setFolderDialogOpen(false)}><X size={18} /></IconButton></div><p className="modal-copy">将在{provider.name}的“{currentPath === "/" ? "首页" : currentPath}”中创建文件夹，并在云端刷新确认。</p><label>文件夹名称<input autoFocus value={folderName} onChange={(event) => setFolderName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") submitFolderDialog(); }} placeholder="请输入文件夹名称" maxLength={120} /></label><div className="modal-actions"><button className="button secondary" onClick={() => setFolderDialogOpen(false)}>取消</button><button className="button primary" onClick={submitFolderDialog}><FolderPlus size={16} />创建并同步</button></div></div></div>}
      {loginOpen && <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setLoginOpen(false)}><div className="modal"><div className="modal-head"><div><div className="eyebrow">账号连接</div><h2>添加网盘账号</h2></div><IconButton label="关闭" onClick={() => { setLoginStarted(false); setLoginOpen(false); }}><X size={18} /></IconButton></div><p className="modal-copy">选择网盘后打开官方二维码。扫码确认后，云桥会自动检测登录结果、保存账号并刷新文件列表。</p><label>网盘平台<div className="modal-select"><span className="provider-logo small" style={{ background: provider.color }}>{provider.initials}</span><select value={providerId} onChange={(event) => { setProvider(event.target.value as ProviderId); setLoginStarted(false); }}>{providers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select><ChevronDown size={14} /></div></label><div className={`login-status ${loginStarted ? "started" : ""}`}><span className="status-dot" /><span>{loginStarted ? "二维码已打开，扫码确认后将自动保存" : "点击下方按钮打开官方二维码"}</span></div><div className="modal-note"><ShieldCheck size={17} /><span>登录窗口只用于扫码；登录成功后自动隐藏，文件管理直接使用后台接口。</span></div><div className="modal-actions"><button className="button secondary" onClick={() => { setLoginStarted(false); setLoginOpen(false); }}>取消</button><button className="button primary" disabled={busy} onClick={connectLogin}>{busy ? <LoaderCircle className="spin" size={16} /> : <ExternalLink size={16} />}{loginStarted ? "重新打开二维码" : "打开二维码"}</button><button className="button success" disabled={busy || !loginStarted} onClick={captureAccount}><Check size={16} />手动采集（备用）</button></div></div></div>}
  </div>;
}

function ShareView({ state, setActiveView, startBatchShare, copyResults, removeShareQueueItem, removeShareResult, clearShareResults, setNotice, shareDays, setShareDays, shareMode, setShareMode, sharePassword, setSharePassword }: { state: AppState; setActiveView: (view: "files" | "shares" | "tasks" | "accounts") => void; startBatchShare: () => void; copyResults: () => void; removeShareQueueItem: (fileId: string) => Promise<void>; removeShareResult: (resultId: string) => Promise<void>; clearShareResults: () => Promise<void>; setNotice: (notice: string) => void; shareDays: string; setShareDays: (value: string) => void; shareMode: string; setShareMode: (value: string) => void; sharePassword: string; setSharePassword: (value: string) => void }) {
  const copyUrl = async (result: ShareResult) => {
    if (!result.url) return;
    await navigator.clipboard.writeText(result.url);
    setNotice("已复制官方分享链接");
  };
  const copyOne = async (result: ShareResult) => {
    if (!result.url) return;
    await navigator.clipboard.writeText(formatShareLine(result.url, result.password));
    setNotice("已复制完整分享信息");
  };
  const succeededResults = state.shareResults.filter((result) => result.status === "succeeded" && result.url);
  const failedResults = state.shareResults.filter((result) => result.status !== "succeeded" || !result.url);
  return <section className="workspace">
    <div className="page-heading"><div><div className="eyebrow">SHARE QUEUE</div><h1>分享列表</h1><p>跨网盘整理待分享文件，统一设置后批量执行。</p></div><div className="heading-actions"><button className="button secondary" onClick={copyResults}><Copy size={16} />复制已完成结果</button><button className="button primary" disabled={!state.shareQueue.length} onClick={() => void startBatchShare()}><Share2 size={16} />开始批量分享</button></div></div>
    <div className="share-settings"><div><span className="setting-label">有效期</span><select value={shareDays} onChange={(event) => setShareDays(event.target.value)}><option>永久</option><option>7天</option><option>30天</option><option>180天</option></select></div><div><span className="setting-label">访问权限</span><select value={shareMode} onChange={(event) => setShareMode(event.target.value)}><option>私密</option><option>公开</option></select></div><div><span className="setting-label">提取码</span><input value={sharePassword} onChange={(event) => setSharePassword(event.target.value)} placeholder="留空则由云盘生成" maxLength={8} /></div><div className="unsupported-note"><ShieldCheck size={15} />只显示云盘接口返回的官方链接</div></div>
    <div className="queue-summary"><span className="summary-number">{state.shareQueue.length}</span><span>个待分享文件</span><span className="summary-divider" /><span>来自 {new Set(state.shareQueue.map((file) => file.accountId)).size} 个账号</span></div>
    <div className="table-wrap share-table"><table><thead><tr><th>文件</th><th>来源网盘</th><th>原目录</th><th>加入时间</th><th>操作</th></tr></thead><tbody>{state.shareQueue.map((file) => { const account = state.accounts.find((item) => item.id === file.accountId); const drive = account ? providerFor(account.providerId) : providerFor("quark"); return <tr key={file.id}><td><div className="file-name"><FileArchive className="file-icon orange" size={19} /><span>{file.name}</span></div></td><td><span className="drive-badge" style={{ color: drive.color }}>{drive.name}</span></td><td className="muted-cell">{file.providerMeta?.path || "/"}</td><td className="muted-cell">刚刚</td><td><button className="text-button remove-queue-button" onClick={() => void removeShareQueueItem(file.id)}>移除</button></td></tr>; })}{!state.shareQueue.length && <tr><td colSpan={5} className="empty-state"><Share2 size={28} /><strong>分享列表还是空的</strong><span>到文件管理中勾选文件并加入分享列表</span><button className="button secondary" onClick={() => setActiveView("files")}>打开文件管理</button></td></tr>}</tbody></table></div>
    <div className="result-heading"><div><strong>分享结果</strong><span>复制格式：链接丨提取码：xxxx</span></div><div className="result-actions"><div className="result-summary"><span>{succeededResults.length} 成功</span><span>{failedResults.length} 失败</span></div><button className="text-button clear-results-button" disabled={!state.shareResults.length} onClick={() => void clearShareResults()}>清除全部结果</button></div></div>
    {!state.shareResults.length && <div className="share-results-empty">暂未生成分享结果</div>}
    {succeededResults.length > 0 && <div className="share-result-list">{succeededResults.map((result) => <article className="share-result-card succeeded" key={result.id}><div className="share-result-main"><div className="share-result-title"><FileArchive className="file-icon orange" size={19} /><strong>{result.fileName}</strong><span className="drive-badge" style={{ color: providerFor(result.providerId).color }}>{providerFor(result.providerId).name}</span><span className="status-label succeeded">已生成</span></div><div className="share-link-row"><span className="share-field-label">官方链接</span><a className="share-result-link" href={result.url} title={result.url} onClick={(event) => { event.preventDefault(); void window.cloudBridge?.openExternal(result.url!); }}>{result.url}</a><button className="icon-button compact" title="复制链接" aria-label="复制链接" onClick={() => void copyUrl(result)}><Copy size={15} /></button></div></div><div className="share-result-side"><span className="share-field-label">提取码</span><strong className="share-password">{result.password || "云盘未返回"}</strong><button className="text-button" onClick={() => void copyOne(result)}>复制完整信息</button><button className="text-button delete-result-button" onClick={() => void removeShareResult(result.id)}>删除结果</button></div></article>)}</div>}
    {failedResults.length > 0 && <div className="failed-results"><div className="failed-results-heading"><strong>未生成链接</strong><span>以下项目未返回官方链接，保留接口错误供排查</span></div>{failedResults.map((result) => <article className="share-result-card failed" key={result.id}><div className="share-result-title"><FileArchive className="file-icon orange" size={18} /><strong>{result.fileName}</strong><span className="drive-badge" style={{ color: providerFor(result.providerId).color }}>{providerFor(result.providerId).name}</span><span className="status-label failed">失败</span><button className="text-button delete-result-button" onClick={() => void removeShareResult(result.id)}>删除结果</button></div><p className="share-error">{result.error || "云盘接口未返回官方分享链接"}</p></article>)}</div>}
    <div className="info-banner"><Zap size={17} /><span>留空提取码时，以云盘官方接口实际返回的提取码为准；未返回时不会伪造。</span></div>
  </section>;
}

function MySharesView({ records, loading, progress, refresh, cancel, setNotice }: { records: ShareRecord[]; loading: boolean; progress: string; refresh: () => Promise<void>; cancel: (record: ShareRecord) => Promise<void>; setNotice: (notice: string) => void }) {
  const copy = async (record: ShareRecord) => {
    if (!record.url) return;
    await navigator.clipboard.writeText(formatShareLine(record.url, record.password));
    setNotice("已复制官方分享链接");
  };
  const statusText: Record<ShareRecord["status"], string> = { active: "分享中", expired: "已过期", canceled: "已取消", unknown: "未知" };
  return <section className="workspace">
    <div className="page-heading"><div><h1>我的分享</h1><p>{progress || "直接读取每个已登录网盘的官方分享记录，取消操作会同步到云盘。"}</p></div><button className="button secondary" disabled={loading} onClick={() => void refresh()}><RefreshCw className={loading ? "spin" : ""} size={15} />{loading ? "正在刷新" : "刷新官方记录"}</button></div>
    <div className="share-record-summary"><span className="summary-number">{records.length}</span><span>条官方分享</span><span className="summary-divider" /><span>{records.filter((record) => record.status === "active").length} 条分享中</span></div>
    <div className="table-wrap share-table share-record-table"><table><thead><tr><th>文件</th><th>网盘</th><th>官方链接</th><th>浏览</th><th>分享时间</th><th>状态</th><th>操作</th></tr></thead><tbody>{records.map((record) => { const drive = providerFor(record.providerId); const canCancel = record.status === "active" && Boolean(record.id); const cancelLabel = record.status === "active" ? "取消分享" : record.status === "expired" ? "已过期" : record.status === "canceled" ? "已取消" : "状态未知"; return <tr key={`${record.accountId}:${record.id}`}><td><div className="file-name"><FileArchive className="file-icon orange" size={18} /><span title={record.fileName}>{record.fileName}</span></div></td><td><span className="drive-badge" style={{ color: drive.color }}>{drive.name}</span></td><td>{record.url ? <a className="share-record-link" href={record.url} title={record.url} onClick={(event) => { event.preventDefault(); void window.cloudBridge?.openExternal(record.url!); }}>{record.url}</a> : <span className="muted-cell">未返回链接</span>}</td><td className="muted-cell">{record.viewCount ?? 0}</td><td className="muted-cell">{formatDate(record.createdAt)}</td><td><span className={`status-label ${record.status}`}>{statusText[record.status]}</span></td><td className="row-actions"><button disabled={!record.url} onClick={() => void copy(record)}>复制</button><button className="danger-text-button" disabled={loading || !canCancel} onClick={() => void cancel(record)}>{cancelLabel}</button></td></tr>; })}{!records.length && <tr><td colSpan={7} className="empty-state"><Link2 size={28} /><strong>暂无官方分享记录</strong><span>点击刷新，读取已登录网盘的官方记录</span></td></tr>}</tbody></table></div>
    <div className="info-banner"><ShieldCheck size={17} /><span>浏览量、时间、状态和取消结果均来自网盘官方接口；不同网盘可能不返回全部字段。</span></div>
  </section>;
}

function TaskView({ tasks, busy, activeTaskIds, setTaskPaused, clearTasks }: { tasks: Task[]; busy: boolean; activeTaskIds: string[]; setTaskPaused: (taskId: string, pause: boolean) => Promise<void>; clearTasks: () => Promise<void> }) {
  const activeIds = new Set(activeTaskIds);
  return <section className="workspace"><div className="page-heading"><div><div className="eyebrow">TASK CENTER</div><h1>任务中心</h1><p>执行中的任务可暂停，并在当前云盘请求完成后继续或暂停后续请求。</p></div><div className="task-heading-actions"><div className="task-live">{busy && <><span className="status-dot" />后台执行中</>}</div><button className="button secondary" disabled={!tasks.length || activeTaskIds.length > 0} onClick={() => void clearTasks()}><Trash2 size={15} />清除任务</button></div></div><div className="task-list">{tasks.map((task) => { const active = activeIds.has(task.id); const canPause = active && task.status === "running"; const canResume = active && task.status === "paused"; const label = canPause ? "暂停任务" : canResume ? "继续任务" : task.status === "paused" ? "该任务无法在重启后继续" : "任务已结束"; return <article className="task-card" key={task.id}><div className={`task-type-icon ${task.type}`}><span>{task.type === "share" ? <Share2 size={18} /> : task.type === "upload" ? <Upload size={18} /> : <Send size={18} />}</span></div><div className="task-main"><div className="task-card-head"><strong>{task.title}</strong><span className={`status-label ${task.status}`}>{taskLabel[task.status]}</span></div><p>{task.source}</p><div className="task-progress"><i style={{ width: `${task.progress}%` }} /></div><div className="task-meta"><span>{task.progress}%</span><span>{task.targets.length} 个目标账号</span><span>{new Date(task.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</span></div></div><IconButton label={label} disabled={!canPause && !canResume} onClick={() => void setTaskPaused(task.id, canPause)}>{canPause ? <Pause size={16} /> : canResume ? <Play size={16} /> : task.status === "succeeded" ? <Check size={16} /> : <Play size={16} />}</IconButton></article>; })}{!tasks.length && <div className="empty-panel"><ListChecks size={34} /><strong>还没有任务记录</strong><span>在文件管理中选择文件，创建上传、转存或分享任务。</span></div>}</div></section>;
}

function AccountView({ accounts, setProvider, openLogin, onRefresh, refreshingAccountId, onRelogin, onLogout }: { accounts: Account[]; setProvider: (provider: ProviderId) => void; openLogin: () => void; onRefresh: (account: Account) => Promise<void>; refreshingAccountId: string; onRelogin: (account: Account) => void; onLogout: (account: Account) => void }) {
  const statusLabel = (status: Account["status"]) => status === "connected" ? "已连接" : status === "expired" ? "登录已失效" : "验证失败";
  return <section className="workspace"><div className="page-heading"><div><div className="eyebrow">ACCOUNT VAULT</div><h1>账号管理</h1><p>点击刷新会通过网盘只读接口校验登录状态，凭据只保存在本机加密存储中。</p></div><button className="button primary" onClick={openLogin}><Plus size={16} />添加账号</button></div><div className="account-grid">{providers.map((provider) => <div className="account-panel" key={provider.id}><div className="account-panel-head"><span className="provider-logo" style={{ background: provider.color }}>{provider.initials}</span><div><strong>{provider.name}</strong><small>{accounts.filter((account) => account.providerId === provider.id).length} 个账号</small></div><button className="icon-button" title={`添加${provider.name}账号`} onClick={() => { setProvider(provider.id); openLogin(); }}><Plus size={17} /></button></div>{accounts.filter((account) => account.providerId === provider.id).map((account) => { const refreshing = refreshingAccountId === account.id; return <div className="account-row" key={account.id}><span className={`status-dot ${account.status}`} /><div><strong>{account.displayName}</strong><small>{account.nickname}</small></div><span className={`account-status ${account.status}`}>{statusLabel(account.status)}</span>{account.status !== "connected" && <button className="text-button" disabled={refreshing} onClick={() => onRelogin(account)}>重新登录</button>}<button className="text-button" disabled={Boolean(refreshingAccountId)} onClick={() => void onRefresh(account)}>{refreshing ? "验证中" : "刷新"}</button><button className="text-button danger-text" disabled={refreshing} onClick={() => onLogout(account)}>退出账号</button></div>; })}{!accounts.some((account) => account.providerId === provider.id) && <button className="add-account-empty" onClick={() => { setProvider(provider.id); openLogin(); }}><Plus size={15} />连接{provider.name}</button>}</div>)}</div><div className="security-footer"><ShieldCheck size={18} /><div><strong>安全说明</strong><span>刷新只发起只读校验请求。Cookie 和令牌不写入日志，不进入导出文件。</span></div></div></section>;
}

export default App;
