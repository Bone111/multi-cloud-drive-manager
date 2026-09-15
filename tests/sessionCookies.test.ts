import { describe, expect, it } from "vitest";
import { issuedCookieHeader, resolveHttpOnly } from "../electron/sessionCookies";

describe("resolveHttpOnly", () => {
  it("保存的会话里已经是 HttpOnly 就保持 HttpOnly", () => {
    expect(resolveHttpOnly(true, [])).toBe(true);
  });

  it("保存的是 false，但 jar 里已有同名 HttpOnly cookie → 必须跟着 HttpOnly", () => {
    // 这就是夸克"登录已失效"的成因：cookieRecords 一律存成 httpOnly:false，
    // 直接写回去会被 Chromium 以 EXCLUDE_OVERWRITE_HTTP_ONLY 拒绝，新值丢掉。
    expect(resolveHttpOnly(false, [{ httpOnly: true }])).toBe(true);
    expect(resolveHttpOnly(undefined, [{ httpOnly: true }])).toBe(true);
  });

  it("jar 里没有这条、或已有的不是 HttpOnly → 维持保存时的标志，不擅自升级", () => {
    expect(resolveHttpOnly(false, [])).toBe(false);
    expect(resolveHttpOnly(undefined, [])).toBe(false);
    expect(resolveHttpOnly(false, [{ httpOnly: false }])).toBe(false);
    // 同名多条时只要有一条是 HttpOnly 就不能降级
    expect(resolveHttpOnly(false, [{ httpOnly: false }, { httpOnly: true }])).toBe(true);
  });
});

describe("issuedCookieHeader", () => {
  // 夹具是夸克 POST /1/clouddrive/file/download 的真实响应头（2026-09-13 实测）。
  const realSetCookie =
    "__puus=10f2817384d5e0fe765b6b17d7c23b37AATJHlrI4qShNZnYwZtH7Aig1jPlDNzwCeGWPb0N82q89p54fsndMIcA864u1pk4JJN9U1uzqsi2KbcNz5+CJZkQAxvphEtDz0iDnxmzWITe6qAT49NgvyBfgFXvmFUeLbxOH81Al/NLnLAWBf4smcdyP7A9Vc4ZAd6oGCb7o53xZhkd7cc3DzY2v60Sl+p5Karr8rzMaaDjWJudLY6z+Mz4; Path=/; Secure; HttpOnly";

  it("取出指定的 cookie（夸克直链的 OSS 回调要的就是它）", () => {
    expect(issuedCookieHeader(realSetCookie, ["__puus"])).toBe(`__puus=${realSetCookie.slice("__puus=".length, realSetCookie.indexOf(";"))}`);
  });

  it("没给 Set-Cookie 或名字对不上 → 空串，不编造 cookie", () => {
    expect(issuedCookieHeader(null, ["__puus"])).toBe("");
    expect(issuedCookieHeader(undefined, ["__puus"])).toBe("");
    expect(issuedCookieHeader("", ["__puus"])).toBe("");
    expect(issuedCookieHeader("__pus=abc; Path=/", ["__puus"])).toBe("");
    expect(issuedCookieHeader(realSetCookie, [])).toBe("");
  });

  it("多条 cookie 被逗号拼在一起时仍能按名字定位（值里不会出现逗号）", () => {
    const joined = "__uid=xyz; Path=/; Expires=Sat, 12 Sep 2026 16:20:24 GMT, __puus=AAA+BBB/CCC==; Path=/; HttpOnly";
    expect(issuedCookieHeader(joined, ["__puus"])).toBe("__puus=AAA+BBB/CCC==");
  });

  it("名字按字面匹配，不做正则解释", () => {
    expect(issuedCookieHeader("__pus=keep; __puus=wanted; Path=/", ["__pus", "__puus"])).toBe("__pus=keep; __puus=wanted");
    expect(issuedCookieHeader("a.b=1; Path=/", ["a.b"])).toBe("a.b=1");
  });
});
