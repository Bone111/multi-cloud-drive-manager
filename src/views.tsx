import { useMemo, useState } from "react";
import {
  AlertTriangle, ArrowLeft, ArrowRight, Check, CheckCircle2, ChevronRight, Download, File as FileIcon,
  FileArchive, FileText, Folder, FolderOpen, HardDrive, Info, Link2, ListChecks, LoaderCircle, LogIn, Pause, Play,
  Plus, RefreshCw, Send, Share2, ShieldCheck, Trash2, Upload, X,
} from "lucide-react";
import type {
  Account, AppState, ProviderId, RemoteItem, ShareHealthResult, ShareRecord, ShareResult, Task, TaskPlanFile, TaskStatus,
} from "../electron/types";
import { formatShareLine } from "./taskEngine";
import { canCancelShareRecord, expiredShareTargets } from "./shareRecords";
import { planFilePending, planFileState, planProgress } from "./taskPlan";
import { formatBytes, formatDate, formatDateTime, formatRelative, formatSpeed, taskLabel, taskTone } from "./format";
import { SHARE_DAY_CHOICES, providerFor, providerList, providerSupportsShareDays, shareDaysFromValue } from "./providerMeta";
import { diagnose } from "./diagnostics";
import {
  Button, CopyButton, Dot, EmptyState, IconButton, Metric, ProgressBar, ProviderLogo,
  Segmented, StatusPill, type Tone,
} from "./ui";

export type ViewId = "files" | "shares" | "transfers" | "myShares" | "tasks" | "accounts" | "xgj";

/** 主进程上报的实时进度，只在渲染层存在，不落盘。 */
export type LiveProgress = {
  taskId: string;
  planFileId: string;
  phase: "planning" | "preparing" | "hashing" | "uploading" | "committing" | "downloading";
  filePercent: number;
  uploadedBytes: number;
  downloadedBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  targetAccountId: string;
  partIndex?: number;
  partCount?: number;
  /** 解析目录阶段：扫描进度是未知总量的，用目录/文件计数给出反馈。 */
  indeterminate?: boolean;
  planDirs?: number;
  planFiles?: number;
};

const PHASE_LABEL: Record<LiveProgress["phase"], string> = {
  planning: "解析目录结构",
  preparing: "准备中",
  hashing: "本机校验",
  uploading: "上传到目标网盘",
  committing: "云端提交中",
  downloading: "下载源文件",
};

/* ================================================================ 首次引导 */

/**
 * 网盘未连接时显示什么。
 *
 * **只展示当前选中的那一家**：用户在顶栏切到阿里，这里就只出现阿里的连接入口；
 * 切到夸克就只出现夸克。原来把"所有没连上的网盘"一次性摊开（切到阿里却同时
 * 看到阿里 + 夸克两张卡），用户会以为要连着建两个。
 *
 * 调用方通过 `missing` 传入选中的 provider id；传空时退化成四家全列，纯粹是
 * 防御性兜底，正常路径不会走到。
 */
export function ConnectPanel({
  onConnect, title, description, missing,
}: {
  onConnect: (providerId: ProviderId) => void;
  title?: string;
  description?: string;
  missing?: ProviderId[];
}) {
  const targets = providerList.filter((provider) => !missing || missing.includes(provider.id));
  const list = targets.length ? targets : providerList;
  return (
    <div className="connect-panel">
      <div className="connect-intro">
        <span className="connect-badge"><ShieldCheck size={15} />本地加密存储</span>
        <h2>{title || "先连接一个网盘账号"}</h2>
        <p>
          {description ||
            "云桥本身不保存你的账号密码：百度 / 阿里 / 夸克在官方登录窗口里扫码一次，中国移动云盘粘贴一次授权凭据。凭据使用 Windows DPAPI 加密后留在本机，不会上传到任何服务器。"}
        </p>
      </div>
      <div className="connect-grid">
        {list.map((provider) => (
          <button type="button" className="connect-card" key={provider.id} onClick={() => onConnect(provider.id)}>
            <ProviderLogo provider={provider} size={38} />
            <span className="connect-card-name">{provider.name}</span>
            <span className="connect-card-hint">
              {provider.loginMode === "qr" ? "扫码登录" : provider.loginMode === "page" ? "官方登录页" : "粘贴授权凭据"}
            </span>
            <span className="connect-card-actions">
              连接<ArrowRight size={13} />
            </span>
          </button>
        ))}
      </div>
      <div className="connect-foot">
        <Info size={15} />
        <span>
          {list.length === 1
            ? `要连接其它网盘，先点上方的网盘名称切换，这里会跟着换成对应入口。连接成功后可以浏览云端目录、上传本地文件、跨网盘转存。`
            : "连接成功后可直接浏览云端目录、上传本地文件、跨网盘转存；分享能力按各家开放情况决定。"}
        </span>
      </div>
    </div>
  );
}

/* ================================================================ 文件表格 */

export function FileTable({
  files, selected, busy, loading, canShare, onToggle, onToggleAll, onOpen, onMenu, onTransfer, onShare, onRename, onDelete,
}: {
  files: RemoteItem[];
  selected: string[];
  busy: boolean;
  loading: boolean;
  canShare: boolean;
  onToggle: (id: string) => void;
  onToggleAll: (checked: boolean) => void;
  onOpen: (file: RemoteItem) => void;
  onMenu: (event: React.MouseEvent, file?: RemoteItem) => void;
  onTransfer: (id: string) => void;
  onShare: (id: string) => void;
  onRename: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const allChecked = files.length > 0 && selected.length === files.length;
  const someChecked = selected.length > 0 && !allChecked;

  if (loading && !files.length) return <SkeletonTable />;

  return (
    <div className="table-card">
      <table className="file-table">
        <colgroup>
          <col style={{ width: 44 }} />
          <col />
          <col style={{ width: 104 }} />
          <col style={{ width: 132 }} />
          <col style={{ width: canShare ? 196 : 168 }} />
        </colgroup>
        <thead>
          <tr>
            <th className="cell-check">
              <input
                type="checkbox"
                aria-label="全选当前目录"
                checked={allChecked}
                ref={(node) => { if (node) node.indeterminate = someChecked; }}
                onChange={(event) => onToggleAll(event.target.checked)}
              />
            </th>
            <th>文件名</th>
            <th className="cell-num">大小</th>
            <th>修改时间</th>
            <th className="cell-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {files.map((file) => {
            const isSelected = selected.includes(file.id);
            return (
              <tr
                key={file.id}
                className={isSelected ? "is-selected" : ""}
                onContextMenu={(event) => onMenu(event, file)}
                onDoubleClick={() => onOpen(file)}
              >
                <td className="cell-check">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${file.name}`}
                    disabled={busy}
                    checked={isSelected}
                    onChange={() => onToggle(file.id)}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className={`name-cell ${file.type === "folder" ? "is-folder" : ""}`}
                    title={file.type === "folder" ? `打开文件夹 ${file.name}` : file.name}
                    onClick={() => onOpen(file)}
                  >
                    {fileIcon(file)}
                    <span className="name-text">{file.name}</span>
                    {file.type === "folder" && <ChevronRight className="name-arrow" size={14} />}
                  </button>
                </td>
                <td className="cell-num muted">{file.type === "folder" ? "—" : formatBytes(file.size)}</td>
                <td className="muted">{formatDateTime(file.modifiedAt)}</td>
                <td className="cell-actions">
                  <div className="row-actions">
                    <Button variant="ghost" compact disabled={busy} onClick={() => onTransfer(file.id)} icon={<Send size={13} />}>转存</Button>
                    {canShare && <Button variant="ghost" compact disabled={busy} onClick={() => onShare(file.id)} icon={<Share2 size={13} />}>分享</Button>}
                    <Button variant="ghost" compact disabled={busy} onClick={() => onRename(file.id)} icon={<Pencil14 />}>重命名</Button>
                    <Button variant="ghost" compact disabled={busy} className="is-danger" onClick={() => onDelete(file.id)} icon={<Trash2 size={13} />} aria-label={`删除 ${file.name}`}>删除</Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const Pencil14 = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
  </svg>
);

function fileIcon(file: RemoteItem) {
  if (file.type === "folder") return <Folder className="icon-folder" size={18} />;
  const lower = file.name.toLowerCase();
  if (/\.(zip|rar|7z|tar|gz)$/.test(lower)) return <FileArchive className="icon-archive" size={17} />;
  if (/\.(pdf|doc|docx|txt|md|xls|xlsx|ppt|pptx)$/.test(lower)) return <FileText className="icon-doc" size={17} />;
  return <FileIcon className="icon-file" size={17} />;
}

function SkeletonTable() {
  return (
    <div className="table-card">
      <div className="skeleton-list" aria-hidden>
        {Array.from({ length: 7 }, (_, index) => (
          <div className="skeleton-row" key={index} style={{ animationDelay: `${index * 55}ms` }}>
            <span className="skeleton-box" style={{ width: 16, height: 16 }} />
            <span className="skeleton-box" style={{ flex: 1, maxWidth: `${34 + ((index * 13) % 44)}%` }} />
            <span className="skeleton-box" style={{ width: 58 }} />
            <span className="skeleton-box" style={{ width: 84 }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ================================================================ 批量转存 */

export function TransferView({
  files, accounts, candidates, selectedTargetIds, setSelectedTargetIds, startTransfer, removeFile, clearFiles, setActiveView,
}: {
  files: RemoteItem[];
  accounts: Account[];
  candidates: Account[];
  selectedTargetIds: string[];
  setSelectedTargetIds: (ids: string[]) => void;
  startTransfer: () => Promise<void>;
  removeFile: (fileId: string) => Promise<void>;
  clearFiles: () => Promise<void>;
  setActiveView: (view: ViewId) => void;
}) {
  const toggleTarget = (accountId: string) =>
    setSelectedTargetIds(selectedTargetIds.includes(accountId) ? selectedTargetIds.filter((id) => id !== accountId) : [...selectedTargetIds, accountId]);
  const totalBytes = files.reduce((sum, file) => sum + (file.size || 0), 0);
  const folders = files.filter((file) => file.type === "folder").length;

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <span className="eyebrow">跨网盘搬运</span>
          <h1>批量转存</h1>
          <p>文件先下载到本机临时目录，再依次上传到每个目标网盘；文件夹会保留原有目录结构。</p>
        </div>
        <div className="view-head-actions">
          <Button variant="ghost" icon={<ArrowLeft size={15} />} onClick={() => setActiveView("files")}>返回文件管理</Button>
          <Button
            variant="primary"
            icon={<Send size={15} />}
            disabled={!files.length || !selectedTargetIds.length}
            onClick={() => void startTransfer()}
          >
            开始转存
          </Button>
        </div>
      </header>

      <div className="transfer-layout">
        <div className="panel">
          <div className="panel-head">
            <div>
              <strong>待转存内容</strong>
              <span>{files.length} 项{folders ? ` · 含 ${folders} 个文件夹` : ""}{totalBytes ? ` · ${formatBytes(totalBytes)}` : ""}</span>
            </div>
            <Button variant="ghost" compact disabled={!files.length} onClick={() => void clearFiles()}>清空</Button>
          </div>
          <div className="stack-list">
            {files.map((file) => {
              const source = accounts.find((account) => account.id === file.accountId);
              const meta = source ? providerFor(source.providerId) : null;
              return (
                <div className="stack-row" key={file.id}>
                  {meta ? <ProviderLogo provider={meta} size={26} /> : <span className="stack-row-fallback">源</span>}
                  <div className="stack-row-main">
                    <strong>{file.name}</strong>
                    <small>{meta?.name || "来源账号已移除"} · {file.providerMeta?.path || "/"}</small>
                  </div>
                  <IconButton label={`从列表移除 ${file.name}`} onClick={() => void removeFile(file.id)}><X size={14} /></IconButton>
                </div>
              );
            })}
            {!files.length && (
              <EmptyState
                icon={<Send size={26} />}
                title="转存列表还是空的"
                description="先在文件管理里勾选内容，加入转存列表，再回到这里选目标网盘。"
                steps={["打开文件管理", "勾选文件或文件夹", "点「加入转存」"]}
                action={<Button variant="secondary" onClick={() => setActiveView("files")} icon={<HardDrive size={15} />}>去文件管理选文件</Button>}
              />
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head">
            <div>
              <strong>目标网盘</strong>
              <span>{candidates.length} 个可用账号 · 可多选</span>
            </div>
            <Button
              variant="ghost"
              compact
              disabled={!candidates.length}
              onClick={() => setSelectedTargetIds(selectedTargetIds.length === candidates.length ? [] : candidates.map((account) => account.id))}
            >
              {selectedTargetIds.length === candidates.length && candidates.length ? "取消全选" : "全选"}
            </Button>
          </div>
          <div className="target-list">
            {candidates.map((account) => {
              const meta = providerFor(account.providerId);
              const isSelected = selectedTargetIds.includes(account.id);
              return (
                <label className={`target-card ${isSelected ? "is-selected" : ""}`} key={account.id}>
                  <input type="checkbox" checked={isSelected} onChange={() => toggleTarget(account.id)} />
                  <ProviderLogo provider={meta} size={30} />
                  <span className="target-copy">
                    <strong>{meta.name}</strong>
                    <small>{account.displayName}</small>
                  </span>
                  <span className="target-check"><Check size={14} /></span>
                </label>
              );
            })}
            {!candidates.length && (
              <EmptyState
                compact
                icon={<LogIn size={24} />}
                title="没有可用的目标账号"
                description="转存的目标必须和来源不是同一个账号，先去账号池再加一个别的网盘。"
                action={<Button variant="secondary" onClick={() => setActiveView("accounts")} icon={<Plus size={15} />}>去账号池</Button>}
              />
            )}
          </div>
          <div className="note">
            <Info size={15} />
            <span>目标网盘上已存在同名文件时会直接失败并保留原因，不会静默覆盖你的文件。</span>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ================================================================ 批量分享 */

export function ShareView({
  state, setActiveView, startBatchShare, copyResults, removeShareQueueItem, removeShareResult, clearShareResults, setNotice,
  shareDays, setShareDays, shareMode, setShareMode, sharePassword, setSharePassword,
}: {
  state: AppState;
  setActiveView: (view: ViewId) => void;
  startBatchShare: () => void;
  copyResults: () => void;
  removeShareQueueItem: (fileId: string) => Promise<void>;
  removeShareResult: (resultId: string) => Promise<void>;
  clearShareResults: () => Promise<void>;
  setNotice: (message: string, options?: { kind?: "success" | "info" | "warn" | "error" }) => void;
  shareDays: string;
  setShareDays: (value: string) => void;
  shareMode: string;
  setShareMode: (value: string) => void;
  sharePassword: string;
  setSharePassword: (value: string) => void;
}) {
  const succeeded = state.shareResults.filter((result) => result.status === "succeeded" && result.url);
  const failed = state.shareResults.filter((result) => result.status !== "succeeded" || !result.url);

  /** 队列里来自"不支持创建分享"的网盘的项目，必须在点按钮前就说清楚（四家都已接入，目前不会命中）。 */
  const unsupported = useMemo(
    () => state.shareQueue.filter((file) => {
      const account = state.accounts.find((item) => item.id === file.accountId);
      return account ? !providerFor(account.providerId).capabilities.share : true;
    }),
    [state.shareQueue, state.accounts],
  );
  const unsupportedNames = [...new Set(unsupported.map((file) => {
    const account = state.accounts.find((item) => item.id === file.accountId);
    return account ? providerFor(account.providerId).name : "已移除账号";
  }))];

  /**
   * 队列里"不接受当前所选有效期"的项目。
   *
   * 四家的时长白名单并不相同：移动云盘官方只给 永久 / 1 天 / 7 天（没有 30 天）。
   * 用户先选了 30 天、之后又往队列里放了移动云盘的文件时，这些文件到了主进程只会被
   * 明确拒绝。与其让它们一条条失败，不如在点按钮前就说清楚会跳过几个、
   * 以及改选哪个时长能把它们包含进来。
   */
  const selectedDays = shareDaysFromValue(shareDays);
  const dayUnsupported = useMemo(
    () => state.shareQueue.filter((file) => {
      const account = state.accounts.find((item) => item.id === file.accountId);
      return account ? !providerSupportsShareDays(account.providerId, selectedDays) : false;
    }),
    [state.shareQueue, state.accounts, selectedDays],
  );
  const dayUnsupportedNames = [...new Set(dayUnsupported.map((file) => {
    const account = state.accounts.find((item) => item.id === file.accountId);
    return account ? providerFor(account.providerId).name : "已移除账号";
  }))];
  /** 能接受该时长的时长选项，用来告诉用户"改选这些就能包含它们"。 */
  const dayAlternatives = SHARE_DAY_CHOICES
    .filter((choice) => dayUnsupported.every((file) => {
      const account = state.accounts.find((item) => item.id === file.accountId);
      return account ? providerSupportsShareDays(account.providerId, choice.days) : true;
    }))
    .map((choice) => choice.label);

  /** 某个时长被当前队列里的哪些网盘拒绝 —— 直接写在选项上，省得用户先选了才知道。 */
  const providersRejectingDays = (days: number): string[] => [...new Set(state.shareQueue
    .map((file) => state.accounts.find((item) => item.id === file.accountId))
    .filter((account) => account && !providerSupportsShareDays(account.providerId, days))
    .map((account) => providerFor(account!.providerId).name))];

  const shareable = state.shareQueue.length - unsupported.length - dayUnsupported.length;

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <span className="eyebrow">官方链接</span>
          <h1>批量分享</h1>
          <p>一次设置好有效期与访问权限，按文件逐个调用各家网盘的官方分享接口。</p>
        </div>
        <div className="view-head-actions">
          <Button variant="ghost" icon={<Check size={15} />} disabled={!succeeded.length} onClick={copyResults}>
            复制全部结果
          </Button>
          <Button
            variant="primary"
            icon={<Share2 size={15} />}
            disabled={!shareable}
            onClick={() => void startBatchShare()}
          >
            生成分享链接{shareable ? `（${shareable}）` : ""}
          </Button>
        </div>
      </header>

      <div className="panel settings-panel">
        <div className="setting-row">
          <span className="setting-label">有效期</span>
          <Segmented
            name="分享有效期"
            value={shareDays}
            onChange={setShareDays}
            options={SHARE_DAY_CHOICES.map((choice) => {
              // 提示按"当前队列里谁不支持"实时算：移动云盘没有 30 天，队列里只要有它就如实标出来。
              const rejecting = providersRejectingDays(choice.days);
              return {
                value: choice.value,
                label: choice.label,
                hint: rejecting.length ? `${rejecting.join("、")}不支持该时长` : "当前队列里的网盘都支持",
              };
            })}
          />
        </div>
        <div className="setting-row">
          <span className="setting-label">访问权限</span>
          <Segmented
            name="访问权限"
            value={shareMode}
            onChange={setShareMode}
            options={[
              { value: "私密", label: "私密（需提取码）", hint: "云盘会要求提取码才能打开" },
              { value: "公开", label: "公开", hint: "任何人拿到链接都能打开" },
            ]}
          />
        </div>
        <div className="setting-row">
          <span className="setting-label">提取码</span>
          <div className="setting-input">
            <input
              value={sharePassword}
              maxLength={8}
              disabled={shareMode === "公开"}
              onChange={(event) => setSharePassword(event.target.value)}
              placeholder={shareMode === "公开" ? "公开分享不需要提取码" : "留空则由云盘随机生成"}
            />
            <Button variant="ghost" compact onClick={() => setSharePassword("")} disabled={shareMode === "公开" || !sharePassword}>清空</Button>
          </div>
        </div>
        <div className="settings-note">
          <ShieldCheck size={15} />
          <span>只展示网盘接口真实返回的链接与提取码，返回为空时不会伪造。</span>
        </div>
      </div>

      {unsupported.length > 0 && (
        <div className="alert alert-warn">
          <AlertTriangle size={17} />
          <div>
            <strong>{unsupportedNames.join("、")}不支持创建分享，队列里有 {unsupported.length} 个项目会被跳过</strong>
            <p>该网盘当前没有开放创建分享能力，这不是登录或网络问题。可以先分享其余 {shareable} 个文件，需要分享的内容建议放到支持分享的网盘上。</p>
          </div>
        </div>
      )}

      {dayUnsupported.length > 0 && (
        <div className="alert alert-warn">
          <AlertTriangle size={17} />
          <div>
            <strong>{dayUnsupportedNames.join("、")}没有“{SHARE_DAY_CHOICES.find((choice) => choice.days === selectedDays)?.label || "该时长"}”，队列里有 {dayUnsupported.length} 个项目会被跳过</strong>
            <p>
              这是网盘官方没有提供的时长，不是登录或网络问题，主进程也不会替你悄悄改成别的时长。
              {dayAlternatives.length > 0
                ? `把有效期改成 ${dayAlternatives.join(" / ")} 之一即可把它们一起分享（当前可分享 ${shareable} 个文件）。`
                : `当前队列里的网盘没有共同支持的时长，请分批分享（当前可分享 ${shareable} 个文件）。`}
            </p>
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-head">
          <div>
            <strong>待分享清单</strong>
            <span>{state.shareQueue.length} 个文件 · 来自 {new Set(state.shareQueue.map((file) => file.accountId)).size} 个账号</span>
          </div>
        </div>
        <div className="stack-list">
          {state.shareQueue.map((file) => {
            const account = state.accounts.find((item) => item.id === file.accountId);
            const meta = account ? providerFor(account.providerId) : null;
            return (
              <div className="stack-row" key={file.id}>
                {meta ? <ProviderLogo provider={meta} size={26} /> : <span className="stack-row-fallback">?</span>}
                <div className="stack-row-main">
                  <strong>{file.name}</strong>
                  <small>
                    {meta?.name || "账号已移除"}
                    {meta && !meta.capabilities.share && <em className="warn-tag">不支持分享</em>}
                    <span className="dim"> · {file.providerMeta?.path || "/"}</span>
                  </small>
                </div>
                <IconButton label={`从清单移除 ${file.name}`} onClick={() => void removeShareQueueItem(file.id)}><X size={14} /></IconButton>
              </div>
            );
          })}
          {!state.shareQueue.length && (
            <EmptyState
              icon={<Share2 size={26} />}
              title="分享清单是空的"
              description="在文件管理里勾选文件，加入分享列表后再统一设置有效期。"
              steps={["打开文件管理", "勾选要分享的文件", "点「加入分享」"]}
              action={<Button variant="secondary" onClick={() => setActiveView("files")} icon={<HardDrive size={15} />}>去文件管理选文件</Button>}
            />
          )}
        </div>
      </div>

      <div className="result-block">
        <div className="result-block-head">
          <div>
            <strong>分享结果</strong>
            <span>复制格式：链接丨提取码：xxxx</span>
          </div>
          <div className="result-block-actions">
            <StatusPill tone="ok" label={`${succeeded.length} 成功`} />
            {failed.length > 0 && <StatusPill tone="warn" label={`${failed.length} 未生成`} />}
            <Button variant="ghost" compact disabled={!state.shareResults.length} onClick={() => void clearShareResults()}>清除结果</Button>
          </div>
        </div>

        {!state.shareResults.length && <div className="blank-line">还没有生成过分享结果</div>}

        {succeeded.map((result) => (
          <article className="share-card is-ok" key={result.id}>
            <div className="share-card-main">
              <div className="share-card-title">
                <ProviderLogo provider={providerFor(result.providerId)} size={22} />
                <strong title={result.fileName}>{result.fileName}</strong>
                <StatusPill tone="ok" label={providerFor(result.providerId).name} />
              </div>
              <div className="share-link-line">
                <a
                  href={result.url}
                  title={result.url}
                  onClick={(event) => { event.preventDefault(); void window.cloudBridge?.openExternal(result.url!); }}
                >
                  {result.url}
                </a>
              </div>
            </div>
            <div className="share-card-side">
              <span className="setting-label">提取码</span>
              <strong className="code-value">{result.password || "云盘未返回"}</strong>
              <div className="share-card-buttons">
                <CopyButton value={result.url} label="复制链接" onCopied={() => setNotice("已复制官方分享链接", { kind: "success" })} />
                <CopyButton value={formatShareLine(result.url!, result.password)} label="复制完整信息" onCopied={() => setNotice("已复制链接与提取码", { kind: "success" })} />
                <Button variant="ghost" compact onClick={() => void removeShareResult(result.id)}>删除</Button>
              </div>
            </div>
          </article>
        ))}

        {failed.map((result) => (
          <FailedResultCard key={result.id} result={result} onRemove={() => void removeShareResult(result.id)} />
        ))}
      </div>
    </section>
  );
}

/** 失败的分享不会只丢一句"失败"：把可诊断的原因和处理建议一并摊开。 */
function FailedResultCard({ result, onRemove }: { result: ShareResult; onRemove: () => void }) {
  const diagnosis = diagnose(result.error || "云盘接口未返回官方分享链接");
  return (
    <article className="share-card is-failed">
      <div className="share-card-main">
        <div className="share-card-title">
          <ProviderLogo provider={providerFor(result.providerId)} size={22} />
          <strong title={result.fileName}>{result.fileName}</strong>
          <StatusPill tone="warn" label="未生成链接" />
        </div>
        <div className="diagnosis">
          <div className="diagnosis-row"><span>原因</span><p>{diagnosis.why || "云盘没有在响应里说明原因。"}</p></div>
          {diagnosis.fix && <div className="diagnosis-row"><span>处理</span><p>{diagnosis.fix}</p></div>}
          <div className="diagnosis-row is-raw"><span>原文</span><p>{result.error || "接口未返回官方分享链接"}</p></div>
        </div>
      </div>
      <div className="share-card-side">
        <Button variant="ghost" compact onClick={onRemove}>删除这条</Button>
      </div>
    </article>
  );
}

/* ================================================================ 我的分享 */

/**
 * "到期时间"列。取值口径见 electron/shareRecordFields.ts（按网盘分别取官方字段）：
 * 有明确到期时刻就显示日期；官方标明长期/永久有效就直说；接口没给就如实显示"—"，不猜。
 * 百度会把"长期"分享实体化成创建时间 +365 天，那种情况显示官方给的日期，用悬浮说明它是长期策略。
 */
/** 剩余天数：不足一天按 1 天算（今天到期仍显示"剩余 1 天"，不显示 0）。 */
function remainingDays(iso: string): number {
  const diff = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diff)) return 0;
  return Math.max(0, Math.ceil(diff / 86_400_000));
}

/**
 * 到期时间这一列。
 *
 * 用户看这一列真正想知道的是"还有多久"，所以**主文案给剩余天数**，绝对日期
 * 放进 title —— 只给 `2027/09/11` 得自己拿今天去减。剩余不足一天按 1 天算，
 * 已经过期的明说"已到期"，都不猜。
 * 百度会把"长期"分享实体化成创建时间 +365 天，那种情况照样算天数，用 title
 * 说明它是长期策略。
 */
function shareExpiryCell(record: ShareRecord): { text: string; tone: "ok" | "warn" | "idle"; title: string } {
  if (record.expiresAt) {
    const days = remainingDays(record.expiresAt);
    const dateText = formatDate(record.expiresAt);
    const title = record.expiresLongTerm
      ? `该分享在网盘里设置的是长期有效；官方接口给的到期时刻是 ${formatDateTime(record.expiresAt)}`
      : `到期时间 ${formatDateTime(record.expiresAt)}`;
    if (days <= 0) return { text: "已到期", tone: "idle", title };
    // 7 天内提醒一下，其余按普通状态显示。
    return { text: `剩余 ${days} 天`, tone: days <= 7 ? "warn" : "ok", title: `${title}（${dateText}）` };
  }
  if (record.expiresKind === "permanent") return { text: "永久有效", tone: "ok", title: "官方接口标明该分享长期有效" };
  return { text: "—", tone: "idle", title: "该网盘接口没有返回有效期字段" };
}

export function MySharesView({
  records, loading, progress, refresh, cancel, cancelExpired, bulkRunning, setNotice,
  healthByKey, healthRunning, checkHealth, checkAllHealth,
}: {
  records: ShareRecord[];
  loading: boolean;
  progress: string;
  refresh: () => Promise<void>;
  cancel: (record: ShareRecord) => Promise<void>;
  /** 一键取消**所有已失效**的分享（覆盖四家网盘），确认与分组都在 App 里。 */
  cancelExpired: () => Promise<void>;
  /** 一键取消进行中。与 `loading`（读取官方记录）分开：两者文案不同，按钮也不该互相变灰。 */
  bulkRunning: boolean;
  setNotice: (message: string, options?: { kind?: "success" | "info" | "warn" | "error" }) => void;
  /** 分享链接健康度：accountId:shareId 的探测结果。与 `ShareRecord.status` 互补的现场探测。 */
  healthByKey: Record<string, ShareHealthResult>;
  /** 批量健康度检查进行中。 */
  healthRunning: boolean;
  /** 检测单条分享链接。 */
  checkHealth: (record: ShareRecord) => Promise<void>;
  /** 批量检测所有可检测的链接。 */
  checkAllHealth: () => Promise<void>;
}) {
  const healthTone: Record<ShareHealthResult["verdict"], { label: string; tone: Tone }> = {
    alive: { label: "可访问", tone: "ok" },
    degraded: { label: "内容异常", tone: "warn" },
    dead: { label: "已失效", tone: "danger" },
    unknown: { label: "未知", tone: "warn" },
  };
  const healthCount = records.filter((record) => {
    const health = healthByKey[`${record.accountId}:${record.id}`];
    return Boolean(health) && !(health.verdict === "unknown" && health.reason === "正在检测…");
  }).length;
  const statusText: Record<ShareRecord["status"], { label: string; tone: Tone }> = {
    active: { label: "分享中", tone: "ok" },
    expired: { label: "已过期", tone: "idle" },
    canceled: { label: "已取消", tone: "idle" },
    unknown: { label: "状态未知", tone: "warn" },
  };
  const supported = providerList.filter((provider) => provider.capabilities.shareRecords);
  const activeCount = records.filter((record) => record.status === "active").length;
  // 一键清理的对象数量：只数已失效的（分享中的链接可能还在被人用，不该被顺手清掉）。
  // 数量为 0 时按钮直接禁用 —— 不让用户点了才知道"没有可清理的"。
  const expiredCount = expiredShareTargets(records).length;

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <span className="eyebrow">官方记录</span>
          <h1>我的分享</h1>
          <p>{progress || "直接读取每个已登录网盘的官方分享记录，取消操作会同步到云端。"}</p>
        </div>
        <div className="view-head-actions">
          {/* 一键清掉所有"已过期"的记录（四家网盘一起），按账号归组后交给主进程批量取消。
              标题里带上条数，取消进行中换成进度文案，避免用户重复点。 */}
          <Button
            variant="secondary"
            className="is-danger"
            icon={bulkRunning ? <LoaderCircle className="spin" size={15} /> : <Trash2 size={15} />}
            disabled={loading || bulkRunning || !expiredCount}
            onClick={() => void cancelExpired()}
          >
            {bulkRunning ? "正在取消…" : `一键取消失效分享${expiredCount ? `（${expiredCount}）` : ""}`}
          </Button>
          <Button variant="secondary" icon={<RefreshCw className={loading ? "spin" : ""} size={15} />} disabled={loading || bulkRunning} onClick={() => void refresh()}>
            {loading ? "读取中" : "刷新官方记录"}
          </Button>
          {/* 批量健康度检查：只检测支持该能力的记录；"未知"不等于有问题（可能就是没检测）。 */}
          <Button variant="secondary" icon={healthRunning ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />} disabled={loading || bulkRunning || healthRunning} onClick={() => void checkAllHealth()}>
            {healthRunning ? "检测中…" : healthCount ? `健康度检查（${healthCount}）` : "健康度检查"}
          </Button>
        </div>
      </header>

      <div className="metric-row">
        <Metric label="条官方分享" value={records.length} tone="brand" icon={<Link2 size={15} />} />
        <Metric label="分享中" value={activeCount} tone="ok" icon={<CheckCircle2 size={15} />} />
        <Metric label="已失效" value={records.length - activeCount} tone="idle" icon={<X size={15} />} />
      </div>

      <div className="panel">
        {records.length ? (
          <div className="table-card is-flush">
            <table className="record-table">
              {/* 三个约束同时成立才行：
                  1. `col` 只认 `width`，写 `minWidth` 等于没写（上一版栽在这里，
                     列宽被浏览器平均分配，链接和时间各挤成两行）；
                  2. 一律用百分比 —— 表格是 `table-layout: fixed; width: 100%`，
                     百分比保证 9 列永远正好填满内容区，窄窗口也不会冒出横向滚动条
                     （写死 px 的话总宽一超过内容区，底部就多一条要拖的滚动条，
                     用户反馈"有拖动很违和"）；
                  3. ⚠️ 百分比要**按各列的绝对需求**分，不能想当然。td 上有 overflow:hidden，
                     列分窄了内容不是换行而是被**裁掉**（「检测」按钮曾只剩半个字，
                     「浏览」表头曾被挤成 8px 可用宽）。需求取 `max(td 内容, th 表头) + 左右 padding`，
                     1424 窗口（内容区 848px）实测：
                       文件 96+20（有 line-clamp:2，弹性）／网盘 37+20／链接 116+20（URL 会折行，弹性）
                       ／浏览 23+20（表头"浏览"）／分享时间 68+20（nowrap，"09/11 17:41"）／到期时间 67+20
                       ／状态 48+20／健康 62+20（盾牌图标 + "检测"）／操作 130+18（两个按钮并排）
                     下面这组数字让每个刚性列都留 ~2px 余量，且总和正好 100%。 */}
              <colgroup>
                <col style={{ width: "13.1%" }} />
                <col style={{ width: "7%" }} />
                <col style={{ width: "15%" }} />
                <col style={{ width: "5.3%" }} />
                <col style={{ width: "10.6%" }} />
                <col style={{ width: "10.5%" }} />
                <col style={{ width: "8.2%" }} />
                <col style={{ width: "10%" }} />
                <col style={{ width: "20.3%" }} />
              </colgroup>
              <thead>
                <tr>
                  <th>文件</th>
                  <th>网盘</th>
                  <th>官方链接与提取码</th>
                  <th className="cell-num">浏览</th>
                  <th>分享时间</th>
                  <th>到期时间</th>
                  <th>状态</th>
                  <th>健康</th>
                  <th className="cell-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {records.map((record) => {
                  const meta = providerFor(record.providerId);
                  const status = statusText[record.status];
                  // 已过期的分享在官方页面同样可以取消（链接失效了，这条记录还占着列表），
                  // 所以过期行也要给"取消分享"，不能只让 active 能点。见 canCancelShareRecord。
                  const canCancel = canCancelShareRecord(record.status);
                  const expiry = shareExpiryCell(record);
                  return (
                    <tr key={`${record.accountId}:${record.id}`}>
                      <td>
                        <div className="name-static">
                          <FileArchive className="icon-archive" size={17} />
                          <span className="name-text" title={record.fileName}>{record.fileName}</span>
                        </div>
                      </td>
                      <td><StatusPill tone="brand" label={meta.short} /></td>
                      <td className="cell-link">
                        {record.url ? (
                          <>
                            <a
                              className="mono-link"
                              href={record.url}
                              title={record.url}
                              onClick={(event) => { event.preventDefault(); void window.cloudBridge?.openExternal(record.url!); }}
                            >
                              {record.url}
                            </a>
                            {/* 提取码单独一行、等宽字体、可直接点复制；官方没给就明说"无提取码"，
                                不写"云盘未返回"这种把内部状态当内容的话。 */}
                            <span className="share-code-line">
                              <span className="share-code-label">提取码</span>
                              {record.password ? (
                                <CopyButton
                                  value={record.password}
                                  label={record.password}
                                  onCopied={() => setNotice(`已复制提取码 ${record.password}`, { kind: "success" })}
                                />
                              ) : (
                                <span className="share-code-none" title="网盘官方记录里没有这条分享的提取码：可能是公开分享（本来就没有），也可能是分享已失效。">
                                  无
                                </span>
                              )}
                            </span>
                          </>
                        ) : <span className="muted">接口未返回链接</span>}
                      </td>
                      <td className="cell-num muted">{record.viewCount ?? 0}</td>
                      <td className="cell-time muted" title={record.createdAt ? `分享于 ${formatDateTime(record.createdAt)}` : undefined}>
                        {formatDateTime(record.createdAt)}
                      </td>
                      <td className="cell-time">
                        <StatusPill tone={expiry.tone} label={expiry.text} />
                      </td>
                      <td><StatusPill tone={status.tone} label={status.label} /></td>
                      <td className="cell-health">
                        {(() => {
                          const health = healthByKey[`${record.accountId}:${record.id}`];
                          if (!health) {
                            return (
                              <Button variant="ghost" compact disabled={loading || bulkRunning || healthRunning} onClick={() => void checkHealth(record)}>
                                <ShieldCheck size={14} />
                                检测
                              </Button>
                            );
                          }
                          // 正在检测 / 已探出结论：都显示对应徽标，悬浮原因是判定依据。
                          const ht = healthTone[health.verdict];
                          return (
                            <span className="health-cell" title={health.reason}>
                              <StatusPill tone={ht.tone} label={health.verdict === "unknown" && health.reason === "正在检测…" ? "检测中" : ht.label} />
                              {health.verdict === "unknown" && health.reason === "正在检测…" ? (
                                <LoaderCircle className="spin" size={13} />
                              ) : (
                                <button className="icon-link" title="重新检测" onClick={() => void checkHealth(record)}>
                                  <RefreshCw size={13} />
                                </button>
                              )}
                            </span>
                          );
                        })()}
                      </td>
                      <td className="cell-actions">
                        <div className="row-actions">
                          <CopyButton
                            value={record.url ? formatShareLine(record.url, record.password) : undefined}
                            label="复制链接"
                            onCopied={() => setNotice(
                              record.password ? "已复制分享链接与提取码" : "已复制分享链接（这条分享没有提取码）",
                              { kind: "success" },
                            )}
                          />
                          <Button
                            variant="ghost"
                            compact
                            className="is-danger"
                            disabled={loading || bulkRunning || !canCancel}
                            onClick={() => void cancel(record)}
                          >
                            {canCancel ? "取消分享" : status.label}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon={<Link2 size={26} />}
            title={loading ? "正在读取官方记录" : "还没有读到分享记录"}
            description={
              loading
                ? "正在逐个账号向网盘官方接口查询，阿里云盘需要独占一个后台窗口，会稍慢一点。"
                : "点右上角「刷新官方记录」，程序会向每个已登录账号的官方接口查询一次。"
            }
            steps={supported.length ? [`当前可查询：${supported.map((provider) => provider.short).join(" / ")}`] : undefined}
          />
        )}
      </div>

      <div className="note">
        <Info size={15} />
        <span>
          浏览量、时间、状态和取消结果都来自网盘官方接口。中国移动云盘返回的"失效"是它自己的 isOutLinkInvalid 字段，
          已取消的分享不会留在列表里。链接过期后记录仍会挂在官方列表里，这些"已过期"的分享同样可以取消
          （右上角「一键取消失效分享」会把四家网盘的失效记录一次清掉），取消后即从列表消失（与官方网页一致）。
        </span>
      </div>
    </section>
  );
}

/* ================================================================ 任务中心 */

export function TaskView({
  tasks, busy, activeTaskIds, liveProgress, setTaskPaused, clearTasks, onContinueTask, onDiscardTask, onPauseAll, onRemoveTask,
}: {
  tasks: Task[];
  busy: boolean;
  activeTaskIds: string[];
  liveProgress: LiveProgress | null;
  setTaskPaused: (taskId: string, pause: boolean) => Promise<void>;
  clearTasks: () => Promise<void>;
  onContinueTask: (task: Task) => Promise<void>;
  onDiscardTask: (task: Task) => Promise<void>;
  onPauseAll: () => Promise<void>;
  onRemoveTask: (task: Task) => Promise<void>;
}) {
  type Filter = "all" | "active" | "problem" | "done";
  const [filter, setFilter] = useState<Filter>("all");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const activeIds = new Set(activeTaskIds);

  const counts = {
    all: tasks.length,
    active: tasks.filter((task) => task.status === "running" || task.status === "paused" || task.status === "queued" || task.status === "retrying").length,
    problem: tasks.filter((task) => task.status === "failed" || task.status === "partial_failed" || task.status === "interrupted").length,
    done: tasks.filter((task) => task.status === "succeeded" || task.status === "canceled").length,
  };
  const visible = tasks.filter((task) => {
    if (filter === "active") return ["running", "paused", "queued", "retrying"].includes(task.status);
    if (filter === "problem") return ["failed", "partial_failed", "interrupted"].includes(task.status);
    if (filter === "done") return ["succeeded", "canceled"].includes(task.status);
    return true;
  });

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <span className="eyebrow">执行记录</span>
          <h1>任务中心</h1>
          <p>逐文件显示进度与失败原因。中途被关闭或断网的任务会保留进度，重新打开后可以只跑没完成的部分。</p>
        </div>
        <div className="view-head-actions">
          {activeTaskIds.length > 0 && (
            <Button variant="secondary" icon={<Pause size={15} />} onClick={() => void onPauseAll()}>
              暂停全部（{activeTaskIds.length}）
            </Button>
          )}
          <Button variant="ghost" icon={<Trash2 size={15} />} disabled={!tasks.length || activeTaskIds.length > 0} onClick={() => void clearTasks()}>
            清除记录
          </Button>
        </div>
      </header>

      {tasks.length > 0 && (
        <div className="filter-row">
          <Segmented<Filter>
            name="任务筛选"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: `全部 ${counts.all}` },
              { value: "active", label: `进行中 ${counts.active}` },
              { value: "problem", label: `需处理 ${counts.problem}` },
              { value: "done", label: `已结束 ${counts.done}` },
            ]}
          />
          {busy && <span className="live-tag"><Dot tone="busy" pulse />有任务在后台运行</span>}
        </div>
      )}

      <div className="task-list">
        {visible.map((task) => (
          <TaskCard
            key={task.id}
            task={task}
            active={activeIds.has(task.id)}
            live={liveProgress && liveProgress.taskId === task.id ? liveProgress : null}
            expanded={Boolean(expanded[task.id])}
            onToggleExpand={() => setExpanded((current) => ({ ...current, [task.id]: !current[task.id] }))}
            hasOtherActive={activeTaskIds.length > 0}
            setTaskPaused={setTaskPaused}
            onContinueTask={onContinueTask}
            onDiscardTask={onDiscardTask}
            onRemoveTask={onRemoveTask}
          />
        ))}
        {!tasks.length && (
          <EmptyState
            icon={<ListChecks size={28} />}
            title="还没有任何任务"
            description="上传、转存、分享都会在这里留下逐文件记录，失败的行会直接写明原因。"
            steps={["在文件管理里上传本地文件", "或把文件加入转存 / 分享列表", "任务进度会实时出现在这里"]}
          />
        )}
      </div>
    </section>
  );
}

/**
 * 任务卡底部那行「终态说明」。
 *
 * 以前是 `task.status === "succeeded" ? "已全部完成" : "已结束"` —— 只要状态不是
 * succeeded 就写"已结束"，**连 running 也一样**。而这个分支在 `active` 为 false 时就会
 * 命中：Web/Docker 形态下刷新一次页面，`activeTaskIds` 是空的，一个仍在服务端继续跑的
 * running 任务立刻被标成"已结束"（2026-09-15 用户就是据此判断"转存结束了"，其实那次
 * 转存还在后台跑，18 分钟后三个网盘全部成功）。徽标写着"执行中"、底下写着"已结束"，
 * 这种自相矛盾的画面必须消掉。
 */
function taskEndedLabel(status: TaskStatus): string {
  switch (status) {
    case "succeeded": return "已全部完成";
    case "running": return "正在后台执行";
    case "queued": return "排队中";
    case "paused": return "已暂停";
    case "retrying": return "重试中";
    case "canceled": return "已取消";
    case "interrupted": return "已中断";
    case "partial_failed": return "部分失败";
    case "failed": return "已失败";
    default: return "已结束";
  }
}

function TaskCard({
  task, active, live, expanded, onToggleExpand, hasOtherActive, setTaskPaused, onContinueTask, onDiscardTask, onRemoveTask,
}: {
  task: Task;
  active: boolean;
  live: LiveProgress | null;
  expanded: boolean;
  onToggleExpand: () => void;
  hasOtherActive: boolean;
  setTaskPaused: (taskId: string, pause: boolean) => Promise<void>;
  onContinueTask: (task: Task) => Promise<void>;
  onDiscardTask: (task: Task) => Promise<void>;
  onRemoveTask: (task: Task) => Promise<void>;
}) {
  const plan = task.plan || [];
  const info = planProgress(plan);
  const pending = plan.filter(planFilePending).length;
  const canPause = active && task.status === "running";
  const canResume = active && task.status === "paused";
  const canContinue = !active && pending > 0 && ["interrupted", "partial_failed", "failed"].includes(task.status);
  const limit = 6;
  const shown = expanded ? plan : plan.slice(0, limit);

  return (
    <article className={`task-card ${active ? "is-active" : ""}`}>
      <div className="task-card-head">
        <span className={`task-type task-type-${task.type}`}>
          {task.type === "upload" ? <Upload size={17} /> : task.type === "share" ? <Share2 size={17} /> : <Send size={17} />}
        </span>
        <div className="task-headline">
          <div className="task-title-row">
            <strong>{task.title}</strong>
            <StatusPill tone={taskTone[task.status]} label={taskLabel[task.status]} />
            {active && task.status === "running" && <Dot tone="busy" pulse />}
          </div>
          <small title={task.source}>{task.source || "—"}</small>
        </div>
        <span className="task-percent">{task.progress}%</span>
      </div>

      <div className="task-progress">
        <ProgressBar value={task.progress} tone={taskTone[task.status]} height={6} />
        <div className="task-meta">
          {plan.length > 0 ? <span>文件 {info.done}/{plan.length}</span> : <span>{task.targets.length} 个目标账号</span>}
          {task.errorCount > 0 && <span className="is-warn">{task.errorCount} 项失败</span>}
          <span>{formatRelative(task.createdAt)}</span>
          {task.planFailures ? <span className="is-warn">{task.planFailures} 个目录未能展开</span> : null}
        </div>
      </div>

      {live && (
        <div className="live-strip">
          <div className="live-strip-head">
            <span className="live-dot" />
            <strong>{PHASE_LABEL[live.phase]}</strong>
            <span className="live-percent">{live.indeterminate ? "解析中" : `${live.filePercent}%`}</span>
            {live.phase === "downloading" || live.phase === "uploading"
              ? <span className="live-speed">{formatSpeed(live.bytesPerSecond)}</span>
              : null}
            {live.phase === "planning"
              ? <span className="live-speed">已扫描 {live.planDirs || 0} 个目录 · {live.planFiles || 0} 个文件</span>
              : null}
            {live.partCount ? <span className="live-parts">分片 {live.partIndex}/{live.partCount}</span> : null}
          </div>
          <ProgressBar value={live.indeterminate ? Math.min(95, 8 + (live.planDirs || 0) * 3) : live.filePercent} tone="busy" height={4} />
        </div>
      )}

      {plan.length > 0 && (
        <div className="plan-block">
          <div className="plan-block-head">
            <span>逐文件进度</span>
            <span className="dim">{info.done}/{plan.length} 已完成</span>
          </div>
          <div className="plan-list">
            {shown.map((file) => (
              <PlanRow task={task} file={file} live={live && live.planFileId === file.id ? live : null} key={file.id} />
            ))}
          </div>
          {plan.length > limit && (
            <button type="button" className="plan-more" onClick={onToggleExpand}>
              {expanded ? "收起" : `展开其余 ${plan.length - limit} 个文件`}
            </button>
          )}
        </div>
      )}

      {(task.status === "interrupted" || task.status === "failed" || task.status === "partial_failed") && (
        <div className="task-note">
          <AlertTriangle size={15} />
          <span>
            {plan.length === 0
              ? "这次运行在写入可续传清单之前就中断了，没有剩余项目可继续，需要重新发起。"
              : pending > 0
                ? `已完成 ${info.done}/${plan.length} 个文件，还剩 ${pending} 个未完成。进度已保存在本机，点「继续」只会处理这些剩余项。`
                : "清单里可续传的文件都已经完成了。"}
          </span>
        </div>
      )}

      <div className="task-actions">
        {canContinue ? (
          <>
            <Button variant="primary" compact icon={<Play size={14} />} disabled={hasOtherActive} onClick={() => void onContinueTask(task)}>继续</Button>
            <Button variant="ghost" compact onClick={() => void onDiscardTask(task)}>放弃</Button>
          </>
        ) : canPause ? (
          <Button variant="secondary" compact icon={<Pause size={14} />} onClick={() => void setTaskPaused(task.id, true)}>暂停</Button>
        ) : canResume ? (
          <Button variant="secondary" compact icon={<Play size={14} />} onClick={() => void setTaskPaused(task.id, false)}>继续</Button>
        ) : (
          <span className="task-ended">{taskEndedLabel(task.status)}</span>
        )}
        {!active && (
          <Button
            variant="ghost" compact icon={<Trash2 size={14} />} className="is-danger"
            onClick={() => void onRemoveTask(task)} aria-label="删除任务记录"
          >删除</Button>
        )}
      </div>
    </article>
  );
}

function PlanRow({ task, file, live }: { task: Task; file: TaskPlanFile; live: LiveProgress | null }) {
  const state = planFileState(file);
  const failedTargets = file.targets.filter((target) => target.status === "failed");
  const failureMessage = failedTargets.map((target) => target.message).find(Boolean) || file.targets.map((target) => target.message).find(Boolean);
  // 只有整行确实失败时才去解读原因；等待中的行不该顶着一条错误说明。
  const diagnosis = state === "failed" && failureMessage ? diagnose(failureMessage) : null;

  const detail = live
    ? live.phase === "downloading"
      ? `下载源文件 ${live.filePercent}%`
      : live.phase === "hashing"
        ? `本机校验 ${live.filePercent}%`
        : live.phase === "uploading"
          ? `上传到${providerFor(file.targets.find((item) => item.accountId === live.targetAccountId)?.providerId || "baidu").short} ${live.filePercent}%`
          : live.phase === "committing" ? "云端提交中" : "准备中"
    : state === "succeeded"
      ? `已完成 → ${file.targets.map((target) => providerFor(target.providerId).short).join("、")}`
      : state === "partial_failed"
        ? `${file.targets.length - failedTargets.length} 成功 / ${failedTargets.length} 失败`
        : state === "failed"
          ? diagnosis?.title || "失败"
          : failureMessage || "等待中";

  return (
    <div className={`plan-row plan-${live ? "live" : state}`}>
      <span className="plan-icon">
        {live ? (
          live.phase === "downloading" ? <Download size={12} /> : live.phase === "uploading" ? <Upload size={12} /> : <RefreshCw className="spin" size={12} />
        ) : state === "succeeded" ? <Check size={12} /> : state === "pending" ? <span className="plan-dot" /> : <X size={12} />}
      </span>
      <span className="plan-name" title={file.name}>{file.name}</span>
      {live && <span className="plan-bar"><ProgressBar value={live.filePercent} tone="busy" height={3} /></span>}
      <span className="plan-detail">{detail}</span>
      {diagnosis?.why && <span className="plan-why" title={diagnosis.why}>为什么？{diagnosis.why}</span>}
    </div>
  );
}

/* ================================================================ 账号池 */

export function AccountView({
  accounts, setProvider, openLogin, onRefresh, refreshingAccountId, onRefreshAll, refreshingAllAccounts, onRelogin, onLogout,
}: {
  accounts: Account[];
  setProvider: (provider: ProviderId) => void;
  openLogin: () => void;
  onRefresh: (account: Account) => Promise<void>;
  refreshingAccountId: string;
  onRefreshAll: () => Promise<void>;
  refreshingAllAccounts: boolean;
  onRelogin: (account: Account) => void;
  onLogout: (account: Account) => void;
}) {
  const statusMeta: Record<Account["status"], { label: string; tone: Tone; hint: string }> = {
    connected: { label: "已连接", tone: "ok", hint: "可以正常读写" },
    expired: { label: "登录已失效", tone: "warn", hint: "网盘让这份凭据作废了，需要重新登录" },
    error: { label: "验证失败", tone: "danger", hint: "校验请求没有成功，可能是网络或平台临时故障" },
  };
  const connected = accounts.filter((account) => account.status === "connected").length;

  return (
    <section className="view">
      <header className="view-head">
        <div>
          <h1>账号池</h1>
          <p>「刷新」会通过网盘的只读接口校验一次登录状态；凭据只留在本机，不进日志也不随导出文件外泄。</p>
        </div>
        <div className="view-head-actions">
          <Button variant="secondary" icon={<RefreshCw size={15} className={refreshingAllAccounts ? "spin" : ""} />} disabled={refreshingAllAccounts || !accounts.some((a) => a.status === "connected")} onClick={() => void onRefreshAll()}>
            {refreshingAllAccounts ? "校验中…" : "刷新全部"}
          </Button>
          <Button variant="primary" icon={<Plus size={15} />} onClick={openLogin}>添加账号</Button>
        </div>
      </header>

      <div className="metric-row">
        <Metric label="个账号" value={accounts.length} tone="brand" icon={<HardDrive size={15} />} />
        <Metric label="可正常使用" value={connected} tone="ok" icon={<CheckCircle2 size={15} />} />
        <Metric label="需要重新登录" value={accounts.length - connected} tone={accounts.length - connected ? "warn" : "idle"} icon={<AlertTriangle size={15} />} />
        <Metric label="支持的网盘" value={providerList.length} tone="idle" icon={<FolderOpen size={15} />} />
      </div>

      <div className="account-grid">
        {providerList.map((meta) => {
          const owned = accounts.filter((account) => account.providerId === meta.id);
          const down = owned.filter((account) => account.status !== "connected");
          // 失效的账号排在最前面：卡片里账号多了以后，用户在最后一行才发现
          // "登录已失效"，而他要找的正是这一行。
          const rows = [...owned].sort((a, b) => Number(a.status !== "connected") - Number(b.status !== "connected"));
          return (
            <div className={`account-card ${down.length ? "is-degraded" : ""}`} key={meta.id}>
              <header className="account-card-head">
                <ProviderLogo provider={meta} size={34} />
                <div className="account-card-title">
                  <strong>{meta.name}</strong>
                  <small>
                    {owned.length ? `${owned.length} 个账号` : "尚未连接"}
                    {down.length ? <em className="account-card-warn">{down.length} 个待重新登录</em> : null}
                  </small>
                </div>
                <IconButton label={`添加${meta.name}账号`} onClick={() => { setProvider(meta.id); openLogin(); }}><Plus size={16} /></IconButton>
              </header>

              <div className="capability-row">
                <Capability on={meta.capabilities.upload} label="上传" />
                <Capability on={meta.capabilities.share} label="创建分享" />
                <Capability on={meta.capabilities.shareRecords} label="分享记录" />
                <Capability on={meta.capabilities.copy} label="复制" />
              </div>

              <div className="account-rows">
                {rows.map((account) => {
                  const status = statusMeta[account.status];
                  const refreshing = refreshingAccountId === account.id;
                  return (
                    <div className={`account-row ${account.status !== "connected" ? "is-bad" : ""}`} key={account.id}>
                      <span className="account-row-main">
                        <strong>{account.displayName}</strong>
                        <small>{account.nickname || "账号信息由网盘返回"}</small>
                      </span>
                      <StatusPill tone={status.tone} label={status.label} />
                      <div className="account-row-actions">
                        {account.status !== "connected" && (
                          <Button variant="soft" compact icon={<LogIn size={13} />} disabled={refreshing || refreshingAllAccounts} onClick={() => onRelogin(account)}>重新登录</Button>
                        )}
                        <Button variant="ghost" compact disabled={Boolean(refreshingAccountId || refreshingAllAccounts)} onClick={() => void onRefresh(account)}>
                          {refreshing ? "校验中…" : "刷新状态"}
                        </Button>
                        <Button variant="ghost" compact className="is-danger" disabled={refreshing || refreshingAllAccounts} onClick={() => onLogout(account)}>退出</Button>
                      </div>
                      {account.status !== "connected" && <p className="account-row-hint">{status.hint}</p>}
                    </div>
                  );
                })}
                {!owned.length && (
                  <button type="button" className="account-empty" onClick={() => { setProvider(meta.id); openLogin(); }}>
                    <Plus size={15} />
                    连接{meta.name}
                  </button>
                )}
              </div>

              {meta.limitation && (
                <p className="account-limit"><Info size={13} />{meta.limitation}</p>
              )}
            </div>
          );
        })}
      </div>

      <div className="note">
        <ShieldCheck size={15} />
        <span>账号凭据使用 Windows DPAPI（当前用户）加密后保存在本机数据目录，退出应用不会删除；上面的「退出」会同时清除本机保存的会话。</span>
      </div>
    </section>
  );
}

function Capability({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={`capability ${on ? "is-on" : "is-off"}`} title={on ? `支持${label}` : `该网盘不支持${label}`}>
      {on ? <Check size={12} /> : <X size={12} />}
      {label}
    </span>
  );
}
