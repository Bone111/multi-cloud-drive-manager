import { describe, expect, it } from "vitest";
import { aggregateTargetStatuses, formatShareLine, nextStatus, withLocalSharePasswords } from "../src/taskEngine";

describe("task engine", () => {
  it("allows only expected state transitions", () => {
    expect(nextStatus("queued", "start")).toBe("running");
    expect(nextStatus("running", "pause")).toBe("paused");
    expect(nextStatus("paused", "resume")).toBe("running");
    expect(nextStatus("succeeded", "pause")).toBe("succeeded");
    expect(nextStatus("running", "cancel")).toBe("canceled");
  });

  it("aggregates multiple target results", () => {
    expect(aggregateTargetStatuses(["succeeded", "succeeded"])).toBe("succeeded");
    expect(aggregateTargetStatuses(["succeeded", "failed"])).toBe("partial_failed");
    expect(aggregateTargetStatuses(["failed", "failed"])).toBe("failed");
  });

  it("formats copyable official share lines", () => {
    expect(formatShareLine("https://official.invalid/s/1", "1234")).toBe("https://official.invalid/s/1丨提取码：1234");
    // 没有提取码时只给链接：原来会拼一句"提取码：云盘未返回"，粘贴出去就是废话。
    expect(formatShareLine("https://official.invalid/s/2")).toBe("https://official.invalid/s/2");
    expect(formatShareLine("https://official.invalid/s/3", "")).toBe("https://official.invalid/s/3");
  });
});

describe("withLocalSharePasswords", () => {
  const record = (over: Record<string, unknown> = {}) => ({
    id: "r1", accountId: "a1", providerId: "baidu" as const, fileName: "MobaXterm",
    url: "https://pan.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw", status: "active" as const, ...over,
  });
  const result = (over: Record<string, unknown> = {}) => ({
    id: "s1", taskId: "t1", accountId: "a1", providerId: "baidu" as const, fileId: "f1",
    fileName: "MobaXterm", url: "https://pan.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw",
    password: "1gox", status: "succeeded" as const, ...over,
  });

  it("官方记录缺提取码时，用本机创建分享拿到的那个补上", () => {
    const [merged] = withLocalSharePasswords([record()], [result()]);
    expect(merged.password).toBe("1gox");
  });

  it("官方记录已有提取码就不覆盖（官方为准）", () => {
    const [merged] = withLocalSharePasswords([record({ password: "official" })], [result()]);
    expect(merged.password).toBe("official");
  });

  it("只按完全相同的链接匹配，不同链接绝不串用", () => {
    const [merged] = withLocalSharePasswords([record()], [result({ url: "https://pan.baidu.com/s/1OtherLink" })]);
    expect(merged.password).toBeUndefined();
  });

  it("查询串/尾斜杠/域名大小写不影响匹配", () => {
    const [merged] = withLocalSharePasswords(
      [record({ url: "https://PAN.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw/?from=home" })],
      [result()],
    );
    expect(merged.password).toBe("1gox");
  });

  it("失败的结果、没有链接的记录都不参与匹配", () => {
    const [merged] = withLocalSharePasswords([record()], [result({ status: "failed" })]);
    expect(merged.password).toBeUndefined();
    expect(withLocalSharePasswords([record({ url: undefined })], [result()])[0].password).toBeUndefined();
    expect(withLocalSharePasswords([], [result()])).toEqual([]);
  });
});
