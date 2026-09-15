import { describe, expect, it } from "vitest";
import { accountHealth, dropAccountNotices, expireAccounts, needsRelogin, sessionNoticeTitle } from "../src/sessionHealth";
import type { Account, ProviderId } from "../electron/types";

const account = (
  id: string,
  providerId: ProviderId,
  status: Account["status"] = "connected",
  updatedAt = "2026-09-11T19:00:00.000Z",
): Account => ({
  id,
  providerId,
  displayName: `${providerId}-${id}`,
  status,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt,
});

describe("accountHealth / needsRelogin", () => {
  it("只统计该网盘的账号，四家互不干扰", () => {
    const accounts = [
      account("q1", "quark"),
      account("q2", "quark", "expired"),
      account("b1", "baidu"),
      account("a1", "aliyun", "error"),
    ];
    expect(accountHealth(accounts, "quark")).toEqual({ total: 2, connected: 1, expired: 1, error: 0 });
    expect(accountHealth(accounts, "baidu")).toEqual({ total: 1, connected: 1, expired: 0, error: 0 });
    expect(accountHealth(accounts, "aliyun")).toEqual({ total: 1, connected: 0, expired: 0, error: 1 });
    // 一个账号都没连过的网盘：全 0，不能出现 undefined 让界面渲染成 NaN
    expect(accountHealth(accounts, "yun139")).toEqual({ total: 0, connected: 0, expired: 0, error: 0 });
  });

  it("expired 和 error 都要算进「需要重新登录」", () => {
    expect(needsRelogin({ total: 3, connected: 1, expired: 1, error: 1 })).toBe(2);
    expect(needsRelogin({ total: 1, connected: 1, expired: 0, error: 0 })).toBe(0);
  });
});

describe("expireAccounts", () => {
  it("只改指定的那一个账号，其它账号连引用都不变", () => {
    const accounts = [account("q1", "quark"), account("b1", "baidu")];
    const next = expireAccounts(accounts, ["q1"], "2026-09-11T19:15:00.000Z");
    expect(next[0].status).toBe("expired");
    expect(next[0].updatedAt).toBe("2026-09-11T19:15:00.000Z");
    // 没被点名的账号保持同一个对象引用，避免整棵状态树被无意义地重建
    expect(next[1]).toBe(accounts[1]);
  });

  it("已经是 expired 的账号不再刷新 updatedAt —— 否则查不出「什么时候开始失效的」", () => {
    const stale = account("q1", "quark", "expired", "2026-09-11T19:15:00.000Z");
    const next = expireAccounts([stale], ["q1"], "2026-09-11T21:00:00.000Z");
    expect(next[0]).toBe(stale);
  });

  it("空集合直接原样返回，不做无谓的数组重建", () => {
    const accounts = [account("q1", "quark")];
    expect(expireAccounts(accounts, [])).toBe(accounts);
  });

  it("error 账号也会被标成 expired：真正的失效优先于「校验没成功」", () => {
    const next = expireAccounts([account("q1", "quark", "error")], ["q1"], "2026-09-11T19:15:00.000Z");
    expect(next[0].status).toBe("expired");
  });
});

describe("dropAccountNotices", () => {
  const notice = (id: string, accountId?: string) => ({ id, accountId });

  it("账号恢复连接后，属于它的旧失效提示必须消失", () => {
    const notices = [notice("n1", "q1"), notice("n2", "b1")];
    expect(dropAccountNotices(notices, ["q1"]).map((item) => item.id)).toEqual(["n2"]);
  });

  it("没带 accountId 的普通提示不受影响", () => {
    const notices = [notice("n1"), notice("n2", "q1")];
    expect(dropAccountNotices(notices, ["q1"]).map((item) => item.id)).toEqual(["n1"]);
  });

  it("没有要清理的账号时返回原数组", () => {
    const notices = [notice("n1", "q1")];
    expect(dropAccountNotices(notices, [])).toBe(notices);
  });
});

describe("sessionNoticeTitle", () => {
  it("点名到具体账号，不再只说「这个账号」", () => {
    expect(sessionNoticeTitle("夸克网盘", "夸父6314")).toBe("夸克网盘「夸父6314」的登录状态已失效");
  });

  it("拿不到账号昵称时退回只写网盘名，不留一个空括号", () => {
    expect(sessionNoticeTitle("百度网盘", "")).toBe("百度网盘的登录状态已失效");
  });

  it("校验请求本身失败（未必真失效）用另一种说法，不误导用户去重新登录", () => {
    expect(sessionNoticeTitle("阿里云盘", "159***604", "error")).toBe("阿里云盘「159***604」的状态校验没有成功");
  });
});
