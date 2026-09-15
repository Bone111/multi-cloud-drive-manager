/**
 * 各家云盘「总容量 / 已用容量」的字段归一化。
 *
 * 纯函数模块，**不 import electron**，所以 vitest 可以直接跑它，也不需要起 GUI。
 * 这里只负责"把某家接口返回的那坨 JSON 翻译成字节数"，取数据的三条传输路径
 * （百度 / 移动 139 走主进程直连，阿里 / 夸克走 providerRequest）留在 browser.ts。
 *
 * 四家的字段名与单位（均为 2026-09-12 用真实登录态实测，不是照文档猜的）：
 *
 * | 网盘 | 接口 | 总 / 已用 | 单位 |
 * |---|---|---|---|
 * | 百度 | `GET pan.baidu.com/api/quota` | `total` / `used` | 字节 |
 * | 阿里 | `POST api.aliyundrive.com/v2/drive/get` | `total_size` / `used_size` | 字节 |
 * | 夸克 | `GET drive-pc.quark.cn/1/clouddrive/member` | `data.total_capacity` / `data.use_capacity` | 字节 |
 * | 移动 139 | `POST user-njs.yun.139.com/user/disk/quota/detail` | `data.diskSize` / `data.freeDiskSize` | **MB** |
 *
 * ⚠️ 两个容易踩的点：
 *
 *   1. **百度不能拿 `total - free` 算已用**：实测 `/api/quota` 的 `free` 与 `total` 相等
 *      （它是"配额"语义，不是"剩余"），只有 `used` 是真实占用。所以一律直接读 `used`。
 *   2. **移动 139 的单位是 MB，不是字节**：官方前端 sidebar 的 `fileSize` 过滤器实现是
 *      `c(1024 * e * 1024)`（c 是按 1024 递进的字节格式化），也就是先把 MB 乘成字节。
 *      直接把 diskSize 当字节会显示成 "48.8 MB / 总容量"这种离谱数字。
 */

import type { AccountStorage, ProviderId } from "./types.js";

/** 宽进严出：数字、数字字符串都接受，其余（undefined/null/空串/NaN/Infinity）一律视为"没给"。 */
function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 总容量与已用容量都必须是有效数字，否则返回 `null`（= 读不到，界面显示"—"）。
 *
 * 刻意**不**用 `used ?? 0` 兜底：接口没回传 `used` 时显示"已用 0 B"是假数据，
 * 比显示"未知"更糟 —— 用户会以为盘是空的。
 */
export function storageFromBytes(total: unknown, used: unknown): AccountStorage | null {
  const totalBytes = toNumber(total);
  const usedBytes = toNumber(used);
  if (totalBytes === null || totalBytes <= 0 || usedBytes === null) return null;
  // 已用为负只可能是接口异常，按 0 处理；大于总容量是允许的（超额占用），
  // 界面会把进度条夹在 100% 并标出"已满"，但不改写真实数字。
  return { total: totalBytes, used: Math.max(0, usedBytes) };
}

/** 百度：`{errno, total, used, free}`，全为字节。 */
export function baiduStorage(payload: unknown): AccountStorage | null {
  const data = payload as { total?: unknown; used?: unknown } | null | undefined;
  return storageFromBytes(data?.total, data?.used);
}

/** 阿里：`v2/drive/get` 的 `{total_size, used_size}`，字节。 */
export function aliyunStorage(payload: unknown): AccountStorage | null {
  const data = payload as { total_size?: unknown; used_size?: unknown } | null | undefined;
  return storageFromBytes(data?.total_size, data?.used_size);
}

/**
 * 夸克：`/1/clouddrive/member` 的信封 `{status, code, data:{total_capacity, use_capacity}}`，字节。
 *
 * `secret_*` 是"私密空间"口径，实测本账号与总量相同；只有常规字段缺失时才回退，
 * 免得把它们当成两个不同的数去相加。
 */
export function quarkStorage(payload: unknown): AccountStorage | null {
  const envelope = payload as { data?: Record<string, unknown> } | null | undefined;
  const data = envelope?.data && typeof envelope.data === "object" ? envelope.data : (envelope as Record<string, unknown> | null | undefined);
  return storageFromBytes(
    toNumber(data?.total_capacity) ?? toNumber(data?.secret_total_capacity),
    toNumber(data?.use_capacity) ?? toNumber(data?.secret_use_capacity),
  );
}

/**
 * 移动 139：`/user/disk/quota/detail` 的 `data.{diskSize, freeDiskSize}`，**单位为 MB**。
 * 官方网页的侧栏显示口径就是 `diskSize - freeDiskSize / diskSize`，这里换算成字节后统一。
 */
export function yun139Storage(payload: unknown): AccountStorage | null {
  const envelope = payload as { data?: Record<string, unknown> } | null | undefined;
  const data = envelope?.data && typeof envelope.data === "object" ? envelope.data : (envelope as Record<string, unknown> | null | undefined);
  const totalMb = toNumber(data?.diskSize);
  const freeMb = toNumber(data?.freeDiskSize);
  if (totalMb === null || freeMb === null) return null;
  // freeDiskSize > diskSize 只可能是接口异常，退化成"已用 0"而不是负数。
  const usedMb = Math.max(0, totalMb - freeMb);
  return storageFromBytes(totalMb * 1024 * 1024, usedMb * 1024 * 1024);
}

/**
 * 按网盘分派到上面的字段解析。
 *
 * 各家的字段名只在这一个文件里出现一次 —— 界面、IPC、测试都走它，
 * 避免"某个视图自己另写一套 `data.use_capacity`"那种漂移。
 */
export function normalizeProviderStorage(providerId: ProviderId, payload: unknown): AccountStorage | null {
  switch (providerId) {
    case "baidu": return baiduStorage(payload);
    case "aliyun": return aliyunStorage(payload);
    case "quark": return quarkStorage(payload);
    case "yun139": return yun139Storage(payload);
    default: {
      const exhaustive: never = providerId;
      return exhaustive;
    }
  }
}
