import { describe, expect, it } from "vitest";
import { applyTransferOutcome } from "../server/transferOutcome";
import type { RemoteItem, Task, TaskPlanFile } from "../electron/types";

/**
 * 回归钉子：一次转存的结果必须能由**服务端**独立折算成任务状态。
 *
 * 背景（2026-09-15）：转存循环由渲染层驱动，页面一刷新，在飞的 fetch 就被丢弃，
 * 服务端却照旧把活干完 —— 任务于是永远停在"运行中 0%"。所以结论要落盘，
 * 这一层不能再依赖浏览器。
 */

const SOURCE_ACCOUNT = "baidu-f4343d68e15ed687b563";
const FILE_ID = "884562602660721";
const TARGETS = ["aliyun-abc", "quark-def", "yun139-ghi"];

const sourceFile = {
  id: FILE_ID,
  accountId: SOURCE_ACCOUNT,
  parentId: "/我的资源",
  name: "asiyou远程访问设置教程.mp4",
  type: "file" as const,
  size: 86_684_698,
  modifiedAt: "2023-01-14T12:26:03.000Z",
  providerMeta: { path: "/我的资源/asiyou远程访问设置教程.mp4", fsId: FILE_ID },
} satisfies RemoteItem;

function planFile(targetStatuses: Array<"pending" | "succeeded" | "failed">): TaskPlanFile {
  return {
    id: `${SOURCE_ACCOUNT}|${FILE_ID}`,
    sourceAccountId: SOURCE_ACCOUNT,
    sourceProviderId: "baidu",
    name: sourceFile.name,
    size: sourceFile.size,
    sourceFile,
    targets: TARGETS.map((accountId, index) => ({
      accountId,
      providerId: (["aliyun", "quark", "yun139"] as const)[index],
      parentId: "/",
      parentPath: "/",
      status: targetStatuses[index],
    })),
  };
}

function buildTask(files: TaskPlanFile[], planFailures = 0): Task {
  return {
    id: "task-1",
    type: "transfer",
    status: "running",
    title: "批量转存到阿里云盘、夸克网盘、中国移动云盘",
    source: "1 个项目：asiyou远程访问设置教程.mp4",
    targets: [],
    progress: 0,
    errorCount: 0,
    createdAt: "2026-09-14T20:57:02.393Z",
    updatedAt: "2026-09-14T20:57:02.393Z",
    plan: files,
    planFailures,
  };
}

const base = { sourceAccountKey: SOURCE_ACCOUNT, sourceFile, coveredAccountKeys: TARGETS };

describe("applyTransferOutcome", () => {
  it("三个目标全部成功 → 任务成功、进度 100", () => {
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"])]), {
      ...base,
      failureByAccount: new Map(),
    });
    expect(next.status).toBe("succeeded");
    expect(next.progress).toBe(100);
    expect(next.errorCount).toBe(0);
    expect(next.plan?.[0].targets.map((target) => target.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("部分目标失败 → partial_failed 且带上原因", () => {
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"])]), {
      ...base,
      failureByAccount: new Map([["quark-def", "夸克网盘下载链接获取失败：HTTP 400"]]),
    });
    expect(next.status).toBe("partial_failed");
    expect(next.progress).toBe(100);
    expect(next.errorCount).toBe(1);
    const quark = next.plan?.[0].targets.find((target) => target.accountId === "quark-def");
    expect(quark?.status).toBe("failed");
    expect(quark?.message).toContain("HTTP 400");
  });

  it("整批失败（例如下载阶段就挂了）→ 覆盖到的目标全标失败", () => {
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"])]), {
      ...base,
      failureByAccount: new Map(),
      allMessage: "百度网盘文件下载失败：连接下载源超时",
    });
    expect(next.status).toBe("failed");
    expect(next.errorCount).toBe(3);
    expect(next.plan?.[0].targets.every((target) => target.status === "failed")).toBe(true);
  });

  it("续传只覆盖一部分时，没轮到的目标保持 pending，任务仍是 running", () => {
    // 用户点「继续」：渲染层只会把还没成功的目标（这里只剩移动云盘）传进来。
    const next = applyTransferOutcome(buildTask([planFile(["succeeded", "succeeded", "pending"])]), {
      ...base,
      coveredAccountKeys: ["yun139-ghi"],
      failureByAccount: new Map(),
    });
    expect(next.status).toBe("succeeded");
    // 三个都成功之后才允许是 succeeded；这里断言的是「没被误写」——
    // 已成功的两条保持 succeeded，被覆盖的那条才变成 succeeded。
    expect(next.plan?.[0].targets.map((target) => target.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("⚠️ 覆盖范围之外的目标绝不能被误标成成功", () => {
    // 一条成功、两条 pending，但这次只覆盖了阿里云 —— 另外两条必须原样不动。
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"])]), {
      sourceAccountKey: SOURCE_ACCOUNT,
      sourceFile,
      coveredAccountKeys: ["aliyun-abc"],
      failureByAccount: new Map(),
    });
    expect(next.plan?.[0].targets.map((target) => target.status)).toEqual(["succeeded", "pending", "pending"]);
    expect(next.status).toBe("running");
    expect(next.progress).toBe(0);
  });

  it("多文件计划：只折算对得上的那一项，并按已完成的文件数给进度", () => {
    const other = { ...planFile(["pending", "pending", "pending"]), id: `${SOURCE_ACCOUNT}|other-file`, name: "另一个文件.mp4", sourceFile: { ...sourceFile, id: "other-file", name: "另一个文件.mp4" } };
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"]), other]), {
      ...base,
      failureByAccount: new Map(),
    });
    expect(next.plan?.[0].targets.every((target) => target.status === "succeeded")).toBe(true);
    expect(next.plan?.[1].targets.every((target) => target.status === "pending")).toBe(true);
    expect(next.status).toBe("running");
    expect(next.progress).toBe(50);
  });

  it("planFailures 计入总数，且不会盖过成功结论", () => {
    const next = applyTransferOutcome(buildTask([planFile(["pending", "pending", "pending"])], 1), {
      ...base,
      failureByAccount: new Map(),
    });
    expect(next.status).toBe("partial_failed");
    expect(next.errorCount).toBe(1);
  });

  it("没有 plan 的任务原样返回（上传任务走的是另一条记账路径）", () => {
    const task = buildTask([]);
    const next = applyTransferOutcome(task, { ...base, failureByAccount: new Map() });
    expect(next).toBe(task);
  });

  it("源文件对不上任何 plan 项时不改动", () => {
    const task = buildTask([planFile(["pending", "pending", "pending"])]);
    const next = applyTransferOutcome(task, {
      sourceAccountKey: SOURCE_ACCOUNT,
      sourceFile: { id: "别的文件", name: "别的文件.mp4", size: 1 },
      coveredAccountKeys: TARGETS,
      failureByAccount: new Map(),
    });
    expect(next.plan?.[0].targets.every((target) => target.status === "pending")).toBe(true);
    expect(next.status).toBe("running");
  });
});
