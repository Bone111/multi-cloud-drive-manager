import { describe, expect, it, vi } from "vitest";
import { QUARK_EXPIRED_TYPES, SHARE_DAY_OPTIONS, YUN139_SHARE_DAY_OPTIONS, assertShareDaysSupported, assertYun139ShareDaysSupported, quarkExpiredType, quarkShareParams } from "../electron/shareParams";

const build = (input: Partial<Parameters<typeof quarkShareParams>[0]>) =>
  quarkShareParams({ expireDays: 7, isPublic: false, password: "a1b2", randomPasscode: () => "rand", ...input });

describe("assertShareDaysSupported", () => {
  it("界面提供的四个时长（含永久）全部通过", () => {
    expect(SHARE_DAY_OPTIONS).toEqual([0, 1, 7, 30]);
    for (const days of SHARE_DAY_OPTIONS) expect(() => assertShareDaysSupported(days, "百度网盘")).not.toThrow();
  });

  it("180 天在任何网盘都必须报错 —— 三家实测都会失败，绝不能悄悄降级", () => {
    // 夸克无处映射；百度 period=180 → errno 2；阿里 expiration=+180天 → HTTP 403
    expect(() => assertShareDaysSupported(180, "百度网盘")).toThrow(/百度网盘/);
    expect(() => assertShareDaysSupported(180, "阿里云盘")).toThrow(/阿里云盘/);
    expect(() => assertShareDaysSupported(180, "夸克网盘")).toThrow(/永久 \/ 1天 \/ 7天 \/ 30天/);
  });

  it("其它任意越界值（负数/小数/3天）同样报错", () => {
    for (const days of [-1, 3, 15, 0.5, Number.NaN]) expect(() => assertShareDaysSupported(days, "百度网盘")).toThrow();
  });
});

describe("quarkExpiredType", () => {
  it("把天数映射成夸克自己的 closed enum（不是直接当天数用）", () => {
    expect(quarkExpiredType(0)).toBe(1); // 永久
    expect(quarkExpiredType(1)).toBe(2);
    expect(quarkExpiredType(7)).toBe(3);
    expect(quarkExpiredType(30)).toBe(4);
  });

  it("7 天绝不能再映射成 2 —— 2 在夸克语义里是 1 天（历史 bug）", () => {
    expect(quarkExpiredType(7)).not.toBe(2);
    expect(QUARK_EXPIRED_TYPES[7]).toBe(3);
  });

  it("夸克没有 180 天，必须明确报错而不是悄悄降级", () => {
    expect(() => quarkExpiredType(180)).toThrow(/夸克/);
    expect(() => quarkExpiredType(3)).toThrow(/夸克/);
  });
});

describe("quarkShareParams", () => {
  it("私密分享 → url_type 2 且带上 passcode", () => {
    expect(build({ expireDays: 7, isPublic: false, password: "a1b2" })).toEqual({ urlType: 2, expiredType: 3, passcode: "a1b2" });
  });

  it("公开分享 → url_type 1，且即使传了密码也不能出现 passcode", () => {
    expect(build({ isPublic: true, password: "a1b2" })).toEqual({ urlType: 1, expiredType: 3 });
  });

  it("私密分享没填提取码时使用随机提取码", () => {
    const randomPasscode = vi.fn(() => "wxyz");
    expect(quarkShareParams({ expireDays: 30, isPublic: false, randomPasscode }).passcode).toBe("wxyz");
    expect(randomPasscode).toHaveBeenCalledTimes(1);
  });

  it("提取码只有空白字符时同样走随机生成", () => {
    expect(build({ password: "   ", randomPasscode: () => "wxyz" }).passcode).toBe("wxyz");
  });

  it("公开分享不会调用随机提取码生成器", () => {
    const randomPasscode = vi.fn(() => "wxyz");
    quarkShareParams({ expireDays: 0, isPublic: true, randomPasscode });
    expect(randomPasscode).not.toHaveBeenCalled();
  });

  it("用户选了夸克不支持的时长时直接抛错", () => {
    expect(() => build({ expireDays: 180 })).toThrow(/夸克/);
  });
});

describe("assertYun139ShareDaysSupported", () => {
  // 移动云盘官方只给 永久 / 1 天 / 7 天（分享管理页的帮助文案明说"支持设置1天有效、
  // 7天有效、长期有效"，整站 bundle + 全部懒加载 chunk 里搜不到 30 天的分享时长）。
  // 接口的 period 是自由天数、没有封闭枚举，所以 30 天"可能"被接受、也"可能"被静默改成
  // 别的时长 —— 静默改时长正是夸克踩过的坑，因此这里如实拒绝。
  it("官方支持的三个时长通过", () => {
    expect(YUN139_SHARE_DAY_OPTIONS).toEqual([0, 1, 7]);
    for (const days of YUN139_SHARE_DAY_OPTIONS) expect(() => assertYun139ShareDaysSupported(days)).not.toThrow();
  });

  it("30 天必须报错并给出可操作的提示", () => {
    // 注意：正则里的斜杠必须转义，否则 `/中国… 永久 / 1天 /` 会在第一个 `/` 处提前闭合，
    // 整个测试文件变成语法错误 —— 而 vitest 只会把它报成"文件级失败"，
    // 用例计数不受影响（曾因此骗过一次"148/148 全绿"，见 run-tests.mjs 的注释）。
    expect(() => assertYun139ShareDaysSupported(30)).toThrow(/中国移动云盘只支持 永久 \/ 1天 \/ 7天/);
    expect(() => assertYun139ShareDaysSupported(180)).toThrow(/中国移动云盘/);
    // 永久（0）必须通过 —— 它是官方三档之一，不是"越界值"。
    expect(() => assertYun139ShareDaysSupported(0)).not.toThrow();
  });

  it("移动云盘的白名单是四家通用白名单的子集 —— 界面上的选项不会比它支持的更多", () => {
    for (const days of YUN139_SHARE_DAY_OPTIONS) expect(SHARE_DAY_OPTIONS).toContain(days);
  });
});
