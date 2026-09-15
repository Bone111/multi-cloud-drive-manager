import type { TaskStatus } from "../electron/types";

/** 统一的展示格式。数字一律走这里，避免各视图各写一套造成口径不一致。 */

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export const formatBytes = (value?: number): string => {
  if (value === undefined || value === null || !Number.isFinite(value) || value <= 0) return "—";
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), BYTE_UNITS.length - 1);
  const scaled = value / 1024 ** index;
  return `${scaled.toFixed(index > 2 ? 1 : scaled >= 100 || index === 0 ? 0 : 1)} ${BYTE_UNITS[index]}`;
};

export const formatSpeed = (bytesPerSecond?: number): string =>
  bytesPerSecond && bytesPerSecond > 0 ? `${formatBytes(bytesPerSecond)}/s` : "测速中";

export const formatDateTime = (value?: string): string =>
  value ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

export const formatTime = (value?: string): string =>
  value ? new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "—";

export const formatDay = (value?: string): string =>
  value ? new Date(value).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) : "—";

/** 到期时间这类要看年份的日期（分享有效期可能跨年）。 */
export const formatDate = (value?: string): string =>
  value ? new Date(value).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }) : "—";

/**
 * 毫秒时间戳版本（会员到期时间这类接口直接给数字的字段用）。
 * 口径与 `formatDate` 保持一致 —— 两处各写一套 `toLocaleDateString` 迟早会漂。
 */
export const formatTimestamp = (value?: number): string =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? new Date(value).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    : "—";

/** "3 分钟前" 这类相对时间，超过一天就退回具体日期。 */
export const formatRelative = (value?: string): string => {
  if (!value) return "—";
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return "—";
  const diff = Date.now() - time;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatDateTime(value);
};

export const formatCount = (value: number): string => value.toLocaleString("zh-CN");

/** 文件行的副标题：目录显示"文件夹"，文件显示大小。 */
export const describeItem = (type: "file" | "folder", size?: number): string =>
  type === "folder" ? "文件夹" : formatBytes(size);

export const taskLabel: Record<TaskStatus, string> = {
  queued: "排队中",
  running: "执行中",
  paused: "已暂停",
  retrying: "重试中",
  succeeded: "已完成",
  partial_failed: "部分失败",
  failed: "失败",
  canceled: "已取消",
  interrupted: "已中断",
};

/** 状态到语义色的映射，供状态胶囊复用。 */
export const taskTone: Record<TaskStatus, "ok" | "busy" | "warn" | "danger" | "idle"> = {
  queued: "idle",
  running: "busy",
  paused: "idle",
  retrying: "busy",
  succeeded: "ok",
  partial_failed: "warn",
  failed: "danger",
  canceled: "idle",
  interrupted: "warn",
};

/** 从路径取最后一段，路径分隔符兼容两种斜杠。 */
export const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() || path;
