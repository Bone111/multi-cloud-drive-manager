// Baidu's web file-manager API, driven directly from the main process.
//
// Why this module exists
// ----------------------
// Baidu's upload control plane (bdstoken -> /api/precreate -> /api/create) and
// its file mutations used to run as `fetch` calls with RELATIVE urls inside the
// single shared hidden BrowserWindow. Relative urls resolve against whatever
// page that window currently shows, so any concurrent task that restored a
// different provider's session moved the window out from under the in-flight
// Baidu call. Measured 2026-09-11 19:34 local: a 27 MB Baidu upload had already
// finished every part when a concurrent Aliyun restore (19:33:52) and Quark
// restore (19:34:14) navigated the shared window away; the commit then resolved
// `/api/create?a=commit` against pan.quark.cn and came back `HTTP 403` with no
// Baidu errno at all - "百度网盘上传提交失败：HTTP 403".
//
// Baidu's web API accepts plain cookie-authenticated HTTP, so none of it needs
// a renderer. This mirrors what the maintained third-party clients do
// (BaiduPCS-Go calls pan.baidu.com/api/precreate, then
// d.pcs.baidu.com/rest/2.0/pcs/superfile2, then pan.baidu.com/api/create with a
// cookie jar and no browser at all). Doing the same here makes Baidu uploads
// immune to session switching and removes the window from the upload path
// entirely.
//
// Verified against a live account on 2026-09-11: bdstoken 295 ms, precreate
// 89 ms, one 200 KB part 474 ms, commit 554 ms - the whole probe under 2 s with
// no window involved, where the window-based path had taken 57 s and failed.

import { sessionCookieHeader, sessionCookieHeaderForHost } from "./sessionCookies.js";

export type BaiduSession = { cookies?: Array<Record<string, unknown>> };
export type BaiduContext = { session: BaiduSession; accountKey: string };

export const baiduWebOrigin = "https://pan.baidu.com";

// The file-manager endpoints are called by the web client itself, so they want
// a browser UA. The dlink endpoints are different and demand the desktop client
// UA instead; see baiduFileMetasDownloadUrl in browser.ts.
export const baiduBrowserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const webAppQuery = "channel=chunlei&web=1&app_id=250528&clienttype=0";
const bdstokenQuery = encodeURIComponent(JSON.stringify(["bdstoken"]));
const webCallTimeout = 30_000;

function webHeaders(session: BaiduSession, path: string, withForm = false): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json, text/plain, */*",
    "accept-language": "zh-CN,zh;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: baiduWebOrigin,
    referer: `${baiduWebOrigin}/disk/main`,
    "user-agent": baiduBrowserUserAgent,
  };
  if (withForm) {
    headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    headers["x-requested-with"] = "XMLHttpRequest";
  }
  const cookie = sessionCookieHeaderForHost(session, "pan.baidu.com", path);
  if (cookie) headers.cookie = cookie;
  return headers;
}

function pcsHeaders(session: BaiduSession): Record<string, string> {
  const headers: Record<string, string> = { referer: `${baiduWebOrigin}/disk/main`, "user-agent": baiduBrowserUserAgent };
  const cookie = sessionCookieHeader(session, "d.pcs.baidu.com");
  if (cookie) headers.cookie = cookie;
  return headers;
}

// bdstoken is stable for the lifetime of a session and every Baidu call needs
// it, so fetching it once per file during a batch upload is pure waste. Cached
// per account and dropped when that account's session is replaced.
const bdstokenCache = new Map<string, string>();

export function forgetBaiduBdstoken(accountKey?: string): void {
  if (accountKey) bdstokenCache.delete(accountKey);
  else bdstokenCache.clear();
}

async function bdstokenFor(context: BaiduContext): Promise<string> {
  const cached = bdstokenCache.get(context.accountKey);
  if (cached) return cached;
  const response = await fetch(`${baiduWebOrigin}/api/gettemplatevariable?clienttype=0&app_id=250528&fields=${bdstokenQuery}`, {
    headers: webHeaders(context.session, "/api/gettemplatevariable"),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  const token = String(data?.bdstoken || data?.result?.bdstoken || data?.data?.bdstoken || "");
  if (!token) throw new Error(`百度网盘未返回 bdstoken（HTTP ${response.status}）`);
  bdstokenCache.set(context.accountKey, token);
  return token;
}

/**
 * Login probe. `errno: -6` means the saved cookies are no longer signed in.
 *
 * 同一个接口也是百度唯一的容量来源：`total` / `used`（字节）。⚠️ `free` 不是"剩余"，
 * 实测它恒等于 `total`（是配额语义），所以已用容量只能读 `used`，不能拿 `total - free` 算。
 */
export async function baiduQuota(session: BaiduSession): Promise<{ status: number; errno?: number; errmsg?: string; total?: number; used?: number }> {
  const response = await fetch(`${baiduWebOrigin}/api/quota`, { headers: webHeaders(session, "/api/quota"), signal: AbortSignal.timeout(webCallTimeout) });
  const data = await response.json().catch(() => ({}));
  return {
    status: response.status,
    errno: data?.errno,
    errmsg: data?.errmsg || data?.message,
    total: typeof data?.total === "number" ? data.total : undefined,
    used: typeof data?.used === "number" ? data.used : undefined,
  };
}

/**
 * 账号资料，其中 `vip_type` 就是会员等级。
 *
 * 和 `/api/quota` 同一个 `xpan/nas` 网关，Cookie 认证就够，不需要 bdstoken。
 * 实测返回 `{errno, errmsg, baidu_name, netdisk_name, avatar_url, uk, vip_type}`，
 * `vip_type` 0=普通 / 1=会员 / 2=超级会员（枚举收在 `providerMembership.ts`）。
 *
 * 会员等级是"顺带显示"的信息：这里**不抛异常**，把 HTTP 状态与 errno 如实带出去，
 * 让调用方自己决定"读不到就不显示等级"，而不是连容量一起失败。
 */
export async function baiduUinfo(session: BaiduSession): Promise<{ status: number; errno?: number; errmsg?: string; profile?: Record<string, unknown> }> {
  const response = await fetch(`${baiduWebOrigin}/rest/2.0/xpan/nas?method=uinfo`, {
    headers: webHeaders(session, "/rest/2.0/xpan/nas"),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return {
    status: response.status,
    errno: data?.errno,
    errmsg: data?.errmsg || data?.message,
    profile: data && typeof data === "object" ? (data as Record<string, unknown>) : undefined,
  };
}

/** Throws a user-facing error when the saved cookies are no longer signed in. */
export async function baiduRequireLogin(session: BaiduSession): Promise<void> {
  const result = await baiduQuota(session);
  if (result.errno === -6) throw new Error("百度网盘尚未完成登录，请扫码窗口确认登录成功后再点击采集");
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(result.errmsg || "百度网盘登录状态验证失败");
}

export type BaiduPrecreateResult = {
  status: number;
  errno?: number;
  errmsg?: string;
  uploadId: string;
  /** 2 means the drive already had the content and the bytes can be skipped. */
  returnType?: number;
  bdstoken: string;
};

// 一个分片最多试几次（5xx / 网络抖动）。大文件重传很贵，值得多试一次。
export const uploadPartAttempts = 3;

export async function baiduPrecreate(context: BaiduContext, input: { path: string; size: number; blockList: string[] }): Promise<BaiduPrecreateResult> {
  const bdstoken = await bdstokenFor(context);
  const response = await fetch(`${baiduWebOrigin}/api/precreate?${webAppQuery}&bdstoken=${encodeURIComponent(bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/precreate", true),
    body: new URLSearchParams({ path: input.path, size: String(input.size), isdir: "0", autoinit: "1", rtype: "3", block_list: JSON.stringify(input.blockList) }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message, uploadId: String(data?.uploadid || ""), returnType: data?.return_type, bdstoken };
}

export async function baiduCommit(context: BaiduContext, input: { path: string; size: number; uploadId: string; blockList: string[]; bdstoken: string }): Promise<{ status: number; errno?: number; errmsg?: string }> {
  const response = await fetch(`${baiduWebOrigin}/api/create?a=commit&${webAppQuery}&bdstoken=${encodeURIComponent(input.bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/create", true),
    body: new URLSearchParams({ path: input.path, size: String(input.size), isdir: "0", uploadid: input.uploadId, rtype: "3", block_list: JSON.stringify(input.blockList) }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message };
}

/**
 * One part of the file body. The drive answers `{md5, request_id}` on success -
 * note there is no `errno` field at all, so only a non-2xx status or a present
 * `errno` counts as a failure.
 *
 * The multipart body is assembled by hand instead of with `FormData` so the
 * bytes can be counted as they leave. `FormData` hides the request body from
 * the caller, so a part produced exactly one progress event when it started and
 * one when it finished: measured 2026-09-12, a throttled account spent 20.7 s on
 * a single 10 MB part and the task bar sat frozen at 39% for all of it, which
 * reads as "stuck". Counting slices fixes that at the source.
 *
 * `content-length` is set explicitly because a stream body would otherwise go
 * out chunked; verified against a local server that undici sends the declared
 * length verbatim and that the assembled body arrives byte-for-byte.
 */
export async function baiduUploadPart(session: BaiduSession, input: { path: string; uploadId: string; partSeq: number; bytes: Uint8Array<ArrayBuffer>; fileName: string; mimeType: string; onProgress?: (sentFileBytes: number) => void }): Promise<void> {
  const boundary = `----cloudbridge${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const safeName = input.fileName.replace(/["\r\n]/g, "_");
  const head = Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${safeName}"\r\ncontent-type: ${input.mimeType}\r\n\r\n`, "utf8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const contentLength = head.length + input.bytes.byteLength + tail.length;

  // 256 KB slices: small enough that progress lands several times a second even
  // at Baidu's throttled ~0.5 MB/s, large enough not to flood the stream.
  const sliceSize = 256 * 1024;
  const segments: Uint8Array[] = [head];
  for (let offset = 0; offset < input.bytes.byteLength; offset += sliceSize) {
    segments.push(input.bytes.subarray(offset, Math.min(input.bytes.byteLength, offset + sliceSize)));
  }
  segments.push(tail);

  // 每次重试都要一条全新的流：ReadableStream 只能消费一次。
  const buildPartBody = (): ReadableStream<Uint8Array> => {
    let cursor = 0;
    let sentFileBytes = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cursor >= segments.length) {
          controller.close();
          return;
        }
        const isFileSlice = cursor > 0 && cursor < segments.length - 1;
        const segment = segments[cursor];
        controller.enqueue(segment);
        if (isFileSlice) {
          sentFileBytes += segment.byteLength;
          input.onProgress?.(sentFileBytes);
        }
        cursor += 1;
      },
    });
  };

  const query = new URLSearchParams({ method: "upload", app_id: "250528", path: input.path, uploadid: input.uploadId, partseq: String(input.partSeq) });

  // 百度偶发给 5xx（实测 18.2MB 的 flutter_windows.dll 挂在第 1 个分片 HTTP 500，
  // 同批次 10.9MB / 8.5MB / 5.9MB 都正常）。一次 5xx 就废掉整个大文件太亏，
  // 所以对 5xx 和网络抖动做有限次重试；4xx 是请求本身的问题，重试没有意义。
  for (let attempt = 1; ; attempt += 1) {
    try {
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { ...pcsHeaders(session), "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(contentLength) },
        body: buildPartBody(),
        duplex: "half",
        signal: AbortSignal.timeout(120_000),
      };
      const response = await fetch(`https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?${query}`, init);
      const data = await response.json().catch(() => ({}));
      if (response.ok && !data?.errno) return;
      const retryable = response.status >= 500;
      if (!retryable || attempt >= uploadPartAttempts) {
        throw new Error(`百度网盘第 ${input.partSeq + 1} 个分片上传失败：${data?.errmsg || `HTTP ${response.status}`}`);
      }
    } catch (error) {
      // 只有 5xx 会走到这里（4xx 在上面就抛了）；超时/断网也落在这里，一并重试。
      if (attempt >= uploadPartAttempts) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
  }
}

export type BaiduMutationResult = {
  status: number;
  errno?: number;
  errmsg?: string;
  code?: number | string;
  success?: boolean;
  taskIdPresent?: boolean;
  bdstokenPresent?: boolean;
  responseKeys?: string[];
};

export async function baiduMkdir(context: BaiduContext, path: string): Promise<BaiduMutationResult> {
  const bdstoken = await bdstokenFor(context);
  const response = await fetch(`${baiduWebOrigin}/api/create?a=commit&clienttype=0&web=1&app_id=250528&bdstoken=${encodeURIComponent(bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/create", true),
    body: new URLSearchParams({ path, isdir: "1", block_list: "[]" }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message, code: data?.code, success: response.ok && data?.errno === 0, taskIdPresent: Boolean(data?.taskid), bdstokenPresent: Boolean(bdstoken), responseKeys: Object.keys(data || {}).slice(0, 20) };
}

/** The drive can answer a delete asynchronously; poll the task once like the web client. */
export async function baiduDelete(context: BaiduContext, paths: string[]): Promise<BaiduMutationResult> {
  const bdstoken = await bdstokenFor(context);
  const response = await fetch(`${baiduWebOrigin}/api/filemanager?opera=delete&async=1&onn=0&bdstoken=${encodeURIComponent(bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/filemanager", true),
    body: new URLSearchParams({ async: "1", filelist: JSON.stringify(paths), logid: String(Date.now()) }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  let task = data;
  if (response.ok && data?.errno === 0 && data?.taskid) {
    const taskResponse = await fetch(`${baiduWebOrigin}/api/taskquery?taskid=${encodeURIComponent(data.taskid)}&bdstoken=${encodeURIComponent(bdstoken)}`, { headers: webHeaders(context.session, "/api/taskquery"), signal: AbortSignal.timeout(webCallTimeout) });
    task = await taskResponse.json().catch(() => data);
  }
  return { status: response.status, errno: task?.errno ?? data?.errno, errmsg: task?.errmsg || task?.errorMsg || data?.errmsg || data?.message, code: task?.code ?? data?.code, success: response.ok && (task?.errno ?? data?.errno) === 0 && task?.status !== "failed" && !task?.task_errno, taskIdPresent: Boolean(data?.taskid), bdstokenPresent: Boolean(bdstoken), responseKeys: Object.keys(task || {}).slice(0, 20) };
}

/**
 * Clipboard paste. The web endpoint takes `{path, dest, newname}`; the PCS
 * `{from, to}` payload is a different API and a browser session has no PCS
 * access token, so it must not be substituted here.
 */
export async function baiduCopy(context: BaiduContext, input: { paths: string[]; dest: string; newNames?: string[] }): Promise<BaiduMutationResult> {
  const bdstoken = await bdstokenFor(context);
  const copyList = JSON.stringify(input.paths.map((sourcePath, index) => ({
    path: sourcePath,
    dest: input.dest,
    newname: input.newNames?.[index] || sourcePath.slice(sourcePath.lastIndexOf("/") + 1),
  })));
  const response = await fetch(`${baiduWebOrigin}/api/filemanager?async=2&onnest=fail&opera=copy&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0&app_id=250528&web=1&dp-logid=${Date.now()}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/filemanager", true),
    body: new URLSearchParams({ filelist: copyList }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  let task = data;
  if (response.ok && data?.errno === 0 && data?.taskid) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const taskResponse = await fetch(`${baiduWebOrigin}/api/taskquery?taskid=${encodeURIComponent(data.taskid)}&bdstoken=${encodeURIComponent(bdstoken)}`, { headers: webHeaders(context.session, "/api/taskquery"), signal: AbortSignal.timeout(webCallTimeout) });
      task = await taskResponse.json().catch(() => ({}));
      if (task?.errno !== 0 || task?.status === "success" || task?.status === "failed" || task?.task_errno) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const errorDetail = (task?.errno ?? data?.errno) ? JSON.stringify({ errno: task?.errno ?? data?.errno, info: task?.info ?? data?.info, message: task?.message ?? data?.message }) : undefined;
  return { status: response.status, errno: task?.errno ?? data?.errno, errmsg: task?.errmsg || task?.errorMsg || task?.info || data?.errmsg || data?.info || data?.message || errorDetail, code: task?.code ?? data?.code, success: response.ok && (task?.errno ?? data?.errno) === 0 && task?.status !== "failed" && !task?.task_errno, taskIdPresent: Boolean(data?.taskid), bdstokenPresent: Boolean(bdstoken), responseKeys: Object.keys(task || {}).slice(0, 20) };
}

/**
 * 「我的分享」列表的请求地址。
 *
 * ⚠️ `is_batch=1` **一个字都不能省**。2026-09-12 用真实登录态做对照实验（同一个账号、
 * 同一条分享，只改查询参数，结果可复现）：
 *
 *   现有实现 start=0&num=100&order=time&desc=1        → passwd: ""
 *   只加 is_batch=1                                   → passwd: "447y"   ← 真提取码
 *   官方「分享记录」页原样 (page=1&order=ctime&...)     → passwd: "447y"
 *   只加 page=1 / 只改 order=ctime / is_batch=0        → 全是 ""
 *
 * 也就是说 `start`/`page`/`order` 怎么换都不影响，**决定服务端回不回提取码的只有
 * `is_batch=1`**。少了它，`/share/record` 的 `passwd` 恒为空串，界面就永远显示
 * "无提取码"—— 曾经据此误判成"百度不给提取码、没有免费补码路径"，其实是我们请求
 * 形态和官方页面不一致。
 */
export function baiduShareRecordUrl(bdstoken: string): string {
  return `${baiduWebOrigin}/share/record?${webAppQuery}&num=100&page=1&order=ctime&desc=1&is_batch=1&bdstoken=${encodeURIComponent(bdstoken)}`;
}

export async function baiduShareList(context: BaiduContext): Promise<{ status: number; errno?: number; errmsg?: string; records: any[]; responseKeys?: string[] }> {
  const bdstoken = await bdstokenFor(context);
  const response = await fetch(baiduShareRecordUrl(bdstoken), {
    headers: webHeaders(context.session, "/share/record"),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message, records: data?.list || data?.items || data?.records || data?.data?.list || [], responseKeys: Object.keys(data || {}) };
}

/** 单次 `/api/list` 拉取（owner 侧列出真实目录）。分页由 `baiduListDirCount` 处理。 */
async function baiduListPage(session: BaiduSession, dir: string, page: number): Promise<{ status: number; errno?: number; errmsg?: string; items: any[] }> {
  const q = new URLSearchParams({
    dir: dir || "/", num: "100", order: "name", desc: "0", showempty: "0", web: "1",
    page: String(page), recursion: "0", method: "", channel: "chunlei", app_id: "250528",
    device: "pc", clienttype: "0", needmedia: "1",
  });
  const response = await fetch(`${baiduWebOrigin}/api/list?${q}`, { headers: webHeaders(session, "/api/list"), signal: AbortSignal.timeout(webCallTimeout) });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message, items: Array.isArray(data?.list) ? data.list : [] };
}

export type BaiduListDirCount = { ok: boolean; errno?: number; errmsg?: string; count: number };

/**
 * owner 侧真实目录的子项数（按 `page` 翻页累加，每页上限约 100）。
 * 任何一次返回 errno != 0（含 errno -6 登录失效）都视为失败 → `ok:false`（调用方应归 unknown/alive，绝不误判）。
 */
export async function baiduListDirCount(session: BaiduSession, dir: string, maxPages = 10): Promise<BaiduListDirCount> {
  let count = 0;
  for (let page = 1; page <= maxPages; page += 1) {
    const pageResult = await baiduListPage(session, dir, page);
    if (pageResult.errno) return { ok: false, errno: pageResult.errno, errmsg: pageResult.errmsg, count };
    count += pageResult.items.length;
    if (pageResult.items.length === 0 || pageResult.items.length < 100) break;
  }
  return { ok: true, count };
}

/** 百度被分享对象在 owner 侧的实际形态（供 degraded 差集用）。 */
export type BaiduSharedRootOwner =
  | { kind: "folder"; ownerCount: number }
  | { kind: "file" }
  | { kind: "notfound" };

/**
 * 把分享记录里的 `typicalPath`（owner 侧被分享对象路径）解析成 owner 侧内容：
 * - 单文件分享 → `{ kind: "file" }`（目录差集不适用，应回 alive）；
 * - 目录分享 → `{ kind: "folder", ownerCount }`（翻页累加真实子项数 = 差集的 ownerCount）；
 * - owner 侧取不到（父目录查不到同名条目 / 接口异常 / 会话失效）→ `{ kind: "notfound" }`。
 */
export async function baiduResolveSharedRootOwner(session: BaiduSession, typicalPath: string): Promise<BaiduSharedRootOwner> {
  const path = (typicalPath ?? "").trim().replace(/\/+$/, "") || "/";
  if (path === "/") {
    const rootList = await baiduListDirCount(session, "/");
    return rootList.ok ? { kind: "folder", ownerCount: rootList.count } : { kind: "notfound" };
  }
  const idx = path.lastIndexOf("/");
  const parent = idx <= 0 ? "/" : path.slice(0, idx);
  const name = path.slice(idx + 1);
  // 先确证被分享对象是不是目录：列出父目录首屏，找同名条目看 isdir。
  const parentPage = await baiduListPage(session, parent, 1);
  if (parentPage.errno) return { kind: "notfound" };
  const entry = parentPage.items.find((item) => item?.server_filename === name);
  if (!entry) return { kind: "notfound" };
  if (entry.isdir !== 1) return { kind: "file" };
  const folderList = await baiduListDirCount(session, path);
  return folderList.ok ? { kind: "folder", ownerCount: folderList.count } : { kind: "notfound" };
}

export async function baiduShareCreate(context: BaiduContext, input: { fileId: string; expireDays: number; password?: string }): Promise<{ status: number; errno?: number; errmsg?: string; link?: string; shorturl?: string; shareid?: string | number; share_pwd?: string }> {
  const bdstoken = await bdstokenFor(context);
  const body = new URLSearchParams({
    fid_list: JSON.stringify([input.fileId]),
    schannel: "4",
    channel_list: "[]",
    period: String(input.expireDays > 0 ? input.expireDays : 0),
    pwd: input.password || "",
  });
  const response = await fetch(`${baiduWebOrigin}/share/pset?${webAppQuery}&bdstoken=${encodeURIComponent(bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/share/pset", true),
    body: body.toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message, link: data?.link || data?.share_url || data?.shareUrl, shorturl: data?.shorturl, shareid: data?.shareid, share_pwd: data?.share_pwd || data?.pwd };
}

export async function baiduShareCancel(context: BaiduContext, shareId: string): Promise<{ status: number; errno?: number; errmsg?: string }> {
  const bdstoken = await bdstokenFor(context);
  const response = await fetch(`${baiduWebOrigin}/share/cancel?${webAppQuery}&bdstoken=${encodeURIComponent(bdstoken)}`, {
    method: "POST",
    headers: webHeaders(context.session, "/share/cancel", true),
    body: new URLSearchParams({ shareid_list: JSON.stringify([shareId]) }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.message };
}

export type BaiduWebDownloadResult = { status: number; errno?: number; errmsg?: string; code?: number | string; responseKeys?: string[]; url?: string; bdstokenPresent?: boolean };

/**
 * Fallback dlink strategy: sign1/sign3 are handed out by the drive's own pages,
 * so the page HTML has to be read to obtain them, then `sign1` is obfuscated
 * with a small RC4 keystream keyed by `sign3` before being sent to
 * `/api/download`. Ported verbatim from the in-window version; only the
 * transport changed.
 */
export async function baiduWebDownloadUrl(context: BaiduContext, fileId: string): Promise<BaiduWebDownloadResult> {
  const fields = encodeURIComponent(JSON.stringify(["bdstoken", "sign1", "sign3", "timestamp"]));
  const tokenResponse = await fetch(`${baiduWebOrigin}/api/gettemplatevariable?clienttype=0&app_id=250528&fields=${fields}`, { headers: webHeaders(context.session, "/api/gettemplatevariable"), signal: AbortSignal.timeout(webCallTimeout) });
  const tokenData = await tokenResponse.json().catch(() => ({}));
  const template = tokenData?.result || tokenData?.data || tokenData;
  const bdstoken = String(tokenData?.bdstoken || template?.bdstoken || "");
  let sign1 = String(tokenData?.sign1 || template?.sign1 || "");
  let sign3 = String(tokenData?.sign3 || template?.sign3 || "");
  let timestamp = String(tokenData?.timestamp || template?.timestamp || "");
  const pages = ["https://pan.baidu.com/disk/main", "https://pan.baidu.com/disk/home", "https://pan.baidu.com/"];
  let lastStatus = tokenResponse.status;
  const pageDiagnostics: string[] = [];
  for (const pageUrl of pages) {
    const cookie = sessionCookieHeaderForHost(context.session, "pan.baidu.com", new URL(pageUrl).pathname);
    const response = await fetch(pageUrl, {
      headers: { accept: "text/html,application/xhtml+xml", "user-agent": baiduBrowserUserAgent, ...(cookie ? { cookie } : {}) },
      signal: AbortSignal.timeout(webCallTimeout),
    });
    lastStatus = response.status;
    const html = await response.text();
    // Depending on the active web bundle the bootstrap JSON may be embedded as
    // either plain JSON or an HTML-escaped JSON string.
    const normalized = html.replace(/\\"/g, '"');
    const pick = (pattern: RegExp) => normalized.match(pattern)?.[1] || "";
    sign1 ||= pick(/"sign1"\s*:\s*"([^"]+)"/);
    sign3 ||= pick(/"sign3"\s*:\s*"([^"]+)"/);
    timestamp ||= pick(/"timestamp"\s*:\s*(\d+)/);
    pageDiagnostics.push(`${new URL(pageUrl).pathname}_${response.status}_${html.length}_${html.includes("sign1") ? 1 : 0}`);
    if (sign1 && sign3 && timestamp) break;
  }
  if (!sign1 || !sign3 || !timestamp) {
    return { status: lastStatus, errno: -1, errmsg: "百度首页未返回下载签名", responseKeys: ["signature_missing", `template_errno_${String(tokenData?.errno ?? "unknown")}`, `template_keys_${Object.keys(template || {}).slice(0, 12).join("_")}`, ...pageDiagnostics], bdstokenPresent: Boolean(bdstoken) };
  }
  const state = Array.from({ length: 256 }, (_unused, index) => index);
  let j = 0;
  for (let index = 0; index < 256; index += 1) {
    j = (j + state[index] + sign3.charCodeAt(index % sign3.length)) & 255;
    [state[index], state[j]] = [state[j], state[index]];
  }
  let i = 0;
  j = 0;
  const encrypted = Array.from(sign1, (character) => {
    i = (i + 1) & 255;
    j = (j + state[i]) & 255;
    [state[i], state[j]] = [state[j], state[i]];
    return character.charCodeAt(0) ^ state[(state[i] + state[j]) & 255];
  });
  const sign = Buffer.from(Uint8Array.from(encrypted)).toString("base64");
  const query = new URLSearchParams({ channel: "chunlei", web: "1", app_id: "250528", clienttype: "0" });
  if (bdstoken) query.set("bdstoken", bdstoken);
  const response = await fetch(`${baiduWebOrigin}/api/download?${query}`, {
    method: "POST",
    headers: webHeaders(context.session, "/api/download", true),
    body: new URLSearchParams({ sign, timestamp, fidlist: JSON.stringify([fileId]) }).toString(),
    signal: AbortSignal.timeout(webCallTimeout),
  });
  const data = await response.json().catch(() => ({}));
  const first = Array.isArray(data?.dlink) ? data.dlink[0] : data?.dlink;
  return { status: response.status, errno: data?.errno, errmsg: data?.errmsg || data?.error_msg || data?.message || data?.info, code: data?.code, responseKeys: Object.keys(data || {}).slice(0, 20), url: first?.dlink || first?.url || first, bdstokenPresent: Boolean(bdstoken) };
}
