import { describe, expect, it } from "vitest";
import {
  yun139AccountFromAccessToken,
  yun139DecryptOutLink,
  yun139EncryptOutLink,
  yun139OutLinkHeaders,
} from "../electron/yun139ShareCrypto";

describe("yun139ShareCrypto", () => {
  it("加密→解密往返一致（对象输入）", () => {
    const payload = { getOutLinkInfoReq: { account: "13800138000", linkID: "2nFZ6rCGSKFi2", pCaID: "root" } };
    const enc = yun139EncryptOutLink(payload);
    expect(typeof enc).toBe("string");
    expect(JSON.parse(yun139DecryptOutLink(enc))).toEqual(payload);
  });

  it("解密会自动去掉密文里的空白（官方响应有时带空格）", () => {
    const enc = yun139EncryptOutLink({ a: 1 });
    // 在中间插入空格，模拟官方响应里的空白
    const spaced = enc.slice(0, 20) + " \n " + enc.slice(20);
    expect(yun139DecryptOutLink(spaced)).toBe('{"a":1}');
  });

  it("畸形/空密文解密抛错，不让调用方静默吞", () => {
    expect(() => yun139DecryptOutLink("")).toThrow();
    expect(() => yun139DecryptOutLink("too-short")).toThrow();
    expect(() => yun139DecryptOutLink("////")).toThrow();
  });

  it("yun139AccountFromAccessToken：从 Authorization 解出手机号", () => {
    // accessToken = base64("pc:手机号:令牌|<seg>|<exp>")
    const token = Buffer.from("pc:13800138000:tok|1|RCS|1791746324130").toString("base64");
    expect(yun139AccountFromAccessToken(token)).toBe("13800138000");
    // 已带 Basic 前缀也能解
    expect(yun139AccountFromAccessToken(`Basic ${token}`)).toBe("13800138000");
  });

  it("yun139AccountFromAccessToken：畸形/空 → 空串，不抛", () => {
    expect(yun139AccountFromAccessToken("")).toBe("");
    expect(yun139AccountFromAccessToken(undefined as unknown as string)).toBe("");
    expect(yun139AccountFromAccessToken("not-base64!!")).toBe("");
  });

  it("yun139OutLinkHeaders：无 Basic 前缀会补上，且带全套必需头", () => {
    const h = yun139OutLinkHeaders("abc");
    expect(h.Authorization).toBe("Basic abc");
    expect(h["Content-Type"]).toBe("application/json;charset=UTF-8");
    expect(h["X-Yun-Api-Version"]).toBe("v1");
    expect(h["hcy-cool-flag"]).toBe("1");
    // 已有 Basic 前缀不重复拼
    expect(yun139OutLinkHeaders("Basic abc").Authorization).toBe("Basic abc");
  });
});