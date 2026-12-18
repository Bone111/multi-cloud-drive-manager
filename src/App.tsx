import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, ArrowLeft, ArrowUp, Check, ChevronDown, Clipboard, Copy, Folder, FolderPlus,
  HardDrive, Info, Keyboard, Link2, ListChecks, LoaderCircle, LogIn, Pause, Play, Plus, RefreshCw, Search,
  Send, Share2, ShieldCheck, Store, Upload, X,
} from "lucide-react";
import type { Account, AccountMembership, AccountStorage, AppState, ProviderId, RemoteItem, ShareHealthResult, ShareRecord, ShareResult, Task, TaskPlanFile, TaskStatus } from "../electron/types";
import type { LocalUploadEntry } from "../electron/localUploadPaths";
import { formatShareLine, nextStatus, withLocalSharePasswords } from "./taskEngine";
import { buildLocalUploadPlan, planFileDone, planFilePending, planFileState, planPendingEntries, planProgress, planTargetKey, planUploadProgress, type LocalPlanEntry } from "./taskPlan";
import { applyShareCancelOutcome, expiredShareTargets, groupShareCancelTargets, mergeShareRecords, retainShareRecords } from "./shareRecords";
import { formatBytes, formatSpeed, taskLabel, taskTone } from "./format";
import { providerCan, providerFor, providerList, shareDaysFromValue } from "./providerMeta";
import { diagnose, looksLikeSessionError, type Notice, type NoticeKind } from "./diagnostics";
import { accountHealth, dropAccountNotices, expireAccounts, needsRelogin, sessionNoticeTitle } from "./sessionHealth";
import { storageSummary, storageSummaryOf } from "./storage";
import { Button, Dot, EmptyState, IconButton, MembershipBadge, Modal, NoticeStack, ProgressBar, ProgressRing, ProviderLogo, StatusPill, StorageBar } from "./ui";
import { AccountView, ConnectPanel, FileTable, MySharesView, ShareView, TaskView, TransferView, type LiveProgress, type ViewId } from "./views";
import { XgjSyncView } from "./xgjView";
import { uuid } from "./uuid";

const emptyState: AppState = { accounts: [], files: [], shareQueue: [], transferQueue: [], tasks: [], shareResults: [] };
/** 能否读取官方分享记录。四家都已接入，能力表为 false 时才跳过（不再无谓地发一次必然失败的请求）。 */
const providerReadsShareRecords = (id: ProviderId) => providerCan(id, "shareRecords");
/** 一条分享记录在 `shareHealth` 状态表里的键：accountId:shareId（与 ShareHealthResult 对齐）。 */
const healthResultKey = (record: Pick<ShareRecord, "accountId" | "id">) => `${record.accountId}:${record.id}`;
/** 登录态失效的统一判定，用于把账号标记成"需要重新登录"。 */
const isLoginError = looksLikeSessionError;
type ClipboardItem = { file: RemoteItem; providerId: ProviderId; accountId: string };
/** 一次「账号信息」读取的结果：容量 + 会员等级。两者都可能单独读不到（各自为 null）。 */
type AccountInfo = { storage: AccountStorage | null; membership: AccountMembership | null };
type UploadProgressContext = { taskId: string; planFileId: string; completed: number; total: number; fileProgress: number; currentPlanFileId?: string; plan?: TaskPlanFile[] } | null;
/**
 * 拖入内容的顶层名字（文件夹名或文件名），用作任务标题里的来源。
 * 浏览器形态拿不到本机路径，只能由展开后的 entries 反推。
 */
const dropRootNames = (entries: LocalPlanEntry[]): string[] =>
  Array.from(new Set(entries.map((entry) => (entry.relativeDir ? entry.relativeDir.split("/")[0] : entry.name))));
const generatedSharePassword = () => {
  const characters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => characters[value % characters.length]).join("");
};

/**
 * 百度网页端 /api/create 拒绝名字里带 emoji 的目录（errno -7，目录根本建不出来）。
 * 跨盘转存时用源网盘的名字在百度端建目录，源名字里的 emoji（如 🌟🌟🌟 前缀）会让
 * 整批目录展开失败。这里在百度目标端把 emoji 和百度明确禁止的字符去掉，只改变
 * 百度端新建目录的名字，源文件/其它网盘不受影响。清洗后再做存在性判断，避免
 * 重复建目录，也保证已存在的目录能被找到。
 */
const sanitizeBaiduFolderName = (name: string): string => {
  const cleaned = name
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "") // emoji / 符号 / 变体选择符
    .replace(/[<>:"/\\|?*]/g, "") // 百度/文件系统非法字符
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "未命名目录";
};

/** 侧栏导航项。图标 + 名称 + 计数，计数只在真的有内容时出现。 */
function NavItem({
  icon, label, active, count, pulse = false, onClick,
}: {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  count?: number;
  pulse?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`nav-item ${active ? "is-active" : ""}`} onClick={onClick}>
      <span className="nav-icon">{icon}</span>
      <span className="nav-text">{label}</span>
      {pulse && <Dot tone="busy" pulse />}
      {count ? <span className="nav-count">{count}</span> : null}
    </button>
  );
}

function App() {
  const [state, setState] = useState<AppState>(emptyState);
  const [providerId, setProviderId] = useState<ProviderId>("baidu");
  const [accountId, setAccountId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [currentPath, setCurrentPath] = useState("/");
  const [activeView, setActiveView] = useState<ViewId>("files");
  const [search, setSearch] = useState("");
  const [notices, setNotices] = useState<Notice[]>([]);
  const [shareDays, setShareDays] = useState("永久");
  const [shareMode, setShareMode] = useState("私密");
  const [sharePassword, setSharePassword] = useState("");
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginStarted, setLoginStarted] = useState(false);
  const [loginQr, setLoginQr] = useState("");
  // 中国移动云盘专用：用户粘贴的 authorization 凭据（浏览器开发者工具里那条）。
  const [yun139Credential, setYun139Credential] = useState("");
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [transferTargetAccountIds, setTransferTargetAccountIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [clipboardItems, setClipboardItems] = useState<ClipboardItem[]>([]);
  const [shareRecords, setShareRecords] = useState<ShareRecord[]>([]);
  const [shareRecordsLoading, setShareRecordsLoading] = useState(false);
  const [shareRefreshProgress, setShareRefreshProgress] = useState("");
  // 「一键取消失效分享」自己的两个状态。**刻意不复用 shareRecordsLoading**：两者文案不同
  // （读官方记录 vs 正在取消），而且取消期间不该把"刷新官方记录"按钮也显示成"读取中"。
  const [shareBulkCancel, setShareBulkCancel] = useState(false);
  const [shareBulkProgress, setShareBulkProgress] = useState("");
  // 官方记录里缺提取码时，用本机创建分享时拿到的那个补上（按链接匹配）。
  // 百度/夸克的列表接口并不保证回传提取码，本地这份是确定有的。
  const shareRecordsWithPasswords = useMemo(
    () => withLocalSharePasswords(shareRecords, state.shareResults),
    [shareRecords, state.shareResults],
  );
  // 分享链接健康度检查：accountId:shareId → 探测结果。与 `ShareRecord.status`（服务端元数据）
  // 互补不互覆，作为"健康"列的现场探测单独呈现；不落盘（与容量/会员同理）。
  const [shareHealth, setShareHealth] = useState<Record<string, ShareHealthResult>>({});
  // 批量检查进行中。与 shareRecordsLoading（读官方记录）分离：两者文案不同，不该互相变灰。
  const [shareHealthRunning, setShareHealthRunning] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; file?: RemoteItem } | null>(null);
  const [refreshingAccountId, setRefreshingAccountId] = useState("");
  const [refreshingAllAccounts, setRefreshingAllAccounts] = useState(false);
  // 账号信息（accountId → 容量 + 会员等级）。
  //
  // 刻意**不**写进 `Account` 落盘：落盘的数字/等级下次启动会先以"上次的值"出现，
  // 而用户可能刚删过东西、会员也可能刚到期 —— 一个过期的值比空白更误导。每次启动重新读，
  // 读不到就在界面上如实说"读取失败 / 未读到"。
  const [accountInfos, setAccountInfos] = useState<Record<string, AccountInfo | null>>({});
  const [storageErrors, setStorageErrors] = useState<Record<string, string>>({});
  const [storageLoading, setStorageLoading] = useState(false);
  /** 请求批次序号：并发的两批只让最新那批写结果，避免旧结果盖回新的。 */
  const storageSeqRef = useRef(0);
  /** 上一轮的运行中任务数，用来捕捉"任务刚全部结束"这个时刻（容量变了，要重读）。 */
  const previousActiveTaskCountRef = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  // Mirror of `dragActive` so the window-level listeners (registered once with
  // []) can read the latest value without re-binding, and so we can bail early
  // before scheduling a React update when nothing has actually changed.
  const dragActiveRef = useRef(false);
  const folderIdsRef = useRef<Record<string, string>>({});
  const refreshInFlightRef = useRef(false);
  const shareRefreshInFlightRef = useRef(false);
  const uploadProgressRef = useRef<UploadProgressContext>(null);
  // Latest view the user is looking at. A long upload must not refresh the file
  // list of a folder they have already navigated away from: that would replace
  // the visible listing with a different folder's contents.
  const viewRef = useRef({ providerId, accountId, currentPath });
  const pausedTaskIdsRef = useRef(new Set<string>());
  const refreshFilesRef = useRef<((targetProvider: ProviderId, targetAccountId: string, targetPath: string, baseState: AppState) => Promise<RemoteItem[] | undefined>) | null>(null);
  const [activeTaskIds, setActiveTaskIds] = useState<string[]>([]);
  const [liveProgress, setLiveProgress] = useState<LiveProgress | null>(null);
  const [resumeTask, setResumeTask] = useState<Task | null>(null);
  const [renameTarget, setRenameTarget] = useState<RemoteItem | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const noticeSeqRef = useRef(0);
  /** 已经排过自动消失的提示，避免每次 notices 变化都把计时器重置一遍。 */
  const scheduledNoticeIdsRef = useRef(new Set<string>());

  /**
   * 统一的提示入口。
   *
   * 所有既有调用点只传一句话，这里把它翻译成「发生了什么 + 为什么会这样 + 怎么办」，
   * 所以出问题的原因不需要在四十多个 catch 里各写一遍。
   */
  const setNotice = (message: string, extra?: { kind?: NoticeKind; why?: string; fix?: string; title?: string; accountId?: string }) => {
    const override = extra && (extra.kind || extra.why || extra.fix || extra.title)
      ? { kind: extra.kind, why: extra.why, fix: extra.fix, title: extra.title }
      : undefined;
    const diagnosis = diagnose(message, override);
    noticeSeqRef.current += 1;
    const id = `n${noticeSeqRef.current}`;
    setNotices((current) => [
      { ...diagnosis, id, at: Date.now(), accountId: extra?.accountId },
      ...current.filter((item) => item.title !== diagnosis.title
        // 同一个账号的失效提示只留最新一条：连续失败会一次弹好几条一模一样的话。
        && !(extra?.accountId && item.accountId === extra.accountId)),
    ].slice(0, 4));
  };
  const dismissNotice = (id: string) => setNotices((current) => current.filter((item) => item.id !== id));

  /**
   * 账号恢复连接后，把它名下的失效提示收掉。
   *
   * 没有这一步就会出现「提示说失效、账号池和顶栏全绿」的矛盾：那条告警是
   * 19:15 那次失败留下的，而 21:16 的校验早就 connected 了。
   */
  const clearAccountNotices = (accountIds: Iterable<string>) => {
    setNotices((current) => {
      const next = dropAccountNotices(current, accountIds);
      return next.length === current.length ? current : next;
    });
  };

  /**
   * 某个账号的请求撞上登录态失效时的唯一出口。
   *
   * 以前每个 catch 只 `setNotice(原文)`，账号状态没人改 —— 于是用户既看不出
   * 是哪一家失效，账号池里也没有「重新登录」的入口。这里把三件事绑在一起：
   * 点名提示（哪家网盘 · 哪个账号）+ 标记该账号 expired + 落盘。
   */
  const reportSessionExpired = async (account: Account, raw: unknown) => {
    const providerName = providerFor(account.providerId).name;
    const detail = raw instanceof Error ? raw.message : String(raw || "");
    setNotice(detail || `${providerName}「${account.displayName}」的登录状态已失效，请重新登录`, {
      kind: "warn",
      accountId: account.id,
      title: sessionNoticeTitle(providerName, account.displayName),
    });
    // 以磁盘上的状态为准：并发的几个请求各自基于内存里的旧 state 写回去会互相覆盖。
    const saved = await window.cloudBridge?.getState();
    const base = saved || state;
    if (base.accounts.find((item) => item.id === account.id)?.status === "expired") return;
    await persist({ ...base, accounts: expireAccounts(base.accounts, [account.id], new Date().toISOString()) });
  };

  // 成功/提示类提示自动收走；警告和错误留在屏幕上，等用户读完原因再手动关闭。
  useEffect(() => {
    notices.forEach((notice) => {
      if (notice.kind === "warn" || notice.kind === "error") return;
      if (scheduledNoticeIdsRef.current.has(notice.id)) return;
      scheduledNoticeIdsRef.current.add(notice.id);
      window.setTimeout(
        () => setNotices((current) => current.filter((item) => item.id !== notice.id)),
        notice.kind === "success" ? 3200 : 5200,
      );
    });
  }, [notices]);

  useEffect(() => {
    void (async () => {
      const saved = await window.cloudBridge?.getState();
      const next = { ...emptyState, ...(saved || {}), transferQueue: saved?.transferQueue || [] };
      setState(next);
      // The main process flags every task still marked running/queued/paused as
      // "interrupted" during startup. Offer to continue the newest one whose
      // persisted plan still has unfinished destinations.
      const resumable = next.tasks.find((task) => task.status === "interrupted" && (task.plan || []).some((file) => planFilePending(file)));
      if (resumable) setResumeTask(resumable);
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
      // A batched transfer downloads once and uploads to every target, so it knows
      // its own whole-file percentage. The per-phase guess below stays for plain
      // single-target uploads, which report one phase at a time.
      const phasePercent = typeof progress.filePercent === "number"
        ? progress.filePercent
        : progress.phase === "hashing"
        ? Math.round(completedPercent * 0.15)
        : progress.phase === "uploading"
          ? 15 + Math.round(completedPercent * 0.8)
          : progress.phase === "committing" ? 98 : Math.max(context.fileProgress, 2);
      // Moving on to another file restarts the per-file bar; without this the
      // second file would start at the first file's final percentage.
      if (progress.planFileId && progress.planFileId !== context.currentPlanFileId) {
        context.currentPlanFileId = progress.planFileId;
        context.fileProgress = 0;
      }
      context.fileProgress = Math.max(context.fileProgress, phasePercent);
      // A multi-file upload is driven by the main process, so the renderer works
      // out the whole-task percentage from the file's place in the plan instead
      // of from a counter only the transfer loop can advance.
      const planPercent = progress.planFileId && context.plan?.length ? planUploadProgress(context.plan, progress.planFileId, context.fileProgress) : undefined;
      const taskProgress = planPercent ?? Math.round(((context.completed * 100) + context.fileProgress) / context.total);
      setLiveProgress({
        taskId: context.taskId,
        planFileId: progress.planFileId ?? context.planFileId,
        phase: progress.phase,
        filePercent: context.fileProgress,
        uploadedBytes: progress.uploadedBytes,
        downloadedBytes: progress.downloadedBytes ?? (progress.phase === "downloading" ? progress.uploadedBytes : 0),
        totalBytes: progress.totalBytes,
        bytesPerSecond: progress.bytesPerSecond ?? 0,
        targetAccountId: progress.accountId,
        partIndex: progress.partIndex,
        partCount: progress.partCount,
      });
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

  /**
   * 暂停所有正在跑的任务。
   *
   * 传输是逐文件、逐分享项推进的，暂停只会落在下一个可停的点上，所以这里如实说明
   * "当前请求结束后停下"，而不是假装立刻停止。
   */
  const pauseAllTasks = async () => {
    const ids = [...activeTaskIds];
    if (!ids.length) { setNotice("当前没有运行中的任务"); return; }
    for (const id of ids) await setTaskPaused(id, true);
    setNotice(`已请求暂停 ${ids.length} 个任务：正在传的这一个文件会先传完，剩余项目保留进度`);
  };

  const accounts = state.accounts;
  const activeAccounts = accounts.filter((account) => account.providerId === providerId && account.status === "connected");
  const activeAccount = accounts.find((account) => account.id === accountId && account.status === "connected") || activeAccounts[0];
  const folderKey = (targetProvider: ProviderId, targetAccountId: string | undefined, targetPath: string) => `${targetProvider}:${targetAccountId || ""}:${targetPath}`;
  const currentParentId = currentPath === "/" ? "root" : currentPath;
  const files = useMemo(() => state.files.filter((file) => file.accountId === activeAccount?.id && file.parentId === currentParentId && file.name.toLowerCase().includes(search.toLowerCase())), [state.files, activeAccount?.id, currentParentId, search]);
  const selectedFiles = state.files.filter((file) => selected.includes(file.id));
  const transferFiles = state.transferQueue;
  const provider = providerFor(providerId);
  const completedTasks = state.tasks.filter((task) => task.status === "succeeded").length;
  const transferCandidates = accounts.filter((account) => account.status === "connected" && !transferFiles.some((file) => file.accountId === account.id));

  /**
   * 读账号信息：容量占用 + 会员等级（侧栏「合计」与右栏「当前账号」都由它供给）。
   *
   * 逐账号并行读，**单个失败不牵连其它账号**：这些是顺带显示的信息，某一家接口抽风
   * 不该让整条侧栏变成错误态，也不该弹一条通知。失败原因收在 storageErrors 里，
   * 悬停在容量条 / 会员标志上就能看到原文。
   *
   * ⚠️ 这里失败只可能是**容量**那一路：主进程里会员读取是单独 try 住的，读不到只会
   * 让 `membership` 为 null，不会让整次请求失败。
   */
  const refreshAccountInfos = async (targets: Account[] = accounts.filter((account) => account.status === "connected")) => {
    const bridge = window.cloudBridge;
    if (!bridge?.accountInfo || !targets.length) return;
    const seq = (storageSeqRef.current += 1);
    setStorageLoading(true);
    const results = await Promise.all(targets.map(async (account) => {
      try {
        return [account.id, await bridge.accountInfo(account.id)] as const;
      } catch (error) {
        return [account.id, { ok: false as const, message: error instanceof Error ? error.message : "账号信息读取请求失败" }] as const;
      }
    }));
    if (seq !== storageSeqRef.current) return;
    setAccountInfos((current) => {
      const next = { ...current };
      for (const [id, result] of results) next[id] = result.ok ? { storage: result.storage, membership: result.membership } : null;
      return next;
    });
    setStorageErrors((current) => {
      const next = { ...current };
      for (const [id, result] of results) {
        if (result.ok) delete next[id];
        else next[id] = result.message;
      }
      return next;
    });
    setStorageLoading(false);
  };

  // 已连接账号集合一变（登录、退出、账号失效）就重读账号信息。依赖只取 id 集合：
  // 账号对象本身的变化（updatedAt 之类）不该触发一次网络请求。
  const connectedAccountKey = accounts.filter((account) => account.status === "connected").map((account) => account.id).sort().join(",");
  useEffect(() => {
    if (!stateLoaded || !connectedAccountKey) return;
    const ids = new Set(connectedAccountKey.split(","));
    void refreshAccountInfos(accounts.filter((account) => ids.has(account.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上：只以账号集合为依赖
  }, [stateLoaded, connectedAccountKey]);

  // 上传/转存跑完后容量就变了。捕捉"运行中的任务回到 0"这一刻静默重读，
  // 而不是在任务进行中反复轮询（那既浪费请求，数字也在乱跳）。
  useEffect(() => {
    const previous = previousActiveTaskCountRef.current;
    previousActiveTaskCountRef.current = activeTaskIds.length;
    if (previous > 0 && activeTaskIds.length === 0) void refreshAccountInfos();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在任务数变化时判断
  }, [activeTaskIds]);

  useEffect(() => {
    const close = () => setContextMenu(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    // A dropped file must never replace the Electron window with a local view,
    // so the default behaviour of every dragover/drop is blocked at the window.
    // Resetting the overlay here used to fire on every dragover tick and kept
    // it permanently invisible; only `drop` and leaving the document do that now.
    const blockDefault = (event: DragEvent) => { event.preventDefault(); };
    const clearOverlay = () => {
      if (!dragActiveRef.current) return;
      dragActiveRef.current = false;
      setDragActive(false);
    };
    const leavingDocument = (event: DragEvent) => {
      if (!event.relatedTarget && !event.clientX && !event.clientY) clearOverlay();
    };
    const dragEnded = (event: DragEvent) => { clearOverlay(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", escape);
    window.addEventListener("dragover", blockDefault);
    window.addEventListener("drop", blockDefault);
    window.addEventListener("dragleave", leavingDocument);
    window.addEventListener("dragend", dragEnded);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("dragover", blockDefault);
      window.removeEventListener("drop", blockDefault);
      window.removeEventListener("dragleave", leavingDocument);
      window.removeEventListener("dragend", dragEnded);
    };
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
      // 列表读得通就说明这个账号是好的，之前那条「登录已失效」不该再挂着。
      clearAccountNotices([targetAccountId]);
      return files;
    } catch (error) {
      const failed = state.accounts.find((account) => account.id === targetAccountId);
      // 登录态失效要落到账号状态上，只弹一句提示的话账号池永远是绿的。
      if (failed && isLoginError(error)) await reportSessionExpired(failed, error);
      else setNotice(error instanceof Error ? error.message : "文件列表刷新失败");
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

  useEffect(() => {
    const unsubscribe = window.cloudBridge?.onLoginQr((qr) => {
      if (qr.providerId === providerId) setLoginQr(qr.image);
    });
    return unsubscribe;
  }, [providerId]);

  refreshFilesRef.current = refreshFiles;
  viewRef.current = { providerId, accountId, currentPath };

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

  const addToTransferQueue = async (fileIds = selected) => {
    const filesToTransfer = state.files.filter((file) => fileIds.includes(file.id));
    if (!filesToTransfer.length) { setNotice("请先勾选需要转存的文件"); return; }
    const candidates = accounts.filter((account) => account.status === "connected" && !filesToTransfer.some((file) => file.accountId === account.id));
    if (!candidates.length) { setNotice("请先连接一个不同于源文件的目标网盘账号"); return; }
    const queue = [...state.transferQueue];
    filesToTransfer.forEach((file) => { if (!queue.some((item) => item.id === file.id)) queue.push(file); });
    await persist({ ...state, transferQueue: queue });
    setSelected((current) => current.filter((fileId) => !fileIds.includes(fileId)));
    setTransferTargetAccountIds([]);
    setNotice(`已加入 ${filesToTransfer.length} 个项目到转存列表，请选择目标网盘`);
    setActiveView("transfers");
  };

  const startTransfer = async () => {
    if (!transferFiles.length) { setNotice("转存列表为空，请先从文件管理加入项目"); return; }
    const targets = accounts
      .filter((account) => transferTargetAccountIds.includes(account.id) && account.status === "connected" && !transferFiles.some((file) => file.accountId === account.id))
      .map((account) => ({ accountId: account.id, providerId: account.providerId, parentId: account.providerId === "aliyun" ? "root" : "0", parentPath: "/" }));
    if (!targets.length) { setNotice("请至少选择一个有效的目标网盘账号"); return; }
    const targetNames = targets.map((target) => providerFor(target.providerId).name).join("、");
    const task: Task = { id: uuid(), type: "transfer", title: `批量转存到${targetNames}`, source: `${transferFiles.length} 个项目：${transferFiles.map((file) => file.name).join(", ")}`, targets, progress: 0, errorCount: 0, status: "queued", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const queuedState = { ...state, transferQueue: [], tasks: [task, ...state.tasks] };
    await persist(queuedState);
    setNotice(`已加入转存任务：${targetNames}`);
    setActiveView("tasks");
    void runTransferTask(task, transferFiles, targets, queuedState);
  };

  const removeTransferQueueItem = async (fileId: string) => {
    const file = state.transferQueue.find((item) => item.id === fileId);
    if (!file) return;
    await persist({ ...state, transferQueue: state.transferQueue.filter((item) => item.id !== fileId) });
    setNotice(`已从转存列表移除“${file.name}”`);
  };

  const clearTransferQueue = async () => {
    if (!state.transferQueue.length) return;
    await persist({ ...state, transferQueue: [] });
    setTransferTargetAccountIds([]);
    setNotice("已清空转存列表");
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

  const buildTransferPlan = async (sourceFiles: RemoteItem[], targets: Task["targets"], onProgress?: (dirs: number, filesFound: number) => void) => {
    const files = new Map<string, TaskPlanFile>();
    let failures = 0;
    let scannedDirs = 0;
    const report = () => onProgress?.(scannedDirs, files.size);
    const visit = async (sourceFile: RemoteItem, target: Task["targets"][number], parentId: string, parentPath: string): Promise<void> => {
      const sourceAccount = accounts.find((account) => account.id === sourceFile.accountId && account.status === "connected");
      if (!sourceAccount) { failures += 1; return; }
      if (sourceFile.type === "file") {
        // Group by source file so the whole plan is one entry per file with a
        // list of destinations. That shape is what makes "download once, upload
        // to every target" and per-destination resume both possible.
        const key = `${sourceFile.accountId || ""}|${sourceFile.id}`;
        let entry = files.get(key);
        if (!entry) {
          entry = { id: key, sourceAccountId: sourceAccount.id, sourceProviderId: sourceAccount.providerId, name: sourceFile.name, size: sourceFile.size, sourceFile, targets: [] };
          files.set(key, entry);
        }
        const destination = { accountId: target.accountId, providerId: target.providerId, parentId, parentPath };
        if (!entry.targets.some((item) => planTargetKey(item) === planTargetKey(destination))) entry.targets.push({ ...destination, status: "pending" });
        report();
        return;
      }
      scannedDirs += 1;
      report();
      try {
        // 百度目标端：源目录名里的 emoji 会被 /api/create 拒绝（errno -7），先清洗。
        // 只影响百度端新建目录的名字；源网盘读取仍用真实路径。
        const targetName = target.providerId === "baidu" ? sanitizeBaiduFolderName(sourceFile.name) : sourceFile.name;
        const targetFolderId = await ensureTransferFolder(target, parentId, parentPath, targetName);
        const targetFolderPath = `${parentPath === "/" ? "" : parentPath}/${targetName}`;
        const children = await window.cloudBridge?.listFiles(sourceAccount.providerId, transferPath(sourceFile), sourceAccount.id, transferFileId(sourceFile));
        if (!children) throw new Error("源目录读取失败");
        for (const child of children) await visit(child, target, targetFolderId, targetFolderPath);
      } catch (error) {
        failures += 1;
        setNotice(error instanceof Error ? error.message : `目录“${sourceFile.name}”转存失败`);
      }
    };
    for (const sourceFile of sourceFiles) for (const target of targets) await visit(sourceFile, target, target.parentId, target.parentPath);
    return { plan: [...files.values()], failures };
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
      const next = { ...state, shareQueue: state.shareQueue.filter((item) => item.id !== fileId), transferQueue: state.transferQueue.filter((item) => item.id !== fileId) };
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
      const next = { ...state, shareQueue: state.shareQueue.filter((file) => !succeededIds.has(file.id)), transferQueue: state.transferQueue.filter((file) => !succeededIds.has(file.id)) };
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

  const renameFile = async (fileId: string, requestedName: string) => {
    const file = state.files.find((item) => item.id === fileId);
    if (!file) return;
    if (!activeAccount?.id) { setNotice(`请先登录${provider.name}，重命名必须同步真实云盘`); return; }
    const name = requestedName.trim();
    if (!name || name === file.name) return;
    setBusy(true);
    try {
      const from = remotePath(file);
      const to = `${from.slice(0, from.lastIndexOf("/")) || ""}/${name}`;
      await window.cloudBridge?.mutateFile(providerId, "rename", { path: from, newPath: to, newName: name, fileId: remoteFileId(file), driveId: remoteDriveId(file) }, activeAccount.id);
      const next = { ...state, files: state.files.map((item) => item.id === fileId ? { ...item, name, providerMeta: item.providerMeta ? { ...item.providerMeta, path: `${remotePath(file).slice(0, remotePath(file).lastIndexOf("/")) || ""}/${name}` } : undefined } : item), shareQueue: state.shareQueue.map((item) => item.id === fileId ? { ...item, name } : item), transferQueue: state.transferQueue.map((item) => item.id === fileId ? { ...item, name } : item) };
      await persist(next);
      await refreshFiles(providerId, activeAccount.id, currentPath, next);
      setNotice(`已在${provider.name}重命名为“${name}”`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "重命名失败，网盘未同步"); }
    finally { setBusy(false); }
  };

  /**
   * Run a persisted transfer plan.
   *
   * Folder ids are already resolved inside the plan, and a destination marked
   * `succeeded` is never uploaded again. That is what lets a restarted app
   * continue the remaining work instead of re-downloading everything.
   *
   * Deliberately does not touch `busy`: a transfer streams for as long as the
   * source provider takes (tens of minutes on a throttled account) and `busy`
   * disables every control in the file manager, which made the rest of the app
   * unusable while a task was running. The task is tracked by `activeTaskIds`.
   */
  const runTransferPlan = async (task: Task, plan: TaskPlanFile[], queuedState: AppState, planFailures: number) => {
    setActiveTaskIds((current) => current.includes(task.id) ? current : [...current, task.id]);
    let workingState: AppState = { ...queuedState, tasks: queuedState.tasks.map((item) => item.id === task.id ? { ...item, status: "running" as TaskStatus, plan, planFailures, updatedAt: new Date().toISOString() } : item) };
    await persist(workingState);
    setLiveProgress(null); // 清掉解析阶段的计数，改由逐文件进度接管

    const total = plan.length + planFailures;
    const alreadyDone = plan.filter(planFileDone).length;
    let completed = alreadyDone;
    const summarize = () => ({
      failed: planFailures + plan.reduce((sum, file) => sum + file.targets.filter((target) => target.status === "failed").length, 0),
      succeededTargets: plan.reduce((sum, file) => sum + file.targets.filter((target) => target.status === "succeeded").length, 0),
      doneFiles: plan.filter(planFileDone).length,
    });
    setNotice(alreadyDone ? `继续上次中断的转存：已完成 ${alreadyDone}/${plan.length}` : "开始下载源文件...");

    try {
      for (const planFile of plan) {
        // Destinations that already succeeded are dropped, so a resume only
        // retries what actually did not finish.
        const pending = planFile.targets.filter((target) => target.status !== "succeeded");
        if (!pending.length) continue;
        const sourceAccount = workingState.accounts.find((account) => account.id === planFile.sourceAccountId && account.status === "connected");
        if (!sourceAccount) {
          // Stop instead of burning every remaining item. The plan is untouched,
          // so re-logging in and continuing picks up exactly where this left off.
          const snapshot = summarize();
          const haltedTask: Task = { ...task, status: "interrupted", plan, planFailures, progress: total ? Math.round((snapshot.doneFiles / total) * 100) : 0, errorCount: snapshot.failed, updatedAt: new Date().toISOString() };
          workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? haltedTask : item) };
          await persist(workingState);
          // 点名到具体账号：多账号时"源账号"这三个字没法指导用户去重新登录哪一个。
          const owner = workingState.accounts.find((account) => account.id === planFile.sourceAccountId);
          if (owner) {
            setNotice(
              `${providerFor(owner.providerId).name}「${owner.displayName}」当前不可用，转存已暂停并保存进度；重新登录后可继续。`,
              { kind: "warn", accountId: owner.id, title: sessionNoticeTitle(providerFor(owner.providerId).name, owner.displayName, owner.status === "error" ? "error" : "expired") },
            );
          } else {
            setNotice("源账号已被移除，转存已暂停并保存进度；请重新选择源账号后继续。");
          }
          return;
        }
        await waitForTaskResume(task.id);
        uploadProgressRef.current = { taskId: task.id, planFileId: planFile.id, completed, total: Math.max(total, 1), fileProgress: 0 };
        setLiveProgress({ taskId: task.id, planFileId: planFile.id, phase: "downloading", filePercent: 0, uploadedBytes: 0, downloadedBytes: 0, totalBytes: planFile.size || 0, bytesPerSecond: 0, targetAccountId: sourceAccount.id });
        const outcomes = new Map<string, { status: "succeeded" | "failed"; message?: string }>();
        try {
          const result = await window.cloudBridge?.transferFileToTargets({
            sourceProviderId: planFile.sourceProviderId,
            sourceAccountKey: sourceAccount.id,
            sourceFile: planFile.sourceFile,
            targets: pending.map((target) => ({ targetProviderId: target.providerId, targetAccountKey: target.accountId, targetParentId: target.parentId, targetParentPath: target.parentPath })),
            taskId: task.id,
          });
          if (!result) throw new Error("转存接口未加载，请重启应用");
          const failureByAccount = new Map(result.failures.map((failure) => [failure.targetAccountKey, failure.message]));
          for (const target of pending) {
            const message = failureByAccount.get(target.accountId);
            outcomes.set(target.accountId, message ? { status: "failed", message } : { status: "succeeded" });
          }
          if (result.failures.length) {
            const sessionFailures = result.failures.filter((failure) => isLoginError(new Error(failure.message)));
            // 登录失效的失败单独点名；其余失败沿用原来那条汇总提示。
            const otherFailure = result.failures.find((failure) => !sessionFailures.includes(failure));
            if (otherFailure) setNotice(otherFailure.message);
            const expired = new Set(sessionFailures.map((failure) => failure.targetAccountKey));
            if (expired.size) {
              workingState = { ...workingState, accounts: expireAccounts(workingState.accounts, expired, new Date().toISOString()) };
              for (const failure of sessionFailures) {
                const owner = workingState.accounts.find((account) => account.id === failure.targetAccountKey);
                if (owner) setNotice(failure.message, { kind: "warn", accountId: owner.id, title: sessionNoticeTitle(providerFor(owner.providerId).name, owner.displayName) });
              }
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "转存失败";
          const loginExpired = isLoginError(error);
          for (const target of pending) outcomes.set(target.accountId, { status: "failed", message });
          if (loginExpired) {
            workingState = { ...workingState, accounts: expireAccounts(workingState.accounts, [sourceAccount.id, planFile.sourceAccountId], new Date().toISOString()) };
            setNotice(message, { kind: "warn", accountId: sourceAccount.id, title: sessionNoticeTitle(providerFor(sourceAccount.providerId).name, sourceAccount.displayName) });
          }
        }
        planFile.targets = planFile.targets.map((target) => {
          if (target.status === "succeeded") return target;
          const outcome = outcomes.get(target.accountId);
          if (!outcome) return { ...target, status: "failed" as const, message: "未返回结果" };
          return { ...target, status: outcome.status, message: outcome.message };
        });
        completed = summarize().doneFiles;
        const snapshot = summarize();
        workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? { ...item, status: pausedTaskIdsRef.current.has(task.id) ? "paused" as TaskStatus : "running" as TaskStatus, plan, progress: total ? Math.round((completed / total) * 100) : 100, errorCount: snapshot.failed, updatedAt: new Date().toISOString() } : item) };
        await persist(workingState);
      }
      const snapshot = summarize();
      const status: TaskStatus = !snapshot.failed ? "succeeded" : snapshot.succeededTargets ? "partial_failed" : "failed";
      const finalTask: Task = { ...task, status, plan, planFailures, progress: 100, errorCount: snapshot.failed, updatedAt: new Date().toISOString() };
      workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? finalTask : item) };
      await persist(workingState);
      setNotice(!plan.length
        ? "已完成空目录转存"
        : snapshot.failed
          ? `转存完成：成功 ${snapshot.succeededTargets} 项，失败 ${snapshot.failed} 项（可在任务中心查看逐文件结果）`
          : `已完成 ${plan.length} 个文件转存`);

      // Uploading does not update the renderer cache. Refresh each destination
      // from the final persisted task state. A refresh failure must not change
      // an already-computed transfer result into a failed task.
      for (const target of task.targets) {
        try {
          await refreshFiles(target.providerId, target.accountId, target.parentPath, workingState, target.parentId);
        } catch (error) {
          console.warn("transfer destination refresh failed", { providerId: target.providerId, message: error instanceof Error ? error.message : String(error) });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "转存任务失败";
      const snapshot = summarize();
      const finalTask: Task = { ...task, status: plan.some(planFilePending) ? "interrupted" : "failed", plan, planFailures, progress: total ? Math.round((snapshot.doneFiles / total) * 100) : 0, errorCount: Math.max(1, snapshot.failed), updatedAt: new Date().toISOString() };
      workingState = { ...workingState, tasks: workingState.tasks.map((item) => item.id === task.id ? finalTask : item) };
      await persist(workingState);
      setNotice(`转存中断：${message}（进度已保存，可在任务中心继续）`);
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      uploadProgressRef.current = null;
      setLiveProgress(null);
    }
  };

  const runTransferTask = async (task: Task, sourceFiles: RemoteItem[], targets: Task["targets"], queuedState: AppState) => {
    let plan: TaskPlanFile[] = [];
    let planFailures = 0;
    // 解析目录可能要几分钟（大资源有成百上千个子目录）。这期间给出实时反馈：
    // 任务进入 running 状态、live 面板显示"解析目录结构 + 已扫描目录/文件数"，
    // 不再长时间停在"排队中 0%"让人以为卡死。
    setActiveTaskIds((current) => current.includes(task.id) ? current : [...current, task.id]);
    const planningState: AppState = { ...queuedState, tasks: queuedState.tasks.map((item) => item.id === task.id ? { ...item, status: "running" as TaskStatus, updatedAt: new Date().toISOString() } : item) };
    await persist(planningState);
    setLiveProgress({ taskId: task.id, planFileId: "", phase: "planning", filePercent: 0, uploadedBytes: 0, downloadedBytes: 0, totalBytes: 0, bytesPerSecond: 0, targetAccountId: "", indeterminate: true, planDirs: 0, planFiles: 0 });
    try {
      setNotice("正在解析目录结构...");
      const prepared = await buildTransferPlan(sourceFiles, targets, (dirs, filesFound) => {
        setLiveProgress((current) => current && current.taskId === task.id ? { ...current, planDirs: dirs, planFiles: filesFound } : current);
      });
      plan = prepared.plan;
      planFailures = prepared.failures;
    } catch (error) {
      const message = error instanceof Error ? error.message : "转存计划解析失败";
      const finalTask: Task = { ...task, status: "failed", progress: 0, errorCount: 1, plan: [], planFailures: 0, updatedAt: new Date().toISOString() };
      await persist({ ...planningState, tasks: planningState.tasks.map((item) => item.id === task.id ? finalTask : item) });
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      setLiveProgress(null);
      setNotice(`转存失败：${message}`);
      return;
    }
    await runTransferPlan(task, plan, planningState, planFailures);
  };

  const continueInterruptedTask = async (task: Task) => {
    setResumeTask(null);
    const plan = task.plan || [];
    if (!plan.some(planFilePending)) { setNotice("该任务没有剩余可继续的项目"); return; }
    // Re-read state so a stale closure cannot clobber account/file updates that
    // happened while the confirmation dialog was open.
    const fresh = (await window.cloudBridge?.getState()) || state;
    const current = fresh.tasks.find((item) => item.id === task.id) || task;
    const currentPlan = current.plan || plan;
    if (current.type === "upload") {
      const target = current.targets[0];
      if (!target) { setNotice("该上传任务没有记录目标目录，无法继续；请重新拖入文件"); return; }
      const pending = currentPlan.filter(planFilePending);
      // The plan stores the local path on disk, so a resume needs no re-scan of
      // the dropped folder. A missing path means the file was moved or deleted
      // since; continuing would silently skip it, so say so instead.
      if (!pending.every((file) => file.localPath)) { setNotice("有文件已从本机移动或删除，无法继续；请重新拖入这些文件"); return; }
      await runLocalUploadTask(current, target, planPendingEntries(currentPlan), fresh);
      return;
    }
    await runTransferPlan(current, currentPlan, fresh, current.planFailures || task.planFailures || 0);
  };

  const discardInterruptedTask = async (task: Task) => {
    setResumeTask(null);
    const next = { ...state, tasks: state.tasks.map((item) => item.id === task.id ? { ...item, status: "canceled" as TaskStatus, updatedAt: new Date().toISOString() } : item) };
    await persist(next);
    setNotice("已放弃该任务，需要时可重新发起");
  };

  /** 彻底删除一条任务记录（失败/中断/已完成的都能删），不动已执行的云盘操作。 */
  const removeTask = async (task: Task) => {
    if (activeTaskIds.includes(task.id)) { setNotice("该任务仍在运行，请先暂停或等待完成"); return; }
    if (!window.confirm(`删除任务记录“${task.title}”？已执行的云盘操作不会被撤销。`)) return;
    const next = { ...state, tasks: state.tasks.filter((item) => item.id !== task.id) };
    await persist(next);
    setNotice("已删除该任务记录");
  };

  const startBatchShare = async () => {
    if (!state.shareQueue.length) { setNotice("分享列表为空"); return; }
    const task: Task = { id: uuid(), type: "share", title: "批量生成官方分享链接", source: `${state.shareQueue.length} 个文件`, targets: accounts.filter((account) => account.status === "connected").map((account) => ({ accountId: account.id, providerId: account.providerId, parentId: "root", parentPath: "/" })), progress: 0, errorCount: 0, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const days = shareDaysFromValue(shareDays);
    const queue = [...state.shareQueue];
    const previousResults = state.shareResults;
    const results: ShareResult[] = [];
    /** 撞上登录失效的账号：循环结束后单独点名，不混进「已生成 N 条」里。 */
    const sessionFailures: { account: Account; message: string }[] = [];
    let workingState: AppState = { ...state, tasks: [task, ...state.tasks] };
    setActiveTaskIds((current) => [...current, task.id]);
    await persist(workingState);
    try {
      for (const [index, file] of queue.entries()) {
        await waitForTaskResume(task.id);
        const account = accounts.find((item) => item.id === file.accountId);
        const providerId = account?.providerId;
        // 公开分享不应该带提取码：只有私密分享才生成/使用提取码，
        // 否则"公开"仍会被云盘当成加密分享（或反过来，链接明明显示了提取码却不需要）。
        const password = shareMode === "公开" ? undefined : sharePassword.trim() || generatedSharePassword();
        let result: ShareResult = { id: uuid(), taskId: task.id, accountId: file.accountId, providerId: providerId || "quark", fileId: file.id, fileName: file.name, status: "failed", error: "账号不存在或已移除" };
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
                accounts: expireAccounts(workingState.accounts, [account.id], new Date().toISOString()),
              };
              sessionFailures.push({ account, message: result.error! });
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
      // 失效的账号单独点名：混在「N 个失败」里用户不知道该重新登录哪一个。
      for (const item of sessionFailures) {
        setNotice(item.message, {
          kind: "warn",
          accountId: item.account.id,
          title: sessionNoticeTitle(providerFor(item.account.providerId).name, item.account.displayName),
        });
      }
      setActiveView("shares");
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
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

  /**
   * 读取官方分享记录。
   *
   * `options.fresh` 为真时穿透服务端 45s 的短 TTL 缓存 —— 只有用户明确点"刷新官方记录"
   * 才该走这条路；进视图 / 切换视图时的自动读取吃缓存即可（阿里一次冷读已从 14.4s 压到 7.4s，
   * 命中缓存时 5ms）。
   */
  const refreshShareRecords = async (options: { fresh?: boolean } = {}) => {
    if (shareRefreshInFlightRef.current) return;
    shareRefreshInFlightRef.current = true;
    try {
      // 支持分享记录的账号里，只有"已连接"的才发请求。但 `expired` / `error` 往往是
      // **上一次接口偶发报错**留下的印记（例如分享接口少了一个字段、服务端回鉴权失效），
      // 而它会把账号永久排除在刷新之外 —— 用户只会看到"某家的分享一直刷新不出来"，
      // 界面上没有任何线索。所以这里先用只读探测验一次，能自愈就自愈。
      const capable = accounts.filter((account) => providerReadsShareRecords(account.providerId));
      let pool = accounts;
      const stale = capable.filter((account) => account.status !== "connected");
      if (stale.length) {
        setNotice(`正在确认${stale.map((account) => providerFor(account.providerId).name).join("、")}账号的登录状态…`);
        for (const account of stale) {
          try {
            const result = await window.cloudBridge?.validateAccount(account.id);
            // 与 refreshAccount 同款：主进程已经落盘了新状态，这里整份接过来。
            if (result) {
              setState(result.state);
              pool = result.state.accounts;
              // ⚠️ 校验通过就必须把它名下的旧失效提示收掉。少了这一步，界面上会出现
              // "提示说登录状态已失效、账号池卡片却显示已连接"的自相矛盾（2026-09-12
              // 用户报的正是这个：自愈探测把账号拉回 connected，提示却留在了屏幕上）。
              if (result.status === "connected") clearAccountNotices([account.id]);
            }
          } catch {
            // 验证本身失败就维持原状态，下面按"被跳过"点名，不静默。
          }
        }
      }
      const targets = pool.filter((account) => account.status === "connected" && providerReadsShareRecords(account.providerId));
      // ⚠️ 被跳过的账号必须**点名**，不能静默略过：账号一旦被标成 expired 就再也不会
      // 出现在"我的分享"里，不说出来用户只能自己猜。
      const skipped = pool.filter((account) => account.status !== "connected" && providerReadsShareRecords(account.providerId));
      if (!targets.length) {
        setShareRecords([]);
        setNotice(skipped.length
          ? `${skipped.map((account) => providerFor(account.providerId).name).join("、")}账号登录状态已失效，请先在左侧重新验证该账号，再刷新分享记录`
          : "请先登录至少一个支持分享记录的网盘账号");
        return;
      }
      setShareRecordsLoading(true);
      // 本地累计并逐次落盘：每个账号只覆盖自己那些行，所以并发到达不会互相清空。
      // 反过来读 React 的旧 state 累加，在并发下会丢掉先到的结果。
      let merged = retainShareRecords(shareRecords, targets.map((account) => account.id));
      setShareRecords(merged);
      const errors: string[] = [];
      /** 登录失效的账号单独走点名提示，不混进「已读取 N 条」里让用户猜是哪一家。 */
      const sessionFailures: Account[] = [];
      let finished = 0;
      const reportProgress = () => setShareRefreshProgress(finished >= targets.length
        ? "正在汇总官方记录…"
        : `已读取 ${finished}/${targets.length} 个网盘账号…`);
      reportProgress();
      // 并行刷新：串行时总耗时是各家之和，而阿里一旦抓包失败就会白等好几秒。
      // 需要独占隐藏窗口的阿里由主进程内部串行化（listAliyunSharesExclusively），
      // 百度 / 夸克是纯 HTTP，真正同时进行。
      await Promise.all(targets.map(async (account) => {
        const providerName = providerFor(account.providerId).name;
        try {
          const incoming = await window.cloudBridge?.listShares(account.providerId, account.id, { fresh: options.fresh }) || [];
          merged = mergeShareRecords(merged, account.id, incoming);
          setShareRecords(merged);
          // 读得到记录说明这个账号是好的，旧失效提示跟着清掉。
          clearAccountNotices([account.id]);
        } catch (error) {
          if (isLoginError(error)) {
            sessionFailures.push(account);
            await reportSessionExpired(account, error);
          } else {
            errors.push(`${providerName}：${error instanceof Error ? error.message : "获取失败"}`);
          }
        } finally {
          finished += 1;
          reportProgress();
        }
      }));
      // 全是登录失效时不再追加汇总提示：点名的那条已经说清是哪一家、该怎么做。
      const skipHint = skipped.length
        ? `${skipped.map((account) => providerFor(account.providerId).name).join("、")}账号登录状态已失效，未纳入本次刷新`
        : "";
      if (errors.length) setNotice(`已读取 ${merged.length} 条分享记录；${errors.join("；")}${skipHint ? `；${skipHint}` : ""}`);
      else if (!sessionFailures.length) setNotice(`已刷新 ${merged.length} 条官方分享记录${skipHint ? `；${skipHint}` : ""}`);
    } finally {
      shareRefreshInFlightRef.current = false;
      setShareRecordsLoading(false);
      setShareRefreshProgress("");
    }
  };

  /**
   * 侧栏点进"我的分享"。
   *
   * 这里**每次都发起一次读取**，但关键变化是它不再"卡住界面"：
   *   - 界面上先渲染已有记录（不空白、不遮罩），刷新在后台进行；
   *   - 服务端对 45s 内的重复读取直接回缓存（实测 5ms），所以反复切视图几乎零成本；
   *   - 真要冷读时，链路本身也从 14.4s 降到了 7.4s。
   *
   * 曾经试过"60s 内进视图就不刷新"，那是错的取舍：用户刚在别处取消了一条分享再切回来，
   * 看到的是旧列表；界面验收也直接抓到"进视图却没有点名提示"。该不该省这次读取，
   * 交给服务端缓存判断更准 —— 前端不该擅自决定"你看的够了，不用更新"。
   */
  const openMyShares = () => {
    setActiveView("myShares");
    void refreshShareRecords();
  };

  const cancelShareRecord = async (record: ShareRecord) => {
    // 已过期的链接本身打不开了，但记录仍占着官方列表；确认框里点明这一点，
    // 用户才知道取消是为了"把它清掉"，而不是以为取消一个已经失效的分享没意义。
    const expiredHint = record.status === "expired" ? "（这条分享已过期，取消后会从官方列表里移除）" : "";
    if (!window.confirm(`确定取消${providerFor(record.providerId).name}的分享“${record.fileName}”吗？${expiredHint}`)) return;
    setShareRecordsLoading(true);
    try {
      await window.cloudBridge?.cancelShare(record.providerId, record.id, record.accountId);
      setShareRecords((current) => current.map((item) => item.id === record.id && item.accountId === record.accountId ? { ...item, status: "canceled" } : item));
      setNotice(`已取消${providerFor(record.providerId).name}分享`);
      clearAccountNotices([record.accountId]);
    } catch (error) {
      const owner = state.accounts.find((account) => account.id === record.accountId);
      if (owner && isLoginError(error)) await reportSessionExpired(owner, error);
      else setNotice(error instanceof Error ? error.message : "取消分享失败");
    }
    finally { setShareRecordsLoading(false); }
  };

  /**
   * 单条分享链接健康度检查。探测**不落盘**、不覆盖 `ShareRecord.status`（它是服务端权威），
   * 结果只作为"健康"列的一次现场探测。
   */
  const checkShareHealth = async (record: ShareRecord) => {
    const key = healthResultKey(record);
    setShareHealth((current) => ({ ...current, [key]: { providerId: record.providerId, accountId: record.accountId, shareId: record.id, verdict: "unknown", reason: "正在检测…", checkedAt: new Date().toISOString() } }));
    try {
      const result = await window.cloudBridge?.checkShareHealth(
        { providerId: record.providerId, accountId: record.accountId, shareId: record.id, url: record.url, passcode: record.password },
        record.accountId,
      );
      if (result) setShareHealth((current) => ({ ...current, [key]: result }));
    } catch (error) {
      const owner = state.accounts.find((account) => account.id === record.accountId);
      if (owner && isLoginError(error)) await reportSessionExpired(owner, error);
      else setShareHealth((current) => ({ ...current, [key]: { providerId: record.providerId, accountId: record.accountId, shareId: record.id, verdict: "unknown", reason: error instanceof Error ? error.message : "检测失败", checkedAt: new Date().toISOString() } }));
    }
  };

  /**
   * 一键批量健康度检查：只查支持 `shareHealthCheck` 且能拿到链接的记录。
   * 探测失败本身不抛（编排层归 unknown），这里只处理整体没账号可查的情况。
   */
  const checkAllShareHealth = async () => {
    const targets = shareRecordsWithPasswords
      .filter((record) => record.url && providerCan(record.providerId, "shareHealthCheck"))
      .map((record) => ({ providerId: record.providerId, accountId: record.accountId, shareId: record.id, url: record.url, passcode: record.password }));
    if (!targets.length) { setNotice("当前没有可检测的分享链接"); return; }
    setShareHealthRunning(true);
    // 清空旧结果，让每行都进入"检测中"状态，避免界面还挂着上次的过时结论。
    const pending: Record<string, ShareHealthResult> = {};
    for (const record of shareRecordsWithPasswords) {
      if (record.url && providerCan(record.providerId, "shareHealthCheck")) {
        pending[healthResultKey(record)] = { providerId: record.providerId, accountId: record.accountId, shareId: record.id, verdict: "unknown", reason: "正在检测…", checkedAt: new Date().toISOString() };
      }
    }
    setShareHealth(pending);
    try {
      const results = await window.cloudBridge?.checkShareHealthBatch(targets) || [];
      const merged: Record<string, ShareHealthResult> = {};
      for (const result of results) merged[`${result.accountId}:${result.shareId}`] = result;
      setShareHealth(merged);
      const alive = results.filter((r) => r.verdict === "alive").length;
      const degraded = results.filter((r) => r.verdict === "degraded").length;
      const dead = results.filter((r) => r.verdict === "dead").length;
      const unknown = results.filter((r) => r.verdict === "unknown").length;
      setNotice(`健康度检查完成：可访问 ${alive} 条${degraded ? `、内容异常 ${degraded} 条` : ""}${dead ? `、已失效 ${dead} 条` : ""}${unknown ? `、未知 ${unknown} 条` : ""}`);
    } catch (error) {
      const ownerless = error instanceof Error ? error.message : "批量检查失败";
      setNotice(ownerless, { kind: "error" });
    } finally {
      setShareHealthRunning(false);
    }
  };

  /**
   * 「一键取消失效分享」——把列表里所有**已过期**的分享一次清掉，覆盖四家网盘。
   *
   * 几个刻意的选择：
   * - 只清 `expired`，不动"分享中"的（那些链接还能用，可能是别人正在用的）；挑选手则收在
   *   `expiredShareTargets` 里，界面不另写一套。
   * - **一个账号一次 IPC**：阿里/夸克的会话恢复要独占隐藏窗口导航，逐条调用等于每条分享都
   *   重新导航一次（20 条就要等 40 秒）。分组逻辑在 `groupShareCancelTargets`。
   * - **不持全局 `busy`**：长任务一旦持有 busy，文件管理的所有控件都会变灰（这是踩过的坑），
   *   而是用 `shareBulkCancel` 这个局部状态。
   * - 逐个账号推进 + 实时把已成功的行标成"已取消"：几十条分享要等好几秒，没有进度用户会以为卡死。
   */
  const cancelExpiredShares = async () => {
    const targets = expiredShareTargets(shareRecordsWithPasswords);
    if (!targets.length) { setNotice("当前没有已失效的分享，无需清理", { kind: "info" }); return; }
    const groups = groupShareCancelTargets(targets);
    const providerNames = [...new Set(targets.map((record) => providerFor(record.providerId).name))];
    // 破坏性且作用于外部（云端记录取消后无法恢复）→ 数量、网盘、账号数都要先说清楚再动手。
    if (!window.confirm(`将取消 ${targets.length} 条已失效的分享（${providerNames.join("、")}，共 ${groups.length} 个账号）。\n取消后这些记录会从各网盘的官方列表里消失，且无法恢复。确定继续吗？`)) return;
    setShareBulkCancel(true);
    const nameOf = (targetAccountId: string, shareId: string) =>
      targets.find((record) => record.accountId === targetAccountId && record.id === shareId)?.fileName || "未知分享";
    const canceledIds = new Set<string>();
    const failures: Array<{ accountId: string; shareId: string; message: string }> = [];
    try {
      for (const [index, group] of groups.entries()) {
        setShareBulkProgress(`正在取消第 ${index + 1}/${groups.length} 个账号的失效分享（已成功 ${canceledIds.size}/${targets.length} 条）…`);
        const outcome = await window.cloudBridge?.cancelShares([group]) ?? { canceled: [], failures: [] };
        for (const item of outcome.canceled) canceledIds.add(`${item.accountId}::${item.shareId}`);
        failures.push(...outcome.failures);
        setShareRecords((current) => applyShareCancelOutcome(current, outcome));
      }
      // 失败原因里混着登录态失效时必须走统一入口：既点名提示，也把账号标成待重新登录 ——
      // 只弹一句错误原文的话，就会出现"提示说失效、顶栏和账号池还是绿的"那种矛盾。
      const sessionFailed = new Set(failures.filter((failure) => isLoginError(new Error(failure.message))).map((failure) => failure.accountId));
      for (const failedAccountId of sessionFailed) {
        const owner = state.accounts.find((account) => account.id === failedAccountId);
        const raw = failures.find((failure) => failure.accountId === failedAccountId)?.message || "登录已失效";
        if (owner) await reportSessionExpired(owner, new Error(raw));
      }
      // 取消成功本身就证明这个账号的会话是好的 → 收掉它名下的旧失效提示（与"列表读成功"同一条规则）。
      clearAccountNotices(groups.map((group) => group.accountId).filter((id) => !sessionFailed.has(id)));
      const other = failures.filter((failure) => !sessionFailed.has(failure.accountId));
      if (other.length) {
        setNotice(
          other.slice(0, 3).map((failure) => `「${nameOf(failure.accountId, failure.shareId)}」：${failure.message}`).join("；")
            + (other.length > 3 ? `；等共 ${other.length} 条` : ""),
          {
            kind: "warn",
            title: `已取消 ${canceledIds.size} 条失效分享，${other.length} 条没成功`,
            why: "失败的那几条，网盘接口直接返回了错误。常见原因是这条分享在官方侧已经被清理过，或者记录里的 ID 与当前账号对不上。",
            fix: "失败的记录仍留在列表里，可以点「刷新官方记录」看它的最新状态，或到网盘官网手动取消。",
          },
        );
      } else if (!sessionFailed.size) {
        setNotice(`已取消 ${canceledIds.size} 条失效分享`, { kind: "success" });
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "取消失效分享失败");
    } finally {
      setShareBulkCancel(false);
      setShareBulkProgress("");
    }
  };

  const connectLogin = async () => {
    setBusy(true);
    setLoginQr("");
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

  /**
   * 中国移动云盘：把用户粘贴的授权凭据交给主进程换成账号并落库。
   *
   * 凭据解析（整条 Cookie / 单个 authorization / curl 行都认）在主进程做（extractYun139Credential），
   * 这里只负责收文本、回显错误。导入成功即视为登录成功，后续读写全走 Authorization 直连。
   */
  const submitYun139Credential = async () => {
    const raw = yun139Credential.trim();
    if (!raw) { setNotice("请先粘贴中国移动云盘的授权凭据"); return; }
    setBusy(true);
    try {
      const account = await window.cloudBridge?.yun139Import(raw);
      if (!account) throw new Error("凭据导入没有返回账号，请重启应用后重试");
      const next = { ...state, accounts: [...state.accounts.filter((item) => item.id !== account.id), account] };
      await persist(next);
      setAccountId(account.id);
      setYun139Credential("");
      setNotice("中国移动云盘凭据已保存，正在读取文件列表...");
      setLoginStarted(false);
      setLoginOpen(false);
      await refreshFiles("yun139", account.id, "/", next);
    } catch (error) { setNotice(error instanceof Error ? error.message : "凭据导入失败，请在浏览器里重新复制后重试"); }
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
      if (result.status === "connected") {
        // 校验通过：把这个账号之前的失效提示收掉，别让界面自相矛盾。
        clearAccountNotices([account.id]);
        setNotice(result.message);
      } else {
        // 主进程已经落盘了新状态，这里只需要把提示点名到具体账号。
        setNotice(result.message, {
          kind: "warn",
          accountId: account.id,
          title: sessionNoticeTitle(providerFor(account.providerId).name, account.displayName, result.status === "expired" ? "expired" : "error"),
        });
      }
      if (result.status === "expired" && account.id === accountId) setAccountId("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "账号验证失败");
    } finally {
      setRefreshingAccountId("");
    }
  };

  /**
   * 一键校验账号池里所有已连接账号的登录状态。
   *
   * 复用 account:validate（主进程对每家都是只读直连 HTTP，串行逐个跑，
   * 不会导航共享隐藏窗口，也不会互相踩 Cookie 容器）。逐个 await 并把结果
   * 汇成一条提示；失败的账号由主进程落盘状态 + 顶部点名告警兜底。
   */
  const refreshAllAccounts = async () => {
    const targets = accounts.filter((account) => account.status === "connected");
    if (!targets.length) {
      setNotice("当前没有可校验的已连接账号");
      return;
    }
    if (refreshingAllAccounts) return;
    setRefreshingAllAccounts(true);
    let okCount = 0;
    const fails: string[] = [];
    try {
      for (const account of targets) {
        try {
          const result = await window.cloudBridge?.validateAccount(account.id);
          if (!result) throw new Error("账号验证接口未加载，请重启应用");
          // 主进程已用最新状态落盘，这里整份接过来，避免逐张卡片各自盖一份旧 state。
          setState(result.state);
          if (result.status === "connected") {
            clearAccountNotices([account.id]);
            okCount += 1;
          } else {
            fails.push(providerFor(account.providerId).name);
            setNotice(result.message, {
              kind: "warn",
              accountId: account.id,
              title: sessionNoticeTitle(providerFor(account.providerId).name, account.displayName, result.status === "expired" ? "expired" : "error"),
            });
          }
          if (result.status === "expired" && account.id === accountId) setAccountId("");
        } catch (error) {
          fails.push(providerFor(account.providerId).name);
          setNotice(error instanceof Error ? error.message : "账号验证失败");
        }
      }
      const msg = fails.length
        ? `${okCount} 个账号正常，${fails.length} 个异常：${fails.join("、")}`
        : `全部 ${okCount} 个账号校验正常`;
      setNotice(msg, fails.length ? { kind: "warn" } : { kind: "success" });
    } finally {
      setRefreshingAllAccounts(false);
    }
  };

  /**
   * Runs a local-upload plan to completion.
   *
   * `entries` is the exact file list the plan was built from, so plan rows and
   * uploaded bytes cannot drift apart; a resume passes only the entries whose
   * destination is still pending. The plan is already on disk when this runs,
   * which is what makes an interrupted drop resumable instead of restartable.
   */
  const runLocalUploadTask = async (task: Task, target: { accountId: string; providerId: ProviderId; parentId: string; parentPath: string }, entries: LocalPlanEntry[], queuedState: AppState) => {
    const targetProvider = providerFor(target.providerId);
    const runIds = new Set(entries.map((entry) => entry.id));
    let plan = task.plan || [];
    let workingState: AppState = queuedState;
    setActiveTaskIds((current) => current.includes(task.id) ? current : [...current, task.id]);
    setActiveView("tasks");
    uploadProgressRef.current = { taskId: task.id, planFileId: "", completed: 0, total: Math.max(plan.length, 1), fileProgress: 0, plan };
    const markAccountExpired = (raw?: unknown) => {
      const owner = workingState.accounts.find((account) => account.id === target.accountId);
      workingState = { ...workingState, accounts: expireAccounts(workingState.accounts, [target.accountId], new Date().toISOString()) };
      // 上传任务因为登录失效中断时，提示必须点名到账号 —— 否则账号池里出现一个
      // 变黄的账号，用户却不知道是这次上传引起的、更不知道该去点哪一个重新登录。
      if (owner) {
        setNotice(raw instanceof Error ? raw.message : String(raw || ""), {
          kind: "warn",
          accountId: owner.id,
          title: sessionNoticeTitle(targetProvider.name, owner.displayName),
        });
      }
    };
    try {
      const result = await window.cloudBridge?.uploadLocalPaths(target.providerId, { paths: entries.map((entry) => entry.filePath), parentId: target.parentId, parentPath: target.parentPath, taskId: task.id, entries }, target.accountId);
      const failures = result?.failed || [];
      const uploadedIds = new Set(result?.uploadedIds || []);
      // Only the files this run touched are re-marked; destinations that already
      // succeeded before a restart keep their status.
      plan = plan.map((file) => {
        if (!runIds.has(file.id)) return file;
        const failure = failures.find((item) => item.id === file.id);
        return { ...file, targets: file.targets.map((item) => item.accountId === target.accountId ? { ...item, status: failure ? "failed" as const : "succeeded" as const, message: failure?.message } : item) } as TaskPlanFile;
      });
      const sessionFailure = failures.find((item) => isLoginError(new Error(item.message)));
      if (sessionFailure) markAccountExpired(sessionFailure.message);
      const failedCount = failures.length;
      const uploadedCount = uploadedIds.size;
      const remaining = plan.filter(planFilePending).length;
      const status: TaskStatus = !remaining ? "succeeded" : uploadedCount ? "partial_failed" : "failed";
      const progress = status === "succeeded" ? 100 : planProgress(plan).percent;
      const listingLag = result?.listingLag || [];
      workingState = { ...workingState, tasks: [{ ...task, plan, status, progress, errorCount: failedCount, updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)] };
      await persist(workingState);
      if (failedCount) setNotice(`${targetProvider.name}上传完成：成功 ${uploadedCount} 个，失败 ${failedCount} 个。${failures[0].message}`);
      else if (listingLag.length) setNotice(`已上传 ${uploadedCount} 个文件到${targetProvider.name}；${targetProvider.name}列表有延迟，${listingLag.length} 个文件稍后才显示`);
      else setNotice(`已上传 ${uploadedCount} 个文件到${targetProvider.name}${result?.truncated ? "（文件夹内容过多，仅上传了前面的文件）" : ""}`);
      // Only re-read the listing if the user is still looking at the folder the
      // files went into; otherwise the refresh would swap their current folder
      // for the upload target's contents.
      const view = viewRef.current;
      if (view.providerId === target.providerId && view.accountId === target.accountId && view.currentPath === target.parentPath) {
        await refreshFiles(target.providerId, target.accountId, target.parentPath, workingState, target.parentPath === "/" ? undefined : folderIdsRef.current[folderKey(target.providerId, target.accountId, target.parentPath)]);
      }
    } catch (error) {
      if (isLoginError(error)) markAccountExpired(error);
      // A throw here is a transport/session failure, not a per-file one: the
      // plan keeps its pending rows so the task centre can offer "继续".
      plan = plan.map((file) => runIds.has(file.id) ? { ...file, targets: file.targets.map((item) => item.accountId === target.accountId && item.status !== "succeeded" ? { ...item, message: error instanceof Error ? error.message : "上传失败" } : item) } as TaskPlanFile : file);
      const remaining = plan.filter(planFilePending).length;
      const status: TaskStatus = remaining && remaining !== runIds.size ? "partial_failed" : "failed";
      workingState = { ...workingState, tasks: [{ ...task, plan, status, progress: planProgress(plan).percent, errorCount: Math.max(1, remaining), updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)] };
      await persist(workingState);
      setNotice(error instanceof Error ? error.message : "上传失败");
    } finally {
      pausedTaskIdsRef.current.delete(task.id);
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      uploadProgressRef.current = null;
      // Without this the card keeps rendering the last phase it saw — "云盘提交中"
      // with a spinning dot — long after the upload finished.
      setLiveProgress(null);
    }
  };

  /**
   * 本机文件上传的统一入口。
   *
   * `preExpanded` 给浏览器形态用：那边拖文件夹时必须靠 webkitGetAsEntry 递归展开
   * （见 web/bridge.ts 的 expandDroppedItems），展开结果不能被丢掉重来，否则又要
   * 按名字去猜一遍。桌面端不传，走原有的磁盘扫描。
   */
  const uploadLocalPaths = async (paths: string[], preExpanded?: { entries: LocalUploadEntry[]; truncated: boolean }) => {
    if (!paths.length && !preExpanded?.entries.length) return;
    if (!activeAccount?.id) { setNotice(`请先选择已登录的${provider.name}账号`); return; }
    const providerIdForUpload = activeAccount.providerId;
    const targetProvider = providerFor(providerIdForUpload);
    // Quark rejects "root" and expects "0"; Aliyun is the other way round.
    const parentId = currentPath === "/"
      ? providerIdForUpload === "aliyun" ? "root" : "0"
      : folderIdsRef.current[folderKey(providerIdForUpload, activeAccount.id, currentPath)] || currentPath;
    const target = { accountId: activeAccount.id, providerId: providerIdForUpload, parentId, parentPath: currentPath };
    const droppedNames = paths.map((path) => path.split(/[\\/]/).filter(Boolean).pop() || path);
    const task: Task = { id: uuid(), type: "upload", title: `本地文件上传到${targetProvider.name}`, source: droppedNames.join(", "), targets: [target], progress: 0, errorCount: 0, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    // Register the task before scanning: a dropped folder can take a while to
    // walk, and the user should see that work started.
    let workingState: AppState = { ...state, tasks: [task, ...state.tasks] };
    setActiveTaskIds((current) => [...current, task.id]);
    setActiveView("tasks");
    await persist(workingState);
    try {
      const expanded = preExpanded ?? await window.cloudBridge?.expandUploadPaths(paths);
      if (!expanded) throw new Error("文件扫描接口未加载，请重启应用");
      if (!expanded.entries.length) throw new Error("拖入的内容里没有可上传的文件");
      const plan = buildLocalUploadPlan(expanded.entries, target);
      const withPlan: Task = { ...task, plan, source: expanded.entries.length === 1 ? expanded.entries[0].name : droppedNames.length === 1 ? `${droppedNames[0]}（${expanded.entries.length} 个文件）` : `${expanded.entries.length} 个文件` };
      workingState = { ...workingState, tasks: [withPlan, ...workingState.tasks.filter((item) => item.id !== task.id)] };
      await persist(workingState);
      await runLocalUploadTask(withPlan, target, expanded.entries, workingState);
    } catch (error) {
      await persist({ ...workingState, tasks: [{ ...task, status: "failed", errorCount: 1, updatedAt: new Date().toISOString() }, ...workingState.tasks.filter((item) => item.id !== task.id)] });
      setActiveTaskIds((current) => current.filter((id) => id !== task.id));
      setNotice(error instanceof Error ? error.message : "上传失败");
    }
  };

  const pickLocalFiles = async () => {
    const paths = await window.cloudBridge?.pickFiles();
    if (paths?.length) await uploadLocalPaths(paths);
  };

  const droppedLocalPaths = (transfer: DataTransfer | null): string[] => {
    if (!transfer) return [];
    return Array.from(transfer.files)
      .map((file) => window.cloudBridge?.getDroppedFilePath(file) || "")
      .filter((path) => Boolean(path));
  };

  const setDragState = (next: boolean) => {
    if (dragActiveRef.current === next) return;
    dragActiveRef.current = next;
    setDragActive(next);
  };

  const draggingFiles = (event: React.DragEvent) => {
    const types = event.dataTransfer?.types;
    if (!types) return false;
    const list = Array.from(types);
    // An empty type list is tolerated: some Electron/Chromium builds report an
    // empty `types` while still populating the payload on drop. A wrong guess
    // only means the overlay shows for a non-file drag - the drop handler
    // rejects empty path lists with a friendly notice, so no upload goes wrong.
    return list.length === 0 || list.includes("Files");
  };

  const handleWorkspaceDragEnter = (event: React.DragEvent) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    setDragState(true);
  };

  const handleWorkspaceDragOver = (event: React.DragEvent) => {
    if (!draggingFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };

  const handleWorkspaceDragLeave = (event: React.DragEvent) => {
    // The depth counter was unreliable (children re-enter and leave out of
    // order). Trust `relatedTarget`: only a real exit (leaving the drop zone
    // for a sibling outside it) closes the overlay.
    const next = event.relatedTarget as Node | null;
    if (next && event.currentTarget.contains(next)) return;
    setDragState(false);
  };

  const handleWorkspaceDrop = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setDragState(false);
    const transfer = event.dataTransfer;
    // 桌面端：拖入即拿到本机绝对路径，交给主进程扫描磁盘。
    const byDroppedPaths = () => {
      const paths = droppedLocalPaths(transfer);
      if (!paths.length) { setNotice("没有读取到拖入文件的本地路径，请改用“上传”按钮选择文件"); return; }
      void uploadLocalPaths(paths);
    };
    const expandDropped = window.cloudBridge?.expandDroppedItems;
    const items = transfer ? Array.from(transfer.items || []) : [];
    // 浏览器形态：拖入的是文件夹时 `dataTransfer.files` 只有目录本身，里面的文件
    // 必须走 webkitGetAsEntry 递归（`expandDroppedItems`）。展开为空（例如程序构造的
    // 拖拽没有文件系统条目）或该形态不支持时，退回按名字解析的单文件分支，
    // 两条路最终都汇到同一个 plan。
    if (!expandDropped || !items.length) { byDroppedPaths(); return; }
    void expandDropped(items)
      .then((expanded) => {
        if (!expanded.entries.length) { byDroppedPaths(); return; }
        void uploadLocalPaths(dropRootNames(expanded.entries), expanded);
      })
      .catch(() => byDroppedPaths());
  };

  const searchRef = useRef<HTMLInputElement>(null);

  /**
   * 键盘快捷键。
   *
   * 每次渲染重新注册，读到的永远是最新的选中项与当前位置，不会因为闭包读到旧值而删错文件。
   * 输入框里输入时一律不拦截，删除键和退格键只在文件管理视图生效。
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable));
      const meta = event.ctrlKey || event.metaKey;
      if ((meta && event.key.toLowerCase() === "r") || event.key === "F5") {
        event.preventDefault();
        void refreshFiles();
        return;
      }
      if (meta && event.key.toLowerCase() === "a" && activeView === "files") {
        event.preventDefault();
        setSelected(files.map((file) => file.id));
        return;
      }
      if (typing) return;
      if (event.key === "/" && activeView === "files") {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (activeView !== "files") return;
      if (event.key === "Delete" && selected.length && !busy) {
        event.preventDefault();
        void deleteSelectedFiles();
        return;
      }
      if (event.key === "Backspace") {
        event.preventDefault();
        if (!busy) void goUp();
        return;
      }
      if (event.key === "Escape") {
        setSelected([]);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const connectedAccounts = accounts.filter((account) => account.status === "connected");
  /** 所有已登录云盘的容量合计（读不到容量的账号不参与累加，只统计个数）。 */
  const storageTotals = storageSummary(connectedAccounts.map((account) => accountInfos[account.id]?.storage ?? null));
  const storageMissing = connectedAccounts.filter((account) => storageErrors[account.id] && !accountInfos[account.id]);
  const activeStorage = activeAccount ? accountInfos[activeAccount.id]?.storage ?? null : null;
  const activeStorageError = activeAccount ? storageErrors[activeAccount.id] : undefined;
  /** 当前账号的会员等级；该网盘不提供时恒为 null（由能力位再区分"不提供"与"没读到"）。 */
  const activeMembership = activeAccount ? accountInfos[activeAccount.id]?.membership ?? null : null;
  const runningTasks = state.tasks.filter((task) => ["running", "paused", "queued", "retrying"].includes(task.status));
  const problemTasks = state.tasks.filter((task) => ["failed", "partial_failed", "interrupted"].includes(task.status));
  const succeededShares = state.shareResults.filter((result) => result.status === "succeeded");
  const lowPriorityNotices = notices.filter((notice) => notice.kind === "warn" || notice.kind === "error");
  // 只有"这个目录还没读到任何东西"时才铺骨架屏，普通刷新不会让已有列表整片闪一下。
  const loadingFiles = stateLoaded && busy && !files.length;
  const selectedCount = selected.length;
  const loginMeta = providerFor(providerId);
  const phaseText: Record<LiveProgress["phase"], string> = {
    planning: "解析目录结构", preparing: "准备中", hashing: "本机校验", uploading: "上传到目标网盘", committing: "云端提交中", downloading: "下载源文件",
  };
  /** 从任意入口打开登录弹窗：先把平台切过去，再打开弹窗，避免出现"弹窗里写的和外面不是一个平台"。 */
  const openLoginFor = (id: ProviderId) => {
    setProvider(id);
    setLoginStarted(false);
    setLoginOpen(true);
  };
  const submitRename = () => {
    const target = renameTarget;
    setRenameTarget(null);
    if (target) void renameFile(target.id, renameValue);
  };
  const shareDisabledReason = !providerCan(providerId, "share") ? `${provider.name}当前没有开放创建分享的能力` : undefined;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17.5 19a4.5 4.5 0 0 0 .7-8.95A6 6 0 0 0 6.6 9.3 4.2 4.2 0 0 0 7 19Z" />
              <path d="M12 15.5v-4" />
              <path d="m10 13.5 2-2 2 2" />
            </svg>
          </span>
          <div className="brand-text">
            <strong>云桥</strong>
            <span>CloudBridge</span>
          </div>
        </div>

        <button type="button" className="vault-chip" onClick={() => setActiveView("accounts")}>
          <ShieldCheck size={14} />
          <span>{connectedAccounts.length ? `${connectedAccounts.length} 个账号已连接` : "尚未连接账号"}</span>
          <span className="vault-state">{connectedAccounts.length ? "DPAPI 加密" : "点击添加"}</span>
        </button>

        {/* 所有已登录云盘的容量合计。放在账号胶囊正下方 —— 它回答的是"我一共有多少空间、
            已经用了多少"，与上面那句"连了几个账号"是同一层级、同一来源的信息。
            读不到容量时显示"读取失败"而不是 0 B：0 会让人以为盘是空的。 */}
        {connectedAccounts.length > 0 && (
          <div className="sidebar-storage">
            <StorageBar
              compact
              label="所有云盘合计"
              summary={storageTotals}
              loading={storageLoading}
              error={storageMissing.length
                ? `${storageMissing.map((account) => providerFor(account.providerId).name).join("、")}的容量读取失败：${storageErrors[storageMissing[0].id] || "未知原因"}`
                : undefined}
              note={storageMissing.length ? `${storageMissing.length} 个账号的容量暂时没读到` : undefined}
            />
          </div>
        )}

        <nav className="nav">
          <p className="nav-label">云端</p>
          <NavItem icon={<Folder size={16} />} label="文件管理" active={activeView === "files"} onClick={() => setActiveView("files")} />
          <p className="nav-label">传输</p>
          <NavItem icon={<Send size={16} />} label="批量转存" active={activeView === "transfers"} count={state.transferQueue.length} onClick={() => setActiveView("transfers")} />
          <NavItem icon={<Share2 size={16} />} label="批量分享" active={activeView === "shares"} count={state.shareQueue.length} onClick={() => setActiveView("shares")} />
          <NavItem icon={<Link2 size={16} />} label="我的分享" active={activeView === "myShares"} onClick={openMyShares} />
          <p className="nav-label">运行</p>
          <NavItem icon={<Activity size={16} />} label="任务中心" active={activeView === "tasks"} count={runningTasks.length} pulse={activeTaskIds.length > 0} onClick={() => setActiveView("tasks")} />
          {/* 闲管家是外部工具（卖货平台），不是网盘，所以单独一组。
              只在主进程真的暴露了这套接口时才渲染这个入口 —— 否则点进去是个空壳。 */}
          {window.cloudBridge?.xgj && (
            <>
              <p className="nav-label">外部</p>
              <NavItem icon={<Store size={16} />} label="闲管家同步" active={activeView === "xgj"} onClick={() => setActiveView("xgj")} />
            </>
          )}
          <p className="nav-label">账号</p>
          <NavItem icon={<HardDrive size={16} />} label="账号池" active={activeView === "accounts"} count={accounts.length} onClick={() => setActiveView("accounts")} />
        </nav>

        <div className="sidebar-foot">
          <button type="button" onClick={() => setHelpOpen(true)}>
            <Keyboard size={15} />
            快捷键与使用说明
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="provider-switch" role="tablist" aria-label="选择网盘">
            {providerList.map((item) => {
              // 胶囊上的圆点必须跟账号池用同一份口径：只数"已连接"的话，
              // 一个账号失效时这里仍然是绿的，而提示卡却在说"登录已失效"。
              const health = accountHealth(accounts, item.id);
              const bad = needsRelogin(health);
              const title = bad
                ? `${item.name} · ${bad} 个账号需要重新登录（共 ${health.total} 个）`
                : health.connected ? `${item.name} · ${health.connected} 个账号已连接` : `${item.name} · 尚未连接`;
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={item.id === providerId}
                  key={item.id}
                  className={`provider-chip ${item.id === providerId ? "is-active" : ""} ${bad ? "is-unhealthy" : ""}`}
                  style={{ "--chip": item.color, "--chip-tint": item.tint } as React.CSSProperties}
                  title={title}
                  onClick={() => { setProvider(item.id); setActiveView("files"); }}
                >
                  <ProviderLogo provider={item} size={18} />
                  <span>{item.short}</span>
                  {bad
                    ? <Dot tone={health.expired ? "warn" : "danger"} />
                    : health.connected ? <Dot tone="ok" /> : null}
                </button>
              );
            })}
          </div>

          <div className="topbar-right">
            <label className="account-select">
              <span className="account-select-label">账号</span>
              <select
                value={activeAccount?.id || ""}
                onChange={(event) => { setAccountId(event.target.value); setCurrentPath("/"); setSelected([]); }}
              >
                <option value="">{activeAccounts.length ? "请选择账号" : "尚未登录"}</option>
                {activeAccounts.map((account) => <option key={account.id} value={account.id}>{account.displayName}</option>)}
              </select>
              <ChevronDown size={13} />
            </label>
            {!activeAccount && (
              <Button variant="primary" compact icon={<LogIn size={14} />} onClick={() => openLoginFor(providerId)}>
                登录{loginMeta.short}
              </Button>
            )}
            <IconButton label="刷新当前目录（Ctrl+R）" disabled={busy || !activeAccount?.id} onClick={() => void refreshFiles()}>
              <RefreshCw className={busy ? "spin" : ""} size={16} />
            </IconButton>
          </div>
        </header>

        {activeView === "files" && (
          <section
            className="workspace files-workspace"
            onContextMenu={(event) => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY }); }}
            onDragEnter={handleWorkspaceDragEnter}
            onDragOver={handleWorkspaceDragOver}
            onDragLeave={handleWorkspaceDragLeave}
            onDrop={handleWorkspaceDrop}
          >
            {(() => {
              // 引导面板只显示"当前顶栏选中的那一家"：切到阿里就只有阿里，
              // 切到夸克就只有夸克。把其余没连上的网盘也摊出来会让人以为要
              // 一次连好几个（见 2026-09-12 的截图反馈）。
              return !connectedAccounts.length ? (
                <ConnectPanel onConnect={openLoginFor} missing={[providerId]} />
              ) : !activeAccount?.id ? (
                <ConnectPanel
                  onConnect={openLoginFor}
                  title={`还没有连接${loginMeta.name}`}
                  description={`${loginMeta.loginHint}${loginMeta.limitation ? ` 注意：${loginMeta.limitation}` : ""}`}
                  missing={[providerId]}
                />
              ) : (
              <>
                <div className="toolbar">
                  <IconButton label="返回上级（Backspace）" disabled={busy || currentPath === "/"} onClick={() => void goUp()}>
                    <ArrowUp size={16} />
                  </IconButton>
                  <button
                    type="button"
                    className="crumb-home"
                    onClick={() => { setCurrentPath("/"); setSelected([]); void refreshFiles(providerId, activeAccount.id, "/"); }}
                  >
                    首页
                  </button>
                  {currentPath !== "/" && currentPath.split("/").filter(Boolean).map((segment, index, list) => (
                    <span className="crumb-seg" key={`${segment}-${index}`}>
                      <span className="crumb-sep">/</span>
                      <span className={index === list.length - 1 ? "crumb-current" : ""}>{segment}</span>
                    </span>
                  ))}
                  <span className="toolbar-spacer" />
                  <div className="search-field">
                    <Search size={14} />
                    <input
                      ref={searchRef}
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder="在当前目录筛选，按 / 聚焦"
                    />
                    {search && <IconButton label="清空筛选" onClick={() => setSearch("")}><X size={13} /></IconButton>}
                  </div>
                </div>

                <div className="actionbar">
                  <Button variant="primary" icon={<Upload size={15} />} disabled={busy} onClick={() => void pickLocalFiles()}>上传文件</Button>
                  <Button variant="secondary" icon={<FolderPlus size={15} />} disabled={busy} onClick={createFolderFromUi}>新建文件夹</Button>
                  <span className="actionbar-divider" />
                  <Button
                    variant="secondary"
                    icon={<Send size={15} />}
                    disabled={busy || !selectedCount}
                    onClick={() => void addToTransferQueue()}
                  >
                    加入转存{selectedCount ? `（${selectedCount}）` : ""}
                  </Button>
                  {providerCan(providerId, "share") && (
                    <Button
                      variant="secondary"
                      icon={<Share2 size={15} />}
                      disabled={busy || !selectedCount}
                      onClick={() => void addToShareQueue()}
                    >
                      加入分享{selectedCount ? `（${selectedCount}）` : ""}
                    </Button>
                  )}
                  {providerCan(providerId, "copy") && (
                    <>
                      <span className="actionbar-divider" />
                      <Button variant="ghost" icon={<Copy size={15} />} disabled={busy || !selectedCount} onClick={() => copyToInternalClipboard()}>复制</Button>
                      <Button variant="ghost" icon={<Clipboard size={15} />} disabled={busy || !clipboardItems.length} onClick={() => void pasteFromInternalClipboard()}>
                        粘贴{clipboardItems.length ? `（${clipboardItems.length}）` : ""}
                      </Button>
                    </>
                  )}
                  <span className="actionbar-gap" />
                  {selectedCount > 0 && (
                    <>
                      <span className="selection-info">已选中 <strong>{selectedCount}</strong> 项</span>
                      <Button variant="ghost" compact onClick={() => setSelected([])}>取消选择</Button>
                    </>
                  )}
                </div>

                {clipboardItems.length > 0 && (
                  <div className="clipboard-strip">
                    <Clipboard size={14} />
                    <span>
                      内部剪贴板里有 {clipboardItems.length} 项（{providerFor(clipboardItems[0].providerId).name}），粘贴只在同一账号内生效；跨网盘请用「加入转存」。
                    </span>
                    <button type="button" onClick={() => { setClipboardItems([]); setNotice("已清空内部剪贴板"); }}>清空</button>
                  </div>
                )}

                {files.length > 0 || loadingFiles ? (
                  <FileTable
                    files={files}
                    selected={selected}
                    busy={busy}
                    loading={loadingFiles}
                    canShare={providerCan(providerId, "share")}
                    onToggle={(id) => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])}
                    onToggleAll={(checked) => setSelected(checked ? files.map((file) => file.id) : [])}
                    onOpen={(file) => void openFolder(file)}
                    onMenu={(event, file) => { event.preventDefault(); event.stopPropagation(); setContextMenu({ x: event.clientX, y: event.clientY, file }); }}
                    onTransfer={(id) => void addToTransferQueue([id])}
                    onShare={(id) => void addToShareQueue([id])}
                    onRename={(id) => {
                      const target = state.files.find((item) => item.id === id);
                      if (!target) return;
                      setRenameValue(target.name);
                      setRenameTarget(target);
                    }}
                    onDelete={(id) => void deleteFile(id)}
                  />
                ) : (
                  <div className="panel">
                    <EmptyState
                      icon={<Folder size={26} />}
                      title={search ? "当前目录里没有匹配的内容" : "这个目录还是空的"}
                      description={search
                        ? "筛选只在当前目录内做匹配，不会递归到子目录。清空筛选可以看回全部内容。"
                        : "把本地文件或整个文件夹直接拖进来就能上传，文件夹会保留原有的目录结构。"}
                      steps={search ? undefined : ["拖入文件或文件夹", "或点左上角「上传文件」", "上传进度会出现在右侧和任务中心"]}
                      action={search ? <Button variant="secondary" onClick={() => setSearch("")} icon={<X size={15} />}>清空筛选</Button> : undefined}
                    />
                  </div>
                )}

                <div className="statusbar">
                  <span>{files.length} 项{search ? ` · 已按“${search}”筛选` : ""}</span>
                  {selectedCount > 0 && <><span className="statusbar-sep" /><span>已选中 {selectedCount} 项</span></>}
                  {clipboardItems.length > 0 && <><span className="statusbar-sep" /><span>剪贴板 {clipboardItems.length} 项</span></>}
                  <span className="statusbar-gap" />
                  <span className="statusbar-hint">Ctrl+A 全选 · Delete 删除 · Backspace 返回上级 · Ctrl+R 刷新</span>
                </div>
              </>
              );
            })()}

            {contextMenu && (
              <div
                className="context-menu"
                style={{ left: contextMenu.x, top: contextMenu.y }}
                onClick={(event) => event.stopPropagation()}
                onContextMenu={(event) => event.preventDefault()}
              >
                {contextMenu.file?.type === "folder" && (
                  <button type="button" onClick={() => { const target = contextMenu.file!; setContextMenu(null); void openFolder(target); }}>打开</button>
                )}
                <button type="button" disabled={busy || (!contextMenu.file && !selectedCount)} onClick={() => copyToInternalClipboard(contextMenu.file)}>复制</button>
                {providerCan(providerId, "copy") && (
                  <button type="button" disabled={busy || !clipboardItems.length} onClick={() => void pasteFromInternalClipboard()}>粘贴到这里</button>
                )}
                <button type="button" disabled={busy || !activeAccount?.id} onClick={createFolderFromUi}>新建文件夹</button>
                <span className="context-divider" />
                <button
                  type="button"
                  disabled={busy || (!contextMenu.file && !selectedCount)}
                  onClick={() => void addToTransferQueue(contextMenu.file ? [contextMenu.file.id] : selected)}
                >
                  加入转存列表
                </button>
                {providerCan(providerId, "share") && (
                  <button
                    type="button"
                    disabled={busy || (!contextMenu.file && !selectedCount)}
                    onClick={() => void addToShareQueue(contextMenu.file ? [contextMenu.file.id] : selected)}
                  >
                    加入分享列表
                  </button>
                )}
                {contextMenu.file && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { const target = contextMenu.file!; setRenameValue(target.name); setRenameTarget(target); setContextMenu(null); }}
                  >
                    重命名
                  </button>
                )}
                {contextMenu.file && (
                  <>
                    <span className="context-divider" />
                    <button type="button" className="is-danger" disabled={busy} onClick={() => void deleteFile(contextMenu.file!.id)}>删除</button>
                  </>
                )}
              </div>
            )}

            {dragActive && (
              <div className="drop-overlay">
                <div className="drop-card">
                  <Upload size={28} />
                  <strong>{activeAccount?.id ? `松开鼠标，上传到${provider.name}` : `请先连接${provider.name}账号`}</strong>
                  <span>目标目录：{currentPath === "/" ? "首页" : currentPath}</span>
                  {activeAccount?.id && <em>支持文件与整个文件夹，文件夹会保留原目录结构</em>}
                </div>
              </div>
            )}
          </section>
        )}

        {activeView === "transfers" && (
          <TransferView
            files={transferFiles}
            accounts={accounts}
            candidates={transferCandidates}
            selectedTargetIds={transferTargetAccountIds}
            setSelectedTargetIds={setTransferTargetAccountIds}
            startTransfer={startTransfer}
            removeFile={removeTransferQueueItem}
            clearFiles={clearTransferQueue}
            setActiveView={setActiveView}
          />
        )}

        {activeView === "shares" && (
          <ShareView
            state={state}
            setActiveView={setActiveView}
            startBatchShare={startBatchShare}
            copyResults={copyResults}
            removeShareQueueItem={removeShareQueueItem}
            removeShareResult={removeShareResult}
            clearShareResults={clearShareResults}
            setNotice={setNotice}
            shareDays={shareDays}
            setShareDays={setShareDays}
            shareMode={shareMode}
            setShareMode={setShareMode}
            sharePassword={sharePassword}
            setSharePassword={setSharePassword}
          />
        )}

        {activeView === "myShares" && (
          <MySharesView
            records={shareRecordsWithPasswords}
            loading={shareRecordsLoading}
            // 两个长动作共用一行说明文案：一键取消期间显示取消进度，其余时候显示刷新进度。
            progress={shareBulkProgress || shareRefreshProgress}
            // 这个按钮是用户的明确意图 → 穿透服务端缓存，别拿 TTL 里的旧结果糊弄。
            refresh={() => refreshShareRecords({ fresh: true })}
            cancel={cancelShareRecord}
            cancelExpired={cancelExpiredShares}
            bulkRunning={shareBulkCancel}
            setNotice={setNotice}
            healthByKey={shareHealth}
            healthRunning={shareHealthRunning}
            checkHealth={checkShareHealth}
            checkAllHealth={checkAllShareHealth}
          />
        )}

        {activeView === "xgj" && (
          <XgjSyncView
            records={shareRecordsWithPasswords}
            recordsLoading={shareRecordsLoading}
            refreshRecords={refreshShareRecords}
            setNotice={setNotice}
          />
        )}

        {activeView === "tasks" && (
          <TaskView
            tasks={state.tasks}
            busy={busy || activeTaskIds.length > 0}
            activeTaskIds={activeTaskIds}
            liveProgress={liveProgress}
            setTaskPaused={setTaskPaused}
            clearTasks={clearTasks}
            onContinueTask={continueInterruptedTask}
            onDiscardTask={discardInterruptedTask}
            onPauseAll={pauseAllTasks}
            onRemoveTask={removeTask}
          />
        )}

        {activeView === "accounts" && (
          <AccountView
            accounts={accounts}
            setProvider={setProvider}
            openLogin={() => setLoginOpen(true)}
            onRefresh={refreshAccount}
            refreshingAccountId={refreshingAccountId}
            onRefreshAll={refreshAllAccounts}
            refreshingAllAccounts={refreshingAllAccounts}
            onRelogin={(account) => openLoginFor(account.providerId)}
            onLogout={(account) => {
              void (async () => {
                if (!window.confirm(`确定退出“${account.displayName}”吗？本机保存的登录会话也会一起删除。`)) return;
                const next = await window.cloudBridge?.logoutAccount(account.id);
                if (!next) return;
                setState(next);
                if (account.id === accountId) setAccountId(next.accounts.find((item) => item.providerId === providerId)?.id || "");
                setNotice(`${providerFor(account.providerId).name}账号已退出，本机会话已删除`, { kind: "success" });
              })();
            }}
          />
        )}
      </main>

      <aside className="rail">
        <div className="rail-card">
          <div className="rail-card-head">
            <span>实时传输</span>
            {activeTaskIds.length ? <StatusPill tone="busy" label={`${activeTaskIds.length} 个运行中`} /> : <StatusPill tone="idle" label="空闲" />}
          </div>
          {liveProgress ? (
            <div className="live-body">
              <ProgressRing value={liveProgress.indeterminate ? Math.min(95, 8 + (liveProgress.planDirs || 0) * 3) : liveProgress.filePercent} tone="busy" size={110} stroke={9}>
                <strong>{liveProgress.indeterminate ? (liveProgress.planDirs || 0) : `${liveProgress.filePercent}%`}</strong>
                <small>{phaseText[liveProgress.phase]}</small>
              </ProgressRing>
              <div className="live-facts">
                {liveProgress.indeterminate ? (
                  <>
                    <div><span>已扫描目录</span><strong>{liveProgress.planDirs || 0}</strong></div>
                    <div><span>已发现文件</span><strong>{liveProgress.planFiles || 0}</strong></div>
                  </>
                ) : (
                  <>
                    <div><span>速度</span><strong>{formatSpeed(liveProgress.bytesPerSecond)}</strong></div>
                    <div><span>已处理</span><strong>{formatBytes(liveProgress.uploadedBytes || liveProgress.downloadedBytes)}</strong></div>
                    <div><span>总大小</span><strong>{formatBytes(liveProgress.totalBytes)}</strong></div>
                    {liveProgress.partCount ? <div><span>分片</span><strong>{liveProgress.partIndex}/{liveProgress.partCount}</strong></div> : null}
                  </>
                )}
              </div>
              <Button variant="secondary" compact icon={<Pause size={14} />} onClick={() => void pauseAllTasks()}>暂停全部</Button>
            </div>
          ) : runningTasks.length ? (
            <div className="rail-list">
              {runningTasks.slice(0, 3).map((task) => (
                <button type="button" className="rail-task" key={task.id} onClick={() => setActiveView("tasks")}>
                  <span className="rail-task-head">
                    <strong title={task.title}>{task.title}</strong>
                    <em>{task.progress}%</em>
                  </span>
                  <ProgressBar value={task.progress} tone={taskTone[task.status]} height={4} />
                  <small>{taskLabel[task.status]}</small>
                </button>
              ))}
            </div>
          ) : (
            <p className="rail-empty">当前没有进行中的传输。拖入本地文件即可开始上传，加入转存列表可以跨网盘搬运。</p>
          )}
        </div>

        <div className="rail-card">
          <div className="rail-card-head">
            <span>当前账号</span>
            {activeAccount && (
              <IconButton
                label="重新读取这个账号的容量与会员等级"
                className="rail-head-action"
                onClick={() => void refreshAccountInfos([activeAccount])}
              >
                <RefreshCw className={storageLoading ? "spin" : ""} size={13} />
              </IconButton>
            )}
          </div>
          {activeAccount ? (
            <div className="rail-account">
              <span className="rail-account-head">
                <ProviderLogo provider={loginMeta} size={30} />
                <span className="rail-account-copy">
                  <strong>{activeAccount.displayName}</strong>
                  {/* 网盘名 + 会员等级并排。等级是接口原样给的：读不到就明说读不到，
                      绝不默认成"普通用户"；没有这个接口的网盘（移动云盘）走「不可查」文案。 */}
                  <span className="rail-account-meta">
                    <small>{loginMeta.name}</small>
                    <MembershipBadge
                      membership={activeMembership}
                      supported={providerCan(activeAccount.providerId, "membership")}
                      error={activeStorageError}
                    />
                  </span>
                </span>
                <StatusPill tone={activeAccount.status === "connected" ? "ok" : "warn"} label={activeAccount.status === "connected" ? "已连接" : "需重登"} />
              </span>
              {/* 这个账号所在网盘的容量。取的是文件列表用的那个盘（阿里=资源库），
                  所以数字和左边看到的文件是同一个盘。 */}
              <StorageBar
                label="本盘容量"
                summary={storageSummaryOf(activeStorage)}
                loading={storageLoading}
                error={activeStorageError}
              />
              <div className="rail-caps">
                {(["upload", "share", "shareRecords", "copy"] as const).map((capability) => {
                  const labels = { upload: "上传", share: "创建分享", shareRecords: "分享记录", copy: "复制" } as const;
                  const on = providerCan(activeAccount.providerId, capability);
                  return (
                    <span className={`rail-cap ${on ? "is-on" : "is-off"}`} key={capability}>
                      {on ? <Check size={12} /> : <X size={12} />}
                      {labels[capability]}
                    </span>
                  );
                })}
              </div>
              {loginMeta.limitation && (
                <p className="rail-limit"><Info size={13} />{loginMeta.limitation}</p>
              )}
            </div>
          ) : (
            <p className="rail-empty">还没有选择账号。到账号池连接一个网盘后，这里会显示它的能力清单。</p>
          )}
        </div>

        <div className="rail-card">
          <div className="rail-card-head"><span>本次会话</span></div>
          <div className="rail-stats">
            <div><strong>{state.tasks.length}</strong><span>任务</span></div>
            <div><strong>{state.tasks.filter((task) => task.status === "succeeded").length}</strong><span>已完成</span></div>
            <div><strong className={problemTasks.length ? "is-warn" : ""}>{problemTasks.length}</strong><span>需处理</span></div>
            <div><strong>{succeededShares.length}</strong><span>分享链接</span></div>
          </div>
        </div>

        <div className="rail-card">
          <div className="rail-card-head">
            <span>需要留意</span>
            {lowPriorityNotices.length ? <StatusPill tone="warn" label={`${lowPriorityNotices.length} 条`} /> : null}
          </div>
          {lowPriorityNotices.length ? (
            <div className="rail-list">
              {lowPriorityNotices.slice(0, 4).map((notice) => (
                <div className="rail-problem" key={notice.id}>
                  <strong>{notice.title}</strong>
                  {notice.why && <p>{notice.why}</p>}
                </div>
              ))}
            </div>
          ) : (
            <p className="rail-empty">目前没有失败或警告。出现问题时会在这里留下原因，方便回头再看一次。</p>
          )}
        </div>

        <div className="rail-card rail-safety">
          <ShieldCheck size={16} />
          <div>
            <strong>凭据只留在本机</strong>
            <p>账号会话用 Windows DPAPI（当前用户）加密保存，只在本机解密，不写入日志，也不随导出内容外泄。</p>
          </div>
        </div>
      </aside>

      <NoticeStack notices={notices} onDismiss={dismissNotice} />

      <Modal
        open={folderDialogOpen}
        eyebrow="文件管理"
        title="新建文件夹"
        description={`将在${provider.name}的「${currentPath === "/" ? "首页" : currentPath}」下创建，并在云端刷新确认。`}
        onClose={() => setFolderDialogOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setFolderDialogOpen(false)}>取消</Button>
            <Button variant="primary" icon={<FolderPlus size={15} />} onClick={submitFolderDialog}>创建并同步</Button>
          </>
        }
      >
        <div className="field-group">
          <label className="field">
            <span>文件夹名称</span>
            <input
              autoFocus
              value={folderName}
              placeholder="请输入文件夹名称"
              maxLength={120}
              onChange={(event) => setFolderName(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") submitFolderDialog(); }}
            />
          </label>
          <p className="field-hint">名称里不能包含路径分隔符；同名目录已存在时网盘会拒绝并给出原因。</p>
        </div>
      </Modal>

      <Modal
        open={Boolean(renameTarget)}
        eyebrow="文件管理"
        title="重命名"
        description={`新名称会直接同步到${provider.name}，失败时会保留原名并说明原因。`}
        onClose={() => setRenameTarget(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>取消</Button>
            <Button variant="primary" icon={<Check size={15} />} onClick={submitRename}>保存并同步</Button>
          </>
        }
      >
        <div className="field-group">
          <label className="field">
            <span>新名称</span>
            <input
              autoFocus
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") submitRename(); }}
            />
          </label>
        </div>
      </Modal>

      <Modal
        open={loginOpen}
        eyebrow="账号连接"
        title={`连接${provider.name}`}
        width={540}
        onClose={() => { setLoginStarted(false); setLoginOpen(false); setLoginQr(""); setYun139Credential(""); }}
        description={loginMeta.loginHint}
        footer={
          loginMeta.loginMode === "credential" ? (
            <>
              <Button variant="ghost" onClick={() => { setLoginStarted(false); setLoginOpen(false); }}>取消</Button>
              <Button
                variant="primary"
                icon={busy ? <LoaderCircle className="spin" size={15} /> : <LogIn size={15} />}
                disabled={busy || !yun139Credential.trim()}
                onClick={() => void submitYun139Credential()}
              >
                {busy ? "连接中…" : "连接"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => { setLoginStarted(false); setLoginOpen(false); }}>取消</Button>
              <Button variant="secondary" icon={<Check size={15} />} disabled={busy || !loginStarted} onClick={() => void captureAccount()}>
                手动采集（备用）
              </Button>
              <Button variant="primary" icon={busy ? <LoaderCircle className="spin" size={15} /> : <LogIn size={15} />} disabled={busy} onClick={() => void connectLogin()}>
                {loginStarted ? (loginMeta.loginMode === "page" ? "重新打开登录页" : "重新打开二维码") : (loginMeta.loginMode === "page" ? "打开登录页" : "打开二维码")}
              </Button>
            </>
          )
        }
      >
        <div className="login-picker">
          {providerList.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`login-option ${item.id === providerId ? "is-active" : ""}`}
              onClick={() => { setProvider(item.id); setLoginStarted(false); }}
            >
              <ProviderLogo provider={item} size={30} />
              <span className="login-option-copy">
                <strong>{item.name}</strong>
                <small>{item.loginMode === "qr" ? "官方二维码" : item.loginMode === "page" ? "官方登录页" : "粘贴授权凭据"}</small>
              </span>
              {item.id === providerId && <Check size={15} />}
            </button>
          ))}
        </div>
        {loginStarted && loginQr && (
          <div className="login-qr">
            <img src={loginQr} alt="扫码登录二维码" />
            <p className="login-qr-hint">用手机 App 扫描上方二维码并确认登录</p>
          </div>
        )}
        {providerId === "yun139" && (
          <div className="login-credential">
            <ol className="login-credential-steps">
              <li>在浏览器打开 <code>yun.139.com</code> 并登录（哪个都行，扫码 / 短信过完一次就够）。</li>
              <li>按 <kbd>F12</kbd> 打开开发者工具 → <strong>应用</strong>（Application）→ 左侧 <strong>Cookie</strong> → <code>https://yun.139.com</code>。</li>
              <li>找到名为 <code>authorization</code> 的那一行，双击复制它的<strong>值</strong>（<code>Basic ...</code> 开头）。图省事也可以直接复制<strong>整条 Cookie 字符串</strong>。</li>
              <li>粘贴到下方输入框，点右下角「连接」。</li>
            </ol>
            <textarea
              className="login-credential-input"
              placeholder="在此粘贴 authorization 的值（Basic ...）或整条 Cookie…"
              value={yun139Credential}
              disabled={busy}
              spellCheck={false}
              rows={4}
              onChange={(event) => setYun139Credential(event.target.value)}
            />
            <p className="login-credential-hint">凭据只保存在本机，程序会在有效期剩余不足 15 天时用官方接口自动续期，之后长期免登录。若提示「鉴权失败」，说明这条凭据已过期，回浏览器重新复制一次即可。</p>
          </div>
        )}
        <div className={`login-status ${loginStarted ? "is-started" : ""}`}>
          <span className="login-status-dot" />
          <span>
            {loginMeta.loginMode === "credential"
              ? (busy ? "正在校验凭据并读取云盘…" : "把授权凭据粘贴到上方，点「连接」即可完成登录")
              : loginStarted
                ? (loginMeta.loginMode === "page" ? "官方登录页已打开，登录成功后会自动保存账号" : "二维码已打开，扫码确认后会自动保存账号")
                : (loginMeta.loginMode === "page" ? "点右下角按钮打开官方登录页，可用扫码或短信验证码" : "点右下角按钮打开官方二维码")}
          </span>
        </div>
        {loginMeta.limitation && (
          <div className="note">
            <Info size={15} />
            <span>{loginMeta.limitation}</span>
          </div>
        )}
      </Modal>

      {resumeTask && (
        <Modal
          open
          eyebrow="上次的任务"
          title="检测到未完成的任务"
          width={520}
          tone="warn"
          onClose={() => setResumeTask(null)}
          description="上次运行被中断的任务还留着进度。继续执行只会处理剩余项目：转存不会重新下载已完成的文件，上传也不会重传已成功的文件。"
          footer={
            <>
              <Button variant="ghost" onClick={() => void discardInterruptedTask(resumeTask)}>暂不继续</Button>
              <Button variant="primary" icon={<Play size={15} />} disabled={Boolean(activeTaskIds.length)} onClick={() => void continueInterruptedTask(resumeTask)}>
                继续执行
              </Button>
            </>
          }
        >
          <div className="resume-grid">
            <div><span>任务</span><strong>{resumeTask.title}</strong></div>
            <div><span>来源</span><strong title={resumeTask.source}>{resumeTask.source || "—"}</strong></div>
            <div><span>已完成</span><strong>{planProgress(resumeTask.plan || []).done} / {(resumeTask.plan || []).length} 个文件</strong></div>
            <div><span>待处理</span><strong>{(resumeTask.plan || []).filter(planFilePending).length} 个文件</strong></div>
          </div>
          <div className="note">
            <ShieldCheck size={15} />
            <span>进度保存在本机。「暂不继续」会把任务标记为已取消，之后也可以从任务中心手动继续。</span>
          </div>
        </Modal>
      )}

      <Modal
        open={helpOpen}
        eyebrow="使用说明"
        title="怎么用，以及键盘能做什么"
        width={560}
        onClose={() => setHelpOpen(false)}
        footer={<Button variant="secondary" onClick={() => setHelpOpen(false)}>知道了</Button>}
      >
        <div className="help-grid">
          {[
            { keys: "Ctrl + A", label: "全选当前目录" },
            { keys: "Delete", label: "删除选中项（会二次确认）" },
            { keys: "Backspace", label: "返回上一级目录" },
            { keys: "Ctrl + R", label: "刷新当前目录" },
            { keys: "/", label: "聚焦到筛选框" },
            { keys: "Esc", label: "取消选择、关闭菜单" },
          ].map((item) => (
            <div className="help-item" key={item.keys}>
              <kbd>{item.keys}</kbd>
              <span>{item.label}</span>
            </div>
          ))}
        </div>
        <div className="help-block">
          <strong>数据是怎么走的</strong>
          <p>上传和转存都由本机完成：跨网盘转存会先把源文件下载到本机临时目录，再上传到每个目标，完成后立刻删除临时文件。四家网盘的表单都要求上传前拿到完整文件哈希，所以做不到"完全不落盘"的纯流式转发。</p>
        </div>
        <div className="help-block">
          <strong>为什么有的功能在某些网盘上没有</strong>
          <p>界面只渲染该网盘真实开放的能力。四家网盘都能创建分享与读取官方分享记录；各家仍有差异的地方（例如中国移动云盘的有效期只有 永久 / 1 天 / 7 天，提取码由服务端生成）会写在对应账号的说明里，而不是等你点了才报错。</p>
        </div>
        <div className="help-block">
          <strong>出错了看哪里</strong>
          <p>右下角的提示卡片上点「为什么会这样」，会展开这条错误的原因和下一步处理办法；右侧「需要留意」里也会留下最近的问题，方便回头再读。</p>
        </div>
      </Modal>
    </div>
  );
}

export default App;
