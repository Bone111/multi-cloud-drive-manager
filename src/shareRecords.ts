/**
 * "我的分享"列表的合并规则（纯逻辑，不依赖 React，可直接单测）。
 *
 * 刷新多个网盘账号时，各家的响应是**并发**到达的，而且到达顺序不固定。规则只有一条：
 * 一次响应只覆盖自己那个账号的行，别的账号已经拿到的记录必须原样保留；同一账号返回
 * 空列表时也要把它的旧行清掉（那正是"这条分享已经不存在了"的表达）。
 *
 * 这条规则必须靠"拿着当前的列表算下一份"来实现：若每个响应都基于**请求发起时**捕获的
 * 旧列表来拼，后到的响应会把自己看不到的、别的账号刚写入的行一起抹掉。
 */

import type { ShareCancelOutcome, ShareCancelTarget, ShareRecord } from "../electron/types";

/** 用某个账号的最新记录替换它在列表中的旧行，并按分享时间倒序排列。 */
export function mergeShareRecords(current: ShareRecord[], accountId: string, incoming: ShareRecord[]): ShareRecord[] {
  return [
    ...current.filter((record) => record.accountId !== accountId),
    ...incoming,
  ].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
}

/** 只保留仍然是本次刷新目标的账号的行（账号被移除/退出后不再显示它的记录）。 */
export function retainShareRecords(current: ShareRecord[], accountIds: string[]): ShareRecord[] {
  const keep = new Set(accountIds);
  return current.filter((record) => keep.has(record.accountId));
}

/**
 * 这条记录现在能不能"取消分享"。
 *
 * ⚠️ **已过期也必须能取消** —— 这是四家官方页面的实际行为：链接过了期，那条分享仍然
 * 挂在"我的分享"里占着位置，官方页面照样给"取消分享/删除"按钮，点了才从列表里消失。
 * 所以过期的分享不是"只能眼睁睁看着"，得让用户清掉它。
 *
 * 曾经这里只放行 `active`（`record.status === "active"`），结果是：分享一过期，操作列就
 * 从"取消分享"变成灰掉的"已过期"，用户只能回官网手动清理 —— 而官方明明是可以取消的。
 *
 * 判定用**白名单**而不是"只要不是已取消就行"：`unknown` 表示这条记录的 ID/状态没取全，
 * 拿它去发取消请求可能删错或静默失败，宁可不让点。
 * `canceled` 只是本地的即时反馈（官方列表里取消后就不再返回该条），刷新即消失。
 */
export function canCancelShareRecord(status: ShareRecord["status"]): boolean {
  return status === "active" || status === "expired";
}

/**
 * 「一键取消失效分享」要处理哪些行：**已过期**且能取消的。
 *
 * 只挑 `expired`，不挑 `active` —— 分享中的那些很可能还在被人用，一键清掉是破坏性的；
 * 失效链接才是纯粹的垃圾（打不开了，只剩个记录占着官方列表）。`unknown` 也不挑，
 * 理由同 canCancelShareRecord：状态没取全就别拿它去发删除请求。
 */
export function expiredShareTargets(records: ShareRecord[]): ShareRecord[] {
  return records.filter((record) => record.status === "expired" && canCancelShareRecord(record.status));
}

/**
 * 按「账号 + 网盘」归组，得到主进程要的批量目标。
 *
 * 一个账号只发一次 IPC：阿里/夸克的会话恢复要独占隐藏窗口导航（单次 1~2 秒），
 * 逐条发就等于为每条分享重新导航一次。组内保持传入顺序（列表本身的顺序），
 * 这样进度文案「正在取消 3/12 条」是同用户相熟的顺序。
 *
 * 同一个 accountId 理论上只属于一个网盘，但键仍带上 providerId 一起比对 ——
 * accountId 被写坏过一次（见 sessionOwnership），不能假设它一定和 provider 匹配。
 */
export function groupShareCancelTargets(records: ShareRecord[]): ShareCancelTarget[] {
  const groups = new Map<string, ShareCancelTarget>();
  for (const record of records) {
    const key = `${record.accountId}::${record.providerId}`;
    const group = groups.get(key);
    if (group) group.shareIds.push(record.id);
    else groups.set(key, { providerId: record.providerId, accountId: record.accountId, shareIds: [record.id] });
  }
  return [...groups.values()];
}

/**
 * 把批量取消的结果并回列表。
 *
 * 成功的标 `canceled`（保留那一行，用户能看见"哪几条被清了"，与单条取消的表现一致）；
 * 失败的**原样保留**，不标 canceled 也不清掉 —— 官方那边还在，界面就不能假装它没了，
 * 而且失败原因要在提示里点名（回到官网手动处理时得知道是哪几条）。
 */
export function applyShareCancelOutcome(records: ShareRecord[], outcome: ShareCancelOutcome): ShareRecord[] {
  const done = new Set(outcome.canceled.map((item) => `${item.accountId}::${item.shareId}`));
  if (!done.size) return records;
  return records.map((record) =>
    done.has(`${record.accountId}::${record.id}`) ? { ...record, status: "canceled" as const } : record);
}
