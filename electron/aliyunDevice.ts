/**
 * 阿里云盘的「设备身份」—— 把它钉住，云桥就永远只占**一个**登录设备名额。
 *
 * ## 为什么需要这个模块（2026-09-19 实测钉死，别再猜）
 *
 * 阿里云盘非会员同时登录设备上限 10 台，满了之后官方网页会被顶到 `/drive/exceed`
 * （「登录设备超限」），于是「我的分享」永远读不到记录 —— 因为分享记录**只能**靠
 * 官方网页自己发的那次带 `x-signature` 的请求读回来（直连是死路，见 browser.ts 的注释）。
 *
 * 而阿里认的「设备」到底是什么？实测（`scripts/aliyun-device-probe.cjs`，跑真浏览器 + 真令牌）：
 *
 *   | run | `localStorage.cna`                   | 请求头 `x-device-id`                 |
 *   |-----|--------------------------------------|--------------------------------------|
 *   | 1   | 0f1e2d3c-4b5a-4968-8776-655443322110 | 0f1e2d3c-4b5a-4968-8776-655443322110 |
 *   | 2   | a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d | a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d |
 *   （表里是形状示例，不是实测那两台的真实 id —— 真实设备 id 属于账号数据，不进仓库。）
 *
 * 即：**设备身份 = 网页 localStorage 里的 `cna`（一个 UUID），`x-device-id` 与它逐字相等。**
 * 这个值由网页自己在本地生成后存下来；档案是空的时候（非持久档案的每一次启动）
 * 就生成一个新的 → 阿里那边就**多一台设备**。
 *
 * 所以本应用的浏览器档案**每重建一次就吃一个名额**：容器重启、`relaunchBrowser()`
 * 自愈、`clearProviderSession` 清 storage 都会触发。攒满 10 台后网页被顶到
 * `/drive/exceed`，分享记录就再也读不到了。
 *
 * ## 修法
 *
 * 不再让网页自己生成：由本模块在**数据卷**里持久化一个 UUID，每次注入网页登录令牌时
 * 把它一起写进 `localStorage.cna`。实测（同一份令牌、两次全新的非持久档案）：
 * 两次的 `x-device-id` 都等于钉住的那个值，设备清单只多了 **1** 台。
 *
 * 注意这里是**整机一个**身份（不是每个账号一个）：阿里的设备清单是**按账号**列的，
 * 而我们的隐藏窗口只有一个、`localStorage` 也按源共享 —— 一个浏览器 = 一台设备，
 * 与真人用浏览器登录多个账号的表现一致。
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 阿里认的设备身份就存在网页 localStorage 的这个 key 上（`x-device-id` 与它逐字相等）。 */
export const ALIYUN_DEVICE_STORAGE_KEY = "cna";

/** 只认标准 UUID：写进去一个畸形值会被网页覆盖掉，等于没钉。 */
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAliyunDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID_RE.test(value.trim());
}

/** 从文件内容/页面读回的原始字符串里取设备 id；不是合法 UUID 一律当"没有"。 */
export function parseAliyunDeviceId(raw: string | null | undefined): string | null {
  const value = String(raw ?? "").trim();
  return isAliyunDeviceId(value) ? value.toLowerCase() : null;
}

/** 同一路径只解析一次：磁盘写不进去时（只读挂载）也必须保证进程内拿到的是同一个值。 */
const deviceIdCache = new Map<string, string>();

/**
 * 取本机的阿里设备 id；没有就生成一个并落盘。**幂等**。
 *
 * 落盘失败（只读卷等）不抛异常：进程内缓存兜住，本次运行仍然只占一台设备。
 */
export function ensureAliyunDeviceId(file: string): string {
  const cached = deviceIdCache.get(file);
  if (cached) return cached;

  let existing: string | null = null;
  try {
    existing = parseAliyunDeviceId(readFileSync(file, "utf8"));
  } catch { /* 首次运行 / 文件被删 —— 走生成分支 */ }
  if (existing) {
    deviceIdCache.set(file, existing);
    return existing;
  }

  const created = randomUUID().toLowerCase();
  deviceIdCache.set(file, created);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${created}\n`, { encoding: "utf8" });
  } catch { /* 只读卷：进程内缓存仍然保证一致 */ }
  return created;
}

/** 测试用：清掉进程内缓存。 */
export function forgetAliyunDeviceIdCache(): void {
  deviceIdCache.clear();
}
