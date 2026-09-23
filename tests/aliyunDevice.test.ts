import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureAliyunDeviceId, forgetAliyunDeviceIdCache, isAliyunDeviceId, parseAliyunDeviceId } from "../electron/aliyunDevice";

// 2026-09-19：阿里认的「设备身份」= 网页 localStorage 的 `cna`，档案每重建一次网页就生成
// 一个新的 → 阿里多登记一台设备，攒满 10 台就把官方网页顶到 /drive/exceed，「我的分享」永远
// 读不到记录。修法是把 `cna` 钉成数据卷里持久化的一个固定值 —— 这个文件就是那道保证：
// **同一台机器上，不管调用多少次、文件在不在，都必须拿到同一个 id**（否则又会多占名额）。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let dir = "";
const deviceFile = () => join(dir, "aliyun-device-id");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cb-aliyun-device-"));
  forgetAliyunDeviceIdCache();
});

afterEach(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响断言 */ }
  forgetAliyunDeviceIdCache();
});

describe("isAliyunDeviceId", () => {
  it("只认标准 UUID", () => {
    expect(isAliyunDeviceId("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d")).toBe(true);
    expect(isAliyunDeviceId("A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D")).toBe(true);
    expect(isAliyunDeviceId(" a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d ")).toBe(true);
  });

  it("空值 / 半截 / 非 UUID 一律不认（写进去会被网页覆盖掉，等于没钉）", () => {
    for (const bad of ["", "   ", null, undefined, 42, {}, "a1b2c3d4", "not-a-uuid", "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d-extra"]) {
      expect(isAliyunDeviceId(bad as unknown)).toBe(false);
    }
  });
});

describe("parseAliyunDeviceId", () => {
  it("去掉空白并统一小写", () => {
    expect(parseAliyunDeviceId("\n A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D \n")).toBe("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d");
  });

  it("读不出合法 id 时返回 null（而不是原样透传）", () => {
    expect(parseAliyunDeviceId("")).toBeNull();
    expect(parseAliyunDeviceId(null)).toBeNull();
    expect(parseAliyunDeviceId("cna=abc")).toBeNull();
  });
});

describe("ensureAliyunDeviceId", () => {
  it("首次调用生成合法 UUID 并落盘", () => {
    const id = ensureAliyunDeviceId(deviceFile());
    expect(id).toMatch(UUID_RE);
    expect(parseAliyunDeviceId(readFileSync(deviceFile(), "utf8"))).toBe(id);
  });

  it("重复调用拿到同一个 id（同一进程内是幂等的）", () => {
    const first = ensureAliyunDeviceId(deviceFile());
    expect(ensureAliyunDeviceId(deviceFile())).toBe(first);
    expect(ensureAliyunDeviceId(deviceFile())).toBe(first);
  });

  it("已有合法文件时沿用磁盘上的值，不覆盖", () => {
    const existing = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    writeFileSync(deviceFile(), `${existing}\n`, "utf8");
    expect(ensureAliyunDeviceId(deviceFile())).toBe(existing);
  });

  it("文件被写坏时换一个新的合法 id（不能把畸形值当设备身份用）", () => {
    writeFileSync(deviceFile(), "garbage-not-a-uuid\n", "utf8");
    const id = ensureAliyunDeviceId(deviceFile());
    expect(id).toMatch(UUID_RE);
    expect(parseAliyunDeviceId(readFileSync(deviceFile(), "utf8"))).toBe(id);
  });

  it("⚠️ 文件在本次进程内被删掉后仍然返回同一个 id —— 只读卷 / 误删都不能变成新设备", () => {
    const first = ensureAliyunDeviceId(deviceFile());
    rmSync(deviceFile(), { force: true });
    expect(ensureAliyunDeviceId(deviceFile())).toBe(first);
  });

  it("落盘失败（目录不可创建）也不抛异常，且进程内保持一致", () => {
    const impossible = join(dir, "nope", "\0bad", "aliyun-device-id");
    const id = ensureAliyunDeviceId(impossible);
    expect(id).toMatch(UUID_RE);
    expect(ensureAliyunDeviceId(impossible)).toBe(id);
  });
});
