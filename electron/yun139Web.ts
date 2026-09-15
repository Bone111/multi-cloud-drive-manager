/**
 * 中国移动云盘（yun.139.com）客户端 —— 纯 Node 实现，零 Electron 依赖。
 *
 * 协议来源：AList / OpenList 的 `drivers/139`（github.com/AlistGo/alist），这是目前
 * GitHub 上公开维护得最完整的移动云盘实现——登录三件套、令牌续期、`/file/*` 接口族、
 * 家庭云、共享群、分享链接挂载都出自同一份代码，且随移动侧改动持续跟进。这里只移植
 * 「新个人云」（AList 里的 `personal_new`）那一支，理由有两条：
 *
 *   1. 移动已于 2024 年底把账号迁到新个人云，AList 文档明确要求新账号使用新 API；
 *   2. 我们在登录窗口里捕获的是 yun.139.com 新版网页发出的鉴权头，它天然对应新 API。
 *
 * 家庭云 / 共享群没有纳入：它们需要用户额外手工填写家庭云 ID、群组 ID（类似 AList
 * 让用户自己去 DevTools 里抄），无法从"网页登录"这一步自动获得，硬塞进自动化登录
 * 流程只会得到一个必然失败的选项。
 *
 * 与另外三家最大的不同：**鉴权不在 Cookie 里，而在 Authorization 头里**，形如
 * `Basic <base64("pc:<手机号>:<令牌>|<...>|<过期毫秒>")>`，且每个控制面请求都要带
 * 一个 `mcloud-sign` 签名（ts + 随机串 + 对整个 JSON body 取值的摘要）。这决定了
 * 登录必须以"抓取一次真实请求头"的方式完成，见 browser.ts 的 sniffer。
 */

import { createHash, createCipheriv, createDecipheriv } from "node:crypto";
import { open as openFile } from "node:fs/promises";

// ---------------------------------------------------------------------------
// cookie → Authorization 兑换（AList `tryFastLoginWithCookies` 移植）
//
// 新版 139 网页登录成功后**只靠 cookie 会话**，不会往 API 发 Authorization 头；
// 但 cookie 里藏着两个种子 —— `Os_SSo_Sid`（sid）与 `RMKEY` —— 用它们走两步
// 官方接口就能兑换出真正的 `Basic pc:<手机号>:<令牌>`：
//   step2: smsrebuild1.mail.10086.cn/setting/s?func=umc:getArtifact&sid=..&cguid=..
//          带 Cookie: RMKEY=<rmkey>   → 返回 `dycpwd`
//   step3: user-njs.yun.139.com/user/thirdlogin
//          请求体经 AES-256-CBC(KEY1) 加密；响应先解第1层拿 hex_inner，再 AES-128-ECB(KEY2) 解第2层
//          → 得 authToken → Authorization = base64("pc:"+account+":"+authToken)
// 与 https://github.com/AlistGo/alist/blob/main/drivers/139/util.go 保持一致。
// ---------------------------------------------------------------------------
const YY139_KEY1_HEX = "73634235495062495331515373756c734e7253306c673d3d";
const YY139_KEY2_HEX = "7150714477323633586746674c337538";
/** AList 里 secinfo 用的是 stamp + dycpwd，见 step3：strings.ToUpper(sha1("fetion.com.cn:"+dycpwd)) */
function yy139Sha1(value: string): string {
  return createHash("sha1").update(value, "utf8").digest("hex");
}
function yy139Pkcs7Pad(data: Buffer, blockSize: number): Buffer {
  const pad = blockSize - (data.length % blockSize);
  return Buffer.concat([data, Buffer.alloc(pad, pad)]);
}
function yy139Pkcs7Unpad(data: Buffer): Buffer {
  return data.subarray(0, data.length - (data[data.length - 1] || 0));
}
function yy139AesCbcEncrypt(plain: Buffer, key: Buffer): Buffer {
  const iv = Buffer.from(require("node:crypto").randomBytes(16));
  // KEY_HEX_1 = hex 解码后是 24 字节（ASCII "scB5IPbIS1QSsulsNrS0lg=="）→ AES-192-CBC。
  const algo = key.length === 32 ? "aes-256-cbc" : key.length === 24 ? "aes-192-cbc" : "aes-128-cbc";
  const cipher = createCipheriv(algo, key, iv);
  const enc = Buffer.concat([cipher.update(yy139Pkcs7Pad(plain, 16)), cipher.final()]);
  return Buffer.concat([iv, enc]);
}
function yy139AesCbcDecrypt(cipher: Buffer, key: Buffer): Buffer {
  const iv = cipher.subarray(0, 16);
  const body = cipher.subarray(16);
  const algo = key.length === 32 ? "aes-256-cbc" : key.length === 24 ? "aes-192-cbc" : "aes-128-cbc";
  const decipher = createDecipheriv(algo, key, iv);
  return yy139Pkcs7Unpad(Buffer.concat([decipher.update(body), decipher.final()]));
}
function yy139AesEcbDecrypt(cipher: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  const out = Buffer.concat([decipher.update(cipher), decipher.final()]);
  return yy139Pkcs7Unpad(out);
}
/** 请求体需要排序后的稳定 JSON（AList sortedJsonStringify）。 */
function yy139SortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(yy139SortedJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${yy139SortedJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 用 cookie 种子（Os_SSo_Sid + RMKEY）走两步官方接口兑换出可用的 `Basic` 令牌段
 * （不含 `Basic ` 前缀）。成功后返回 base64("pc:<手机号>:<令牌>")。
 */
export async function yun139ExchangeTokenFromSeeds(
  sid: string,
  rmkey: string,
  msisdn: string,
): Promise<{ authorization: string; email: string }> {
  const key1 = Buffer.from(YY139_KEY1_HEX, "hex");
  const key2 = Buffer.from(YY139_KEY2_HEX, "hex");
  const cguid = String(Date.now());
  const step2Url = `https://smsrebuild1.mail.10086.cn/setting/s?func=${encodeURIComponent("umc:getArtifact")}&sid=${encodeURIComponent(sid)}&cguid=${encodeURIComponent(cguid)}`;
  const step2Res = await fetch(step2Url, {
    method: "POST",
    headers: {
      Host: "smsrebuild1.mail.10086.cn",
      Cookie: `RMKEY=${rmkey}`,
      "Content-Type": "text/xml; charset=utf-8",
      "Accept-Encoding": "gzip",
      "User-Agent": "okhttp/4.12.0",
    },
  });
  const step2Raw = await step2Res.text();
  let dycpwd = "";
  try {
    const step2Json = JSON.parse(step2Raw);
    dycpwd = step2Json?.var?.artifact ?? "";
  } catch {
    // 兜底：有些网关返回外层是 JSON 但 var/artifact 在字符串里
    const m = step2Raw.match(/['"]artifact['"]\s*:\s*['"]([^'"]+)['"]/);
    dycpwd = m ? m[1] : "";
  }
  if (!dycpwd) {
    throw new Error(`step2 兑换 artifact 失败：${step2Raw.slice(0, 300)}`);
  }

  const step3Body = yy139SortedJson({
    clientkey_decrypt: "l3TryM&Q+X7@dzwk)qP",
    clienttype: "886",
    cpid: "507",
    dycpwd,
    extInfo: { ifOpenAccount: "0" },
    loginMode: "0",
    msisdn,
    pintype: "13",
    secinfo: yy139Sha1(`fetion.com.cn:${dycpwd}`).toUpperCase(),
    version: "20250901",
  });
  const step3Payload = yy139AesCbcEncrypt(Buffer.from(step3Body, "utf8"), key1).toString("base64");
  const step3Res = await fetch("https://user-njs.yun.139.com/user/thirdlogin", {
    method: "POST",
    headers: {
      "hcy-cool-flag": "1",
      "x-huawei-channelSrc": "10246600",
      "x-sdk-channelSrc": "",
      "x-MM-Source": "0",
      "x-UserAgent": "android|23116PN5BC|android15|1.2.6|||1440x3200|10246600",
      "x-DeviceInfo": "4|127.0.0.1|5|1.2.6|Xiaomi|23116PN5BC||02-00-00-00-00-00|android 15|1440x3200|android|||",
      "Content-Type": "text/plain;charset=UTF-8",
      Host: "user-njs.yun.139.com",
      "Accept-Encoding": "gzip",
      "User-Agent": "okhttp/3.12.2",
    },
    body: step3Payload,
  });
  const step3Resp = Buffer.from(await step3Res.arrayBuffer());
  let layer1: Buffer;
  if (step3Resp.length > 0 && step3Resp[0] === 0x7b) {
    layer1 = step3Resp;
  } else {
    layer1 = yy139AesCbcDecrypt(Buffer.from(step3Resp.toString("utf8"), "base64"), key1);
  }
  const layer1Json = JSON.parse(Buffer.from(layer1).toString("utf8"));
  const hexInner = layer1Json?.data;
  if (!hexInner) throw new Error(`step3 响应缺 data：${Buffer.from(layer1).toString("utf8").slice(0, 300)}`);
  const finalJson = JSON.parse(
    yy139AesEcbDecrypt(Buffer.from(hexInner, "hex"), key2).toString("utf8"),
  );
  const authToken = finalJson?.authToken ?? "";
  const account = finalJson?.account ?? "";
  if (!authToken || !account) throw new Error(`step3 响应缺 authToken/account：${JSON.stringify(finalJson).slice(0, 300)}`);
  const authorization = Buffer.from(`pc:${account}:${authToken}`).toString("base64");
  return { authorization, email: account };
}

/** 保存到会话里的移动云盘凭据。 */
export type Yun139Session = {
  /** `Basic ` 之后的那段 base64，不带 `Basic ` 前缀（与 AList 的配置项一致）。 */
  accessToken?: string;
  /** 新个人云的实际接入域名，由路由策略接口下发，按账号缓存。 */
  personalCloudHost?: string;
};

export type Yun139Context = { session: Yun139Session; accountKey: string };

export type Yun139Item = {
  fileId: string;
  name: string;
  type: "file" | "folder";
  size?: number;
  updatedAt?: string;
  createdAt?: string;
};

export type Yun139UploadEvent = {
  phase: "hashing" | "uploading";
  processedBytes: number;
  totalBytes: number;
  partIndex?: number;
  partCount?: number;
};

export type Yun139UploadResult = {
  fileId?: string;
  /** 云端最终的文件名。与请求名不同即表示服务端做了重命名（冲突）。 */
  fileName: string;
  /** 云端已有同内容同名的文件，未重复上传。 */
  existed: boolean;
  /** 服务端发生了自动重命名，已由本模块改名回请求名。 */
  renamed: boolean;
};

const yun139ApiOrigin = "https://yun.139.com";
const yun139RouteOrigin = "https://user-njs.yun.139.com";
const yun139RefreshUrl = "https://aas.caiyun.feixin.10086.cn/tellin/authTokenRefresh.do";

/** 新个人云的根目录 ID 是 `"/"`（夸克是 `"0"`，阿里是 `"root"`，别互相套用）。 */
export const yun139RootFolderId = "/";

/**
 * 把渲染层发来的"根标记"收敛成移动云盘真正的根 ID。
 *
 * ⚠️ 渲染层对**非阿里**网盘一律发 `"0"`（那是夸克的约定），阿里发 `"root"`。
 *    移动云盘只认 `"/"`：把 `"0"` 原样送进 `/file/create`，服务端会判
 *    「请求参数不合法(00010002)」——实测确认（`parentFileId:"0"` → 00010002，
 *    `parentFileId:"/"` → 成功）。所以这里必须把已知的根标记都收成 `/`。
 */
export function yun139NormalizeParentId(parentId?: string): string {
  return !parentId || parentId === "root" || parentId === "0" || parentId === yun139RootFolderId
    ? yun139RootFolderId
    : parentId;
}

/**
 * 列目录时把渲染层的 parentId 换算成移动云盘真正要发的目录 id。
 *
 * ⚠️ 与上传路径踩的是**同一个坑**：渲染层对非阿里网盘一律发夸克约定的根标记 `"0"`，
 *    移动云盘的根是 `"/"`。列表这条路当初只认 `"root"`/`"/"`，于是 `"0"` 被当成真目录 id
 *    原样送进 `/file/list`，服务端回 **500** —— 用户看到的就是「移动云盘的文件列表打不开
 *    /转存过去的文件看不到」，而上传却正常（那边一直在用 yun139NormalizeParentId）。
 *
 * 非根目录时优先用调用方给的 provider 侧 id，其次用记住过的映射，最后假定
 * 渲染层的 id 就是 fileId（listYun139Files 的映射正是这么回填的）。
 */
export function yun139ResolveFolderId(parentId: string, providerParentId?: string, remembered?: string): string {
  if (yun139NormalizeParentId(parentId) === yun139RootFolderId) return yun139RootFolderId;
  return providerParentId || remembered || parentId;
}

const controlTimeoutMs = 30_000;
// 分片 PUT 是整请求超时，所以必须给足：512 MB 的片在 1 MB/s 下要 8 分半。
const partTimeoutMs = 30 * 60_000;
const partReadSlice = 256 * 1024;
const mb = 1024 * 1024;

// ---------------------------------------------------------------------------
// 签名
// ---------------------------------------------------------------------------

function md5Hex(value: string): string {
  return createHash("md5").update(value, "utf8").digest("hex");
}

/**
 * Go 的 `url.QueryEscape` + AList 针对它的四步还原。
 *
 * QueryEscape 与本文件的 encodeURIComponent 只差在这些字符：Go 会把 `!'()*` 转义成
 * `%21 %27 %28 %29 %2A`，而 AList 又把它们逐个还原成字面量；空格在 Go 里是 `+`、在
 * JS 里是 `%20`，AList 也把 `+` 还原成 `%20`。两边收尾后完全一致，所以这里直接用
 * encodeURIComponent，并保留同样的还原步骤，方便与 Go 版本逐行对照。
 */
function encodeURIComponentLikeGo(value: string): string {
  return encodeURIComponent(value)
    .replace(/%21/g, "!")
    .replace(/%27/g, "'")
    .replace(/%28/g, "(")
    .replace(/%29/g, ")")
    .replace(/%2A/g, "*");
}

/**
 * 稳定序列化：与 Go `encoding/json` 对 map 的行为一致（键按字节序升序）。
 *
 * 这一步是必须的——签名是对 body 字符串取摘要，而 AList 用 jsoniter 的
 * `ConfigCompatibleWithStandardLibrary` 配置序列化 `base.Json`（它就是
 * `map[string]interface{}`），该配置会排序 map 键。服务端如果能重排一次 JSON 再算
 * 签名，键序就会影响结果，所以这里显式排序。
 */
export function yun139StableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(yun139StableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${yun139StableStringify(item)}`).join(",")}}`;
}

/** `2006-01-02 15:04:05`，本地时区——服务端按本地时间窗口校验，不能用 UTC。 */
export function yun139Timestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function yun139RandomString(length = 16): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join("");
}

/**
 * `mcloud-sign` 的第 3 段。移植自 AList 的 `calSign`：
 * 对 body 做 URI 编码 → 按字符排序 → base64 → md5(_) + md5(ts:rand) → 再 md5 → 大写。
 *
 * 排序用 UTF-8 字节序而不是 JS 默认的 UTF-16 码元序：中文文件名会进 body，Go 的
 * `strings.Split(s, "")` + `sort.Strings` 是逐 UTF-8 序列比较的，默认排序对 BMP
 * 字符虽然一致，但 emoji 这类代理对会排错位。
 */
export function yun139Sign(bodyText: string, ts: string, randStr: string): string {
  const encoded = encodeURIComponentLikeGo(bodyText);
  const sorted = Array.from(encoded)
    .sort((left, right) => Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")))
    .join("");
  const digestSource = Buffer.from(sorted, "utf8").toString("base64");
  const inner = md5Hex(digestSource) + md5Hex(`${ts}:${randStr}`);
  return md5Hex(inner).toUpperCase();
}

// ---------------------------------------------------------------------------
// 令牌
// ---------------------------------------------------------------------------

export type Yun139Credential = { prefix: string; account: string; token: string; expiresAt?: number };

/**
 * 解开 `Basic ` 后面的 base64，得到 `pc:<手机号>:<令牌>|<..>|<..>|<过期毫秒>`。
 * `token` 段保留完整的竖线串——续期接口要的就是它，不是某一段。
 */
export function parseYun139Authorization(authorization: string): Yun139Credential {
  const raw = authorization.trim().replace(/^Basic\s+/i, "");
  const decoded = Buffer.from(raw, "base64").toString("utf8");
  const parts = decoded.split(":");
  if (parts.length < 3) throw new Error("移动云盘 Authorization 无法识别：应为 pc:手机号:令牌 的 base64");
  const segments = parts[2].split("|");
  const expiresAt = segments.length >= 4 && /^\d+$/.test(segments[3]) ? Number(segments[3]) : undefined;
  return { prefix: parts[0], account: parts[1], token: parts[2], expiresAt };
}

/** 页面里抓到的任意字符串是否像移动云盘的 Authorization（供登录窗口做候选筛选）。 */
export function looksLikeYun139Authorization(value: string): boolean {
  if (typeof value !== "string" || value.length < 24 || value.length > 4096) return false;
  if (/[\s"'`]/.test(value)) return false;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) return false;
  try {
    const decoded = Buffer.from(value.replace(/^Basic\s+/i, ""), "base64").toString("utf8");
    return /^pc[:|]/.test(decoded) && decoded.split(":").length >= 3;
  } catch {
    return false;
  }
}

/** 导入成功后交给会话层的东西：`authorization` 一律是**不带 `Basic ` 前缀**的 base64。 */
export type Yun139CredentialImport = { authorization: string; account: string; token: string; expiresAt?: number };

/**
 * 从用户粘贴的任意形态里抽出可用凭据。
 *
 * 为什么要容忍这么多种写法：让用户去开发者工具里"复制正确的那个字段"是最容易出错的一步。
 * 实测能拿到的至少有四种，这里一个入口全吃下来：
 *   1. 应用 → Cookie 里复制的**整条 Cookie 字符串**（`a_k=..; authorization=Basic cGM6..; auth_token=..; ud_id=..`）
 *   2. Network 面板里复制的单个请求头 / 一整行 curl：`authorization: Basic cGM6...`
 *   3. 只要 `authorization` 的值本身：`cGM6...`
 *   4. 只要 `auth_token` 的值：`XfzYiLkv|1|RCS|1764835180892|YWPa...`
 *
 * ⚠️ 第 4 种单贴是**不完整**的：`Authorization` = base64(`pc:<手机号>:<auth_token>`)，少了手机号
 *    根本拼不出来。这时回头在同一份文本里找号——优先 `ORCHES-I-ACCOUNT-ENCRYPT`（官方网页自己
 *    就把手机号 base64 存在这个 cookie 里，比任何猜测都可靠），其次文本里任何 11 位手机号。
 *    两条线索都没有就**明确报错让用户去补**，绝不猜一个号拼出一条必然鉴权失败的令牌——
 *    那样用户只会看到"登录已失效"，永远查不出真正原因。
 */
export function extractYun139Credential(raw: string): Yun139CredentialImport {
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("请先粘贴中国移动云盘的授权凭据");

  const jar = parseYun139CookieHeader(text);
  const accountHint =
    phoneFromEncryptedAccount(jar.get("orches-i-account-encrypt") || "")
    || (jar.get("login_usernumber") || "").match(/1[3-9]\d{9}/)?.[0]
    || text.match(/\b1[3-9]\d{9}\b/)?.[0]
    || "";
  const authToken = jar.get("auth_token") || "";
  const cookieAuth = jar.get("authorization") || "";
  const bare = text.replace(/^Basic\s+/i, "").trim();
  // 从"整条 cookie / 一行 curl"里抠出 authorization 的值（前面的键可能带引号或冒号）。
  const inlineAuth = /authorization["'\s:=]+(?:Basic\s+)?([A-Za-z0-9+/=_-]{20,})/i.exec(text)?.[1] || "";

  // 候选按可靠性排序，逐个试着解，第一个能解出 `pc:手机号:令牌` 的就是它。
  const candidates: string[] = [];
  if (looksLikeYun139Authorization(text)) candidates.push(text);
  if (bare !== text && looksLikeYun139Authorization(bare)) candidates.push(bare);
  if (inlineAuth) candidates.push(inlineAuth);
  if (cookieAuth) candidates.push(cookieAuth);
  if (/^pc[:|]/.test(text)) candidates.push(Buffer.from(text, "utf8").toString("base64"));
  if (authToken && accountHint) candidates.push(Buffer.from(`pc:${accountHint}:${authToken}`, "utf8").toString("base64"));

  for (const candidate of candidates) {
    try {
      const credential = parseYun139Authorization(candidate);
      if (!credential.account || !credential.token) continue;
      const authorization = Buffer.from(`${credential.prefix}:${credential.account}:${credential.token}`, "utf8").toString("base64");
      return { authorization, account: credential.account, token: credential.token, expiresAt: credential.expiresAt };
    } catch {
      /* 换下一个候选 */
    }
  }

  if (authToken && !accountHint) {
    throw new Error("识别到了 auth_token，但缺少手机号、拼不出授权串：请把开发者工具里的**整条 Cookie**（含 authorization）一起复制粘贴");
  }
  throw new Error("无法识别这段凭据：请在浏览器登录 yun.139.com，从开发者工具 → 应用 → Cookie 里复制 authorization（或整条 Cookie）后重试");
}

/** Cookie 值里的 `=` 是合法字符（base64 结尾就是），所以只能按**第一个** `=` 切。 */
function parseYun139CookieHeader(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim().toLowerCase();
    if (!name) continue;
    const value = part.slice(index + 1).trim().replace(/^"(.*)"$/, "$1");
    out.set(name, safeDecodeURIComponent(value));
  }
  return out;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `ORCHES-I-ACCOUNT-ENCRYPT` 存的是手机号的 base64；解不出号就返回空串，交给其它线索。 */
function phoneFromEncryptedAccount(value: string): string {
  if (!value) return "";
  return Buffer.from(value, "base64").toString("utf8").match(/\b1[3-9]\d{9}\b/)?.[0] || "";
}

// 令牌续期与路由策略都是按账号来的，进程内缓存即可：续期是幂等的，重启后再续一次
// 也没有副作用。
const refreshedTokens = new Map<string, string>();
const personalHosts = new Map<string, string>();

export function forgetYun139Caches(accountKey?: string): void {
  if (accountKey) {
    refreshedTokens.delete(accountKey);
    personalHosts.delete(accountKey);
    return;
  }
  refreshedTokens.clear();
  personalHosts.clear();
}

function yun139Token(context: Yun139Context): string {
  const token = refreshedTokens.get(context.accountKey) || context.session.accessToken;
  if (!token) throw new Error("移动云盘登录令牌不存在，请重新登录");
  return token;
}

function yun139Credential(context: Yun139Context): Yun139Credential {
  return parseYun139Authorization(yun139Token(context));
}

/**
 * 编排网关（`/orchestration/*`）请求体里必须带的 `commonAccountInfo`。
 *
 * 官方网页的请求拦截器里有一段通用注入（bundle 的 `sa` 字段名表 + 注入逻辑）：
 * 凡是请求体里出现 `getOutLinkReq` / `getOutLinkLstReq` / `delOutLinkReq` 这类包装字段，
 * 就往**该包装字段内部**塞 `commonAccountInfo`；一个都没匹配上才塞到顶层。
 * 账号取值 = `atob(Cookie 的 ORCHES-I-ACCOUNT-ENCRYPT)`，也就是手机号。
 *
 * ⚠️ 少了它，服务端**不是**报参数错误，而是报 `1010010015 鉴权失效 /
 * 200000401 IP鉴权失败、用户账号鉴权失败` —— 看上去像令牌过期，实际只是没告诉它
 * 这个请求属于哪个账号。`needSetAccount: true` 并不能替代它（实测：带 `needSetAccount`
 * 不带 `commonAccountInfo` 仍然鉴权失效）。
 */
function yun139CommonAccountInfo(context: Yun139Context): { account: string; accountType: number } {
  return { account: yun139Credential(context).account, accountType: 1 };
}

/**
 * 令牌剩余不足 15 天时用旧令牌换新令牌。AList 的 `refreshToken` 同款逻辑：
 * 过期时间就写在令牌第 4 段（毫秒时间戳），不需要额外请求去问。
 */
export async function yun139RefreshToken(context: Yun139Context): Promise<boolean> {
  const credential = yun139Credential(context);
  if (credential.expiresAt) {
    const remaining = credential.expiresAt - Date.now();
    if (remaining > 15 * 24 * 60 * 60_000) return false;
    if (remaining < 0) throw new Error("移动云盘登录已过期，请重新登录");
  }
  const body = `<root><token>${credential.token}</token><account>${credential.account}</account><clienttype>656</clienttype></root>`;
  const response = await fetch(yun139RefreshUrl, {
    method: "POST",
    headers: { "content-type": "application/xml" },
    body,
    signal: AbortSignal.timeout(controlTimeoutMs),
  });
  const text = await response.text().catch(() => "");
  const returned = /<return>([^<]*)<\/return>/.exec(text)?.[1];
  const token = /<token>([^<]*)<\/token>/.exec(text)?.[1];
  const desc = /<desc>([^<]*)<\/desc>/.exec(text)?.[1] || "";
  if (!response.ok || returned !== "0" || !token) {
    throw new Error(`移动云盘令牌续期失败：${desc || `HTTP ${response.status}`}`);
  }
  refreshedTokens.set(context.accountKey, Buffer.from(`${credential.prefix}:${credential.account}:${token}`, "utf8").toString("base64"));
  context.session.accessToken = refreshedTokens.get(context.accountKey);
  return true;
}

// ---------------------------------------------------------------------------
// 请求
// ---------------------------------------------------------------------------

function yun139Headers(context: Yun139Context, bodyText: string, personal: boolean): Record<string, string> {
  const ts = yun139Timestamp(new Date());
  const randStr = yun139RandomString(16);
  const headers: Record<string, string> = {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json",
    authorization: `Basic ${yun139Token(context)}`,
    "cms-device": "default",
    "mcloud-channel": "1000101",
    "mcloud-client": "10701",
    "mcloud-sign": `${ts},${randStr},${yun139Sign(bodyText, ts, randStr)}`,
    "mcloud-version": "7.14.0",
    origin: "https://yun.139.com",
    referer: "https://yun.139.com/w/",
    "x-deviceinfo": "||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||",
    "x-huawei-channelsrc": "10000034",
    "x-inner-ntwk": "2",
    "x-m4c-caller": "PC",
    "x-m4c-src": "10002",
    "x-svctype": "1",
    "inner-hcy-router-https": "1",
  };
  if (personal) {
    headers.caller = "web";
    headers["mcloud-route"] = "001";
    headers["x-yun-api-version"] = "v1";
    headers["x-yun-app-channel"] = "10000034";
    headers["x-yun-channel-source"] = "10000034";
    // 第 3 段是客户端类型，服务端按它决定单文件上传上限：9（网页）/2（App）= 50 GB，
    // 13（PC 客户端）= 500 GB。
    headers["x-yun-client-info"] = "||13|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||dW5kZWZpbmVk||";
    headers["x-yun-module-type"] = "100";
    headers["x-yun-svc-type"] = "1";
  }
  return headers;
}

/**
 * 统一的 POST。返回已解析的 JSON 信封 `{success, code, message, data}`。
 * 成功判定与 AList 一致：必须显式 `success === true`，字段缺失同样算失败。
 */
async function yun139Post(context: Yun139Context, origin: string, pathname: string, payload: unknown, personal: boolean): Promise<any> {
  const bodyText = payload === undefined ? "" : yun139StableStringify(payload);
  const response = await fetch(`${origin}${pathname}`, {
    method: "POST",
    headers: yun139Headers(context, bodyText, personal),
    body: bodyText,
    signal: AbortSignal.timeout(controlTimeoutMs),
  });
  const data = await response.json().catch(() => ({} as Record<string, unknown>));
  if (!response.ok) throw new Error(`移动云盘接口请求失败：HTTP ${response.status}`);
  if (data?.success !== true) {
    const message = String(data?.message || data?.code || "接口未返回成功标记");
    // 认证类失败必须翻译成 main.ts 的 isAuthenticationError 认得的形状，否则账号会
    // 一直显示"已连接"，而每个操作都莫名失败。
    if (/登录|授权|令牌|失效|过期|未认证|无权限|auth/i.test(message)) throw new Error(`移动云盘登录已失效，请重新登录（${message}）`);
    throw new Error(`移动云盘接口失败：${message}`);
  }
  return data;
}

/**
 * 个人云「云空间」用量。
 *
 * 官方网页侧栏显示的容量就是这条接口（`/user/disk/quota/detail`），字段与口径
 * 都取自官方 bundle 的 Vuex action `getQuotaDetail`：
 *   - 请求体 `{ userDomainId }` —— 该账号实测就是手机号（与 `Authorization` 里的账号一致）；
 *     少这个字段会报 `01000001 空间归属业务类型不能空` / `01000101 服务器响应异常`。
 *   - 响应 `data.diskSize`（总量）与 `data.freeDiskSize`（剩余），**单位 MB**，
 *     官方用 `fileSize(1024 * e * 1024)` 换算成字节展示。
 *
 * 这条接口在 `user-njs.yun.139.com`（与路由策略同网关），不是 `personalCloudHost` 上那套
 * `/file/*`，所以 `personal` 头要传 false。
 *
 * 顺带说明：另有 `/user/disk/getPersonalDiskInfo`（官方 `getDiskInfo`）也是容量，
 * 但实测用 `{account}` 请求恒回 `01000101 服务器响应异常`，而 quota/detail 能正常返回，
 * 所以这里只走后者 —— 官方侧栏展示的也正是 quota/detail 这一份。
 */
export async function yun139QuotaDetail(context: Yun139Context): Promise<any> {
  const account = yun139Credential(context).account;
  const data = await yun139Post(context, yun139RouteOrigin, "/user/disk/quota/detail", { userDomainId: account }, false);
  return data?.data ?? null;
}

/** 路由策略接口：下发新个人云的实际域名。 */
async function yun139RequestRoute(context: Yun139Context, account: string): Promise<string> {
  const data = await yun139Post(context, yun139RouteOrigin, "/user/route/qryRoutePolicy", {
    userInfo: { userType: 1, accountType: 1, accountName: account },
    modAddrType: 1,
  }, false);
  const policies = Array.isArray(data?.data?.routePolicyList) ? data.data.routePolicyList : [];
  const personal = policies.find((item: Record<string, unknown>) => item?.modName === "personal" && typeof item?.httpsUrl === "string" && item.httpsUrl);
  if (!personal) throw new Error("移动云盘未下发个人云接入地址，请稍后重试或重新登录");
  return String(personal.httpsUrl).replace(/\/+$/, "");
}

/** 拿到（并缓存）新个人云的接入域名。 */
export async function yun139EnsurePersonalHost(context: Yun139Context): Promise<string> {
  const cached = personalHosts.get(context.accountKey) || context.session.personalCloudHost;
  if (cached) {
    personalHosts.set(context.accountKey, cached);
    return cached;
  }
  try {
    await yun139RefreshToken(context);
  } catch (error) {
    // 续期失败不是致命错误：路由接口本身还会再验一次令牌，真失效了它会给准确原因。
    if (!/无法识别/.test(error instanceof Error ? error.message : "")) throw error;
  }
  const account = yun139Credential(context).account;
  const host = await yun139RequestRoute(context, account);
  personalHosts.set(context.accountKey, host);
  context.session.personalCloudHost = host;
  return host;
}

async function yun139PersonalPost(context: Yun139Context, pathname: string, payload: unknown): Promise<any> {
  const host = await yun139EnsurePersonalHost(context);
  return await yun139Post(context, host, pathname, payload, true);
}

// ---------------------------------------------------------------------------
// 读：列表 / 直链 / 探测
// ---------------------------------------------------------------------------

type PersonalFileItem = { fileId?: string; name?: string; size?: number; type?: string; createdAt?: string; updatedAt?: string };

function mapPersonalItem(item: PersonalFileItem): Yun139Item {
  const isFolder = item?.type === "folder";
  return {
    fileId: String(item?.fileId || ""),
    name: String(item?.name || "未命名文件"),
    type: isFolder ? "folder" : "file",
    size: isFolder ? undefined : typeof item?.size === "number" ? item.size : undefined,
    updatedAt: typeof item?.updatedAt === "string" ? item.updatedAt : undefined,
    createdAt: typeof item?.createdAt === "string" ? item.createdAt : undefined,
  };
}

/** 列目录。游标分页，一直取到 nextPageCursor 为空。 */
export async function yun139List(context: Yun139Context, parentFileId: string, maxPages = 200): Promise<Yun139Item[]> {
  const items: Yun139Item[] = [];
  let pageCursor = "";
  for (let page = 0; page < maxPages; page += 1) {
    const data = await yun139PersonalPost(context, "/file/list", {
      imageThumbnailStyleList: ["Small", "Large"],
      orderBy: "updated_at",
      orderDirection: "DESC",
      pageInfo: { pageCursor, pageSize: 100 },
      parentFileId,
    });
    const page_items: PersonalFileItem[] = Array.isArray(data?.data?.items) ? data.data.items : [];
    for (const item of page_items) {
      const mapped = mapPersonalItem(item);
      if (mapped.fileId) items.push(mapped);
    }
    pageCursor = String(data?.data?.nextPageCursor || "");
    if (!pageCursor || !page_items.length) break;
  }
  return items;
}

/** 取直链：优先 cdnUrl，退回落 url。 */
export async function yun139DownloadUrl(context: Yun139Context, fileId: string): Promise<string> {
  const data = await yun139PersonalPost(context, "/file/getDownloadUrl", { fileId });
  const url = data?.data?.cdnUrl || data?.data?.url;
  if (typeof url !== "string" || !url.startsWith("http")) throw new Error("移动云盘未返回下载直链");
  return url;
}

/**
 * 登录/会话校验：解析路由 + 真实列一次根目录。
 *
 * 只调路由接口的话，令牌半失效时会"校验通过但列不出文件"；列一次目录才是端到端
 * 的证明。这里只取第一页——校验不需要把整个根目录拉完，随后 syncCapturedRoot 会
 * 正常再拉一次，两处都拉全等于白白多打几轮请求。
 */
export async function yun139Probe(context: Yun139Context): Promise<Yun139Item[]> {
  return await yun139List(context, yun139RootFolderId, 1);
}

// ---------------------------------------------------------------------------
// 写：目录与文件操作
// ---------------------------------------------------------------------------

export async function yun139Mkdir(context: Yun139Context, parentFileId: string, name: string): Promise<void> {
  // fileRenameMode: force_rename —— 与 AList 一致；但服务端对同名目录仍可能加后缀，
  // 所以调用方建完必须重新列父目录按名找回 fileId（三家的 mkdir 都不返回新 ID）。
  await yun139PersonalPost(context, "/file/create", { parentFileId, name, description: "", type: "folder", fileRenameMode: "force_rename" });
}

export async function yun139Rename(context: Yun139Context, fileId: string, name: string): Promise<void> {
  await yun139PersonalPost(context, "/file/update", { fileId, name, description: "" });
}

export async function yun139Move(context: Yun139Context, fileIds: string[], toParentFileId: string): Promise<void> {
  await yun139PersonalPost(context, "/file/batchMove", { fileIds, toParentFileId });
}

export async function yun139Copy(context: Yun139Context, fileIds: string[], toParentFileId: string): Promise<void> {
  await yun139PersonalPost(context, "/file/batchCopy", { fileIds, toParentFileId });
}

/** 删除进回收站（不是彻底删除）。 */
export async function yun139Trash(context: Yun139Context, fileIds: string[]): Promise<void> {
  await yun139PersonalPost(context, "/recyclebin/batchTrash", { fileIds });
}

// ---------------------------------------------------------------------------
// 上传（新个人云：整文件 SHA256 → /file/create → 分片 PUT → /file/complete）
// ---------------------------------------------------------------------------

/** AList 的分片策略：网盘对分片数量有上限，所以按文件大小放宽单片体积。 */
export function yun139PartSize(size: number): number {
  return size > 30 * 1024 * mb ? 512 * mb : 100 * mb;
}

/**
 * 整文件 SHA256。新个人云的 `contentHash` 就是它，且**不需要分片哈希**——
 * `partInfos` 只带 partNumber/partSize/partOffset，这一点与百度/阿里/夸克都不同，
 * 所以这里单独算，不去复用 localPartHashes（那个会多算一遍用不上的 md5 分片）。
 */
async function yun139FileSha256(filePath: string, onProgress?: (processed: number) => void): Promise<string> {
  const handle = await openFile(filePath, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(mb);
  let processed = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      processed += bytesRead;
      onProgress?.(processed);
      // 让出事件循环：主进程长时间同步读盘会卡住所有 IPC（项目里踩过一次）。
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

type PersonalPartInfo = { partNumber?: number; uploadUrl?: string };

/** 把文件的一段作为 PUT body 流式发出去，每 256 KB 回报一次进度。 */
async function yun139PutPart(url: string, filePath: string, offset: number, size: number, onBytes?: (sent: number) => void): Promise<void> {
  const handle = await openFile(filePath, "r");
  let sent = 0;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => undefined);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= size) {
        controller.close();
        await close();
        return;
      }
      const length = Math.min(partReadSlice, size - sent);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset + sent);
      if (!bytesRead) {
        controller.close();
        await close();
        return;
      }
      sent += bytesRead;
      onBytes?.(sent);
      controller.enqueue(new Uint8Array(buffer.subarray(0, bytesRead)));
    },
    async cancel() {
      await close();
    },
  });
  // 纯字节 PUT（不是 multipart），所以 content-length 就是分片长度。
  // `duplex: "half"` 是流式 body 的硬性要求，DOM 的 RequestInit 没声明这个字段。
  const init: RequestInit & { duplex: "half" } = {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(size),
      origin: "https://yun.139.com",
      referer: "https://yun.139.com/",
    },
    body,
    duplex: "half",
    signal: AbortSignal.timeout(partTimeoutMs),
  };
  try {
    const response = await fetch(url, init);
    // 分片响应体没有可用信息（不是 JSON），只看状态码。
    try { await response.text(); } catch { /* 响应体不影响判定 */ }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } finally {
    await close();
  }
}

/**
 * 上传一个本地文件到新个人云。
 *
 * `fileRenameMode: "auto_rename"` 意味着同名冲突时服务端**不报错，而是自己改名**，
 * 并把改后的名字放在响应的 fileName 里。AList 因此做了"发现被改名 → 删旧的 → 把新的
 * 改回来"的补偿，这里照做——否则用户会看到文件莫名其妙变成 `xxx(1).mp4`。
 */
export async function yun139UploadFile(
  context: Yun139Context,
  input: { filePath: string; fileName: string; size: number; parentFileId: string },
  onEvent?: (event: Yun139UploadEvent) => void,
): Promise<Yun139UploadResult> {
  const partSize = yun139PartSize(input.size);
  const partCount = Math.max(1, Math.ceil(input.size / partSize));
  const contentHash = await yun139FileSha256(input.filePath, (processed) => onEvent?.({ phase: "hashing", processedBytes: processed, totalBytes: input.size }));
  onEvent?.({ phase: "uploading", processedBytes: 0, totalBytes: input.size, partIndex: 0, partCount });

  const partInfos = Array.from({ length: partCount }, (_, index) => ({
    partNumber: index + 1,
    partSize: Math.min(partSize, input.size - index * partSize),
    parallelHashCtx: { partOffset: index * partSize },
  }));

  const created = await yun139PersonalPost(context, "/file/create", {
    contentHash,
    contentHashAlgorithm: "SHA256",
    contentType: "application/octet-stream",
    parallelUpload: false,
    partInfos: partInfos.slice(0, 100),
    size: input.size,
    parentFileId: input.parentFileId,
    name: input.fileName,
    type: "file",
    fileRenameMode: "auto_rename",
  });
  const fileId = String(created?.data?.fileId || "");
  const uploadId = String(created?.data?.uploadId || "");
  const returnedName = String(created?.data?.fileName || input.fileName);
  if (created?.data?.exist === true) return { fileId, fileName: returnedName, existed: true, renamed: false };

  const uploadParts: PersonalPartInfo[] = Array.isArray(created?.data?.partInfos) ? [...created.data.partInfos] : [];
  if (uploadParts.length) {
    // create 只返回前 100 个分片的上传地址，剩下的要按 100 个一批再要。
    const account = yun139Credential(context).account;
    for (let index = 100; index < partInfos.length; index += 100) {
      const more = await yun139PersonalPost(context, "/file/getUploadUrl", {
        fileId,
        uploadId,
        partInfos: partInfos.slice(index, index + 100),
        commonAccountInfo: { account, accountType: 1 },
      });
      if (Array.isArray(more?.data?.partInfos)) uploadParts.push(...more.data.partInfos);
    }
    let completed = 0;
    for (const part of uploadParts) {
      const index = Number(part?.partNumber || 0) - 1;
      const length = partInfos[index]?.partSize;
      if (!part?.uploadUrl || typeof length !== "number") continue;
      // 同一 uploadid 的分片必须顺序发：百度那边实测过并发分片会 500，移动这边也
      // 没有理由冒险（限速是账号级的，并发换不来吞吐）。
      // 分片在文件中的偏移由我们构造时给出（AList 放进 parallelHashCtx.partOffset），
      // 拿不到就按序号推，反正两者恒等。
      const offset = partInfos[index]?.parallelHashCtx?.partOffset ?? index * partSize;
      await yun139PutPart(String(part.uploadUrl), input.filePath, offset, length, (sent) => {
        onEvent?.({ phase: "uploading", processedBytes: completed + sent, totalBytes: input.size, partIndex: index + 1, partCount });
      });
      completed += length;
      onEvent?.({ phase: "uploading", processedBytes: completed, totalBytes: input.size, partIndex: index + 1, partCount });
    }
    await yun139PersonalPost(context, "/file/complete", { contentHash, contentHashAlgorithm: "SHA256", fileId, uploadId });
  }

  if (returnedName !== input.fileName) {
    // 服务端刚写完的目录可能还没刷新，隔一下再列（AList 等 500 ms）。
    await new Promise((resolve) => setTimeout(resolve, 500));
    const renamed = await yun139RestoreName(context, input.parentFileId, input.fileName, returnedName);
    return { fileId, fileName: input.fileName, existed: false, renamed };
  }
  return { fileId, fileName: returnedName, existed: false, renamed: false };
}

/**
 * 冲突补偿：把被服务端改名的旧文件挪走删掉，再把新文件改回请求的名字。
 * 返回是否真的改回来了（列不到目标文件时返回 false，让调用方如实上报）。
 */
async function yun139RestoreName(context: Yun139Context, parentFileId: string, wantedName: string, returnedName: string): Promise<boolean> {
  const items = await yun139List(context, parentFileId);
  const stale = items.find((item) => item.name === wantedName);
  if (stale) {
    try {
      // 先改名再删，否则同名冲突会让删除选中错误的那个。
      await yun139Rename(context, stale.fileId, `${wantedName}.${yun139RandomString(4)}`);
      await yun139Trash(context, [stale.fileId]);
    } catch {
      // 补偿是尽力而为：删不掉旧文件不该让一次成功的上传变成失败。
    }
  }
  const fresh = items.find((item) => item.name === returnedName);
  if (!fresh) return false;
  await yun139Rename(context, fresh.fileId, wantedName);
  return true;
}

// ---------------------------------------------------------------------------
// 分享（创建 / 我的分享 / 取消）
// ---------------------------------------------------------------------------

/**
 * 分享接口的网关前缀 —— 与 `/file/*` **不是同一个入口**。
 *
 * `/file/*` 走路由策略下发的个人云域名（`xxx.yun.139.com`），而分享走的是**编排网关**：
 * 官方网页的常量表里 `u["a"]="/orchestration"`、`u["h"]="v1.0"`，把端点拼成
 * `${u["a"]}/personalCloud-rebuild/outlink/${u["h"]}/getOutLink`；GitHub 上公开维护的
 * Python SDK `kong-hen/cloud_driver_sdk` 的 `Yun139/API.py` 与 `Yun139/dev.md` 的 curl
 * 实测也是 `https://yun.139.com/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLink`。
 * 两条独立来源完全一致，所以这里写死前缀，不再向路由接口问。
 *
 * 历史结论修正：此前 providers/index.ts 注释里"个人云接口没有开放分享能力"是错的 ——
 * AList 的 139 驱动只实现了**反向挂载别人的分享**，于是被误推成"移动不能创建分享"。
 * 实际上官方网页的"分享"按钮打的就是上面这个接口，公开 SDK 也已实现多年。
 */
const yun139ShareBasePath = "/orchestration/personalCloud-rebuild/outlink/v1.0";

/**
 * 分享失败的 `mcsCode` → 官方原文。
 *
 * 这几条是官方网页对 `getOutLink` 失败的专门文案（`success` 仍为 true、`message` 还是
 * "OK"，只有 `mcsCode` 能区分原因）。照搬过来，否则用户看到的会是一句毫无信息量的
 * "移动云盘分享失败：OK"。
 */
const YUN139_SHARE_ERROR_HINTS: Record<string, string> = {
  "9470": "名称含敏感词",
  "200000767": "名称含敏感词",
  "200000768": "名称含敏感词",
  "200000400": "文件（夹）不存在，可能已被删除或移动",
  "200000403": "部分分享账号存在异常，请重新选择",
};

export type Yun139ShareCreated = {
  url: string;
  /** 私密分享的提取码，由服务端生成后回传；公开分享没有。 */
  password?: string;
  /** 分享 ID（`linkID`），取消分享时用它。 */
  shareId?: string;
};

/**
 * 创建分享。
 *
 * 字段语义（来自 SDK `Yun139/share.py` 的 `create_share`，并经 `dev.md` 的 curl 实测
 * 与官方网页 `handleConfigShare` 三方对照）：
 *   encrypt    0 = 不需要提取码（公开） / 1 = 需要提取码（私密）
 *   coIDLst    文件 ID 列表（文件夹走 caIDLst）
 *   pubType    1 = 普通外链；2 才是"分享给好友"，这里恒为 1
 *   period     有效天数；**不传该字段 = 永久**，所以 0 天时整个字段必须省略
 *   periodUnit 固定 1（天）
 * 提取码由服务端生成（请求体里没有自定义密码字段，SDK 也不传），所以创建完必须把
 * 回传的 `passwd` 取出来展示，不能自己编一个。
 */
export async function yun139CreateShare(
  context: Yun139Context,
  input: { fileId: string; fileName: string; expireDays: number; isPublic: boolean; isFolder: boolean },
): Promise<Yun139ShareCreated> {
  const request: Record<string, unknown> = {
    subLinkType: 0,
    encrypt: input.isPublic ? 0 : 1,
    // 官方 `handleConfigShare`：`catalogID`（文件夹）进 caIDLst，`contentID`（文件）进 coIDLst，
    // 两个字段都恒在、另一个为空数组。文件夹塞进 coIDLst 会被服务端当成"文件不存在"。
    coIDLst: input.isFolder ? [] : [input.fileId],
    caIDLst: input.isFolder ? [input.fileId] : [],
    pubType: 1,
    dedicatedName: input.fileName,
    periodUnit: 1,
    viewerLst: [],
    extInfo: { isWatermark: 0, shareChannel: "3001" },
    commonAccountInfo: yun139CommonAccountInfo(context),
  };
  // 永久分享就是"不带 period"，不是 period=0（0 会被服务端当成越界值）。
  if (input.expireDays > 0) request.period = input.expireDays;
  const data = await yun139Post(context, yun139ApiOrigin, `${yun139ShareBasePath}/getOutLink`, { getOutLinkReq: request }, true);
  const first = yun139FirstShareEntry(data?.data?.getOutLinkRes?.getOutLinkResSet);
  const url = typeof first?.linkUrl === "string" ? first.linkUrl.trim() : "";
  if (!url) {
    // 失败原因只在 `mcsCode` 里（message 恒为 "OK"），所以优先用官方文案，
    // 拿不到才退回 resultDesc，最后才是"未返回分享链接"这句兜底。
    const mcsCode = String(data?.mcsCode || "");
    const desc = String(data?.data?.result?.resultDesc || "").trim();
    const reason = YUN139_SHARE_ERROR_HINTS[mcsCode] || desc || "接口未返回分享链接";
    throw new Error(`移动云盘分享失败：${reason}${mcsCode ? `（错误码 ${mcsCode}）` : ""}`);
  }
  const password = typeof first?.passwd === "string" && first.passwd.trim() ? first.passwd.trim() : undefined;
  return {
    url,
    // 公开分享即使服务端回了 passwd 也不能展示（会出现"显示了提取码却不需要"的矛盾状态）。
    password: input.isPublic ? undefined : password,
    shareId: typeof first?.linkID === "string" && first.linkID ? first.linkID : undefined,
  };
}

/** 从 `getOutLinkResSet` 里取出第一条分享条目。 */
function yun139FirstShareEntry(value: unknown): Record<string, any> | undefined {
  if (!Array.isArray(value)) return undefined;
  const first = value.find((item) => item && typeof item === "object");
  return first as Record<string, any> | undefined;
}

/**
 * 分享列表的响应体 → 条目数组 + 总数。
 *
 * 实测结构（官方分享管理页 `chunk-5201799f`）：`data.getOutLinkLstRes.outLinks` 是条目
 * 数组、`data.getOutLinkLstRes.count` 是总数。**结构对不上就报错**，绝不返回空数组 ——
 * 那会让"接口改了字段名"伪装成"你没有分享记录"，是这类映射最难查的一种错。
 */
function yun139OutLinkPage(data: any): { items: any[]; count?: number } {
  const res = data?.data?.getOutLinkLstRes;
  if (!res || typeof res !== "object") {
    const keys = Object.keys(data?.data || {}).slice(0, 12).join(",");
    throw new Error(`移动云盘分享列表接口返回了无法识别的结构（响应键：${keys || "空"}）`);
  }
  const count = Number(res.count);
  return { items: Array.isArray(res.outLinks) ? res.outLinks : [], count: Number.isFinite(count) ? count : undefined };
}

/**
 * 读取"发出的分享"（`qryType: 1`）。
 *
 * 分页是**序号窗口**而不是游标：`bNum`/`eNum` 从 1 开始，官方每次取 100 条
 * （`bNum=1&eNum=100` → `101..200` → …）。用游标式翻页会永远停在第一页。
 */
export async function yun139ListShares(context: Yun139Context, maxPages = 20): Promise<any[]> {
  const pageSize = 100;
  const items: any[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const bNum = page * pageSize + 1;
    const data = await yun139Post(context, yun139ApiOrigin, `${yun139ShareBasePath}/getOutLinkList`, {
      getOutLinkLstReq: {
        needSetAccount: true,
        srt: 0,
        srtDr: 0,
        bNum,
        eNum: bNum + pageSize - 1,
        qryType: 1,
        // 官方网页的拦截器会自动注入，这里必须自己带上 —— 少了它整页分享列表都是
        // 「鉴权失效」，而不是空列表。
        commonAccountInfo: yun139CommonAccountInfo(context),
      },
    }, true);
    const { items: pageItems, count } = yun139OutLinkPage(data);
    items.push(...pageItems);
    // 服务端可能在最后一页给不足 100 条；count 有值就按它收口，否则按"满页"判断。
    if (pageItems.length < pageSize) break;
    if (count !== undefined && items.length >= count) break;
  }
  return items;
}

/** 取消分享。官方单次上限 50 条，这里如实守住（超了直接报错，不悄悄截断）。 */
export async function yun139CancelShare(context: Yun139Context, shareIds: string[]): Promise<void> {
  const ids = shareIds.filter((id) => typeof id === "string" && id);
  if (!ids.length) return;
  if (ids.length > 50) throw new Error(`移动云盘单次最多取消 50 个分享，当前 ${ids.length} 个，请分批操作`);
  await yun139Post(context, yun139ApiOrigin, `${yun139ShareBasePath}/delOutLink`, {
    delOutLinkReq: { linkIDs: ids, commonAccountInfo: yun139CommonAccountInfo(context) },
  }, true);
}

/**
 * 单条分享的健康状态（供「分享链接健康度检查」用）。
 * `found=false` 表示该 linkID 已不在 owner 分享列表里（无法用 isOutLinkInvalid 判活，调用方归 unknown）。
 */
export type Yun139ShareHealthStatus = {
  found: boolean;
  /** `isOutLinkInvalid` 原文（字符串枚举 `"0"`=有效 / `"1"`=失效），找到才有；找到即带。 */
  isOutLinkInvalid?: unknown;
};

/**
 * 在 owner 的 `getOutLinkList` 里按 `linkID` 定位一条分享，读出 `isOutLinkInvalid`。
 *
 * 探针实测（share-health-probe.md）：移动云盘没有带签名的单链接校验接口，只能走 owner 侧
 * `getOutLinkList`（要求 `commonAccountInfo`，少了会报"鉴权失效"）。分页规则与
 * `yun139ListShares` 一致（`bNum/eNum` 序号窗口），但找到即停，避免为一个链接拉整份列表。
 */
export async function yun139FindShareStatus(context: Yun139Context, linkId: string | undefined, maxPages = 20): Promise<Yun139ShareHealthStatus> {
  const target = typeof linkId === "string" ? linkId : "";
  if (!target) return { found: false };
  const pageSize = 100;
  for (let page = 0; page < maxPages; page += 1) {
    const bNum = page * pageSize + 1;
    const data = await yun139Post(context, yun139ApiOrigin, `${yun139ShareBasePath}/getOutLinkList`, {
      getOutLinkLstReq: {
        needSetAccount: true,
        srt: 0,
        srtDr: 0,
        bNum,
        eNum: bNum + pageSize - 1,
        qryType: 1,
        commonAccountInfo: yun139CommonAccountInfo(context),
      },
    }, true);
    const { items, count } = yun139OutLinkPage(data);
    const hit = items.find((item) => String(item?.linkID) === target);
    if (hit) return { found: true, isOutLinkInvalid: hit?.isOutLinkInvalid };
    if (pageItemsLength(items) < pageSize) break;
    if (count !== undefined && items.length >= (count as number)) break;
  }
  return { found: false };
}

function pageItemsLength(items: any[]): number {
  return Array.isArray(items) ? items.length : 0;
}
