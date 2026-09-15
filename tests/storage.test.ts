import { describe, expect, it } from "vitest";
import {
  STORAGE_DANGER_PERCENT, STORAGE_WARN_PERCENT, formatStorageBytes, storagePercent, storageSummary, storageTone,
} from "../src/storage";

const TB = 1024 ** 4;
const GB = 1024 ** 3;

describe("formatStorageBytes", () => {
  it("0 是有效值，显示 0 B（不能像文件大小那样显示 —）", () => {
    // 空盘显示"— / 2 TB"会被当成读取失败
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512 * 1024)).toBe("512 KB");
    expect(formatStorageBytes(1.5 * TB)).toBe("1.5 TB");
  });

  it("大数值不显示小数，避免 809.0 GB 这种噪声", () => {
    expect(formatStorageBytes(868657135616)).toBe("809 GB");
  });

  it("非法值仍然是 —（真的没有数据）", () => {
    expect(formatStorageBytes(Number.NaN)).toBe("—");
    expect(formatStorageBytes(-1)).toBe("—");
  });
});

describe("storagePercent", () => {
  it("没有容量或总量为 0 时返回 null（界面据此显示「读取中/失败」）", () => {
    expect(storagePercent(null)).toBeNull();
    expect(storagePercent(undefined)).toBeNull();
    expect(storagePercent({ total: 0, used: 0 })).toBeNull();
  });

  it("正常取整并夹在 0~100", () => {
    expect(storagePercent({ total: 100, used: 57 })).toBe(57);
    expect(storagePercent({ total: 100, used: 0 })).toBe(0);
    // 超额占用：进度条不能超过 100%，否则 CSS 里会溢出
    expect(storagePercent({ total: 100, used: 130 })).toBe(100);
  });
});

describe("storageSummary（侧栏的「所有云盘合计」）", () => {
  it("把各账号加在一起，并给出剩余与百分比", () => {
    const summary = storageSummary([{ total: 100 * GB, used: 25 * GB }, { total: 300 * GB, used: 75 * GB }]);
    expect(summary).toEqual({ count: 2, total: 400 * GB, used: 100 * GB, free: 300 * GB, percent: 25, over: false });
  });

  it("读不到容量的账号不计入累加，但仍然如实报出参与合计的账号数", () => {
    const summary = storageSummary([{ total: 100 * GB, used: 50 * GB }, null, undefined]);
    expect(summary).toEqual({ count: 1, total: 100 * GB, used: 50 * GB, free: 50 * GB, percent: 50, over: false });
  });

  it("一个都读不到时返回 null —— 不能拿 0 B 冒充合计", () => {
    expect(storageSummary([])).toBeNull();
    expect(storageSummary([null, undefined])).toBeNull();
    expect(storageSummary([{ total: 0, used: 0 }])).toBeNull();
  });

  it("超额占用时 free 不为负，并用 over 标记出来", () => {
    const summary = storageSummary([{ total: 100, used: 160 }]);
    expect(summary).toMatchObject({ free: 0, percent: 100, over: true, used: 160 });
  });

  it("单个账号已用为负（接口异常）不会把合计算小", () => {
    expect(storageSummary([{ total: 100, used: -50 }, { total: 100, used: 50 }])?.used).toBe(50);
  });
});

describe("storageTone", () => {
  it("按统一阈值给告警色，边界值取更严重的一侧", () => {
    expect(storageTone(0)).toBe("brand");
    expect(storageTone(STORAGE_WARN_PERCENT - 1)).toBe("brand");
    expect(storageTone(STORAGE_WARN_PERCENT)).toBe("warn");
    expect(storageTone(STORAGE_DANGER_PERCENT - 1)).toBe("warn");
    expect(storageTone(STORAGE_DANGER_PERCENT)).toBe("danger");
    expect(storageTone(100)).toBe("danger");
  });
});
