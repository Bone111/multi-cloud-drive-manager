/**
 * "我的分享"记录 → 界面字段的映射（纯逻辑，不依赖 Electron，可直接单测）。
 *
 * 三家网盘的分享记录虽然都带一个"文件名"，字段名却完全不同。用一条跨网盘的
 * `share_name || file_name || name || title || ...` 兜底链去猜，就会命中别的语义的
 * 字段。2026-09-12 用真实登录态实测（Cookie 直连，非凭记忆）：
 *
 *   GET https://pan.baidu.com/share/record?channel=chunlei&web=1&app_id=250528&clienttype=0
 *   { "shareId": 48074570920, "name": "0", "typicalPath": "/闲鱼/MobaXterm",
 *     "fsIds": [903515675809923], "ctime": 1789119638, "vCnt": 0, "dCnt": 0, "tCnt": 0, ... }
 *
 * 百度这条记录的 `name` 是字符串 "0"（占位值，不是文件名），真实名字只出现在
 * `typicalPath` 里：再列一次 `/闲鱼` 目录，确实存在名为 MobaXterm、fs_id 与
 * fsIds[0] 完全一致的目录 —— 说明 basename(typicalPath) 就是该分享的内容名。
 *
 * 旧代码的兜底链命中 `name`，"我的分享"的"文件"列因此整列显示 0。
 * 所以这里按网盘分别取字段：百度只认 typicalPath，且绝不回退到 name（数字占位）。
 */

import type { ProviderId } from "./types.js";

/** 记录里确实没有名字时才用的占位文案。 */
export const UNKNOWN_SHARE_NAME = "未命名分享";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 纯数字、"0"、"-" 之类的占位串不能当文件名。 */
function isPlaceholderName(value: string): boolean {
  return value === "" || /^[-–—0]+$/.test(value) || /^\d+$/.test(value);
}

/**
 * 百度只给整条路径（`typicalPath`），不给单独的文件名：取最后一段。
 * 兼容 Windows 风格的分隔符，避免形如 "C:\a\b" 的记录被当成整个路径显示。
 */
export function shareFileNameFromPath(path: unknown): string | undefined {
  const raw = text(path);
  if (!raw) return undefined;
  const normalized = raw.replace(/[\\/]+$/, "");
  if (!normalized) return undefined;
  const name = normalized.slice(Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\")) + 1).trim();
  return name || undefined;
}

/**
 * 分享记录里的"文件"列文案。
 *
 * 百度：typicalPath 是唯一可信来源（`name` 是 "0" 这种占位）。
 * 移动云盘：文件名是 `lkName`（分享管理页的列定义 prop 就是它），通用兜底链里
 *           `share_name / file_name / name / title` 一个都不命中，所以必须单独取。
 * 阿里/夸克：保持原来的字段链不变，避免动到已经正确的显示。
 */
export function shareRecordFileName(providerId: ProviderId, item: any): string {
  if (providerId === "baidu") {
    const fromPath = shareFileNameFromPath(item?.typicalPath);
    if (fromPath) return fromPath;
    const name = text(item?.name);
    return isPlaceholderName(name) ? UNKNOWN_SHARE_NAME : name;
  }
  if (providerId === "yun139") {
    // `lkName` 是列表接口的字段；好友分享/旧记录可能给 `linkName`，
    // 创建接口回的是 `dedicatedName` —— 三个都取，取不到才用占位文案。
    const name = text(item?.lkName) || text(item?.linkName) || text(item?.dedicatedName);
    return name || UNKNOWN_SHARE_NAME;
  }
  return String(item?.share_name || item?.share_title || item?.file_name || item?.name || item?.title || item?.server_filename || UNKNOWN_SHARE_NAME);
}

/**
 * 浏览数。百度用 `vCnt`（`dCnt` 是下载数、`tCnt` 是转存数），用通用键取永远是 0。
 * 移动云盘用 `brwTimes`（同表里 `dlTimes` 是下载次数、`svTimes` 是转存次数）。
 */
export function shareRecordViewCount(providerId: ProviderId, item: any): number {
  const raw = providerId === "baidu"
    ? item?.vCnt
    : providerId === "yun139"
      ? item?.brwTimes
      : item?.view_count ?? item?.views ?? item?.browse_count ?? item?.visit_count ?? item?.browseCount;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 分享记录的**提取码**。
 *
 * 2026-09-12 用真实登录态直连 `GET https://pan.baidu.com/share/record` 实测，
 * 百度这条记录里提取码的字段名是 **`passwd`**，不是 `pwd` / `share_pwd`：
 *
 *   { "shareId": 48074570920, "shorturl": "1gXHuezzscIu2_wriGrX5Uw",
 *     "passwd": "", "public": 0, "typicalPath": "/闲鱼/MobaXterm", ... }
 *
 * 旧代码的键链是 `share_pwd / sharePWD / sharePwd / pwd / password`，**没有
 * `passwd`**，所以百度分享的提取码永远取不到，界面上只能显示"云盘未返回"。
 * 夸克同理：它的字段叫 `passcode`（与创建分享时的入参同名）。
 *
 * ⚠️ 光有正确的键名还不够：`/share/record` **必须带 `is_batch=1`** 才会把 `passwd`
 * 填上真实值，否则恒为空串 —— 详见 `baiduWeb.ts` 的 `baiduShareRecordUrl()`。
 * 2026-09-12 曾因请求漏了这个参数，把"百度不给提取码"误判成服务端行为。
 *
 * 空串是"这条分享没有提取码"的合法表达（公开分享 / 已被服务端清空），
 * 按 `undefined` 处理，由界面明说"无提取码"，绝不编一个出来。
 */
const SHARE_PASSWORD_KEYS: Record<ProviderId, string[]> = {
  baidu: ["passwd", "share_pwd", "sharePwd", "pwd"],
  quark: ["passcode", "share_pwd", "sharePwd", "password"],
  aliyun: ["share_pwd", "sharePWD", "sharePwd", "passwd"],
  // 移动云盘的提取码字段是 `passwd`（分享管理页判断"要不要显示提取码"时读的就是它）。
  yun139: ["passwd", "share_pwd", "passcode", "password"],
};

/**
 * 有些接口不单给提取码，只给一条**已经把码拼进去的链接** —— 百度官方界面上的
 * "复制链接及提取码"就是这个形态：`https://pan.baidu.com/s/1xxx?pwd=abcd`。
 * 记录里 `passwd` 为空但链接带 `?pwd=` 时，码其实就在手上，别白白显示成"无"。
 */
const SHARE_PASSWORD_URL_KEYS = ["share_url", "shareUrl", "url", "link", "shortlink", "short_url"];

function passwordFromUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.includes("?")) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  for (const key of ["pwd", "passcode", "share_pwd"]) {
    const found = url.searchParams.get(key);
    if (found && found.trim()) return found.trim();
  }
  return undefined;
}

export function shareRecordPassword(providerId: ProviderId, item: any): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  // 移动云盘：好友分享（pubType 2）不对外给提取码，官方界面在这种情况下也不展示，
  // 所以即使记录里有 passwd 也不能显示，否则用户会照着复制一个用不上的码。
  if (providerId === "yun139" && Number(item.pubType) === 2) return undefined;
  for (const key of SHARE_PASSWORD_KEYS[providerId] || []) {
    const value = item[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of SHARE_PASSWORD_URL_KEYS) {
    const fromUrl = passwordFromUrl(item[key]);
    if (fromUrl) return fromUrl;
  }
  return undefined;
}

/**
 * 时间戳/时间串 → ISO。四家给的形态不同：
 *   百度 /share/record 的 ctime、lastExpireTime 是**秒**级整数；
 *   夸克 share/mypage/detail 的 created_at、expired_at 是**毫秒**级整数；
 *   阿里 share_link/list 的 expiration 是 ISO 串；
 *   移动云盘是 **`YYYYMMDDHHmmss` 紧凑串**（如 `20260904034537`），既不是秒也不是毫秒。
 * 小于 1e10 的数字按秒解释（秒级时间戳要到 2286 年才用满 1e10）。
 */
export function shareRecordDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  // 0 / 负数不是"有意义的时刻"：夸克就用 0 表示"没有期限"，
  // 若直接 new Date(0) 会显示成 1970 年，比不显示更糟。
  if (typeof value === "number" && (!Number.isFinite(value) || value <= 0)) return undefined;
  if (typeof value === "string" && (value.trim() === "" || /^0+$/.test(value.trim()))) return undefined;
  const compact = parseCompactDateTime(value);
  if (compact) return compact;
  const numeric = typeof value === "number" || /^\d+$/.test(String(value));
  const date = new Date(numeric ? Number(value) * (Number(value) < 10_000_000_000 ? 1000 : 1) : String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * `YYYYMMDDHHmmss`（14 位）→ ISO。
 *
 * ⚠️ 不识别它会被下面那条通用数字分支当成**毫秒时间戳**：`20260904034537` 于是变成
 * 2612 年 —— "我的分享"里移动云盘的"分享时间/到期时间"整列显示 2612 年。
 *
 * 按**本地时间**解释：服务端给的是它自己时区的墙上时间（网页直接把原串格式化后展示，
 * 不做时区换算），本机在 +08 时区时两者一致。用 `new Date(y, m, d, ...)` 而不是
 * `Date.parse("2026-09-04 03:45:37")`，后者在部分运行时不接受空格分隔。
 */
function parseCompactDateTime(value: unknown): string | undefined {
  const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d{14}$/.test(raw)) return undefined;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6));
  const day = Number(raw.slice(6, 8));
  const hour = Number(raw.slice(8, 10));
  const minute = Number(raw.slice(10, 12));
  const second = Number(raw.slice(12, 14));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(year, month - 1, day, hour, minute, second);
  // 回读校验：`20260231` 这种会被 Date 顺延到 3 月，说明不是合法日期，交回通用分支。
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** 分享记录的到期语义。 */
export type ShareExpiry = {
  /** dated=接口给了明确到期时刻；permanent=服务端标为长期/永久有效；unknown=接口没提供。 */
  kind: "dated" | "permanent" | "unknown";
  /** kind === "dated" 时的到期时刻（ISO）。 */
  at?: string;
  /**
   * 服务端标的是"长期"策略，但仍然给了一个硬性到期时刻 —— 百度就是这样：
   * 长期分享被实体化成"创建时间 + 365 天"。界面照实显示这个日期，同时用该标记说明是长期策略。
   */
  longTerm?: boolean;
};

/**
 * 到期信息。同样按网盘分别取字段（实测结果，不是猜的）：
 *
 *  百度 GET /share/record
 *    { "expiredType": 0, "ctime": 1789119638, "lastExpireTime": 1820655638 }
 *    —— 差正好 31536000 秒 = 365 天；另一条独立接口
 *    GET /api/shorturlinfo?shorturl=1gXHuezzscIu2_wriGrX5Uw 对同一条分享返回
 *    { "expired_type": 365, "expire_days": 365 }，两条接口完全吻合。
 *    所以 lastExpireTime 是服务端真实的到期时刻，expiredType 0 表示"长期"策略。
 *  夸克 GET share/mypage/detail
 *    { "expired_type": 4, "expired_days": 30, "expired_at": 1791734399000 }   // 毫秒
 *    expired_type 的枚举与 shareParams.ts（创建分享用的那份）一致：1=永久、2=1天、3=7天、4=30天。
 *  阿里 share_link/list
 *    expiration 是 ISO 串，长期分享该字段为空串。这条路径只能靠页面抓包，
 *    没有第二条独立接口可交叉验证，所以"字段不存在"时如实返回 unknown，不猜成"永久"。
 */
export function shareRecordExpiry(providerId: ProviderId, item: any): ShareExpiry {
  if (providerId === "baidu") {
    const at = shareRecordDate(item?.lastExpireTime);
    const longTerm = Number(item?.expiredType) === 0;
    if (at) return { kind: "dated", at, longTerm };
    return longTerm ? { kind: "permanent" } : { kind: "unknown" };
  }
  if (providerId === "quark") {
    if (Number(item?.expired_type) === 1) return { kind: "permanent" };
    const at = shareRecordDate(item?.expired_at);
    return at ? { kind: "dated", at } : { kind: "unknown" };
  }
  if (providerId === "yun139") {
    // 分享管理页对每条记录都算 `surplusTime = S(expireTime)`（仅在 expireTime 有值时才算），
    // 永久分享因此是"没有 expireTime"而不是某个哨兵值。是否已失效另有 `isOutLinkInvalid`
    // （0 = 有效），由 browser.ts 的 shareRecordStatus 判 —— 两条信息不混用。
    const at = shareRecordDate(item?.expireTime);
    if (at) return { kind: "dated", at };
    const declared = item !== null && typeof item === "object" && "expireTime" in item;
    return declared ? { kind: "permanent" } : { kind: "unknown" };
  }
  const at = shareRecordDate(item?.expiration) ?? shareRecordDate(item?.expire_time) ?? shareRecordDate(item?.expired_at);
  if (at) return { kind: "dated", at };
  // 字段在、但值为空（"" / null）＝ 这条分享没有固定期限；字段整个不存在则视为"没给"。
  const declared = item !== null && typeof item === "object" && "expiration" in item;
  return declared ? { kind: "permanent" } : { kind: "unknown" };
}
