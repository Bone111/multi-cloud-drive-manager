/**
 * 分享链接健康度检查：编排 + 网络探测。
 *
 * 职责分两层（对齐架构 §2.2 / §3）：
 *   - 编排层（本文件）负责「取 HTTP 会话 → 按 provider 调 checker → 把原始响应喂给纯判定」。
 *   - 纯判定（shareHealthVerdict.ts）只做归一，零网络。
 *
 * 本阶段（T03）实现百度 & 夸克两个 checker —— 都是**纯 cookie / HTTP，不需要恢复隐藏窗口**。
 * yun139 / 阿里在 T04 接入，本文件暴露 `registerChecker` 作为扩展开口：
 * T04 只需 new 一个实现 `ShareHealthChecker` 的对象并 register，即可被 `checkShareHealthBatch` 使用。
 *
 * 探测纪律：
 *   - 批量按 provider 分组 + 小并发 + 同 provider 每探最小间隔，反爬友好；
 *   - 单条探测失败 **不抛**，归 `unknown` 结果返回（不打断整批）；
 *   - 只有“该网盘没有 checker”（T04 未接入）才给 unknown、不误伤好链接。
 */

import type { ProviderId, ShareHealthResult, ShareHealthVerdictKind } from "./types.js";
import type { ShareHealthVerdict } from "./shareHealthVerdict.js";
import { aliyunContentVerdict, baiduVerdictWithReason, probeFailure, quarkDegradedVerdict, quarkPasscodeVerdict, quarkVerdict, yun139ContentVerdict, yun139Verdict, type AliyunContentProbe, type Yun139ContentProbe } from "./shareHealthVerdict.js";
import { sessionCookieHeader, sessionCookieHeaderForHost } from "./sessionCookies.js";
import { baiduBrowserUserAgent } from "./baiduWeb.js";
import { yun139FindShareStatus, type Yun139Context } from "./yun139Web.js";
import { yun139AccountFromAccessToken, yun139DecryptOutLink, yun139EncryptOutLink, yun139OutLinkHeaders, YUN139_OUTLINK_INFO_URL } from "./yun139ShareCrypto.js";

/** 编排层喂给 checker 的上下文：会话载荷已由 main.ts 解析好（loadAccountSession 原样串）。 */
export type HealthCheckCtx = {
  providerId: ProviderId;
  /** loadAccountSession(accountId) 吐出的原样 session payload（JSON 串，含 cookies）。 */
  sessionPayload: string;
  accountId: string;
  /** 分享记录主键（可能是 link_id / shareid，不一定等于 URL token，仅作结果归位）。 */
  shareId: string;
};

/** 各家 checker 的统一接口。url/passcode 缺失时仍要能跑，但趋向 unknown（不误伤）。 */
export interface ShareHealthChecker {
  providerId: ProviderId;
  check(ctx: HealthCheckCtx, url?: string, passcode?: string): Promise<ShareHealthVerdict>;
}

/** 一次待探的请求：main.ts 已把 ShareHealthCheckTarget + 该账号会话拼好。 */
export type HealthCheckRequest = {
  providerId: ProviderId;
  accountId: string;
  shareId: string;
  url?: string;
  passcode?: string;
  sessionPayload: string;
};

const REGISTERED: Map<ProviderId, ShareHealthChecker> = new Map();

/** T04 用：把 yun139 / 阿里的 checker 注册进来即被批量调用。 */
export function registerChecker(checker: ShareHealthChecker): void {
  if (checker?.providerId) REGISTERED.set(checker.providerId, checker);
}

/** 同 provider 两次探测的最小间隔（毫秒），避免一两秒打爆平台。 */
export const PROVIDER_GAP_MS = 300;
/** 同 provider 内的最大并发数（小并发）。 */
export const PROVIDER_CONCURRENCY = 3;

// ---------------------------------------------------------------------------
// URL / token 解析（纯函数）
// ---------------------------------------------------------------------------

/** 百度短链 `https://pan.baidu.com/s/1xxx(?pwd=…)` → `1xxx`（不带尾斜杠）。解析失败返回 ""。 */
export function baiduShorturlFromUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const pathname = new URL(url).pathname;
    const idx = pathname.indexOf("/s/");
    if (idx === -1) return "";
    return pathname.slice(idx + 3).replace(/\/+$/, "").split("?")[0];
  } catch {
    return "";
  }
}

/**
 * 从夸克 URL `https://pan.quark.cn/s/<token>(?…|/…)` 取 `<token>`。解析失败返回 ""。
 *
 * ⚠️ 语义提醒：这里取到的是**短链 token（= `pwd_id`）**，不是消费端 `stoken`。
 * `sharepage/detail` 与 owner 侧 `invalid/file/list` 需要的 `stoken`，是 `POST share/sharepage/token`
 * 响应 `data.stoken` 换取的**真实值**（见 share-health-probe.md §1.1/§3.2）—— 不要拿这个返回值当 stoken。
 */
export function quarkStokenFromUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const pathname = new URL(url).pathname;
    const idx = pathname.indexOf("/s/");
    if (idx === -1) return "";
    return pathname.slice(idx + 3).split("/")[0].split("?")[0];
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// 百度 checker
// ---------------------------------------------------------------------------

const BAIDU_SHORTURLINFO_URL = "https://pan.baidu.com/api/shorturlinfo";

/**
 * 百度分享健康检查：`GET /api/shorturlinfo?shorturl=…`（纯 cookie，无需登录）。
 * 依据 share-health-probe.md：响应带 `shareid` → alive；`errno 140`（-21 防御）→ dead。
 */
class BaiduShareHealthChecker implements ShareHealthChecker {
  readonly providerId = "baidu" as const;

  async check(ctx: HealthCheckCtx, url?: string): Promise<ShareHealthVerdict> {
    const shorturl = baiduShorturlFromUrl(url);
    if (!shorturl) return probeFailure("缺少可解析的百度分享短链，未探测");
    let session: { cookies?: Array<Record<string, unknown>> };
    try {
      session = JSON.parse(ctx.sessionPayload || "{}") as { cookies?: Array<Record<string, unknown>> };
    } catch {
      return probeFailure("百度账号会话无法解析");
    }
    const target = `https://pan.baidu.com/api/shorturlinfo?${new URLSearchParams({ shorturl, channel: "chunlei", web: "1", app_id: "250528", clienttype: "0" })}`;
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "user-agent": baiduBrowserUserAgent,
      referer: "https://pan.baidu.com/",
      "accept-language": "zh-CN,zh;q=0.9",
    };
    const cookie = sessionCookieHeaderForHost(session, "pan.baidu.com", "/api/shorturlinfo");
    if (cookie) headers.cookie = cookie;
    let httpStatus = 0;
    try {
      const response = await fetch(target, { headers, signal: AbortSignal.timeout(15_000) });
      httpStatus = response.status;
      const data = await response.json().catch(() => ({} as Record<string, unknown>));
      const hasShareid = typeof data?.shareid === "number" && (data.shareid as number) > 0;
      const baseVerdict = baiduVerdictWithReason(data?.errno, hasShareid);
      // 百度 alive 之上**不再做 degraded**（Bug #14：短链 fcount 数的是「分享根」=1 个顶层对象，
      // 而 owner /api/list 数的是「该根目录的直接子项」，两者单位结构性不可对齐 —— 任何>1子项的
      // 完整文件夹分享都会 owner>fcount → 必然误报 degraded）。详见本文件顶部注释与探针报告 §1。
      if (baseVerdict.kind !== "alive") return baseVerdict;
      return { kind: "alive", reason: "百度分享可访问；百度未提供可靠的内容完整性信号", providerCode: baseVerdict.providerCode };
    } catch (error) {
      return probeFailure(`百度探测失败${httpStatus ? `（HTTP ${httpStatus}）` : `：${error instanceof Error ? error.message : "网络异常"}`}`);
    }
  }

  }

// ---------------------------------------------------------------------------
// 夸克 checker
// ---------------------------------------------------------------------------

const QUARK_TOKEN_URL = "https://drive-pc.quark.cn/1/clouddrive/share/sharepage/token";
/** owner 侧的"被过滤/隐藏文件"清单接口（探针实测，见 share-health-probe.md §3）。 */
const QUARK_INVALID_LIST_URL = "https://drive-pc.quark.cn/1/clouddrive/share/invalid/file/list";

/**
 * 夸克分享健康检查：`POST share/sharepage/token`（纯 cookie）判存在性。
 * 依据 share-health-probe.md：`code 0` + data → alive；HTTP 404 + `code 41006` 族 → dead。
 *
 * 在 alive 基础上追加**四态扩展**：
 *   - degraded：再调 owner 侧 `invalid/file/list`，能列出被过滤/隐藏文件 → 判 degraded；
 *   - passcode：`sharepage/token` 不校验提取码，探不到确定性码错标志 → `passcodeOk` 恒为 null，
 *     不硬编（探针结论见 §4，实现见 quarkPasscodeVerdict）。
 */
class QuarkShareHealthChecker implements ShareHealthChecker {
  readonly providerId = "quark" as const;

  async check(ctx: HealthCheckCtx, url?: string, passcode?: string): Promise<ShareHealthVerdict> {
    // quarkshopchen：url 里取的是**短链 token = pwd_id**（见 quarkStokenFromUrl 注释），不是消费端 stoken。
    const pwdId = quarkStokenFromUrl(url);
    if (!pwdId) return probeFailure("缺少可解析的夸克分享短链，未探测");
    let session: { cookies?: Array<Record<string, unknown>> };
    try {
      session = JSON.parse(ctx.sessionPayload || "{}") as { cookies?: Array<Record<string, unknown>> };
    } catch {
      return probeFailure("夸克账号会话无法解析");
    }
    // token 接口的入参 body 里 `stoken/pwd_id` 都是短链 token；它回给我们的是**真正的消费端 stoken**（data.stoken）。
    const body = JSON.stringify({ stoken: pwdId, pwd_id: pwdId, passcode: passcode || "" });
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      referer: "https://pan.quark.cn/",
      origin: "https://pan.quark.cn",
      "accept-language": "zh-CN,zh;q=0.9",
    };
    const cookie = sessionCookieHeader(session, "pan.quark.cn");
    if (cookie) headers.cookie = cookie;
    let httpStatus = 0;
    let data: Record<string, unknown> = {};
    try {
      const response = await fetch(`${QUARK_TOKEN_URL}?${new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "" })}`, {
        method: "POST", headers, body, signal: AbortSignal.timeout(15_000),
      });
      httpStatus = response.status;
      const httpOk = httpStatus >= 200 && httpStatus < 300;
      data = await response.json().catch(() => ({} as Record<string, unknown>));
      const verdict = quarkVerdict(data?.code, httpOk);
      if (verdict.kind !== "alive") return verdict; // dead / unknown（含 41008 需码未给），不再往下探

      // alive：区分「码错(41007)」与「码对(0)」——
      // 41007 时服务端已找到分享、只是码错，但拿不到 stoken，无法/无需再探内容，直接带 passcodeOk:false 收尾。
      const num = typeof data?.code === "number" ? data.code : Number(data?.code);
      if (httpOk && num === 41007) {
        // 只有确实带了 passcode 去请求才可能命中 41007（错的必然是"带了的码"），故 passcodeOk 一定判 false。
        return { kind: "alive", reason: "夸克分享可访问，但提取码错误（code 41007）", providerCode: "41007", passcodeOk: false };
      }
      // code 0：正常 alive，附带提取码结论（只在确实带码时判 true，否则 null）。
      // 捕获 token 响应里的**真实消费端 stoken**（owner 会话换取的那个），供 degraded 检测用。
      // 注意 data.data 是未知形态（data: Record<string, unknown>），需先收窄再取 stoken，避免 TS2339。
      const tokenData = (data?.data ?? {}) as { stoken?: unknown };
      const realStoken = typeof tokenData.stoken === "string" ? tokenData.stoken : "";
      const passcodeCheck = quarkPasscodeVerdict(data?.code, httpOk, Boolean(passcode));
      return await this.degradedOrAlive(ctx, session, headers, pwdId, realStoken, passcodeCheck.passcodeOk);
    } catch (error) {
      return probeFailure(`夸克探测失败${httpStatus ? `（HTTP ${httpStatus}）` : `：${error instanceof Error ? error.message : "网络异常"}`}`);
    }
  }

  /**
   * alive 之上的 degraded 检测：owner 侧 `invalid/file/list` 能列出被过滤/隐藏文件。
   *
   * ⚠️ 该接口是 **owner-only**：`pwd_id` 用短链 token，`stoken` 必须用 `sharepage/token` 响应里
   * 换取的**真实消费端 stoken**（不是短链 token）。真实 stoken 取不到、或请求回 401（`31001 require
   * login [guest]`，说明当前会话不足以为 owner）、或解析失败 → degraded 保持 unknown，**外层仍回退
   * alive**，但 reason 要写明"以 owner 身份无法确认内容完整性"。绝不误判 dead / degraded。
   */
  private async degradedOrAlive(
    _ctx: HealthCheckCtx,
    session: { cookies?: Array<Record<string, unknown>> },
    baseHeaders: Record<string, string>,
    pwdId: string,
    realStoken: string,
    passcodeOk: boolean | null,
  ): Promise<ShareHealthVerdict> {
    const headers = { ...baseHeaders };
    if (sessionCookieHeader(session, "pan.quark.cn")) headers.cookie = sessionCookieHeader(session, "pan.quark.cn");
    // 拿不到真实消费端 stoken → 无法做 owner 侧 degraded 检测 → 保持 alive 并说明内容完整性未确认。
    if (!realStoken) {
      return { kind: "alive", reason: "夸克分享可访问；未以 owner 身份取得 stoken，无法确认内容完整性", passcodeOk };
    }
    // ⚠️ owner 侧 invalid/file/list 的 DTO **不接受 passcode 字段**：带上会回
    // HTTP 400 `HttpMessageNotReadable`（真实账号实测）。它只认 `{ pwd_id, stoken, size }`；
    // 其中 `stoken` 必须是 token 响应换取的**真实消费端 stoken**（传短链 token 会回 400「非法 token」）。
    const listBody = JSON.stringify({ pwd_id: pwdId, stoken: realStoken, size: 500 });
    let listStatus = 0;
    try {
      const response = await fetch(`${QUARK_INVALID_LIST_URL}?${new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "" })}`, {
        method: "POST", headers, body: listBody, signal: AbortSignal.timeout(15_000),
      });
      listStatus = response.status;
      const listData = await response.json().catch(() => ({} as Record<string, unknown>));
      const httpOk = listStatus >= 200 && listStatus < 300;
      const dv = quarkDegradedVerdict(listData?.code, httpOk, listData?.data?.file_list);
      if (dv.kind === "degraded") return { ...dv, passcodeOk };
      if (dv.kind === "alive") return { ...dv, passcodeOk };
      // unknown：owner-only(401) / 解析失败 → 保持 alive，说明内容完整性未能以 owner 身份确认。
      const ownerHint = listStatus === 401 ? "（需要 owner 登录态）" : "";
      return { kind: "alive", reason: `夸克分享可访问；未能以 owner 身份确认内容完整性${ownerHint}`, passcodeOk };
    } catch {
      return { kind: "alive", reason: "夸克分享可访问；内容完整性探测失败，不判内容异常", passcodeOk };
    }
  }
}

// ---------------------------------------------------------------------------
// yun139 / 阿里 checker（T04）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// yun139 消费端内容维度探测（真空检测，与阿里同型）
// ---------------------------------------------------------------------------

/** 一次消费端 `getOutLinkInfoV6` 目录浏览的归一结果。 */
type Yun139ShareList = {
  ok: boolean;
  resultCode?: string;
  /** 目录（caLst）里的文件夹。缺省归空数组。 */
  folders: unknown[];
  /** 目录里的文件（coLst）。无文件时为 null，归空数组。 */
  files: unknown[];
  error?: string;
};

/**
 * 调消费端 `getOutLinkInfoV6` 列"接收者视角"某个目录（pCaID="root" 即分享根）。
 * owner 会话旁路提取码（需 `account`=手机号）。失败 / 非 resultCode "0" / 解密失败 → `ok:false`。
 */
async function yun139ShareList(authValue: string, account: string, linkID: string, pCaID: string): Promise<Yun139ShareList> {
  try {
    const body = yun139EncryptOutLink({ getOutLinkInfoReq: { account, linkID, pCaID } });
    const resp = await fetch(YUN139_OUTLINK_INFO_URL, {
      method: "POST",
      headers: yun139OutLinkHeaders(authValue),
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 200) return { ok: false, folders: [], files: [], error: `HTTP ${resp.status}` };
    const text = await resp.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(yun139DecryptOutLink(text)) as Record<string, unknown>;
    } catch {
      return { ok: false, folders: [], files: [], error: "响应解密/解析失败" };
    }
    const resultCode = parsed?.resultCode == null ? undefined : String(parsed.resultCode);
    if (resultCode !== "0") return { ok: false, resultCode, folders: [], files: [], error: `resultCode=${resultCode}` };
    const data = (parsed?.data ?? {}) as Record<string, unknown>;
    const folders = Array.isArray(data?.caLst) ? (data.caLst as unknown[]) : [];
    const files = Array.isArray(data?.coLst) ? (data.coLst as unknown[]) : [];
    return { ok: true, resultCode: "0", folders, files };
  } catch (error) {
    return { ok: false, folders: [], files: [], error: error instanceof Error ? error.message : "网络异常" };
  }
}

/**
 * 确认真空（接收者视角真空 = web「没有分享的文件」）：
 *   - 分享根 `caLst`+`coLst` 均为空 → 真空；
 *   - 分享根仅 1 个文件夹 → 探其内部；内部也空 → 真空；
 *   - 其余（根有内容 / 多条目 / 探测失败 / 非 resultCode 0）→ 非真空。
 * 任何一步失败 → `{empty:false}`（回退 alive，绝不冤枉）。分页不影响本判定：有内容才会翻页。
 */
async function probeYun139Vacuum(authValue: string, account: string, linkID: string): Promise<Yun139ContentProbe> {
  const root = await yun139ShareList(authValue, account, linkID, "root");
  if (!root.ok || (root.folders.length === 0 && root.files.length === 0)) {
    // 探测失败也保守回 alive；只有「确实列到根且全空」才真空。
    return root.ok && root.folders.length === 0 && root.files.length === 0 ? { empty: true } : { empty: false };
  }
  // 仅 1 个文件夹且无文件 → 钻其内部
  if (root.folders.length === 1 && root.files.length === 0) {
    const only = root.folders[0] as Record<string, unknown>;
    const folderId = typeof only?.caID === "string" ? only.caID : "";
    if (folderId) {
      const inner = await yun139ShareList(authValue, account, linkID, folderId);
      if (inner.ok && inner.folders.length === 0 && inner.files.length === 0) return { empty: true };
    }
  }
  return { empty: false };
}

/**
 * 移动云盘分享健康检查：owner 侧 `getOutLinkList` 按 linkID 读 `isOutLinkInvalid` +
 * alive 之上用消费端 `getOutLinkInfoV6` 确认真空。
 *
 * 依据 share-health-probe.md + 2026-09 真实账号只读探针实测：
 *   - 找到 linkID + `isOutLinkInvalid` `"0"`→alive / `"1"`→dead。
 *   - 找不到 linkID（已不在 owner 列表）→ unknown。
 *   - **degraded**：alive 之上再探消费端分享根（owner 会话旁路提取码，不依赖 `passcode`）；
 *     根真空 / 唯一空文件夹 → degraded（内容异常，web「没有分享的文件」）—— 与阿里同判据。
 *     探测失败 / 非真空 / 拿不准 → 仍 alive（绝不冤枉）。
 *   - 登录态失效 / 网络异常 → unknown。
 */
class Yun139ShareHealthChecker implements ShareHealthChecker {
  readonly providerId = "yun139" as const;

  async check(ctx: HealthCheckCtx): Promise<ShareHealthVerdict> {
    let session: { accessToken?: string; personalCloudHost?: string };
    try {
      session = JSON.parse(ctx.sessionPayload || "{}") as { accessToken?: string; personalCloudHost?: string };
    } catch {
      return probeFailure("移动云盘账号会话无法解析");
    }
    if (!session.accessToken) return probeFailure("移动云盘登录令牌不存在，未探测");
    const context: Yun139Context = {
      session: { accessToken: session.accessToken, personalCloudHost: session.personalCloudHost },
      accountKey: ctx.accountId,
    };
    try {
      const status = await yun139FindShareStatus(context, ctx.shareId);
      if (!status.found) {
        // 该分享已不在本账号的「分享列表」里，可能是已取消/被删除/内容被清理。
        // 据 owner 侧列表没有确定性「内容异常」证据（fnum/tolSize/audit* 全 null）→ 给 unknown + 说明，
        // 不硬判 degraded（铁律：无确定性信号不猜）。
        return probeFailure("该分享已不在本账号的移动云盘分享列表中找到，可能已被取消、删除或内容异常，请到 139 网页「我的分享」确认（移动云未提供内容完整性信号，不判内容异常）");
      }
      const base = yun139Verdict(status.isOutLinkInvalid);
      if (base.kind !== "alive") return base; // dead / unknown 直接收尾，不再探内容
      // alive 之上：消费端分享根确认真空（owner 会话旁路提取码）。
      const account = yun139AccountFromAccessToken(session.accessToken);
      if (!account) return base; // 解析不出手机号 → 不探，保持 alive
      const probe = await probeYun139Vacuum(session.accessToken, account, ctx.shareId);
      return yun139ContentVerdict(base, probe);
    } catch (error) {
      // 登录失效 / 网络异常 → unknown，绝不误判 dead（铁律）。
      return probeFailure(`移动云盘探测失败：${error instanceof Error ? error.message : "未知原因"}`);
    }
  }
}

/**
 * 阿里云盘分享健康检查：匿名单链接消费接口 `get_share_by_anonymous`。
 *
 * 依据 share-health-probe.md + 只读探针实测：
 *   - 非匿名、不需要 Bearer；先 `get_share_token`（需要提取码时传 `share_pwd`）拿匿名令牌，
 *     再 `get_share_by_anonymous`。
 *   - **alive**：HTTP 200（拿到分享数据）。
 *   - **dead**：HTTP 404 + `code "NotFound.ShareLink"`（探针实测：假 share_id + 无 token 即回此组合）。
 *   - 其它（404 其它 code / 400 InvalidParameter.ShareId / 未拿到匿名令牌 / 网络）→ unknown。
 *
 * degraded 只判「分享根确认为真空」一种情况，判据（2026-09 真实账号只读探针锁定）：
 *   - `file_count===0` **永远不成立** —— file_count 数的是分享根顶层条目数，分享根永远是那个
 *     被分享对象（单文件夹=1、单文件=1），所以不能靠它判空（上一版漏网根因）。
 *   - 真实真空形态 = **接收者打开分享根，看不到任何文件**：分享根列表 `items:[]`，或
 *     「仅 1 个文件夹且其内部 `items:[]`」→ 即 web「该文件夹下没有分享的文件」。
 *   - 因此 alive 之上用 `shareFile/list`（share_id + x-share-token）拉分享根，递归确认真空才
 *     degraded；单文件分享（根=文件）、扁平/有内容、任何网络异常/非 200 → 一律 alive（绝不冤枉）。
 *   实现见 `aliyunContentVerdict` + `probeAliyunShareVacuum`（shareHealth.ts / shareHealthVerdict.ts）。
 */
// 阿里：需提取码的分享先 `get_share_token` 换匿名令牌再取分享。⚠️ 探针实测正确端点是
// `/v2/share_link/get_share_token`（不带 `/adrive/` 前缀）；旧实现误用了 `/adrive/v2/...`（404 uri not exist），
// 靠 catch 兜底才没炸 — 修正端点名，让链路名实相符。
const ALIYUN_SHARE_TOKEN_URL = "https://api.alipan.com/v2/share_link/get_share_token";
const ALIYUN_SHARE_ANON_URL = "https://api.alipan.com/adrive/v2/share_link/get_share_by_anonymous";
// 分享侧文件列表端点（2026-09 真实账号只读探针锁定）：`POST /adrive/v3/file/list`，body 用
// **share_id**（不是 drive_id）+ parent_file_id，鉴权走 **x-share-token** header，x-canary 可选。
// 返回 `{ items:[], next_marker }` —— 分享根=该被分享对象，真空形态 = 根 items 空 / 唯一文件夹内部空。
const ALIYUN_SHARE_FILE_LIST_URL = "https://api.alipan.com/adrive/v3/file/list";

/** 阿里分享 URL 的兜底 id 提取（官方记录本就带 share_id，仅在缺失时用 URL 最后一段兜底）。 */
function aliyunShareIdFromUrl(url: string | undefined): string {
  if (!url) return "";
  try {
    const pathname = new URL(url).pathname.replace(/\/+$/, "");
    const idx = pathname.lastIndexOf("/");
    return idx === -1 ? "" : pathname.slice(idx + 1).split("?")[0];
  } catch {
    return "";
  }
}

const ALIYUN_ANON_HEADERS: Record<string, string> = {
  accept: "application/json, text/plain, */*",
  "content-type": "application/json",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "accept-language": "zh-CN,zh;q=0.9",
};

/**
 * 拉阿里分享根列表（接收者视角）。`share_id` 当 `share_id` + `x-share-token` header（探针实测 200）。
 * 返回 `{ ok, items, error }`；`ok=false`（非 200 / 解析失败 / 异常）时调用方必须回退 alive，绝不误判。
 */
async function aliyunShareRootItems(shareId: string, shareToken: string): Promise<{ ok: boolean; items: Array<Record<string, unknown>>; error?: string }> {
  try {
    const headers: Record<string, string> = { ...ALIYUN_ANON_HEADERS };
    if (shareToken) headers["x-share-token"] = shareToken;
    const resp = await fetch(ALIYUN_SHARE_FILE_LIST_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ share_id: shareId, parent_file_id: "root", limit: 200, order_by: "name", order_direction: "ASC" }),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status !== 200) return { ok: false, items: [], error: `HTTP ${resp.status}` };
    const data = await resp.json().catch(() => ({} as Record<string, unknown>));
    if (!Array.isArray(data?.items)) return { ok: false, items: [], error: "响应无 items 数组" };
    return { ok: true, items: data.items as Array<Record<string, unknown>> };
  } catch (error) {
    return { ok: false, items: [], error: error instanceof Error ? error.message : "网络异常" };
  }
}

/**
 * 确认真空（接收者视角真空 = web「该文件夹下没有分享的文件」）：
 *   - 分享根 items 为空数组 → 真空；
 *   - 分享根仅 1 个文件夹 → 探其内部；内部 items 为空 → 真空；
 *   - 其余（根有文件 / 多条目 / 仅探根成功但内部探不到确定性空）→ 非真空。
 * 任何一步网络/解析失败 → 返回 `empty:false`（回退 alive，绝不冤枉）。
 */
async function probeAliyunShareVacuum(shareId: string, shareToken: string): Promise<AliyunContentProbe> {
  const root = await aliyunShareRootItems(shareId, shareToken);
  if (!root.ok) return { empty: false };
  if (root.items.length === 0) return { empty: true }; // 分享根真空
  // 仅一个条目且是文件夹 → 探其内部是否真空
  if (root.items.length === 1) {
    const only = root.items[0];
    const isFolder = only?.type === "folder" || only?.category === "folder";
    const folderId = typeof only?.file_id === "string" ? only.file_id : "";
    if (isFolder && folderId) {
      try {
        const headers: Record<string, string> = { ...ALIYUN_ANON_HEADERS };
        if (shareToken) headers["x-share-token"] = shareToken;
        const resp = await fetch(ALIYUN_SHARE_FILE_LIST_URL, {
          method: "POST",
          headers,
          body: JSON.stringify({ share_id: shareId, parent_file_id: folderId, limit: 200, order_by: "name", order_direction: "ASC" }),
          signal: AbortSignal.timeout(15_000),
        });
        if (resp.status === 200) {
          const inner = await resp.json().catch(() => ({} as Record<string, unknown>));
          if (Array.isArray(inner?.items) && inner.items.length === 0) return { empty: true };
        }
      } catch {
        return { empty: false }; // 拿不到内部 → 保守 alive
      }
    }
  }
  return { empty: false };
}

class AliyunShareHealthChecker implements ShareHealthChecker {
  readonly providerId = "aliyun" as const;

  async check(ctx: HealthCheckCtx, url?: string, passcode?: string): Promise<ShareHealthVerdict> {
    // 阿里健康检查走匿名单链接消费端，不用账号会话；share_id 官方记录直接给。
    const shareId = ctx.shareId || aliyunShareIdFromUrl(url);
    if (!shareId) return probeFailure("缺少可解析的阿里分享 id，未探测");
    let lastStatus = 0;
    try {
      // 1) get_share_token：需要提取码的分享传 share_pwd；拿匿名令牌（可能为空，照样继续试匿名取分享）。
      const tokenMeta = { share_id: shareId, ...(passcode ? { share_pwd: passcode } : {}) };
      const tokenResp = await fetch(ALIYUN_SHARE_TOKEN_URL, { method: "POST", headers: ALIYUN_ANON_HEADERS, body: JSON.stringify(tokenMeta), signal: AbortSignal.timeout(15_000) });
      lastStatus = tokenResp.status;
      const tokenData = await tokenResp.json().catch(() => ({} as Record<string, unknown>));
      const shareToken = String(tokenData?.share_token || "");
      // 2) get_share_by_anonymous：200 → alive，404 + NotFound.ShareLink → dead，其余 → unknown。
      const anonResp = await fetch(ALIYUN_SHARE_ANON_URL, { method: "POST", headers: ALIYUN_ANON_HEADERS, body: JSON.stringify({ share_id: shareId, share_token: shareToken }), signal: AbortSignal.timeout(15_000) });
      lastStatus = anonResp.status;
      const anonData = await anonResp.json().catch(() => ({} as Record<string, unknown>));
      // alive 之上确认真空：探针实测 file_count 恒≥1（数的是分享根顶层条目，永远是那 1 个被分享对象），
      // 所以真正的真空 = 分享根列表 items 空 / 唯一文件夹内部空。shareToken 拿到才探；拿不到则保守 alive。
      let vacuum: AliyunContentProbe | undefined;
      if (anonResp.status === 200 && shareToken) {
        vacuum = await probeAliyunShareVacuum(shareId, shareToken);
      }
      return aliyunContentVerdict(anonResp.status, anonData?.code, vacuum);
    } catch (error) {
      return probeFailure(`阿里探测失败${lastStatus ? `（HTTP ${lastStatus}）` : `：${error instanceof Error ? error.message : "网络异常"}`}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toResult(request: HealthCheckRequest, verdict: ShareHealthVerdict, latencyMs: number): ShareHealthResult {
  return {
    providerId: request.providerId,
    accountId: request.accountId,
    shareId: request.shareId,
    verdict: verdict.kind as ShareHealthVerdictKind,
    reason: verdict.reason,
    providerCode: verdict.providerCode,
    filteredCount: verdict.filteredCount,
    filteredFiles: verdict.filteredFiles,
    // 探不到提取码结论时 passcodeOk 归一成 null（界面统一显示"未校验"）。
    passcodeOk: verdict.passcodeOk === undefined ? null : verdict.passcodeOk,
    latencyMs,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 批量健康检查。按 provider 分组（每个 provider 独立的小并发池），单条失败 → unknown。
 * 没有任何 checker 的网盘（T04 未接入的 yun139 / 阿里）返回 unknown + 说明。
 */
export async function checkShareHealthBatch(requests: HealthCheckRequest[]): Promise<ShareHealthResult[]> {
  const results: ShareHealthResult[] = [];
  const byProvider = new Map<ProviderId, HealthCheckRequest[]>();
  for (const request of requests || []) {
    if (!request || !request.shareId) continue;
    const group = byProvider.get(request.providerId) || [];
    group.push(request);
    byProvider.set(request.providerId, group);
  }
  for (const [providerId, group] of byProvider) {
    await runProviderPool(providerId, group, results);
  }
  return results;
}

async function runProviderPool(providerId: ProviderId, group: HealthCheckRequest[], results: ShareHealthResult[]): Promise<void> {
  const checker = REGISTERED.get(providerId);
  if (!checker) {
    for (const request of group) {
      results.push(toResult(request, probeFailure("该网盘分享健康检查尚未启用（T04 接入后可用）"), 0));
    }
    return;
  }
  let nextIndex = 0;
  let lastStart = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= group.length) return;
      const request = group[index];
      const now = Date.now();
      const wait = Math.max(0, PROVIDER_GAP_MS - (now - lastStart));
      if (wait > 0) await sleep(wait);
      lastStart = Date.now();
      const started = Date.now();
      try {
        const verdict = await checker.check(
          { providerId: request.providerId, sessionPayload: request.sessionPayload, accountId: request.accountId, shareId: request.shareId },
          request.url,
          request.passcode,
        );
        results.push(toResult(request, verdict, Date.now() - started));
      } catch (error) {
        results.push(toResult(request, probeFailure(`探测失败：${error instanceof Error ? error.message : "未知原因"}`), Date.now() - started));
      }
    }
  };
  const poolSize = Math.max(1, Math.min(PROVIDER_CONCURRENCY, group.length));
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
}

/** 单条健康检查（内部就是批量跑一个）。 */
export async function checkShareHealth(request: HealthCheckRequest): Promise<ShareHealthResult> {
  const results = await checkShareHealthBatch([request]);
  return results[0];
}

// 本阶段已经可用的 checker；T04 之后四家都已注册。registerChecker 仍保留作扩展位。
registerChecker(new BaiduShareHealthChecker());
registerChecker(new QuarkShareHealthChecker());
registerChecker(new Yun139ShareHealthChecker());
registerChecker(new AliyunShareHealthChecker());