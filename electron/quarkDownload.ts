// 夸克网盘「取下载直链」的请求形态（纯模块、零 Electron 依赖 → vitest 可直跑）。
//
// 2026-09-13 真实登录态实测（对照实验，可复现）：
//   GET  /1/clouddrive/file/download?fids=[<fid>]   → **405 Method Not Allowed**
//        body: {"status":405,"error":"Method Not Allowed",
//               "message":"Request method 'GET' not supported"}
//   POST 同上 + JSON body {"fids":[<fid>]}          → 200 + data[0].download_url ✅
//   POST 无 body / body 里 fids 传字符串            → 500 code 15000 inner error
// 也就是说夸克改成了只认 POST，而 `fids` **必须是数组**。旧实现用 GET，
// 于是"从夸克转存到任何网盘"都在第一步（取直链）就断了 —— 界面只看到"转存失败/中断"，
// 日志里连一次下载请求都没有。形态与 AList 的 quark/uc 驱动一致。
//
// 另一半在 `sessionCookies.ts` 的 `issuedCookieHeader`：这个响应会
// `Set-Cookie: __puus=…`，直链的 OSS 回调校验的就是它。

export const quarkDownloadPath = "/1/clouddrive/file/download";

/** 直链所在的 CDN 回调额外校验的 cookie 名（会话里没有这个键，只在本响应里下发）。 */
export const quarkDownloadIssuedCookies = ["__puus"];

/**
 * ⚠️⚠️ 取直链必须伪装成**夸克 PC 客户端**，否则大文件会被单文件大小限制挡回。
 *
 * 2026-09-13 实测（同一账号、同一个文件、只换 UA，可复现）：
 *   普通浏览器 UA → 400 `code 23018 "download file size limit[<fid>]"`（9.6GB、181MB、53MB 全部被拒）
 *   本 UA         → 200 + `data[0].download_url` ✅（9.6GB 文件也能拿到，直链可下载）
 * 阈值实测落在 49.9MB（过）与 53.2MB（拒）之间 —— 免费/体验账号大约 50MB 出头就触发。
 * 也就是说"夸克→任意网盘"只要源文件大于 ~50MB 就会失败，界面只看到"未返回下载链接"。
 * 官方客户端能下载大文件，靠的就是这个 UA 里的 `quark-cloud-drive/<版本>` 与
 * `Channel/pckk_other_ch` 标识（公开的批量下载工具同样靠它解锁）。
 */
export const quarkDownloadUserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.56 Chrome/100.0.4896.160 Electron/18.3.5.12 Safari/537.36 Channel/pckk_other_ch";

/** 该请求是否被夸克的大小限制挡回（换个 UA 就能过，不要直接判"平台限制"）。 */
export function quarkDownloadSizeLimited(status: number, code: unknown): boolean {
  return status === 400 && Number(code) === 23018;
}

/** 该请求的 query；`pr`/`fr`/`uc_param_str` 是夸克 PC 端的固定标识。 */
export function quarkDownloadQuery(now = Date.now()): string {
  return new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(now) }).toString();
}

export function quarkDownloadUrl(now = Date.now()): string {
  return `https://drive-pc.quark.cn${quarkDownloadPath}?${quarkDownloadQuery(now)}`;
}

/** 请求体：`fids` 必须是数组，传字符串会被判 500。 */
export function quarkDownloadBody(fileId: string): string {
  return JSON.stringify({ fids: [fileId] });
}

/**
 * 完整的请求形态（地址 + 方法 + 头 + body）。
 *
 * 单独导出是为了让单测能直接断言 **method 必须是 POST** —— 这是本次故障的核心，
 * 而它原本内联在 `browser.ts` 里（那个文件依赖 Electron，单测跑不了）。
 */
export function quarkDownloadRequest(fileId: string, now = Date.now()): { url: string; init: RequestInit } {
  return {
    url: quarkDownloadUrl(now),
    init: {
      method: "POST",
      // UA 必须在这里给定：调用方（providerRequest）只在调用方没指定时才补默认 UA。
      headers: { accept: "application/json, text/plain, */*", "content-type": "application/json", "user-agent": quarkDownloadUserAgent },
      body: quarkDownloadBody(fileId),
    },
  };
}
