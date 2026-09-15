import { describe, expect, it } from "vitest";
import {
  aliyunStorage, baiduStorage, normalizeProviderStorage, quarkStorage, storageFromBytes, yun139Storage,
} from "../electron/providerQuota";

/**
 * 夹具全部来自 2026-09-12 用真实登录态抓到的**原样响应**（只删掉与容量无关的字段，
 * 数值一个都没改）。所以这些用例锁的不只是"代码逻辑对"，而是"字段名真的对得上服务端" ——
 * 旧实现把提取码字段名猜错，就是靠这种真实夹具才发现的。
 */

// 百度 GET /api/quota?checkfree=1&checkexpire=1
const baiduReal = { errno: 0, total: 2220498092032, used: 216845135148, free: 2220498092032, sbox_total: 0, sbox_used: 0 };

// 阿里 POST /v2/drive/get（drive_id = 资源库那个盘）
const aliyunReal = { drive_id: "539271463", drive_name: "resource", drive_type: "normal", category: "resource", total_size: 868657135616, used_size: 41193932273 };

// 夸克 GET /1/clouddrive/member?…&fetch_subscribe=true
const quarkReal = {
  status: 200,
  code: 0,
  message: "",
  data: {
    member_type: "EXP_SVIP",
    total_capacity: 6597069766656,
    use_capacity: 2845562363359,
    secret_total_capacity: 6597069766656,
    secret_use_capacity: 2845562363359,
    extend_capacity_composition: [],
  },
};

// 移动 139 POST /user/disk/quota/detail（diskSize / freeDiskSize 单位是 MB）
const yun139Real = {
  diskSize: 51200,
  freeDiskSize: 34069,
  isInfinitePicStorage: 0,
  quotaList: [
    { driveType: 1, usedSize: 17131 },
    { driveType: 2, usedSize: 0 },
    { driveType: 3, usedSize: 0 },
  ],
};

describe("storageFromBytes", () => {
  it("总容量与已用容量都有效才算读到了", () => {
    expect(storageFromBytes(100, 40)).toEqual({ total: 100, used: 40 });
  });

  it("缺任何一项都返回 null —— 不能拿 0 冒充「已用 0 B」", () => {
    // 接口没回传 used 时，显示"已用 0 B"会让人以为盘是空的，比"未知"更糟
    expect(storageFromBytes(100, undefined)).toBeNull();
    expect(storageFromBytes(undefined, 40)).toBeNull();
    expect(storageFromBytes(null, null)).toBeNull();
    expect(storageFromBytes("", "12")).toBeNull();
    expect(storageFromBytes(Number.NaN, 1)).toBeNull();
    expect(storageFromBytes(Number.POSITIVE_INFINITY, 1)).toBeNull();
  });

  it("总容量为 0 视为未知（否则容量条会变成 0/0 的假空盘）", () => {
    expect(storageFromBytes(0, 0)).toBeNull();
    expect(storageFromBytes(-1, 0)).toBeNull();
  });

  it("已用为负按 0 处理；已用大于总量是允许的（超额占用交给界面说）", () => {
    expect(storageFromBytes(100, -5)).toEqual({ total: 100, used: 0 });
    expect(storageFromBytes(100, 130)).toEqual({ total: 100, used: 130 });
  });

  it("数字字符串也收（不同接口偶尔回字符串）", () => {
    expect(storageFromBytes("1024", "512")).toEqual({ total: 1024, used: 512 });
  });
});

describe("各家字段解析（真实抓包夹具）", () => {
  it("百度：读 total/used。⚠️ 不能用 total - free，实测 free 恒等于 total", () => {
    expect(baiduStorage(baiduReal)).toEqual({ total: 2220498092032, used: 216845135148 });
    // 反证：如果按 total - free 算，已用会变成 0
    expect(storageFromBytes(baiduReal.total, baiduReal.total - baiduReal.free)?.used).toBe(0);
  });

  it("阿里：读 total_size / used_size", () => {
    expect(aliyunStorage(aliyunReal)).toEqual({ total: 868657135616, used: 41193932273 });
  });

  it("夸克：读信封里的 data.total_capacity / data.use_capacity", () => {
    expect(quarkStorage(quarkReal)).toEqual({ total: 6597069766656, used: 2845562363359 });
    // 只有常规字段缺失时才回退到 secret_*（私密空间口径）
    expect(quarkStorage({ data: { secret_total_capacity: 10, secret_use_capacity: 4 } })).toEqual({ total: 10, used: 4 });
    // 两种口径都在时以常规字段为准，避免把同一份空间算两遍
    expect(quarkStorage({ data: { total_capacity: 10, use_capacity: 4, secret_total_capacity: 999, secret_use_capacity: 999 } })).toEqual({ total: 10, used: 4 });
  });

  it("移动 139：diskSize/freeDiskSize 是 MB，必须换成字节", () => {
    // 官方前端 fileSize 过滤器实现是 c(1024 * e * 1024) —— 也就是 e 的单位是 MB
    expect(yun139Storage(yun139Real)).toEqual({
      total: 51200 * 1024 * 1024,
      used: (51200 - 34069) * 1024 * 1024,
    });
    // 已用 ≈ 16.7 GB，与官方网页显示一致；如果当字节处理会得到 50 MB 这种离谱数字
    expect(Math.round(yun139Storage(yun139Real)!.used / 1024 ** 3)).toBe(17);
  });

  it("移动 139：freeDiskSize 大于 diskSize（接口异常）退化成已用 0，不出负数", () => {
    expect(yun139Storage({ diskSize: 100, freeDiskSize: 200 })).toEqual({ total: 100 * 1024 * 1024, used: 0 });
  });

  it("缺字段时一律 null，不猜", () => {
    expect(baiduStorage({ errno: -6 })).toBeNull();
    expect(aliyunStorage({ drive_id: "x" })).toBeNull();
    expect(quarkStorage({ status: 200 })).toBeNull();
    expect(quarkStorage(undefined)).toBeNull();
    expect(yun139Storage({ diskSize: 51200 })).toBeNull();
    expect(yun139Storage(null)).toBeNull();
  });
});

describe("normalizeProviderStorage", () => {
  it("按网盘分派，四家各取各的字段", () => {
    expect(normalizeProviderStorage("baidu", baiduReal)?.total).toBe(2220498092032);
    expect(normalizeProviderStorage("aliyun", aliyunReal)?.total).toBe(868657135616);
    expect(normalizeProviderStorage("quark", quarkReal)?.total).toBe(6597069766656);
    expect(normalizeProviderStorage("yun139", yun139Real)?.total).toBe(51200 * 1024 * 1024);
  });

  it("把别家的响应喂给这一家不会被误读（字段名不互相兜底）", () => {
    // 夸克的 data.total_capacity 不该被百度分支认出来
    expect(normalizeProviderStorage("baidu", quarkReal)).toBeNull();
    expect(normalizeProviderStorage("yun139", quarkReal)).toBeNull();
    // 阿里的 total_size 也不该被移动云盘认出来
    expect(normalizeProviderStorage("yun139", aliyunReal)).toBeNull();
  });
});
