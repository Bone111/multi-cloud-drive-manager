import { describe, expect, it } from "vitest";
import { SHARE_DAY_CHOICES, SHARE_DAYS_BY_PROVIDER, providerFor, providerList, providerSupportsShareDays, shareDaysFromValue } from "../src/providerMeta";
import { providers as electronProviders } from "../electron/providers/index";
import { SHARE_DAY_OPTIONS, YUN139_SHARE_DAY_OPTIONS } from "../electron/shareParams";

/**
 * 界面能力表必须和主进程的能力表一致。
 *
 * 界面上"看得见的按钮"完全由 src/providerMeta.ts 决定，一旦它比主进程乐观，
 * 用户就会点到一个必然失败的入口 —— 这正是这次 UI 重做要消灭的东西。
 */
describe("界面能力表与主进程保持一致", () => {
  it("四家网盘的上传能力完全对齐", () => {
    for (const provider of providerList) {
      expect(provider.capabilities.upload, provider.id).toBe(electronProviders[provider.id].capabilities.upload);
    }
  });

  it("创建分享能力完全对齐 —— 四家都能创建分享", () => {
    for (const provider of providerList) {
      expect(provider.capabilities.share, provider.id).toBe(electronProviders[provider.id].capabilities.share);
      expect(provider.capabilities.share, provider.id).toBe(true);
    }
    // 移动云盘的分享能力是后来接上的（走编排网关 outlink 接口族），
    // 界面与主进程必须同时为 true，否则会出现"界面有按钮、点了必失败"。
    expect(providerFor("yun139").capabilities.share).toBe(true);
    expect(providerFor("yun139").capabilities.shareRecords).toBe(true);
  });

  it("读不到分享记录的网盘，也一定不支持创建分享（不存在只有一半的网盘）", () => {
    for (const provider of providerList) {
      if (provider.capabilities.shareRecords) expect(provider.capabilities.share, provider.id).toBe(true);
    }
  });

  it("复制能力四家都开放 —— browser.ts 的 mutateProviderFile 为四家都实现了 copy 分支", () => {
    for (const provider of providerList) expect(provider.capabilities.copy, provider.id).toBe(true);
  });

  it("会员等级能力与主进程对齐：只有移动云盘为 false（它网页端没有会员接口）", () => {
    for (const provider of providerList) {
      expect(provider.capabilities.membership, provider.id).toBe(electronProviders[provider.id].capabilities.membership);
    }
    // 界面靠这个位决定显示"真实等级"还是"该网盘不提供"，它比主进程乐观就会显示一个
    // 永远读不到的等级；反之会白丢一个能查的等级。
    expect(providerFor("yun139").capabilities.membership).toBe(false);
    for (const id of ["baidu", "aliyun", "quark"] as const) {
      expect(providerFor(id).capabilities.membership, id).toBe(true);
    }
  });

  it("登录方式与主进程的 loginMode 不矛盾：二维码 / 官方登录页 / 粘贴凭据都有对应实现", () => {
    for (const provider of providerList) {
      expect(["qr", "page", "credential"]).toContain(provider.loginMode);
      expect(provider.loginHint.length).toBeGreaterThan(4);
    }
    // 中国移动云盘走"粘贴授权凭据"：官方登录页被短信验证码 + 阿里云滑块锁死，
    // 扫码也没有可直调的二维码接口（见 electron/browser.ts 的 importYun139Credential）。
    expect(providerFor("yun139").loginMode).toBe("credential");
  });

  it("分享健康度检查能力与主进程对齐且四家都为 true", () => {
    for (const provider of providerList) {
      expect(provider.capabilities.shareHealthCheck, provider.id)
        .toBe(electronProviders[provider.id].capabilities.shareHealthCheck);
      expect(provider.capabilities.shareHealthCheck, provider.id).toBe(true);
    }
  });

  it("能读分享记录的网盘也应能做健康度检查（两者同域，不应出现只支持其一的网盘）", () => {
    for (const provider of providerList) {
      if (provider.capabilities.shareRecords) {
        expect(provider.capabilities.shareHealthCheck, provider.id).toBe(true);
      }
    }
  });
});

describe("分享有效期取值", () => {
  it("界面提供的四个时长与 shareParams 的白名单逐一对齐", () => {
    expect(SHARE_DAY_CHOICES.map((choice) => choice.days)).toEqual(SHARE_DAY_OPTIONS);
    expect(SHARE_DAY_OPTIONS).toEqual([0, 1, 7, 30]);
  });

  it("界面字符串能还原成接口需要的天数（0 = 永久）", () => {
    expect(shareDaysFromValue("永久")).toBe(0);
    expect(shareDaysFromValue("1天")).toBe(1);
    expect(shareDaysFromValue("7天")).toBe(7);
    expect(shareDaysFromValue("30天")).toBe(30);
  });

  it("界面字符串必须两两不同，否则分段控件会同时点亮两项", () => {
    const values = SHARE_DAY_CHOICES.map((choice) => choice.value);
    expect(new Set(values).size).toBe(values.length);
  });

  it("无效取值退回永久，绝不猜一个更短的有效期去骗过接口", () => {
    expect(shareDaysFromValue("180天")).toBe(0);
    expect(shareDaysFromValue("")).toBe(0);
  });
});

/**
 * 各家的时长白名单必须与主进程一一对齐。
 *
 * 界面按 `SHARE_DAYS_BY_PROVIDER` 判断"这个时长能不能分享给当前队列"，
 * 主进程按 `assertYun139ShareDaysSupported` / `assertShareDaysSupported` 真正拒请求。
 * 两边一旦不一致，就会退化成"界面说可以、点下去必失败"，或者反过来
 * "明明能用却提前被判成不支持" —— 两种都是这类改动最容易留下的错。
 */
describe("各家分享有效期白名单与主进程对齐", () => {
  it("移动云盘只有 永久 / 1 天 / 7 天，且与 shareParams 的白名单逐一对齐", () => {
    expect(SHARE_DAYS_BY_PROVIDER.yun139).toEqual(YUN139_SHARE_DAY_OPTIONS);
    expect(YUN139_SHARE_DAY_OPTIONS).toEqual([0, 1, 7]);
    expect(SHARE_DAYS_BY_PROVIDER.yun139).not.toContain(30);
  });

  it("其余三家都开放四档，且与通用白名单逐一对齐", () => {
    for (const id of ["baidu", "aliyun", "quark"] as const) {
      expect(SHARE_DAYS_BY_PROVIDER[id], id).toEqual(SHARE_DAY_OPTIONS);
    }
  });

  it("providerSupportsShareDays 与白名单同源，不另写一套判断", () => {
    for (const provider of providerList) {
      for (const choice of SHARE_DAY_CHOICES) {
        expect(providerSupportsShareDays(provider.id, choice.days), `${provider.id}/${choice.days}`)
          .toBe(SHARE_DAYS_BY_PROVIDER[provider.id].includes(choice.days));
      }
    }
    expect(providerSupportsShareDays("yun139", 30)).toBe(false);
    expect(providerSupportsShareDays("yun139", 0)).toBe(true);
    expect(providerSupportsShareDays("baidu", 30)).toBe(true);
  });

  it("未知网盘按通用白名单处理，宁可多问一次也不误判成不支持", () => {
    expect(providerSupportsShareDays("nope" as never, 30)).toBe(true);
  });

  it("每个网盘的白名单都是界面通用表的子集 —— 界面上不可能出现比它更多的选项", () => {
    for (const provider of providerList) {
      for (const days of SHARE_DAYS_BY_PROVIDER[provider.id]) {
        expect(SHARE_DAY_OPTIONS, provider.id).toContain(days);
      }
    }
  });
});

describe("展示信息", () => {
  it("每家都有短名、首字与品牌色，缺一个 tab 就会空掉", () => {
    for (const provider of providerList) {
      expect(provider.short.length, provider.id).toBeGreaterThan(0);
      expect(provider.initials.length).toBe(1);
      expect(provider.color).toMatch(/^#[0-9a-f]{6}$/i);
      expect(provider.tint).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("未知 id 退回第一家，界面不会因为一个坏数据整片白屏", () => {
    expect(providerFor("nope" as never).id).toBe(providerList[0].id);
  });
});
