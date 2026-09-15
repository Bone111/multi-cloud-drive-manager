import { describe, expect, it } from "vitest";
import {
  UNKNOWN_SHARE_NAME, shareFileNameFromPath, shareRecordDate, shareRecordExpiry,
  shareRecordFileName, shareRecordPassword, shareRecordViewCount,
} from "../electron/shareRecordFields";

// 2026-09-12 用真实登录态从 pan.baidu.com/share/record 抓到的原样记录（含 Cookie，非构造）。
// 关键点：name 是字符串 "0"，真实名字在 typicalPath —— 同一份记录里 fsIds[0]
// 与 /闲鱼 目录下名为 MobaXterm 的目录 fs_id 完全一致。
const baiduRecord = {
  appId: 250528,
  ctime: 1789119638,
  dCnt: 0,
  expiredType: 0,
  fsIds: [903515675809923],
  lastExpireTime: 1820655638,
  name: "0",
  passwd: "",
  shareId: 48074570920,
  shorturl: "1gXHuezzscIu2_wriGrX5Uw",
  status: 0,
  tCnt: 0,
  typicalPath: "/闲鱼/MobaXterm",
  vCnt: 0,
};

// 提取码。真实记录里字段名是 `passwd`，旧键链（share_pwd/pwd/password）
// 根本取不到，界面上就只能显示"云盘未返回"。
describe("shareRecordPassword", () => {
  it("百度读 passwd，且 passwd 为空串＝这条分享没有提取码", () => {
    expect(shareRecordPassword("baidu", { ...baiduRecord, passwd: "1gox" })).toBe("1gox");
    expect(shareRecordPassword("baidu", baiduRecord)).toBeUndefined();
  });

  it("百度也接受 share_pwd / pwd 这些历史键", () => {
    expect(shareRecordPassword("baidu", { share_pwd: "abcd" })).toBe("abcd");
    expect(shareRecordPassword("baidu", { pwd: "zzzz" })).toBe("zzzz");
  });

  it("夸克读 passcode（与创建分享的入参同名）", () => {
    expect(shareRecordPassword("quark", { passcode: "ab12" })).toBe("ab12");
    expect(shareRecordPassword("quark", {})).toBeUndefined();
  });

  it("阿里读 share_pwd", () => {
    expect(shareRecordPassword("aliyun", { share_pwd: "wxyz" })).toBe("wxyz");
    expect(shareRecordPassword("aliyun", { passwd: "abcd" })).toBe("abcd");
  });

  it("空串 / 空白 / 非字符串一律当作没有提取码，绝不返回空串", () => {
    for (const value of ["", "   ", 0, null, undefined, {}]) {
      expect(shareRecordPassword("baidu", { passwd: value })).toBeUndefined();
    }
    expect(shareRecordPassword("baidu", undefined)).toBeUndefined();
    expect(shareRecordPassword("baidu", null)).toBeUndefined();
  });

  it("记录里没有提取码字段、但链接自带 ?pwd= 时，从链接里取（官方「复制链接及提取码」就是这个形态）", () => {
    expect(shareRecordPassword("baidu", { passwd: "", shortlink: "https://pan.baidu.com/s/1AbCd?pwd=7k3p" })).toBe("7k3p");
    expect(shareRecordPassword("aliyun", { share_url: "https://www.alipan.com/s/xYz?pwd=ab12" })).toBe("ab12");
    // 字段里的码优先于链接里的码：两者不一致时以字段为准（链接可能是旧的）
    expect(shareRecordPassword("baidu", { passwd: "real", shortlink: "https://pan.baidu.com/s/1AbCd?pwd=stale" })).toBe("real");
  });

  it("链接里的 pwd 只认 URL 查询参数，不把路径/锚点/无关参数当提取码", () => {
    expect(shareRecordPassword("baidu", { shortlink: "https://pan.baidu.com/s/1pwd" })).toBeUndefined();
    // 移动云盘的链接带 #，且没有查询参数 —— 不能被误判
    expect(shareRecordPassword("yun139", { ...yun139Record, passwd: "" })).toBeUndefined();
    expect(shareRecordPassword("baidu", { shortlink: "https://pan.baidu.com/s/1AbCd?pwd=" })).toBeUndefined();
    expect(shareRecordPassword("baidu", { shortlink: "不是链接" })).toBeUndefined();
  });
});

describe("shareRecordFileName", () => {
  it("百度取 typicalPath 的最后一段，绝不能显示成 name 的占位值 0", () => {
    expect(shareRecordFileName("baidu", baiduRecord)).toBe("MobaXterm");
    expect(shareRecordFileName("baidu", baiduRecord)).not.toBe("0");
  });

  it("百度的 name 是纯数字占位时不回退，宁可用占位文案", () => {
    expect(shareRecordFileName("baidu", { ...baiduRecord, typicalPath: undefined })).toBe(UNKNOWN_SHARE_NAME);
    expect(shareRecordFileName("baidu", { name: "302" })).toBe(UNKNOWN_SHARE_NAME);
  });

  it("百度的 name 不是占位值时才可回退使用", () => {
    expect(shareRecordFileName("baidu", { name: "毕业照" })).toBe("毕业照");
  });

  it("百度路径带尾斜杠/Windows 分隔符也能取对名字", () => {
    expect(shareRecordFileName("baidu", { typicalPath: "/电影/合集/" })).toBe("合集");
    expect(shareRecordFileName("baidu", { typicalPath: "D:\\archive\\photos" })).toBe("photos");
  });

  it("阿里与夸克维持原有字段链（share_name 优先），不受百度改动影响", () => {
    expect(shareRecordFileName("aliyun", { share_name: "设计稿", name: "0" })).toBe("设计稿");
    expect(shareRecordFileName("quark", { file_name: "素材.zip" })).toBe("素材.zip");
    expect(shareRecordFileName("quark", {})).toBe(UNKNOWN_SHARE_NAME);
  });
});

describe("shareRecordViewCount", () => {
  it("百度用 vCnt，不能用通用键（那会恒为 0）", () => {
    expect(shareRecordViewCount("baidu", { ...baiduRecord, vCnt: 37 })).toBe(37);
    // 同一份记录里 dCnt / tCnt 是下载数与转存数，不能当成浏览数
    expect(shareRecordViewCount("baidu", { dCnt: 9, tCnt: 8, view_count: 5 })).toBe(0);
  });

  it("其它网盘维持原字段链", () => {
    expect(shareRecordViewCount("aliyun", { view_count: 12 })).toBe(12);
    expect(shareRecordViewCount("quark", { browse_count: 3 })).toBe(3);
    expect(shareRecordViewCount("quark", {})).toBe(0);
  });
});

describe("shareFileNameFromPath", () => {
  it("空值/只有分隔符时返回 undefined", () => {
    for (const value of [undefined, null, "", "/", "///"]) expect(shareFileNameFromPath(value)).toBeUndefined();
  });
});

// 2026-09-12 用真实登录态从 drive-pc.quark.cn/1/clouddrive/share/mypage/detail 取到的原样记录（截取有效期相关字段）。
const quarkRecord = {
  title: "MobaXterm",
  share_id: "53ccddd22784414bb8104c26bc872bee",
  created_at: 1789119687499,
  expired_type: 4,
  expired_days: 30,
  expired_at: 1791734399000,
  expired_left: 2580848190,
  status: 1,
};

describe("shareRecordExpiry", () => {
  it("百度：lastExpireTime 是真实到期时刻，且官方把它按长期策略算", () => {
    const expiry = shareRecordExpiry("baidu", baiduRecord);
    expect(expiry.kind).toBe("dated");
    expect(new Date(expiry.at!).getTime()).toBe(1_820_655_638_000);
    expect(expiry.longTerm).toBe(true);
    // 记录里两个字段差正好 365 天 —— 与独立接口 /api/shorturlinfo 的 expire_days=365 吻合
    expect((baiduRecord.lastExpireTime - baiduRecord.ctime) * 1000).toBe(365 * 24 * 3600 * 1000);
  });

  it("百度：没有到期时刻但 expiredType=0 时明说永久，绝不臆造日期；其它情况如实报未知", () => {
    expect(shareRecordExpiry("baidu", { ...baiduRecord, lastExpireTime: undefined })).toEqual({ kind: "permanent" });
    expect(shareRecordExpiry("baidu", { expiredType: 7 })).toEqual({ kind: "unknown" });
    expect(shareRecordExpiry("baidu", {})).toEqual({ kind: "unknown" });
  });

  it("夸克：expired_at 是毫秒时间戳，直接用", () => {
    const expiry = shareRecordExpiry("quark", quarkRecord);
    expect(expiry.kind).toBe("dated");
    expect(new Date(expiry.at!).getTime()).toBe(1_791_734_399_000);
  });

  it("夸克：expired_type=1（与创建分享时的枚举一致）＝永久", () => {
    expect(shareRecordExpiry("quark", { expired_type: 1, expired_at: 0 })).toEqual({ kind: "permanent" });
  });

  it("夸克：expired_at=0 不能显示成 1970 年", () => {
    expect(shareRecordExpiry("quark", { expired_type: 4, expired_at: 0 })).toEqual({ kind: "unknown" });
  });

  it("阿里：expiration 为空串＝长期；字段整个缺失＝未知（不猜永久）", () => {
    expect(shareRecordExpiry("aliyun", { expiration: "2026-10-01T00:00:00.000Z" }).kind).toBe("dated");
    expect(shareRecordExpiry("aliyun", { expiration: "" }).kind).toBe("permanent");
    expect(shareRecordExpiry("aliyun", { expiration: null }).kind).toBe("permanent");
    expect(shareRecordExpiry("aliyun", {}).kind).toBe("unknown");
  });
});

describe("shareRecordDate", () => {
  it("秒级 / 毫秒级 / ISO 串都能解析成同一时刻", () => {
    expect(shareRecordDate(1_789_119_638)).toBe(shareRecordDate(1_789_119_638_000));
    expect(shareRecordDate("2026-09-09T12:00:00.000Z")).toBe("2026-09-09T12:00:00.000Z");
  });

  it("移动云盘的 YYYYMMDDHHmmss 紧凑串按本地时间解析（不能当毫秒时间戳 → 2612 年）", () => {
    const parsed = shareRecordDate("20260904034537");
    expect(parsed).toBeDefined();
    const date = new Date(parsed!);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(8);   // 9 月
    expect(date.getDate()).toBe(4);
    expect(date.getHours()).toBe(3);
    expect(date.getMinutes()).toBe(45);
    expect(date.getSeconds()).toBe(37);
    // 回归守卫：旧实现把它当毫秒时间戳，年份会跑到 2612。
    expect(date.getFullYear()).toBeLessThan(2100);
  });

  it("14 位但不合法（月份 13、2 月 31 日）不按紧凑串解析", () => {
    expect(shareRecordDate("20261304034537")?.slice(0, 4)).not.toBe("2026");
    expect(shareRecordDate("20260231034537")?.slice(0, 4)).not.toBe("2026");
  });

  it("0 / 空串 / 非法值一律返回 undefined（0 会被误解成 1970 年）", () => {
    for (const value of [0, -1, "", "0", "abc", undefined, null, {}]) expect(shareRecordDate(value)).toBeUndefined();
  });
});

// 移动云盘的分享记录（字段名与取值都来自官方分享管理页真实响应，2026-09-12 抓包）。
// 关键点：文件名是 lkName（通用兜底链里的 share_name/file_name/name/title 一个都不命中），
// 提取码是 passwd，浏览量是 brwTimes，创建时间是 ctTime，到期是 expireTime，
// 失效标记是独立字段 isOutLinkInvalid（0 = 有效）。
// ⚠️ ctTime / expireTime 是 `YYYYMMDDHHmmss` 紧凑串，不是时间戳。
const yun139Record = {
  brwTimes: 12,
  ctTime: "20260904034537",
  dlTimes: 1,
  encrypt: 1,
  expireTime: "20260911034537",
  isOutLinkInvalid: 0,
  linkID: "2qidENShBsZob",
  lkName: "季度报告.xlsx",
  passwd: "sth4",
  pubType: 1,
  svTimes: 0,
  url: "https://yun.139.com/shareweb/#/w/i/2qidENShBsZob",
};

describe("shareRecordFileName —— 移动云盘", () => {
  it("读 lkName（不是通用兜底链里的 name/title）", () => {
    expect(shareRecordFileName("yun139", yun139Record)).toBe("季度报告.xlsx");
  });

  it("旧记录/好友分享回落到 linkName / dedicatedName", () => {
    expect(shareRecordFileName("yun139", { linkName: "旧分享" })).toBe("旧分享");
    expect(shareRecordFileName("yun139", { dedicatedName: "创建时的名字" })).toBe("创建时的名字");
  });

  it("一个字段都没有时给占位文案，不编一个名字", () => {
    expect(shareRecordFileName("yun139", {})).toBe(UNKNOWN_SHARE_NAME);
    // 通用兜底链能命中的 name/title 也不该被 139 采用 —— 那是别家的字段语义。
    expect(shareRecordFileName("yun139", { name: "别的网盘的字段" })).toBe(UNKNOWN_SHARE_NAME);
  });
});

describe("shareRecordPassword —— 移动云盘", () => {
  it("读 passwd", () => {
    expect(shareRecordPassword("yun139", yun139Record)).toBe("sth4");
  });

  it("好友分享（pubType 2）即使有 passwd 也不展示 —— 官方界面同样不展示", () => {
    expect(shareRecordPassword("yun139", { ...yun139Record, pubType: 2 })).toBeUndefined();
  });

  it("公开分享 passwd 为空串＝没有提取码", () => {
    expect(shareRecordPassword("yun139", { ...yun139Record, encrypt: 0, passwd: "" })).toBeUndefined();
  });
});

describe("shareRecordViewCount —— 移动云盘", () => {
  it("读 brwTimes（dlTimes 是下载数、svTimes 是转存数，用通用键取永远是 0）", () => {
    expect(shareRecordViewCount("yun139", yun139Record)).toBe(12);
    expect(shareRecordViewCount("yun139", { ...yun139Record, brwTimes: 0 })).toBe(0);
  });
});

describe("shareRecordExpiry —— 移动云盘", () => {
  it("有 expireTime 就是有期限（YYYYMMDDHHmmss 紧凑串，按本地时间解析）", () => {
    expect(shareRecordExpiry("yun139", yun139Record)).toEqual({ kind: "dated", at: new Date(2026, 8, 11, 3, 45, 37).toISOString() });
  });

  it("expireTime 字段在但为空 = 永久（官方就是靠「没有 expireTime」表达永久）", () => {
    expect(shareRecordExpiry("yun139", { ...yun139Record, expireTime: null })).toEqual({ kind: "permanent" });
    expect(shareRecordExpiry("yun139", { ...yun139Record, expireTime: 0 })).toEqual({ kind: "permanent" });
  });

  it("expireTime 字段整个不存在才算「接口没给」，不猜成永久", () => {
    const { expireTime, ...withoutExpiry } = yun139Record;
    expect(shareRecordExpiry("yun139", withoutExpiry)).toEqual({ kind: "unknown" });
  });
});
