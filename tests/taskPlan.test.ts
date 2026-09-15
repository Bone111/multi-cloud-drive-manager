import { describe, expect, it } from "vitest";
import type { TaskPlanFile, TaskPlanTarget } from "../electron/types";
import { buildLocalUploadPlan, planFileDone, planFilePending, planFileState, planPendingEntries, planProgress, planTargetKey, planUploadProgress } from "../src/taskPlan";

const target = (accountId: string, status: TaskPlanTarget["status"], parentId = "root"): TaskPlanTarget => ({ accountId, providerId: accountId.startsWith("quark") ? "quark" : "aliyun", parentId, parentPath: "/", status });

const file = (id: string, targets: TaskPlanTarget[]): TaskPlanFile => ({
  id,
  sourceAccountId: "baidu-1",
  sourceProviderId: "baidu",
  name: `${id}.zip`,
  size: 1024,
  sourceFile: { id, accountId: "baidu-1", parentId: "/", name: `${id}.zip`, type: "file", size: 1024 },
  targets,
});

describe("planTargetKey", () => {
  it("identifies a destination by account and folder", () => {
    expect(planTargetKey({ accountId: "aliyun-1", parentId: "root" })).toBe("aliyun-1|root");
    // The same account with a different destination folder is a different entry.
    expect(planTargetKey({ accountId: "aliyun-1", parentId: "folder-9" })).not.toBe(planTargetKey({ accountId: "aliyun-1", parentId: "root" }));
  });
});

describe("planFileDone / planFilePending", () => {
  it("treats a file with no destinations as incomplete", () => {
    // Guards against a plan entry that never got a destination resolved.
    expect(planFileDone(file("a", []))).toBe(false);
    expect(planFilePending(file("a", []))).toBe(false);
  });

  it("requires every destination to succeed", () => {
    expect(planFileDone(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "succeeded")]))).toBe(true);
    expect(planFileDone(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "failed")]))).toBe(false);
  });

  it("reports a file as pending while any destination is unfinished", () => {
    expect(planFilePending(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "pending")]))).toBe(true);
    expect(planFilePending(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "failed")]))).toBe(true);
    expect(planFilePending(file("a", [target("aliyun-1", "succeeded")]))).toBe(false);
  });
});

describe("planFileState", () => {
  it("distinguishes succeeded, partial, failed and pending", () => {
    expect(planFileState(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "succeeded")]))).toBe("succeeded");
    expect(planFileState(file("a", [target("aliyun-1", "succeeded"), target("quark-1", "failed")]))).toBe("partial_failed");
    expect(planFileState(file("a", [target("aliyun-1", "failed"), target("quark-1", "failed")]))).toBe("failed");
    expect(planFileState(file("a", [target("aliyun-1", "pending"), target("quark-1", "failed")]))).toBe("failed");
  });
});

describe("planProgress", () => {
  it("counts only fully finished files", () => {
    const plan = [
      file("done", [target("aliyun-1", "succeeded"), target("quark-1", "succeeded")]),
      file("half", [target("aliyun-1", "succeeded"), target("quark-1", "failed")]),
      file("waiting", [target("aliyun-1", "pending"), target("quark-1", "pending")]),
    ];
    expect(planProgress(plan)).toEqual({ total: 3, done: 1, percent: 33 });
  });

  it("reports an empty plan as complete", () => {
    expect(planProgress([])).toEqual({ total: 0, done: 0, percent: 100 });
  });
});

describe("resume after a restart", () => {
  // This mirrors what runTransferPlan does on resume: skip finished files and
  // only keep the destinations that did not succeed.
  const remainingWork = (plan: TaskPlanFile[]) => plan
    .filter(planFilePending)
    .map((entry) => ({ name: entry.name, destinations: entry.targets.filter((item) => item.status !== "succeeded").map((item) => item.accountId) }));

  it("skips files that already reached every destination", () => {
    const plan = [
      file("finished", [target("aliyun-1", "succeeded"), target("quark-1", "succeeded")]),
      file("todo", [target("aliyun-1", "pending"), target("quark-1", "pending")]),
    ];
    expect(remainingWork(plan)).toEqual([{ name: "todo.zip", destinations: ["aliyun-1", "quark-1"] }]);
  });

  it("retries only the destination that failed on a half-finished file", () => {
    // The real case behind this feature: MobaXterm25.2.zip reached Quark but
    // Aliyun answered RapidProofNeed, so a resume must not re-upload to Quark.
    const plan = [file("mobaxterm", [target("quark-1", "succeeded"), target("aliyun-1", "failed")])];
    expect(remainingWork(plan)).toEqual([{ name: "mobaxterm.zip", destinations: ["aliyun-1"] }]);
  });

  it("has no remaining work once everything succeeded", () => {
    const plan = [file("a", [target("aliyun-1", "succeeded")]), file("b", [target("quark-1", "succeeded")])];
    expect(remainingWork(plan)).toEqual([]);
    expect(planProgress(plan).percent).toBe(100);
  });
});

describe("local upload plans", () => {
  const entry = (relativeDir: string, name: string, size: number) => ({
    id: relativeDir ? `${relativeDir}/${name}` : name,
    name,
    filePath: ["C:", "drop", ...relativeDir.split("/").filter(Boolean), name].join("\\"),
    relativeDir,
    size,
  });
  const target = { accountId: "quark-1", providerId: "quark" as const, parentId: "0", parentPath: "/" };

  it("records the local path so a dropped folder can be resumed without a re-scan", () => {
    const plan = buildLocalUploadPlan([entry("外层/内层", "deep.txt", 30)], target);
    expect(plan).toHaveLength(1);
    expect(plan[0].localPath).toBe("C:\\drop\\外层\\内层\\deep.txt");
    expect(plan[0].relativeDir).toBe("外层/内层");
    // The row shows the remote path, otherwise two files called the same thing
    // in different folders would be indistinguishable in the task centre.
    expect(plan[0].name).toBe("外层/内层/deep.txt");
    expect(plan[0].targets).toEqual([{ ...target, status: "pending" }]);
  });

  it("rebuilds exactly the pending entries for a resume", () => {
    const plan = buildLocalUploadPlan([entry("", "a.bin", 10), entry("d", "b.bin", 20)], target);
    plan[0].targets[0].status = "succeeded";
    plan[1].targets[0].status = "failed";
    expect(planPendingEntries(plan)).toEqual([
      { id: "d/b.bin", name: "b.bin", filePath: "C:\\drop\\d\\b.bin", relativeDir: "d", size: 20 },
    ]);
  });

  it("weights the task percentage by bytes, not by file count", () => {
    const plan = buildLocalUploadPlan([entry("", "big.bin", 1000), entry("", "small.bin", 1)], target);
    // Half of the big file must read as ~50%, not as 0% or 25%.
    expect(planUploadProgress(plan, "big.bin", 50)).toBe(50);
    // The tiny file can never move the bar on its own.
    expect(planUploadProgress(plan, "small.bin", 100)).toBe(100);
    expect(planUploadProgress(plan, "small.bin", 0)).toBe(100);
  });

  it("ignores progress for an id that is not in the plan", () => {
    const plan = buildLocalUploadPlan([entry("", "a.bin", 10)], target);
    expect(planUploadProgress(plan, "ghost.bin", 50)).toBeUndefined();
  });
});
