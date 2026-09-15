import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  baiduShorturlFromUrl,
  checkShareHealth,
  checkShareHealthBatch,
  quarkStokenFromUrl,
  type HealthCheckRequest,
} from "../electron/shareHealth";
import { yun139EncryptOutLink, yun139DecryptOutLink } from "../electron/yun139ShareCrypto";

/**
 * 编排层测试：用 mock fetch（不触网）验证归组、单条=批量等价、单 provider 失败不牵连、
 * 以及纯 HTTP 探测不调用任何会话恢复。真实判定已由 shareHealthVerdict.test.ts 守住。
 */

const BAIDU_URL = "https://pan.baidu.com/api/shorturlinfo?";
const QUARK_URL = "https://drive-pc.quark.cn/1/clouddrive/share/sharepage/token?";
const BAIDU_SESSION = JSON.stringify({ providerId: "baidu", cookies: [{ name: "BDUSS", value: "s", domain: ".baidu.com" }] });
const QUARK_SESSION = JSON.stringify({ providerId: "quark", cookies: [{ name: "__pus", value: "s", domain: ".quark.cn" }] });

function mockResponse(data: unknown, status = 200): Response {
  const text = typeof data === "string" ? data : JSON.stringify(data);
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => text } as unknown as Response;
}

/**
 * 百度健康检查的 fetch mock。百度 degraded（count 差集）已因口径不可对齐撤回，
 * alive 分支不再消费 /share/record 与 /api/list（避免 owner>fcount 的必然误报）；
 * 这里只需喂 shorturlinfo 的存活信号（shareid + errno）。
 */
function baiduMock(shorturlinfo: Record<string, unknown> = { shareid: 999, errno: -3, fcount: 2 }): () => Promise<Response> {
  return async (url: string) => {
    if (String(url).includes("/api/shorturlinfo")) return mockResponse(shorturlinfo);
    if (String(url).includes("/share/record")) return mockResponse({ errno: 0, list: [] });
    if (String(url).includes("/api/list")) return mockResponse({ errno: 0, list: [] });
    return mockResponse({});
  };
}

function baiduReq(overrides: Partial<HealthCheckRequest> = {}): HealthCheckRequest {
  return { providerId: "baidu", accountId: "baidu-1", shareId: "48074570920", url: "https://pan.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw", sessionPayload: BAIDU_SESSION, ...overrides };
}
function quarkReq(overrides: Partial<HealthCheckRequest> = {}): HealthCheckRequest {
  return { providerId: "quark", accountId: "quark-1", shareId: "53ccddd22784414bb8104c26bc872bee", url: "https://pan.quark.cn/s/2a71b26f5f80", passcode: "wULy", sessionPayload: QUARK_SESSION, ...overrides };
}

describe("URL / token 解析", () => {
  it("百度短链去掉 /s/ 并保留前导 1，忽略 ?pwd 与尾斜杠", () => {
    expect(baiduShorturlFromUrl("https://pan.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw")).toBe("1gXHuezzscIu2_wriGrX5Uw");
    expect(baiduShorturlFromUrl("https://pan.baidu.com/s/1gXHuezzscIu2_wriGrX5Uw?pwd=447y")).toBe("1gXHuezzscIu2_wriGrX5Uw");
    expect(baiduShorturlFromUrl("https://pan.baidu.com/s/1x/")).toBe("1x");
    expect(baiduShorturlFromUrl(undefined)).toBe("");
    expect(baiduShorturlFromUrl("not-a-url")).toBe("");
  });

  it("夸克 URL 取 /s/ 后的 token，忽略 query", () => {
    expect(quarkStokenFromUrl("https://pan.quark.cn/s/2a71b26f5f80")).toBe("2a71b26f5f80");
    expect(quarkStokenFromUrl("https://pan.quark.cn/s/abc/?x=1")).toBe("abc");
    expect(quarkStokenFromUrl(undefined)).toBe("");
    expect(quarkStokenFromUrl("https://example.com/nope")).toBe("");
  });
});

describe("checkShareHealthBatch", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("单条 = 批量（一个元素）等价", async () => {
    const singleFetch: () => Promise<Response> = baiduMock({ shareid: 123, errno: -3, fcount: 2 });
    vi.stubGlobal("fetch", singleFetch);
    const single = await checkShareHealth(baiduReq());
    vi.unstubAllGlobals();
    vi.stubGlobal("fetch", singleFetch);
    const batch = await checkShareHealthBatch([baiduReq()]);
    // 单条与批量的同一条应给同一条完全一致的结论。checkedAt / latencyMs 两次调用必然不同，
    // 不做全等比较，只比对语义字段。
    expect(single.verdict).toBe("alive");
    expect(batch[0].verdict).toBe("alive");
    expect(single.providerId).toBe(batch[0].providerId);
    expect(single.accountId).toBe(batch[0].accountId);
    expect(single.shareId).toBe(batch[0].shareId);
    expect(single.verdict).toBe(batch[0].verdict);
    expect(single.reason).toBe(batch[0].reason);
    expect(single.providerCode).toBe(batch[0].providerCode);
  });

  it("投给已注册的百度/夸克 → 按真实响应给 verdict（alive / dead）", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).startsWith(BAIDU_URL)) return mockResponse({ errno: 140 }); // dead
      if (String(url).startsWith(QUARK_URL)) return mockResponse({ code: 0, data: { stoken: "t" } }); // alive
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([baiduReq(), quarkReq()]);
    const baidu = results.find((r) => r.providerId === "baidu");
    const quark = results.find((r) => r.providerId === "quark");
    expect(baidu?.verdict).toBe("dead");
    expect(baidu?.providerCode).toBe("140");
    expect(quark?.verdict).toBe("alive");
    expect(results.length).toBe(2);
  });

  it("单一 provider 网络失败 → 该条 unknown，其余继续（不整批打断）", async () => {
    const baiduAlive: () => Promise<Response> = baiduMock({ shareid: 999, errno: -3, fcount: 2 });
    const worker = async (url: string) => {
      if (String(url).startsWith(QUARK_URL)) throw new Error("network down");
      return baiduAlive(url); // baidu → alive（内容完整）
    };
    vi.stubGlobal("fetch", vi.fn(worker));
    const results = await checkShareHealthBatch([baiduReq(), quarkReq(), baiduReq()]);
    const deadBaidus = results.filter((r) => r.providerId === "baidu");
    const quark = results.find((r) => r.providerId === "quark");
    expect(deadBaidus.every((r) => r.verdict === "alive")).toBe(true);
    expect(quark?.verdict).toBe("unknown"); // 网络失败不判 dead，不误杀
    expect(results.length).toBe(3);
  });

  it("没有可见 checker 的网盘（未识别的 providerId）→ unknown + 说明，不抛", async () => {
    const worker = vi.fn(async () => mockResponse({}));
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "nope" as never, accountId: "x", shareId: "s", sessionPayload: "{}" }]);
    expect(results[0].verdict).toBe("unknown");
    expect(results[0].reason).toContain("未启用");
  });

  it("yun139 已注册：getOutLinkList 回 isOutLinkInvalid \"0\" → alive", async () => {
    const worker = vi.fn(async () =>
      mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "0" }], count: 1 } } }),
    );
    vi.stubGlobal("fetch", worker);
    // accessToken = base64("pc:手机号:令牌|a|b|过期")，仅为了过 parseYun139Authorization，不触真实凭据
    const token = Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64");
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: token }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("alive");
    expect((worker.mock.calls[0][0] as string)).toContain("/getOutLinkList");
  });

  it("yun139 已注册：getOutLinkList 回 isOutLinkInvalid \"1\" → dead（字符串精确匹配，不 Number 强转）", async () => {
    const worker = vi.fn(async () =>
      mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "1" }], count: 1 } } }),
    );
    vi.stubGlobal("fetch", worker);
    const token = Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64");
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: token }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("dead");
  });

  it("yun139 未找到 linkID / 清单结构畸形 → unknown，不误判 dead", async () => {
    const worker = vi.fn(async () => mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [], count: 0 } } }));
    vi.stubGlobal("fetch", worker);
    const token = Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64");
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "zzz", sessionPayload: JSON.stringify({ accessToken: token }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("unknown");
    // ⚠️ 文案契约：139 无内容信号（fnum/tolSize/auditResult 全 null），「不在列表」只能给 unknown + 明确引导，
    // 绝不硬判 degraded（铁律）。reason 需让用户知道去哪确认。
    expect(results[0].reason).toContain("已不在本账号的移动云盘分享列表中");
    expect(results[0].reason).toContain("139 网页「我的分享」");
  });

  it("yun139 alive 之上调消费端 getOutLinkInfoV6：分享根真空 → degraded", async () => {
    // 路由：按请求体里的 pCaID 区分 root / 子文件夹，返回对应的加密 data。
    const resolver = (pCaID: string) => {
      if (pCaID === "root") return { caLst: [], coLst: [], caLength: "0", coLength: "0" }; // 根真空
      return { caLst: [], coLst: [], caLength: "0", coLength: "0" };
    };
    const worker = vi.fn(async (url: string, init?: { body?: unknown }) => {
      if (String(url).includes("/getOutLinkList")) return mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "0" }], count: 1 } } });
      if (String(url).includes("getOutLinkInfoV6")) {
        const req = JSON.parse(yun139DecryptOutLink(String(init?.body || ""))) as { getOutLinkInfoReq?: { pCaID?: string } };
        const pCaID = req?.getOutLinkInfoReq?.pCaID || "root";
        return mockResponse(yun139EncryptOutLink({ resultCode: "0", data: resolver(pCaID), success: true, code: "0" }));
      }
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64") }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("degraded");
    expect(results[0].providerCode).toBe("200-empty");
    // 确认真空检测真的走了消费端，而不是靠 owner 列表猜。
    expect(worker.mock.calls.some((c) => String(c[0]).includes("getOutLinkInfoV6"))).toBe(true);
  });

  it("yun139 alive + 唯一文件夹且内部真空 → degraded（镜像阿里探针）", async () => {
    const resolver = (pCaID: string) => {
      if (pCaID === "root") return { caLst: [{ caID: "folder1" }], coLst: [], caLength: "1", coLength: "0" }; // 根=唯一文件夹
      return { caLst: [], coLst: [], caLength: "0", coLength: "0" }; // 内部真空
    };
    const worker = vi.fn(async (url: string, init?: { body?: unknown }) => {
      if (String(url).includes("/getOutLinkList")) return mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "0" }], count: 1 } } });
      if (String(url).includes("getOutLinkInfoV6")) {
        const req = JSON.parse(yun139DecryptOutLink(String(init?.body || ""))) as { getOutLinkInfoReq?: { pCaID?: string } };
        return mockResponse(yun139EncryptOutLink({ resultCode: "0", data: resolver(req?.getOutLinkInfoReq?.pCaID || "root"), success: true, code: "0" }));
      }
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64") }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("degraded");
  });

  it("yun139 alive + 根有内容（含文件）→ 保持 alive，绝不误判 degraded", async () => {
    const resolver = (pCaID: string) =>
      pCaID === "root"
        ? { caLst: [{ caID: "folder1" }], coLst: [{ coID: "f1", coName: "a.zip" }], caLength: "1", coLength: "1" }
        : { caLst: [], coLst: [], caLength: "0", coLength: "0" };
    const worker = vi.fn(async (url: string, init?: { body?: unknown }) => {
      if (String(url).includes("/getOutLinkList")) return mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "0" }], count: 1 } } });
      if (String(url).includes("getOutLinkInfoV6")) {
        const req = JSON.parse(yun139DecryptOutLink(String(init?.body || ""))) as { getOutLinkInfoReq?: { pCaID?: string } };
        return mockResponse(yun139EncryptOutLink({ resultCode: "0", data: resolver(req?.getOutLinkInfoReq?.pCaID || "root"), success: true, code: "0" }));
      }
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64") }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("alive");
  });

  it("yun139 alive + 消费端探测失败/非 resultCode 0 → 回退 alive，绝不误判 degraded", async () => {
    // 根探测回 resultCode 9530（参数非法）→ 视为探测失败 → 保守 alive
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/getOutLinkList")) return mockResponse({ success: true, data: { getOutLinkLstRes: { outLinks: [{ linkID: "s", isOutLinkInvalid: "0" }], count: 1 } } });
      if (String(url).includes("getOutLinkInfoV6")) return mockResponse(yun139EncryptOutLink({ resultCode: "9530", desc: "功能参数值非法", data: null, success: true, code: "9530" }));
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "yun139", accountId: "y", shareId: "s", sessionPayload: JSON.stringify({ accessToken: Buffer.from("pc:13800000000:tok|a|b|9999999999999").toString("base64") }) } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("alive");
  });

  it("阿里已注册：get_share_by_anonymous 200 → alive（匿名，不需会话）", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/get_share_token")) return mockResponse({ share_token: "tok" });
      return mockResponse({ share: { share_id: "s" } }, 200);
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "aliyun", accountId: "a", shareId: "sabc", sessionPayload: "{}" } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("alive");
  });

  it("阿里 dead：anonymous 404 + NotFound.ShareLink（探针实测组合）", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/get_share_token")) return mockResponse({ share_token: "tok" });
      return mockResponse({ code: "NotFound.ShareLink" }, 404);
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "aliyun", accountId: "a", shareId: "deadshare", sessionPayload: "{}" } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("dead");
    expect(results[0].providerCode).toBe("NotFound.ShareLink");
  });

  it("阿里异常/畸形 → unknown，绝不误判 dead", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/get_share_token")) return mockResponse({ share_token: "tok" });
      return mockResponse({ code: "SomeOther" }, 500);
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([{ providerId: "aliyun", accountId: "a", shareId: "x", sessionPayload: "{}" } as HealthCheckRequest]);
    expect(results[0].verdict).toBe("unknown");
  });

  it("纯 HTTP 探测不调用任何会话恢复（这里没有 restore：只 op fetch，且 fetch 只被探针调用）", async () => {
    const worker = vi.fn(async () => mockResponse({ shareid: 1, errno: 0 }));
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([baiduReq({ url: undefined })]); // 无 url → 不探测，纯 unknown
    expect(results[0].verdict).toBe("unknown");
    expect(worker).not.toHaveBeenCalled();
  });

  it("url/passcode 缺失时仍返回结果（不抛），趋向 unknown 不误伤", async () => {
    const worker = vi.fn(async () => mockResponse({ shareid: 1, errno: 0 }));
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([baiduReq({ url: undefined })]);
    expect(results[0].verdict).toBe("unknown");
    expect(results[0].reason).toContain("缺少");
  });

  it("夸克 alive 后再探 invalid/file/list：有被过滤文件 → degraded，带 filteredCount", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/invalid/file/list")) {
        // owner 侧清单：列出被过滤/隐藏的文件（探针实测的 MobaXterm 两枚 zip）
        // 注意 live 返回的条目字段是 `file_name`（不是 `name`），照实模拟以锁契约。
        return mockResponse({ code: 0, data: { file_list: [{ file_name: "MobaXterm25.2.zip", size: 120638167 }, { file_name: "MobaXterm26.4.zip", size: 190386663 }] } });
      }
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: { stoken: "t" } });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("degraded");
    expect(results[0].filteredCount).toBe(2);
    expect(results[0].filteredFiles?.[0]).toMatchObject({ name: "MobaXterm25.2.zip" });
    expect(results[0].passcodeOk).toBe(true); // 带码请求 + token code 0 → 码对
    // 提高确定性：invalid/file/list 确实被调用了
    const listCalls = worker.mock.calls.filter(([u]) => String(u).includes("/share/invalid/file/list"));
    expect(listCalls.length).toBe(1);
    // Bug 回归：invalid/file/list 的 body 必须用 token 响应的**真实 stoken**（"t"），
    // pwd_id 用 URL 短链 token；绝不能把 URL 短链 token 也当 stoken。
    const listBody = JSON.parse(listCalls[0][1].body);
    expect(listBody.stoken).toBe("t");
    expect(listBody.pwd_id).toBe("2a71b26f5f80");
    expect(listBody.stoken).not.toBe("2a71b26f5f80");
    // DTO 回归：invalid/file/list **不接受 passcode 字段**（带上会回 HTTP 400
    // HttpMessageNotReadable，真实账号实测）；即使该分享有提取码，body 里也不得带 passcode。
    expect("passcode" in listBody).toBe(false);
  });

  it("token 未返回真实 stoken → alive（reason 写明未以 owner 身份确认），且不打 invalid 表", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: {} }); // 有 code 但无 data.stoken
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
    expect(results[0].reason).toContain("未以 owner 身份");
    const listCalls = worker.mock.calls.filter(([u]) => String(u).includes("/share/invalid/file/list"));
    expect(listCalls.length).toBe(0);
  });

  it("invalid/file/list 回 401（owner-only：guest）→ 保持 alive，且 reason 说明需 owner 登录态", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/invalid/file/list")) return mockResponse({ code: 31001 }, 401);
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: { stoken: "t" } });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
    expect(results[0].reason).toContain("owner");
  });

  it("夸克 token 回 41007（码错）→ alive + passcodeOk:false，且不再探测内容", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 41007, message: "提取码错误" });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
    expect(results[0].passcodeOk).toBe(false);
    expect(results[0].reason).toContain("提取码错误");
    // 41007 拿不到 stoken → 不应再打 invalid/file/list（避免一次必败的额外请求）
    const listCalls = worker.mock.calls.filter(([u]) => String(u).includes("/share/invalid/file/list"));
    expect(listCalls.length).toBe(0);
  });

  it("夸克 token 回 41008（需码未给）→ unknown + passcodeOk:null", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 41008, message: "需要提取码" });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq({ passcode: undefined })]);
    expect(results[0].verdict).toBe("unknown");
    expect(results[0].passcodeOk).toBeNull();
  });

  it("夸克带码请求 + token code 0（码对）→ alive + passcodeOk:true", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: { stoken: "t" } });
      if (String(url).includes("/share/invalid/file/list")) return mockResponse({ code: 0, data: { file_list: [] } });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
    expect(results[0].passcodeOk).toBe(true);
  });

  it("夸克 alive 且 invalid/file/list 探不到被过滤文件 → 保持 alive，不误判 degraded", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/invalid/file/list")) return mockResponse({ code: 0, data: { file_list: [] } });
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: { stoken: "t" } });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
  });

  it("夸克 alive 但 invalid/file/list 非 owner（401）→ 保持 alive，不误判 degraded", async () => {
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/share/invalid/file/list")) return mockResponse({ code: undefined }, 401);
      if (String(url).includes("/share/sharepage/token")) return mockResponse({ code: 0, data: { stoken: "t" } });
      return mockResponse({});
    });
    vi.stubGlobal("fetch", worker);
    const results = await checkShareHealthBatch([quarkReq()]);
    expect(results[0].verdict).toBe("alive");
  });
});

describe("共享：内容齐全绝不被误判 degraded", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const aliyunReq = (overrides: Partial<HealthCheckRequest> = {}): HealthCheckRequest =>
    ({ providerId: "aliyun", accountId: "a", shareId: "sabc", sessionPayload: "{}", ...overrides } as HealthCheckRequest);

  it("阿里 200 + 分享根探测：真空→degraded，有内容/单文件/扁平/探测失败→alive", async () => {
    // 探针实测（2026-09 真实账号）：`get_share_by_anonymous` 的 file_count 数的是分享根顶层条目数——
    // 分享根永远是那 1 个被分享对象（单文件夹=1、单文件=1），所以 file_count 恒≥1，绝不能靠它判空。
    // 真正的真空 = 分享根列表 items 空 / 唯一文件夹内部空。这里按真实数据形态逐例断言。
    const cases: Array<{ name: string; rootItems: unknown; innerItems?: unknown; expectDegraded: boolean }> = [
      // 真空形态①：分享根 items=[]（web「该文件夹下没有分享的文件」）→ degraded
      { name: "分享根空", rootItems: [], expectDegraded: true },
      // 真空形态②：分享根=唯一文件夹，且其内部 items=[] → degraded（探针 MobaXterm 正是此形态）
      { name: "唯一文件夹内部空", rootItems: [{ type: "folder", file_id: "f123", name: "空文件夹" }], innerItems: [], expectDegraded: true },
      // 非真空：分享根=唯一文件夹但内部有文件 → alive（绝不能误伤）
      { name: "文件夹内有内容", rootItems: [{ type: "folder", file_id: "f123", name: "有内容" }], innerItems: [{ type: "file", file_id: "x", name: "readme.md" }], expectDegraded: false },
      // 非真空：分享根直接多个条目（扁平分享）→ alive
      { name: "分享根多条目", rootItems: [{ type: "file", file_id: "a", name: "a.txt" }, { type: "file", file_id: "b", name: "b.txt" }], expectDegraded: false },
      // 非真空：分享根=单文件 → alive（不误伤）
      { name: "单文件分享", rootItems: [{ type: "file", file_id: "s", name: "单文件.zip" }], expectDegraded: false },
    ];
    for (const c of cases) {
      let listCall = 0;
      const worker = vi.fn(async (url: string) => {
        if (String(url).includes("/get_share_token")) return mockResponse({ share_token: "tok" });
        if (String(url).includes("/adrive/v3/file/list")) {
          listCall += 1;
          // listCall=1 → 分享根；listCall=2 → 唯一文件夹内部（innerItems 存在时才会发生）
          return mockResponse({ items: listCall === 1 ? c.rootItems : (c.innerItems ?? c.rootItems), next_marker: "" }, 200);
        }
        return mockResponse({ share: { share_id: "sabc" }, file_count: 1 }, 200); // 探针实测恒≥1
      });
      vi.stubGlobal("fetch", worker);
      const [r] = await checkShareHealthBatch([aliyunReq()]);
      expect(r.verdict, `${c.name} → ${c.expectDegraded ? "degraded" : "alive"}`).toBe(c.expectDegraded ? "degraded" : "alive");
      if (c.expectDegraded) expect(r.providerCode).toBe("200-empty");
      vi.restoreAllMocks();
    }
  });

  it("阿里 200 + 分享根探测失败/非 200 → 回退 alive，绝不误判 degraded", async () => {
    // 拿不准（网络异常/响应无 items/HTTP!=200）一律 alive —— 铁律：没确定性真空证据不冤枉好链接。
    for (const failMode of ["http500", "noItems", "throw"] as const) {
      const worker = vi.fn(async (url: string) => {
        if (String(url).includes("/get_share_token")) return mockResponse({ share_token: "tok" });
        if (String(url).includes("/adrive/v3/file/list")) {
          if (failMode === "http500") return mockResponse({ items: [] }, 500);
          if (failMode === "noItems") return mockResponse({ foo: 1 }, 200);
          throw new Error("network");
        }
        return mockResponse({ share: { share_id: "sabc" }, file_count: 1 }, 200);
      });
      vi.stubGlobal("fetch", worker);
      const [r] = await checkShareHealthBatch([aliyunReq()]);
      expect(r.verdict, failMode).toBe("alive");
      vi.restoreAllMocks();
    }
  });

  it("阿里 200 + 拿不到 share_token → 只判 alive，不探真空也不 degraded", async () => {
    // token 缺失时为避免误判，保持 alive（拿空 token 去探根只会拿不到，保守 alive）。
    const worker = vi.fn(async (url: string) => {
      if (String(url).includes("/get_share_token")) return mockResponse({}, 200);
      return mockResponse({ share: { share_id: "sabc" }, file_count: 1 }, 200);
    });
    vi.stubGlobal("fetch", worker);
    const [r] = await checkShareHealthBatch([aliyunReq()]);
    expect(r.verdict).toBe("alive");
    const rootCalls = worker.mock.calls.filter(([u]) => String(u).includes("/adrive/v3/file/list"));
    expect(rootCalls.length).toBe(0);
  });
});

describe("百度健康分享（count 差集已撤回）：内容齐全绝不被误判 degraded", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  // Bug #14 回归防线。真实 bug：shorturlinfo.fcount 数的是「分享根」=1（不是子项），而 owner
  // /api/list 数的是「直接子项」；两者口径不可对齐 → 任何子项数>1 的完整文件夹分享都会
  // owner>fcount → 必然误报 degraded。故撤回百度 count 差集，alive 一律明示「无可靠内容完整性信号」。

  it("内容齐全的文件夹分享（owner 子项多且有子目录）→ 一律 alive，绝不误判 degraded", async () => {
    // 模拟之前必误报的形态：fcount=1（根目录记 1），owner 侧直接子项有多个（含子目录）。
    vi.stubGlobal("fetch", baiduMock({ shareid: 999, errno: -3, fcount: 1 }));
    const [r] = await checkShareHealthBatch([baiduReq()]);
    expect(r.verdict).toBe("alive");
    expect(r.filteredCount).toBeUndefined();
    // 明确不消费 owner 清单：不因 owner>fcount 走 degraded。
    expect(r.reason).not.toContain("内容不完整");
  });

  it("百度 alive 分支不再触发 /share/record 与 /api/list（撤回 degraded，少两次 owner 请求）", async () => {
    const recordAndList = vi.fn(async (url: string) => {
      if (String(url).includes("/share/record")) return mockResponse({ errno: 0, list: [{ shorturl: "1gXHuezzscIu2_wriGrX5Uw", typicalPath: "/folder" }] });
      if (String(url).includes("/api/list")) return mockResponse({ errno: 0, list: [{ server_filename: "a" }, { server_filename: "b" }, { server_filename: "c" }] });
      if (String(url).includes("/api/shorturlinfo")) return mockResponse({ shareid: 999, errno: -3, fcount: 1 });
      return mockResponse({});
    });
    const calls: string[] = [];
    const spy = vi.fn(async (url: string) => { calls.push(String(url)); return recordAndList(url); });
    vi.stubGlobal("fetch", spy);
    const [r] = await checkShareHealthBatch([baiduReq()]);
    expect(r.verdict).toBe("alive");
    expect(calls.some((u) => u.includes("/share/record"))).toBe(false);
    expect(calls.some((u) => u.includes("/api/list"))).toBe(false);
  });

  it("fcount 差异完全不影响百度存活判定（因 count 差集已撤）", async () => {
    // fcount 大/小/缺失都不再改变结论 —— 只有 shorturlinfo 的 shareid 决定 alive。
    for (const shape of [
      { shareid: 999, errno: -3, fcount: 1 },
      { shareid: 999, errno: -3, fcount: 12 },
      { shareid: 999, errno: -3 }, // 无 fcount
    ] as const) {
      vi.stubGlobal("fetch", baiduMock({ ...shape }));
      const [r] = await checkShareHealthBatch([baiduReq()]);
      expect(r.verdict).toBe("alive");
    }
  });
});