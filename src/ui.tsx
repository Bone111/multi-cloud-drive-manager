import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AlertTriangle, Check, CheckCircle2, Clock, Copy, Crown, Info, LoaderCircle, X, XCircle,
} from "lucide-react";
import type { Notice, NoticeKind } from "./diagnostics";
import { NOTICE_KIND_LABEL, formatDiagnosisForClipboard } from "./diagnostics";
import type { ProviderMeta } from "./providerMeta";
import type { AccountMembership } from "../electron/types";
import { formatTimestamp } from "./format";
import { formatStorageBytes, storageTone, type StorageSummary } from "./storage";

/** 全应用共用的展示型组件。只负责长相与交互手感，不含任何业务逻辑。 */

/* ---------------------------------------------------------------- 按钮 */

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "soft";

export function Button({
  variant = "secondary", icon, children, className = "", compact = false, ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  icon?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      className={`btn btn-${variant} ${compact ? "btn-compact" : ""} ${className}`}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
}

export function IconButton({
  label, children, active = false, danger = false, className = "", ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  active?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-btn ${active ? "is-active" : ""} ${danger ? "is-danger" : ""} ${className}`}
      title={label}
      aria-label={label}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Spinner({ size = 14, className = "" }: { size?: number; className?: string }) {
  return <LoaderCircle className={`spin ${className}`} size={size} aria-hidden />;
}

/* ------------------------------------------------------------ 状态胶囊 */

export type Tone = "ok" | "busy" | "warn" | "danger" | "idle" | "brand";

export function StatusPill({ tone = "idle", label, icon }: { tone?: Tone; label: string; icon?: React.ReactNode }) {
  return <span className={`pill pill-${tone}`}>{icon}{label}</span>;
}

export function Dot({ tone = "idle", pulse = false }: { tone?: Tone; pulse?: boolean }) {
  return <span className={`dot dot-${tone} ${pulse ? "dot-pulse" : ""}`} aria-hidden />;
}

/* ------------------------------------------------------------ 网盘标识 */

/**
 * 渲染对应网盘的官方 LOGO 图片（透明底 PNG）。
 *
 * 文件名约定：`./assets/providers/${provider.id}.png`。构建期 Vite 会把
 * import.meta.url 拼成产物里的相对 URL，base:"." 的情况下 `dist/assets/…`
 * 与 Electron 渲染进程能加载到的位置一致。
 *
 * 阿里云盘是满幅渐变方块，给它加 `.is-cover` 让 object-fit: cover，
 * 其余三家是白底色 + 透明图形走默认 contain。
 */
export function ProviderLogo({ provider, size = 28 }: { provider: ProviderMeta; size?: number }) {
  const cover = provider.id === "aliyun";
  const src = new URL(`./assets/providers/${provider.id}.png`, import.meta.url).href;
  return (
    <span
      className={`provider-logo${cover ? " is-cover" : ""}`}
      style={{ width: size, height: size }}
      title={provider.name}
      aria-hidden
    >
      <img src={src} alt="" draggable={false} />
    </span>
  );
}

/* ---------------------------------------------------------------- 进度 */

export function ProgressBar({ value, tone = "brand", height = 6 }: { value: number; tone?: Tone; height?: number }) {
  const safe = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return (
    <span className={`progress progress-${tone}`} style={{ height }}>
      <i style={{ width: `${safe}%` }} />
    </span>
  );
}

/** 右栏用的进度环：一圈表示整体完成度，中间放百分比。 */
export function ProgressRing({
  value, size = 96, stroke = 8, tone = "brand", children,
}: {
  value: number;
  size?: number;
  stroke?: number;
  tone?: Tone;
  children?: React.ReactNode;
}) {
  const safe = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - safe / 100);
  return (
    <span className={`ring ring-${tone}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle className="ring-track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} fill="none" />
        <circle
          className="ring-value"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <span className="ring-label">{children}</span>
    </span>
  );
}

/**
 * 容量条：一行「已用 / 总容量」+ 进度条 + 一行百分比/剩余。
 *
 * 侧栏（所有云盘合计）与右栏（当前账号）共用它，保证两处的排版和口径一致。
 * `summary` 为 null 表示读不到容量 —— 这时**不显示 0**，而是明说"读取中/读取失败"，
 * 因为 0 B 会让人以为盘是空的。
 *
 * 阈值告警色由 `src/storage.ts` 的 storageTone 决定（唯一事实源），这里只负责长相。
 */
export function StorageBar({
  summary, label, loading = false, error, note, compact = false,
}: {
  summary: StorageSummary | null;
  label: string;
  /** 正在读取：已有数据时只是轻微减淡，没有数据时才显示"读取中…"。 */
  loading?: boolean;
  /** 读取失败的原因（悬停可见）。 */
  error?: string;
  /** 条下方的一句补充（如"N 个账号的容量暂时读不到"）。 */
  note?: string;
  compact?: boolean;
}) {
  const tone: Tone = summary ? storageTone(summary.percent) : "idle";
  const value = summary
    ? `${formatStorageBytes(summary.used)} / ${formatStorageBytes(summary.total)}`
    : error ? "读取失败" : loading ? "读取中…" : "—";
  const foot = summary
    ? summary.over ? `已超出总容量（${summary.percent}%）` : `已用 ${summary.percent}%`
    : error ? "稍后会自动重试" : loading ? "正在读取容量…" : "暂无数据";
  return (
    <div
      className={`storage ${compact ? "storage-compact" : ""} ${error && !summary ? "is-error" : ""} ${summary && loading ? "is-refreshing" : ""}`}
      title={error || undefined}
    >
      <div className="storage-head">
        <span className="storage-label">{label}</span>
        <strong className="storage-value">{value}</strong>
      </div>
      <ProgressBar value={summary?.percent ?? 0} tone={summary ? tone : "idle"} height={compact ? 5 : 6} />
      <div className="storage-foot">
        <span>{foot}</span>
        {summary && <span>剩余 {formatStorageBytes(summary.free)}</span>}
      </div>
      {note && <p className="storage-note">{note}</p>}
    </div>
  );
}

/* ---------------------------------------------------------------- 会员标志 */

/**
 * 会员等级标志（「当前账号」卡上那个）。
 *
 * 三种"看不到等级"的情况必须分开显示，不能一律糊成一个灰标签：
 *   - 该网盘压根没有这个接口（`supported === false`，由能力位决定）→「会员信息不可查」；
 *   - 这次没读到（接口偶发失败）→「等级读取失败」，悬停给原因；
 *   - 枚举认不出来 →「等级未知」，悬停把原始 code 显示出来。
 *
 * 读不到时**绝不显示「普通用户」** —— 那是在替用户下结论，跟"容量读不到就不显示 0 B"是同一条原则。
 */
export function MembershipBadge({ membership, supported = true, error, compact = false }: {
  membership: AccountMembership | null;
  /** 该网盘是否提供会员查询（`providerCan(id, "membership")`）。为假时说明原因，而不是显示等级。 */
  supported?: boolean;
  /** 没读到时的原因（悬停可见）。 */
  error?: string;
  compact?: boolean;
}) {
  if (!supported) {
    return (
      <span className="membership is-muted" title="该网盘的网页端没有查询会员等级的接口，官方只在手机端展示会员信息">
        会员信息不可查
      </span>
    );
  }
  if (!membership) {
    return (
      <span className="membership is-muted" title={error || "会员等级暂时没读到"}>
        {error ? "等级读取失败" : "等级未读到"}
      </span>
    );
  }
  const tone = membership.kind === "none" ? "is-none"
    : membership.kind === "unknown" ? "is-muted"
      : membership.kind.startsWith("trial") ? "is-trial"
        : "is-vip";
  const details = [
    membership.code ? `接口枚举：${membership.code}` : "",
    membership.expiresAt ? `到期：${formatTimestamp(membership.expiresAt)}` : "",
  ].filter(Boolean).join(" · ");
  return (
    <span className={`membership ${tone} ${compact ? "is-compact" : ""}`} title={details || undefined}>
      {membership.kind.startsWith("trial") ? <Clock size={11} /> : membership.kind === "none" || membership.kind === "unknown" ? null : <Crown size={11} />}
      {membership.label}
    </span>
  );
}

/* ---------------------------------------------------------------- 空态 */

export function EmptyState({
  icon, title, description, steps, action, compact = false,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  steps?: string[];
  action?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty ${compact ? "empty-compact" : ""}`}>
      {icon && <span className="empty-icon">{icon}</span>}
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {steps && steps.length > 0 && (
        <ol className="empty-steps">
          {steps.map((step, index) => (
            <li key={step}>
              <span>{index + 1}</span>
              {step}
            </li>
          ))}
        </ol>
      )}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- 骨架 */

export function SkeletonRows({ rows = 6 }: { rows?: number }) {
  return (
    <div className="skeleton-list" aria-hidden>
      {Array.from({ length: rows }, (_, index) => (
        <div className="skeleton-row" key={index} style={{ animationDelay: `${index * 60}ms` }}>
          <span className="skeleton-box" style={{ width: 16, height: 16 }} />
          <span className="skeleton-box" style={{ flex: 1, maxWidth: `${40 + ((index * 11) % 40)}%` }} />
          <span className="skeleton-box" style={{ width: 62 }} />
          <span className="skeleton-box" style={{ width: 88 }} />
        </div>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- 弹层 */

export function Modal({
  open, title, eyebrow, description, onClose, children, footer, width = 480, tone = "brand",
}: {
  open: boolean;
  title: string;
  eyebrow?: string;
  description?: React.ReactNode;
  onClose: () => void;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  width?: number;
  tone?: Tone;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={`modal modal-${tone}`} role="dialog" aria-modal="true" aria-label={title} style={{ width }}>
        <header className="modal-head">
          <div>
            {eyebrow && <span className="eyebrow">{eyebrow}</span>}
            <h2>{title}</h2>
          </div>
          <IconButton label="关闭" onClick={onClose}><X size={18} /></IconButton>
        </header>
        {description && <div className="modal-copy">{description}</div>}
        {children && <div className="modal-body">{children}</div>}
        {footer && <footer className="modal-actions">{footer}</footer>}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- 复制 */

/** 带"已复制"反馈的复制按钮，避免点了之后不知道有没有生效。 */
export function CopyButton({
  value, label = "复制", compact = false, onCopied,
}: {
  value?: string;
  label?: string;
  compact?: boolean;
  onCopied?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);

  const run = useCallback(async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      onCopied?.();
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* 剪贴板被系统拒绝时保持原状，调用方会给提示 */
    }
  }, [value, onCopied]);

  return (
    <Button
      variant={copied ? "soft" : "ghost"}
      compact
      icon={copied ? <Check size={13} /> : <Copy size={13} />}
      disabled={!value}
      onClick={() => void run()}
      className={copied ? "is-copied" : ""}
    >
      {copied ? "已复制" : label}
    </Button>
  );
}

/* ------------------------------------------------------------ 通知栈 */

const KIND_ICON: Record<NoticeKind, React.ReactNode> = {
  success: <CheckCircle2 size={16} />,
  info: <Info size={16} />,
  warn: <AlertTriangle size={16} />,
  error: <XCircle size={16} />,
};


/**
 * 通知栈。
 *
 * 成功/提示类只显示一句结论；警告/错误类额外给出「原因」和「处理」两行，
 * 并且不会自动消失 —— 出错时用户最需要的是把原因读完，而不是让它自己溜走。
 */
export function NoticeStack({ notices, onDismiss }: { notices: Notice[]; onDismiss: (id: string) => void }) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  return (
    <div className="notice-stack" role="status" aria-live="polite">
      {notices.map((notice) => (
        <article className={`notice notice-${notice.kind}`} key={notice.id}>
          <span className="notice-icon">{KIND_ICON[notice.kind]}</span>
          <div className="notice-body">
            <div className="notice-head">
              <span className="notice-kind">{NOTICE_KIND_LABEL[notice.kind]}</span>
              <strong className="notice-title">{notice.title}</strong>
            </div>
            {(notice.why || notice.fix || notice.detail) && (
              <button
                type="button"
                className="notice-toggle"
                onClick={() => setExpanded((current) => ({ ...current, [notice.id]: !current[notice.id] }))}
              >
                {expanded[notice.id] ? "收起原因" : "为什么会这样"}
              </button>
            )}
            {expanded[notice.id] && (
              <div className="notice-detail">
                {notice.why && <p><span>原因</span>{notice.why}</p>}
                {notice.fix && <p><span>处理</span>{notice.fix}</p>}
                {notice.detail && notice.detail !== notice.title && <p className="notice-raw"><span>原文</span>{notice.detail}</p>}
                <div className="notice-detail-actions">
                  <CopyButton value={formatDiagnosisForClipboard(notice)} label="复制这条说明" onCopied={() => undefined} />
                </div>
              </div>
            )}
          </div>
          <IconButton label="关闭这条提示" className="notice-close" onClick={() => onDismiss(notice.id)}>
            <X size={14} />
          </IconButton>
        </article>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ 统计小块 */

export function Metric({ label, value, tone = "brand", icon }: { label: string; value: React.ReactNode; tone?: Tone; icon?: React.ReactNode }) {
  return (
    <div className={`metric metric-${tone}`}>
      {icon && <span className="metric-icon">{icon}</span>}
      <strong>{value}</strong>
      <span className="metric-label">{label}</span>
    </div>
  );
}

/** 分段选择器：比原生 select 更直观，用于有效期这类少量固定选项。 */
export function Segmented<T extends string | number>({
  options, value, onChange, name,
}: {
  options: { value: T; label: string; hint?: string }[];
  value: T;
  onChange: (value: T) => void;
  name: string;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [thumb, setThumb] = useState({ left: 0, width: 0 });
  // ⚠️ options 是调用方内联的字面量数组，每次渲染都是新引用，拿它当依赖会让 effect 每帧重跑。
  // 标签串是这组选项的稳定指纹（选项文案变了才需要重量）。
  const labelKey = options.map((option) => option.label).join("\u0000");

  // 滑块必须**正好盖住**激活按钮：按钮宽度由文字决定（「私密（需提取码）」116px vs 「公开」62px），
  // 早先按 `100 / options.length` 等分算宽度 —— 两个选项时滑块只有 92px、按钮 116px，
  // 「（需提取码）」整段从滑块右边漏到灰底上。现在量真实几何。
  // 用 useLayoutEffect：在浏览器绘制前落位，不会先闪一下错位的滑块。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const sync = () => {
      const active = list.querySelector<HTMLButtonElement>("button.is-active");
      if (!active) return;
      const next = { left: active.offsetLeft, width: active.offsetWidth };
      // 几何没变时必须回传**同一个对象**，否则 setState 每次都判定"变了" → 无限重渲染。
      setThumb((current) => (current.left === next.left && current.width === next.width ? current : next));
    };
    sync();
    // 字体加载完、窗口缩放、选项文案变化都会改按钮宽度，跟着重算。
    // 滑块是 absolute 定位、不参与布局，所以这里不会形成 observer 自激循环。
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    for (const button of list.querySelectorAll("button")) observer.observe(button);
    return () => observer.disconnect();
  }, [value, labelKey]);

  return (
    <div className="segmented" role="radiogroup" aria-label={name} ref={listRef}>
      <span className="segmented-thumb" aria-hidden="true" style={{ left: thumb.left, width: thumb.width }} />
      {options.map((option) => (
        <button
          type="button"
          role="radio"
          aria-checked={option.value === value}
          title={option.hint}
          key={String(option.value)}
          className={option.value === value ? "is-active" : ""}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** 键盘快捷键提示条，让"怎么用"变得可被看见。 */
export function ShortcutHint({ items }: { items: { keys: string; label: string }[] }) {
  return (
    <div className="shortcut-hint">
      {items.map((item) => (
        <span key={item.keys}>
          <kbd>{item.keys}</kbd>
          {item.label}
        </span>
      ))}
    </div>
  );
}
