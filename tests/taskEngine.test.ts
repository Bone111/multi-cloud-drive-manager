import { describe, expect, it } from "vitest";
import { aggregateTargetStatuses, formatShareLine, nextStatus } from "../src/taskEngine";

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
    expect(formatShareLine("https://official.invalid/s/2")).toBe("https://official.invalid/s/2丨提取码：云盘未返回");
  });
});
