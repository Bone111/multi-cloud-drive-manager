import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  cleanupUploadTicket,
  commitTicketChunk,
  createUploadTicket,
  finishUploadTicket,
  spoolFilePath,
  sweepStaleSpool,
} from "../server/uploadSpool";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cbridge-spool-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("UploadSpool (server/uploadSpool.ts)", () => {
  it("createTicket 建目录，commit 分片可写并统计字节，finish 映射回协议层条目", async () => {
    const dataDir = tempDir();
    const task = "task-1";
    try {
      createUploadTicket(dataDir, {
        taskId: task,
        providerId: "baidu",
        accountId: "acct-1",
        parentId: "root",
        parentPath: "/",
        files: [{ id: "f0", name: "a.txt", relativeDir: "", size: 10 }],
      });
      await commitTicketChunk(task, "f0", Buffer.from("hello"));
      await commitTicketChunk(task, "f0", Buffer.from(" world"));

      // finish 会 flush 并关闭流，随后文件大小与路径可靠
      const entries = await finishUploadTicket(dataDir, task);
      expect(entries).toHaveLength(1);
      expect(entries[0].name).toBe("a.txt");
      expect(entries[0].size).toBe(11);
    } finally {
      cleanupUploadTicket(task);
    }
    expect(spoolFilePath(task, "f0")).toBeNull();
  });

  it("提交不存在任务/文件时抛错", async () => {
    const dataDir = tempDir();
    const task = "task-2";
    try {
      createUploadTicket(dataDir, {
        taskId: task,
        providerId: "quark",
        accountId: "acct-2",
        parentId: "root",
        parentPath: "/",
        files: [{ id: "f0", name: "b.txt", relativeDir: "", size: 5 }],
      });
      await expect(commitTicketChunk("task-missing", "f0", Buffer.from("x"))).rejects.toThrow(/不存在/);
      await expect(commitTicketChunk(task, "f-missing", Buffer.from("x"))).rejects.toThrow(/不存在/);
      // flush 关闭流，避免遗留异步打开的句柄
      await finishUploadTicket(dataDir, task);
    } finally {
      cleanupUploadTicket(task);
    }
  });

  it("相对路径穿越被归一化：../../etc 最终落在 spool 根之内，不外逃", async () => {
    const dataDir = tempDir();
    const task = "task-3";
    const spoolRoot = resolve(dataDir, "spool", task);
    try {
      createUploadTicket(dataDir, {
        taskId: task,
        providerId: "baidu",
        accountId: "acct-3",
        parentId: "root",
        parentPath: "/",
        files: [{ id: "f0", name: "c.txt", relativeDir: "../../etc", size: 5 }],
      });
      const entries = await finishUploadTicket(dataDir, task);
      expect(entries).toHaveLength(1);
      // 归一化落在 spool/<task>/etc/c.txt，不能逃出 spool 根
      expect(entries[0].filePath.split(sep).includes("..")).toBe(false);
      expect(resolve(entries[0].filePath).startsWith(spoolRoot + sep)).toBe(true);
    } finally {
      cleanupUploadTicket(task);
    }
  });

  /**
   * 上传没走到 `/api/upload/paths`（关标签页 / 强刷 / 任务失败）时，spool 里整份
   * 数据就再也没人回收 —— 实测一次 81 文件失败留下 69M。启动清扫必须能收回它们，
   * 且不能误删还在进行的上传。
   */
  it("sweepStaleSpool 回收过期目录，且不动仍在进行中的上传", () => {
    const dataDir = tempDir();
    const spool = resolve(dataDir, "spool");

    const stale = resolve(spool, "task-stale");
    mkdirSync(resolve(stale, "sub"), { recursive: true });
    writeFileSync(resolve(stale, "sub", "big.exe"), Buffer.alloc(2048));

    const fresh = resolve(spool, "task-fresh");
    mkdirSync(fresh, { recursive: true });
    writeFileSync(resolve(fresh, "a.txt"), "x");

    const old = Date.now() - 7 * 60 * 60 * 1000;
    utimesSync(stale, new Date(old), new Date(old));

    expect(sweepStaleSpool(dataDir)).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);

    // 阈值以内的目录不应被清（maxAgeMs 可注入，避免测试真的等 6 小时）
    expect(sweepStaleSpool(dataDir, 60_000)).toBe(0);
    expect(existsSync(fresh)).toBe(true);

    // spool 目录不存在时不能抛
    expect(sweepStaleSpool(resolve(dataDir, "不存在"))).toBe(0);
  });
});