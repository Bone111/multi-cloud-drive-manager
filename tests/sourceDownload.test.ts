import { describe, expect, it } from "vitest";
import { formatByteSize, sourceDownloadFailureMessage, sourceDownloadMissingUrlMessage, sourceDownloadNeedsSessionCookie, sourceDownloadReferer, sourceDownloadReferers, sourceDownloadUrlFrom, sourceDownloadUserAgents } from "../electron/sourceDownload";
import { quarkDownloadUserAgent } from "../electron/quarkDownload";

/**
 * 这组断言的用途：锁住"每家的直链必须用自家的 referer"。
 *
 * 2026-09-13 实测（真实账号，只读）：阿里直链带上百度的 referer
 * `https://pan.baidu.com/disk/main` → 403
 * `<Code>AccessDenied</Code><Message>You are denied by bucket referer policy.</Message>`；
 * 换成阿里自家来源页 → 200 且字节数与源文件一致（71,659,712）。
 * 同一类坑在夸克上已经踩过一次（也是拿了百度的 referer）。
 */
describe("sourceDownload", () => {
  it("四家各有一条自己的 referer，且互不相同", () => {
    expect(sourceDownloadReferer("baidu")).toBe("https://pan.baidu.com/disk/main");
    expect(sourceDownloadReferer("aliyun")).toBe("https://www.alipan.com/");
    expect(sourceDownloadReferer("quark")).toBe("https://pan.quark.cn/");
    expect(sourceDownloadReferer("yun139")).toBe("https://yun.139.com/");
    const values = Object.values(sourceDownloadReferers);
    expect(new Set(values).size).toBe(values.length);
  });

  it("非百度网盘的 referer 绝不允许是百度（历史上两次故障都是这个）", () => {
    for (const providerId of ["aliyun", "quark", "yun139"] as const) {
      expect(sourceDownloadReferer(providerId)).not.toContain("baidu");
    }
  });

  it("referer 必须与网盘自家域名同源", () => {
    expect(new URL(sourceDownloadReferer("baidu")).hostname.endsWith("baidu.com")).toBe(true);
    expect(new URL(sourceDownloadReferer("aliyun")).hostname.endsWith("alipan.com")).toBe(true);
    expect(new URL(sourceDownloadReferer("quark")).hostname.endsWith("quark.cn")).toBe(true);
    expect(new URL(sourceDownloadReferer("yun139")).hostname.endsWith("139.com")).toBe(true);
  });

  it("只有百度与夸克的直链需要带会话 cookie", () => {
    expect(sourceDownloadNeedsSessionCookie("baidu")).toBe(true);
    expect(sourceDownloadNeedsSessionCookie("quark")).toBe(true);
    // 阿里/移动是纯签名直链，实测裸请求即 200 → 不带，少外泄一份凭据
    expect(sourceDownloadNeedsSessionCookie("aliyun")).toBe(false);
    expect(sourceDownloadNeedsSessionCookie("yun139")).toBe(false);
  });

  it("对象存储的 XML 失败体要带出 Code/Message（否则只剩 HTTP 403）", () => {
    const body = '<?xml version="1.0" encoding="UTF-8"?>\n<Error>\n  <Code>AccessDenied</Code>\n  <Message>You are denied by bucket referer policy.</Message>\n  <RequestId>6AA5804E75E74F30304458FF</RequestId>\n</Error>';
    const message = sourceDownloadFailureMessage("application/xml", body, 403);
    expect(message).toContain("403");
    expect(message).toContain("AccessDenied");
    expect(message).toContain("denied by bucket referer policy");
  });

  it("JSON 失败体沿用 error_msg/errmsg/message 的取值顺序", () => {
    expect(sourceDownloadFailureMessage("application/json", JSON.stringify({ error_msg: "sign expired" }), 403)).toBe("HTTP 403（sign expired）");
    expect(sourceDownloadFailureMessage("application/json", JSON.stringify({ errmsg: "bad token" }), 401)).toBe("HTTP 401（bad token）");
  });

  it("认不出的失败体退回裸状态码，不编造原因", () => {
    expect(sourceDownloadFailureMessage("text/html", "<html>oops</html>", 502)).toBe("HTTP 502");
    expect(sourceDownloadFailureMessage("", "", 500)).toBe("HTTP 500");
    expect(sourceDownloadFailureMessage("application/json", "not json", 500)).toBe("HTTP 500");
  });

  it("直链请求的 UA 也一家一条：百度与夸克都必须是客户端标识", () => {
    // 百度：浏览器 UA → error_code 31326；夸克：浏览器 UA → 400 `23018 download file size limit`
    expect(sourceDownloadUserAgents("baidu")).toEqual(["pan.baidu.com", "netdisk;2.2.51.6;netdisk;10.0.63;PC;android-android"]);
    expect(sourceDownloadUserAgents("quark")).toEqual([quarkDownloadUserAgent]);
    expect(sourceDownloadUserAgents("quark")[0]).toContain("quark-cloud-drive/");
    // 阿里/移动：普通浏览器 UA 就够（实测裸请求即 200）
    expect(sourceDownloadUserAgents("aliyun")).toHaveLength(1);
    expect(sourceDownloadUserAgents("yun139")).toHaveLength(1);
  });

  describe("sourceDownloadUrlFrom", () => {
    it("阿里：取顶层 url", () => {
      expect(sourceDownloadUrlFrom({ url: "https://cn-beijing-data.aliyundrive.net/x", size: 27 })).toBe("https://cn-beijing-data.aliyundrive.net/x");
    });

    it("阿里大文件：url 是空串时不能当成有直链", () => {
      expect(sourceDownloadUrlFrom({ url: "", cdn_url: "", size: 621_740_808 })).toBeUndefined();
    });

    it("夸克：取 data[0].download_url", () => {
      expect(sourceDownloadUrlFrom({ code: 0, data: [{ download_url: "https://dl-pc-sz.pds.quark.cn/f" }] })).toBe("https://dl-pc-sz.pds.quark.cn/f");
    });

    it("百度 locatedownload：直链在 urls[0].url（数组形态，旧实现读不到 → 兜底策略是死代码）", () => {
      // 2026-09-13 真实响应（截断）
      const data = { timestamp: 1789231962, client_ip: "198.51.100.10", urls: [{ url: "https://xafj-ct10.baidupcs.com/file/77e29c7a?bkt=en-82d2" }] };
      expect(sourceDownloadUrlFrom(data)).toBe("https://xafj-ct10.baidupcs.com/file/77e29c7a?bkt=en-82d2");
    });

    it("认不出直链时返回 undefined，而不是随便挑一个字符串", () => {
      expect(sourceDownloadUrlFrom({})).toBeUndefined();
      expect(sourceDownloadUrlFrom(null)).toBeUndefined();
      expect(sourceDownloadUrlFrom({ url: "not-a-url" })).toBeUndefined();
    });
  });

  it("大小上限的报错要点名文件与大小（用户才知道是哪个文件）", () => {
    const aliyunMessage = sourceDownloadMissingUrlMessage("aliyun", "CentOS-7.mp4", 4_588_568_576);
    expect(aliyunMessage).toContain("CentOS-7.mp4");
    expect(aliyunMessage).toContain("4.3 GB");
    expect(aliyunMessage).toContain("100 MB");
    const quarkMessage = sourceDownloadMissingUrlMessage("quark", "打上花火.wav", 55_779_328);
    expect(quarkMessage).toContain("打上花火.wav");
    expect(quarkMessage).toContain("53.2 MB");
  });

  it("字节格式化：小数值保留一位、大数值取整、非法值给空串", () => {
    expect(formatByteSize(27)).toBe("27 B");
    expect(formatByteSize(55_779_328)).toBe("53.2 MB");
    expect(formatByteSize(4_588_568_576)).toBe("4.3 GB");
    expect(formatByteSize(undefined)).toBe("");
    expect(formatByteSize(Number.NaN)).toBe("");
  });
});
