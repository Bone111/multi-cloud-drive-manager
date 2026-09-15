import { quarkDownloadUserAgent } from "./quarkDownload.js";

/**
 * 源文件直链的**请求头策略**：一家一条，禁止默认值。
 *
 * 直链落在各家自己的 CDN/对象存储上，而它们会按"来源页"校验请求：
 * 阿里的 bucket 直接挂了 referer 白名单（发错家 → 403 `AccessDenied:
 * You are denied by bucket referer policy`），夸克/移动的 OSS 回调同理。
 *
 * ⚠️ 历史上两次转存故障都是这一处引起的，都是"用了别家的 referer"：
 *   - 夸克：曾经发百度的 referer；
 *   - 阿里：`sourceDownloadReferer` 收敛之前，三元表达式只特判了 yun139 与 quark，
 *     阿里落进 else 拿到百度的 referer → 阿里作为源时**必然 403**。
 * 所以这里用 `Record<ProviderId, string>`（**没有可选、没有兜底分支**）：
 * 新增网盘时类型检查会直接报错，逼着显式写一条，而不是静默继承一个错的。
 */
export type SourceDownloadProviderId = "baidu" | "aliyun" | "quark" | "yun139";

export const sourceDownloadReferers: Record<SourceDownloadProviderId, string> = {
  baidu: "https://pan.baidu.com/disk/main",
  // 实测（2026-09-13）：alipan / aliyundrive 两个来源页都放行，百度 referer 被拒。
  aliyun: "https://www.alipan.com/",
  quark: "https://pan.quark.cn/",
  yun139: "https://yun.139.com/",
};

export function sourceDownloadReferer(providerId: SourceDownloadProviderId): string {
  return sourceDownloadReferers[providerId];
}

/**
 * 哪些网盘的直链**必须**带会话 cookie。
 *
 * 百度：CDN 上不带 cookie 一律 403 `31045 user not exists`（Cookie 还得按直链主机筛域）。
 * 夸克：会话 cookie 之外还要追加下载接口本次下发的 `__puus`（见 quarkDownload.ts）。
 * 阿里 / 移动：直链是纯签名 URL，实测裸请求（只带 UA）即 200 —— 不要顺手加，属于无谓的凭据外泄。
 */
export function sourceDownloadNeedsSessionCookie(providerId: SourceDownloadProviderId): boolean {
  return providerId === "baidu" || providerId === "quark";
}

/**
 * 直链请求的 User-Agent 候选，按顺序重试。
 *
 * 百度：dlink 只认客户端标识，浏览器 UA 会被拒（error_code 31326）。
 * 夸克：必须伪装成 PC 客户端，否则大文件回 400 `23018 download file size limit`（见 quarkDownload.ts）。
 * 阿里 / 移动：普通浏览器 UA 即可。
 */
export function sourceDownloadUserAgents(providerId: SourceDownloadProviderId): string[] {
  if (providerId === "baidu") return ["pan.baidu.com", "netdisk;2.2.51.6;netdisk;10.0.63;PC;android-android"];
  if (providerId === "quark") return [quarkDownloadUserAgent];
  return ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36"];
}

/**
 * 从各家五花八门的响应里挑出直链。
 *
 * ⚠️ 百度的 `locatedownload`（filemetas 失败后的兜底策略）回的是
 * `{ timestamp, client_ip, urls: [{ url }] }` —— 一个**数组**。
 * 2026-09-13 实测：旧实现只认 `dlink / download_url / downloadUrl / url`，
 * 读不到 `urls[0].url` → `baiduLocateDownloadUrl` **每次都抛"未返回下载地址"**，
 * 于是"兜底策略"实际是死代码：filemetas 一旦偶发失败（实测 errno 12）就整单转存失败。
 */
export function sourceDownloadUrlFrom(data: any): string | undefined {
  const values = [data, data?.data, data?.result, data?.dlink?.[0], data?.list?.[0], data?.items?.[0], data?.urls?.[0], data?.data?.[0], data?.data?.dlink?.[0], data?.data?.list?.[0], data?.data?.urls?.[0]];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    for (const key of ["dlink", "download_url", "downloadUrl", "url"]) {
      if (typeof value[key] === "string" && value[key].startsWith("http")) return value[key];
    }
  }
  return undefined;
}

function firstTag(text: string, tag: string): string {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return match ? match[1].trim() : "";
}

/** 字节数的可读写法（主进程侧，界面另有 src/format.ts）。 */
export function formatByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * 「接口回 200 但没给直链」时的话术。
 *
 * 这类失败**不是**登录态问题，也不是网络问题，而是账号权益的大小上限：
 *   - 阿里：非会员只能取到 100 MB 以内文件的直链，超过就回 200 + `url: ""`
 *     （实测 88.4 MB 可以、240.3 MB 不行）。
 *   - 夸克：免费/体验账号单文件下载上限约 50 MB（实测 49.9 MB 可以、53.2 MB 被拒）。
 * 点名文件与大小，用户才知道是哪个文件、以及为什么。
 */
export function sourceDownloadMissingUrlMessage(providerId: SourceDownloadProviderId, fileName: string, size?: number): string {
  const readable = formatByteSize(size);
  const label = `“${fileName}”${readable ? `（${readable}）` : ""}`;
  if (providerId === "aliyun") {
    return `阿里云盘没有返回下载链接：${label} 超过了账号的下载大小上限，阿里云盘对非会员只发放 100 MB 以内文件的直链（接口回 200 但 url 为空，实测 88.4 MB 可以、240.3 MB 不行）。`;
  }
  if (providerId === "quark") {
    return `夸克网盘没有返回下载链接：${label} 被单文件下载大小限制挡回，免费/体验账号大约 50 MB 起就取不到直链（实测 49.9 MB 可以、53.2 MB 被拒）。`;
  }
  return `${providerId} 没有返回下载链接：${label}。`;
}

/**
 * 把失败响应体翻译成一句能定位问题的话。
 *
 * 四家的直链都落在对象存储上，失败时回的不是 JSON：阿里/夸克回 XML
 * （`<Code>AccessDenied</Code><Message>You are denied by bucket referer policy.</Message>`），
 * 百度回 JSON。以前这里只认 JSON、其余一律 `HTTP 403` —— 用户和排查的人
 * 都看不出到底是 referer 策略、签名过期还是权限不足。
 */
export function sourceDownloadFailureMessage(contentType: string, body: string, status: number): string {
  const text = (body || "").trim();
  if (/xml/i.test(contentType) || text.startsWith("<")) {
    const detail = [firstTag(text, "Code"), firstTag(text, "Message")].filter(Boolean).join(": ");
    if (detail) return `HTTP ${status}（${detail}）`;
  }
  if (/json/i.test(contentType) || text.startsWith("{")) {
    try {
      const data = JSON.parse(text);
      const detail = data?.error_msg || data?.errmsg || data?.message || data?.error;
      if (detail) return `HTTP ${status}（${String(detail).slice(0, 200)}）`;
    } catch { /* 不是合法 JSON → 退回裸状态码 */ }
  }
  return `HTTP ${status}`;
}
