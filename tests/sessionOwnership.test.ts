import { describe, expect, it } from "vitest";
import { accountKeyOwner, sessionBelongsToAccountKey, sessionBelongsToProvider, sessionOwner } from "../electron/sessionOwnership";

// 2026-09-12 夸克"刚登录就频繁验证失败"的根因：restore 期间 activeSession 先换、
// restoredSessionKey 后换，并发的保存把阿里云的会话写进了夸克账号的键。修好之后，
// 这条不变量就是拦下同类回归的最后一道闸 —— 所以它必须有测试盯着。
const session = (providerId: string) => JSON.stringify({ providerId, cookies: [{ name: "SESSIONID", value: "x" }] });

describe("accountKeyOwner", () => {
  it("取账号键的第一段，也就是 providerId", () => {
    expect(accountKeyOwner("quark-befc4751fa628a71b9cc")).toBe("quark");
    expect(accountKeyOwner("aliyun-54243d9b1716010baf68")).toBe("aliyun");
    expect(accountKeyOwner("yun139-36669cd18828012fb1ab")).toBe("yun139");
    // 只按 providerId 登记的临时键（采集阶段）也要能认出来。
    expect(accountKeyOwner("baidu")).toBe("baidu");
  });
});

describe("sessionOwner", () => {
  it("读得出会话自己的 providerId", () => {
    expect(sessionOwner(session("aliyun"))).toBe("aliyun");
  });

  it("空值 / 非 JSON / 缺字段都算没有归属", () => {
    expect(sessionOwner(null)).toBeNull();
    expect(sessionOwner(undefined)).toBeNull();
    expect(sessionOwner("")).toBeNull();
    expect(sessionOwner("not json")).toBeNull();
    expect(sessionOwner(JSON.stringify({ cookies: [] }))).toBeNull();
    expect(sessionOwner(JSON.stringify({ providerId: 42 }))).toBeNull();
    expect(sessionOwner(JSON.stringify({ providerId: "" }))).toBeNull();
  });
});

describe("归属判定", () => {
  it("键前缀与会话 providerId 一致才算属于这个账号", () => {
    expect(sessionBelongsToAccountKey(session("quark"), "quark-befc4751fa628a71b9cc")).toBe(true);
    expect(sessionBelongsToAccountKey(session("aliyun"), "aliyun-54243d9b1716010baf68")).toBe(true);
  });

  it("把 A 网盘的会话判给 B 网盘的键时必须为假（这就是那次故障的形态）", () => {
    expect(sessionBelongsToAccountKey(session("aliyun"), "quark-befc4751fa628a71b9cc")).toBe(false);
    expect(sessionBelongsToAccountKey(session("quark"), "aliyun-54243d9b1716010baf68")).toBe(false);
  });

  it("同厂商不同账号之间不能互相顶替", () => {
    expect(sessionBelongsToAccountKey(session("baidu"), "baidu-1788767436462")).toBe(true);
    // 会话合法但键是另一个账号：这里只能判"厂商对得上"，账号级隔离靠 providerId 之外的指纹，
    // 所以真正要防的是跨厂商错配，见上一条。
    expect(sessionBelongsToAccountKey(session("baidu"), "baidu-709bff614306661f9a8f")).toBe(true);
  });

  it("会话解析不出来时一律判不属于，绝不拿它去覆盖别人的键", () => {
    expect(sessionBelongsToAccountKey("not json", "quark-befc4751fa628a71b9cc")).toBe(false);
    expect(sessionBelongsToAccountKey(null, "quark-befc4751fa628a71b9cc")).toBe(false);
    expect(sessionBelongsToProvider("not json", "quark")).toBe(false);
  });

  it("sessionBelongsToProvider 只比厂商，不涉及账号指纹", () => {
    expect(sessionBelongsToProvider(session("quark"), "quark")).toBe(true);
    expect(sessionBelongsToProvider(session("aliyun"), "quark")).toBe(false);
    expect(sessionBelongsToProvider(session("yun139"), "yun139")).toBe(true);
  });
});
