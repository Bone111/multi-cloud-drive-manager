/**
 * 「账号键」与「会话」的归属规则。
 *
 * 账号键形如 `${providerId}-${指纹}`（见 main.ts 的 saveCapturedAccount），所以键的第一段
 * 就是 providerId；会话负载自己也带 providerId。两者必须一致 —— 不一致就意味着凭据被写到了
 * 别人的账号上，继续用只会把 A 的令牌发给 B 的接口（表现为 HTTP 403「请重新登录」），或者
 * 更糟：把 B 的登录态整个覆盖掉。
 *
 * 2026-09-12 的夸克故障正是这么来的：restore 里 `activeSession` 先换、`restoredSessionKey`
 * 后换，中间夹着阿里云刷新令牌 + 两次导航（1~2 秒），并发的保存就把阿里云的会话写进了夸克的键。
 * 规则收在这个纯模块里，是为了让它有单测兜着，而不是散落在三处 if 里各写一遍。
 *
 * 刻意不 import types.js / electron：本模块要能在 vitest 里直接跑。
 */

export type SessionProviderId = "baidu" | "aliyun" | "quark" | "yun139";

/** 账号键 → 拥有它的网盘。键是 `${providerId}-${指纹}`，取第一段即可。 */
export function accountKeyOwner(accountKey: string): string {
  return accountKey.split("-")[0] || "";
}

/** 会话负载里的 providerId；解析不出来（含空值、非 JSON、缺字段）一律返回 null，按"用不了"处理。 */
export function sessionOwner(payload: string | null | undefined): string | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as { providerId?: unknown };
    const owner = parsed?.providerId;
    return typeof owner === "string" && owner ? owner : null;
  } catch {
    return null;
  }
}

/** 会话是否属于这家网盘。restore / 校验 / 启动自检用它拦下"键里存着别家凭据"的脏数据。 */
export function sessionBelongsToProvider(payload: string | null | undefined, providerId: string): boolean {
  return sessionOwner(payload) === providerId;
}

/** 会话是否属于这个账号键。保存前用它确认"要写回的会话"确实是这个账号的。 */
export function sessionBelongsToAccountKey(payload: string | null | undefined, accountKey: string): boolean {
  return sessionOwner(payload) === accountKeyOwner(accountKey);
}
