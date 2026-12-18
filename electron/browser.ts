import { app, BrowserWindow, type PwSession } from "./pwWindow.js";
import { chromium, type Browser } from "playwright-core";
import QRCode from "qrcode";
import { appendFileSync, closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { AccountMembership, AccountStorage, ProviderId, RemoteItem, ShareRecord } from "./types.js";
import { normalizeProviderStorage } from "./providerQuota.js";
import { normalizeProviderMembership } from "./providerMembership.js";
import { providers } from "./providers/index.js";
import { expandLocalUploadPaths, uploadDirectoryPlan, type LocalUploadEntry } from "./localUploadPaths.js";
import { uploadFilePercent } from "./uploadProgress.js";
import { assertShareDaysSupported, assertYun139ShareDaysSupported, quarkShareParams } from "./shareParams.js";
import {
  shareRecordDate, shareRecordExpiry, shareRecordFileName, shareRecordPassword, shareRecordViewCount, type ShareExpiry,
} from "./shareRecordFields.js";
import { cookieHeader, issuedCookieHeader, resolveHttpOnly, sessionCookieHeader, sessionCookieHeaderForHost, type CookieJar } from "./sessionCookies.js";
import { quarkDownloadIssuedCookies, quarkDownloadRequest, quarkDownloadSizeLimited } from "./quarkDownload.js";
import { sourceDownloadFailureMessage, sourceDownloadMissingUrlMessage, sourceDownloadNeedsSessionCookie, sourceDownloadReferer, sourceDownloadUrlFrom, sourceDownloadUserAgents } from "./sourceDownload.js";
import { sessionBelongsToAccountKey, sessionBelongsToProvider } from "./sessionOwnership.js";
import { ALIYUN_DEVICE_STORAGE_KEY, ensureAliyunDeviceId, parseAliyunDeviceId } from "./aliyunDevice.js";
import { baiduBrowserUserAgent, baiduCommit, baiduCopy, baiduDelete, baiduMkdir, baiduPrecreate, baiduQuota, baiduRequireLogin, baiduShareCancel, baiduShareCreate, baiduShareList, baiduUinfo, baiduUploadPart, baiduWebDownloadUrl, forgetBaiduBdstoken, type BaiduContext, type BaiduMutationResult } from "./baiduWeb.js";
import { extractYun139Credential, forgetYun139Caches, looksLikeYun139Authorization, parseYun139Authorization, yun139CancelShare, yun139Copy, yun139CreateShare, yun139DownloadUrl, yun139ExchangeTokenFromSeeds, yun139List, yun139ListShares, yun139Mkdir, yun139Move, yun139NormalizeParentId, yun139Probe, yun139QuotaDetail, yun139Rename, yun139ResolveFolderId, yun139RootFolderId, yun139Trash, yun139UploadFile, type Yun139Context, type Yun139Item } from "./yun139Web.js";

type StoredSession = {
  providerId: ProviderId;
  cookies?: Array<Record<string, unknown>>;
  localStorage?: Record<string, string>;
  accessToken?: string;
  refreshToken?: string;
  driveId?: string;
  defaultDriveId?: string;
  backupDriveId?: string;
  resourceDriveId?: string;
  userName?: string;
  accountName?: string;
  /** 移动云盘专用：新个人云由路由策略下发接入域名，缓存下来省掉每次一往返。 */
  personalCloudHost?: string;
};

export type LoginStartResult = { mode: "browser" | "qrcode"; qrDataUrl?: string; expiresAt?: number };

type OfficialLoginState = {
  providerId: "aliyun" | "quark";
  jar: CookieJar;
  qrToken?: string;
  requestId?: string;
  aliyunPollData?: Record<string, string>;
  createdAt: number;
};

export type CapturedProviderSession = StoredSession;
export type LoginStatus = { providerId: ProviderId; state: "waiting" | "success" | "error"; message: string };

let browser: Browser | null = null;
let loginWindow: BrowserWindow | null = null;
let loginProvider: ProviderId | null = null;
let restoredSessionKey: string | null = null;
let activeSession: StoredSession | null = null;
let officialLogin: OfficialLoginState | null = null;
let autoCaptureRunning = false;
let captureGeneration = 0;
const folderIds = new Map<string, string>();
const aliyunDriveIds = new Map<string, string>();

// 中国移动云盘（yun139）的登录态是 `Authorization` 头，不依赖 Cookie，也不需要任何
// 登录窗口：用户在自己浏览器里登录 yun.139.com 后，把授权凭据粘贴进来即可
// （见 importYun139Credential / extractYun139Credential）。这里不保留任何登录窗口状态。

// 直链下载要用的 UA 候选与 referer 已统一收进纯模块 sourceDownload.ts
// （`sourceDownloadUserAgents` / `sourceDownloadReferer`）—— 这两项**一家一条**，
// 百度只认客户端 UA（浏览器 UA → error_code 31326），夸克只认 PC 客户端 UA
// （浏览器 UA 对大文件回 400 `23018 download file size limit`）。
// pan.baidu.com 的页面级 UA 由 baiduWeb.ts 的 `baiduBrowserUserAgent` 提供。

function clearAliyunDriveCache(accountKey?: string): void {
  if (accountKey) {
    aliyunDriveIds.delete(accountKey);
    return;
  }
  aliyunDriveIds.clear();
}

// ---------------------------------------------------------------------------
// 中国移动云盘（yun139）
//
// 与另外三家的根本区别：**登录态不在 Cookie 里，而在 `Authorization` 头里**，
// 形如 `Basic base64("pc:<手机号>:<令牌>|<..>|<过期毫秒>")`。所以它的所有读写都
// 是主进程直连（和百度同一套路数），**不需要任何登录窗口**。
//
// 登录方式：用户在自己浏览器登录 yun.139.com 后，把授权凭据粘贴进来
// （importYun139Credential）。**不用扫码、也不用短信**——139 官方对账号密码登录
// 强制下发安全验证码短信，而发码接口又挂着阿里云滑块，这两条路在服务端就不通。
// 凭据可以长期用：`yun139RefreshToken` 会在剩余不足 15 天时自动续期。
// 接口协议对齐 AList/OpenList 的 drivers/139，细节见 yun139Web.ts。
// ---------------------------------------------------------------------------

function yun139ContextFrom(session: StoredSession, accountKey: string): Yun139Context {
  return { session, accountKey };
}

/** 账号名只是展示用，解不出来也不能因此否掉一次已经成功的登录。 */
function yun139AccountName(authorization: string): string {
  try {
    return `移动云盘 ${parseYun139Authorization(authorization).account}`;
  } catch {
    return "中国移动云盘账号";
  }
}

/** 手机号脱敏，打日志用；非法输入原样返回。 */
function msisdnSlice(value: string): string {
  if (/^1\d{10}$/.test(value)) return value.slice(0, 3) + "****" + value.slice(7);
  return value || "(none)";
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "?";
  }
}

/**
 * 用粘贴进来的授权凭据登录中国移动云盘。
 *
 * 这是移动云盘**唯一**的登录入口。选择凭据而不是账号密码，不是偷懒：139 官方隐私政策
 * 明写"用户使用账号和密码登录移动云盘时，系统将向注册手机号发送一条安全验证码短信，
 * 用户需正确输入该验证码后才能成功登录"，而发码接口又要求先过阿里云拼图滑块
 * （HTTP 200 + `code:200059554 Please Obtain a Slider Puzzle Verification Code First`）。
 * 也就是说"后台全自动登录"在服务端就被堵死了；相比之下 `Authorization` 是官方网页自己
 * 每个请求都在用的凭据，拿它直连**绕开了登录环节本身**，才真正稳定。
 *
 * 校验必须真打一次接口：用户手上那张令牌常常已经过期（过期毫秒就写在令牌第 4 段），
 * 格式合法但服务端会回鉴权失败。这一步顺带把每账号不同的个人云接入域名缓存进会话。
 */
export async function importYun139Credential(raw: string): Promise<StoredSession> {
  let credential: ReturnType<typeof extractYun139Credential>;
  try {
    credential = extractYun139Credential(raw);
  } catch (error) {
    // 只记长度，**绝不记原文**——那是完整的账号凭据。
    loginLog("yun139_credential_parse_failed", { rawLength: String(raw ?? "").length, message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  const accountName = yun139AccountName(credential.authorization);
  const session: StoredSession = {
    providerId: "yun139",
    cookies: [],
    localStorage: {},
    accessToken: credential.authorization,
    userName: accountName,
    accountName,
  };
  let items: Yun139Item[];
  try {
    items = await yun139Probe(yun139ContextFrom(session, "yun139-login"));
  } catch (error) {
    // 失败必须留痕：用户说"粘贴了还是连不上"时，日志里只有这一行能区分是凭据过期、
    // 账号被风控还是网络问题。手机号只记脱敏值。
    loginLog("yun139_credential_import_failed", { account: msisdnSlice(credential.account), message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  loginLog("yun139_credential_imported", {
    account: msisdnSlice(credential.account),
    expiresAt: credential.expiresAt ?? null,
    rootItemCount: items.length,
    hostPresent: Boolean(session.personalCloudHost),
  });
  // 与 captureProviderSession 同理：采集阶段只按 providerId 登记，账号键留给后面的 restore。
  forgetActiveSession();
  activateSession("yun139", "yun139", session);
  return session;
}

async function listYun139Files(session: StoredSession, parentId: string, accountKey: string, providerParentId?: string): Promise<RemoteItem[]> {
  // `isRootPath` 决定渲染层看到的 providerMeta.path 长什么样。它和 folderId 必须用**同一套**
  // 根判定，否则渲染层发 "0"（夸克约定的根标记）时，路径会被拼成 "0/名字" 而不是 "/名字"。
  const isRootPath = yun139NormalizeParentId(parentId) === yun139RootFolderId;
  // 渲染层对非阿里网盘发的是夸克约定的根标记 "0"，移动云盘只认 "/" —— 归一化必须走
  // yun139ResolveFolderId（纯模块 + 单测），否则 "0" 会被当成真目录 id 发出去、服务端
  // 回 500，表现是「移动云盘的文件列表打不开」（2026-09-15 实测）。
  const folderId = yun139ResolveFolderId(parentId, providerParentId, folderIds.get(`${accountKey}:${parentId}`));
  const items: Yun139Item[] = await yun139List(yun139ContextFrom(session, accountKey), folderId);
  return items.map((item) => {
    const path = isRootPath ? `/${item.name}` : `${parentId}/${item.name}`;
    if (item.type === "folder") folderIds.set(`${accountKey}:${path}`, item.fileId);
    return {
      id: item.fileId,
      accountId: accountKey,
      parentId,
      name: item.name,
      type: item.type,
      size: item.size,
      modifiedAt: item.updatedAt,
      providerMeta: { path, fileId: item.fileId },
    };
  });
}

function yun139ParentFolderId(parentId?: string): string {
  // 渲染层对非阿里网盘发的是根标记 "0"（夸克约定），移动云盘只认 "/"；
  // 原样透传会让 /file/create 报「请求参数不合法(00010002)」。收敛逻辑在纯模块里，
  // 有单测盯着（tests/yun139Web.test.ts）。
  return yun139NormalizeParentId(parentId);
}

async function uploadYun139File(file: LocalUploadFile, input: ProviderUploadInput, context: Yun139Context, reportProgress: UploadProgressCallback): Promise<void> {
  await yun139UploadFile(context, { filePath: file.path, fileName: file.name, size: file.size, parentFileId: yun139ParentFolderId(input.parentId) }, (event) => {
    // 分阶段上报：移动云盘先算整文件 SHA256 再传分片，两段都可能长达数十秒，混在
    // 一个"上传中"里会让进度条看起来不动（项目里踩过 FormData 只报两次事件的坑）。
    if (event.phase === "hashing") {
      reportProgress({ phase: "hashing", uploadedBytes: event.processedBytes, totalBytes: event.totalBytes });
      return;
    }
    reportProgress({ phase: "uploading", uploadedBytes: event.processedBytes, totalBytes: event.totalBytes, partIndex: event.partIndex, partCount: event.partCount });
  });
}

async function mutateYun139File(operation: ProviderFileOperation, input: ProviderFileMutationInput, session: StoredSession, accountKey: string): Promise<void> {
  const context = yun139ContextFrom(session, accountKey);
  const fileIds = (input.fileIds?.length ? input.fileIds : [input.fileId]).map((value) => String(value || "")).filter(Boolean);
  if (operation === "mkdir") {
    const name = input.path.slice(input.path.lastIndexOf("/") + 1);
    if (!name) throw new Error("中国移动云盘新建文件夹失败：目录名为空");
    await yun139Mkdir(context, yun139ParentFolderId(input.parentFileId), name);
    loginLog("file_mutation", { providerId: "yun139", operation, parentIdPresent: Boolean(input.parentFileId), nameLength: name.length });
    return;
  }
  if (!fileIds.length) throw new Error(`中国移动云盘${operation === "rename" ? "重命名" : operation === "copy" ? "复制" : "删除"}失败：缺少云盘文件 ID，请刷新文件列表后重试`);
  if (operation === "delete") {
    await yun139Trash(context, fileIds);
  } else if (operation === "rename") {
    const name = input.newName || (input.newPath || "").slice((input.newPath || "").lastIndexOf("/") + 1);
    if (!name) throw new Error("中国移动云盘重命名失败：新名称为空");
    // 移动的 rename 接口一次只认一个文件，界面的批量重命名在这里拆成逐个执行。
    for (const fileId of fileIds) await yun139Rename(context, fileId, name);
  } else {
    await yun139Copy(context, fileIds, yun139ParentFolderId(input.parentFileId));
  }
  loginLog("file_mutation", { providerId: "yun139", operation, fileCount: fileIds.length });
}

function addSetCookies(jar: CookieJar, response: Response): void {
  const values = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : (response.headers.get("set-cookie") || "").split(/,(?=\s*[^;,=]+=[^;,]+)/);
  for (const value of values) {
    const pair = value.split(";", 1)[0];
    const separator = pair.indexOf("=");
    if (separator > 0) jar[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
  }
}

function safeLoginError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || "未知错误");
  return message
    .replace(/(access[_-]?token|refresh[_-]?token|service[_-]?ticket|cookie)\s*[:=]\s*[^\s,;]+/gi, "$1=[已隐藏]")
    .replace(/([?&](?:token|st|request_id|refresh_token|access_token|ck|bizExt)=)[^&\s]+/gi, "$1[已隐藏]");
}

/**
 * 「登录设备数已满」—— 四家网盘共有的一种**账号状态**，不是网络 / 登录态问题。
 *
 * 阿里在命中时会把网页顶到 `/drive/exceed`（SPA 从此**一个业务请求都不发**，令牌注入却
 * 完全成功，所以"看注入结果"永远看不出来），页面原文（2026-09-14 在容器里抓到的原文，
 * 别凭印象改写）：
 *   「登录设备超限 / 你已超出最多允许同时登录的设备数 (10 台)，为了保障你的数据隐私安全，
 *     请退出一台旧设备后继续操作。」
 * 别家（百度 / 夸克 / 139）不会跳同一个路由，但措辞相近：都写"设备数已达上限 / 请退出旧设备"。
 *
 * 所以：措辞收在这一处匹配（新增只改这里），命中后统一给**唯一那条出路**（退出旧设备）。
 * 前端把这条原文翻成"原因 + 处理"的规则见 src/diagnostics.ts 的 `device-limit`。
 */
const deviceLimitPattern = /超出最多允许同时登录的设备数|登录设备超限|登录设备数已达上限|设备数已达上限|设备数量已达上限|已达设备上限|超过设备数上限|同时登录的设备数|登录设备数已满|设备数量已满|too many devices|device limit exceeded/i;

/**
 * 四家共用的设备上限提示：说清「哪一家 + 去哪退 + 退哪些」。
 *
 * 阿里非会员上限 10 台，而**其中好几条是本应用自己历次留下的**：设备身份就是网页
 * `localStorage.cna`，浏览器档案每重建一次（容器重启 / 自愈重启 / 清 storage）网页就会
 * 生成一个新的 → 阿里那边多一台（2026-09-19 查明，见 `electron/aliyunDevice.ts`；
 * 现在已由那个模块钉成固定值，不再增长）。
 *
 * ⚠️ 提示里点名设备名要跟着**实测**走：用户拿到的清单里它们长得一模一样（同一份 UA +
 * 系统），只有 deviceName 分得出来。早期桌面端留下的是「Electron浏览器 Windows网页版」，
 * 2026-09-19 实测账号里已经是「Chrome浏览器 Windows网页版」—— 写错名字用户一台都对不上。
 */
function deviceLimitMessage(providerId: ProviderId): string {
  const name = providers[providerId].name;
  if (providerId !== "aliyun") return `${name}登录设备数已达上限，请先在${name}「设置 → 设备管理 / 登录设备」里退出不再使用的设备，再回来重试`;
  return `${name}登录设备数已达上限（10 台），请先在${name}「设置 → 设备管理 / 登录设备」里退出不再使用的旧设备`
    + `（云桥开过的网页窗口显示为「Chrome浏览器 Windows网页版」，退掉这些最有用；手机/平板那台要留着），再回来重试`;
}

/**
 * 读页面可见文字。两个用途：诊断日志（失败时页面到底在说什么），以及识别设备上限这类
 * **只写在页面上**的账号状态。
 */
async function windowPageText(window: BrowserWindow, limit = 300): Promise<string> {
  // ⚠️ limit 默认 300 是给「只判正则」的轮询用的（每 3s 一次，越短越省）。但设备超限那条
  // 诊断日志要**记全**：阿里 /drive/exceed 的正文里直接列着被占用的设备清单，
  // 300 字连表头都过不去（2026-09-14 实测：日志截在「Electron浏览器」半个词上），
  // 用户问「到底哪些设备占了名额」时就答不出来 —— 那一处显式传大值。
  const n = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 300;
  return await window.webContents
    .executeJavaScript(`((document.body && document.body.innerText) || "").replace(/\\s+/g, " ").slice(0, ${n})`, true)
    .catch(() => "") as string;
}

/**
 * 页面正文里是不是写着"设备数已满"；命中就返回可直接展示给用户的报错原文。
 *
 * 这是**唯一**识破入口：这类状态下四家的接口往往照样返回 200 / 页面照常渲染，
 * 只有正文这句话是可信的（阿里连一个业务请求都不发）。
 */
async function deviceLimitNotice(window: BrowserWindow, providerId: ProviderId): Promise<string | undefined> {
  // 这里读全量（1000）：阿里的正文里带着被占用设备的完整清单，是排查「哪台占了名额」的唯一证据。
  const text = await windowPageText(window, 1000);
  if (!deviceLimitPattern.test(text)) return undefined;
  loginLog("device_limit_page", { providerId, pagePath: pagePathOf(window), pageText: text });
  return deviceLimitMessage(providerId);
}

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    for (const key of ["token", "st", "request_id", "refresh_token", "access_token", "ck", "bizExt"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "[已隐藏]");
    }
    return url.toString();
  } catch {
    return "[无效URL]";
  }
}

export function loginLog(event: string, details: Record<string, unknown> = {}): void {
  try {
    const dir = join(app.getPath("userData"), "logs");
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify({ time: new Date().toISOString(), event, ...details })}\n`;
    appendFileSync(join(dir, "app.log"), line, { encoding: "utf8" });
    try { appendFileSync(join(app.getAppPath(), "cloudbridge-runtime.log"), line, { encoding: "utf8" }); } catch { /* packaged installs may be read-only */ }
  } catch {
    // Logging must never break login.
  }
}

function responseSummary(data: any): Record<string, unknown> {
  if (!data || typeof data !== "object") return {};
  const content = data.content?.data || data.data || data;
  const members = content?.members;
  return {
    status: data.status,
    code: data.code,
    message: typeof data.message === "string" ? data.message.slice(0, 120) : undefined,
    qrCodeStatus: content?.qrCodeStatus,
    hasBizExt: Boolean(content?.bizExt),
    hasServiceTicket: Boolean(members?.service_ticket),
    hasAccessToken: Boolean(data.access_token || content?.access_token),
    hasRefreshToken: Boolean(data.refresh_token || content?.refresh_token),
    itemCount: Array.isArray(content?.items) ? content.items.length : undefined,
  };
}

async function requestJson(url: string, init: RequestInit, jar: CookieJar): Promise<{ response: Response; data: any }> {
  const headers = new Headers(init.headers);
  headers.set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36");
  if (Object.keys(jar).length) headers.set("cookie", cookieHeader(jar));
  let currentUrl = url;
  let response: Response;
  for (let redirect = 0; redirect <= 5; redirect += 1) {
    response = await fetch(currentUrl, { ...init, headers, redirect: "manual" });
    addSetCookies(jar, response);
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) break;
    currentUrl = new URL(location, currentUrl).toString();
    if (response.status === 303) init = { ...init, method: "GET", body: undefined };
    if (Object.keys(jar).length) headers.set("cookie", cookieHeader(jar));
  }
  const data = await response!.json().catch(() => ({}));
  loginLog("http", { method: init.method || "GET", url: safeUrl(url), finalUrl: safeUrl(response!.url || currentUrl), httpStatus: response!.status, cookies: Object.keys(jar).sort(), ...responseSummary(data) });
  return { response: response!, data };
}

function loginUrl(providerId: ProviderId): string {
  return providerId === "aliyun" ? "https://www.alipan.com/drive" : providerId === "quark" ? "https://pan.quark.cn/" : providerId === "yun139" ? "https://yun.139.com/" : "https://pan.baidu.com/";
}

// The shared hidden window only needs to *sit on the provider's origin*: that is
// what puts its cookies and localStorage in scope for Aliyun's signed share
// calls. Loading Baidu's real homepage costs ~8.6-9.0 s on every cold restore
// (heavy SPA, measured in cloudbridge-runtime.log) and every Baidu upload,
// listing, share and rename waits behind it, while Aliyun/Quark restore in
// ~1.0-1.3 s. Baidu's own bdstoken endpoint is same-origin, tiny and already a
// dependency of this file, so the restore navigates there instead. Origin - not
// path - is what matters, so cookie scope and localStorage are unaffected.
function sessionRestoreUrl(providerId: ProviderId): string {
  return providerId === "baidu" ? "https://pan.baidu.com/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D" : loginUrl(providerId);
}

function ensureLoginWindow(): BrowserWindow {
  if (loginWindow && !loginWindow.isDestroyed()) return loginWindow;
  loginWindow = new BrowserWindow({ width: 560, height: 760, minWidth: 480, minHeight: 620, title: "网盘扫码登录", autoHideMenuBar: true, show: false, parent: BrowserWindow.getAllWindows()[0], webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  loginWindow.on("closed", () => {
    captureGeneration += 1;
    autoCaptureRunning = false;
    officialLogin = null;
    loginWindow = null;
    forgetActiveSession();
  });
  return loginWindow;
}

async function revealLoginPanel(providerId: ProviderId): Promise<void> {
  if (!loginWindow || loginWindow.isDestroyed()) return;
  const labels = providerId === "baidu" ? ["去登录", "扫码登录"] : ["登录", "扫码登录", "立即登录"];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const found = await loginWindow.webContents.executeJavaScript(`(() => { const labels = ${JSON.stringify(labels)}; const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden"; }; const e = [...document.querySelectorAll("button, a, [role=button]")].find((x) => visible(x) && labels.includes((x.textContent || "").trim())); if (e) { e.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window })); return true; } return Boolean(document.querySelector("img.tang-pass-qrcode-img, canvas")); })()`, true);
    if (found) return;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

function startBrowserAutoCapture(providerId: ProviderId, onCaptured: (session: CapturedProviderSession) => Promise<void>, onStatus?: (status: LoginStatus) => void): void {
  if (autoCaptureRunning) return;
  autoCaptureRunning = true;
  void (async () => {
    try {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        // 百度 / 139 显示的是**真·官方登录页**（阿里 / 夸克这里是自画的二维码图，读不到正文），
        // 所以"设备数已满"能直接从页面上读到。这类是账号状态、重试无用 → 点名报错并停下轮询，
        // 别让它一直显示"等待扫码确认"让用户干等。
        if (loginWindow && !loginWindow.isDestroyed()) {
          const limited = await deviceLimitNotice(loginWindow, providerId);
          if (limited) {
            loginLog("login_device_limit", { providerId, attempt: attempt + 1 });
            onStatus?.({ providerId, state: "error", message: limited });
            return;
          }
        }
        try {
          const session = await captureProviderSession(providerId);
          await onCaptured(session);
          loginWindow?.hide();
          return;
        } catch (error) {
          if (attempt === 0 || attempt % 5 === 0) onStatus?.({ providerId, state: "waiting", message: safeLoginError(error) });
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } finally {
      autoCaptureRunning = false;
    }
  })();
}

export async function connectBrowser(debugPort: number): Promise<void> { void debugPort; if (browser?.isConnected()) return; browser = await chromium.launch({ headless: true, args: ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"], executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined }); }

export async function openProviderLogin(
  providerId: ProviderId,
  onCaptured?: (session: CapturedProviderSession) => Promise<void>,
  onStatus?: (status: LoginStatus) => void,
  onQr?: (qr: { providerId: ProviderId; image: string }) => void,
): Promise<void> {
  if (providerId === "yun139") {
    // 移动云盘已改为「粘贴授权凭据」登录（见 importYun139Credential）：官方登录页被
    // 短信验证码 + 阿里滑块验证码锁死，而且没有可直接调用的二维码接口，开窗口也登不上。
    // 这里不再创建任何窗口——凭据由 UI 弹窗收集后直接调 importYun139Credential。
    throw new Error("中国移动云盘已改为粘贴授权凭据登录，请在连接面板里粘贴 authorization");
  }
  const window = ensureLoginWindow();
  loginProvider = providerId; restoredSessionKey = null; activeSession = null;
  if (providerId === "aliyun") clearAliyunDriveCache();
  // Invalidate a previous polling loop before starting a new QR session. A
  // cancelled/expired window must never block the next login attempt.
  captureGeneration += 1;
  autoCaptureRunning = false;
  officialLogin = null;
  window.setTitle(`${providers[providerId].name}扫码登录`); window.show(); window.focus();
  // 窗口是被复用的，尺寸要显式设回非紧凑值（曾为移动云盘的二维码卡片收小过）。
  window.setMinimumSize(480, 620);
  window.setSize(560, 760);
  loginLog("login_start", { providerId });
  if (providerId === "aliyun") {
    const jar: CookieJar = {};
    await requestJson("https://auth.aliyundrive.com/v2/oauth/authorize?client_id=25dzX3vbYqktVxyX&redirect_uri=https%3A%2F%2Fwww.aliyundrive.com%2Fsign%2Fcallback&response_type=code&login_type=custom&state=%7B%22origin%22%3A%22https%3A%2F%2Fwww.aliyundrive.com%22%7D", { method: "GET" }, jar);
    const params = new URLSearchParams({ appName: "aliyun_drive", fromSite: "52", appEntrance: "web_default", _csrf_token: jar._csrf_token || "", umidToken: jar.umidToken || "", isMobile: "false", lang: "zh_CN" });
    const generated = await requestJson(`https://passport.aliyundrive.com/newlogin/qrcode/generate.do?${params}`, { method: "GET" }, jar);
    const data = generated.data?.content?.data;
    if (!data?.ck || !data?.t || !data?.codeContent) throw new Error("阿里云盘二维码接口返回不完整，请稍后重试");
    officialLogin = {
      providerId,
      jar,
      qrToken: data.ck,
      aliyunPollData: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
      createdAt: Date.now(),
    };
    loginLog("login_qr_ready", { providerId, cookies: Object.keys(jar).sort(), hasPollData: Boolean(Object.keys(data).length) });
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(await qrPage("阿里云盘", data.codeContent, onQr, providerId))}`);
    // QR is delivered directly by qrPage; no need to screenshot it.
    if (onCaptured) startAutoCapture(providerId, onCaptured, onStatus);
    return;
  }
  if (providerId === "quark") {
    const jar: CookieJar = {};
    const requestId = crypto.randomUUID();
    const result = await requestJson(`https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?client_id=532&v=1.2&request_id=${requestId}`, { method: "GET" }, jar);
    const token = result.data?.data?.members?.token;
    if (!token) throw new Error("夸克网盘二维码接口未返回 token，请稍后重试");
    const qrUrl = `https://su.quark.cn/4_eMHBJ?token=${encodeURIComponent(token)}&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=${encodeURIComponent("S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0")}`;
    officialLogin = { providerId, jar, qrToken: token, requestId, createdAt: Date.now() };
    loginLog("login_qr_ready", { providerId, cookies: Object.keys(jar).sort() });
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(await qrPage("夸克网盘", qrUrl, onQr, providerId))}`);
    // QR is delivered directly by qrPage; no need to screenshot it.
    if (onCaptured) startAutoCapture(providerId, onCaptured, onStatus);
    return;
  }
  await window.loadURL(loginUrl(providerId)); await revealLoginPanel(providerId);
  // 百度登录层里的二维码是 `img.tang-pass-qrcode-img`（备选 canvas）。裁剪后二维码才会够大可扫。
  void pushLoginQr(providerId, onQr, { selectors: ["img.tang-pass-qrcode-img", "canvas"] });
  if (onCaptured) startBrowserAutoCapture(providerId, onCaptured, onStatus);
}

/**
 * Best-effort capture of the (headless) login/QR page and forward to the Web
 * renderer via `onQr`. Waits a beat so the QR renders, then — when `selectors`
 * are given — slices out just the QR element (so it arrives big & scannable
 * instead of squashed inside a full-page shot); otherwise falls back to the
 * whole page. Never throws — a failed QR push must not break the login flow
 * (the desktop app shows this page in a real window, so this is a Web-only
 * affordance).
 */
async function pushLoginQr(
  providerId: ProviderId,
  onQr?: (qr: { providerId: ProviderId; image: string }) => void,
  opts?: { delayMs?: number; selectors?: string[] },
): Promise<string | null> {
  if (!onQr || !loginWindow) return null;
  const { delayMs = 600, selectors } = opts || {};
  try {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const image = await loginWindow.captureQrScreenshot(selectors || []);
    if (!image) return null;
    onQr({ providerId, image });
    return image;
  } catch {
    return null; /* cosmetic — ignore */
  }
}

async function qrPage(providerName: string, value: string, onQr?: (qr: { providerId: ProviderId; image: string }) => void, providerId?: ProviderId): Promise<string> {
  const image = await QRCode.toDataURL(value, { width: 280, margin: 2 });
  // Deliver the QR straight from the generator instead of relying on a
  // timing-sensitive screenshot of the headless window (which often missed
  // the first open). This is the data URL the page itself renders, so the
  // main UI always shows a scannable code on the first click.
  if (onQr && providerId) onQr({ providerId, image });
  return `<!doctype html><meta charset="utf-8"><title>${providerName}扫码登录</title><style>body{margin:0;background:#f7f8fb;color:#1d2635;font:16px system-ui,"Microsoft YaHei",sans-serif;display:grid;place-items:center;height:100vh}.card{background:#fff;border:1px solid #e6eaf1;border-radius:16px;padding:28px 32px;text-align:center;box-shadow:0 12px 36px #243b5a16}img{display:block;width:280px;height:280px;margin:18px auto}.muted{color:#7d8899;font-size:13px}strong{display:block;font-size:20px}</style><div class="card"><strong>${providerName}官方扫码登录</strong><img src="${image}"/><div>请使用手机 App 扫码并确认登录</div><div class="muted">扫码确认后将自动采集账号并读取文件列表，无需手动点击</div></div>`;
}

function startAutoCapture(providerId: ProviderId, onCaptured: (session: CapturedProviderSession) => Promise<void>, onStatus?: (status: LoginStatus) => void): void {
  if (autoCaptureRunning) return;
  const generation = captureGeneration;
  autoCaptureRunning = true;
  void (async () => {
    try {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        if (generation !== captureGeneration || !officialLogin || officialLogin.providerId !== providerId) return;
        let captured = false;
        try {
          const session = await captureOfficialLogin(providerId as "aliyun" | "quark", true);
          if (generation !== captureGeneration || !officialLogin || officialLogin.providerId !== providerId) return;
          captured = true;
          loginLog("login_captured", { providerId, attempt: attempt + 1, cookieCount: session.cookies?.length || 0, hasAccessToken: Boolean(session.accessToken) });
          onStatus?.({ providerId, state: "waiting", message: `${providers[providerId].name}已确认登录，正在保存账号...` });
          await onCaptured(session);
          officialLogin = null;
          loginWindow?.hide();
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (
            message.includes("二维码已过期") ||
            message.includes("登录响应") ||
            message.includes("必要 Cookie") ||
            message.includes("夸克网盘账号信息获取失败")
          ) {
            const safe = safeLoginError(error);
            loginLog("login_error", { providerId, stage: "poll", message: safe });
            onStatus?.({ providerId, state: "error", message: safe });
            return;
          }
          if (captured) {
            // The QR login succeeded, but account persistence or the first
            // file refresh failed. Do not keep polling or silently close the
            // window: surface the actual finalization error to the renderer.
            const safe = safeLoginError(error);
            loginLog("login_error", { providerId, stage: "finalize", message: safe });
            onStatus?.({ providerId, state: "error", message: `${providers[providerId].name}已扫码，但账号保存失败：${safe}` });
            return;
          }
          if (attempt === 0 || attempt % 5 === 0) {
            const safe = safeLoginError(error);
            loginLog("login_wait", { providerId, attempt: attempt + 1, message: safe });
            onStatus?.({ providerId, state: "waiting", message: safe });
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    } finally {
      if (generation === captureGeneration) autoCaptureRunning = false;
    }
  })();
}

function cookieRecords(jar: CookieJar, domain: string): Array<Record<string, unknown>> {
  return Object.entries(jar).map(([name, value]) => ({ name, value, domain, path: "/", secure: true, httpOnly: false }));
}

// Builds a Cookie header from a saved session.  When `host` is given the
// header mirrors browser behaviour and only sends cookies whose domain covers
// that host, which is REQUIRED for Baidu: the saved jar can hold two different
// cookies with the same name for different domains (2026-09 probe of a real
// session found `STOKEN` scoped to both `.pan.baidu.com` and
// `.passport.baidu.com`).  Collapsing them by name alone picked the passport
// value, and /api/filemetas then answers HTTP 200 with `errno: -6`
// ("身份验证失败") instead of a dlink.  A cookie scoped directly to the request
// host always wins over a broader-domain one.
// `sessionCookieHeader` / `sessionCookieHeaderForHost` now live in
// sessionCookies.ts so that baiduWeb.ts can build the same headers without
// importing this module (which would be a cycle). Their domain-scoping rules
// are unchanged; see that file for why Baidu needs them.

async function providerRequest(url: string, init: RequestInit, session: StoredSession): Promise<{ response: Response; data: any }> {
  const request = async (): Promise<{ response: Response; data: any }> => {
    const headers = new Headers(init.headers);
    if (session.providerId === "aliyun" && session.accessToken) headers.set("authorization", `Bearer ${session.accessToken}`);
    // 调用方显式指定 UA 时不覆盖：夸克取直链必须用 PC 客户端的 UA，
    // 否则大文件会被 `23018 download file size limit` 挡回（见 quarkDownload.ts）。
    if (!headers.has("user-agent")) headers.set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36");
    headers.set("accept-language", "zh-CN,zh;q=0.9");
    headers.set("cache-control", "no-cache");
    headers.set("pragma", "no-cache");
    headers.set("origin", session.providerId === "aliyun" ? "https://www.alipan.com" : "https://pan.quark.cn");
    headers.set("referer", session.providerId === "aliyun" ? "https://www.alipan.com/drive" : "https://pan.quark.cn/");
    const cookie = sessionCookieHeader(session);
    if (cookie) headers.set("cookie", cookie);
    const response = await fetch(url, { ...init, headers });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  };

  let result = await request();
  let refreshed = false;
  if (session.providerId === "aliyun" && session.refreshToken && (result.response.status === 401 || result.data?.code === "AccessTokenInvalid")) {
    const jar: CookieJar = {};
    for (const cookie of session.cookies || []) {
      const name = String(cookie.name || "");
      if (name) jar[name] = String(cookie.value || "");
    }
    let tokenResult = await requestJson(
      "https://api.aliyundrive.com/v2/account/token",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: session.refreshToken, grant_type: "refresh_token" }) },
      jar,
    );
    if (!tokenResult.response.ok || !tokenResult.data?.access_token) {
      tokenResult = await requestJson(
        "https://api.aliyundrive.com/token/refresh",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: session.refreshToken, grant_type: "refresh_token" }) },
        jar,
      );
    }
    if (tokenResult.response.ok && tokenResult.data?.access_token) {
      session.accessToken = String(tokenResult.data.access_token);
      session.refreshToken = String(tokenResult.data.refresh_token || session.refreshToken);
      refreshed = true;
      loginLog("aliyun_token_refreshed", { httpStatus: tokenResult.response.status, hasAccessToken: true, hasRefreshToken: Boolean(session.refreshToken) });
      result = await request();
    } else {
      loginLog("aliyun_token_refresh_failed", { httpStatus: tokenResult.response.status, ...responseSummary(tokenResult.data) });
    }
  }
  const { response, data } = result;
  let requestBody: Record<string, unknown> = {};
  if (typeof init.body === "string") {
    try { requestBody = JSON.parse(init.body) as Record<string, unknown>; } catch { /* non-JSON body */ }
  }
  loginLog("provider_api", {
    providerId: session.providerId,
    method: init.method || "GET",
    url: safeUrl(url),
    httpStatus: response.status,
    authRetried: refreshed,
    parentFileIdPresent: typeof requestBody.parent_file_id === "string" && requestBody.parent_file_id.length > 0,
    toParentFileIdPresent: typeof requestBody.to_parent_file_id === "string" && requestBody.to_parent_file_id.length > 0,
    toDriveIdPresent: typeof requestBody.to_drive_id === "string" && requestBody.to_drive_id.length > 0,
    parentFileIdLength: typeof requestBody.parent_file_id === "string" ? requestBody.parent_file_id.length : 0,
    driveIdPresent: typeof requestBody.drive_id === "string" && requestBody.drive_id.length > 0,
    driveIdLength: typeof requestBody.drive_id === "string" ? requestBody.drive_id.length : 0,
    cookies: (session.cookies || []).map((item) => String(item.name || "")).filter(Boolean).sort(),
    ...responseSummary(data),
  });
  return { response, data };
}

async function refreshAliyunSessionToken(session: StoredSession): Promise<boolean> {
  if (!session.refreshToken) return Boolean(session.accessToken);
  const jar: CookieJar = {};
  for (const cookie of session.cookies || []) {
    const name = String(cookie.name || "");
    if (name) jar[name] = String(cookie.value || "");
  }
  const result = await requestJson(
    "https://api.aliyundrive.com/v2/account/token",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: session.refreshToken, grant_type: "refresh_token" }) },
    jar,
  );
  if (!result.response.ok || !result.data?.access_token) return false;
  session.accessToken = String(result.data.access_token);
  session.refreshToken = String(result.data.refresh_token || session.refreshToken);
  loginLog("aliyun_token_refreshed", { httpStatus: result.response.status, hasAccessToken: true, hasRefreshToken: Boolean(session.refreshToken) });
  return true;
}

export function getActiveSessionPayload(sessionKey?: string): string | null {
  if (!activeSession) return null;
  if (sessionKey) {
    if (restoredSessionKey !== sessionKey) return null;
    // 最后一道闸：账号键的前缀就是 providerId，必须和会话自身的 providerId 一致。
    // 任何让「键」与「会话」错位的回归都会在这里被拦下并留下日志，而不是把 A 账号的
    // 凭据写进 B 账号的存储键、把 B 的登录态彻底冲掉。
    if (!sessionBelongsToAccountKey(JSON.stringify(activeSession), sessionKey)) {
      loginLog("session_key_provider_mismatch", { sessionKey, activeProvider: activeSession.providerId });
      return null;
    }
  }
  return JSON.stringify(activeSession);
}

function isAuthenticationFailure(response: Response, data: any): boolean {
  if ([401, 403].includes(response.status)) return true;
  const detail = [data?.code, data?.errno, data?.message, data?.errmsg, data?.error, data?.error_description]
    .filter((value) => value !== undefined && value !== null)
    .join(" ")
    .toLowerCase();
  return /accesstokeninvalid|token.*(?:invalid|expired)|login.*(?:invalid|expired)|not.?login|unauthori[sz]ed|未登录|登录.*(?:失效|过期)|凭据.*(?:失效|过期)/.test(detail)
    || data?.errno === -6;
}

function providerValidationError(providerId: ProviderId, response: Response, data: any): Error {
  if (isAuthenticationFailure(response, data)) return new Error(`${providers[providerId].name}登录已失效，请重新登录`);
  return new Error(`${providers[providerId].name}会话校验请求失败`);
}

// This deliberately uses read-only provider APIs instead of restoring a web
// page. A cached, decryptable session is not proof that the provider accepts it.
export async function validateProviderSession(providerId: ProviderId, sessionPayload: string, accountKey: string): Promise<string> {
  const session = JSON.parse(sessionPayload) as StoredSession;
  if (!sessionBelongsToProvider(sessionPayload, providerId)) throw new Error(`${providers[providerId].name}本地会话数据无效，请重新登录`);

  if (providerId === "baidu") {
    await listBaiduFilesDirect(session, "root", accountKey);
  } else if (providerId === "yun139") {
    // 读写全在主进程直连，不需要隐藏窗口；列一次根目录才算证明这个令牌真的能用。
    await yun139Probe(yun139ContextFrom(session, accountKey));
  } else if (providerId === "aliyun") {
    const result = await providerRequest(
      "https://user.aliyundrive.com/v2/user/get",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15_000) },
      session,
    );
    if (!result.response.ok || result.data?.code) throw providerValidationError(providerId, result.response, result.data);
    session.defaultDriveId = String(result.data.default_drive_id || session.defaultDriveId || session.driveId || "");
    session.backupDriveId = typeof result.data.backup_drive_id === "string" ? result.data.backup_drive_id : undefined;
    session.resourceDriveId = typeof result.data.resource_drive_id === "string" ? result.data.resource_drive_id : undefined;
    session.userName = String(result.data.user_name || session.userName || "");
    session.accountName = String(result.data.user_name || result.data.nick_name || session.accountName || "阿里云盘账号");
  } else {
    const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", _page: "1", _size: "1", _sort: "file_name:asc", pdir_fid: "0" });
    const result = await providerRequest(
      `https://drive-pc.quark.cn/1/clouddrive/file/sort?${query}`,
      { method: "GET", headers: { accept: "application/json, text/plain, */*" }, signal: AbortSignal.timeout(15_000) },
      session,
    );
    if (!providerResponseSucceeded(result.response, result.data)) throw providerValidationError(providerId, result.response, result.data);
  }

  loginLog("provider_session_validated", { providerId, accountKey, success: true });
  return JSON.stringify(session);
}

function mapBaiduItems(
  items: Array<{ fs_id?: number; server_filename?: string; isdir?: number; size?: number; local_mtime?: number; server_mtime?: number; path?: string }>,
  accountKey: string,
  parentId: string,
): RemoteItem[] {
  return items.map((item) => ({
    id: String(item.fs_id ?? item.path ?? crypto.randomUUID()),
    accountId: accountKey,
    parentId,
    name: item.server_filename || "未命名文件",
    type: item.isdir ? "folder" : "file",
    size: item.size,
    modifiedAt: (item.local_mtime || item.server_mtime)
      ? new Date((item.local_mtime || item.server_mtime || 0) * 1000).toISOString()
      : undefined,
    providerMeta: { path: item.path || "", fsId: String(item.fs_id ?? "") },
  }));
}

async function listBaiduFilesDirect(session: StoredSession, parentId: string, accountKey: string): Promise<RemoteItem[]> {
  const q = new URLSearchParams({
    dir: parentId === "root" || parentId === "/" ? "/" : parentId,
    num: "100",
    order: "name",
    desc: "0",
    // 必须是 1：转存规划时 ensureTransferFolder 创建目标目录后靠列目录确认它
    // 是否存在，而刚建的目录是空的。showempty=0 会藏掉空目录，导致永远确认
    // 不到、被误判成"未确认创建目录"，整批子目录转存全部失败。
    showempty: "1",
    web: "1",
    page: "1",
    recursion: "0",
    method: "",
    channel: "chunlei",
    app_id: "250528",
    device: "pc",
    clienttype: "0",
    needmedia: "1",
  });
  const startedAt = Date.now();
  const headers = new Headers({
    accept: "application/json, text/plain, */*",
    "accept-language": "zh-CN,zh;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    origin: "https://pan.baidu.com",
    referer: "https://pan.baidu.com/disk/main",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
  });
  const cookie = sessionCookieHeaderForHost(session, "pan.baidu.com", "/api/list");
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(`https://pan.baidu.com/api/list?${q}`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(12_000),
  });
  const data = await response.json().catch(() => ({}));
  loginLog("baidu_direct_list", {
    parentId,
    httpStatus: response.status,
    durationMs: Date.now() - startedAt,
    cookieCount: session.cookies?.length || 0,
    errno: data.errno,
    itemCount: Array.isArray(data.list) ? data.list.length : 0,
  });
  if (response.status < 200 || response.status >= 300 || (typeof data.errno === "number" && data.errno !== 0)) {
    if (data.errno === -6) throw new Error("百度网盘登录已失效，请重新扫码登录");
    throw new Error(data.errmsg || "百度网盘文件列表请求失败");
  }
  return mapBaiduItems(Array.isArray(data.list) ? data.list : [], accountKey, parentId);
}

async function requestBaiduPcs(
  operation: "mkdir" | "copy" | "rename",
  input: ProviderFileMutationInput,
  session: StoredSession,
): Promise<{ response: Response; data: any }> {
  const query = new URLSearchParams({ app_id: "250528", method: operation === "rename" ? "move" : operation });
  let body: BodyInit | undefined;
  if (operation === "mkdir") {
    query.set("path", input.path);
  } else {
    const paths = input.paths?.length ? input.paths : [input.path];
    const targetDirectory = input.targetPath || "/";
    const destination = (sourcePath: string) => {
      const name = sourcePath.slice(sourcePath.lastIndexOf("/") + 1);
      return `${targetDirectory === "/" ? "" : targetDirectory}/${name}`.replaceAll("//", "/");
    };
    const list = paths.map((sourcePath) => ({
      from: sourcePath,
      to: operation === "rename" ? input.newPath : destination(sourcePath),
    }));

    // BaiduPCS-Go uses multipart/form-data for PCS copy/move.  The web
    // /api/filemanager endpoint accepts a different payload and may return
    // HTTP 200 with errno 2 without changing the cloud state.
    const form = new FormData();
    form.append("param", JSON.stringify({ list }));
    body = form;
  }
  const response = await fetch(`https://pcs.baidu.com/rest/2.0/pcs/file?${query}`, {
    method: "POST",
    headers: {
      accept: "application/json, text/plain, */*",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
      origin: "https://pan.baidu.com",
      referer: "https://pan.baidu.com/disk/main",
      cookie: sessionCookieHeader(session, "pcs.baidu.com"),
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

async function executeBaiduMutation(
  operation: "mkdir" | "copy",
  input: ProviderFileMutationInput,
  context: BaiduContext,
): Promise<BaiduMutationResult> {
  const paths = (input.paths?.length ? input.paths : [input.path]).map((value) => String(value));
  if (operation === "mkdir") return await baiduMkdir(context, paths[0]);
  // Clipboard paste uses the web endpoint's {path, dest, newname} payload.
  // The PCS {from, to} request is a different API and a browser session has no
  // PCS access token, so it must not be substituted here.
  return await baiduCopy(context, {
    paths,
    dest: input.targetPath || "/",
    newNames: paths.map((sourcePath, index) => input.newNames?.[index] || (index === 0 && input.newName ? input.newName : sourcePath.slice(sourcePath.lastIndexOf("/") + 1))),
  });
}

async function resolveAliyunDriveId(session: StoredSession, accountKey = "aliyun"): Promise<string> {
  const cached = aliyunDriveIds.get(accountKey);
  if (cached) return cached;
  if (!session.accessToken) throw new Error("阿里云盘会话缺少 access token，请重新登录");
  // Aliyun exposes several drives. The token's default_drive_id is the
  // backup/default drive for many accounts, not the normal file-manager root.
  // The web file manager's ordinary root is the resource drive. Refresh the
  // user profile when an older saved session does not contain that field.
  if (!session.resourceDriveId) {
    const user = await providerRequest(
      "https://user.aliyundrive.com/v2/user/get",
      { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: "{}" },
      session,
    );
    if (user.response.ok && user.data && typeof user.data === "object") {
      session.defaultDriveId = String(user.data.default_drive_id || session.defaultDriveId || session.driveId || "");
      session.backupDriveId = typeof user.data.backup_drive_id === "string" ? user.data.backup_drive_id : undefined;
      session.resourceDriveId = typeof user.data.resource_drive_id === "string" ? user.data.resource_drive_id : undefined;
      loginLog("aliyun_user_drives", {
        httpStatus: user.response.status,
        defaultDriveIdLength: session.defaultDriveId.length,
        backupDriveIdLength: session.backupDriveId?.length || 0,
        resourceDriveIdLength: session.resourceDriveId?.length || 0,
      });
    }
  }
  const resourceDriveId = session.resourceDriveId;
  if (resourceDriveId) {
    aliyunDriveIds.set(accountKey, resourceDriveId);
    session.driveId = resourceDriveId;
    loginLog("aliyun_drive_selected", {
      accountKey,
      kind: "resource",
      selectedDriveIdLength: resourceDriveId.length,
      defaultDriveIdLength: session.defaultDriveId?.length || 0,
      backupDriveIdLength: session.backupDriveId?.length || 0,
      resourceDriveIdLength: resourceDriveId.length,
    });
    return resourceDriveId;
  }
  const fallbackDriveId = session.defaultDriveId || session.driveId;
  if (fallbackDriveId) {
    aliyunDriveIds.set(accountKey, fallbackDriveId);
    session.driveId = fallbackDriveId;
    loginLog("aliyun_drive_selected", {
      accountKey,
      kind: "fallback_default",
      selectedDriveIdLength: fallbackDriveId.length,
      defaultDriveIdLength: session.defaultDriveId?.length || 0,
      backupDriveIdLength: session.backupDriveId?.length || 0,
      resourceDriveIdLength: session.resourceDriveId?.length || 0,
    });
    return fallbackDriveId;
  }
  const result = await providerRequest(
    "https://api.aliyundrive.com/v2/drive/list_my_drives",
    {
      method: "POST",
      headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    },
    session,
  );
  const drives = Array.isArray(result.data?.items)
    ? result.data.items
    : Array.isArray(result.data?.drives)
      ? result.data.drives
      : [];
  const summaries = drives.map((drive: Record<string, unknown>) => ({
    idLength: String(drive.drive_id || "").length,
    name: typeof drive.drive_name === "string" ? drive.drive_name.slice(0, 40) : undefined,
    type: drive.drive_type,
    category: drive.category,
  }));
  loginLog("aliyun_drive_list", { httpStatus: result.response.status, count: drives.length, drives: summaries });
  if (!result.response.ok) throw new Error(result.data?.message || "阿里云盘网盘目录获取失败");
  const defaultDrive = drives.find((drive: Record<string, unknown>) => {
    const name = `${drive.drive_name || ""} ${drive.drive_type || ""} ${drive.category || ""}`.toLowerCase();
    return name.includes("default") || name.includes("默认") || name.includes("personal") || name.includes("个人");
  });
  const driveId = String(defaultDrive?.drive_id || session.driveId || "");
  if (!driveId) throw new Error("阿里云盘未返回可用网盘目录");
  aliyunDriveIds.set(accountKey, driveId);
  session.driveId = driveId;
  loginLog("aliyun_drive_selected", { accountKey, kind: "default", driveIdLength: driveId.length });
  return driveId;
}

async function captureOfficialLogin(providerId: "aliyun" | "quark", allowPending = false): Promise<StoredSession> {
  const login = officialLogin;
  if (!login || login.providerId !== providerId || !login.qrToken || Date.now() - login.createdAt > 5 * 60_000) throw new Error("二维码已失效，请重新打开扫码窗口");
  if (providerId === "aliyun") {
    const queryParams = new URLSearchParams({ appName: "aliyun_drive" });
    const queried = await requestJson(`https://passport.aliyundrive.com/newlogin/qrcode/query.do?${queryParams}`, { method: "POST", body: new URLSearchParams(login.aliyunPollData || {}) }, login.jar);
    const data = queried.data?.content?.data;
    loginLog("aliyun_qr_poll", { providerId, httpStatus: queried.response.status, ...responseSummary(queried.data) });
    if (data?.qrCodeStatus !== "CONFIRMED") {
      if (allowPending) throw new Error(data?.qrCodeStatus === "EXPIRED" ? "阿里云盘二维码已过期" : "等待阿里云盘扫码确认");
      throw new Error(data?.qrCodeStatus === "EXPIRED" ? "阿里云盘二维码已过期，请重新打开扫码窗口" : "尚未检测到阿里云盘扫码确认，请在手机上确认登录");
    }
    if (!data.bizExt) throw new Error("阿里云盘登录响应缺少授权信息，请重新扫码");
    let decoded = Buffer.from(String(data.bizExt), "base64").toString("utf8");
    try { decoded = new TextDecoder("gb18030").decode(Buffer.from(String(data.bizExt), "base64")); } catch { /* utf8 is sufficient for current responses */ }
    const pds = JSON.parse(decoded)?.pds_login_result as { accessToken?: string; refreshToken?: string } | undefined;
    if (!pds?.refreshToken && !pds?.accessToken) throw new Error("阿里云盘登录响应无有效令牌");
    let refreshed = await requestJson("https://api.aliyundrive.com/v2/account/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: pds.refreshToken, grant_type: "refresh_token" }) }, login.jar);
    if (!refreshed.response.ok || !refreshed.data?.access_token) {
      loginLog("aliyun_token_fallback", { providerId, primaryStatus: refreshed.response.status, ...responseSummary(refreshed.data) });
      refreshed = await requestJson("https://api.aliyundrive.com/token/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: pds.refreshToken, grant_type: "refresh_token" }) }, login.jar);
    }
    if (!refreshed.response.ok || !refreshed.data?.access_token) throw new Error(refreshed.data?.message || "阿里云盘令牌换取失败，请重新扫码");
    const token = refreshed.data;
    const session: StoredSession = {
      providerId,
      cookies: cookieRecords(login.jar, ".aliyundrive.com"),
      localStorage: {},
      accessToken: token.access_token,
      refreshToken: token.refresh_token || pds.refreshToken,
      driveId: token.default_drive_id,
      defaultDriveId: token.default_drive_id,
      userName: token.user_name,
      accountName: token.user_name || token.nick_name || "阿里云盘账号",
    };
    // The web UI account response exposes the actual backup/resource drives.
    // Do not assume the token's default drive is the drive shown by the backup view.
    const user = await providerRequest(
      "https://user.aliyundrive.com/v2/user/get",
      { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: "{}" },
      session,
    );
    if (user.response.ok && user.data && typeof user.data === "object") {
      session.defaultDriveId = String(user.data.default_drive_id || session.defaultDriveId || "");
      session.backupDriveId = typeof user.data.backup_drive_id === "string" ? user.data.backup_drive_id : undefined;
      session.resourceDriveId = typeof user.data.resource_drive_id === "string" ? user.data.resource_drive_id : undefined;
      session.driveId = session.defaultDriveId;
      session.userName = String(user.data.user_name || session.userName || "");
      session.accountName = String(user.data.user_name || user.data.nick_name || session.accountName || "阿里云盘账号");
      loginLog("aliyun_user_drives", {
        httpStatus: user.response.status,
        defaultDriveIdLength: session.defaultDriveId?.length || 0,
        backupDriveIdLength: session.backupDriveId?.length || 0,
        resourceDriveIdLength: session.resourceDriveId?.length || 0,
      });
    }
    return session;
  }
  // Quark's reference client generates a fresh request_id for each poll.
  // Reusing the QR-generation request id eventually returns an empty result
  // even after the phone has confirmed the scan.
  const params = new URLSearchParams({ client_id: "532", v: "1.2", token: login.qrToken, request_id: crypto.randomUUID() });
  const checked = await requestJson(`https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?${params}`, { method: "GET" }, login.jar);
  loginLog("quark_qr_poll", { providerId, httpStatus: checked.response.status, ...responseSummary(checked.data) });
  const ticket = checked.data?.data?.members?.service_ticket || checked.data?.members?.service_ticket;
  if (Number(checked.data?.status) !== 2000000 || !ticket) throw new Error(allowPending ? "等待夸克网盘扫码确认" : String(checked.data?.message || "尚未检测到夸克网盘扫码确认，请在手机上确认登录"));
  const account = await requestJson(`https://pan.quark.cn/account/info?st=${encodeURIComponent(ticket)}&lw=scan`, { method: "GET" }, login.jar);
  loginLog("quark_account", { providerId, httpStatus: account.response.status, cookies: Object.keys(login.jar).sort(), ...responseSummary(account.data) });
  if (!account.response.ok) throw new Error(`夸克网盘账号信息获取失败（HTTP ${account.response.status}），请重新扫码`);
  const user = account.data?.data || account.data?.result || account.data;
  const name = user?.nickname || user?.username || user?.user_name || user?.nick_name || "夸克网盘账号";
  const cookieList = cookieRecords(login.jar, ".quark.cn");
  const missingCookies = ["__pus", "__kps", "__uid"].filter((name) => !(name in login.jar));
  if (missingCookies.length) throw new Error(`夸克网盘登录成功但缺少必要 Cookie：${missingCookies.join(", ")}`);
  return { providerId, cookies: cookieList, localStorage: {}, accountName: name, userName: String(user?.username || user?.user_name || name) };
}

async function clearProviderSession(providerId: ProviderId): Promise<void> {
  if (!loginWindow || loginWindow.isDestroyed()) return;
  for (const domain of providers[providerId].domains) for (const cookie of await loginWindow.webContents.session.cookies.get({ url: `https://${domain}/` })) await loginWindow.webContents.session.cookies.remove(`https://${domain}${cookie.path || "/"}`, cookie.name).catch(() => undefined);
  // ⚠️ `localStorage` 是按**源**存的，而这个隐藏窗口四家共用：窗口停在阿里的分享页时去
  // 恢复夸克账号，下面这句 clear() 清掉的是**阿里**的网页登录态（阿里的分享页登录令牌
  // 就存在这个源的 localStorage 里，见 ensureAliyunWebSession）。所以只在窗口确实停在
  // 该家域名上时才清；别家的存储留给它自己的 restore 处理。
  let host = "";
  try { host = new URL(loginWindow.webContents.getURL()).hostname; } catch { host = ""; }
  const ownsCurrentPage = Boolean(host) && providers[providerId].domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  if (!ownsCurrentPage) { loginLog("provider_session_storage_kept", { providerId, host, reason: "窗口当前停在别家页面上" }); return; }
  await loginWindow.webContents.executeJavaScript("try { localStorage.clear(); sessionStorage.clear(); } catch {}", true).catch(() => undefined);
}

export async function logoutProviderSession(providerId: ProviderId): Promise<void> {
  if (providerId === "yun139") {
    // 会话级缓存（个人云接入域名、续期后的令牌）必须跟着登出清掉，否则下一个账号
    // 可能复用上一个账号的域名。
    forgetYun139Caches();
  }
  if (loginProvider !== providerId) return;
  captureGeneration += 1;
  autoCaptureRunning = false;
  officialLogin = null;
  if (providerId === "aliyun") clearAliyunDriveCache();
  await clearProviderSession(providerId);
  forgetBaiduBdstoken();
  baiduProbeKeys.clear();
  forgetActiveSession();
}

// Chromium rejects a navigation with ERR_ABORTED when a later navigation, an
// in-flight redirect or a hidden-window teardown cancels it. That carries no
// information about whether the saved session is usable, so it must never
// surface as a transfer failure. Observed in practice: restoring Aliyun after a
// failed upload aborted a `alipan.com/sign/in` redirect and killed the next
// transfer even though the token and every API call were perfectly valid.
async function safeLoad(window: BrowserWindow, url: string): Promise<void> {
  try {
    await window.loadURL(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("ERR_ABORTED")) throw error;
    loginLog("navigation_aborted", { urlLength: url.length, message: message.slice(0, 160) });
  }
}

// A session restore rewrites the single shared hidden window: it clears cookies,
// navigates to the provider origin and swaps the module-level loginProvider /
// activeSession state. File listing and a running background transfer can ask
// for different accounts at the same time, and two interleaved restores can
// leave the window on the wrong origin so that the other caller fails its
// provider check. Serialising them keeps the window consistent for both.
let restoreLock: Promise<unknown> = Promise.resolve();

function withRestoreLock<T>(task: () => Promise<T>): Promise<T> {
  const run = restoreLock.then(task, task);
  restoreLock = run.catch(() => undefined);
  return run;
}

export async function restoreProviderSession(providerId: ProviderId, payload: string, sessionKey?: string): Promise<StoredSession> {
  return await withRestoreLock(() => restoreProviderSessionUnlocked(providerId, payload, sessionKey));
}

/**
 * Parses a stored session payload without touching the shared hidden window.
 * Every Baidu call is plain HTTP against pan.baidu.com, so it needs the cookies
 * but never needs the window to be navigated - which is what made concurrent
 * Baidu and Aliyun/Quark operations corrupt each other's origin.
 */
function sessionFromPayload(providerId: ProviderId, payload: string): StoredSession {
  const parsed = JSON.parse(payload) as StoredSession;
  return { ...parsed, providerId };
}

/**
 * 哪些网盘的读写完全不需要共享隐藏窗口？
 *
 * 百度（/api/* 走 pan.baidu.com 的普通 HTTP）与移动云盘（凭据在 Authorization 头里，
 * Cookie 无关）都属于这类。只为它们跳过 restore —— 一次并发的阿里/夸克操作会在请求
 * 中途把窗口导航走，那正是百度上传曾经报 HTTP 403 的成因。
 */
function usesDirectHttpOnly(providerId: ProviderId): boolean {
  return providerId === "baidu" || providerId === "yun139";
}

/**
 * 「当前生效的会话」是一个整体：`loginProvider` / `activeSession` / `restoredSessionKey`
 * 必须**一次同步赋值**发布。
 *
 * 这三个字段以前是分开写的，中间还夹着 `await`（restore 里 `activeSession` 在导航**之前**
 * 赋值，`restoredSessionKey` 却在导航**之后**才赋值）。阿里云 restore 要刷新令牌 + 连续两次
 * 导航，窗口长达 1~2 秒；这期间任何并发的 `getActiveSessionPayload(别的账号键)` 都会读到
 * "新会话 + 旧 key" 的组合，于是 main.ts 把阿里云的凭据**写进了夸克账号的存储键**。
 * 2026-09-12 那次"夸克刚登录就频繁验证失败"就是这么来的：夸克键里躺着阿里云的会话，
 * 校验一读就报"本地会话数据无效"，而日志里只看得到一句 request_failed。
 */
function activateSession(providerId: ProviderId, key: string, session: StoredSession): void {
  loginProvider = providerId;
  activeSession = session;
  restoredSessionKey = key;
}

function forgetActiveSession(): void {
  loginProvider = null;
  activeSession = null;
  restoredSessionKey = null;
}

async function restoreProviderSessionUnlocked(providerId: ProviderId, payload: string, sessionKey?: string): Promise<StoredSession> {
  const key = sessionKey || providerId;
  loginLog("session_restore_start", { providerId, sessionKey: key, activeProvider: loginProvider, windowAvailable: Boolean(loginWindow && !loginWindow.isDestroyed()) });
  if (restoredSessionKey === key && loginWindow && !loginWindow.isDestroyed() && loginProvider === providerId) return activeSession as StoredSession;
  const session = JSON.parse(payload) as StoredSession;
  // 会话与账号必须对得上。写坏过的 sessions.json（夸克键里存着阿里云凭据）以前会一路走到
  // 请求阶段，最后以 HTTP 403「请重新登录」收场，看不出真正原因；这里直接失败，交给调用方
  // 按"登录失效"处理，用户看到的就是"请重新登录"这条能照做的提示。
  if (!sessionBelongsToProvider(payload, providerId)) throw new Error(`${providers[providerId].name}本地会话数据无效，请重新登录`);
  const window = ensureLoginWindow();
  if (providerId === "aliyun" && restoredSessionKey !== key) clearAliyunDriveCache(key);
  if (restoredSessionKey && restoredSessionKey !== key) await clearProviderSession(providerId);
  // 必须早于导航、且与 activeSession 同时发布，否则并发的 getActiveSessionPayload 会读到错配。
  activateSession(providerId, key, session);
  window.hide();
  for (const cookie of Array.isArray(session.cookies) ? session.cookies : []) {
    const domain = String(cookie.domain || "").replace(/^\./, ""); const name = String(cookie.name || ""); if (!domain || !name) continue;
    const path = String(cookie.path || "/");
    const url = `https://${domain}${path}`;
    // jar 里已有同名 HttpOnly cookie 时必须保持 HttpOnly：Chromium 会拒绝
    // "把 HttpOnly 覆盖成非 HttpOnly"，而且是**静默失败** —— 新值丢掉，接口继续
    // 用旧值，夸克就回 request_failed / "请重新登录"。保存的会话里这个标志一律是
    // false（cookieRecords），所以不查一下就等于每次恢复都可能白恢复。
    const existing = await window.webContents.session.cookies.get({ url, name }).catch(() => []);
    await window.webContents.session.cookies.set({ url, name, value: String(cookie.value || ""), domain: String(cookie.domain), path, secure: Boolean(cookie.secure), httpOnly: resolveHttpOnly(cookie.httpOnly, existing), expirationDate: typeof cookie.expirationDate === "number" ? cookie.expirationDate : undefined });
  }
  if (providerId === "aliyun" && session.accessToken) {
    // The official web client reads its auth object from this origin's local
    // storage. API requests alone work with the saved token, but the share
    // page otherwise redirects to sign-in before it can issue its signed call.
    // 阶段计时：这几步是阿里"读分享很慢"的全部嫌疑，分开记才不会把慢归错地方。
    const aliyunStartedAt = Date.now();
    await refreshAliyunSessionToken(session);
    const tokenRefreshedAt = Date.now();
    // ⚠️ **不等 load 事件**（曾经是 `await safeLoad(...)`，实测 signInLoadMs=3.7s）。
    // 在路由器这种弱 CPU 上，/sign/in 的完整加载要三四秒，可我们注入令牌只需要"文档已建立 +
    // 源正确"，页面资源加载与否跟 localStorage 能不能写没有任何关系。因此把导航**发出去就
    // 不等**，让它与下面的注入并行；注入完成后紧接着导航到分享页，顺带把这半截加载打断。
    // 「没到目标源就不写」由 injectAliyunWebToken 内部保证。
    void window.loadURL(sessionRestoreUrl(providerId)).catch(() => undefined);
    // ⚠️ 注入必须"等源正确 + 读回确认"：不等就写会落到 about:blank，令牌留不住，分享页
    // 于是又被踢回登录页（详见 injectAliyunWebToken 的注释）。
    const injected = await injectAliyunWebToken(window, session);
    const injectedAt = Date.now();
    if (!injected) loginLog("aliyun_web_token_failed", { stage: "restore", pagePath: pagePathOf(window) });
    // 这是一张**刚导航出来**的分享页：SPA 正在启动、列表请求马上就到，抓包时可以被动复用
    // 它（省掉一次整页重载）。页面是上一次读取留下的旧页时**不能**复用 —— 见
    // aliyunSharePagePristine 的注释（那正是"第二次刷新反而更慢"的原因）。
    aliyunSharePagePristine = true;
    await safeLoad(window, aliyunSharePageUrl);
    loginLog("aliyun_restore_timing", {
      tokenRefreshMs: tokenRefreshedAt - aliyunStartedAt,
      injectMs: injectedAt - tokenRefreshedAt,
      sharePageLoadMs: Date.now() - injectedAt,
      totalMs: Date.now() - aliyunStartedAt,
    });
  } else {
    await safeLoad(window, sessionRestoreUrl(providerId));
  }
  if (session.localStorage && Object.keys(session.localStorage).length) { await window.webContents.executeJavaScript(`(() => { const values = ${JSON.stringify(session.localStorage)}; for (const [key, value] of Object.entries(values)) localStorage.setItem(key, String(value)); })()`, true); await window.webContents.reload(); }
  loginLog("session_restore_done", { providerId, sessionKey: key, activeProvider: loginProvider, windowAvailable: Boolean(loginWindow && !loginWindow.isDestroyed()), cookieCount: session.cookies?.length || 0, hasAccessToken: Boolean(session.accessToken) });
  // 返回**本次真正生效的那个对象**（阿里云的令牌是在这里被就地刷新的），调用方不要再读
  // 全局 activeSession —— 并发时它可能已经被另一个账号的 restore 换掉了。
  return session;
}

async function captureIdentity(providerId: ProviderId): Promise<{ ok: boolean; accountName?: string; accessToken?: string; refreshToken?: string; driveId?: string; userName?: string; message?: string }> {
  if (!loginWindow || loginWindow.isDestroyed()) throw new Error("登录窗口不可用，请重新打开扫码窗口");
  const script = providerId === "baidu" ? `({ ok: true })` : providerId === "aliyun" ? `(async () => {
    const values = Object.entries(localStorage); const tokens = {}; for (const [key, value] of values) { if (/access.?token|refresh.?token/i.test(key) && value.length > 20) tokens[key] = value; let parsed = value; try { parsed = JSON.parse(value); } catch {} if (parsed && typeof parsed === "object") for (const [child, item] of Object.entries(parsed)) if (/access.?token|refresh.?token/i.test(child) && typeof item === "string") tokens[child] = item; }
    let accessToken = Object.entries(tokens).find(([key]) => /access.?token/i.test(key))?.[1]; let refreshToken = Object.entries(tokens).find(([key]) => /refresh.?token/i.test(key))?.[1];
    if (!accessToken && refreshToken) { const r = await fetch("https://api.aliyundrive.com/token/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh_token: refreshToken, grant_type: "refresh_token" }) }).then((x) => x.json()).catch(() => null); accessToken = r?.access_token; refreshToken = r?.refresh_token || refreshToken; }
    if (!accessToken) return { ok: false, message: "阿里云盘页面已打开，但未找到登录令牌，请扫码确认后再采集" };
    const response = await fetch("https://user.aliyundrive.com/v2/user/get", { method: "POST", headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" }, body: "{}" }).catch(() => null); const data = response ? await response.json().catch(() => ({})) : {};
    if (!response?.ok || data?.code) return { ok: false, message: data?.message || "阿里云盘登录状态验证失败" }; return { ok: true, accessToken, refreshToken, driveId: data?.default_drive_id, userName: data?.user_name, accountName: data?.user_name || data?.nick_name || "阿里云盘账号" };
  })()` : `(async () => { const response = await fetch("/account/info?lw=scan", { credentials: "include" }).catch(() => null); const data = response ? await response.json().catch(() => ({})) : {}; const user = data?.data || data?.result || data; const logged = Boolean(response?.ok && !data?.code && !data?.error && (user?.uid || user?.user_id || user?.nickname || user?.username)); return logged ? { ok: true, accountName: user?.nickname || user?.username || user?.user_name || "夸克网盘账号" } : { ok: false, message: "夸克网盘尚未完成登录，请扫码确认后再采集" }; })()`;
  return await loginWindow.webContents.executeJavaScript(script, true) as { ok: boolean; accountName?: string; accessToken?: string; refreshToken?: string; driveId?: string; userName?: string; message?: string };
}

export async function captureProviderSession(providerId: ProviderId): Promise<StoredSession> {
  if ((providerId === "aliyun" || providerId === "quark") && officialLogin?.providerId === providerId) {
    const session = await captureOfficialLogin(providerId);
    loginWindow?.hide();
    // 只按 providerId 登记，不假装已经绑到某个账号键上：真正的账号键要等
    // saveCapturedAccount 算出指纹、再由 syncCapturedRoot 的 restore 发布。
    // 这样"采集完成但还没保存"的这段时间里，任何 getActiveSessionPayload(账号键) 都是 null。
    activateSession(providerId, providerId, session);
    officialLogin = null;
    return session;
  }
  // 移动云盘的令牌在 Authorization 头里、不在 Cookie 里，而且已改为「粘贴凭据」登录，
  // 不存在可采集的登录窗口。凭据入口是 importYun139Credential，这里明确拒绝。
  if (providerId === "yun139") throw new Error("中国移动云盘不使用采集窗口，请用粘贴授权凭据的方式连接（importYun139Credential）");
  const domains = providers[providerId].domains; let cookies: unknown[] = []; let localStorage: Record<string, string> = {};
  if (loginWindow && !loginWindow.isDestroyed() && loginProvider === providerId) { const map = new Map<string, unknown>(); for (const domain of domains) for (const item of await loginWindow.webContents.session.cookies.get({ url: `https://${domain}/` })) map.set(`${item.domain}|${item.path}|${item.name}`, item); cookies = [...map.values()]; localStorage = await loginWindow.webContents.executeJavaScript("Object.fromEntries(Object.entries(window.localStorage))", true).catch(() => ({})); }
  else if (browser?.isConnected()) { const context = browser.contexts()[0]; cookies = await context.cookies(domains.map((domain) => `https://${domain}`)); const page = context.pages().find((candidate) => domains.some((domain) => candidate.url().includes(domain))); localStorage = page ? await page.evaluate(() => Object.fromEntries(Object.entries(window.localStorage))) : {}; }
  else throw new Error("请先点击“打开扫码窗口”，扫码完成后再采集账号");
  if (!cookies.length && !Object.keys(localStorage).length) throw new Error("当前浏览器中没有发现该网盘的登录会话，请扫码后再试");
  const identity = await captureIdentity(providerId);
  if (!identity.ok) {
    // 页面自己写着"设备数已满"时别报含糊的"尚未完成登录" —— 用户会以为是没扫上码，
    // 反复扫码到天荒地老（真因是登录位满了，扫码再多次也没用）。
    if (loginWindow && !loginWindow.isDestroyed()) {
      const limited = await deviceLimitNotice(loginWindow, providerId);
      if (limited) throw new Error(limited);
    }
    throw new Error(identity.message || `${providers[providerId].name}尚未完成登录，请扫码后再试`);
  }
  // Baidu's login state is verified over plain HTTP against /api/quota rather
  // than inside the shared window, so the check cannot be invalidated by a
  // concurrent task navigating that window to another provider's origin.
  if (providerId === "baidu") await baiduRequireLogin({ cookies: cookies as Array<Record<string, unknown>> });
  loginWindow?.hide(); const captured = { providerId, cookies: cookies as Array<Record<string, unknown>>, localStorage, ...identity }; activateSession(providerId, providerId, captured); return captured;
}

// Nothing calls `executeApi` any more: every Baidu request is now plain HTTP
// (see baiduWeb.ts) and Aliyun/Quark use providerRequest from the main process.
// It is gone rather than left dead, because a relative `fetch` inside the shared
// window is exactly the pattern that broke concurrent Baidu uploads - keeping a
// helper around would invite it back.

/**
 * 🔬 DEBUG-ONLY 探明端点：dump 登录窗口「全域名」cookie（含完整 value）+ 页面 URL + 存储键名。
 *
 * 历史用途：曾用来判断 AList 式「cookie 种子兑换令牌」路线是否可行（令牌种子
 * Os_SSo_Sid / RMKEY 可能落在 mail.10086.cn / feixin 等非 yun.139.com 域）。该路线已放弃，
 * 移动云盘改为粘贴 authorization（见 importYun139Credential），这里仅作通用排障保留。
 */
export async function debugDumpLoginWindowCookies(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { createdAt: Date.now() };
  try {
    const window = loginWindow && !loginWindow.isDestroyed() ? loginWindow : null;
    out.pageUrl = window ? window.webContents.getURL() : "(no window)";
    out.loginProvider = loginProvider ?? null;
    if (!window) return out;
    const all = await window.webContents.session.cookies.get({} as never);
    const cookies = Array.isArray(all) ? all : [];
    out.cookieCount = cookies.length;
    // 罗列每个 cookie 的 domain/name + 完整 value（value 是种子本体，需完整）。
    out.cookies = (cookies as unknown as Array<Record<string, unknown>>).map((c) => ({
      domain: c.domain,
      name: c.name,
      value: String(c.value ?? ""),
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
    }));
    // 高亮种子字段是否命中。
    const seedHits: Record<string, boolean> = {};
    for (const c of cookies as unknown as Array<Record<string, unknown>>) {
      const n = String(c.name ?? "");
      if (n === "Os_SSo_Sid" || n === "RMKEY") seedHits[n] = true;
    }
    out.seedHits = seedHits;

    // 扫描在页面存储（localStorage + sessionStorage）里找「pc: 形状」令牌候选，
    // 以及 Os_SSo_Sid / RMKEY / 手机号种子。AList 用户正是从 F12 的 Application →
    // 网页存储里手动复制这些值，我们自动化采集就是要把它们一并兜到。
    const storage = await window.webContents.executeJavaScript(
      `(() => {
        const result = { localStorage: {}, sessionStorage: {} };
        try { result.localStorage = Object.fromEntries(Object.entries(window.localStorage)); } catch {}
        try { result.sessionStorage = Object.fromEntries(Object.entries(window.sessionStorage)); } catch {}
        return result;
      })()`,
      true,
    ).catch(() => ({ localStorage: {}, sessionStorage: {} })) as { localStorage: Record<string, string>; sessionStorage: Record<string, string> };

    // 令牌候选：值形如 Basic base64(pc:手机号:...) 的字段名。
    const tokenCandidates: Array<{ where: string; key: string; looksLikeToken: boolean; len: number }> = [];
    const addCandidate = (where: string, map: Record<string, string>): void => {
      for (const [key, value] of Object.entries(map || {})) {
        const v = String(value ?? "");
        if (!v || v.length > 4096) continue;
        const looks = looksLikeYun139Authorization(v) || /^Basic\s+/i.test(v);
        if (!looks && !/Os_SSo_Sid|RMKEY/.test(key)) continue;
        tokenCandidates.push({ where, key, looksLikeToken: looks, len: v.length });
        // 种子值单独完整记录（它们是兑换 API 的入参）。
        if (key === "Os_SSo_Sid" || key === "RMKEY") {
          (out as Record<string, unknown>)[`seed_${key}`] = v;
        }
      }
    };
    addCandidate("localStorage", storage.localStorage);
    addCandidate("sessionStorage", storage.sessionStorage);

    // 手机号候选：cookie / 存储里形如 13x/15x/18x 开头的 11 位数字。
    const phoneCandidates = new Set<string>();
    const consider = (v: unknown): void => {
      const s = String(v ?? "");
      const m = /(^|[^\d])(1[3-9]\d{9})($|[^\d])/.exec(s);
      if (m && s.length <= 64) phoneCandidates.add(m[2]);
    };
    for (const c of cookies as unknown as Array<Record<string, unknown>>) consider(c.value);
    for (const v of Object.values(storage.localStorage)) consider(v);

    out.tokenCandidates = tokenCandidates.slice(0, 40);
    out.phoneCandidates = [...phoneCandidates].slice(0, 10);
    out.storageKeyCounts = { localStorage: Object.keys(storage.localStorage).length, sessionStorage: Object.keys(storage.sessionStorage).length };
    out.storageKeys = Object.keys(storage.localStorage);
    return out;
  } catch (error) {
    out.error = error instanceof Error ? error.message : String(error);
    return out;
  }
}

export type CreateShareInput = {
  file: RemoteItem;
  expireDays: number;
  isPublic: boolean;
  password?: string;
};

export type ProviderShare = { url: string; password?: string; shareId?: string };

function shareRecordsFrom(data: any): any[] {
  const candidates = [data?.list, data?.items, data?.data?.list, data?.data?.items, data?.data?.shares, data?.shares, data?.result, data?.data];
  return candidates.find((value) => Array.isArray(value)) || [];
}

function shareRecordStatus(item: any, expiry: ShareExpiry): ShareRecord["status"] {
  const raw = String(item?.status || item?.share_status || item?.state || "").toLowerCase();
  if (raw.includes("cancel") || raw === "0" || raw === "disabled" || item?.cancelled === true) return "canceled";
  // 移动云盘的失效标记是独立字段 `isOutLinkInvalid`（0 = 有效，非 0 = 已失效），
  // 不是 status 枚举 —— 用通用链取只会拿到空串，然后被下面兜底判成 active，
  // 结果就是一条早已过期的链接在界面上显示"进行中"。
  if (item?.isOutLinkInvalid !== undefined && Number(item.isOutLinkInvalid) !== 0) return "expired";
  if (raw.includes("expire") || item?.expired === true
    || (expiry.kind === "dated" && expiry.at !== undefined && new Date(expiry.at).getTime() <= Date.now())) return "expired";
  if (raw.includes("enable") || raw === "1" || raw === "active") return "active";
  // Baidu's active share records do not include an explicit status field.
  // A record returned by its official list endpoint is therefore active unless
  // the provider separately marks it canceled or expired above.
  return "active";
}

function mapShareRecord(providerId: ProviderId, accountId: string, item: any): ShareRecord {
  // 分享 ID 的字段名各家不同，且**必须取到真实值**：取不到就会退化成随机 UUID，
  // 界面上看着正常，点"取消分享"却会把一个不存在的 ID 发给服务端（静默失败）。
  // 移动云盘用的是 `linkID`，不在通用链里。
  const idKeys = providerId === "yun139" ? ["linkID", "share_id", "shareId"] : ["share_id", "shareId", "shareid", "id"];
  const id = shareValue(item, idKeys) || crypto.randomUUID();
  const urlValue = shareValue(item, ["share_url", "shareUrl", "url", "link"]);
  const url = urlValue ? assertOfficialShareUrl(providerId, urlValue) : undefined;
  const expiry = shareRecordExpiry(providerId, item);
  return {
    id,
    accountId,
    providerId,
    // 按网盘取各自真实的字段名：百度的 `name` 是 "0" 这类占位值，真实名字在
    // `typicalPath` 里（见 shareRecordFields.ts 的实测记录）。
    fileName: shareRecordFileName(providerId, item),
    url,
    // 提取码字段各家不同（百度 `passwd`、夸克 `passcode`、阿里 `share_pwd`），
    // 按网盘取，见 shareRecordFields.ts 的实测记录；取不到就是 undefined，
    // 界面显示"无提取码"，不编。
    password: shareRecordPassword(providerId, item),
    viewCount: shareRecordViewCount(providerId, item),
    // 创建时间字段名同样各家不同：移动云盘是 `ctTime`，形态是 `YYYYMMDDHHmmss`
    // 紧凑串（`20260904034537`），既不是秒也不是毫秒 —— 见 shareRecordDate 的说明。
    createdAt: shareRecordDate(providerId === "yun139"
      ? item?.ctTime ?? item?.createTime ?? item?.createdAt
      : item?.created_at || item?.create_time || item?.ctime || item?.createdAt),
    expiresAt: expiry.at,
    expiresKind: expiry.kind,
    expiresLongTerm: expiry.longTerm,
    status: shareRecordStatus(item, expiry),
  };
}

async function listBaiduShares(session: StoredSession, accountId: string): Promise<ShareRecord[]> {
  const context: BaiduContext = { session, accountKey: accountId };
  await assertProviderLoggedIn("baidu", context);
  const result = await baiduShareList(context);
  loginLog("share_list", { providerId: "baidu", httpStatus: result.status, errno: result.errno, itemCount: result.records?.length || 0, responseKeys: result.responseKeys?.slice(0, 20) });
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘分享记录获取失败：${result.errmsg || `HTTP ${result.status}`}`);
  return (result.records || []).map((item) => {
    const normalized = { ...item, share_url: item.share_url || item.link || (item.shorturl ? `https://pan.baidu.com/s/${item.shorturl}` : undefined), share_id: item.share_id || item.shareid };
    return mapShareRecord("baidu", accountId, normalized);
  });
}

/**
 * 阿里云盘「官方分享页」的登录态，和我们存下来的会话是**两套东西**。
 *
 * 分享记录只能由官方页面自己发出的那次签名请求读回来（直连被按客户端版本挡掉，见
 * 下面 listAliyunSharesFromOfficialPage 的注释）。而那个页面判断"有没有登录"看的是
 * **它自己源上的 `localStorage.token`**：本机保存的阿里会话里 7 个 Cookie 全在
 * `.aliyundrive.com` 域（对 www.alipan.com 不生效），`localStorage` 是空的 —— 所以
 * 页面上的令牌必须由我们每次恢复会话时**写进去**，而且必须确认真的写进去了。
 *
 * ⚠️ 三个实测结论（对照实验见 tmp-logos/probe-aliyun-web.mjs，用真实令牌跑真浏览器）：
 *   1. 页面启动时没有令牌 → 被重定向到 `/sign/in`，分享页不会发出列表请求；
 *   2. `loadURL` 一返回就写令牌 → **写不进去**：那一刻 /drive 的客户端跳转还没发生，
 *      注入要么撞上导航被丢弃，要么在几百毫秒后被登录页的启动脚本清掉；
 *   3. 等页面稳定（URL 不再变 + 文档 complete）再写，并隔一会儿读回确认 → 令牌留住、
 *      分享页正常发出列表请求。
 * 第 2 条就是"点了刷新却说阿里云盘登录失效、账号池里却显示已连接"的成因：失败只会
 * 表现为"页面被重定向到登录页"，而账号的接口凭据其实是好的（`user/get` 200 enabled、
 * 文件列表/下载/上传都正常）。
 */
const aliyunSharePageUrl = "https://www.alipan.com/drive/file/share?_f=tab";

/**
 * 官方分享页没进入登录态时的报错原文。
 *
 * 用词里**刻意**不含"登录已失效 / 请重新登录 / 未登录"：`looksLikeSessionError` 命中
 * 这些词就会把整个账号标成待重新登录（并落盘），而这时账号通常只是网页登录态没跟上，
 * 重新扫码是白费功夫，还会让账号池和提示自相矛盾。
 */
const aliyunSharePageNoLoginMessage = "阿里云盘官方分享页没有进入登录态，这次没有读到分享记录";

/** 只有"需要补令牌再试一次"这一类失败会用它，调用方据此区分，不必靠文本匹配。 */
class AliyunWebSessionError extends Error {}

/**
 * 隐藏窗口在读取中途**消失了**（被系统回收 / 渲染进程崩了）。
 *
 * ⚠️ 不单独识别的话，底层只会抛 `Cannot read properties of null (reading 'webContents')` ——
 * 用户看到的是一句毫无意义的英文，而且被当成"读取失败"直接结束（不会自愈）。
 * 2026-09-14 在低内存容器上实测到一次（4GB 内存跑着阿里 SPA，偶发被回收）。
 * 它是**可恢复**的：窗口重建 + 重新注入令牌即可，所以调用方收到它要重建窗口再试一次。
 */
class AliyunWindowGoneError extends Error {
  constructor() { super("阿里云盘的后台窗口被系统回收了，这次没有读到分享记录，请再刷新一次"); }
}

/** 隐藏窗口此刻还在不在。读取过程中它随时可能没，所有 loginWindow.xxx 之前都该过这一关。 */
function aliyunWindowGone(): boolean {
  return !loginWindow || loginWindow.isDestroyed();
}

/**
 * 设备 id 落在这个文件里。**必须落在数据卷上**，否则容器一重建就换个新身份、
 * 阿里那边又多一台设备 —— 那就白修了。
 *
 * ⚠️ 不能直接用 `app.getPath("userData")`：pwWindow 那个 facade 只读
 * `CLOUDBRIDGE_DATA_DIR`，而 compose 设的是 `DATA_DIR=/data`，于是它会解析到容器
 * **可写层**的 `/root/.cloudbridge/data`（容器重建即丢）。这里按 `server/config.ts`
 * 的同一套优先级取，保证两种形态都落在持久位置（桌面端没有这两个变量时回落到
 * facade 的 userData，也就是 `~/.cloudbridge/data`）。
 */
function aliyunDeviceIdFile(): string {
  const dir = process.env.CLOUDBRIDGE_DATA_DIR || process.env.DATA_DIR || app.getPath("userData");
  return join(dir, "aliyun-device-id");
}

/** 本机（整机一个）的阿里设备 id；没有就生成并落盘。幂等，见 electron/aliyunDevice.ts。 */
function aliyunDeviceId(): string {
  return ensureAliyunDeviceId(aliyunDeviceIdFile());
}

/**
 * 把 accessToken 包成官方网页认的那个 localStorage 结构（字段名与网页自己写的一致），
 * **并把设备身份 `cna` 一起钉上**。
 *
 * 为什么要带 `cna`：它是阿里认「设备身份」的唯一依据（请求头 `x-device-id` 与它逐字相等，
 * 2026-09-19 用 `scripts/aliyun-device-probe.cjs` 跑真浏览器 + 真令牌实测）。不钉的话，
 * 浏览器档案每重建一次（容器重启 / `relaunchBrowser()` 自愈 / `clearProviderSession` 清 storage）
 * 网页就自己生成一个新的 → 阿里那边多登记一台设备；攒满 10 台就把网页顶到 `/drive/exceed`，
 * 「我的分享」永远读不到记录。详见 `electron/aliyunDevice.ts` 顶部的实测表格。
 */
function aliyunWebTokenScript(session: StoredSession, deviceId: string): string {
  const token = {
    token_type: "Bearer",
    access_token: String(session.accessToken || ""),
    refresh_token: String(session.refreshToken || ""),
    expires_in: 7200,
    expire_time: new Date(Date.now() + 7200_000).toISOString(),
  };
  return `(() => { try { localStorage.setItem("token", ${JSON.stringify(JSON.stringify(token))}); localStorage.setItem(${JSON.stringify(ALIYUN_DEVICE_STORAGE_KEY)}, ${JSON.stringify(deviceId)}); } catch (error) {} return String((localStorage.getItem("token") || "").length); })()`;
}

/**
 * 一次读回「令牌原文 + 设备 id」。
 * 注入后的读回校验与"能不能直接接着用"的早返回判断都走它 —— 分成两句要多一个往返，
 * 而这台弱 CPU 上每个往返都是实打实的耗时。
 */
function aliyunWebReadbackScript(): string {
  return `(() => { let token = ""; let device = ""; try { token = localStorage.getItem("token") || ""; device = localStorage.getItem(${JSON.stringify(ALIYUN_DEVICE_STORAGE_KEY)}) || ""; } catch (error) {} return JSON.stringify({ token, device }); })()`;
}

/** 解析上面那句的返回值；页面还没就绪时按"什么都没有"处理。 */
function parseAliyunWebReadback(raw: unknown): { token: string; deviceId: string | null } {
  try {
    const parsed = JSON.parse(String(raw || "")) as { token?: unknown; device?: unknown };
    return { token: String(parsed.token || ""), deviceId: parseAliyunDeviceId(typeof parsed.device === "string" ? parsed.device : null) };
  } catch {
    return { token: "", deviceId: null };
  }
}

function pagePathOf(window: BrowserWindow): string {
  try { return new URL(window.webContents.getURL()).pathname; } catch { return "[无效URL]"; }
}

/**
 * 窗口是不是正停在「登录设备超限」那张兜底拦截页上（阿里是 `/drive/exceed`）。
 *
 * 为什么要单独判它：那张页是**上一次导航的快照**。用户跑去别的设备上退掉旧设备后它就过时了，
 * 可页面自己不会重载 —— 于是任何"看当前页面正文/看 localStorage 还在就直接早返回"的优化，
 * 都会把这个过时结论一直沿用下去。
 * 2026-09-14 实测：退掉 8 台设备后重试仍报「已登录设备 10」，200ms 就返回，永远不会自己恢复；
 * 唯一的解法就是**重新导航一次**再看。所以这个判断专门用来否决早返回。
 */
function parkedOnDeviceLimitPage(window: BrowserWindow): boolean {
  return /^\/drive\/exceed/i.test(pagePathOf(window));
}

/**
 * 读回页面上的网页登录态：令牌（含 JWT 过期时间）+ **设备 id**。
 *
 * 为什么要连设备 id 一起读：钉住设备身份靠的就是"页面上这个值等于我们落盘的那个"。
 * 只看令牌还在就直接早返回的话，一个被清掉 `cna` 的页面会被当成"登录态良好"，
 * 而它下一次导航就会让阿里登记一台新设备（正是本文件反复强调的那个名额泄漏）。
 */
async function readAliyunWebLogin(window: BrowserWindow): Promise<{ present: boolean; expiresAt: number; deviceId: string | null }> {
  const raw = await window.webContents.executeJavaScript(aliyunWebReadbackScript(), true).catch(() => "") as string;
  const { token: rawToken, deviceId } = parseAliyunWebReadback(raw);
  if (!rawToken) return { present: false, expiresAt: 0, deviceId };
  try {
    const token = JSON.parse(rawToken) as { access_token?: string };
    const part = String(token.access_token || "").split(".")[1] || "";
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as { exp?: number };
    return { present: true, expiresAt: typeof claims.exp === "number" ? claims.exp * 1000 : 0, deviceId };
  } catch {
    return { present: true, expiresAt: 0, deviceId };
  }
}

/**
 * 等页面到达"可以写 localStorage 的状态"。
 *
 * 要解决的是**同一个问题的两次踩坑**：
 *   1. `loadURL` 一返回就写 → 写不进去（那一刻文档可能还是 about:blank，或 /drive 的客户端
 *      跳转还没发生），所以不能不看一眼就写；
 *   2. 旧判据要求"URL 连续两次不变 **且** `document.readyState === "complete"`" → 阿里
 *      /sign/in 与 /drive 是**持续加载**的 SPA（首屏之后还有懒加载 / 长轮询），readyState
 *      长时间停在 loading，于是每次注入都**白等满 4s 超时**（2026-09-14 打点实测
 *      `settleWaitMs=4139`，而同一次写入是 wrote:928 kept:928 一次成功的）。
 *
 * 现在的判据只问一件事：**当前文档的源是不是目标域**。理由：
 *   - `localStorage` 按源存放，写到 about:blank 或别的域等于白写 → 所以必须等源对了；
 *   - 同源内部的客户端跳转（/drive → /sign/in）**不会**动 localStorage，URL 变不变无所谓；
 *   - `executeJavaScript` 能在这个文档里跑起来，本身就说明文档已经可写。
 * 令牌被 /sign/in 的启动脚本清掉这种真正的风险，由注入后的"读回确认 + 最多 3 轮"兜住。
 */
const aliyunWebOriginPattern = /(^|\.)alipan\.com$/i;

async function waitForAliyunPageSettled(window: BrowserWindow, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let stable = 0;
  while (Date.now() < deadline) {
    const host = await window.webContents.executeJavaScript(`location.host`, true).catch(() => null) as string | null;
    if (host && aliyunWebOriginPattern.test(host)) {
      stable += 1;
      if (stable >= 2) return true;
    } else {
      stable = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  // 返回 false 表示"还没到目标源"。调用方**不要**在这种情况下写入：写到 about:blank 或
  // 别的域等于白写，还会让 kept 检查白跑一轮。
  return false;
}

/**
 * 写入**令牌 + 设备 id**，隔 600ms 读回确认；被登录页清掉就重来一轮。
 * 返回是否两样都真的留住了。
 */
async function injectAliyunWebToken(window: BrowserWindow, session: StoredSession): Promise<boolean> {
  const deviceId = aliyunDeviceId();
  const script = aliyunWebTokenScript(session, deviceId);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const settledStartedAt = Date.now();
    const ready = await waitForAliyunPageSettled(window);
    const settledAt = Date.now();
    // 还没到目标源（还在 about:blank / 被重定向在路上）就别写：写了也留不住，
    // 而"留不住"会把这一轮白白算成一次注入失败。
    if (!ready) {
      loginLog("aliyun_web_token_not_ready", { attempt, pagePath: pagePathOf(window) });
      continue;
    }
    const wrote = await window.webContents.executeJavaScript(script, true).catch(() => 0) as number;
    const wroteAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const raw = await window.webContents.executeJavaScript(aliyunWebReadbackScript(), true).catch(() => "") as string;
    const kept = parseAliyunWebReadback(raw);
    loginLog("aliyun_web_token_injected", { attempt, wrote, kept: kept.token.length, deviceId, deviceKept: kept.deviceId, pagePath: pagePathOf(window), settleWaitMs: settledAt - settledStartedAt, writeMs: wroteAt - settledAt, readbackMs: Date.now() - wroteAt });
    // ⚠️ 两个条件缺一不可：令牌留住了、设备 id 却被网页换回它自己生成的那个，
    // 下一次导航照样会在阿里那边多登记一台设备（名额就是这么被吃掉的）。
    if (kept.token.length > 100 && kept.deviceId === deviceId) return true;
  }
  return false;
}

/**
 * 读阿里的官方分享记录前，确认/补回网页登录态。
 *
 * 每次都要查：隐藏窗口是四家共用的，任何一次别的 restore 都可能把阿里的网页登录态抹掉
 * （`clearProviderSession` 会清当前页面所在源的 localStorage），而 `restoreProviderSessionUnlocked`
 * 在"同一个会话键"时会直接早返回 —— 那个早返回不会再注入令牌，于是后面的分享读取会一次
 * 接一次地失败，看起来就像账号坏了。令牌还剩不到 5 分钟就当作需要换。
 */
async function ensureAliyunWebSession(session: StoredSession, options: { force?: boolean } = {}): Promise<void> {
  const window = loginWindow && !loginWindow.isDestroyed() ? loginWindow : null;
  if (!window) return;
  if (!options.force) {
    const current = await readAliyunWebLogin(window);
    // ⚠️ 三个早返回条件缺一不可：
    //   1. 令牌还在且没快过期（省掉一次刷新 + 导航）；
    //   2. **窗口没有停在「设备超限」拦截页上** —— 那张页是上次导航的快照，用户退掉旧设备后
    //      它就过时了，而页面不会自己重载。少了这一条，用户退完设备回来重试仍然被判"超限"
    //      （2026-09-14 实测：退掉 8 台后依旧报"已登录设备 10"，200ms 返回，永不恢复）；
    //   3. **页面上的设备 id 就是我们落盘的那个** —— 少了这一条，一个被清掉 `cna` 的页面
    //      会被当成"登录态良好"，下一次导航就让阿里多登记一台设备（名额泄漏）。
    if (current.present && current.expiresAt > Date.now() + 300_000 && current.deviceId === aliyunDeviceId() && !parkedOnDeviceLimitPage(window)) return;
  }
  // 网页要的是**新鲜**的访问令牌，先刷新一次；刷新令牌本身被作废才是真的需要重新登录。
  if (session.refreshToken && !(await refreshAliyunSessionToken(session))) {
    throw new Error(`${providers.aliyun.name}登录已失效，请重新登录`);
  }
  await safeLoad(window, sessionRestoreUrl("aliyun"));
  const injected = await injectAliyunWebToken(window, session);
  // 「登录设备数已满」时令牌**注入是成功的**（2026-09-14 实测 wrote:928 kept:928），
  // 页面却停在 `/drive/exceed` —— 只看注入结果永远发现不了，唯一可信的是页面正文那句话。
  // 命中就立刻给可行动的报错，别让它退化成一连串"分享记录获取失败"。
  const limited = await deviceLimitNotice(window, "aliyun");
  if (limited) throw new Error(limited);
  if (!injected) {
    loginLog("aliyun_web_token_rejected", { pagePath: pagePathOf(window) });
    throw new AliyunWebSessionError(aliyunSharePageNoLoginMessage);
  }
}

/**
 * 阿里分享列表只能靠页面自己发的那次请求（纯 HTTP 直连被阿里按客户端版本挡掉：
 * 2026-09-12 实测 `POST api.aliyundrive.com/adrive/v3/share_link/list` 在
 * x-canary / UA / referer 等 10 组头下全是 HTTP 403 `Forbidden`，而同令牌的
 * `/v2/user/get` 是 200 —— 不是登录态问题，别再试图"优化"成直连）。
 *
 * ⚠️⚠️ 等待窗口必须给足 —— 5s 太短（2026-09-14 在低配主机容器里实测）：
 * 实测环境是 2 核 / 4GB 的低配小主机，注入令牌后分享页要 **11~16s** 才发出 `share_link/list`
 * （SPA 冷启动 + 弱 CPU，期间还叠着别的网盘请求）。旧实现是 5s × 2，两次都在请求
 * 发出前就放弃 → 日志里两次 `capture_missed` 后报"官方分享页未发出记录请求"，
 * 可**同一时刻服务端其实已经看到那个请求了**（`yun139_sniffer_*` 里有记录）。
 * 这就是用户看到的「阿里云盘分享记录获取失败」。
 *
 * 所以：每次尝试都重新导航、各给足时间（25s + 20s = 上限 45s），实测两轮都能抓到；
 * 抓到时 `aliyun_share_list_captured` 会记下真实耗时，下次要调就看那一行。
 */
const aliyunShareListTimeoutMs = 25_000;
const aliyunShareListReloadTimeoutMs = 20_000;
const aliyunShareListAttempts = 2;

/**
 * 复用"restore 已经导航好的分享页"时的被动等待窗口。
 *
 * restore 的最后一步就是导航到 `/drive/file/share`，SPA 已经在启动，只是那次请求发出时我们
 * 还没 attach debugger 抓不到。第一次尝试因此**不再重新导航**，只监听 —— 省掉一次整页冷启动
 * （2026-09-14 实测重新导航那次要 3.8s）。窗口给 6s：实测 SPA 冷启动到发请求约 3.5~3.8s。
 * 等不到（说明请求早在 attach 之前就发过了）就退回下面"重新导航"的老路，正确性不受影响。
 */
const aliyunShareListPassiveTimeoutMs = 6_000;

/**
 * 隐藏窗口当前这张阿里分享页**是不是刚导航出来、还没被用过**（复用它的唯一前提）。
 *
 * ⚠️⚠️ 只判断"页面现在停在 `/drive/file/share`"是不够的 —— 两种页面在 URL 上长得一模一样：
 *   1. **刚导航出来的新页**：SPA 正在启动，列表请求马上就到 → 被动监听 1.5s 就能抓到；
 *   2. **上一次读取留下的旧页**：那次请求早发完了，而 SPA 的列表请求**每次文档加载只发一次**，
 *      再等它永远不会来 → 白等满窗口（6s）后才退回重载（3.2s）。
 *
 * 2026-09-14 实测（`aliyun_share_timing`）：`restoreMs=3516 / listMs=1569`（restore 刚导航过）
 * 对 `restoreMs=1 / listMs=9405`（页面是旧的，即**第二次刷新**）。
 * 也就是说**第二次点「刷新官方记录」比第一次还慢 4 秒** —— 用户报的"刷新太慢"就是它。
 *
 * 复位时机：任何一次抓取尝试一结束就置回 false（那张页已经用掉了）。
 */
let aliyunSharePagePristine = false;

/** 设备上限的匹配与文案统一在文件上方的 `deviceLimitPattern` / `deviceLimitMessage`。 */

/**
 * 兜底：**在页面自己的 JS 上下文里**发一次分享列表请求（不用主进程直连）。
 *
 * 为什么这条有机会通、而主进程直连被 403 挡死（见上方注释）：请求的 Origin /
 * Referer / Cookie 天然都是 `www.alipan.com`，令牌也直接取页面自己的
 * `localStorage.token` —— 阿里只认自家网页端。
 *
 * 更关键的是：它**完全不依赖 SPA 路由**。页面停在 `/drive/exceed` 这类兜底路由时
 * （2026-09-14 实测：卡在那儿就永远不发 `share_link/list`，重载也未必恢复），
 * 这条路径照样能发出请求，所以它是这类失败的正解，不是可选项。
 */
async function aliyunSharesFromPageFetch(window: BrowserWindow): Promise<{ status: number; data: any } | undefined> {
  const script = `(async () => {
    try {
      let token = {};
      try { token = JSON.parse(localStorage.getItem("token") || "{}"); } catch (error) {}
      const access = String((token && token.access_token) || "");
      if (!access) return JSON.stringify({ __err: "页面 localStorage 里没有 access_token" });
      const response = await fetch("https://api.aliyundrive.com/adrive/v3/share_link/list", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + access },
        body: JSON.stringify({ limit: 100, order_by: "created_at", order_direction: "DESC" }),
      });
      const text = await response.text();
      return JSON.stringify({ __status: response.status, __body: text.slice(0, 40000) });
    } catch (error) {
      return JSON.stringify({ __err: String((error && error.message) || error) });
    }
  })()`;
  const raw = await window.webContents.executeJavaScript(script, true).catch(() => `{"__err":"executeJavaScript 失败"}`);
  try {
    const parsed = JSON.parse(String(raw || "{}")) as { __status?: number; __body?: string; __err?: string };
    if (parsed.__err) {
      loginLog("aliyun_share_list_page_fetch", { ok: false, reason: parsed.__err });
      return undefined;
    }
    const status = parsed.__status || 0;
    const data = JSON.parse(parsed.__body || "{}");
    loginLog("aliyun_share_list_page_fetch", {
      ok: status >= 200 && status < 300,
      httpStatus: status,
      itemCount: shareRecordsFrom(data).length,
      pagePath: pagePathOf(window),
      pageText: await windowPageText(window),
      responseKeys: Object.keys(data || {}).slice(0, 20),
    });
    return { status, data };
  } catch {
    loginLog("aliyun_share_list_page_fetch", { ok: false, reason: "响应不是 JSON" });
    return undefined;
  }
}

async function listAliyunSharesFromOfficialPage(): Promise<any> {
  if (!loginWindow || loginWindow.isDestroyed()) throw new Error("阿里云盘后台会话不可用，请重新登录");
  // 首选：直接在页面上下文里发请求 —— 秒级、不依赖 SPA 路由，也不会卡在
  // `/drive/exceed` 那种"页面永远不发请求"的状态里。失败（被挡 / 没令牌）再退回
  // 下面"等页面自己发请求"的老路。
  const pageFetchStartedAt = Date.now();
  const direct = await aliyunSharesFromPageFetch(loginWindow);
  const pageFetchMs = Date.now() - pageFetchStartedAt;
  if (direct && direct.status >= 200 && direct.status < 300 && !direct.data?.code) {
    loginLog("share_list", { providerId: "aliyun", httpStatus: direct.status, itemCount: shareRecordsFrom(direct.data).length, viaPageFetch: true, pageFetchMs, responseKeys: Object.keys(direct.data || {}).slice(0, 20) });
    return direct.data;
  }
  loginLog("aliyun_page_fetch_missed", { pageFetchMs, httpStatus: direct?.status, code: direct?.data?.code, pagePath: pagePathOf(loginWindow) });
  // 页面此刻往往已经停在「登录设备超限」拦截页（restore 结束时就停在它上面）。CDP 那条路
  // 要等重新导航 + 设备巡检才认出来（2026-09-14 实测 6.8s），先看一眼正文就能整轮省掉 ——
  // 重载不会让超限的账号变得可读，白等只是让用户多盯 6 秒。
  const limitedNow = await deviceLimitNotice(loginWindow, "aliyun");
  if (limitedNow) throw new Error(limitedNow);
  const debuggerClient = loginWindow.webContents.debugger;
  const shareListPattern = /\/adrive\/v3\/share_link\/list(?:\?|$)/;
  let attached = false;
  try {
    await debuggerClient.attach("1.3");
    attached = true;
    await debuggerClient.sendCommand("Network.enable", { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 10_000_000 });
    await debuggerClient.sendCommand("Network.setCacheDisabled", { cacheDisabled: true });
    let captured: { status: number; data: any } | undefined;
    for (let pageAttempt = 1; pageAttempt <= aliyunShareListAttempts && !captured; pageAttempt += 1) {
      const observedRequests: Array<{ path: string; status: number; type: string }> = [];
      let responseListener: ((_event: Electron.Event, method: string, params: { requestId?: string; type?: string; response?: { url?: string; status?: number }; request?: { url?: string; headers?: Record<string, string> } }) => void) | undefined;
      let shareRequest: { id: string; status: number } | undefined;
      // 官方网页端这次请求**带了哪些头**（只记头名，不记值 —— 值里有令牌）。
      // 用途：判断"将来能不能由主进程直连"。2026-09-12 直连实验里 10 组头全被 403 挡下，
      // 但那份清单是**猜出来**的；这里记的是网页端真实发的，一比对就知道还缺哪个
      // （若只是某个可计算的签名头，就能把这条链路从 3s 压到 0.3s）。
      let shareRequestHeaderNames = "";
      let stopWatcher: (() => void) | undefined;
      let deviceLimitHit = false;
      const attemptStartedAt = Date.now();
      // 第一次尝试复用 restore 刚导航出来的分享页（见 aliyunShareListPassiveTimeoutMs）：
      // 只监听、不重新导航。⚠️ **三个条件缺一不可**，尤其 `aliyunSharePagePristine` ——
      // 只看"页面停在分享页"会把上一次读取留下的旧页也当成可复用，那条路必然白等满窗口
      // （SPA 每次文档加载只发一次列表请求），比直接重载还慢（实测 9.4s vs 3.2s）。
      const reuseCurrentPage = pageAttempt === 1
        && aliyunSharePagePristine
        && /^\/drive\/file\/share\/?$/.test(pagePathOf(loginWindow!));
      // 不管这次是"被动复用"还是"重新导航"，这张页在这次尝试之后都算用过了。
      aliyunSharePagePristine = false;
      const attemptTimeoutMs = reuseCurrentPage
        ? aliyunShareListPassiveTimeoutMs
        : pageAttempt === 1 ? aliyunShareListTimeoutMs : aliyunShareListReloadTimeoutMs;
      try {
        captured = await new Promise<{ status: number; data: any }>((resolve, reject) => {
          const timeoutMs = attemptTimeoutMs;
          const timeout = setTimeout(() => reject(new Error("未捕获官方分享列表请求")), timeoutMs);
          // 「登录设备超限」拦截页会让 SPA 一直不发分享请求：每 3s 看一眼页面文字，命中就
          // 立刻失败（否则白等 25s/45s，用户只看到一个说不清原因的失败）。
          const deviceWatch = setInterval(() => {
            void windowPageText(loginWindow!).then((text) => {
              if (!deviceLimitPattern.test(text)) return;
              deviceLimitHit = true;
              reject(new Error(deviceLimitMessage("aliyun")));
            });
          }, 3_000);
          stopWatcher = () => { clearTimeout(timeout); clearInterval(deviceWatch); };
          responseListener = (_event, method, params) => {
            if (method === "Network.requestWillBeSent" && params.request?.url && shareListPattern.test(params.request.url)) {
              shareRequestHeaderNames = Object.keys(params.request.headers || {}).sort().join(",");
            }
            if (method === "Network.responseReceived" && params.response?.url) {
              let path = "[无效URL]";
              try { path = new URL(params.response.url).pathname; } catch { /* diagnostics only */ }
              if (/share/i.test(path)) observedRequests.push({ path, status: params.response.status || 0, type: params.type || "unknown" });
              if (params.requestId && shareListPattern.test(params.response.url)) {
                shareRequest = { id: params.requestId, status: params.response.status || 0 };
                return;
              }
            }
            if (method !== "Network.loadingFinished" || !params.requestId || params.requestId !== shareRequest?.id) return;
            const request = shareRequest;
            void (async () => {
              let lastError: unknown;
              for (let attempt = 0; attempt < 8; attempt += 1) {
                try {
                  const body = await debuggerClient.sendCommand("Network.getResponseBody", { requestId: request.id }) as { body?: string; base64Encoded?: boolean };
                  const text = body.base64Encoded ? Buffer.from(body.body || "", "base64").toString("utf8") : body.body || "{}";
                  stopWatcher!();
                  // 记下"页面从导航到发出列表请求"真实用了多久 —— 这个耗时决定了等待窗口
                  // 该给多大，下次再有人报"没反应"就看这一行（别再靠猜）。
                  loginLog("aliyun_share_list_captured", { attempt: pageAttempt, elapsedMs: Date.now() - attemptStartedAt, httpStatus: request.status, requestHeaderNames: shareRequestHeaderNames });
                  resolve({ status: request.status, data: JSON.parse(text) });
                  return;
                } catch (error) {
                  lastError = error;
                  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100 * (attempt + 1)));
                }
              }
              stopWatcher?.();
              reject(lastError instanceof Error ? lastError : new Error("阿里云盘官方分享记录响应不可读取"));
            })();
          };
          debuggerClient.on("message", responseListener);
          // 复用当前页面时不导航（见 reuseCurrentPage）；否则重新导航一次。实测两种卡法都见过：
          //   1. 页面正常落在 `/drive/file/share`，只是 SPA 冷启动慢（11~16s 才发请求）→ 靠窗口够长；
          //   2. 页面落在 `/drive/exceed`（登录设备超限拦截页）→ 永远不会发请求，重载也救不回来，
          //      由上面的 deviceWatch 立刻识破（`deviceLimitHit`）并抛出可行动的报错。
          if (reuseCurrentPage) {
            loginLog("aliyun_share_list_reuse_page", { attempt: pageAttempt, pagePath: pagePathOf(loginWindow!) });
          } else {
            const url = `${aliyunSharePageUrl}&_cb=${Date.now()}_${pageAttempt}`;
            void loginWindow!.loadURL(url).catch((error: unknown) => {
              if (!(error instanceof Error) || !error.message.includes("ERR_ABORTED")) reject(error);
            });
          }
        });
      } catch (error) {
        const pageUrl = loginWindow.webContents.getURL();
        let pagePath = "[无效URL]";
        try { pagePath = new URL(pageUrl).pathname; } catch { /* diagnostics only */ }
        loginLog("aliyun_share_list_capture_missed", {
          attempt: pageAttempt,
          reason: error instanceof Error ? safeLoginError(error) : "unknown",
          pagePath,
          pageText: await windowPageText(loginWindow),
          observedRequests: observedRequests.slice(-12),
        });
        // 页面已被重定向到登录页时，第二次尝试必然同样失败（页面里的令牌已失效），
        // 再空等一轮超时只会让用户白等；直接交给调用方去补令牌重试。
        // ⚠️ 这里**不能**写成"登录已失效，请重新登录" —— 网页登录态没建立起来不等于
        // 账号失效，那样说会把账号标成待重新登录，界面还会自相矛盾。
        if (/^\/(sign|login)/i.test(pagePath)) throw new AliyunWebSessionError(aliyunSharePageNoLoginMessage);
        // 设备超限是**账号状态**问题：重试/重载都不会好，所以立刻把可行动的原因抛出去，
        // 不要退化成"官方分享页未发出记录请求，请稍后重试"（那句话对用户毫无用处）。
        if (deviceLimitHit) throw new Error(deviceLimitMessage("aliyun"));
        if (pageAttempt === aliyunShareListAttempts) throw new Error("阿里云盘官方分享页未发出记录请求，请稍后重试");
      } finally {
        if (responseListener) debuggerClient.removeListener("message", responseListener);
        if (stopWatcher) stopWatcher();
      }
    }
    if (!captured) throw new Error("阿里云盘官方分享页未发出记录请求，请稍后重试");
    loginLog("share_list", { providerId: "aliyun", httpStatus: captured.status, itemCount: shareRecordsFrom(captured.data).length, responseKeys: Object.keys(captured.data || {}).slice(0, 20) });
    if (captured.status < 200 || captured.status >= 300 || captured.data?.code) throw new Error(captured.data?.message || `HTTP ${captured.status}`);
    return captured.data;
  } finally {
    if (attached && debuggerClient.isAttached()) await debuggerClient.sendCommand("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => undefined);
    if (attached && debuggerClient.isAttached()) debuggerClient.detach();
  }
}

async function listAliyunShares(accountId: string): Promise<ShareRecord[]> {
  try {
    const data = await listAliyunSharesFromOfficialPage();
    return shareRecordsFrom(data).map((item) => mapShareRecord("aliyun", accountId, item));
  } catch (error) {
    // 网页登录态类失败要**原样上抛**：调用方会据此补一次令牌再重试。裹成"分享记录获取
    // 失败"就把可补救的信息淹没了。
    if (error instanceof AliyunWebSessionError) throw error;
    // 窗口在读取过程中被回收：翻译成可重试的明确报错，别把 Node 的
    // "Cannot read properties of null (reading 'webContents')" 原样端给用户。
    if (error instanceof AliyunWindowGoneError) throw error;
    if (aliyunWindowGone() || /Cannot read propert(?:y|ies) of (null|undefined)/.test(error instanceof Error ? error.message : "")) {
      loginLog("aliyun_share_window_gone", { reason: error instanceof Error ? safeLoginError(error) : "unknown" });
      throw new AliyunWindowGoneError();
    }
    const message = error instanceof Error ? error.message : "未知错误";
    throw new Error(`阿里云盘分享记录获取失败：${message}`);
  }
}

/**
 * 阿里的"恢复会话 + 抓包"必须**整段独占**隐藏窗口。
 *
 * 抓包期间任何一次别的 restore 都会把窗口导航走，请求就再也抓不到（与 2026-09-11
 * 百度上传 403 同源）。串行刷新时碰不到，但多个账号并行刷新必然互相踩 —— 于是把锁
 * 提到整段流程外面：刷新变快，但不能变得不可靠。
 */
async function listAliyunSharesExclusively(sessionPayload: string, accountId: string): Promise<ShareRecord[]> {
  return await withRestoreLock(async () => {
    const startedAt = Date.now();
    const session = await restoreProviderSessionUnlocked("aliyun", sessionPayload, accountId);
    const restoredAt = Date.now();
    // 每次读之前都确认网页登录态还在（restore 命中同一个会话键时会早返回、不会再注入）。
    await ensureAliyunWebSession(session);
    const ensuredAt = Date.now();
    try {
      const records = await listAliyunShares(accountId);
      loginLog("aliyun_share_timing", { restoreMs: restoredAt - startedAt, ensureMs: ensuredAt - restoredAt, listMs: Date.now() - ensuredAt, totalMs: Date.now() - startedAt, ok: true });
      return records;
    } catch (error) {
      loginLog("aliyun_share_timing", { restoreMs: restoredAt - startedAt, ensureMs: ensuredAt - restoredAt, listMs: Date.now() - ensuredAt, totalMs: Date.now() - startedAt, ok: false, reason: error instanceof Error ? safeLoginError(error) : "unknown" });
      // 窗口被系统回收（低内存主机上跑阿里 SPA 偶发）：重建窗口 + 重新注入令牌再试一次。
      // restoreProviderSessionUnlocked 的"同一会话键就早返回"**要求窗口还活着**，窗口已经没了，
      // 所以这次调用必然走完整流程 —— ensureLoginWindow() 会把窗口重新建出来。
      if (error instanceof AliyunWindowGoneError) {
        loginLog("aliyun_share_window_gone_retry", {});
        const rebuilt = await restoreProviderSessionUnlocked("aliyun", sessionPayload, accountId);
        await ensureAliyunWebSession(rebuilt, { force: true });
        const afterRebuild = await listAliyunShares(accountId);
        loginLog("aliyun_share_timing", { stage: "window-gone-retry", totalMs: Date.now() - startedAt, ok: true });
        return afterRebuild;
      }
      // 页面确实被踢到登录页了：补一次令牌再试一遍。整段在 restore 独占锁里，补令牌的
      // 导航不会和别家的请求互相踩。
      if (!(error instanceof AliyunWebSessionError)) throw error;
      loginLog("aliyun_share_list_login_redirect", { pagePath: "retry-after-token-refresh" });
      const retryStartedAt = Date.now();
      await ensureAliyunWebSession(session, { force: true });
      const retry = await listAliyunShares(accountId);
      loginLog("aliyun_share_timing", { stage: "retry", retryMs: Date.now() - retryStartedAt, totalMs: Date.now() - startedAt, ok: true });
      return retry;
    }
  });
}

async function listQuarkShares(session: StoredSession, accountId: string): Promise<ShareRecord[]> {
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", _page: "1", _size: "100", _order_field: "created_at", _order_type: "desc", _fetch_total: "1", _fetch_notify_follow: "1", _filter: "all", _share_type: "0,1" });
  const result = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/share/mypage/detail?${query}`, { method: "GET", headers: { accept: "application/json, text/plain, */*" } }, session);
  if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`夸克网盘分享记录获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  return shareRecordsFrom(result.data).map((item) => mapShareRecord("quark", accountId, item));
}

/**
 * 移动云盘的"我的分享"。
 *
 * 与百度同类：凭据在 `Authorization` 头里，主进程直连即可，**不需要**唤醒隐藏窗口
 * （见 usesDirectHttpOnly）。返回的条目字段名各家不同，映射交给 shareRecordFields.ts。
 */
async function listYun139Shares(sessionPayload: string, accountId: string): Promise<ShareRecord[]> {
  const session = sessionFromPayload("yun139", sessionPayload);
  const items = await yun139ListShares(yun139ContextFrom(session, accountId));
  // 分享列表的响应字段名在版本间变过，第一次接到真实数据时把键名记进日志，
  // 下次映射对不上时能直接从日志看出是哪个字段改了（与百度 share_list 同样的做法）。
  loginLog("share_list", { providerId: "yun139", itemCount: items.length, responseKeys: Object.keys(items[0] || {}).slice(0, 24) });
  return items.map((item) => mapShareRecord("yun139", accountId, item));
}

/**
 * 读取"我的分享"。四家各走一条路径：
 *   百度  纯 HTTP，完全不碰隐藏窗口。
 *   夸克  纯 Cookie 的 HTTP —— 2026-09-12 实测直连 `share/mypage/detail` 就返回列表，
 *         不必先为它打开隐藏窗口（省掉一次导航 + 页面加载）；失败再退回老路径。
 *   阿里  只能靠页面自己发的请求，因此独占窗口，见 listAliyunSharesExclusively。
 *   移动  纯 HTTP，凭据在 Authorization 头里（与百度同类），同样不碰隐藏窗口。
 * 会话一律从传入的 payload 解析，不再读全局 `activeSession`：并行刷新时那个全局变量
 * 可能已被另一个账号的 restore 覆盖，拿错账号的令牌比慢更糟。
 */
export async function listProviderShares(providerId: ProviderId, sessionPayload: string, accountId: string): Promise<ShareRecord[]> {
  if (providerId === "baidu") return await listBaiduShares(sessionFromPayload(providerId, sessionPayload), accountId);
  if (providerId === "yun139") return await listYun139Shares(sessionPayload, accountId);
  if (providerId === "aliyun") return await listAliyunSharesExclusively(sessionPayload, accountId);
  try {
    return await listQuarkShares(sessionFromPayload(providerId, sessionPayload), accountId);
  } catch (error) {
    loginLog("share_list_direct_failed", { providerId, message: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
    await restoreProviderSession(providerId, sessionPayload, accountId);
    return await listQuarkShares(sessionFromPayload(providerId, sessionPayload), accountId);
  }
}

export async function cancelProviderShare(providerId: ProviderId, shareId: string, sessionPayload: string, accountId: string): Promise<boolean> {
  if (providerId === "baidu") {
    const context: BaiduContext = { session: sessionFromPayload(providerId, sessionPayload), accountKey: accountId };
    await assertProviderLoggedIn("baidu", context);
    const result = await baiduShareCancel(context, shareId);
    loginLog("share_cancel", { providerId: "baidu", httpStatus: result.status, errno: result.errno });
    if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘取消分享失败：${result.errmsg || `HTTP ${result.status}`}`);
    return true;
  }
  if (providerId === "yun139") {
    // 与百度同类：纯 HTTP，不碰隐藏窗口（唤醒它反而会给并发任务机会把它导航走）。
    const context = yun139ContextFrom(sessionFromPayload(providerId, sessionPayload), accountId);
    await yun139CancelShare(context, [shareId]);
    loginLog("share_cancel", { providerId: "yun139", shareIdPresent: Boolean(shareId) });
    return true;
  }
  const session = await restoreProviderSession(providerId, sessionPayload, accountId);
  await cancelShareViaHttp(providerId, session, [shareId]);
  return true;
}

/**
 * 阿里 / 夸克的取消分享请求。地址与请求体形状抽在这里，是因为**单条取消**与
 * **一键批量取消**两个入口都要用：各写一份的话，哪天接口地址变了只会改到其中一处。
 *
 * 阿里一次只收一个 `share_id`（所以调用方传单元素数组）；夸克的 `share_ids` 是数组，
 * 能把一批一次发完（`cancelProviderShares` 就是靠这个省掉 N 次往返）。
 */
const aliyunShareCancelUrl = "https://api.aliyundrive.com/adrive/v2/share_link/cancel";
const quarkShareDeleteUrl = "https://drive-pc.quark.cn/1/clouddrive/share/delete?pr=ucpro&fr=pc&uc_param_str=";

async function cancelShareViaHttp(providerId: ProviderId, session: StoredSession, shareIds: string[]): Promise<void> {
  const url = providerId === "aliyun" ? aliyunShareCancelUrl : quarkShareDeleteUrl;
  const body = providerId === "aliyun" ? { share_id: shareIds[0] } : { share_ids: shareIds };
  const result = await providerRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, session);
  if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`${providers[providerId].name}取消分享失败：${result.data?.message || `HTTP ${result.response.status}`}`);
}

/** 批量取消里单条失败的原文，界面负责把它翻成「发生了什么 + 为什么 + 怎么办」。 */
export type ShareCancelBatchResult = {
  canceled: string[];
  failures: Array<{ shareId: string; message: string }>;
};

const cancelFailureMessage = (error: unknown): string => (error instanceof Error ? error.message : "未知错误");

/** 按官方单次上限切片；空数组不产生分片。 */
function chunkShareIds(ids: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += size) chunks.push(ids.slice(index, index + size));
  return chunks;
}

/** 移动云盘 `delOutLink` 单次上限（`yun139CancelShare` 内部也会拦，这里切好分片不让它报错）。 */
const yun139CancelBatchLimit = 50;

/**
 * 一次取消**同一个账号**下的一批分享 ——「一键取消失效分享」背后那一步。
 *
 * 与 `cancelProviderShare` 的差别只有两点，但都很要紧：
 *
 * 1. **会话只恢复一次**。阿里/夸克走 `restoreProviderSession`（要独占隐藏窗口导航，单次 1~2 秒），
 *    逐条调用会为每条分享重新导航一遍：清 20 条过期分享就要等 40 秒。这里 restore 一次，
 *    整批共用同一份会话。
 * 2. **能整批发就整批发**：移动云盘 `delOutLink` 收 `linkIDs` 数组（上限 50）、夸克
 *    `share/delete` 收 `share_ids` 数组 —— 都是一次请求。但整批请求失败时**必须逐条重试**：
 *    服务端遇到"其中一条 ID 已经被删/不合法"的反应往往是整批失败，不重试就会因为一条脏数据
 *    把另外 49 条一起留在列表里。
 *
 * 百度 / 阿里没有可用的批量入参（阿里一次只收一个 `share_id`），只能是循环；百度的
 * bdstoken 在 `baiduWeb.ts` 里按账号缓存，所以循环的额外开销只有每次请求本身。
 *
 * ⚠️ 登录态失效**必须抛出**（不能塞进 failures 当普通失败）：main.ts 靠这个异常把账号标成
 * expired。所以 `assertProviderLoggedIn` / `restoreProviderSession` 都在 try 之外调用。
 */
export async function cancelProviderShares(providerId: ProviderId, shareIds: string[], sessionPayload: string, accountId: string): Promise<ShareCancelBatchResult> {
  const ids = shareIds.filter((id) => typeof id === "string" && id.trim());
  if (!ids.length) return { canceled: [], failures: [] };

  if (providerId === "baidu") {
    const context: BaiduContext = { session: sessionFromPayload(providerId, sessionPayload), accountKey: accountId };
    await assertProviderLoggedIn("baidu", context);
    const canceled: string[] = [];
    const failures: ShareCancelBatchResult["failures"] = [];
    for (const shareId of ids) {
      try {
        const result = await baiduShareCancel(context, shareId);
        // 与单条取消同一套判据：HTTP 2xx + errno 0 才算真取消。
        if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘取消分享失败：${result.errmsg || `HTTP ${result.status}`}`);
        canceled.push(shareId);
      } catch (error) {
        failures.push({ shareId, message: cancelFailureMessage(error) });
      }
    }
    loginLog("share_cancel_batch", { providerId, requested: ids.length, canceled: canceled.length, failed: failures.length });
    return { canceled, failures };
  }

  if (providerId === "yun139") {
    // 与百度同类：纯 HTTP，不碰隐藏窗口（唤醒它反而会给并发任务机会把它导航走）。
    const context = yun139ContextFrom(sessionFromPayload(providerId, sessionPayload), accountId);
    const canceled: string[] = [];
    const failures: ShareCancelBatchResult["failures"] = [];
    for (const chunk of chunkShareIds(ids, yun139CancelBatchLimit)) {
      try {
        await yun139CancelShare(context, chunk);
        canceled.push(...chunk);
      } catch {
        for (const shareId of chunk) {
          try {
            await yun139CancelShare(context, [shareId]);
            canceled.push(shareId);
          } catch (error) {
            failures.push({ shareId, message: cancelFailureMessage(error) });
          }
        }
      }
    }
    loginLog("share_cancel_batch", { providerId, requested: ids.length, canceled: canceled.length, failed: failures.length });
    return { canceled, failures };
  }

  const session = await restoreProviderSession(providerId, sessionPayload, accountId);
  const canceled: string[] = [];
  const failures: ShareCancelBatchResult["failures"] = [];
  // 夸克支持整批；先整批发，被拒再逐条定位是哪一个 ID 有问题。
  if (providerId === "quark") {
    try {
      await cancelShareViaHttp(providerId, session, ids);
      loginLog("share_cancel_batch", { providerId, requested: ids.length, canceled: ids.length, failed: 0, batched: true });
      return { canceled: ids, failures: [] };
    } catch (error) {
      loginLog("share_cancel_batch_fallback", { providerId, requested: ids.length, message: cancelFailureMessage(error).slice(0, 200) });
    }
  }
  for (const shareId of ids) {
    try {
      await cancelShareViaHttp(providerId, session, [shareId]);
      canceled.push(shareId);
    } catch (error) {
      failures.push({ shareId, message: cancelFailureMessage(error) });
    }
  }
  loginLog("share_cancel_batch", { providerId, requested: ids.length, canceled: canceled.length, failed: failures.length });
  return { canceled, failures };
}

/**
 * 网盘侧的文件/目录 ID：百度列表给的是 `providerMeta.fsId`，阿里/夸克/移动云给
 * `fileId`，都没有时退回本地 id。**凡是拿"某项的网盘侧 ID"都必须走这里** ——
 * 2026-09-14 上传文件夹时踩到：上传路径只读 `providerMeta.fileId`，百度恒为空，
 * 于是每个新建目录都报「创建文件夹后未能获取到目录 ID」。
 */
function providerItemId(file: RemoteItem): string {
  return String(file.providerMeta?.fileId || file.providerMeta?.fsId || file.id);
}

function shareFileId(file: RemoteItem): string {
  return providerItemId(file);
}

function shareValue(data: any, keys: string[]): string | undefined {
  const sources = [data, data?.data, data?.result, data?.share, data?.data?.data, data?.data?.share];
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  return undefined;
}

function assertOfficialShareUrl(providerId: ProviderId, value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${providers[providerId].name}接口未返回官方分享链接`);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${providers[providerId].name}接口返回了无效分享链接`); }
  const allowed = providerId === "baidu"
    ? ["pan.baidu.com"]
    : providerId === "aliyun"
      ? ["www.alipan.com", "alipan.com", "www.aliyundrive.com", "aliyundrive.com"]
      : providerId === "yun139"
        // 移动云盘分享链接是 `https://yun.139.com/shareweb/#/w/i/<linkID>`；短链域名
        // share-kd-njs.yun.139.com 也在 providers 的 domains 白名单里，一并放行。
        ? ["yun.139.com", "share-kd-njs.yun.139.com"]
        : ["pan.quark.cn"];
  if (url.protocol !== "https:" || !allowed.includes(url.hostname.toLowerCase())) throw new Error(`${providers[providerId].name}接口返回的分享链接不是官方域名`);
  return url.toString();
}

async function createBaiduShare(input: CreateShareInput, context: BaiduContext): Promise<ProviderShare> {
  assertShareDaysSupported(input.expireDays, "百度网盘");
  const result = await baiduShareCreate(context, { fileId: shareFileId(input.file), expireDays: input.expireDays, password: input.password });
  // 百度的失败响应经常只有 errno 没有 errmsg（period 越界就是 HTTP 200 + errno 2），
  // 只打印 HTTP 状态码会得到一句毫无信息量的"HTTP 200"，所以 errno 必须带上。
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘分享失败：${result.errmsg || (typeof result.errno === "number" ? `errno ${result.errno}` : `HTTP ${result.status}`)}`);
  const returnedUrl = result.link || (result.shorturl ? `https://pan.baidu.com/s/${result.shorturl}` : undefined);
  return { url: assertOfficialShareUrl("baidu", returnedUrl), password: result.share_pwd || input.password, shareId: result.shareid ? String(result.shareid) : undefined };
}

async function createAliyunShare(input: CreateShareInput, session: StoredSession, accountKey: string): Promise<ProviderShare> {
  assertShareDaysSupported(input.expireDays, "阿里云盘");
  if (!session.accessToken) throw new Error("阿里云盘登录令牌不存在，请重新登录");
  const driveId = String(input.file.providerMeta?.driveId || await resolveAliyunDriveId(session, accountKey));
  const expiration = input.expireDays > 0 ? new Date(Date.now() + input.expireDays * 86400_000).toISOString() : null;
  const body = { drive_id: driveId, file_id_list: [shareFileId(input.file)], expiration, ...(input.password ? { share_pwd: input.password } : {}) };
  const result = await providerRequest("https://api.aliyundrive.com/adrive/v2/share_link/create", { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(body) }, session);
  // 阿里有两类响应单看字面无法定位，2026-09-11 实测对照后补上中文提示：
  //   code/message 都是 Forbidden —— 有效期超出上限（180 天必现）、或该位置不支持创建分享
  //   SharelinkCreateExceedDailyLimit —— 当日创建分享次数已达上限（大量文件批量分享会撞到）
  // 文件级错误（如 FileShareNotAllowed / InvalidParameter.FileIdList）语义已足够明确，按原样透出。
  if (!result.response.ok || result.data?.code) {
    const code = String(result.data?.code || "");
    const detail = result.data?.message || `HTTP ${result.response.status}`;
    const hint = code === "Forbidden" && detail === "Forbidden"
      ? "（有效期超出该网盘上限，或该文件/目录不支持创建分享）"
      : code === "SharelinkCreateExceedDailyLimit"
        ? "（该网盘当日可创建的分享数量已达上限，请次日再试）"
        : "";
    throw new Error(`阿里云盘分享失败：${detail}${hint}`);
  }
  const url = shareValue(result.data, ["share_url", "shareUrl", "url"]);
  return { url: assertOfficialShareUrl("aliyun", url), password: shareValue(result.data, ["share_pwd", "sharePWD", "sharePwd"]) || input.password, shareId: shareValue(result.data, ["share_id", "shareId"]) };
}

function randomQuarkPasscode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (value) => alphabet[value % alphabet.length]).join("");
}

async function createQuarkShare(input: CreateShareInput, session: StoredSession): Promise<ProviderShare> {
  // 时长/权限/提取码 → 夸克枚举的参数映射见 shareParams.ts（有单测覆盖，别再内联改回去）。
  const { urlType, expiredType, passcode } = quarkShareParams({ expireDays: input.expireDays, isPublic: input.isPublic, password: input.password, randomPasscode: randomQuarkPasscode });
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000" });
  const body: Record<string, unknown> = { fid_list: [shareFileId(input.file)], title: input.file.name, url_type: urlType, expired_type: expiredType };
  if (passcode) body.passcode = passcode;
  loginLog("share_create_quark", { urlType, expiredType, requestedDays: input.expireDays, passcodeProvided: Boolean(passcode) });
  const created = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/share?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify(body) }, session);
  if (!providerResponseSucceeded(created.response, created.data)) throw new Error(`夸克网盘分享失败：${created.data?.message || `HTTP ${created.response.status}`}`);
  const taskSync = created.data?.data?.task_sync;
  let shareId = shareValue(taskSync?.task_resp, ["share_id", "shareId"]) || shareValue(created.data, ["share_id", "shareId"]);
  if (!shareId) {
    const taskId = shareValue(created.data, ["task_id", "taskId"]);
    if (taskId) shareId = shareValue(await waitForQuarkTask(session, taskId), ["share_id", "shareId"]);
  }
  if (!shareId) throw new Error("夸克网盘分享接口未返回分享任务 ID");
  const detail = await providerRequest("https://drive-pc.quark.cn/1/clouddrive/share/password?" + new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "" }), { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ share_id: shareId }) }, session);
  if (!providerResponseSucceeded(detail.response, detail.data)) throw new Error(`夸克网盘获取分享链接失败：${detail.data?.message || `HTTP ${detail.response.status}`}`);
  const url = shareValue(detail.data, ["share_url", "shareUrl", "url"]);
  // 以接口回传的 passcode 为准，避免把"用户填了但其实没生效"的提取码展示出去。
  const returnedPasscode = shareValue(detail.data, ["passcode", "share_pwd", "sharePwd", "password"]);
  loginLog("share_create_quark_done", { passcodeReturned: Boolean(returnedPasscode), urlType });
  return { url: assertOfficialShareUrl("quark", url), password: returnedPasscode || passcode, shareId };
}

/**
 * 移动云盘的分享创建。
 *
 * 提取码由服务端生成（接口没有自定义密码字段），所以**不做** customPassword 承诺；
 * 有效期只有 永久 / 1 / 7 天（官方没有 30 天，见 shareParams.ts 的 YUN139_SHARE_DAY_OPTIONS）。
 */
async function createYun139Share(input: CreateShareInput, session: StoredSession, accountKey: string): Promise<ProviderShare> {
  assertYun139ShareDaysSupported(input.expireDays);
  const created = await yun139CreateShare(yun139ContextFrom(session, accountKey), {
    fileId: shareFileId(input.file),
    fileName: input.file.name,
    expireDays: input.expireDays,
    isPublic: input.isPublic,
    isFolder: input.file.type === "folder",
  });
  loginLog("share_create_yun139_done", { expireDays: input.expireDays, isPublic: input.isPublic, passwordPresent: Boolean(created.password), shareIdPresent: Boolean(created.shareId) });
  return { url: assertOfficialShareUrl("yun139", created.url), password: created.password, shareId: created.shareId };
}

export async function createProviderShare(providerId: ProviderId, input: CreateShareInput, sessionPayload?: string, sessionKey?: string): Promise<ProviderShare> {
  loginLog("share_create_start", { providerId, sessionKey: sessionKey || providerId, fileIdPresent: Boolean(input.file.id), expireDays: input.expireDays, isPublic: input.isPublic });
  let result: ProviderShare;
  if (providerId === "baidu") {
    // Baidu shares are created over plain HTTP, so the shared window is left
    // alone - restoring it would only give a concurrent task the chance to
    // move it mid-request.
    const context: BaiduContext = { session: sessionFromPayload(providerId, sessionPayload || ""), accountKey: sessionKey || providerId };
    await assertProviderLoggedIn("baidu", context);
    result = await createBaiduShare(input, context);
  } else if (providerId === "yun139") {
    // 移动云盘同理：凭据在 Authorization 头里，主进程直连，不必唤醒隐藏窗口。
    const session = sessionPayload ? sessionFromPayload(providerId, sessionPayload) : activeSession || { providerId } as StoredSession;
    result = await createYun139Share(input, session, sessionKey || providerId);
  } else {
    const session = sessionPayload ? await restoreProviderSession(providerId, sessionPayload, sessionKey) : activeSession || { providerId } as StoredSession;
    result = providerId === "aliyun"
      ? await createAliyunShare(input, session, sessionKey || providerId)
      : await createQuarkShare(input, session);
  }
  loginLog("share_create_done", { providerId, urlHost: new URL(result.url).hostname, shareIdPresent: Boolean(result.shareId), passwordPresent: Boolean(result.password) });
  return result;
}

export async function listProviderFiles(providerId: ProviderId, parentId: string, sessionPayload?: string, sessionKey?: string, providerParentId?: string): Promise<RemoteItem[]> {
  loginLog("files_list_start", { providerId, parentId, hasSessionPayload: Boolean(sessionPayload), sessionKey: sessionKey || providerId, providerParentIdPresent: Boolean(providerParentId) });
  const accountKey = sessionKey || providerId;
  const isRootPath = parentId === "root" || parentId === "/";
  // File listing is read-only and can use the saved Baidu web session
  // directly. Do not restore/load a hidden BrowserWindow just to fetch the
  // directory; that was the source of the long startup delay.
  if (providerId === "baidu" && sessionPayload) {
    const session = JSON.parse(sessionPayload) as StoredSession;
    return await listBaiduFilesDirect(session, parentId, accountKey);
  }
  // 移动云盘同理：凭据在会话里，接口在主进程直连，列目录不必唤醒隐藏窗口。
  if (providerId === "yun139" && sessionPayload) {
    return await listYun139Files(JSON.parse(sessionPayload) as StoredSession, parentId, accountKey, providerParentId);
  }
  // 会话一律用 restore 返回的那个对象，不再读全局 activeSession：并发刷新时那个全局变量
  // 可能已经被另一个账号的 restore 覆盖，拿别的账号的令牌去请求本网盘只会得到 403。
  const restored = sessionPayload ? await restoreProviderSession(providerId, sessionPayload, sessionKey) : null;
  if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) throw new Error(`请先登录${providers[providerId].name}，再打开文件管理`);
  if (providerId === "baidu") {
    // Only reachable when no session payload was supplied; the normal path
    // returns above without touching the window at all.
    const session = restored || activeSession || { providerId } as StoredSession;
    await assertProviderLoggedIn(providerId, { session, accountKey });
    return await listBaiduFilesDirect(session, parentId, accountKey);
  }
  if (providerId === "aliyun") {
    const session: StoredSession = restored || activeSession || { providerId };
    // The renderer uses "/" for the root path; Aliyun's API requires "root".
    const folderId = isRootPath ? "root" : providerParentId || folderIds.get(`${accountKey}:${parentId}`) || parentId;
    const driveId = await resolveAliyunDriveId(session, accountKey);
    const params = new URLSearchParams({
      jsonmask: "next_marker,items(name,file_id,drive_id,type,size,created_at,updated_at,category,file_extension,parent_file_id,mime_type,starred,thumbnail,url,streams_info,content_hash,user_tags,user_meta,trashed,video_media_metadata,video_preview_metadata,sync_meta,sync_device_flag,sync_flag,punish_flag)",
    });
    const body = {
      parent_file_id: folderId,
      drive_id: driveId,
      fields: "*",
      image_thumbnail_process: "image/resize,w_400/format,jpeg",
      image_url_process: "image/resize,w_1920/format,jpeg",
      limit: 200,
      order_by: "updated_at",
      order_direction: "DESC",
      url_expire_sec: 14400,
      video_thumbnail_process: "video/snapshot,t_0,f_jpg,ar_auto,w_800",
    };
    const result = await providerRequest(`https://api.aliyundrive.com/adrive/v3/file/list?${params}`, { method: "POST", headers: { authorization: `Bearer ${String(session.accessToken || "")}`, "content-type": "application/json" }, body: JSON.stringify(body) }, session);
    if (!result.response.ok || result.data.code) throw new Error(result.data.message || "阿里云盘文件列表请求失败，请重新登录");
    return (result.data.items || []).map((item: Record<string, unknown>) => {
      const id = String(item.file_id || crypto.randomUUID());
      const name = String(item.name || "未命名文件");
      const path = isRootPath ? "/" + name : parentId + "/" + name;
      if (item.type === "folder") folderIds.set(`${accountKey}:${path}`, id);
      return { id, accountId: accountKey, parentId, name, type: item.type === "folder" ? "folder" : "file", size: typeof item.size === "number" ? item.size : undefined, modifiedAt: typeof item.updated_at === "string" ? item.updated_at : undefined, providerMeta: { path, fileId: id, driveId: String(item.drive_id || driveId) } };
    });
  }
  const session: StoredSession = restored || activeSession || { providerId }; const folderId = isRootPath ? "0" : providerParentId || folderIds.get(`${accountKey}:${parentId}`) || parentId; const q = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000", pdir_fid: folderId, _page: "1", _size: "100", _sort: "file_name:asc" }); const result = await providerRequest("https://drive-pc.quark.cn/1/clouddrive/file/sort?" + q, { headers: { accept: "application/json, text/plain, */*" } }, session); if (!result.response.ok || (result.data.code && result.data.code !== 200)) throw new Error(result.data.message || "夸克网盘文件列表请求失败，请重新登录"); const list = Array.isArray(result.data.data?.list) ? result.data.data.list : Array.isArray(result.data.list) ? result.data.list : null; if (!list) throw new Error("夸克网盘返回了未知的文件列表结构，请检查登录 Cookie 是否有效"); const items = list; return items.map((item: Record<string, unknown>) => { const id = String(item.fid || item.file_fid || item.file_id || crypto.randomUUID()); const name = String(item.file_name || item.name || "未命名文件"); const folder = item.file_type === 0 || item.type === "folder" || item.dir === 1; const path = isRootPath ? "/" + name : parentId + "/" + name; if (folder) folderIds.set(`${accountKey}:${path}`, id); return { id, accountId: accountKey, parentId, name, type: folder ? "folder" : "file", size: typeof item.size === "number" ? item.size : undefined, modifiedAt: typeof item.updated_at === "string" ? item.updated_at : undefined, providerMeta: { path, fileId: id } }; });
}

export type ProviderAccountInfoResult = {
  /** 归一化后的字节数（字段口径见 providerQuota.ts）；接口没给出可用数字时为 null。 */
  storage: AccountStorage | null;
  /** 归一化后的会员等级（字段口径见 providerMembership.ts）；该网盘不提供或读不到时为 null。 */
  membership: AccountMembership | null;
  /**
   * 请求过程中被改写过的会话（阿里会刷新 access token、把选中的盘写回 driveId，
   * 移动云盘会在令牌临近过期时续期）。只有真的变了才带出来，免得每次刷新都重写一次
   * sessions.json（那是 DPAPI 加密写盘，没必要为没变化的会话付这个成本）。
   */
  sessionPayload?: string;
};

/** 会话里那些"可能被一次读操作顺手改写"的字段，用来判断要不要回写。 */
function storageSessionFingerprint(session: StoredSession): string {
  return [session.accessToken, session.refreshToken, session.driveId, session.defaultDriveId, session.resourceDriveId, session.backupDriveId, session.personalCloudHost].join("|");
}

/**
 * 读一个账号的「总容量 / 已用容量」与「会员等级」。
 * 容量字段见 `providerQuota.ts`，会员枚举见 `providerMembership.ts`。
 *
 * 刻意**不**走 `restoreProviderSession`：这些接口都只需要 Cookie 或 Bearer 头，
 * 没必要把共享的隐藏窗口导航过去。restore 一次要 1~2 秒（阿里还要先刷新令牌再连续两次
 * 导航），而侧栏那个数字是跟着账号列表一起出现的，慢一步就留一段空窗；更麻烦的是，
 * 一次并发的 restore 会把窗口从阿里/夸克正在进行的操作下载走。
 *
 * **容量与会员是两种重要性的信息**：容量失败按原来的样子抛出去（界面显示"读取失败"），
 * 会员读失败只留一条日志、返回 null —— 一个等级标志不该把容量条一起拖成错误态。
 */
export async function providerAccountInfo(providerId: ProviderId, payload: string, accountKey: string): Promise<ProviderAccountInfoResult> {
  const session = sessionFromPayload(providerId, payload);
  const before = storageSessionFingerprint(session);
  const finish = (storage: AccountStorage | null, membership: AccountMembership | null): ProviderAccountInfoResult => ({
    storage,
    membership,
    sessionPayload: storageSessionFingerprint(session) === before ? undefined : JSON.stringify(session),
  });
  /** 会员读取的统一收口：失败留日志、返回"没读到"，绝不往上抛。 */
  const readMembershipSafely = async (read: () => Promise<AccountMembership | null>): Promise<AccountMembership | null> => {
    try {
      return await read();
    } catch (error) {
      loginLog("account_membership_failed", {
        providerId,
        accountId: accountKey,
        message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      });
      return null;
    }
  };

  if (providerId === "baidu") {
    const quota = await baiduQuota(session);
    if (quota.errno === -6) throw new Error("百度网盘登录已失效，请重新登录");
    if (quota.status < 200 || quota.status >= 300) throw new Error(quota.errmsg || `百度网盘容量接口返回 HTTP ${quota.status}`);
    const membership = await readMembershipSafely(async () => {
      const uinfo = await baiduUinfo(session);
      return uinfo.status >= 200 && uinfo.status < 300 ? normalizeProviderMembership(providerId, uinfo.profile) : null;
    });
    return finish(normalizeProviderStorage(providerId, quota), membership);
  }
  if (providerId === "yun139") {
    // 会员等级：官方网页端没有这个接口（能力位 membership=false），所以不再多发一次请求。
    const context: Yun139Context = { session, accountKey };
    return finish(normalizeProviderStorage(providerId, await yun139QuotaDetail(context)), null);
  }
  if (providerId === "aliyun") {
    if (!session.accessToken) throw new Error("阿里云盘会话缺少 access token，请重新登录");
    // 取**文件列表用的那个盘**（资源库）的容量：备份盘是另一份用量（实测两盘 used 不同），
    // 显示备份盘的会让用户对不上自己在这个界面里看到的文件。
    const driveId = await resolveAliyunDriveId(session, accountKey);
    const result = await providerRequest(
      "https://api.aliyundrive.com/v2/drive/get",
      { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify({ drive_id: driveId }) },
      session,
    );
    if (!result.response.ok || result.data?.code) throw new Error(result.data?.message || "阿里云盘容量读取失败，请重新登录");
    // 会员：`/business/v1.0/users/vip/info` 是官方前端 bundle 里那个接口。
    // ⚠️ 用**调用时刻**的 session.accessToken —— 上面 resolveAliyunDriveId 可能刚把令牌转过。
    const membership = await readMembershipSafely(async () => {
      const vip = await providerRequest(
        "https://api.aliyundrive.com/business/v1.0/users/vip/info",
        { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: "{}" },
        session,
      );
      return vip.response.ok ? normalizeProviderMembership(providerId, vip.data) : null;
    });
    return finish(normalizeProviderStorage(providerId, result.data), membership);
  }
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", fetch_subscribe: "true" });
  const result = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/member?${query}`, { headers: { accept: "application/json, text/plain, */*" } }, session);
  const envelope = result.data || {};
  if (!result.response.ok || (typeof envelope.status === "number" && envelope.status !== 200)) throw new Error(envelope.message || "夸克网盘容量读取失败，请重新登录");
  // 夸克的会员枚举 `member_type` 就在这同一份响应里（信封 data），不用再发一次请求。
  return finish(normalizeProviderStorage(providerId, envelope), normalizeProviderMembership(providerId, envelope));
}

export type ProviderFileOperation = "delete" | "mkdir" | "rename" | "copy";
export type ProviderFileMutationInput = {
  path: string;
  newPath?: string;
  newName?: string;
  fileId?: string;
  driveId?: string;
  parentFileId?: string;
  targetDriveId?: string;
  targetPath?: string;
  fileIds?: string[];
  paths?: string[];
  newNames?: string[];
};

export type ProviderUploadInput = {
  filePath: string;
  fileName?: string;
  parentId?: string;
  parentPath?: string;
  taskId?: string;
};

export type UploadProgress = {
  phase: "preparing" | "hashing" | "uploading" | "committing" | "downloading";
  uploadedBytes: number;
  totalBytes: number;
  partIndex?: number;
  partCount?: number;
  // Whole-file completion, supplied by the transfer that owns this file. A
  // transfer may download once and upload to several targets, so the caller
  // cannot derive this from upload bytes alone.
  filePercent?: number;
  // Which row of the persisted task plan this progress belongs to. Multi-file
  // uploads report it so the task centre can attach the progress to the right
  // row instead of to whichever row happens to be first.
  planFileId?: string;
  // Bytes pulled from the source provider during the download phase, plus the
  // measured average rate. Reported only for "downloading" and throttled, so the
  // UI can show a live speed without a setState per chunk.
  downloadedBytes?: number;
  bytesPerSecond?: number;
};

type UploadProgressCallback = (progress: UploadProgress) => void;

type LocalUploadFile = {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
};

const uploadPartSize = 10 * 1024 * 1024;
// Cadence for progress freed from inside a single part upload. A throttled Baidu
// account spends ~20 s on one 10 MB part (measured 0.48 MB/s on 2026-09-12), so
// without these the bar sits still long enough to look broken. 250 ms matches
// the download path's cadence, so the IPC volume is unchanged.
const uploadProgressIntervalMs = 250;

function localUploadFile(filePath: string, fileName?: string): LocalUploadFile {
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error("选择的路径不是普通文件");
  return { path: filePath, name: fileName || basename(filePath), size: stat.size, modifiedAt: Math.floor(stat.mtimeMs / 1000) };
}

function readLocalPart(file: LocalUploadFile, offset: number, size: number): Buffer {
  const handle = openSync(file.path, "r");
  try {
    const buffer = Buffer.allocUnsafe(size);
    const bytesRead = readSync(handle, buffer, 0, size, offset);
    if (bytesRead !== size) throw new Error("读取本地文件不完整");
    return buffer;
  } finally {
    closeSync(handle);
  }
}

function uploadPartBytes(file: LocalUploadFile, offset: number, size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(readLocalPart(file, offset, size));
  return bytes;
}

// Hashing a file used to run as a single synchronous loop over every part,
// which blocked the Electron main process for the whole read (tens of seconds
// for a multi-gigabyte transfer) and stalled every other IPC request behind it —
// the file manager appeared frozen while a transfer was hashing. Reading with
// async I/O and yielding between parts keeps the rest of the app responsive.
async function localPartHashes(file: LocalUploadFile, partSize: number, reportProgress?: UploadProgressCallback): Promise<{ md5: string[]; contentMd5: string; sha1: string; parts: Array<{ offset: number; size: number }> }> {
  const wholeMd5 = createHash("md5");
  const wholeSha1 = createHash("sha1");
  const md5: string[] = [];
  const parts: Array<{ offset: number; size: number }> = [];
  const handle = await openFile(file.path, "r");
  try {
    for (let offset = 0; offset < file.size; offset += partSize) {
      const size = Math.min(partSize, file.size - offset);
      const part = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(part, 0, size, offset);
      if (bytesRead !== size) throw new Error("读取本地文件不完整");
      wholeMd5.update(part);
      wholeSha1.update(part);
      md5.push(createHash("md5").update(part).digest("hex"));
      parts.push({ offset, size });
      reportProgress?.({ phase: "hashing", uploadedBytes: offset + size, totalBytes: file.size, partIndex: parts.length, partCount: Math.ceil(file.size / partSize) });
      await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    await handle.close();
  }
  // 空文件：循环一次都不跑，blockList 会是空数组，百度预创建直接拒
  // （errno≠0 且没有 errmsg，界面上只看到「预创建失败：HTTP 200」，莫名其妙）。
  // 百度的约定是给「空内容的 md5」，这样预创建和最终 create 都能通过。
  if (!md5.length) md5.push(createHash("md5").digest("hex"));
  return { md5, contentMd5: wholeMd5.digest("hex"), sha1: wholeSha1.digest("hex"), parts };
}

function uploadMimeType(name: string): string {
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
  return ({ ".txt": "text/plain", ".json": "application/json", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".pdf": "application/pdf", ".mp4": "video/mp4", ".zip": "application/zip" } as Record<string, string>)[extension] || "application/octet-stream";
}

function escapedXml(value: string): string {
  return value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;", "'": "&apos;" })[character]!);
}

function providerMutationError(providerId: ProviderId, operation: ProviderFileOperation, status: number, data: any): Error {
  const providerName = providers[providerId].name;
  const operationName = operation === "delete" ? "删除" : operation === "mkdir" ? "新建文件夹" : operation === "rename" ? "重命名" : "复制";
  const detail = [data?.message, data?.errmsg, data?.info, data?.error_description, data?.error_msg]
    .find((value) => typeof value === "string" && value)
    || (data?.errno ? JSON.stringify(data).slice(0, 300) : `HTTP ${status}`);
  return new Error(`${providerName}${operationName}失败：${detail}`);
}

function providerResponseSucceeded(response: Response, data: any): boolean {
  if (!response.ok) return false;
  if (typeof data?.code === "number" && data.code !== 0 && data.code !== 200) return false;
  if (typeof data?.status === "number" && data.status !== 200 && data.status !== 2000000) return false;
  return true;
}

async function uploadBaiduFile(file: LocalUploadFile, parentPath: string, context: BaiduContext, reportProgress: UploadProgressCallback): Promise<void> {
  const remotePath = `${parentPath === "/" ? "" : parentPath}/${file.name}`.replaceAll("//", "/");
  const hashes = await localPartHashes(file, uploadPartSize, reportProgress);
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  const prepared = await baiduPrecreate(context, { path: remotePath, size: file.size, blockList: hashes.md5 });
  if (prepared.status < 200 || prepared.status >= 300 || (typeof prepared.errno === "number" && prepared.errno !== 0)) throw new Error(`百度网盘上传预创建失败：${prepared.errmsg || `HTTP ${prepared.status}`}`);
  // return_type 2 means the drive already holds this content and the bytes can
  // be skipped; otherwise the drive must hand back an upload session.
  if (!prepared.uploadId && prepared.returnType !== 2) throw new Error("百度网盘上传预创建未返回 uploadid");
  if (prepared.uploadId) {
    const partCount = hashes.parts.length;
    for (const [index, part] of hashes.parts.entries()) {
      const partIndex = index + 1;
      reportProgress({ phase: "uploading", uploadedBytes: part.offset, totalBytes: file.size, partIndex, partCount });
      // Baidu reports nothing while a part is in flight, and a throttled account
      // takes tens of seconds per 10 MB part, so without these in-part events the
      // bar and the percentage sit frozen and look hung. The rate is the part's
      // running average, the same measure the download path reports.
      const partStartedAt = Date.now();
      let lastReportAt = partStartedAt;
      await baiduUploadPart(context.session, {
        path: remotePath,
        uploadId: prepared.uploadId,
        partSeq: index,
        bytes: uploadPartBytes(file, part.offset, part.size),
        fileName: file.name,
        mimeType: uploadMimeType(file.name),
        onProgress: (sentBytes) => {
          const now = Date.now();
          if (sentBytes < part.size && now - lastReportAt < uploadProgressIntervalMs) return;
          lastReportAt = now;
          reportProgress({ phase: "uploading", uploadedBytes: part.offset + sentBytes, totalBytes: file.size, partIndex, partCount, bytesPerSecond: sentBytes / Math.max(0.001, (now - partStartedAt) / 1000) });
        },
      });
      reportProgress({ phase: "uploading", uploadedBytes: part.offset + part.size, totalBytes: file.size, partIndex, partCount });
    }
  }
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  const committed = await baiduCommit(context, { path: remotePath, size: file.size, uploadId: prepared.uploadId, blockList: hashes.md5, bdstoken: prepared.bdstoken });
  // Baidu often answers a failure with an errno and no errmsg at all (a bad
  // period is HTTP 200 + errno 2), so the errno has to reach the message or the
  // user only sees an uninformative "HTTP 200".
  if (committed.status < 200 || committed.status >= 300 || (typeof committed.errno === "number" && committed.errno !== 0)) throw new Error(`百度网盘上传提交失败：${committed.errmsg || (typeof committed.errno === "number" ? `errno ${committed.errno}` : `HTTP ${committed.status}`)}`);
}

async function uploadAliyunFile(file: LocalUploadFile, parentId: string, session: StoredSession, accountKey: string, reportProgress: UploadProgressCallback): Promise<void> {
  if (!session.accessToken) throw new Error("阿里云盘上传失败：登录令牌不存在，请重新登录");
  const driveId = await resolveAliyunDriveId(session, accountKey);
  const hashes = await localPartHashes(file, uploadPartSize, reportProgress);
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  const createBody = {
    drive_id: driveId,
    parent_file_id: parentId || "root",
    name: file.name,
    type: "file",
    size: file.size,
    check_name_mode: "auto_rename",
    part_info_list: hashes.parts.map((_part, index) => ({ part_number: index + 1 })),
  };
  const attemptCreate = (withHash: boolean) => providerRequest(
    "https://api.aliyundrive.com/adrive/v2/file/createWithFolders",
    { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(withHash ? { ...createBody, content_hash_name: "sha1", content_hash: hashes.sha1 } : createBody) },
    session,
  );
  let created = await attemptCreate(true);
  if (!providerResponseSucceeded(created.response, created.data)) {
    // Aliyun answers HTTP 400 `RapidProofNeed` ("Rapid proof needed") whenever the
    // sha1 already matches an object on its storage and it wants a `proof_code`
    // derived from the file's leading bytes. Verified against a live account:
    // dropping `content_hash` makes Aliyun skip the pre-hash check entirely and
    // hand back real upload URLs (HTTP 201 + upload_id), so the transfer still
    // completes — it only loses the instant-upload shortcut.
    loginLog("aliyun_create_rejected", { httpStatus: created.response.status, code: created.data?.code, message: String(created.data?.message || "").slice(0, 140) });
    const fallback = await attemptCreate(false);
    if (providerResponseSucceeded(fallback.response, fallback.data)) created = fallback;
    else throw new Error(`阿里云盘上传预创建失败：${fallback.data?.message || `HTTP ${fallback.response.status}`}`);
  }
  if (created.data?.rapid_upload) {
    reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
    return;
  }
  const fileId = String(created.data?.file_id || "");
  const uploadId = String(created.data?.upload_id || "");
  const parts = Array.isArray(created.data?.part_info_list) ? created.data.part_info_list : [];
  if (!fileId || !uploadId || parts.length !== hashes.parts.length) throw new Error("阿里云盘上传预创建返回的分片信息不完整");
  for (const [index, part] of hashes.parts.entries()) {
    reportProgress({ phase: "uploading", uploadedBytes: part.offset, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
    const uploadUrl = String(parts[index]?.upload_url || "");
    if (!uploadUrl) throw new Error(`阿里云盘第 ${index + 1} 个分片未返回上传地址`);
    let response = await fetch(uploadUrl, { method: "PUT", body: uploadPartBytes(file, part.offset, part.size), signal: AbortSignal.timeout(120_000) });
    if (response.status === 403) {
      // Presigned Aliyun URLs can expire or be invalidated during token
      // refresh. Refresh only the failed part URL, then retry once.
      const refreshed = await providerRequest("https://api.aliyundrive.com/v2/file/get_upload_url", { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify({ drive_id: driveId, file_id: fileId, upload_id: uploadId, part_info_list: parts.map((_part: any, partIndex: number) => ({ part_number: partIndex + 1 })) }) }, session);
      const refreshedParts = Array.isArray(refreshed.data?.part_info_list) ? refreshed.data.part_info_list : [];
      const refreshedUrl = String(refreshedParts[index]?.upload_url || "");
      if (providerResponseSucceeded(refreshed.response, refreshed.data) && refreshedUrl) {
        response = await fetch(refreshedUrl, { method: "PUT", body: uploadPartBytes(file, part.offset, part.size), signal: AbortSignal.timeout(120_000) });
      }
    }
    if (!response.ok) throw new Error(`阿里云盘第 ${index + 1} 个分片上传失败：HTTP ${response.status}`);
    reportProgress({ phase: "uploading", uploadedBytes: part.offset + part.size, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
  }
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  const completed = await providerRequest("https://api.aliyundrive.com/v2/file/complete", { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify({ drive_id: driveId, file_id: fileId, upload_id: uploadId }) }, session);
  if (!providerResponseSucceeded(completed.response, completed.data)) throw new Error(`阿里云盘上传提交失败：${completed.data?.message || `HTTP ${completed.response.status}`}`);
}

function quarkObjectUrl(pre: any): string {
  const uploadUrl = new URL(String(pre?.upload_url || ""));
  const host = uploadUrl.hostname.startsWith(`${pre.bucket}.`) ? uploadUrl.hostname : `${pre.bucket}.${uploadUrl.hostname}`;
  return `https://${host}/${String(pre.obj_key || "").split("/").map(encodeURIComponent).join("/")}`;
}

async function uploadQuarkFile(file: LocalUploadFile, parentId: string, session: StoredSession, reportProgress: UploadProgressCallback): Promise<void> {
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000" });
  const now = Date.now();
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  const prepared = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/upload/pre?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ ccp_hash_update: true, dir_name: "", file_name: file.name, format_type: uploadMimeType(file.name), l_created_at: now, l_updated_at: now, pdir_fid: parentId || "0", size: file.size }) }, session);
  if (!providerResponseSucceeded(prepared.response, prepared.data)) throw new Error(`夸克网盘上传预创建失败：${prepared.data?.message || `HTTP ${prepared.response.status}`}`);
  const pre = prepared.data?.data;
  if (!pre?.task_id) throw new Error("夸克网盘上传预创建未返回任务 ID");
  const partSize = Number(prepared.data?.metadata?.part_size) || uploadPartSize;
  const hashes = await localPartHashes(file, partSize, reportProgress);
  const checked = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/update/hash?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ md5: hashes.contentMd5, sha1: hashes.sha1, task_id: pre.task_id }) }, session);
  if (!providerResponseSucceeded(checked.response, checked.data)) throw new Error(`夸克网盘上传校验失败：${checked.data?.message || `HTTP ${checked.response.status}`}`);
  if (checked.data?.data?.finish) {
    reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
    return;
  }
  const etags: string[] = [];
  const userAgent = "aliyun-sdk-js/6.6.1 Chrome 98.0.4758.80 on Windows 10 64-bit";
  for (const [index, part] of hashes.parts.entries()) {
    reportProgress({ phase: "uploading", uploadedBytes: part.offset, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
    const date = new Date().toUTCString();
    const authMeta = `PUT\n\n${uploadMimeType(file.name)}\n${date}\nx-oss-date:${date}\nx-oss-user-agent:${userAgent}\n/${pre.bucket}/${pre.obj_key}?partNumber=${index + 1}&uploadId=${pre.upload_id}`;
    const authorized = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/upload/auth?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ auth_info: pre.auth_info, auth_meta: authMeta, task_id: pre.task_id }) }, session);
    if (!providerResponseSucceeded(authorized.response, authorized.data) || !authorized.data?.data?.auth_key) throw new Error(`夸克网盘第 ${index + 1} 个分片授权失败：${authorized.data?.message || `HTTP ${authorized.response.status}`}`);
    const url = new URL(quarkObjectUrl(pre));
    url.searchParams.set("partNumber", String(index + 1));
    url.searchParams.set("uploadId", String(pre.upload_id));
    const response = await fetch(url, { method: "PUT", headers: { authorization: authorized.data.data.auth_key, "content-type": uploadMimeType(file.name), referer: "https://pan.quark.cn/", "x-oss-date": date, "x-oss-user-agent": userAgent }, body: uploadPartBytes(file, part.offset, part.size), signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`夸克网盘第 ${index + 1} 个分片上传失败：HTTP ${response.status}`);
    const etag = response.headers.get("etag");
    if (!etag) throw new Error(`夸克网盘第 ${index + 1} 个分片未返回 ETag`);
    etags.push(etag);
    reportProgress({ phase: "uploading", uploadedBytes: part.offset + part.size, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
  }
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${escapedXml(etag)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
  const callback = Buffer.from(JSON.stringify(pre.callback || {})).toString("base64");
  const date = new Date().toUTCString();
  const contentMd5 = createHash("md5").update(xml).digest("base64");
  const commitMeta = `POST\n${contentMd5}\napplication/xml\n${date}\nx-oss-callback:${callback}\nx-oss-date:${date}\nx-oss-user-agent:${userAgent}\n/${pre.bucket}/${pre.obj_key}?uploadId=${pre.upload_id}`;
  const authorized = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/upload/auth?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ auth_info: pre.auth_info, auth_meta: commitMeta, task_id: pre.task_id }) }, session);
  if (!providerResponseSucceeded(authorized.response, authorized.data) || !authorized.data?.data?.auth_key) throw new Error(`夸克网盘上传提交授权失败：${authorized.data?.message || `HTTP ${authorized.response.status}`}`);
  const url = new URL(quarkObjectUrl(pre));
  url.searchParams.set("uploadId", String(pre.upload_id));
  const committed = await fetch(url, { method: "POST", headers: { authorization: authorized.data.data.auth_key, "content-md5": contentMd5, "content-type": "application/xml", referer: "https://pan.quark.cn/", "x-oss-callback": callback, "x-oss-date": date, "x-oss-user-agent": userAgent }, body: xml, signal: AbortSignal.timeout(120_000) });
  if (!committed.ok) throw new Error(`夸克网盘分片提交失败：HTTP ${committed.status}`);
  const finished = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/upload/finish?${query}`, { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify({ obj_key: pre.obj_key, task_id: pre.task_id }) }, session);
  if (!providerResponseSucceeded(finished.response, finished.data)) throw new Error(`夸克网盘上传完成确认失败：${finished.data?.message || `HTTP ${finished.response.status}`}`);
}

export async function uploadProviderFile(providerId: ProviderId, input: ProviderUploadInput, sessionPayload: string, accountKey: string, onProgress?: UploadProgressCallback): Promise<void> {
  const file = localUploadFile(input.filePath, input.fileName);
  const reportProgress: UploadProgressCallback = (progress) => {
    const normalized = { ...progress, uploadedBytes: Math.max(0, Math.min(progress.uploadedBytes, file.size)), totalBytes: file.size };
    loginLog("upload_phase", { providerId, accountKey, phase: normalized.phase, fileSize: file.size, uploadedBytes: normalized.uploadedBytes, totalBytes: normalized.totalBytes, partIndex: normalized.partIndex, partCount: normalized.partCount });
    onProgress?.(normalized);
  };
  loginLog("upload_start", { providerId, accountKey, fileNameLength: file.name.length, fileSize: file.size, parentIdPresent: Boolean(input.parentId) });
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  if (providerId === "baidu") {
    // Baidu's upload control plane is plain HTTP against pan.baidu.com, so the
    // shared hidden window is never touched. Restoring a session for Baidu used
    // to navigate that window, which a concurrent Aliyun/Quark task could then
    // steal mid-upload - the commit ended up on the wrong origin and failed
    // with HTTP 403 (measured 2026-09-11 19:34 local).
    const context: BaiduContext = { session: sessionFromPayload(providerId, sessionPayload), accountKey };
    await assertProviderLoggedIn(providerId, context);
    await uploadBaiduFile(file, input.parentPath || "/", context, reportProgress);
  } else if (providerId === "yun139") {
    // 上传全程主进程直连：凭据在 Authorization 头里，不需要隐藏窗口停在移动的域名上。
    await uploadYun139File(file, input, yun139ContextFrom(sessionFromPayload(providerId, sessionPayload), accountKey), reportProgress);
  } else {
    const session = await restoreProviderSession(providerId, sessionPayload, accountKey);
    if (providerId === "aliyun") await uploadAliyunFile(file, input.parentId || "root", session, accountKey, reportProgress);
    else await uploadQuarkFile(file, input.parentId || "0", session, reportProgress);
  }
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  loginLog("upload_done", { providerId, accountKey, fileNameLength: file.name.length, fileSize: file.size });
}

export type ProviderUploadPathsInput = {
  paths: string[];
  parentId?: string;
  parentPath?: string;
  taskId?: string;
  /**
   * Expansion produced by a previous `expandUploadPaths` call. Supplying it
   * keeps the file ids stable between the plan the renderer persisted and the
   * bytes actually uploaded, and lets a resume upload a subset of the drop.
   */
  entries?: LocalUploadEntry[];
};

export type ProviderUploadPathsResult = {
  uploaded: number;
  /** Ids of the entries that made it to the drive, in upload order. */
  uploadedIds: string[];
  failed: Array<{ id: string; path: string; message: string }>;
  truncated: boolean;
  /**
   * Direct children of the target folder that were uploaded but were still
   * missing from the drive's listing when the upload finished. Providers list
   * asynchronously, so the renderer must not conclude "the file is not there".
   */
  listingLag: string[];
};

/** Expands dropped paths into upload entries without touching the network. */
export async function expandUploadPaths(paths: string[]): Promise<{ entries: LocalUploadEntry[]; truncated: boolean }> {
  return expandLocalUploadPaths(paths);
}

type DroppedFolderRef = { folderId: string; providerPath: string };

const droppedProviderPath = (parentPath: string, name: string) => parentPath === "/" ? `/${name}` : `${parentPath}/${name}`;

// How many times the folder listing is re-read while waiting for a just-uploaded
// file to show up. Providers list asynchronously; the whole wait is bounded so a
// slow index never delays the task by more than a few seconds.
const uploadListingAttempts = 4;

function normalizedUploadRoot(providerId: ProviderId, parentId?: string, parentPath?: string): DroppedFolderRef {
  const rawPath = parentPath && parentPath.trim() && parentPath !== "/" ? parentPath.replace(/\/+$/, "") : "/";
  const providerRoot = providerId === "aliyun" ? "root" : providerId === "yun139" ? yun139RootFolderId : "0";
  // 渲染层发的是"网盘的根标记"而不是该网盘真实的根 id：阿里发 "root"，其余发 "0"
  // （夸克的约定）。这里按 provider 收敛成真根 —— 只有 "0" 也当根标记，
  // 否则移动云盘（真根是 "/"）会把 "0" 透传下去，`/file/create` 直接报
  // 「请求参数不合法(00010002)」，上传 0 成功 1 失败。
  const folderId = !parentId || parentId === "root" || parentId === "0" ? providerRoot : parentId;
  return { folderId, providerPath: rawPath };
}

/**
 * Uploads local files (and whole folders, preserving their structure) into one
 * provider folder. Folder entries are created on the remote drive first, then
 * every file is uploaded into the matching folder.
 */
export async function uploadLocalPathsToProvider(
  providerId: ProviderId,
  input: ProviderUploadPathsInput,
  sessionPayload: string,
  accountKey: string,
  onProgress?: UploadProgressCallback,
): Promise<ProviderUploadPathsResult> {
  // The renderer expands the drop first so it can persist a per-file plan, then
  // sends that exact list back. Re-using the entries keeps plan ids and uploaded
  // files from drifting apart, and is what makes a resume upload a subset.
  const expanded = input.entries?.length ? { entries: input.entries, truncated: false } : await expandLocalUploadPaths(input.paths);
  const entries = expanded.entries;
  const truncated = expanded.truncated;
  loginLog("upload_paths_expanded", { providerId, accountKey, requested: input.paths.length, entries: entries.length, truncated, fromPlan: Boolean(input.entries?.length) });
  if (!entries.length) return { uploaded: 0, uploadedIds: [], failed: [], truncated, listingLag: [] };

  const root = normalizedUploadRoot(providerId, input.parentId, input.parentPath);
  const folders = new Map<string, DroppedFolderRef>([["", root]]);
  const listings = new Map<string, RemoteItem[]>();
  const failed: ProviderUploadPathsResult["failed"] = [];
  const uploadedIds: string[] = [];

  const childrenOf = async (relDir: string): Promise<RemoteItem[]> => {
    const cached = listings.get(relDir);
    if (cached) return cached;
    const parent = folders.get(relDir);
    if (!parent) throw new Error(`内部错误：缺少目录「${relDir}」的定位信息`);
    const items = await listProviderFiles(providerId, parent.providerPath, sessionPayload, accountKey, providerId === "baidu" ? undefined : parent.folderId);
    listings.set(relDir, items);
    return items;
  };

  // 必须是「全部祖先目录」而不是「文件所在目录」，否则只含子目录的中间层会被漏掉；
  // 详见 uploadDirectoryPlan 的注释。
  const neededDirs = uploadDirectoryPlan(entries);

  for (const relDir of neededDirs) {
    if (folders.has(relDir)) continue;
    const segments = relDir.split("/");
    const name = segments[segments.length - 1];
    const parentRelDir = segments.slice(0, -1).join("/");
    const parent = folders.get(parentRelDir) || root;
    const existing = (await childrenOf(parentRelDir)).find((item) => item.type === "folder" && item.name === name);
    if (existing) {
      folders.set(relDir, { folderId: providerItemId(existing), providerPath: existing.providerMeta?.path || droppedProviderPath(parent.providerPath, name) });
      continue;
    }
    await mutateProviderFile(providerId, "mkdir", {
      path: droppedProviderPath(parent.providerPath, name),
      parentFileId: providerId === "baidu" ? undefined : parent.folderId,
    }, sessionPayload, accountKey);
    // 没有任何一家的 mkdir 会返回目录 ID，只能重列父目录把它捞回来。列表是异步的，
    // 刚建好的目录可能还没出现（百度实测约 0.7s），所以和有文件确认一样做有限次重试，
    // 而不是列一次就判死。
    let created: RemoteItem | undefined;
    for (let attempt = 1; attempt <= uploadListingAttempts; attempt += 1) {
      const refreshed = await listProviderFiles(providerId, parent.providerPath, sessionPayload, accountKey, providerId === "baidu" ? undefined : parent.folderId);
      listings.set(parentRelDir, refreshed);
      created = refreshed.find((item) => item.type === "folder" && item.name === name);
      if (created) break;
      if (attempt < uploadListingAttempts) await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
    if (!created) throw new Error(`创建文件夹「${name}」后未能从${providers[providerId].name}获取到目录 ID`);
    folders.set(relDir, { folderId: providerItemId(created), providerPath: created.providerMeta?.path || droppedProviderPath(parent.providerPath, name) });
  }

  let completedBytes = 0;
  for (const entry of entries) {
    const size = Math.max(entry.size, 0);
    const folder = folders.get(entry.relativeDir) || root;
    try {
      await uploadProviderFile(providerId, { filePath: entry.filePath, parentId: folder.folderId, parentPath: folder.providerPath, taskId: input.taskId }, sessionPayload, accountKey, (progress) => {
        // The file's own bar comes from the phase bands (hashing must not read
        // as 100%); the whole-task bar is derived from it by the renderer, which
        // knows the file's position in the plan.
        onProgress?.({ ...progress, filePercent: uploadFilePercent(progress), planFileId: entry.id });
      });
      uploadedIds.push(entry.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "上传失败";
      failed.push({ id: entry.id, path: entry.filePath, message });
      loginLog("upload_paths_error", { providerId, accountKey, fileNameLength: basename(entry.filePath).length, message: message.slice(0, 200) });
    }
    completedBytes += size;
    // Close the row at exactly 100%: the last phase event only ever reaches the
    // committing band, which would leave every finished file at 97%.
    onProgress?.({ phase: "committing", uploadedBytes: size, totalBytes: Math.max(size, 1), filePercent: 100, planFileId: entry.id });
  }

  // Providers list asynchronously, so a listing taken right after the last
  // commit can still be missing the just-uploaded file (observed on Quark:
  // the refresh that followed the upload reported one item fewer). Confirm the
  // direct children are visible and tell the caller when they are not, instead
  // of silently leaving the user with a file that "did not arrive".
  const listingLag: string[] = [];
  const directChildren = entries.filter((entry) => !entry.relativeDir && uploadedIds.includes(entry.id));
  if (directChildren.length) {
    for (let attempt = 1; attempt <= uploadListingAttempts; attempt += 1) {
      listings.delete("");
      let listed: RemoteItem[] = [];
      try { listed = await childrenOf(""); } catch { listed = []; }
      listingLag.length = 0;
      for (const entry of directChildren) if (!listed.some((item) => item.name === entry.name)) listingLag.push(entry.name);
      if (!listingLag.length) break;
      if (attempt < uploadListingAttempts) await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
    if (listingLag.length) loginLog("upload_listing_lag", { providerId, accountKey, names: listingLag.length, uploaded: directChildren.length });
  }

  loginLog("upload_paths_done", { providerId, accountKey, uploaded: uploadedIds.length, failed: failed.length, truncated, listingLag: listingLag.length });
  return { uploaded: uploadedIds.length, uploadedIds, failed, truncated, listingLag };
}

export type ProviderTransferInput = {
  sourceProviderId: ProviderId;
  sourceSessionPayload: string;
  sourceAccountKey: string;
  sourceFile: RemoteItem;
  targetProviderId: ProviderId;
  targetSessionPayload: string;
  targetAccountKey: string;
  targetParentId: string;
  targetParentPath: string;
  taskId?: string;
};

export type ProviderTransferTarget = {
  targetProviderId: ProviderId;
  targetSessionPayload: string;
  targetAccountKey: string;
  targetParentId: string;
  targetParentPath: string;
};

export type ProviderTransferBatchInput = {
  sourceProviderId: ProviderId;
  sourceSessionPayload: string;
  sourceAccountKey: string;
  sourceFile: RemoteItem;
  targets: ProviderTransferTarget[];
  taskId?: string;
};

export type ProviderTransferBatchResult = {
  completed: number;
  failures: Array<{ targetAccountKey: string; message: string }>;
};

function downloadUrlFrom(data: any): string | undefined {
  return sourceDownloadUrlFrom(data);
}

function sessionCookieValue(session: StoredSession, name: string): string | undefined {
  const cookie = (session.cookies || []).find((item) => String(item.name || "") === name);
  return cookie ? String(cookie.value || "") : undefined;
}

function baiduTiebaSignature(values: Record<string, string>): Record<string, string> {
  const signed = { ...values };
  const bduss = signed.BDUSS || "";
  const model = "S3";
  const phoneImei = (() => {
    let hash = 53202347234687234;
    for (let index = 0; index < bduss.length; index += 1) hash += (hash << 5) + bduss.charCodeAt(index);
    hash %= 1e15;
    return String(hash < 1e14 ? hash + 1e14 : hash);
  })();
  signed._client_type = "2";
  signed._client_version = "7.0.0.0";
  signed._phone_imei = phoneImei;
  signed.from = "mini_ad_wandoujia";
  signed.model = model;
  signed.cuid = createHash("md5").update(`${bduss}_${signed._client_version}_${phoneImei}_${signed.from}`).digest("hex").toUpperCase() + "|" + [...phoneImei].reverse().join("");
  const plain = Object.keys(signed).sort().map((key) => `${key}=${signed[key]}`).join("") + "tiebaclient!!!";
  signed.sign = createHash("md5").update(plain).digest("hex").toUpperCase();
  return signed;
}

async function baiduUid(session: StoredSession): Promise<string> {
  const bduss = sessionCookieValue(session, "BDUSS");
  if (!bduss) throw new Error("百度网盘会话缺少 BDUSS，请重新扫码登录");
  // Verified against the live API (2026-09): the cookie-authenticated uinfo
  // endpoint returns `uk` directly. The tieba login signature below now
  // answers error_code 110001 for regular web sessions, so it is only kept as
  // a last resort.
  try {
    const response = await fetch("https://pan.baidu.com/rest/2.0/xpan/nas?method=uinfo", {
      headers: { accept: "*/*", cookie: sessionCookieHeader(session, "pan.baidu.com"), "user-agent": "pan.baidu.com" },
      signal: AbortSignal.timeout(20_000),
    });
    const data = await response.json().catch(() => ({}));
    loginLog("baidu_uinfo", { httpStatus: response.status, errno: data?.errno, ukPresent: Boolean(data?.uk) });
    if (response.ok && data?.uk) return String(data.uk);
  } catch (error) {
    loginLog("baidu_uinfo_failed", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
  }
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const body = new URLSearchParams(baiduTiebaSignature({
    BDUSS: bduss,
    bdstoken: `${bduss}|null`,
    channel_id: "",
    channel_uid: "",
    stErrorNums: "0",
    subapp_type: "mini",
    timestamp: `${timestamp}922`,
  }));
  const response = await fetch("https://tieba.baidu.com/c/s/login", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `BDUSS=${bduss}; ka=open`,
      ka: "open",
      net: "1",
      "user-agent": "bdtb for Android 6.9.2.1",
      client_logid: `${timestamp}416`,
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  const uid = data?.user?.id;
  loginLog("baidu_uid", { httpStatus: response.status, errorCode: data?.error_code, uidPresent: Boolean(uid) });
  if (!response.ok || String(data?.error_code ?? "0") !== "0" || !uid) throw new Error("百度网盘下载签名所需用户信息获取失败，请重新登录");
  return String(uid);
}

async function baiduLocateDownloadUrl(file: RemoteItem, session: StoredSession): Promise<string> {
  const path = String(file.providerMeta?.path || "");
  const bduss = sessionCookieValue(session, "BDUSS");
  if (!path || !bduss) throw new Error("百度网盘文件路径或会话信息不完整，请重新登录后重试");
  const uid = await baiduUid(session);
  const timestamp = Math.floor(Date.now() / 1000);
  const devuid = `O|${createHash("md5").update(bduss).digest("hex").toUpperCase()}`;
  const bdussSha1Hex = createHash("sha1").update(bduss).digest("hex");
  const rand = createHash("sha1").update(`${bdussSha1Hex}${uid}ebrcUY iuxaZv2XGu7KIYKxUrqfnOfpDF`.replace(" ", ""))
    .update(String(timestamp))
    .update(devuid)
    .digest("hex");
  const query = new URLSearchParams({ app_id: "250528", method: "locatedownload", path, ver: "2", time: String(timestamp), rand, devuid });
  const response = await fetch(`https://pcs.baidu.com/rest/2.0/pcs/file?${query}`, {
    headers: {
      accept: "application/json, text/plain, */*",
      cookie: sessionCookieHeader(session, "pcs.baidu.com"),
      referer: "https://pan.baidu.com/disk/main",
      "user-agent": "netdisk;2.2.51.6;netdisk;10.0.63;PC;android-android",
    },
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  const url = downloadUrlFrom(data);
  loginLog("baidu_locatedownload", {
    httpStatus: response.status,
    errorCode: data?.error_code,
    errno: data?.errno,
    responseKeys: Object.keys(data || {}).slice(0, 20),
    urlPresent: Boolean(url),
  });
  if (!response.ok || data?.error_code || data?.errno) throw new Error(data?.error_msg || data?.errmsg || `HTTP ${response.status}`);
  if (!url) throw new Error("百度PCS未返回下载地址");
  return url;
}

// Fallback dlink strategy: sign1/sign3 are handed out by the drive's own pages,
// so the HTML has to be read to obtain them, then `sign1` is obfuscated with an
// RC4 keystream keyed by `sign3` before being sent to /api/download. The request
// itself moved to baiduWeb.ts; this keeps the logging and error shape the
// transfer code expects.
async function baiduSignedDownloadUrl(context: BaiduContext, fileId: string): Promise<string> {
  const result = await baiduWebDownloadUrl(context, fileId);
  loginLog("baidu_web_download", { httpStatus: result.status, errno: result.errno, code: result.code, bdstokenPresent: result.bdstokenPresent, responseKeys: result.responseKeys, urlPresent: Boolean(result.url) });
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(result.errmsg || `HTTP ${result.status}`);
  if (!result.url) throw new Error("百度网页下载接口未返回下载链接");
  return result.url;
}

// Verified working recipe (probed against a live session, 2026-09):
//   GET https://pan.baidu.com/api/filemetas?dlink=1&fsids=[<fs_id>]&app_id=250528
//     - authenticates with the saved pan.baidu.com cookies only (no bdstoken,
//       no sign1/sign3, no access_token)
//     - answers `info[0].dlink` with an `rt=pr&expires=8h` URL on d.pcs.baidu.com
// The returned dlink only accepts the desktop/Android client User-Agent
// (`netdisk;...` or `pan.baidu.com`); a browser UA gets error_code 31326
// "user is not authorized, hitcode:119". See downloadToTemp for that side.
async function baiduFileMetasDownloadUrl(file: RemoteItem, session: StoredSession): Promise<string> {
  const fsId = String(file.providerMeta?.fsId || file.providerMeta?.fileId || "");
  if (!fsId) throw new Error("百度网盘文件缺少 fs_id，无法获取下载地址");
  const query = new URLSearchParams({ dlink: "1", fsids: JSON.stringify([fsId]), extra: "1", thumb: "1", app_id: "250528", web: "1", channel: "chunlei", clienttype: "0" });
  // 这个接口偶发返回 errno 12（errmsg 为空）—— 2026-09-13 在"连续转存多个文件"时
  // 实测命中过一次，紧接着单独重试同一个文件就正常，连打 66 个文件也不再复现。
  // 属于瞬时失败，而它一旦发生就会让**这一个文件**整单转存失败（多文件转存里很显眼），
  // 所以这里原地重试一次再交给外层兜底策略（locate）。
  let lastError = "百度网盘未返回下载地址";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 900));
    const response = await fetch(`https://pan.baidu.com/api/filemetas?${query}`, {
      headers: { accept: "application/json, text/plain, */*", cookie: sessionCookieHeader(session, "pan.baidu.com"), referer: "https://pan.baidu.com/disk/main", "user-agent": baiduBrowserUserAgent },
      signal: AbortSignal.timeout(30_000),
    });
    const data = await response.json().catch(() => ({}));
    const info = Array.isArray(data?.info) ? data.info[0] : undefined;
    loginLog("baidu_filemetas", { httpStatus: response.status, errno: data?.errno, errmsg: String(data?.errmsg || data?.error_msg || "").slice(0, 120), fsId, attempt, dlinkPresent: Boolean(info?.dlink), size: info?.size });
    if (!response.ok) { lastError = `百度网盘下载地址请求失败：HTTP ${response.status}`; continue; }
    if (typeof data?.errno === "number" && data.errno !== 0) { lastError = `百度网盘下载地址请求失败：${data?.errmsg || `errno ${data.errno}`}`; continue; }
    if (!info?.dlink) { lastError = "百度网盘未返回下载地址"; continue; }
    return String(info.dlink);
  }
  throw new Error(lastError);
}

/**
 * 源文件下载所需的两样东西：直链本身，以及 CDN 额外要求的 cookie。
 *
 * `cookie` 目前只有夸克会用到：它的直链是 OSS 地址，回调校验下载接口**本次**下发的
 * `__puus`（会话里没有这个键），不带就是 403 RequestDeniedByCallback。其余三家为空。
 */
type SourceDownload = { url: string; cookie?: string };

async function sourceDownloadUrl(providerId: ProviderId, file: RemoteItem, session: StoredSession, accountKey: string): Promise<SourceDownload> {
  const fileId = providerItemId(file);
  if (providerId === "baidu") {
    const path = String(file.providerMeta?.path || "");
    try {
      // Primary strategy: /api/filemetas?dlink=1 works for every file the
      // listing can see, including files the legacy PCS path endpoint and the
      // signed /api/download endpoint refuse with HTTP 403 / error 31360.
      return { url: await baiduFileMetasDownloadUrl(file, session) };
    } catch (error) {
      loginLog("baidu_filemetas_failed", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
    try {
      return { url: await baiduLocateDownloadUrl(file, session) };
    } catch (error) {
      loginLog("baidu_locatedownload_failed", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
    try {
      // The web API issues a short-lived dlink using the active browser
      // session. Kept as a fallback: current deployments answer error 31360
      // ("expire time out error") for these links.
      return { url: await baiduSignedDownloadUrl({ session, accountKey }, fileId) };
    } catch (error) {
      loginLog("baidu_web_download_failed", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
    if (path) {
      // BaiduPCS-Go's DownloadFile path: unlike /api/download it does not
      // require the web page's short-lived sign1/sign3 values.
      const direct = new URL("https://pcs.baidu.com/rest/2.0/pcs/file");
      direct.searchParams.set("app_id", "250528");
      direct.searchParams.set("method", "download");
      direct.searchParams.set("path", path);
      loginLog("baidu_download_direct", { pathLength: path.length, fileIdPresent: Boolean(fileId) });
      return { url: direct.toString() };
    }
    // The remaining historical strategy (signed POST to /api/download) is
    // already covered by baiduWebDownloadUrl above and answers error 31360 for
    // the links it returns, so fail with an actionable message instead.
    throw new Error("百度网盘下载地址获取失败：filemetas、locate 与网页下载接口均未返回可用直链，请重新登录后重试");
  }
  if (providerId === "aliyun") {
    const driveId = String(file.providerMeta?.driveId || await resolveAliyunDriveId(session, accountKey));
    const result = await providerRequest("https://api.aliyundrive.com/v2/file/get_download_url", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drive_id: driveId, file_id: fileId, expire_sec: 14400 }) }, session);
    if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`阿里云盘下载链接获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
    const url = downloadUrlFrom(result.data);
    // ⚠️ 大文件这里回的是 **200 + url: ""**（不是错误码）：非会员只发放 100 MB 以内文件的直链。
    // 以前只说"未返回下载链接"，用户完全看不出是大小限制。
    if (!url) {
      loginLog("aliyun_download_url_empty", { httpStatus: result.response.status, fileSize: file.size, punishFlag: result.data?.punish_flag, cdnUrlPresent: Boolean(result.data?.cdn_url) });
      throw new Error(sourceDownloadMissingUrlMessage(providerId, file.name, file.size));
    }
    return { url };
  }
  if (providerId === "yun139") {
    const url = await yun139DownloadUrl(yun139ContextFrom(session, accountKey), fileId);
    loginLog("yun139_download_url", { urlHost: (() => { try { return new URL(url).hostname; } catch { return "unknown"; } })() });
    return { url };
  }
  // ⚠️ 必须是 POST + JSON body `{fids:[…]}`：夸克 2026-09 起对 GET 直接回
  // **405 Method Not Allowed**（"Request method 'GET' not supported"），
  // 拿不到直链 → 转存第一步就断，表现为"夸克无法转存到任何网盘"。
  // 形态收在纯模块 quarkDownload.ts 里（单测锁住 method 必须是 POST），别再内联改回 GET。
  // ⚠️ UA 也必须是 PC 客户端标识：普通浏览器 UA 对 >50MB 的文件回 400
  // `23018 download file size limit`（同一个文件换 UA 就 200，实测）。
  const request = quarkDownloadRequest(fileId);
  const result = await providerRequest(request.url, request.init, session);
  if (!providerResponseSucceeded(result.response, result.data)) {
    if (quarkDownloadSizeLimited(result.response.status, result.data?.code)) {
      loginLog("quark_download_size_limited", { httpStatus: result.response.status, code: result.data?.code, fileSize: file.size });
      throw new Error(sourceDownloadMissingUrlMessage(providerId, file.name, file.size));
    }
    throw new Error(`夸克网盘下载链接获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  }
  const url = downloadUrlFrom(result.data);
  if (!url) {
    loginLog("quark_download_url_empty", { httpStatus: result.response.status, fileSize: file.size });
    throw new Error(sourceDownloadMissingUrlMessage(providerId, file.name, file.size));
  }
  // ⚠️ 这次响应会 `Set-Cookie: __puus=…`，直链的 OSS 回调校验的就是它；会话里没有这个键，
  // 不带一律 403 `RequestDeniedByCallback / require login [auth miss]`（实测）。
  const cookie = issuedCookieHeader(result.response.headers.get("set-cookie"), quarkDownloadIssuedCookies);
  loginLog("quark_download_url", {
    httpStatus: result.response.status,
    urlHost: (() => { try { return new URL(url).hostname; } catch { return "unknown"; } })(),
    issuedCookiePresent: Boolean(cookie),
  });
  return { url, cookie: cookie || undefined };
}

async function openSourceDownloadStream(providerId: ProviderId, download: SourceDownload, session: StoredSession): Promise<Response> {
  const url = download.url;
  // UA 也必须一家一条：百度只认客户端标识（浏览器 UA → 31326），夸克只认客户端标识
  // （浏览器 UA → 400 `23018 download file size limit`，见 sourceDownload.ts）。
  const userAgents = sourceDownloadUserAgents(providerId);
  // Referer 必须**一家一条**：直链所属的 CDN/对象存储按来源页做校验，发错家就是 403。
  // 规则收在纯模块 sourceDownload.ts（有单测，且 Record 类型逼着新增网盘显式写一条），
  // 别再退回三元表达式 —— 阿里和夸克都是被"落进 else 拿到百度 referer"坑过的。
  const referer = sourceDownloadReferer(providerId);
  let lastFailure = "";
  for (const [index, userAgent] of userAgents.entries()) {
    const headers = new Headers({ accept: "*/*", "user-agent": userAgent, referer });
    // A Baidu dlink is served from a CDN host (d.pcs.baidu.com) that is not the
    // host the cookies were captured on, so the header is built for that host
    // rather than for pan.baidu.com. Byte downloads fail with error_code 31045
    // ("user not exists") when no cookie is sent, and the 2026-09 probe showed
    // domain-filtered cookies are sufficient for a 206 response.
    // 夸克同理：直链在 dl-pc-*.pds.quark.cn 上，会话 cookie 域是 `.quark.cn`，按直链主机筛即可。
    // 阿里/移动的直链是纯签名 URL，实测裸请求即 200 → 不带会话 cookie（少外泄一份凭据）。
    const host = (() => { try { return new URL(url).hostname; } catch { return undefined; } })();
    const cookieParts: string[] = [];
    if (sourceDownloadNeedsSessionCookie(providerId)) cookieParts.push(sessionCookieHeader(session, host));
    // 夸克 CDN 的 OSS 回调额外校验下载接口**本次**下发的 __puus（会话里没有这个键）。
    if (download.cookie) cookieParts.push(download.cookie);
    const cookie = cookieParts.filter(Boolean).join("; ");
    if (cookie) headers.set("cookie", cookie);
    // Only the connect phase is time-boxed. A total request timeout would abort
    // the body mid-stream, which silently truncates multi-GB transfers; the
    // body is guarded by a stall watchdog in streamToFile instead.
    const controller = new AbortController();
    const connectTimer = setTimeout(() => controller.abort(new Error("连接下载源超时")), 60_000);
    let response: Response;
    try {
      response = await fetch(url, { headers, redirect: "follow", signal: controller.signal });
    } finally {
      clearTimeout(connectTimer);
    }
    const contentType = response.headers.get("content-type") || "";
    loginLog("source_download_http", {
      providerId,
      attempt: index,
      httpStatus: response.status,
      finalHost: (() => { try { return new URL(response.url).hostname; } catch { return "unknown"; } })(),
      contentType: contentType.slice(0, 80),
      bodyPresent: Boolean(response.body),
    });
    if (response.ok && response.body) return response;
    // 失败体可能是 JSON（百度）也可能是 XML（阿里/夸克的对象存储），原文里才有
    // 真正的原因（例如 "denied by bucket referer policy"），必须读出来。
    const failureBody = await response.text().catch(() => "");
    lastFailure = sourceDownloadFailureMessage(contentType, failureBody, response.status);
    // A 403 from d.pcs.baidu.com usually means the dlink was requested with a
    // User-Agent the link was not issued for; the next candidate UA may work.
    try { await response.body?.cancel(); } catch { /* the failed body is not needed */ }
  }
  throw new Error(`${providers[providerId].name}文件下载失败：${lastFailure || "未获得可下载的响应"}`);
}

// Aborts only when the transfer stalls, so long downloads are never cut short
// just because they take a long time. The watchdog lives on a Transform inside
// the pipeline: listening for "data" on the source would resume it early and
// could drop the first chunks before the pipe attaches.
async function streamToFile(body: ReadableStream<Uint8Array>, path: string, onBytes?: (written: number) => void): Promise<void> {
  let watchdog: NodeJS.Timeout | null = null;
  let written = 0;
  const arm = (): void => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => guard.destroy(new Error("下载停滞超过 90 秒，已中断")), 90_000);
  };
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      arm();
      written += chunk.length;
      if (onBytes) onBytes(written);
      callback(null, chunk);
    },
  });
  arm();
  try {
    await pipeline(Readable.fromWeb(body as any), guard, createWriteStream(path));
  } finally {
    if (watchdog) clearTimeout(watchdog);
  }
}

async function downloadToTemp(providerId: ProviderId, file: RemoteItem, session: StoredSession, accountKey: string, onBytes?: (written: number) => void): Promise<string> {
  const download = await sourceDownloadUrl(providerId, file, session, accountKey);
  loginLog("source_download_start", {
    providerId,
    accountKey,
    fileNameLength: file.name.length,
    fileSize: file.size,
    urlHost: (() => { try { return new URL(download.url).hostname; } catch { return "unknown"; } })(),
    // 直链 CDN 会按 referer 做校验；把实际发出的来源页记下来，
    // 下次再出现 403 "bucket referer policy" 时不用再猜是哪一家的头。
    referer: sourceDownloadReferer(providerId),
    extraCookiePresent: Boolean(download.cookie),
  });
  const safeName = basename(file.name).replace(/[<>:"/\\|?*]/g, "_") || "transfer-file";
  const path = join(app.getPath("temp"), `cloudbridge-${crypto.randomUUID()}-${safeName}`);
  const response = await openSourceDownloadStream(providerId, download, session);
  try {
    await streamToFile(response.body as ReadableStream<Uint8Array>, path, onBytes);
  } catch (error) {
    // A stalled or truncated download must not leave a partial temp file behind.
    try { unlinkSync(path); } catch { /* nothing was written yet */ }
    throw error;
  }
  const downloadedSize = statSync(path).size;
  if (typeof file.size === "number" && downloadedSize !== file.size) {
    try { unlinkSync(path); } catch { /* temp cleanup is best effort */ }
    throw new Error(`${providers[providerId].name}文件下载不完整：应为 ${file.size} 字节，实际 ${downloadedSize} 字节`);
  }
  return path;
}

export async function transferProviderFile(input: ProviderTransferInput, onProgress?: UploadProgressCallback): Promise<void> {
  const sourceSession = JSON.parse(input.sourceSessionPayload) as StoredSession;
  // A Baidu source is read over plain HTTP (filemetas / locate / signed
  // download), so it never needs the shared window parked on pan.baidu.com.
  // Skipping the restore also stops a concurrent upload to another drive from
  // having its origin stolen mid-request.
  if (!usesDirectHttpOnly(input.sourceProviderId)) await restoreProviderSession(input.sourceProviderId, input.sourceSessionPayload, input.sourceAccountKey);
  const tempPath = await downloadToTemp(input.sourceProviderId, input.sourceFile, sourceSession, input.sourceAccountKey);
  try {
    await uploadProviderFile(input.targetProviderId, { filePath: tempPath, fileName: input.sourceFile.name, parentId: input.targetParentId, parentPath: input.targetParentPath }, input.targetSessionPayload, input.targetAccountKey, onProgress);
  } finally {
    try { unlinkSync(tempPath); } catch { /* temp cleanup is best effort */ }
  }
}

export type TransferProgress = UploadProgress & { targetProviderId?: ProviderId; targetAccountKey?: string };
type TransferProgressCallback = (progress: TransferProgress) => void;

/**
 * Copy one source file to every target from a single download.
 *
 * The previous shape called this once per (file, target) pair, so a two-target
 * transfer pulled the same source bytes twice. Against Baidu's non-VIP
 * throttling (measured ~80 KB/s) that doubled the wall-clock time for no
 * benefit, because the upload side was never the bottleneck.
 *
 * A per-target failure is recorded and the loop continues, so one unreachable
 * destination no longer discards the work already done for the others.
 */
export async function transferProviderFileToTargets(input: ProviderTransferBatchInput, onProgress?: TransferProgressCallback): Promise<ProviderTransferBatchResult> {
  const result: ProviderTransferBatchResult = { completed: 0, failures: [] };
  const targets = input.targets.filter((target) => target.targetAccountKey);
  if (!targets.length) return result;
  const sourceSession = JSON.parse(input.sourceSessionPayload) as StoredSession;
  // A Baidu source is read over plain HTTP (filemetas / locate / signed
  // download), so it never needs the shared window parked on pan.baidu.com.
  // Skipping the restore also stops a concurrent upload to another drive from
  // having its origin stolen mid-request.
  if (!usesDirectHttpOnly(input.sourceProviderId)) await restoreProviderSession(input.sourceProviderId, input.sourceSessionPayload, input.sourceAccountKey);
  // One download plus one upload per target is the whole job, so progress can be
  // reported as a true completion ratio instead of a per-phase guess.
  const totalWork = 1 + targets.length;
  const size = input.sourceFile.size || 0;
  const downloadStartedAt = Date.now();
  let lastDownloadReport = 0;
  const reportDownload = (written: number, at: number): void => {
    if (!onProgress) return;
    const total = size || written;
    onProgress({
      phase: "downloading",
      uploadedBytes: written,
      totalBytes: total,
      downloadedBytes: written,
      bytesPerSecond: written / Math.max(0.001, (at - downloadStartedAt) / 1000),
      filePercent: Math.round((written / Math.max(1, total)) * (100 / totalWork)),
    });
  };
  const tempPath = await downloadToTemp(input.sourceProviderId, input.sourceFile, sourceSession, input.sourceAccountKey, (written) => {
    // The download callback fires once per chunk. Reporting at ~4 Hz keeps the
    // speed readout live without a renderer state update per chunk.
    const now = Date.now();
    if (now - lastDownloadReport < 250) return;
    lastDownloadReport = now;
    reportDownload(written, now);
  });
  // The throttle above can swallow the final chunk, so emit an explicit
  // completion report; otherwise the UI would freeze one tick short of 100%.
  reportDownload(size || statSync(tempPath).size, Date.now());
  try {
    for (const [index, target] of targets.entries()) {
      try {
        await uploadProviderFile(
          target.targetProviderId,
          { filePath: tempPath, fileName: input.sourceFile.name, parentId: target.targetParentId, parentPath: target.targetParentPath },
          target.targetSessionPayload,
          target.targetAccountKey,
          (progress) => {
            if (!onProgress) return;
            const fraction = progress.totalBytes ? Math.min(1, progress.uploadedBytes / progress.totalBytes) : 0;
            onProgress({ ...progress, targetProviderId: target.targetProviderId, targetAccountKey: target.targetAccountKey, filePercent: Math.round(((1 + index + fraction) / totalWork) * 100) });
          },
        );
        result.completed += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.failures.push({ targetAccountKey: target.targetAccountKey, message });
        loginLog("transfer_target_error", { sourceProviderId: input.sourceProviderId, targetProviderId: target.targetProviderId, targetAccountKey: target.targetAccountKey, index, message: message.slice(0, 200) });
      }
    }
  } finally {
    try { unlinkSync(tempPath); } catch { /* temp cleanup is best effort */ }
  }
  return result;
}

function quarkTaskId(data: any): string | null {
  const value = data?.data?.task_id || data?.data?.taskId || data?.task_id || data?.taskId;
  return typeof value === "string" && value ? value : null;
}

async function waitForQuarkTask(session: StoredSession, taskId: string, intervalMs = 500): Promise<any> {
  let last: any = {};
  for (let retryIndex = 0; retryIndex < 30; retryIndex += 1) {
    const query = new URLSearchParams({ task_id: taskId, retry_index: String(retryIndex), pr: "ucpro", fr: "pc", uc_param_str: "" });
    const result = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/task?${query}`, { method: "GET", headers: { accept: "application/json, text/plain, */*" } }, session);
    last = result.data;
    const task = result.data?.data || result.data;
    const status = Number(task?.status);
    loginLog("quark_task_poll", { httpStatus: result.response.status, taskIdPresent: true, retryIndex, taskStatus: Number.isFinite(status) ? status : undefined, code: result.data?.code });
    if (!result.response.ok || (typeof result.data?.code === "number" && result.data.code !== 0 && result.data.code !== 200)) {
      throw providerMutationError("quark", "copy", result.response.status, result.data);
    }
    if (status === 2 || task?.finish === true || task?.status === "success" || task?.status === "completed") return result.data;
    if (status === 3 || task?.status === "failed") throw providerMutationError("quark", "copy", result.response.status, task);
    await new Promise((resolve) => setTimeout(resolve, Math.max(200, Number(result.data?.metadata?.tq_gap) || intervalMs)));
  }
  throw new Error(`夸克网盘复制任务超时（任务状态未完成）`);
}

async function createAliyunFolder(session: StoredSession, driveId: string, parentFileId: string, name: string): Promise<{ response: Response; data: any }> {
  const body = { name, type: "folder", parent_file_id: parentFileId, drive_id: driveId, check_name_mode: "auto_rename" };
  const primary = await providerRequest(
    "https://api.aliyundrive.com/adrive/v2/file/createWithFolders",
    { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(body) },
    session,
  );
  if (primary.response.ok || ![404, 405].includes(primary.response.status)) return primary;
  // Older accounts/API deployments expose the same request at /v2/file/create.
  return await providerRequest(
    "https://api.aliyundrive.com/v2/file/create",
    { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(body) },
    session,
  );
}

export async function mutateProviderFile(
  providerId: ProviderId,
  operation: ProviderFileOperation,
  input: ProviderFileMutationInput,
  sessionPayload?: string,
  sessionKey?: string,
): Promise<void> {
  loginLog("file_mutation_start", { providerId, operation, sessionPayloadPresent: Boolean(sessionPayload), sessionKey: sessionKey || providerId, activeProvider: loginProvider, windowAvailable: Boolean(loginWindow && !loginWindow.isDestroyed()) });
  if (providerId === "baidu") {
    // Baidu mutations are plain HTTP against pan.baidu.com, so the shared
    // hidden window is never involved: a concurrent Aliyun/Quark task can no
    // longer navigate it out from under an in-flight Baidu request.
    if (!sessionPayload) throw new Error("百度网盘操作缺少会话信息，请重新登录后重试");
    const storedSession = sessionFromPayload(providerId, sessionPayload);
    const context: BaiduContext = { session: storedSession, accountKey: sessionKey || providerId };
    await assertProviderLoggedIn(providerId, context);
    let result: BaiduMutationResult;
    if (operation === "delete") {
      result = await baiduDelete(context, input.paths?.length ? input.paths : [input.path]);
    } else if (operation === "mkdir" || operation === "copy") {
      // A QR/browser session has the web bdstoken but not the OAuth PCS
      // access token required by /rest/2.0/pcs/file, so paste and folder
      // creation go through the web endpoint and its {path, dest, newname}
      // payload.
      result = await executeBaiduMutation(operation, input, context);
    } else {
      const pcs = await requestBaiduPcs(operation, input, storedSession);
      result = { status: pcs.response.status, errno: pcs.data?.errno, errmsg: pcs.data?.errmsg || pcs.data?.error_msg || pcs.data?.message, code: pcs.data?.code, success: pcs.response.ok && (!pcs.data?.errno || pcs.data.errno === 0), responseKeys: Object.keys(pcs.data || {}).slice(0, 20) };
    }
    loginLog("file_mutation", {
      providerId,
      operation,
      fileIdPresent: Boolean(input.fileId),
      fileIdLength: input.fileId?.length || 0,
      httpStatus: result.status,
      errno: result.errno,
      bdstokenPresent: result.bdstokenPresent,
      errorDetail: result.errmsg?.slice(0, 200),
      code: result.code,
      responseKeys: result.responseKeys,
    });
    // 百度 /api/create: errno -8 = 同名已存在（幂等，视为成功）；-7 = 名字含非法
    // 字符（如 emoji，目录根本没建成）。渲染层已在目标端清洗过名字，这里兜底。
    const mkdirAlreadyExists = operation === "mkdir"
      && result.status >= 200 && result.status < 300
      && result.errno === -8;
    if (!mkdirAlreadyExists && (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0) || result.success === false)) {
      const operationName = operation === "delete" ? "删除" : operation === "mkdir" ? "新建文件夹" : operation === "rename" ? "重命名" : "复制";
      // errmsg 常为空（百度只回 errno），带上 errno 才不会得到一句毫无信息量的 "HTTP 200"。
      const detail = result.errno === -7
        ? "目录名含百度不允许的字符（如 emoji）"
        : (result.errmsg || (typeof result.errno === "number" ? `errno ${result.errno}` : `HTTP ${result.status}`));
      throw new Error(`百度网盘${operationName}失败：${detail}`);
    }
    return;
  }

  if (providerId === "yun139") {
    // 与百度一致：控制面全在主进程直连，不去动共享隐藏窗口。
    if (!sessionPayload) throw new Error("中国移动云盘操作缺少会话信息，请重新登录后重试");
    await mutateYun139File(operation, input, sessionFromPayload(providerId, sessionPayload), sessionKey || providerId);
    return;
  }

  const restored = sessionPayload ? await restoreProviderSession(providerId, sessionPayload, sessionKey) : null;
  if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) {
    throw new Error(`当前没有对应${providers[providerId].name}的登录会话`);
  }
  const session: StoredSession = restored || activeSession || { providerId };

  if (!input.fileId && !input.fileIds?.length && operation !== "mkdir") throw new Error(`${providers[providerId].name}${operation === "copy" ? "复制" : operation === "rename" ? "重命名" : "删除"}失败：缺少云盘文件 ID，请刷新文件列表后重试`);

  if (providerId === "aliyun") {
    if (!session.accessToken) throw new Error(`阿里云盘${operation === "delete" ? "删除" : operation === "mkdir" ? "新建文件夹" : operation === "rename" ? "重命名" : "复制"}失败：登录令牌不存在，请重新登录`);
    const driveId = input.driveId || await resolveAliyunDriveId(session, sessionKey || "aliyun");
    const parentFileId = input.parentFileId || "root";
    if ((input.fileIds?.length || 0) > 1) {
      // Aliyun's public v2 mutation endpoint is single-file.  Keep one IPC
      // operation for the UI, but execute the provider calls concurrently.
      await Promise.all(input.fileIds!.map((fileId, index) => mutateProviderFile(providerId, operation, {
        ...input,
        fileId,
        fileIds: undefined,
        paths: input.paths ? [input.paths[index] || input.path] : undefined,
      }, undefined, sessionKey)));
      return;
    }
    const result = operation === "delete"
      ? await providerRequest(
        "https://api.aliyundrive.com/v2/recyclebin/trash",
        {
          method: "POST",
          headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ file_id: input.fileId, drive_id: driveId }),
        },
        session,
      )
      : operation === "copy"
        ? await providerRequest(
          "https://api.aliyundrive.com/v2/file/copy",
          {
            method: "POST",
            headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" },
            body: JSON.stringify({
              file_id: input.fileId,
              drive_id: driveId,
              to_drive_id: input.targetDriveId || driveId,
              to_parent_file_id: parentFileId,
              ...(input.newName ? { new_name: input.newName } : {}),
              auto_rename: true,
            }),
          },
          session,
        )
        : operation === "mkdir"
          ? await createAliyunFolder(session, driveId, parentFileId, input.path.slice(input.path.lastIndexOf("/") + 1))
          : await providerRequest(
            "https://api.aliyundrive.com/v3/file/update",
            {
              method: "POST",
              headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" },
              body: JSON.stringify({ file_id: input.fileId, name: input.newName || input.newPath?.slice(input.newPath.lastIndexOf("/") + 1), drive_id: driveId, check_name_mode: "refuse" }),
            },
            session,
          );
    loginLog("file_mutation", {
      providerId,
      operation,
      fileIdPresent: Boolean(input.fileId),
      fileIdLength: input.fileId?.length || 0,
      httpStatus: result.response.status,
      responseCode: result.data?.code,
      responseFileIdPresent: Boolean(result.data?.file_id),
      responseType: result.data?.type,
      responseKeys: Object.keys(result.data || {}).slice(0, 20),
    });
    if ((operation === "delete" && ![202, 204].includes(result.response.status)) && !providerResponseSucceeded(result.response, result.data)) {
      throw providerMutationError(providerId, operation, result.response.status, result.data);
    }
    if (operation !== "delete" && !providerResponseSucceeded(result.response, result.data)) throw providerMutationError(providerId, operation, result.response.status, result.data);
    return;
  }

  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000" });
  // Quark's create-folder endpoint is the collection endpoint itself;
  // other mutations use the named action endpoints.
  const endpoint = operation === "delete" ? "delete" : operation === "copy" ? "copy" : operation === "mkdir" ? "" : "rename";
  const fileIds = input.fileIds?.length ? input.fileIds : [input.fileId];
  const body = operation === "delete" || operation === "copy"
    ? { action_type: operation === "delete" ? 2 : 1, ...(operation === "copy" ? { to_pdir_fid: input.parentFileId || "0" } : {}), filelist: fileIds, exclude_fids: [] }
    : operation === "mkdir"
      ? { dir_init_lock: false, dir_path: "", file_name: input.path.slice(input.path.lastIndexOf("/") + 1), pdir_fid: input.parentFileId || "0" }
      : { fid: input.fileId, file_name: input.newName || input.newPath?.slice(input.newPath.lastIndexOf("/") + 1) };
  const result = await providerRequest(
    `https://drive-pc.quark.cn/1/clouddrive/file${endpoint ? `/${endpoint}` : ""}?${query}`,
    { method: "POST", headers: { accept: "application/json, text/plain, */*", "content-type": "application/json" }, body: JSON.stringify(body) },
    session,
  );
  loginLog("file_mutation", {
    providerId,
    operation,
    fileIdPresent: true,
    fileIdLength: input.fileId?.length || 0,
    httpStatus: result.response.status,
    taskIdPresent: Boolean(quarkTaskId(result.data)),
    taskStatus: result.data?.data?.status ?? result.data?.status,
    responseKeys: Object.keys(result.data || {}).slice(0, 20),
    dataKeys: Object.keys(result.data?.data || {}).slice(0, 20),
  });
  if (!providerResponseSucceeded(result.response, result.data)) {
    throw providerMutationError(providerId, operation, result.response.status, result.data);
  }
  const taskId = quarkTaskId(result.data);
  if (taskId) await waitForQuarkTask(session, taskId);
}

// Accounts whose Baidu login probe already succeeded. Every Baidu operation
// checks the login state, and that probe is a real network round trip - it used
// to run once per file inside a batch upload, adding hundreds of milliseconds to
// each file. A success stays valid until that account's session is replaced.
const baiduProbeKeys = new Set<string>();

/**
 * Aliyun and Quark still need the shared hidden window parked on their origin,
 * so that assertion stays. Baidu's login state is checked over plain HTTP
 * against /api/quota instead, because the window is shared: a concurrent task
 * could navigate it away and make a perfectly valid Baidu session look expired.
 */
async function assertProviderLoggedIn(providerId: ProviderId, context?: BaiduContext): Promise<void> {
  // 移动云盘的凭据就在会话里、请求全在主进程发起，没有"窗口在不在对的域名上"这个
  // 失败模式；真正的校验由每个接口自己做，它会给出准确的认证错误。
  if (providerId === "yun139") return;
  if (providerId !== "baidu") {
    if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) throw new Error("当前没有对应网盘的登录窗口");
    return;
  }
  if (!context) throw new Error("百度网盘登录校验缺少会话信息，请重新登录后重试");
  if (baiduProbeKeys.has(context.accountKey)) return;
  await baiduRequireLogin(context.session);
  baiduProbeKeys.add(context.accountKey);
}
