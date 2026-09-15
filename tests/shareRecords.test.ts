import { describe, expect, it } from "vitest";
import { applyShareCancelOutcome, canCancelShareRecord, expiredShareTargets, groupShareCancelTargets, mergeShareRecords, retainShareRecords } from "../src/shareRecords";
import type { ShareRecord } from "../electron/types";

const record = (accountId: string, id: string, createdAt?: string): ShareRecord => ({
  id, accountId, providerId: "baidu", fileName: `${accountId}-${id}`, status: "active", createdAt,
});

describe("mergeShareRecords", () => {
  it("并发到达时只覆盖自己账号的行，别的账号已拿到的记录不会被抹掉", () => {
    // 百度先到
    let list = mergeShareRecords([], "baidu-1", [record("baidu-1", "b1", "2026-09-12T01:00:00.000Z")]);
    // 阿里后到 —— 它拿到的 current 里已经有百度的行了
    list = mergeShareRecords(list, "aliyun-1", [record("aliyun-1", "a1", "2026-09-12T02:00:00.000Z")]);
    expect(list.map((item) => item.id)).toEqual(["a1", "b1"]);
  });

  it("如果每个响应都基于请求发起时的旧列表拼接，先到的结果会被吞掉（回归护栏）", () => {
    const requestTimeSnapshot: ShareRecord[] = [];
    const baidu = mergeShareRecords(requestTimeSnapshot, "baidu-1", [record("baidu-1", "b1")]);
    // 模拟错误实现：阿里的响应也用 requestTimeSnapshot（空的）来拼
    const wrong = mergeShareRecords(requestTimeSnapshot, "aliyun-1", [record("aliyun-1", "a1")]);
    expect(wrong.some((item) => item.id === "b1")).toBe(false);
    // 正确实现：基于"当前列表"拼，百度那条仍在
    const right = mergeShareRecords(baidu, "aliyun-1", [record("aliyun-1", "a1")]);
    expect(right.some((item) => item.id === "b1")).toBe(true);
  });

  it("同一账号返回空列表 = 它的分享都没了，要清掉自己的旧行", () => {
    const list = mergeShareRecords(
      [record("baidu-1", "b1"), record("baidu-1", "b2"), record("aliyun-1", "a1")],
      "baidu-1",
      [],
    );
    expect(list.map((item) => item.id)).toEqual(["a1"]);
  });

  it("同一账号重复刷新不会累积重复行", () => {
    const once = mergeShareRecords([], "baidu-1", [record("baidu-1", "b1", "2026-09-12T01:00:00.000Z")]);
    const twice = mergeShareRecords(once, "baidu-1", [record("baidu-1", "b1", "2026-09-12T01:00:00.000Z")]);
    expect(twice).toHaveLength(1);
  });

  it("按分享时间倒序；没有时间的排在最后而不是抛错", () => {
    const list = mergeShareRecords([], "baidu-1", [
      record("baidu-1", "old", "2026-09-01T00:00:00.000Z"),
      record("baidu-1", "none"),
      record("baidu-1", "new", "2026-09-12T00:00:00.000Z"),
    ]);
    expect(list.map((item) => item.id)).toEqual(["new", "old", "none"]);
  });
});

describe("retainShareRecords", () => {
  it("账号被移除 / 退出后，它的记录不再显示", () => {
    const list = [record("baidu-1", "b1"), record("aliyun-1", "a1")];
    expect(retainShareRecords(list, ["aliyun-1"]).map((item) => item.id)).toEqual(["a1"]);
    expect(retainShareRecords(list, [])).toEqual([]);
  });
});

const share = (
  accountId: string,
  id: string,
  status: ShareRecord["status"],
  providerId: ShareRecord["providerId"] = "baidu",
): ShareRecord => ({ id, accountId, providerId, fileName: `${accountId}-${id}`, status });

describe("expiredShareTargets（一键取消的挑选手则）", () => {
  it("只挑已过期的：分享中的链接可能还在被人用，不能被顺手清掉", () => {
    const list = [
      share("baidu-1", "b1", "active"),
      share("baidu-1", "b2", "expired"),
      share("aliyun-1", "a1", "expired"),
      share("quark-1", "q1", "canceled"),
      share("quark-1", "q2", "unknown"),
    ];
    expect(expiredShareTargets(list).map((item) => item.id)).toEqual(["b2", "a1"]);
  });

  it("没有失效分享时返回空数组（界面据此禁用按钮）", () => {
    expect(expiredShareTargets([share("baidu-1", "b1", "active")])).toEqual([]);
  });
});

describe("groupShareCancelTargets（一个账号一次 IPC）", () => {
  it("同一个账号的多条合并成一次请求，顺序保持传入顺序", () => {
    const groups = groupShareCancelTargets([
      share("baidu-1", "b1", "expired", "baidu"),
      share("aliyun-1", "a1", "expired", "aliyun"),
      share("baidu-1", "b2", "expired", "baidu"),
    ]);
    expect(groups).toEqual([
      { providerId: "baidu", accountId: "baidu-1", shareIds: ["b1", "b2"] },
      { providerId: "aliyun", accountId: "aliyun-1", shareIds: ["a1"] },
    ]);
  });

  it("accountId 相同的不同网盘不会被并成一组（accountId 曾被写坏过，不能假设它和 provider 匹配）", () => {
    const groups = groupShareCancelTargets([
      share("dup", "b1", "expired", "baidu"),
      share("dup", "q1", "expired", "quark"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.providerId)).toEqual(["baidu", "quark"]);
  });
});

describe("applyShareCancelOutcome（把批量结果并回列表）", () => {
  it("成功的标 canceled，失败的保持原样（官方那边还在，界面不能假装它没了）", () => {
    const list = [share("baidu-1", "b1", "expired"), share("baidu-1", "b2", "expired"), share("aliyun-1", "a1", "expired")];
    const next = applyShareCancelOutcome(list, {
      canceled: [{ accountId: "baidu-1", shareId: "b1" }, { accountId: "aliyun-1", shareId: "a1" }],
      failures: [{ accountId: "baidu-1", providerId: "baidu", shareId: "b2", message: "取消分享失败：不存在" }],
    });
    expect(next.map((item) => item.status)).toEqual(["canceled", "expired", "canceled"]);
  });

  it("按 accountId + id 一起比对：别的账号的同名 ID 不能被误标", () => {
    const list = [share("baidu-1", "x", "expired", "baidu"), share("aliyun-1", "x", "expired", "aliyun")];
    const next = applyShareCancelOutcome(list, { canceled: [{ accountId: "baidu-1", shareId: "x" }], failures: [] });
    expect(next.map((item) => item.status)).toEqual(["canceled", "expired"]);
  });

  it("空结果不产生新数组（避免无谓的重渲染）", () => {
    const list = [share("baidu-1", "b1", "expired")];
    expect(applyShareCancelOutcome(list, { canceled: [], failures: [] })).toBe(list);
  });
});

describe("canCancelShareRecord", () => {
  it("已过期也要能取消 —— 官方页面同样允许把过期分享从列表里清掉（回归护栏）", () => {
    // 旧实现 `status === "active"` 会让过期行的按钮变成灰掉的“已过期”，用户只能回官网手动删。
    expect(canCancelShareRecord("expired")).toBe(true);
  });

  it("分享中当然可以取消", () => {
    expect(canCancelShareRecord("active")).toBe(true);
  });

  it("已取消 / 状态未知不给点：前者已经不在官方列表里，后者 ID 或状态没取全，发请求会静默失败", () => {
    expect(canCancelShareRecord("canceled")).toBe(false);
    expect(canCancelShareRecord("unknown")).toBe(false);
  });
});
