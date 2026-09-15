/**
 * 移动云盘(139)「消费端外链」加解密 —— 纯 node:crypto，零第三方依赖。
 *
 * 协议事实源（dreamlove.top / khkj6.com 逆向 + g201314/netdisk-fast-download + AList drivers/139，
 * 2026-09 真实账号只读探针实测锁定）：
 *   - 端点在 `share-kd-njs.yun.139.com`（与 owner 侧 `orchestration` 网关不同域）。
 *   - 请求/响应体全部加密：AES-128-CBC + PKCS7，固定密钥 `PVGDwmcvfs1uV3d1`（UTF-8），
 *     随机 16 字节 IV 前置，整体 base64（IV + 密文）。
 *   - 响应体解密前要先去空白（官方用 `JSON.stringify` 序列化，密文里可能带空格）。
 *
 * 请求体结构（owner 遍历分享的链路，AList 精简版）：
 *   `{"getOutLinkInfoReq":{account, linkID, pCaID}}`
 *   - `account` 必须填**账号手机号**（owner 身份旁路提取码；留空会回 9188「提取码非法」）。
 *   - `pCaID` 是目录 id，根为 "root"（钻取子文件夹时用它）。
 * 响应 toJSON：`{resultCode, desc, data:{caLst:[文件夹], coLst:[文件], caLength, coLength, ...}, success}`
 *   - `resultCode "0"` = 成功；`"200000727"` = 链接不存在/已取消；`"9188"` = 提取码错；
 *     `"9530"` = 参数非法。
 *   - `data.caLst` = 文件夹数组（缺省时为空数组），`data.coLst` = 文件数组（无文件时为 null）。
 */

import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

/** 新版外链接口固定密钥（UTF-8，16 字节 → AES-128）。 */
export const YUN139_OUTLINK_KEY = "PVGDwmcvfs1uV3d1";

/** 消费端"链接信息 + 目录浏览"端点。 */
export const YUN139_OUTLINK_INFO_URL =
  "https://share-kd-njs.yun.139.com/yun-share/richlifeApp/devapp/IOutLink/getOutLinkInfoV6";

/**
 * 加密一条外链请求体 → 最终发出的 base64 密文（与官方 App 一致：IV16 + 密文，整体 base64）。
 */
export function yun139EncryptOutLink(payload: unknown): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-128-cbc", Buffer.from(YUN139_OUTLINK_KEY, "utf8"), iv);
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  const ciphertext = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  return Buffer.concat([iv, ciphertext]).toString("base64");
}

/**
 * 解密外链响应体的 base64 密文 → 明文 JSON 字符串。密文前 16 字节是 IV。
 * @throws 解密失败（填充/密钥错/输入为空）时抛错，调用方必须兜底回退 alive。
 */
export function yun139DecryptOutLink(encryptedBase64: string): string {
  const combined = Buffer.from(String(encryptedBase64 || "").replace(/\s+/g, ""), "base64");
  if (combined.length <= 16) throw new Error("外链响应密文过短或为空");
  const iv = combined.subarray(0, 16);
  const ct = combined.subarray(16);
  const decipher = createDecipheriv("aes-128-cbc", Buffer.from(YUN139_OUTLINK_KEY, "utf8"), iv);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

/**
 * 构造消费端请求头。`authValue` 是本账号的 139 `Authorization`（云桥 `session.accessToken`，
 * 通常形如 base64(`pc:<手机号>:<令牌>|<...>|<过期毫秒>`)，**不含** `Basic ` 前缀）。
 * 对齐 AList `drivers/139/util.go` 的 `sharePost` 全套头；缺头会回 9530/鉴权失败。
 */
export function yun139OutLinkHeaders(authValue: string): Record<string, string> {
  const auth = /^Basic\s+/i.test(authValue) ? authValue : `Basic ${authValue}`;
  return {
    "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json;charset=UTF-8",
    Authorization: auth,
    "X-Deviceinfo": "||9|12.27.0|firefox|140.0|12b780037221ab547c682223327dc9cd||linux unknow|1920X526|zh-CN|||",
    "hcy-cool-flag": "1",
    "CMS-DEVICE": "default",
    "x-m4c-caller": "PC",
    "X-Yun-Api-Version": "v1",
    Origin: "https://yun.139.com",
    Referer: "https://yun.139.com/",
  };
}

/**
 * 从 139 Authorization（云桥 `accessToken`）里解出账号手机号（`getOutLinkInfoV6` 的 `account`
 * 字段必须填它，owner 身份才能旁路提取码）。解析失败返回 ""。
 */
export function yun139AccountFromAccessToken(accessToken: string): string {
  try {
    const stripped = String(accessToken || "").replace(/^Basic\s+/i, "");
    const decoded = Buffer.from(stripped, "base64").toString("utf8"); // pc:<phone>:<token>|<seg>|<exp>
    const firstColon = decoded.indexOf(":");
    if (firstColon === -1) return "";
    const rest = decoded.slice(firstColon + 1);
    const secondColon = rest.indexOf(":");
    if (secondColon === -1) return "";
    return rest.slice(0, secondColon).split("|")[0];
  } catch {
    return "";
  }
}