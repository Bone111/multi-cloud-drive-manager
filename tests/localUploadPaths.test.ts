import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expandLocalUploadPaths, uploadDirectoryPlan } from "../electron/localUploadPaths";

const fileNameOf = (path: string) => path.split(/[\\/]/).pop();

describe("expandLocalUploadPaths", () => {
  let root = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "cloudbridge-expand-"));
    await writeFile(join(root, "hello.txt"), "hello");
    await mkdir(join(root, "外层", "内层"), { recursive: true });
    await writeFile(join(root, "外层", "top.txt"), "top");
    await writeFile(join(root, "外层", "内层", "deep.txt"), "deep");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("keeps a single dropped file at the drop root", async () => {
    const { entries, truncated } = await expandLocalUploadPaths([join(root, "hello.txt")]);
    expect(truncated).toBe(false);
    // `id` is the path relative to the drop root, not the absolute path - the
    // renderer uses it as the plan-file id that progress events are matched to.
    expect(entries).toEqual([{ id: "hello.txt", filePath: join(root, "hello.txt"), name: "hello.txt", relativeDir: "", size: 5 }]);
  });

  it("rebuilds the local folder structure for a dropped directory", async () => {
    const { entries, truncated } = await expandLocalUploadPaths([join(root, "外层")]);
    expect(truncated).toBe(false);
    expect(entries.map((entry) => fileNameOf(entry.filePath)).sort()).toEqual(["deep.txt", "top.txt"]);
    const byName = new Map(entries.map((entry) => [fileNameOf(entry.filePath), entry.relativeDir]));
    // The dropped folder itself becomes the first path segment so that the
    // remote drive mirrors what the user dropped.
    expect(byName.get("top.txt")).toBe("外层");
    expect(byName.get("deep.txt")).toBe("外层/内层");
  });

  it("mixes loose files with folders in one drop", async () => {
    const { entries } = await expandLocalUploadPaths([join(root, "hello.txt"), join(root, "外层")]);
    expect(entries.map((entry) => entry.relativeDir).sort()).toEqual(["", "外层", "外层/内层"]);
  });

  it("ignores paths that no longer exist", async () => {
    const { entries, truncated } = await expandLocalUploadPaths([join(root, "不存在.txt")]);
    expect(entries).toEqual([]);
    expect(truncated).toBe(false);
  });

  it("plans every ancestor folder, not just the ones holding a file", () => {
    // 真实回归：flutter 应用的 Release 树里 `packages/` 和 `packages/fluent_ui/`
    // 只含子目录、不含文件，用「文件所在目录」推导就会被漏掉 → 整单 0/N 失败。
    const dirs = uploadDirectoryPlan([
      { relativeDir: "开心电视助手/Release" },
      { relativeDir: "开心电视助手/Release/data/flutter_assets" },
      { relativeDir: "开心电视助手/Release/data/flutter_assets/packages/fluent_ui/assets" },
      { relativeDir: "开心电视助手/Release/data/flutter_assets/packages/fluent_ui/fonts" },
    ]);
    expect(dirs).toEqual([
      "开心电视助手",
      "开心电视助手/Release",
      "开心电视助手/Release/data",
      "开心电视助手/Release/data/flutter_assets",
      "开心电视助手/Release/data/flutter_assets/packages",
      "开心电视助手/Release/data/flutter_assets/packages/fluent_ui",
      "开心电视助手/Release/data/flutter_assets/packages/fluent_ui/assets",
      "开心电视助手/Release/data/flutter_assets/packages/fluent_ui/fonts",
    ]);
  });

  it("never lists a folder before its parent", () => {
    const dirs = uploadDirectoryPlan([{ relativeDir: "a/b/c/d" }, { relativeDir: "a/x" }]);
    for (const dir of dirs) {
      const parent = dir.split("/").slice(0, -1).join("/");
      if (parent) expect(dirs.indexOf(parent)).toBeLessThan(dirs.indexOf(dir));
    }
  });

  it("returns nothing for files dropped straight into the open folder", () => {
    expect(uploadDirectoryPlan([{ relativeDir: "" }, { relativeDir: undefined }])).toEqual([]);
  });

  it("reports truncation instead of walking a huge tree", async () => {
    const limited = await expandLocalUploadPaths([join(root, "外层")], { files: 1, depth: 24 });
    expect(limited.entries.length).toBe(1);
    expect(limited.truncated).toBe(true);
    const shallow = await expandLocalUploadPaths([join(root, "外层")], { files: 100, depth: 0 });
    expect(shallow.truncated).toBe(true);
    expect(shallow.entries).toEqual([]);
  });
});
