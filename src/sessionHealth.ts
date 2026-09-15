/**
 * 账号登录态与界面提示的一致性。
 *
 * 起因是一次真实的矛盾：提示卡说「这个账号的登录状态已经失效」，顶栏四个网盘
 * 胶囊和账号池却全是绿的。日志（`logs/app.log`）显示 19:15 起夸克的文件列表
 * 连续失败（`files_ipc_error` / `account_validation status:"error"`），21:16 起
 * 又恢复成 connected —— 但那条 19:15 的告警一直挂在屏幕上，因为：
 *
 *   1. 各个 catch 只 `setNotice(原文)`，**从不改账号状态**，所以账号池看不出
 *      是哪一家失效，用户也没有「重新登录」的入口；
 *   2. warn 类提示不自动消失，也没有任何「账号恢复后清掉旧告警」的机制。
 *
 * 这里把这两件事收成纯函数，便于测试；App.tsx 只负责调用。
 */

import type { Account, ProviderId } from "../electron/types";

export type AccountHealth = {
  total: number;
  connected: number;
  /** 网盘让凭据作废了（需要重新登录）。 */
  expired: number;
  /** 校验请求本身没成功（网络/平台临时故障，未必真的失效）。 */
  error: number;
};

/** 某一家网盘下的账号健康度。顶栏胶囊与账号池卡片共用同一套口径，避免两处口径打架。 */
export function accountHealth(accounts: Account[], providerId: ProviderId): AccountHealth {
  const owned = accounts.filter((account) => account.providerId === providerId);
  return {
    total: owned.length,
    connected: owned.filter((account) => account.status === "connected").length,
    expired: owned.filter((account) => account.status === "expired").length,
    error: owned.filter((account) => account.status === "error").length,
  };
}

/** 需要重新登录的账号数：expired 和 error 都进不去，都算。 */
export function needsRelogin(health: AccountHealth): number {
  return health.expired + health.error;
}

/**
 * 把 ids 里的账号标成「登录已失效」，其它账号原样返回。
 *
 * 已经是 expired 的不动 `updatedAt`：连续失败时不该把时间戳一遍遍刷新，
 * 否则「什么时候开始失效的」就查不出来了。
 */
export function expireAccounts(accounts: Account[], ids: Iterable<string>, at: string): Account[] {
  const target = new Set(ids);
  if (!target.size) return accounts;
  return accounts.map((account) => {
    if (!target.has(account.id) || account.status === "expired") return account;
    return { ...account, status: "expired" as const, updatedAt: at };
  });
}

/**
 * 丢掉属于这些账号的提示。
 *
 * 账号重新连上以后，之前那条「登录已失效」就不该再挂着 —— 界面上一半说失效、
 * 一半说已连接，用户没法判断该信哪个。只有登录态类提示会带 `accountId`
 * （见 diagnostics.ts 的 Notice），普通提示不受影响。
 */
export function dropAccountNotices<T extends { accountId?: string }>(notices: T[], accountIds: Iterable<string>): T[] {
  const target = new Set(accountIds);
  if (!target.size) return notices;
  return notices.filter((notice) => !notice.accountId || !target.has(notice.accountId));
}

/**
 * 登录态失效提示的标题。点名到「哪家网盘 · 哪个账号」，因为原来只写
 * 「这个账号」时，用户在多账号情况下根本不知道该去重新登录哪一个。
 */
export function sessionNoticeTitle(providerName: string, accountLabel: string, kind: "expired" | "error" = "expired"): string {
  const label = accountLabel ? `${providerName}「${accountLabel}」` : providerName;
  return kind === "expired" ? `${label}的登录状态已失效` : `${label}的状态校验没有成功`;
}
