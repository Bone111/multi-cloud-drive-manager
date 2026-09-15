/**
 * 容量展示的口径：侧栏「所有云盘合计」和右栏「当前账号」用的是同一套算法。
 *
 * 纯函数模块（不 import electron），vitest 直跑。数值一律以字节为输入 —— 各家接口的
 * 单位差异（移动云盘是 MB）已在主进程 `electron/providerQuota.ts` 里消化掉。
 */

import type { AccountStorage } from "../electron/types";

/**
 * 容量条的警示阈值。
 *
 * 用 < 100% 而不是"满了才报警"，是因为云盘写满不是失败而是"下一次上传才失败"：
 * 80% 提示该留意，95% 说明再传几个大文件就会撞墙。
 */
export const STORAGE_WARN_PERCENT = 80;
export const STORAGE_DANGER_PERCENT = 95;

export type StorageTone = "brand" | "warn" | "danger";

/**
 * 容量展示专用的字节格式化。
 *
 * 与 `formatBytes` 的区别：0 在这里是**有效值**，要显示成 "0 B"；而 `formatBytes`
 * 把 0/负数当成"没有值"显示"—"（那是文件大小语境下的正确行为，文件确实没有大小为 0 的）。
 * 空盘显示 "— / 2 TB" 会让人以为读失败，所以容量这条线单独一个格式化。
 */
export function formatStorageBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const index = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** index;
  const digits = index === 0 ? 0 : scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[index]}`;
}

/** 单个账号的已用百分比（0~100，已经夹紧）。读不到容量时返回 null。 */
export function storagePercent(storage?: AccountStorage | null): number | null {
  if (!storage || !Number.isFinite(storage.total) || storage.total <= 0) return null;
  return clampPercent((storage.used / storage.total) * 100);
}

export type StorageSummary = {
  /** 参与合计的账号数（读不到容量的账号不计入）。 */
  count: number;
  total: number;
  used: number;
  /** 剩余（不会为负：超额占用时显示 0）。 */
  free: number;
  /** 已用百分比，0~100 夹紧，可直接喂进度条。 */
  percent: number;
  /** 已用超过总容量（云盘允许超额，界面要能说出"已超出"而不是显示成 99%）。 */
  over: boolean;
};

/**
 * 把若干个账号的容量加在一起。
 *
 * 全部读不到时返回 null（界面显示"读取中/读取失败"，而不是 0 B）。
 * 只要有一个读到了就照实累加 —— 部分失败时宁可少算并注明个数，也不编一个总量。
 */
export function storageSummary(list: Array<AccountStorage | null | undefined>): StorageSummary | null {
  let total = 0;
  let used = 0;
  let count = 0;
  for (const item of list) {
    if (!item || !Number.isFinite(item.total) || item.total <= 0) continue;
    total += item.total;
    used += Math.max(0, item.used);
    count += 1;
  }
  if (!count || total <= 0) return null;
  return {
    count,
    total,
    used,
    free: Math.max(0, total - used),
    percent: clampPercent((used / total) * 100),
    over: used > total,
  };
}

/** 单个账号的容量 → 与合计同一种结构，好让容量条组件只有一种入参。 */
export function storageSummaryOf(storage?: AccountStorage | null): StorageSummary | null {
  return storageSummary([storage]);
}

export function storageTone(percent: number): StorageTone {
  if (percent >= STORAGE_DANGER_PERCENT) return "danger";
  if (percent >= STORAGE_WARN_PERCENT) return "warn";
  return "brand";
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(Math.min(100, value));
}
