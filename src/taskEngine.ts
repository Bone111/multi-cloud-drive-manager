import type { ShareRecord, ShareResult, TaskStatus } from "../electron/types";

export const retryableErrors = new Set(["network", "timeout", "rate_limit", "server"]);

export function nextStatus(current: TaskStatus, event: "start" | "pause" | "resume" | "success" | "failure" | "cancel"): TaskStatus {
  if (event === "cancel") return "canceled";
  if (event === "pause" && (current === "running" || current === "retrying")) return "paused";
  if (event === "resume" && current === "paused") return "running";
  if (event === "start" && current === "queued") return "running";
  if (event === "success" && (current === "running" || current === "retrying")) return "succeeded";
  if (event === "failure" && (current === "running" || current === "retrying")) return "failed";
  return current;
}

export function aggregateTargetStatuses(statuses: TaskStatus[]): TaskStatus {
  if (!statuses.length || statuses.every((status) => status === "queued")) return "queued";
  if (statuses.every((status) => status === "succeeded")) return "succeeded";
  if (statuses.every((status) => status === "canceled")) return "canceled";
  if (statuses.some((status) => status === "running" || status === "retrying" || status === "paused")) return "running";
  if (statuses.some((status) => status === "succeeded")) return "partial_failed";
  return "failed";
}

/**
 * 分享链接 + 提取码拼成一行可粘贴的文本。
 *
 * 没有提取码时**只给链接**：原来固定拼一句"提取码：云盘未返回"，粘贴出去
 * 对方看到的就是这句废话，等于把"我们没拿到"当成内容发出去了。公开分享本来
 * 就没有提取码，直接给链接才是对的。
 */
export function formatShareLine(url: string, password?: string): string {
  return password ? `${url}丨提取码：${password}` : url;
}

/** 比较链接是否指向同一条分享：去掉查询串/锚点/尾斜杠，域名大小写不敏感。 */
function shareUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

/**
 * 官方记录里没给提取码时，用本地"创建分享"时拿到的那个补上。
 *
 * 百度的 `/share/record` 是**唯一**能免费拿到提取码的接口（字段名 `passwd`，
 * 且请求必须带 `is_batch=1`，见 `baiduWeb.ts`），但它并不总是给：公开分享、
 * 分享被服务端清空、或这条记录压根不是本机创建的，都会是空串。
 * 而本机创建分享时接口是把提取码明确回传过的（ShareResult.password），
 * 所以按链接把两份数据合起来，用户刚建完分享就能看到真实提取码。
 *
 * 只按**完全相同的链接**匹配：不同链接的提取码绝不互相串用。
 */
export function withLocalSharePasswords(records: ShareRecord[], results: ShareResult[]): ShareRecord[] {
  if (!records.length || !results.length) return records;
  const known = new Map<string, string>();
  for (const result of results) {
    if (result.status === "succeeded" && result.url && result.password) known.set(shareUrlKey(result.url), result.password);
  }
  if (!known.size) return records;
  return records.map((record) => {
    if (record.password || !record.url) return record;
    const local = known.get(shareUrlKey(record.url));
    return local ? { ...record, password: local } : record;
  });
}
