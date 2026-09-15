import { describe, expect, it } from "vitest";
import { quarkDownloadBody, quarkDownloadIssuedCookies, quarkDownloadPath, quarkDownloadQuery, quarkDownloadRequest, quarkDownloadSizeLimited, quarkDownloadUrl, quarkDownloadUserAgent } from "../electron/quarkDownload";

/**
 * 这组断言的用途：锁住"取夸克下载直链必须用 POST + fids 数组"。
 *
 * 2026-09-13 实测：GET 已被服务端拒（405 "Request method 'GET' not supported"），
 * body 里 fids 传字符串回 500 code 15000。两种写法都会让"夸克→任意网盘"的转存在
 * 取直链这一步静默失败（日志里连下载请求都没有），所以必须有护栏。
 */
describe("quarkDownload", () => {
  it("请求地址带上夸克 PC 端的固定 query", () => {
    const url = quarkDownloadUrl(1789229970466);
    expect(url.startsWith("https://drive-pc.quark.cn" + quarkDownloadPath + "?")).toBe(true);
    const params = new URL(url).searchParams;
    expect(params.get("pr")).toBe("ucpro");
    expect(params.get("fr")).toBe("pc");
    expect(params.get("uc_param_str")).toBe("");
    expect(params.get("__t")).toBe("1789229970466");
  });

  it("请求体是 {fids:[…]}，且 fids 必须是数组（字符串会被判 500）", () => {
    const body = JSON.parse(quarkDownloadBody("daf6ff9451c64752aaf72346421c0dc9"));
    expect(Array.isArray(body.fids)).toBe(true);
    expect(body.fids).toEqual(["daf6ff9451c64752aaf72346421c0dc9"]);
    expect(Object.keys(body)).toEqual(["fids"]);
  });

  it("query 里不含 fids —— fids 只在 body 里", () => {
    expect(quarkDownloadQuery(1)).not.toContain("fids");
  });

  it("直链的 CDN 回调要的 cookie 名固定为 __puus", () => {
    expect(quarkDownloadIssuedCookies).toEqual(["__puus"]);
  });

  it("方法必须是 POST（GET 会被服务端回 405，这正是本次故障）", () => {
    const request = quarkDownloadRequest("daf6ff9451c64752aaf72346421c0dc9", 1789229970466);
    expect(request.init.method).toBe("POST");
    expect(request.init.method).not.toBe("GET");
    expect((request.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(request.url).toBe(quarkDownloadUrl(1789229970466));
    expect(JSON.parse(String(request.init.body)).fids).toEqual(["daf6ff9451c64752aaf72346421c0dc9"]);
  });

  it("UA 必须是夸克 PC 客户端标识（浏览器 UA 对 >50MB 的文件回 400 23018）", () => {
    // 2026-09-13 实测：同一账号、同一个 9.6GB 文件，只换 UA ——
    // 浏览器 UA → 400 `code 23018 download file size limit`；本 UA → 200 + download_url。
    const request = quarkDownloadRequest("ff22472bed554973b7436cd4dbe4356e", 1789229970466);
    const headers = request.init.headers as Record<string, string>;
    expect(headers["user-agent"]).toBe(quarkDownloadUserAgent);
    expect(headers["user-agent"]).toContain("quark-cloud-drive/");
    expect(headers["user-agent"]).toContain("Channel/pckk_other_ch");
    expect(headers["user-agent"]).not.toContain("Chrome/131");
  });

  it("认得出 23018 大小限制（要给出「超过上限」的提示，而不是当成普通失败）", () => {
    expect(quarkDownloadSizeLimited(400, 23018)).toBe(true);
    expect(quarkDownloadSizeLimited(400, 15000)).toBe(false);
    expect(quarkDownloadSizeLimited(200, 0)).toBe(false);
    expect(quarkDownloadSizeLimited(405, undefined)).toBe(false);
  });
});
