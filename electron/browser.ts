import { app, BrowserWindow } from "electron";
import { chromium, type Browser } from "playwright-core";
import QRCode from "qrcode";
import { appendFileSync, closeSync, createWriteStream, mkdirSync, openSync, readSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ProviderId, RemoteItem, ShareRecord } from "./types.js";
import { providers } from "./providers/index.js";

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
};

export type LoginStartResult = { mode: "browser" | "qrcode"; qrDataUrl?: string; expiresAt?: number };

type CookieJar = Record<string, string>;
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

function clearAliyunDriveCache(accountKey?: string): void {
  if (accountKey) {
    aliyunDriveIds.delete(accountKey);
    return;
  }
  aliyunDriveIds.clear();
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

function cookieHeader(jar: CookieJar): string { return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join("; "); }

function safeLoginError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || "未知错误");
  return message
    .replace(/(access[_-]?token|refresh[_-]?token|service[_-]?ticket|cookie)\s*[:=]\s*[^\s,;]+/gi, "$1=[已隐藏]")
    .replace(/([?&](?:token|st|request_id|refresh_token|access_token|ck|bizExt)=)[^&\s]+/gi, "$1[已隐藏]");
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
  return providerId === "aliyun" ? "https://www.alipan.com/drive" : providerId === "quark" ? "https://pan.quark.cn/" : "https://pan.baidu.com/";
}

function ensureLoginWindow(): BrowserWindow {
  if (loginWindow && !loginWindow.isDestroyed()) return loginWindow;
  loginWindow = new BrowserWindow({ width: 560, height: 760, minWidth: 480, minHeight: 620, title: "网盘扫码登录", autoHideMenuBar: true, show: false, parent: BrowserWindow.getAllWindows()[0], webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  loginWindow.on("closed", () => {
    captureGeneration += 1;
    autoCaptureRunning = false;
    officialLogin = null;
    loginWindow = null;
    loginProvider = null;
    restoredSessionKey = null;
    activeSession = null;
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

export async function connectBrowser(debugPort: number): Promise<void> { if (browser?.isConnected()) await browser.close(); browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`); }

export async function openProviderLogin(providerId: ProviderId, onCaptured?: (session: CapturedProviderSession) => Promise<void>, onStatus?: (status: LoginStatus) => void): Promise<void> {
  const window = ensureLoginWindow();
  loginProvider = providerId; restoredSessionKey = null; activeSession = null;
  if (providerId === "aliyun") clearAliyunDriveCache();
  // Invalidate a previous polling loop before starting a new QR session. A
  // cancelled/expired window must never block the next login attempt.
  captureGeneration += 1;
  autoCaptureRunning = false;
  officialLogin = null;
  window.setTitle(`${providers[providerId].name}扫码登录`); window.show(); window.focus();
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
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(await qrPage("阿里云盘", data.codeContent))}`);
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
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(await qrPage("夸克网盘", qrUrl))}`);
    if (onCaptured) startAutoCapture(providerId, onCaptured, onStatus);
    return;
  }
  await window.loadURL(loginUrl(providerId)); await revealLoginPanel(providerId);
  if (onCaptured) startBrowserAutoCapture(providerId, onCaptured, onStatus);
}

async function qrPage(providerName: string, value: string): Promise<string> {
  const image = await QRCode.toDataURL(value, { width: 280, margin: 2 });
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

function sessionCookieHeader(session: StoredSession): string {
  const values = new Map<string, string>();
  for (const cookie of session.cookies || []) {
    const name = String(cookie.name || "");
    if (name) values.set(name, String(cookie.value || ""));
  }
  return cookieHeader(Object.fromEntries(values));
}

function sessionCookieHeaderForHost(session: StoredSession, host: string, path = "/"): string {
  const values = new Map<string, string>();
  for (const cookie of session.cookies || []) {
    const name = String(cookie.name || "");
    const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
    const cookiePath = String(cookie.path || "/");
    const domainMatches = domain === host || host.endsWith(`.${domain}`);
    const pathMatches = path.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`) || path === cookiePath;
    if (name && domainMatches && pathMatches) values.set(name, String(cookie.value || ""));
  }
  return cookieHeader(Object.fromEntries(values));
}

async function providerRequest(url: string, init: RequestInit, session: StoredSession): Promise<{ response: Response; data: any }> {
  const request = async (): Promise<{ response: Response; data: any }> => {
    const headers = new Headers(init.headers);
    if (session.providerId === "aliyun" && session.accessToken) headers.set("authorization", `Bearer ${session.accessToken}`);
    headers.set("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36");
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
  if (!activeSession || (sessionKey && restoredSessionKey !== sessionKey)) return null;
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
  if (session.providerId !== providerId) throw new Error(`${providers[providerId].name}本地会话数据无效`);

  if (providerId === "baidu") {
    await listBaiduFilesDirect(session, "root", accountKey);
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
    showempty: "0",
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
      cookie: sessionCookieHeader(session),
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
): Promise<{ status: number; errno?: number; errmsg?: string; bdstokenPresent?: boolean; code?: number | string; success?: boolean; taskIdPresent?: boolean; responseKeys?: string[] }> {
  const paths = (input.paths?.length ? input.paths : [input.path]).map((value) => String(value));
  const path = JSON.stringify(paths[0]);
  const targetDirectory = input.targetPath || "/";
  const copyList = JSON.stringify(paths.map((sourcePath, index) => ({
    // This is the web filemanager payload used by public Baidu SDKs:
    // destination directory is `dest`, and the resulting name is
    // `newname`. The PCS API uses a different {from, to} payload.
    path: sourcePath,
    dest: targetDirectory,
    newname: input.newNames?.[index] || (index === 0 && input.newName ? input.newName : sourcePath.slice(sourcePath.lastIndexOf("/") + 1)),
  })));
  const script = operation === "mkdir"
    ? `(async () => {
        const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
        const tokenData = await tokenResponse.json().catch(() => ({}));
        const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
        const response = await fetch("/api/create?a=commit&clienttype=0&web=1&app_id=250528&bdstoken=" + encodeURIComponent(bdstoken), { method: "POST", credentials: "include", headers: { "Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" }, body: new URLSearchParams({ path: ${path}, isdir: "1", block_list: "[]" }).toString() });
        const data = await response.json().catch(() => ({}));
        return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message, bdstokenPresent: Boolean(bdstoken), code: data.code, success: response.ok && data.errno === 0, taskIdPresent: Boolean(data.taskid), responseKeys: Object.keys(data || {}).slice(0, 20) };
      })()`
    : `(async () => {
        const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
        const tokenData = await tokenResponse.json().catch(() => ({}));
        const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
        // Public Baidu web SDKs use {path, dest, newname} here. Do not
        // substitute the PCS {from, to} request: a browser session may not
        // have a PCS access token.
        const filelist = ${JSON.stringify(copyList)};
        const response = await fetch("/api/filemanager?async=2&onnest=fail&opera=copy&bdstoken=" + encodeURIComponent(bdstoken) + "&clienttype=0&app_id=250528&web=1&dp-logid=" + Date.now(), { method: "POST", credentials: "include", headers: { "Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" }, body: new URLSearchParams({ filelist }).toString() });
        const data = await response.json().catch(() => ({}));
        let task = data;
        if (response.ok && data.errno === 0 && data.taskid) {
          for (let attempt = 0; attempt < 20; attempt += 1) {
            const taskResponse = await fetch("/api/taskquery?taskid=" + encodeURIComponent(data.taskid) + "&bdstoken=" + encodeURIComponent(bdstoken), { credentials: "include" });
            task = await taskResponse.json().catch(() => ({}));
            if (task.errno !== 0 || task.status === "success" || task.status === "failed" || task.task_errno) break;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
        const errorDetail = task.errno ?? data.errno ? JSON.stringify({ errno: task.errno ?? data.errno, info: task.info ?? data.info, message: task.message ?? data.message }) : undefined;
        return { status: response.status, errno: task.errno ?? data.errno, errmsg: task.errmsg || task.errorMsg || task.info || data.errmsg || data.info || data.message || errorDetail, bdstokenPresent: Boolean(bdstoken), code: task.code ?? data.code, success: response.ok && (task.errno ?? data.errno) === 0 && task.status !== "failed" && !task.task_errno, taskIdPresent: Boolean(data.taskid), responseKeys: Object.keys(task || {}).slice(0, 20) };
      })()`;
  return await executeApi(script);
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
  await loginWindow.webContents.executeJavaScript("try { localStorage.clear(); sessionStorage.clear(); } catch {}", true).catch(() => undefined);
}

export async function logoutProviderSession(providerId: ProviderId): Promise<void> {
  if (loginProvider !== providerId) return;
  captureGeneration += 1;
  autoCaptureRunning = false;
  officialLogin = null;
  if (providerId === "aliyun") clearAliyunDriveCache();
  await clearProviderSession(providerId);
  activeSession = null;
  restoredSessionKey = null;
  loginProvider = null;
}

export async function restoreProviderSession(providerId: ProviderId, payload: string, sessionKey?: string): Promise<void> {
  const key = sessionKey || providerId;
  loginLog("session_restore_start", { providerId, sessionKey: key, activeProvider: loginProvider, windowAvailable: Boolean(loginWindow && !loginWindow.isDestroyed()) });
  if (restoredSessionKey === key && loginWindow && !loginWindow.isDestroyed() && loginProvider === providerId) return;
  const session = JSON.parse(payload) as StoredSession; const window = ensureLoginWindow();
  if (providerId === "aliyun" && restoredSessionKey !== key) clearAliyunDriveCache(key);
  if (restoredSessionKey && restoredSessionKey !== key) await clearProviderSession(providerId);
  loginProvider = providerId; activeSession = session; window.hide();
  for (const cookie of Array.isArray(session.cookies) ? session.cookies : []) {
    const domain = String(cookie.domain || "").replace(/^\./, ""); const name = String(cookie.name || ""); if (!domain || !name) continue;
    await window.webContents.session.cookies.set({ url: `https://${domain}${String(cookie.path || "/")}`, name, value: String(cookie.value || ""), domain: String(cookie.domain), path: String(cookie.path || "/"), secure: Boolean(cookie.secure), httpOnly: Boolean(cookie.httpOnly), expirationDate: typeof cookie.expirationDate === "number" ? cookie.expirationDate : undefined });
  }
  if (providerId === "aliyun" && session.accessToken) {
    // The official web client reads its auth object from this origin's local
    // storage. API requests alone work with the saved token, but the share
    // page otherwise redirects to sign-in before it can issue its signed call.
    await refreshAliyunSessionToken(session);
    await window.loadURL(loginUrl(providerId)).catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes("ERR_ABORTED")) throw error;
    });
    await window.webContents.executeJavaScript(`(() => {
      const token = ${JSON.stringify({
        access_token: session.accessToken,
        refresh_token: session.refreshToken || "",
        expires_in: 7200,
        expire_time: new Date(Date.now() + 7200_000).toISOString(),
      })};
      localStorage.setItem("token", JSON.stringify(token));
    })()`, true);
    await window.loadURL("https://www.alipan.com/drive/file/share?_f=tab").catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes("ERR_ABORTED")) throw error;
    });
  } else {
    await window.loadURL(loginUrl(providerId));
  }
  if (session.localStorage && Object.keys(session.localStorage).length) { await window.webContents.executeJavaScript(`(() => { const values = ${JSON.stringify(session.localStorage)}; for (const [key, value] of Object.entries(values)) localStorage.setItem(key, String(value)); })()`, true); await window.webContents.reload(); }
  restoredSessionKey = key;
  loginLog("session_restore_done", { providerId, sessionKey: key, activeProvider: loginProvider, windowAvailable: Boolean(loginWindow && !loginWindow.isDestroyed()), cookieCount: session.cookies?.length || 0, hasAccessToken: Boolean(session.accessToken) });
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
    activeSession = session;
    officialLogin = null;
    return session;
  }
  const domains = providers[providerId].domains; let cookies: unknown[] = []; let localStorage: Record<string, string> = {};
  if (loginWindow && !loginWindow.isDestroyed() && loginProvider === providerId) { const map = new Map<string, unknown>(); for (const domain of domains) for (const item of await loginWindow.webContents.session.cookies.get({ url: `https://${domain}/` })) map.set(`${item.domain}|${item.path}|${item.name}`, item); cookies = [...map.values()]; localStorage = await loginWindow.webContents.executeJavaScript("Object.fromEntries(Object.entries(window.localStorage))", true).catch(() => ({})); }
  else if (browser?.isConnected()) { const context = browser.contexts()[0]; cookies = await context.cookies(domains.map((domain) => `https://${domain}`)); const page = context.pages().find((candidate) => domains.some((domain) => candidate.url().includes(domain))); localStorage = page ? await page.evaluate(() => Object.fromEntries(Object.entries(window.localStorage))) : {}; }
  else throw new Error("请先点击“打开扫码窗口”，扫码完成后再采集账号");
  if (!cookies.length && !Object.keys(localStorage).length) throw new Error("当前浏览器中没有发现该网盘的登录会话，请扫码后再试");
  const identity = await captureIdentity(providerId); if (!identity.ok) throw new Error(identity.message || `${providers[providerId].name}尚未完成登录，请扫码后再试`);
  if (providerId === "baidu") await assertProviderLoggedIn(providerId);
  loginWindow?.hide(); activeSession = { providerId, cookies: cookies as Array<Record<string, unknown>>, localStorage, ...identity }; return activeSession;
}

async function executeApi<T>(script: string): Promise<T> { if (!loginWindow || loginWindow.isDestroyed()) throw new Error("后台会话不可用，请重新登录"); return await loginWindow.webContents.executeJavaScript(script, true) as T; }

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

function shareRecordDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const numeric = typeof value === "number" || /^\d+$/.test(String(value));
  const date = new Date(numeric ? Number(value) * (Number(value) < 10_000_000_000 ? 1000 : 1) : value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function shareRecordStatus(item: any, expiresAt?: string): ShareRecord["status"] {
  const raw = String(item?.status || item?.share_status || item?.state || "").toLowerCase();
  if (raw.includes("cancel") || raw === "0" || raw === "disabled" || item?.cancelled === true) return "canceled";
  if (raw.includes("expire") || item?.expired === true || (expiresAt && new Date(expiresAt).getTime() <= Date.now())) return "expired";
  if (raw.includes("enable") || raw === "1" || raw === "active") return "active";
  // Baidu's active share records do not include an explicit status field.
  // A record returned by its official list endpoint is therefore active unless
  // the provider separately marks it canceled or expired above.
  return "active";
}

function mapShareRecord(providerId: ProviderId, accountId: string, item: any): ShareRecord {
  const id = shareValue(item, ["share_id", "shareId", "shareid", "id"]) || crypto.randomUUID();
  const urlValue = shareValue(item, ["share_url", "shareUrl", "url", "link"]);
  const url = urlValue ? assertOfficialShareUrl(providerId, urlValue.includes("/s/") ? urlValue : urlValue) : undefined;
  const expiresAt = shareRecordDate(item?.expiration || item?.expire_time || item?.expired_at || item?.expiredAt);
  return {
    id,
    accountId,
    providerId,
    fileName: String(item?.share_name || item?.share_title || item?.file_name || item?.name || item?.title || item?.server_filename || "未命名分享"),
    url,
    password: shareValue(item, ["share_pwd", "sharePWD", "sharePwd", "pwd", "password"]),
    viewCount: Number(item?.view_count ?? item?.views ?? item?.browse_count ?? item?.visit_count ?? item?.browseCount) || 0,
    createdAt: shareRecordDate(item?.created_at || item?.create_time || item?.ctime || item?.createdAt),
    expiresAt,
    status: shareRecordStatus(item, expiresAt),
  };
}

async function listBaiduShares(session: StoredSession, accountId: string): Promise<ShareRecord[]> {
  void session;
  await assertProviderLoggedIn("baidu");
  const result = await executeApi(`(async () => {
    const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
    if (!bdstoken) return { status: tokenResponse.status, errno: -1, errmsg: "百度网盘未返回 bdstoken", records: [], responseKeys: Object.keys(tokenData || {}) };
    const response = await fetch("/share/record?channel=chunlei&web=1&app_id=250528&clienttype=0&start=0&num=100&order=time&desc=1&bdstoken=" + encodeURIComponent(bdstoken), { credentials: "include", headers: { Accept: "application/json, text/plain, */*", "X-Requested-With": "XMLHttpRequest" } });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message, records: data.list || data.items || data.records || data.data?.list || [], responseKeys: Object.keys(data || {}) };
  })()`) as { status: number; errno?: number; errmsg?: string; records?: any[]; responseKeys?: string[] };
  loginLog("share_list", { providerId: "baidu", httpStatus: result.status, errno: result.errno, itemCount: result.records?.length || 0, responseKeys: result.responseKeys?.slice(0, 20) });
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘分享记录获取失败：${result.errmsg || `HTTP ${result.status}`}`);
  return (result.records || []).map((item) => {
    const normalized = { ...item, share_url: item.share_url || item.link || (item.shorturl ? `https://pan.baidu.com/s/${item.shorturl}` : undefined), share_id: item.share_id || item.shareid };
    return mapShareRecord("baidu", accountId, normalized);
  });
}

async function listAliyunSharesFromOfficialPage(): Promise<any> {
  if (!loginWindow || loginWindow.isDestroyed()) throw new Error("阿里云盘后台会话不可用，请重新登录");
  const debuggerClient = loginWindow.webContents.debugger;
  const shareListPattern = /\/adrive\/v3\/share_link\/list(?:\?|$)/;
  let attached = false;
  try {
    debuggerClient.attach("1.3");
    attached = true;
    await debuggerClient.sendCommand("Network.enable", { maxTotalBufferSize: 50_000_000, maxResourceBufferSize: 10_000_000 });
    await debuggerClient.sendCommand("Network.setCacheDisabled", { cacheDisabled: true });
    let captured: { status: number; data: any } | undefined;
    for (let pageAttempt = 1; pageAttempt <= 2 && !captured; pageAttempt += 1) {
      const observedRequests: Array<{ path: string; status: number; type: string }> = [];
      let responseListener: ((_event: Electron.Event, method: string, params: { requestId?: string; type?: string; response?: { url?: string; status?: number } }) => void) | undefined;
      let shareRequest: { id: string; status: number } | undefined;
      try {
        captured = await new Promise<{ status: number; data: any }>((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("未捕获官方分享列表请求")), 12_000);
          responseListener = (_event, method, params) => {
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
                  clearTimeout(timeout);
                  resolve({ status: request.status, data: JSON.parse(text) });
                  return;
                } catch (error) {
                  lastError = error;
                  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100 * (attempt + 1)));
                }
              }
              clearTimeout(timeout);
              reject(lastError instanceof Error ? lastError : new Error("阿里云盘官方分享记录响应不可读取"));
            })();
          };
          debuggerClient.on("message", responseListener);
          const url = `https://www.alipan.com/drive/file/share?_f=tab&_cb=${Date.now()}_${pageAttempt}`;
          void loginWindow!.loadURL(url).catch((error: unknown) => {
            if (!(error instanceof Error) || !error.message.includes("ERR_ABORTED")) reject(error);
          });
        });
      } catch (error) {
        const pageUrl = loginWindow.webContents.getURL();
        let pagePath = "[无效URL]";
        try { pagePath = new URL(pageUrl).pathname; } catch { /* diagnostics only */ }
        loginLog("aliyun_share_list_capture_missed", {
          attempt: pageAttempt,
          reason: error instanceof Error ? safeLoginError(error) : "unknown",
          pagePath,
          observedRequests: observedRequests.slice(-12),
        });
        if (pageAttempt === 2) throw new Error("阿里云盘官方分享页未发出记录请求，请稍后重试");
      } finally {
        if (responseListener) debuggerClient.removeListener("message", responseListener);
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

async function listAliyunShares(session: StoredSession, accountId: string): Promise<ShareRecord[]> {
  void session;
  try {
    const data = await listAliyunSharesFromOfficialPage();
    return shareRecordsFrom(data).map((item) => mapShareRecord("aliyun", accountId, item));
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知错误";
    throw new Error(`阿里云盘分享记录获取失败：${message}`);
  }
}

async function listQuarkShares(session: StoredSession, accountId: string): Promise<ShareRecord[]> {
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", _page: "1", _size: "100", _order_field: "created_at", _order_type: "desc", _fetch_total: "1", _fetch_notify_follow: "1", _filter: "all", _share_type: "0,1" });
  const result = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/share/mypage/detail?${query}`, { method: "GET", headers: { accept: "application/json, text/plain, */*" } }, session);
  if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`夸克网盘分享记录获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  return shareRecordsFrom(result.data).map((item) => mapShareRecord("quark", accountId, item));
}

export async function listProviderShares(providerId: ProviderId, sessionPayload: string, accountId: string): Promise<ShareRecord[]> {
  await restoreProviderSession(providerId, sessionPayload, accountId);
  const session = activeSession || { providerId } as StoredSession;
  return providerId === "baidu" ? listBaiduShares(session, accountId) : providerId === "aliyun" ? listAliyunShares(session, accountId) : listQuarkShares(session, accountId);
}

export async function cancelProviderShare(providerId: ProviderId, shareId: string, sessionPayload: string, accountId: string): Promise<boolean> {
  await restoreProviderSession(providerId, sessionPayload, accountId);
  const session = activeSession || { providerId } as StoredSession;
  if (providerId === "baidu") {
    void session;
    await assertProviderLoggedIn("baidu");
    const result = await executeApi(`(async () => {
      const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
      if (!bdstoken) return { status: tokenResponse.status, errno: -1, errmsg: "百度网盘未返回 bdstoken" };
      const response = await fetch("/share/cancel?channel=chunlei&web=1&app_id=250528&clienttype=0&bdstoken=" + encodeURIComponent(bdstoken), { method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" }, body: new URLSearchParams({ shareid_list: JSON.stringify([${JSON.stringify(shareId)}]) }).toString() });
      const data = await response.json().catch(() => ({}));
      return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message };
    })()`) as { status: number; errno?: number; errmsg?: string };
    loginLog("share_cancel", { providerId: "baidu", httpStatus: result.status, errno: result.errno });
    if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘取消分享失败：${result.errmsg || `HTTP ${result.status}`}`);
    return true;
  }
  const url = providerId === "aliyun" ? "https://api.aliyundrive.com/adrive/v2/share_link/cancel" : "https://drive-pc.quark.cn/1/clouddrive/share/delete?pr=ucpro&fr=pc&uc_param_str=";
  const result = await providerRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(providerId === "aliyun" ? { share_id: shareId } : { share_ids: [shareId] }) }, session);
  if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`${providers[providerId].name}取消分享失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  return true;
}

function shareFileId(file: RemoteItem): string {
  return String(file.providerMeta?.fileId || file.providerMeta?.fsId || file.id);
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
      : ["pan.quark.cn"];
  if (url.protocol !== "https:" || !allowed.includes(url.hostname.toLowerCase())) throw new Error(`${providers[providerId].name}接口返回的分享链接不是官方域名`);
  return url.toString();
}

async function createBaiduShare(input: CreateShareInput): Promise<ProviderShare> {
  const fileId = shareFileId(input.file);
  const result = await executeApi(`(async () => {
    const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
    if (!bdstoken) return { status: tokenResponse.status, errno: -1, errmsg: "百度网盘未返回 bdstoken" };
    const body = new URLSearchParams({
      fid_list: JSON.stringify([${JSON.stringify(fileId)}]),
      schannel: "4",
      channel_list: "[]",
      period: ${String(input.expireDays > 0 ? input.expireDays : 0)},
      pwd: ${JSON.stringify(input.password || "")},
    });
    const response = await fetch("/share/pset?channel=chunlei&web=1&app_id=250528&clienttype=0&bdstoken=" + encodeURIComponent(bdstoken), { method: "POST", credentials: "include", headers: { "Accept": "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" }, body: body.toString() });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message, link: data.link || data.share_url || data.shareUrl, shorturl: data.shorturl, shareid: data.shareid, share_pwd: data.share_pwd || data.pwd };
  })()`) as { status: number; errno?: number; errmsg?: string; link?: string; shorturl?: string; shareid?: string | number; share_pwd?: string };
  if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘分享失败：${result.errmsg || `HTTP ${result.status}`}`);
  const returnedUrl = result.link || (result.shorturl ? `https://pan.baidu.com/s/${result.shorturl}` : undefined);
  return { url: assertOfficialShareUrl("baidu", returnedUrl), password: result.share_pwd || input.password, shareId: result.shareid ? String(result.shareid) : undefined };
}

async function createAliyunShare(input: CreateShareInput, session: StoredSession, accountKey: string): Promise<ProviderShare> {
  if (!session.accessToken) throw new Error("阿里云盘登录令牌不存在，请重新登录");
  const driveId = String(input.file.providerMeta?.driveId || await resolveAliyunDriveId(session, accountKey));
  const expiration = input.expireDays > 0 ? new Date(Date.now() + input.expireDays * 86400_000).toISOString() : null;
  const body = { drive_id: driveId, file_id_list: [shareFileId(input.file)], expiration, ...(input.password ? { share_pwd: input.password } : {}) };
  const result = await providerRequest("https://api.aliyundrive.com/adrive/v2/share_link/create", { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(body) }, session);
  if (!result.response.ok || result.data?.code) throw new Error(`阿里云盘分享失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  const url = shareValue(result.data, ["share_url", "shareUrl", "url"]);
  return { url: assertOfficialShareUrl("aliyun", url), password: shareValue(result.data, ["share_pwd", "sharePWD", "sharePwd"]) || input.password, shareId: shareValue(result.data, ["share_id", "shareId"]) };
}

async function createQuarkShare(input: CreateShareInput, session: StoredSession): Promise<ProviderShare> {
  const query = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000" });
  const body = { fid_list: [shareFileId(input.file)], title: input.file.name, url_type: 1, expired_type: input.expireDays > 0 ? 2 : 1, expire_time: input.expireDays > 0 ? input.expireDays * 86400 : 0, ...(input.password ? { password: input.password } : {}) };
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
  return { url: assertOfficialShareUrl("quark", url), password: shareValue(detail.data, ["share_pwd", "sharePwd", "password"]) || input.password, shareId };
}

export async function createProviderShare(providerId: ProviderId, input: CreateShareInput, sessionPayload?: string, sessionKey?: string): Promise<ProviderShare> {
  if (sessionPayload) await restoreProviderSession(providerId, sessionPayload, sessionKey);
  const session = activeSession || { providerId } as StoredSession;
  loginLog("share_create_start", { providerId, sessionKey: sessionKey || providerId, fileIdPresent: Boolean(input.file.id), expireDays: input.expireDays, isPublic: input.isPublic });
  const result = providerId === "baidu"
    ? await (async () => { await assertProviderLoggedIn("baidu"); return createBaiduShare(input); })()
    : providerId === "aliyun"
      ? await createAliyunShare(input, session, sessionKey || providerId)
      : await createQuarkShare(input, session);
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
  if (sessionPayload) await restoreProviderSession(providerId, sessionPayload, sessionKey);
  if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) throw new Error(`请先登录${providers[providerId].name}，再打开文件管理`);
  if (providerId === "baidu") {
    await assertProviderLoggedIn(providerId);
    return await listBaiduFilesDirect(activeSession || { providerId }, parentId, accountKey);
  }
  if (providerId === "aliyun") {
    const session: StoredSession = activeSession || { providerId };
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
  const session: StoredSession = activeSession || { providerId }; const folderId = isRootPath ? "0" : providerParentId || folderIds.get(`${accountKey}:${parentId}`) || parentId; const q = new URLSearchParams({ pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()), __dt: "1000", pdir_fid: folderId, _page: "1", _size: "100", _sort: "file_name:asc" }); const result = await providerRequest("https://drive-pc.quark.cn/1/clouddrive/file/sort?" + q, { headers: { accept: "application/json, text/plain, */*" } }, session); if (!result.response.ok || (result.data.code && result.data.code !== 200)) throw new Error(result.data.message || "夸克网盘文件列表请求失败，请重新登录"); const items = Array.isArray(result.data.data?.list) ? result.data.data.list : Array.isArray(result.data.list) ? result.data.list : []; if (!items.length && result.data.data && !Array.isArray(result.data.data)) throw new Error("夸克网盘返回了未知的文件列表结构，请检查登录 Cookie 是否有效"); return items.map((item: Record<string, unknown>) => { const id = String(item.fid || item.file_fid || item.file_id || crypto.randomUUID()); const name = String(item.file_name || item.name || "未命名文件"); const folder = item.file_type === 0 || item.type === "folder" || item.dir === 1; const path = isRootPath ? "/" + name : parentId + "/" + name; if (folder) folderIds.set(`${accountKey}:${path}`, id); return { id, accountId: accountKey, parentId, name, type: folder ? "folder" : "file", size: typeof item.size === "number" ? item.size : undefined, modifiedAt: typeof item.updated_at === "string" ? item.updated_at : undefined, providerMeta: { path, fileId: id } }; });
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
  parentId?: string;
  parentPath?: string;
  taskId?: string;
};

export type UploadProgress = {
  phase: "preparing" | "hashing" | "uploading" | "committing";
  uploadedBytes: number;
  totalBytes: number;
  partIndex?: number;
  partCount?: number;
};

type UploadProgressCallback = (progress: UploadProgress) => void;

type LocalUploadFile = {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
};

const uploadPartSize = 10 * 1024 * 1024;

function localUploadFile(filePath: string): LocalUploadFile {
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error("选择的路径不是普通文件");
  return { path: filePath, name: basename(filePath), size: stat.size, modifiedAt: Math.floor(stat.mtimeMs / 1000) };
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

function localPartHashes(file: LocalUploadFile, partSize: number, reportProgress?: UploadProgressCallback): { md5: string[]; contentMd5: string; sha1: string; parts: Array<{ offset: number; size: number }> } {
  const wholeMd5 = createHash("md5");
  const wholeSha1 = createHash("sha1");
  const md5: string[] = [];
  const parts: Array<{ offset: number; size: number }> = [];
  for (let offset = 0; offset < file.size; offset += partSize) {
    const size = Math.min(partSize, file.size - offset);
    const part = readLocalPart(file, offset, size);
    wholeMd5.update(part);
    wholeSha1.update(part);
    md5.push(createHash("md5").update(part).digest("hex"));
    parts.push({ offset, size });
    reportProgress?.({ phase: "hashing", uploadedBytes: offset + size, totalBytes: file.size, partIndex: parts.length, partCount: Math.ceil(file.size / partSize) });
  }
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

async function uploadBaiduFile(file: LocalUploadFile, parentPath: string, reportProgress: UploadProgressCallback): Promise<void> {
  await assertProviderLoggedIn("baidu");
  const remotePath = `${parentPath === "/" ? "" : parentPath}/${file.name}`.replaceAll("//", "/");
  const hashes = localPartHashes(file, uploadPartSize, reportProgress);
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  const prepared = await executeApi(`(async () => {
    const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
    const response = await fetch("/api/precreate?channel=chunlei&web=1&app_id=250528&clienttype=0&bdstoken=" + encodeURIComponent(bdstoken), {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" },
      body: new URLSearchParams({ path: ${JSON.stringify(remotePath)}, size: ${String(file.size)}, isdir: "0", autoinit: "1", rtype: "3", block_list: ${JSON.stringify(JSON.stringify(hashes.md5))} }).toString(),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message, uploadId: data.uploadid || "", returnType: data.return_type, bdstoken };
  })()`) as { status: number; errno?: number; errmsg?: string; uploadId?: string; returnType?: number; bdstoken?: string };
  if (prepared.status < 200 || prepared.status >= 300 || (typeof prepared.errno === "number" && prepared.errno !== 0)) throw new Error(`百度网盘上传预创建失败：${prepared.errmsg || `HTTP ${prepared.status}`}`);
  if (!prepared.bdstoken) throw new Error("百度网盘上传预创建未返回 bdstoken");
  if (!prepared.uploadId && prepared.returnType !== 2) throw new Error("百度网盘上传预创建未返回 uploadid");
  if (prepared.uploadId) {
    const session = activeSession || { providerId: "baidu" } as StoredSession;
    for (const [index, part] of hashes.parts.entries()) {
      reportProgress({ phase: "uploading", uploadedBytes: part.offset, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
      const form = new FormData();
      form.append("file", new Blob([uploadPartBytes(file, part.offset, part.size)], { type: uploadMimeType(file.name) }), file.name);
      const query = new URLSearchParams({ method: "upload", app_id: "250528", path: remotePath, uploadid: prepared.uploadId, partseq: String(index) });
      const response = await fetch(`https://d.pcs.baidu.com/rest/2.0/pcs/superfile2?${query}`, {
        method: "POST",
        headers: { cookie: sessionCookieHeader(session), "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36", referer: "https://pan.baidu.com/disk/main" },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.errno) throw new Error(`百度网盘第 ${index + 1} 个分片上传失败：${data?.errmsg || `HTTP ${response.status}`}`);
      reportProgress({ phase: "uploading", uploadedBytes: part.offset + part.size, totalBytes: file.size, partIndex: index + 1, partCount: hashes.parts.length });
    }
  }
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  const committed = await executeApi(`(async () => {
    const bdstoken = ${JSON.stringify(prepared.bdstoken)};
    const response = await fetch("/api/create?a=commit&channel=chunlei&web=1&app_id=250528&clienttype=0&bdstoken=" + encodeURIComponent(bdstoken), {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" },
      body: new URLSearchParams({ path: ${JSON.stringify(remotePath)}, size: ${String(file.size)}, isdir: "0", uploadid: ${JSON.stringify(prepared.uploadId || "")}, rtype: "3", block_list: ${JSON.stringify(JSON.stringify(hashes.md5))} }).toString(),
    });
    const data = await response.json().catch(() => ({}));
    return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message };
  })()`) as { status: number; errno?: number; errmsg?: string };
  if (committed.status < 200 || committed.status >= 300 || (typeof committed.errno === "number" && committed.errno !== 0)) throw new Error(`百度网盘上传提交失败：${committed.errmsg || `HTTP ${committed.status}`}`);
}

async function uploadAliyunFile(file: LocalUploadFile, parentId: string, session: StoredSession, accountKey: string, reportProgress: UploadProgressCallback): Promise<void> {
  if (!session.accessToken) throw new Error("阿里云盘上传失败：登录令牌不存在，请重新登录");
  const driveId = await resolveAliyunDriveId(session, accountKey);
  const hashes = localPartHashes(file, uploadPartSize, reportProgress);
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  const body = {
    drive_id: driveId,
    parent_file_id: parentId || "root",
    name: file.name,
    type: "file",
    size: file.size,
    check_name_mode: "auto_rename",
    content_hash_name: "sha1",
    content_hash: hashes.sha1,
    part_info_list: hashes.parts.map((_part, index) => ({ part_number: index + 1 })),
  };
  const created = await providerRequest("https://api.aliyundrive.com/adrive/v2/file/createWithFolders", { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify(body) }, session);
  if (!providerResponseSucceeded(created.response, created.data)) throw new Error(`阿里云盘上传预创建失败：${created.data?.message || `HTTP ${created.response.status}`}`);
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
    const response = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": uploadMimeType(file.name) }, body: uploadPartBytes(file, part.offset, part.size), signal: AbortSignal.timeout(120_000) });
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
  const hashes = localPartHashes(file, partSize, reportProgress);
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
  const file = localUploadFile(input.filePath);
  const reportProgress: UploadProgressCallback = (progress) => {
    const normalized = { ...progress, uploadedBytes: Math.max(0, Math.min(progress.uploadedBytes, file.size)), totalBytes: file.size };
    loginLog("upload_phase", { providerId, accountKey, phase: normalized.phase, fileSize: file.size, uploadedBytes: normalized.uploadedBytes, totalBytes: normalized.totalBytes, partIndex: normalized.partIndex, partCount: normalized.partCount });
    onProgress?.(normalized);
  };
  loginLog("upload_start", { providerId, accountKey, fileNameLength: file.name.length, fileSize: file.size, parentIdPresent: Boolean(input.parentId) });
  reportProgress({ phase: "preparing", uploadedBytes: 0, totalBytes: file.size });
  await restoreProviderSession(providerId, sessionPayload, accountKey);
  const session = activeSession || { providerId } as StoredSession;
  if (providerId === "baidu") await uploadBaiduFile(file, input.parentPath || "/", reportProgress);
  else if (providerId === "aliyun") await uploadAliyunFile(file, input.parentId || "root", session, accountKey, reportProgress);
  else await uploadQuarkFile(file, input.parentId || "0", session, reportProgress);
  reportProgress({ phase: "committing", uploadedBytes: file.size, totalBytes: file.size });
  loginLog("upload_done", { providerId, accountKey, fileNameLength: file.name.length, fileSize: file.size });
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

function downloadUrlFrom(data: any): string | undefined {
  const values = [data, data?.data, data?.result, data?.dlink?.[0], data?.list?.[0], data?.items?.[0], data?.data?.[0], data?.data?.dlink?.[0], data?.data?.list?.[0]];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    for (const key of ["dlink", "download_url", "downloadUrl", "url"]) {
      if (typeof value[key] === "string" && value[key].startsWith("http")) return value[key];
    }
  }
  return undefined;
}

async function sourceDownloadUrl(providerId: ProviderId, file: RemoteItem, session: StoredSession, accountKey: string): Promise<string> {
  const fileId = String(file.providerMeta?.fileId || file.providerMeta?.fsId || file.id);
  if (providerId === "baidu") {
    const result = await executeApi(`(async () => {
      // BaiduPCS-Go uses the signed POST form of this endpoint. The older
      // GET + bdstoken shape returns HTTP 200/errno 2 for normal files.
      const home = await fetch("/disk/home", { credentials: "include", cache: "no-store" });
      const html = await home.text();
      const match = html.match(/"sign1":"(.*?)"[\s\S]*"sign3":"(.*?)","timestamp":(\d*?),/);
      if (!match) return { status: home.status, errno: -1, errmsg: "百度首页未返回下载签名", responseKeys: ["signature_missing"] };

      const sign1 = Array.from(match[1]);
      const sign3 = Array.from(match[2]);
      const state = Array.from({ length: 256 }, (_, index) => index);
      let j = 0;
      for (let index = 0; index < 256; index += 1) {
        j = (j + state[index] + sign3[index % sign3.length].charCodeAt(0)) & 255;
        [state[index], state[j]] = [state[j], state[index]];
      }
      let i = 0;
      j = 0;
      const encrypted = sign1.map((character) => {
        i = (i + 1) & 255;
        j = (j + state[i]) & 255;
        [state[i], state[j]] = [state[j], state[i]];
        return character.charCodeAt(0) ^ state[(state[i] + state[j]) & 255];
      });
      const sign = btoa(String.fromCharCode(...encrypted));
      const body = new URLSearchParams({ sign, timestamp: match[3], fidlist: JSON.stringify([${JSON.stringify(fileId)}]) });
      const response = await fetch("/api/download", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json, text/plain, */*", "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" },
        body,
      });
      const data = await response.json().catch(() => ({}));
      const first = Array.isArray(data?.dlink) ? data.dlink[0] : data?.dlink;
      return { status: response.status, errno: data.errno, errmsg: data.errmsg || data.message || data.info, code: data.code, responseKeys: Object.keys(data || {}).slice(0, 20), url: first?.dlink || first?.url || first };
    })()` ) as { status: number; errno?: number; errmsg?: string; code?: number | string; responseKeys?: string[]; url?: string };
    loginLog("baidu_download_url", { httpStatus: result.status, errno: result.errno, code: result.code, responseKeys: result.responseKeys, urlPresent: Boolean(result.url) });
    if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(`百度网盘下载链接获取失败：${result.errmsg || `errno ${result.errno ?? "未知"}`}`);
    if (!result.url) throw new Error("百度网盘未返回下载链接");
    return result.url;
  }
  if (providerId === "aliyun") {
    const driveId = String(file.providerMeta?.driveId || await resolveAliyunDriveId(session, accountKey));
    const result = await providerRequest("https://api.aliyundrive.com/v2/file/get_download_url", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ drive_id: driveId, file_id: fileId, expire_sec: 14400 }) }, session);
    if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`阿里云盘下载链接获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
    const url = downloadUrlFrom(result.data);
    if (!url) throw new Error("阿里云盘未返回下载链接");
    return url;
  }
  const query = new URLSearchParams({ fids: JSON.stringify([fileId]), pr: "ucpro", fr: "pc", uc_param_str: "", __t: String(Date.now()) });
  const result = await providerRequest(`https://drive-pc.quark.cn/1/clouddrive/file/download?${query}`, { method: "GET", headers: { accept: "application/json, text/plain, */*" } }, session);
  if (!providerResponseSucceeded(result.response, result.data)) throw new Error(`夸克网盘下载链接获取失败：${result.data?.message || `HTTP ${result.response.status}`}`);
  const url = downloadUrlFrom(result.data);
  if (!url) throw new Error("夸克网盘未返回下载链接");
  return url;
}

async function downloadToTemp(providerId: ProviderId, file: RemoteItem, session: StoredSession, accountKey: string): Promise<string> {
  const url = await sourceDownloadUrl(providerId, file, session, accountKey);
  const safeName = basename(file.name).replace(/[<>:"/\\|?*]/g, "_") || "transfer-file";
  const path = join(app.getPath("temp"), `cloudbridge-${crypto.randomUUID()}-${safeName}`);
  const headers = new Headers({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36", referer: "https://pan.baidu.com/disk/main", origin: "https://pan.baidu.com" });
  if (providerId === "baidu") headers.set("cookie", sessionCookieHeader(session));
  const response = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`${providers[providerId].name}文件下载失败：HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body as any), createWriteStream(path));
  const downloadedSize = statSync(path).size;
  if (typeof file.size === "number" && downloadedSize !== file.size) {
    try { unlinkSync(path); } catch { /* temp cleanup is best effort */ }
    throw new Error(`${providers[providerId].name}文件下载不完整：应为 ${file.size} 字节，实际 ${downloadedSize} 字节`);
  }
  return path;
}

export async function transferProviderFile(input: ProviderTransferInput, onProgress?: UploadProgressCallback): Promise<void> {
  const sourceSession = JSON.parse(input.sourceSessionPayload) as StoredSession;
  await restoreProviderSession(input.sourceProviderId, input.sourceSessionPayload, input.sourceAccountKey);
  const tempPath = await downloadToTemp(input.sourceProviderId, input.sourceFile, sourceSession, input.sourceAccountKey);
  try {
    await uploadProviderFile(input.targetProviderId, { filePath: tempPath, parentId: input.targetParentId, parentPath: input.targetParentPath }, input.targetSessionPayload, input.targetAccountKey, onProgress);
  } finally {
    try { unlinkSync(tempPath); } catch { /* temp cleanup is best effort */ }
  }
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
  if (sessionPayload) await restoreProviderSession(providerId, sessionPayload, sessionKey);
  if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) {
    throw new Error(`当前没有对应${providers[providerId].name}的登录会话`);
  }
  const session: StoredSession = activeSession || { providerId };

  if (providerId === "baidu") {
    await assertProviderLoggedIn(providerId);
    let result: { status: number; errno?: number; errmsg?: string; bdstokenPresent?: boolean; code?: number | string; success?: boolean; responseKeys?: string[] };
    if (operation === "delete") {
      result = await executeApi(`(async () => {
        const tokenResponse = await fetch("/api/gettemplatevariable?clienttype=0&app_id=250528&fields=%5B%22bdstoken%22%5D", { credentials: "include" });
        const tokenData = await tokenResponse.json().catch(() => ({}));
        const bdstoken = tokenData?.bdstoken || tokenData?.result?.bdstoken || tokenData?.data?.bdstoken || "";
        const response = await fetch("/api/filemanager?opera=delete&async=1&onn=0&bdstoken=" + encodeURIComponent(bdstoken), { method: "POST", credentials: "include", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" }, body: new URLSearchParams({ async: "1", filelist: JSON.stringify(${JSON.stringify(input.paths?.length ? input.paths : [input.path])}), logid: String(Date.now()) }).toString() });
        const data = await response.json().catch(() => ({}));
        let task = data;
        if (response.ok && data.errno === 0 && data.taskid) {
          const taskResponse = await fetch("/api/taskquery?taskid=" + encodeURIComponent(data.taskid) + "&bdstoken=" + encodeURIComponent(bdstoken), { credentials: "include" });
          task = await taskResponse.json().catch(() => data);
        }
        return { status: response.status, errno: task.errno ?? data.errno, errmsg: task.errmsg || task.errorMsg || data.errmsg || data.message, bdstokenPresent: Boolean(bdstoken), code: task.code ?? data.code, success: response.ok && (task.errno ?? data.errno) === 0 && task.status !== "failed" && !task.task_errno, taskIdPresent: Boolean(data.taskid), responseKeys: Object.keys(task || {}).slice(0, 20) };
      })()` );
    } else if (operation === "mkdir") {
      result = await executeBaiduMutation(operation, input);
    } else if (operation === "copy") {
      // A QR/browser session has the web bdstoken but not the OAuth PCS
      // access token required by /rest/2.0/pcs/file. Use the web endpoint
      // and its {path, dest, newname} payload for clipboard paste.
      result = await executeBaiduMutation(operation, input);
    } else {
      const pcs = await requestBaiduPcs(operation, input, session);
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
    if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0) || result.success === false) {
      const operationName = operation === "delete" ? "删除" : operation === "mkdir" ? "新建文件夹" : operation === "rename" ? "重命名" : "复制";
      throw new Error(`百度网盘${operationName}失败：${result.errmsg || `HTTP ${result.status}`}`);
    }
    return;
  }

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

async function assertProviderLoggedIn(providerId: ProviderId): Promise<void> { if (!loginWindow || loginWindow.isDestroyed() || loginProvider !== providerId) throw new Error("当前没有对应网盘的登录窗口"); if (providerId !== "baidu") return; const result = await executeApi(`(async () => { const response = await fetch("/api/quota", { credentials: "include" }); const data = await response.json().catch(() => ({})); return { status: response.status, errno: data.errno, errmsg: data.errmsg }; })()` ) as { status: number; errno?: number; errmsg?: string }; if (result.errno === -6) throw new Error("百度网盘尚未完成登录，请扫码窗口确认登录成功后再点击采集"); if (result.status < 200 || result.status >= 300 || (typeof result.errno === "number" && result.errno !== 0)) throw new Error(result.errmsg || "百度网盘登录状态验证失败"); }
