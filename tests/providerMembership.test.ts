import { describe, expect, it } from "vitest";
import {
  aliyunMembership,
  baiduMembership,
  normalizeProviderMembership,
  quarkMembership,
  yun139Membership,
} from "../electron/providerMembership";

/**
 * 夹具全部是 2026-09-12 真实登录态的抓包原文（只删掉无关字段，数值与枚举一字未改）。
 * 只喂手编的"理想 JSON"测不出真实枚举，等于没测。
 */

/** 百度 uinfo 原文（该账号实测是普通用户）。 */
const baiduReal = {
  avatar_url: "https://himg.bdimg.com/sys/portrait/item/public.1.a1d20dbf.1oXmFARPG0lXz4kUOJx7CA.jpg",
  baidu_name: "阿离怕怕",
  errmsg: "succ",
  errno: 0,
  netdisk_name: "",
  request_id: "140425080320818776",
  uk: 3637909804,
  vip_type: 0,
};

/** 阿里 vip/info 原文（该账号 vipList 为空 = 没有付费会员）。 */
const aliyunReal = {
  identity: "member",
  level: null,
  icon: "https://gw.alicdn.com/imgextra/i4/O1CN011OJjBy1d0HX7skZVX_!!6000000003673-2-tps-60-60.png",
  mediumIcon: "https://gw.alicdn.com/imgextra/i1/O1CN01jWlchk1ViEc7gSHQI_!!6000000002686-2-tps-192-60.png",
  status: "normal",
  autoRenew: false,
  vipCode: null,
  vipList: [],
};

/** 夸克 member 原文（该账号是体验超级会员）。 */
const quarkReal = {
  status: 200,
  code: 0,
  message: "",
  timestamp: 1789194761,
  data: {
    member_type: "EXP_SVIP",
    exp_svip_exp_at: 1797955200000,
    image_backup: 1,
    created_at: 1705229186000,
    member_info: { video_save_to_remains: 3, file_save_to_remains: 200 },
    acc_status: 0,
    secret_use_capacity: 2845562363359,
    use_capacity: 2845562363359,
    is_new_user: false,
    member_status: { SUPER_VIP: "UNPAID", MINI_VIP: "UNPAID", VIP: "UNPAID", Z_VIP: "UNPAID" },
    secret_total_capacity: 6597069766656,
    exp_at: 1797955200000,
    total_capacity: 6597069766656,
  },
};

describe("百度会员等级（uinfo 的 vip_type）", () => {
  it("vip_type 0 是普通用户，不是「未识别」", () => {
    expect(baiduMembership(baiduReal)).toMatchObject({ kind: "none", label: "普通用户", code: "0" });
  });

  it("1=会员，2=超级会员", () => {
    expect(baiduMembership({ vip_type: 1 })).toMatchObject({ kind: "vip", label: "会员" });
    expect(baiduMembership({ vip_type: 2 })).toMatchObject({ kind: "svip", label: "超级会员" });
  });

  it("接口没给 vip_type 时返回 null（读不到），不兜底成普通用户", () => {
    expect(baiduMembership({ errno: 0 })).toBeNull();
    expect(baiduMembership(null)).toBeNull();
    expect(baiduMembership({ vip_type: "abc" })).toBeNull();
  });

  it("认不出来的枚举落到 unknown 并把原值带出来，不猜", () => {
    expect(baiduMembership({ vip_type: 7 })).toMatchObject({ kind: "unknown", code: "7" });
  });
});

describe("阿里会员等级（vip/info 的 vipList）", () => {
  it("vipList 为空数组 = 确定的「没有付费会员」（官方前端就是这么判的）", () => {
    expect(aliyunMembership(aliyunReal)).toMatchObject({ kind: "none", label: "普通用户" });
  });

  it("字段整个缺失才是读不到", () => {
    expect(aliyunMembership({ identity: "member" })).toBeNull();
    expect(aliyunMembership(null)).toBeNull();
  });

  it("vip → 会员，svip.8t → 超级会员", () => {
    expect(aliyunMembership({ vipList: [{ code: "vip", expire: 1800000000 }] })).toMatchObject({ kind: "vip", code: "vip" });
    expect(aliyunMembership({ vipList: [{ code: "svip.8t", expire: 1800000000 }] })).toMatchObject({ kind: "svip", code: "svip.8t" });
  });

  it("同时挂着 vip 与 svip 时取 svip（升级后旧会员还没到期）", () => {
    const result = aliyunMembership({ vipList: [{ code: "vip", expire: 1800000000 }, { code: "svip", expire: 1900000000 }] });
    expect(result).toMatchObject({ kind: "svip", code: "svip" });
  });

  it("expire 是秒，要换算成毫秒 —— 官方前端用的是 dayjs.unix(expire)", () => {
    const result = aliyunMembership({ vipList: [{ code: "svip", expire: 1800000000 }] });
    expect(result?.expiresAt).toBe(1800000000000);
  });

  it("vipList 里只有认不出来的 code 时落 unknown", () => {
    expect(aliyunMembership({ vipList: [{ code: "unknown_plan", expire: 1800000000 }] })).toMatchObject({ kind: "unknown", code: "unknown_plan" });
  });
});

describe("夸克会员等级（member 信封的 data.member_type）", () => {
  it("真实抓包里的 EXP_SVIP 是「体验超级会员」，不能显示成正式超级会员", () => {
    expect(quarkMembership(quarkReal)).toMatchObject({ kind: "trialSvip", label: "体验超级会员", code: "EXP_SVIP" });
  });

  it("枚举全表：NORMAL / VIP / SUPER_VIP / EXP_VIP / EXP_SVIP", () => {
    const kind = (member_type: string) => quarkMembership({ data: { member_type } })?.kind;
    expect(kind("NORMAL")).toBe("none");
    expect(kind("VIP")).toBe("vip");
    expect(kind("SUPER_VIP")).toBe("svip");
    expect(kind("EXP_VIP")).toBe("trialVip");
    expect(kind("EXP_SVIP")).toBe("trialSvip");
  });

  it("exp_at 是毫秒，原样带出", () => {
    expect(quarkMembership(quarkReal)?.expiresAt).toBe(1797955200000);
  });

  it("没有 member_type 时返回 null", () => {
    expect(quarkMembership({ data: { total_capacity: 1 } })).toBeNull();
    expect(quarkMembership(null)).toBeNull();
  });
});

describe("移动 139：网页端没有会员接口", () => {
  it("恒为 null（界面按能力位显示「该网盘不提供」，不编等级）", () => {
    expect(yun139Membership()).toBeNull();
    expect(normalizeProviderMembership("yun139", { diskSize: 51200, freeDiskSize: 34069 })).toBeNull();
  });
});

describe("分派与防跨家兜底", () => {
  it("四家各自的真实 payload 走 normalizeProviderMembership 得到各自结果", () => {
    expect(normalizeProviderMembership("baidu", baiduReal)?.kind).toBe("none");
    expect(normalizeProviderMembership("aliyun", aliyunReal)?.kind).toBe("none");
    expect(normalizeProviderMembership("quark", quarkReal)?.kind).toBe("trialSvip");
    expect(normalizeProviderMembership("yun139", quarkReal)).toBeNull();
  });

  it("不跨网盘兜底：把夸克的 payload 喂给百度，读不到就是读不到", () => {
    expect(normalizeProviderMembership("baidu", quarkReal)).toBeNull();
    expect(normalizeProviderMembership("aliyun", baiduReal)).toBeNull();
  });
});
