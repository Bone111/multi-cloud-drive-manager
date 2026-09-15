import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { looksLikeYun139Authorization, extractYun139Credential, parseYun139Authorization, yun139CancelShare, yun139CreateShare, yun139ListShares, yun139NormalizeParentId, yun139PartSize, yun139ResolveFolderId, yun139RootFolderId, yun139Sign, yun139StableStringify, yun139Timestamp } from "../electron/yun139Web";

const buildToken = (body: string) => Buffer.from(body, "utf8").toString("base64");

describe("yun139Sign", () => {
  // 与实现刻意用不同的写法：逐 UTF-8 字节排序 + 手写 base64，用来交叉验证移植是否
  // 走样（签名错了的话，每一个控制面请求都会被服务端拒掉，且报错不会指出是签名）。
  const referenceSign = (bodyText: string, ts: string, randStr: string): string => {
    const md5 = (value: string) => createHash("md5").update(value, "utf8").digest("hex");
    const encoded = encodeURIComponent(bodyText)
      .replace(/%21/g, "!")
      .replace(/%27/g, "'")
      .replace(/%28/g, "(")
      .replace(/%29/g, ")")
      .replace(/%2A/g, "*");
    const sorted = Array.from(encoded)
      .sort((left, right) => (Buffer.from(left, "utf8") < Buffer.from(right, "utf8") ? -1 : 1))
      .join("");
    const base = Buffer.from(sorted, "utf8").toString("base64");
    return md5(md5(base) + md5(`${ts}:${randStr}`)).toUpperCase();
  };

  it("与独立实现的参考结果一致", () => {
    const body = '{"parentFileId":"/","name":"季度报告 2026 第1版.xlsx","type":"folder"}';
    expect(yun139Sign(body, "2026-09-12 03:04:05", "AbCdEfGh12345678")).toBe(referenceSign(body, "2026-09-12 03:04:05", "AbCdEfGh12345678"));
  });

  it("是 32 位大写十六进制（AList 最后一步取了 ToUpper）", () => {
    expect(yun139Sign("{}", "2026-09-12 00:00:00", "0123456789abcdef")).toMatch(/^[0-9A-F]{32}$/);
  });

  it("只取决于 body 的字符多重集：键序不同不影响签名", () => {
    // 这正是 stableStringify 排序 + 逐字符排序带来的性质，也是"服务端可能重排 JSON
    // 后再验签"这一风险的兜底。
    const left = yun139StableStringify({ b: 2, a: 1, c: [3, 4] });
    const right = '{"c":[4,3],"a":1,"b":2}';
    expect(left).not.toBe(right);
    expect(yun139Sign(left, "2026-09-12 03:04:05", "ZZZZZZZZZZZZZZZZ")).toBe(yun139Sign(right, "2026-09-12 03:04:05", "ZZZZZZZZZZZZZZZZ"));
  });

  it("时间戳或随机串变了签名必须跟着变", () => {
    const body = '{"fileId":"abc"}';
    expect(yun139Sign(body, "2026-09-12 03:04:05", "aaaaaaaaaaaaaaaa")).not.toBe(yun139Sign(body, "2026-09-12 03:04:06", "aaaaaaaaaaaaaaaa"));
    expect(yun139Sign(body, "2026-09-12 03:04:05", "aaaaaaaaaaaaaaaa")).not.toBe(yun139Sign(body, "2026-09-12 03:04:05", "aaaaaaaaaaaaaaab"));
  });
});

describe("yun139StableStringify", () => {
  it("递归按键排序，且与 Go encoding/json 的 map 行为一致", () => {
    expect(yun139StableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(yun139StableStringify([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
  });

  it("undefined 字段直接省略，不产生 null", () => {
    expect(yun139StableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe("yun139Timestamp", () => {
  it("是 2006-01-02 15:04:05 形状且使用本地时间", () => {
    const date = new Date(2026, 8, 12, 3, 4, 5);
    expect(yun139Timestamp(date)).toBe("2026-09-12 03:04:05");
  });
});

describe("parseYun139Authorization", () => {
  it("解出账号、令牌与过期时间（令牌保留完整竖线串）", () => {
    const credential = parseYun139Authorization(buildToken("pc:13800138000:AAA|BBB|CCC|1767225600000"));
    expect(credential.prefix).toBe("pc");
    expect(credential.account).toBe("13800138000");
    // 续期接口要的是整段 token，而不是某一段。
    expect(credential.token).toBe("AAA|BBB|CCC|1767225600000");
    expect(credential.expiresAt).toBe(1767225600000);
  });

  it("带 Basic 前缀也认（界面里从 DevTools 复制的就是带前缀的）", () => {
    expect(parseYun139Authorization(`Basic ${buildToken("pc:13900139000:AAA|BBB|CCC|1767225600000")}`).account).toBe("13900139000");
  });

  it("格式不对时报出可读错误，而不是返回半截数据", () => {
    expect(() => parseYun139Authorization(buildToken("not-a-token"))).toThrow(/pc:手机号:令牌/);
    expect(() => parseYun139Authorization("not base64 at all !!")).toThrow();
  });

  it("没有第 4 段时不猜过期时间", () => {
    expect(parseYun139Authorization(buildToken("pc:13800138000:AAA|BBB")).expiresAt).toBeUndefined();
    expect(parseYun139Authorization(buildToken("pc:13800138000:AAA|BBB|CCC|not-a-number")).expiresAt).toBeUndefined();
  });
});

describe("looksLikeYun139Authorization", () => {
  const token = buildToken("pc:13800138000:AAA|BBB|CCC|1767225600000");

  it("认出真实形状的令牌（用于在登录窗口的存储里挑候选）", () => {
    expect(looksLikeYun139Authorization(token)).toBe(true);
  });

  it("拒绝无关字符串：本地存储里的 JSON、空串、带空格的字符串、普通 JWT", () => {
    expect(looksLikeYun139Authorization("")).toBe(false);
    expect(looksLikeYun139Authorization('{"theme":"dark","locale":"zh-CN","sidebar":true}')).toBe(false);
    expect(looksLikeYun139Authorization("  ")).toBe(false);
    expect(looksLikeYun139Authorization(buildToken("user:12345"))).toBe(false);
    expect(looksLikeYun139Authorization("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop")).toBe(false);
    expect(looksLikeYun139Authorization("a".repeat(5000))).toBe(false);
  });
});

describe("extractYun139Credential", () => {
  // 这是移动云盘**唯一**的登录入口（扫码/短信都在服务端被堵死），用户在开发者工具里
  // 复制到的东西五花八门，所以这里把"能容忍的写法"逐条钉死——少认一种，用户就会看到
  // 一句模糊的"无法识别"，然后不知道该复制哪一段。
  const auth = buildToken("pc:13800138000:AAA|BBB|CCC|1767225600000");
  const token = "AAA|BBB|CCC|1767225600000";

  it("整条 Cookie 字符串（应用 → Cookie 里直接全选复制）", () => {
    const cookie = `a_k=sxyz; authorization=Basic ${auth}; auth_token=${token}; ud_id=abc123`;
    const credential = extractYun139Credential(cookie);
    expect(credential.account).toBe("13800138000");
    expect(credential.token).toBe(token);
    expect(credential.expiresAt).toBe(1767225600000);
    // 交出去的 authorization 必须**不带 `Basic ` 前缀**，否则拼进请求头会变成 `Basic Basic ...`。
    expect(credential.authorization).toBe(auth);
    expect(credential.authorization.startsWith("Basic ")).toBe(false);
  });

  it("带 `Basic ` 前缀的单个值（Network 面板里复制请求头的写法）", () => {
    expect(extractYun139Credential(`Basic ${auth}`).account).toBe("13800138000");
  });

  it("一行 curl 也能吃下来（-H 'authorization: Basic ...'）", () => {
    const curl = `curl 'https://yun.139.com/' -H 'authorization: Basic ${auth}' -H 'caller: web'`;
    expect(extractYun139Credential(curl).token).toBe(token);
  });

  it("只贴 authorization 的值本身（最省事但最容易漏前缀的写法）", () => {
    expect(extractYun139Credential(auth).authorization).toBe(auth);
  });

  it("只贴 auth_token 时，从 ORCHES-I-ACCOUNT-ENCRYPT 里把手机号找回来再拼", () => {
    const encrypted = Buffer.from("13800138000", "utf8").toString("base64");
    const cookie = `ORCHES-I-ACCOUNT-ENCRYPT=${encrypted}; auth_token=${token}`;
    const credential = extractYun139Credential(cookie);
    expect(credential.account).toBe("13800138000");
    expect(credential.authorization).toBe(auth);
  });

  it("只贴 auth_token 又没有手机号线索时明确报错，绝不猜一个号拼出必然鉴权失败的令牌", () => {
    expect(() => extractYun139Credential(`auth_token=${token}`)).toThrow(/缺少手机号/);
  });

  it("完全认不出时报可读错误，并指出该去哪里复制", () => {
    expect(() => extractYun139Credential("hello world, 这不是凭据")).toThrow(/无法识别/);
    expect(() => extractYun139Credential("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop")).toThrow(/无法识别/);
  });

  it("空输入单独报错（别让空粘贴走到「无法识别」那条更费解的路）", () => {
    expect(() => extractYun139Credential("")).toThrow(/请先粘贴/);
    expect(() => extractYun139Credential("   ")).toThrow(/请先粘贴/);
  });

  it("抠出来的 authorization 能被 parseYun139Authorization 反解回同一组账号/令牌", () => {
    const credential = extractYun139Credential(auth);
    const parsed = parseYun139Authorization(credential.authorization);
    expect(parsed.account).toBe(credential.account);
    expect(parsed.token).toBe(credential.token);
  });
});

describe("yun139PartSize", () => {
  it("默认 100 MB，超过 30 GB 时放宽到 512 MB（网盘对分片数量有上限）", () => {
    expect(yun139PartSize(10 * 1024 * 1024)).toBe(100 * 1024 * 1024);
    expect(yun139PartSize(30 * 1024 * 1024 * 1024)).toBe(100 * 1024 * 1024);
    expect(yun139PartSize(30 * 1024 * 1024 * 1024 + 1)).toBe(512 * 1024 * 1024);
  });
});

describe("yun139NormalizeParentId", () => {
  // 回归护栏：渲染层对非阿里网盘一律发根标记 "0"（夸克的约定），阿里发 "root"。
  // 移动云盘只认 "/"。曾经把 "0" 原样透传给 /file/create，服务端返回
  // 「请求参数不合法(00010002)」——表现就是拖拽上传"成功 0 个，失败 1 个"。
  it("把各家的根标记都收敛成移动云盘的根 \"/\"", () => {
    expect(yun139NormalizeParentId(undefined)).toBe("/");
    expect(yun139NormalizeParentId("")).toBe("/");
    expect(yun139NormalizeParentId("root")).toBe("/");
    expect(yun139NormalizeParentId("0")).toBe("/");
    expect(yun139NormalizeParentId("/")).toBe("/");
  });

  it("真实目录 ID 原样保留（移动云盘的 ID 形如 Fxxxxxxxx，不是数字也不是 root）", () => {
    expect(yun139NormalizeParentId("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv")).toBe("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv");
    expect(yun139NormalizeParentId("FgYehIFGayoJXmdic7KhHH5LtpmMimsCC")).toBe("FgYehIFGayoJXmdic7KhHH5LtpmMimsCC");
  });

  it("根 ID 常量本身也当根处理（幂等）", () => {
    expect(yun139NormalizeParentId(yun139RootFolderId)).toBe(yun139RootFolderId);
  });
});

describe("yun139ResolveFolderId", () => {
  // 回归护栏（2026-09-15）：「列目录」这条路当初只把 "root"/"/" 当根，漏了渲染层实际会发的
  // "0" —— 于是 "0" 被当成真目录 id 送进 /file/list，服务端回 500，表现是
  // 「移动云盘的文件列表打不开、转存过去的文件看不见」，而上传却是好的。
  it("渲染层的根标记一律解析成 \"/\"（夸克约定发的是 \"0\"）", () => {
    expect(yun139ResolveFolderId("0")).toBe("/");
    expect(yun139ResolveFolderId("root")).toBe("/");
    expect(yun139ResolveFolderId("/")).toBe("/");
    expect(yun139ResolveFolderId("")).toBe("/");
  });

  it("非根目录优先用调用方给的 provider 侧 ID，其次用记住的映射，最后用原值", () => {
    expect(yun139ResolveFolderId("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv", "FproviderSide", "Fremembered")).toBe("FproviderSide");
    expect(yun139ResolveFolderId("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv", undefined, "Fremembered")).toBe("Fremembered");
    // listYun139Files 回填的 id 就是 fileId，所以原值兜底是成立的。
    expect(yun139ResolveFolderId("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv")).toBe("FhFkRfZI48684Zd2fqaxMNZczFj7hOPmv");
  });
});

describe("移动云盘分享接口", () => {
  // 协议基准：官方网页的分享 / 分享管理页（懒加载 chunk）与 GitHub 公开 SDK
  // `kong-hen/cloud_driver_sdk` 的 Yun139/share.py + dev.md curl 实测三方一致。
  // 这里用假 fetch 接住请求，把"URL / 请求体 / 响应解析"三件事都钉死。
  const token = buildToken("pc:13800138000:abcdef|1|RCS|9999999999999|rest");
  const context = { session: { accessToken: token }, accountKey: "yun139-share-test" };
  const base = "https://yun.139.com/orchestration/personalCloud-rebuild/outlink/v1.0";

  const stubFetch = (respond: (url: string, body: any, index: number) => any) => {
    const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init: any) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body, headers: init?.headers || {} });
      return { ok: true, status: 200, json: async () => respond(url, body, calls.length - 1) } as unknown as Response;
    }) as unknown as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = original; } };
  };

  const created = (linkUrl: string, passwd: string, linkID: string) => ({
    success: true,
    code: "0",
    message: "OK",
    data: { result: { resultCode: "0", resultDesc: "" }, getOutLinkRes: { getOutLinkResSet: [{ objID: "obj-1", passwd, linkID, linkUrl, linkUrlMin: null }] } },
  });

  it("创建私密 7 天分享：走编排网关的 getOutLink，period 按天传，提取码取服务端回传值", async () => {
    const stub = stubFetch(() => created("https://yun.139.com/shareweb/#/w/i/2qidENShBsZob", "sth4", "2qidENShBsZob"));
    try {
      const result = await yun139CreateShare(context, { fileId: "FfilwKFmpPNBOWV3CFfmpJMZm5xx4aTyaT", fileName: "季度报告.xlsx", expireDays: 7, isPublic: false, isFolder: false });
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0].url).toBe(`${base}/getOutLink`);
      const req = stub.calls[0].body.getOutLinkReq;
      expect(req.encrypt).toBe(1);            // 1 = 需要提取码
      expect(req.period).toBe(7);             // 单位是天（periodUnit=1）
      expect(req.periodUnit).toBe(1);
      expect(req.pubType).toBe(1);            // 1 = 普通外链（2 才是分享给好友）
      expect(req.subLinkType).toBe(0);
      expect(req.coIDLst).toEqual(["FfilwKFmpPNBOWV3CFfmpJMZm5xx4aTyaT"]);
      expect(req.caIDLst).toEqual([]);
      expect(req.dedicatedName).toBe("季度报告.xlsx");
      expect(req.commonAccountInfo).toEqual({ account: "13800138000", accountType: 1 });
      // 请求头必须带网页同款 caller 与签名，否则服务端直接拒。
      expect(stub.calls[0].headers.caller).toBe("web");
      expect(stub.calls[0].headers["mcloud-sign"]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},[A-Za-z0-9]{16},[0-9A-F]{32}$/);
      expect(result).toEqual({ url: "https://yun.139.com/shareweb/#/w/i/2qidENShBsZob", password: "sth4", shareId: "2qidENShBsZob" });
    } finally {
      stub.restore();
    }
  });

  it("创建公开永久分享：不带 period（永久就是缺省），且不展示服务端回传的提取码", async () => {
    const stub = stubFetch(() => created("https://yun.139.com/shareweb/#/w/i/abc", "zzzz", "abc"));
    try {
      const result = await yun139CreateShare(context, { fileId: "F1", fileName: "照片", expireDays: 0, isPublic: true, isFolder: false });
      const req = stub.calls[0].body.getOutLinkReq;
      expect(req.encrypt).toBe(0);            // 0 = 不需要提取码
      // 关键：永久分享必须"整个字段省略"，不能传 period: 0（会被当成越界值）。
      expect("period" in req).toBe(false);
      // 公开分享即使服务端回了 passwd 也不能展示，否则会出现"显示了提取码却不需要"。
      expect(result.password).toBeUndefined();
      expect(result.url).toBe("https://yun.139.com/shareweb/#/w/i/abc");
    } finally {
      stub.restore();
    }
  });

  it("分享文件夹：ID 进 caIDLst、coIDLst 留空（官方 handleConfigShare 就是这么分的）", async () => {
    const stub = stubFetch(() => created("https://yun.139.com/shareweb/#/w/i/folder1", "abcd", "folder1"));
    try {
      await yun139CreateShare(context, { fileId: "FfolderId0000000000000000000000000", fileName: "项目资料", expireDays: 0, isPublic: false, isFolder: true });
      const req = stub.calls[0].body.getOutLinkReq;
      // 文件夹 ID 塞进 coIDLst 会被服务端当成"文件不存在"（mcsCode 200000400）。
      expect(req.caIDLst).toEqual(["FfolderId0000000000000000000000000"]);
      expect(req.coIDLst).toEqual([]);
    } finally {
      stub.restore();
    }
  });

  it("创建失败时把 mcsCode 映射成官方文案（success 仍为 true、message 恒为 OK，只有 mcsCode 能区分原因）", async () => {
    const stub = stubFetch(() => ({ success: true, code: "0", mcsCode: "200000768", message: "OK", data: { result: { resultCode: "0", resultDesc: "" } } }));
    try {
      await expect(yun139CreateShare(context, { fileId: "F1", fileName: "敏感词", expireDays: 1, isPublic: true, isFolder: false }))
        .rejects.toThrow(/名称含敏感词.*200000768/);
    } finally {
      stub.restore();
    }
  });

  it("没有 mcsCode 也没有 resultDesc 时才用「未返回分享链接」兜底（这条会被 diagnostics 认出来）", async () => {
    const stub = stubFetch(() => ({ success: true, code: "0", message: "OK", data: { result: { resultCode: "0", resultDesc: "" } } }));
    try {
      await expect(yun139CreateShare(context, { fileId: "F1", fileName: "x", expireDays: 1, isPublic: true, isFolder: false }))
        .rejects.toThrow(/未返回分享链接/);
    } finally {
      stub.restore();
    }
  });

  it("读取我的分享：qryType=1、按 bNum/eNum 序号窗口翻页，解析 getOutLinkLstRes.outLinks", async () => {
    const page = (count: number, from: number) => Array.from({ length: count }, (_, index) => ({ linkID: `L${from + index}`, lkName: `文件${from + index}`, url: `https://yun.139.com/shareweb/#/w/i/L${from + index}` }));
    const stub = stubFetch((_url, body) => {
      const { bNum } = body.getOutLinkLstReq;
      return { success: true, code: "0", data: { getOutLinkLstRes: { outLinks: bNum === 1 ? page(100, 1) : page(3, 101), count: 103 } } };
    });
    try {
      const items = await yun139ListShares(context);
      expect(items).toHaveLength(103);
      expect(stub.calls).toHaveLength(2);
      expect(stub.calls[0].url).toBe(`${base}/getOutLinkList`);
      // `commonAccountInfo` 缺了不是"参数错误"，而是 `1010010015 鉴权失效`，
      // 会连带把账号标成 expired（列表永远刷新不出来），所以必须钉死。
      expect(stub.calls[0].body.getOutLinkLstReq).toMatchObject({
        needSetAccount: true, srt: 0, srtDr: 0, bNum: 1, eNum: 100, qryType: 1,
        commonAccountInfo: { account: "13800138000", accountType: 1 },
      });
      // 第二页必须是 101..200：用游标式翻页会永远停在第一页。
      expect(stub.calls[1].body.getOutLinkLstReq).toMatchObject({ bNum: 101, eNum: 200 });
    } finally {
      stub.restore();
    }
  });

  it("列表结构对不上就报错，绝不返回空数组（否则「接口改了字段名」会伪装成「你没有分享记录」）", async () => {
    const stub = stubFetch(() => ({ success: true, code: "0", data: { somethingElse: [] } }));
    try {
      await expect(yun139ListShares(context)).rejects.toThrow(/无法识别的结构/);
    } finally {
      stub.restore();
    }
  });

  it("取消分享：delOutLink 的字段名是 linkIDs，单次超过 50 条如实拒绝", async () => {
    const stub = stubFetch(() => ({ success: true, code: "0", data: {} }));
    try {
      await yun139CancelShare(context, ["L1", "L2"]);
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0].url).toBe(`${base}/delOutLink`);
      expect(stub.calls[0].body).toEqual({
        delOutLinkReq: { linkIDs: ["L1", "L2"], commonAccountInfo: { account: "13800138000", accountType: 1 } },
      });
      await expect(yun139CancelShare(context, Array.from({ length: 51 }, (_, index) => `L${index}`))).rejects.toThrow(/最多取消 50 个/);
      // 超过上限时连请求都不该发出去。
      expect(stub.calls).toHaveLength(1);
      await yun139CancelShare(context, []);
      expect(stub.calls).toHaveLength(1);
    } finally {
      stub.restore();
    }
  });
});

