/**
 * CloudBridge Playwright facade for the Electron runtime.
 * --------------------------------------------------------------------------
 * The desktop app drives a shared hidden "login window" plus a per-partition
 * window (闲管家) through Electron's `BrowserWindow` / `webContents` /
 * `session` API. In the Docker container there is no Electron main process, so
 * this module re-implements exactly the slice of that API that
 * `electron/browser.ts` and `electron/xgjSync.ts` actually use, on top of a
 * single long-lived headless Playwright Chromium.
 *
 * It is deliberately a *facade with the same call sites*, not a rewrite of any
 * business logic. Everything below is plumbing:
 *   - `new BrowserWindow(opts)`  → a `PwWindow` bound to a Playwright context.
 *   - `webContents.executeJavaScript(s, true)`  → `page.evaluate(s)`.
 *   - `webContents.session.cookies.get/set/remove`  → context cookies API.
 *   - `webContents.session.webRequest.onBeforeSendHeaders`  → page.on('request').
 *   - `webContents.debugger.*`  → CDP session over the page (used for yun139 &
 *     the Aliyun share-list capture).
 *   - `app.getPath('userData')/…`  → the /data volume (env-configured).
 *   - `session.fromPartition(p)`  → a dedicated persistent context.
 *
 * It lives under `electron/` (rather than `adapters/`) so the desktop Electron
 * build compiles it within `rootDir: electron` — keeping desktop coexist safe.
 * `adapters/pwWindow.ts` re-exports this module for the arch's directory shape.
 */

import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Cookie,
  type Locator,
  type Page,
} from "playwright-core";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Chromium anti-fingerprint launch args, kept in one place (arch §7). */
export const CHROMIUM_LAUNCH_ARGS = [
  "--headless=new",
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
  "--disable-blink-features=AutomationControlled",
];

/* -------------------------------------------------------------------------- *
 *  Singleton browser lifecycle
 * -------------------------------------------------------------------------- */

let browserPromise: Promise<Browser> | null = null;
let browser: Browser | null = null;

/** Real Chromium executable names across registry layouts (linux64 since pw ~1.49). */
const CHROMIUM_EXEC_FILENAMES = ["chrome-linux64/chrome", "chrome-linux/chrome"] as const;

/**
 * Resolve the Chromium executable to pass to `chromium.launch`.
 *
 * Docker problem we're fixing here: the image installs whatever chromium revision
 * matches the *runtime* playwright-core (e.g. chromium-1243 being DOCKER_DEBUG),
 * but a stale/glob `CHROMIUM_EXECUTABLE_PATH` can point at a revision that was
 * never installed, or at `chrome-linux` when the real dir is `chrome-linux64`.
 * Chromium then "doesn't exist" and every login QR window fails to open.
 *
 * Strategy:
 *  1. If CHROMIUM_EXECUTABLE_PATH is set AND the file exists -> trust it.
 *  2. Otherwise scan the browser registry dir for any installed chromium and
 *     pick the first real executable (mirrors playwright's own auto-discovery,
 *     bypassing a stale env override).
 *  3. Fall back to `undefined`, letting playwright-core resolve its registry
 *     path itself (only correct when the installed revision == the runtime one).
 */
export function chromExecutablePath(): string | undefined {
  const env = process.env.CHROMIUM_EXECUTABLE_PATH;
  if (env && env.length && existsSync(env)) return env;

  const base = process.env.CLOUDBRIDGE_BROWSER_DIR || join(homedir(), ".cache", "ms-playwright");
  try {
    const root = resolve(base);
    if (existsSync(root)) {
      for (const entry of readDirectory(root)) {
        if (!entry.startsWith("chromium")) continue;
        for (const rel of CHROMIUM_EXEC_FILENAMES) {
          const candidate = join(root, entry, rel);
          if (existsSync(candidate)) return candidate;
        }
      }
    }
  } catch { /* fall through to undefined */ }
  return undefined;
}

/** Wrap fs.readdirSync so the import list stays minimal. */
function readDirectory(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).map((d) => d.name);
}

/** Launch the shared headless Chromium (idempotent). */
export async function ensureBrowser(): Promise<Browser> {
  if (browser && browser.isConnected()) return browser;
  if (browserPromise) return browserPromise;
  browserPromise = (async () => {
    const b = await chromium.launch({
      headless: true,
      args: CHROMIUM_LAUNCH_ARGS,
      executablePath: chromExecutablePath(),
    });
    browser = b;
    return b;
  })();
  try {
    return await browserPromise;
  } catch (error) {
    browserPromise = null;
    throw error;
  }
}

/** Close the shared browser (used on graceful shutdown). */
export async function closeBrowser(): Promise<void> {
  const target = browser;
  browser = null;
  browserPromise = null;
  if (target && target.isConnected()) {
    try {
      await target.close();
    } catch { /* already gone */ }
  }
}

/**
 * Drop every cached Playwright context and relaunch the shared browser.
 *
 * Why: when the headless Chromium dies underneath us (OOM / killed), the
 * singleton `browser` object becomes disconnected, yet each `PwSession.context`
 * still remembers a BrowserContext bound to the dead process. Any later
 * `ctx.newPage()` then throws `browserContext.newPage: Target page, context or
 * browser has been closed` — permanently, because nothing ever invalidates that
 * cache. This force-reset + relaunch is the self-heal path.
 */
export async function relaunchBrowser(): Promise<Browser> {
  const target = browser;
  browser = null;
  browserPromise = null;
  if (target && target.isConnected()) {
    try {
      await target.close();
    } catch { /* already gone */ }
  }
  for (const s of sessions.values()) s.resetContext();
  if (defaultSession) defaultSession.resetContext();
  return ensureBrowser();
}

/* -------------------------------------------------------------------------- *
 *  `app` shim — maps Electron's path API onto the /data volume.
 * -------------------------------------------------------------------------- */

/** Directory where state/sessions/spool live (the Docker /data volume). */
export function dataRoot(): string {
  return resolve(process.env.CLOUDBRIDGE_DATA_DIR || join(homedir(), ".cloudbridge", "data"));
}

export const PW_DATA_DIR = dataRoot();

export interface PwAppShim {
  getPath(name: string): string;
  getAppPath(): string;
  setUserAgent(_ua?: string): void;
  commandLine: { appendSwitch(_s: string, _v?: string): void };
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export const app: PwAppShim = {
  getPath(name: string): string {
    if (name === "temp") return tmpdir();
    return dataRoot();
  },
  getAppPath(): string {
    return process.cwd();
  },
  setUserAgent(): void { /* UA is applied at context creation, not here */ },
  commandLine: {
    appendSwitch(): void { /* already passed via launch args */ },
  },
};

/* -------------------------------------------------------------------------- *
 *  Session facade (per-partition cookie + request context).
 * -------------------------------------------------------------------------- */

interface WebRequestListener {
  urls: string[];
  handler: (details: { requestHeaders: Record<string, string>; url: string }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void;
}

/**
 * Electron `webRequest.onCompleted` 的替身：请求**响应回来后**回调一次。
 *
 * 为什么需要：只看到"请求发出去了"并不等于"服务端接受了"。139 发码接口在频控 /
 * 号码不可用时**照样收下这个请求**，只在响应体里报错——只看请求侧就会把"被拒绝"
 * 误报成"已发送"（踩过，用户干等短信）。带上 statusCode + body 才能说实话。
 */
interface ResponseListener {
  urls: string[];
  handler: (details: { url: string; method: string; statusCode: number; body: string }) => void;
}

/** Electron-like cookie shape returned by `session.cookies.get`. */
export interface PwCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  session: boolean;
  expirationDate?: number;
}

/** Convert an Electron-style `https://*.host.com/*` glob to RegExp. */
function globToRegExp(glob: string): RegExp {
  // ⚠️ `<all_urls>` 是 Electron 的**专有 token**（"匹配所有 URL"），不是通配符串：它里面
  // 连一个 `*` 都没有，走下面的通用 glob 翻译会被整串转义成 `^<all_urls>$` —— 永远匹配
  // 不到任何 URL。于是所有以 `{ urls: ["<all_urls>"] }` 注册的监听器（yun139 的
  // Authorization 嗅探 / 发码请求打点）全部**静默失效**：注册看着成功，回调一次都不来。
  // 必须先把它短路成"匹配一切"。
  if (glob === "<all_urls>") return /^.*$/;
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    // `*` 按 Electron 的语义翻成"任意字符"（含 `/`）。早先这里对非首位 `*` 用的是
    // `[^/]*`（Chrome 扩展 match pattern 的语义），结果 `https://host/*` 匹配不了
    // 带路径的 URL（`[^/]*` 跨不过 `/`）——想按主机名收一个窄过滤就写不出来。
    // 现有唯一调用方是 `<all_urls>`（已短路），改宽不会让任何既有匹配失效。
    if (c === "*") re += ".*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export class PwSession {
  private readonly partition: string;
  private context: BrowserContext | null = null;
  private readonly webRequestListeners: WebRequestListener[] = [];
  private readonly responseListeners: ResponseListener[] = [];
  private userAgentValue: string | undefined;

  constructor(partition: string) {
    this.partition = partition;
  }

  /** Drop the cached context so the next ensureContext() rebuilds it fresh. */
  resetContext(): void {
    this.context = null;
  }

  async ensureContext(): Promise<BrowserContext> {
    // Self-heal: drop a zombie context. When the shared headless Chromium dies
    // underneath us (OOM / killed), this cached context is bound to the dead
    // process, so any later `cookies.get` / `ctx.newPage()` / screenshot throws
    // "browser has been closed" PERMANENTLY — because nothing else invalidates
    // this cache. `PwWindow.ensurePage()` self-heals on its own path, but the
    // login capture and QR screenshot go through `webContents.session.cookies`,
    // which also lands here; without this guard they can never recover, leaving
    // the Web login QR blank after a single crash. Detect the dead handle via
    // the shared `browser` and reset so the next access relaunches fresh.
    if (this.context && (!browser || !browser.isConnected())) {
      this.context = null;
    }
    if (this.context) return this.context;
    const b = await ensureBrowser();
    try {
      const ctx = await b.newContext({
        userAgent: this.userAgentValue || defaultUserAgent(),
        locale: "zh-CN",
      });
      // Route every page of this context through the webRequest sniffers.
      ctx.on("page", (page) => this.attachPage(page));
      for (const page of ctx.pages()) this.attachPage(page);
      this.context = ctx;
      return ctx;
    } catch (error) {
      // The browser can die between the isConnected() check above and
      // newContext(); relaunch once and retry so a single crash is fully
      // self-healed right here instead of surfacing to the caller.
      const message = error instanceof Error ? error.message : "";
      if (/has been closed|Target page|browserClosed/i.test(message)) {
        await relaunchBrowser();
        const b2 = await ensureBrowser();
        const ctx2 = await b2.newContext({
          userAgent: this.userAgentValue || defaultUserAgent(),
          locale: "zh-CN",
        });
        ctx2.on("page", (page) => this.attachPage(page));
        for (const page of ctx2.pages()) this.attachPage(page);
        this.context = ctx2;
        return ctx2;
      }
      throw error;
    }
  }

  private attachPage(page: Page): void {
    page.on("request", (req) => {
      const url = req.url();
      const headers = req.headers();
      for (const listener of this.webRequestListeners) {
        if (!listener.urls.some((u) => globToRegExp(u).test(url))) continue;
        try {
          listener.handler(
            { requestHeaders: headers, url },
            (response: { requestHeaders: Record<string, string> }) => {
              if (!response.requestHeaders) return;
              void (async () => {
                try {
                  await page.route(url, (route) => {
                    void route.continue({ headers: { ...route.request().headers(), ...response.requestHeaders } });
                  }, { times: 1 });
                } catch { /* best-effort; we only observe */ }
              })();
            },
          );
        } catch { /* a broken listener must not kill the request */ }
      }
    });
    page.on("response", (res) => {
      if (!this.responseListeners.length) return;
      const url = res.url();
      const hits = this.responseListeners.filter((l) => l.urls.some((u) => globToRegExp(u).test(url)));
      if (!hits.length) return;
      void (async () => {
        let body = "";
        try {
          // 只读一小段：够看清 {"code":...,"message":"..."} 即可，避免把大响应体拖进内存。
          const text = await res.text();
          body = text.length > 2000 ? text.slice(0, 2000) : text;
        } catch { /* body may be unavailable (redirect/aborted) */ }
        for (const listener of hits) {
          try {
            listener.handler({ url, method: res.request().method(), statusCode: res.status(), body });
          } catch { /* a broken listener must not break the page */ }
        }
      })();
    });
  }

  setUserAgent(ua: string): void {
    this.userAgentValue = ua;
  }

  /** Electron `session.cookies` compatibility surface. */
  readonly cookies = {
    get: async (opts?: { url?: string; name?: string }): Promise<PwCookie[]> => {
      const ctx = await this.ensureContext();
      const urls = opts && opts.url ? [opts.url] : undefined;
      let list = urls ? await ctx.cookies(urls) : await ctx.cookies();
      if (opts && opts.name) list = list.filter((c) => c.name === opts!.name);
      return list.map((cookie: Cookie) => mapCookieToElectron(cookie));
    },
    set: async (cookie: Record<string, unknown>): Promise<void> => {
      await this.setCookie(cookie);
    },
    remove: async (url: string, name: string): Promise<void> => {
      await this.removeCookie(url, name);
    },
  };

  /** Electron `session.webRequest` compatibility surface. */
  readonly webRequest = {
    onBeforeSendHeaders: (
      filter: { urls: string[] } | null,
      listener?: (details: { requestHeaders: Record<string, string>; url: string }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void,
    ): void => this.onBeforeSendHeaders(filter, listener),
    onCompleted: (
      filter: { urls: string[] } | null,
      listener?: (details: { url: string; method: string; statusCode: number; body: string }) => void,
    ): void => this.onCompleted(filter, listener),
  };

  // ------------------------------------------------------------------ cookies
  async getCookies(url?: string): Promise<PwCookie[]> {
    const ctx = await this.ensureContext();
    const cookies = url ? await ctx.cookies([url]) : await ctx.cookies();
    return cookies.map((cookie: Cookie) => mapCookieToElectron(cookie));
  }

  async setCookie(cookie: Record<string, unknown>): Promise<void> {
    const ctx = await this.ensureContext();
    // A cookie without any scope (neither `url` nor `domain`) cannot be placed
    // in the jar; Playwright rejects it with "Cookie should have either url or
    // domain". Injecting such a cookie is never meaningful, so skip it with a
    // diagnostic instead of letting one bad record kill a whole file list /
    // restore (Docker regression seen on yun139). `domain` may carry a leading
    // "."; that is fine. If only `domain` is present we derive a scope URL.
    const mapped = mapCookieFromElectron(cookie);
    if (!mapped.url && !mapped.domain) {
      console.warn("[pwWindow] skip addCookie without url/domain:", cookie.name);
      return;
    }
    try {
      await ctx.addCookies([mapped]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/url or domain/.test(message) || /addCookies/.test(message)) {
        console.warn("[pwWindow] addCookies rejected, skipping cookie:", cookie.name, "-", message);
        return;
      }
      throw error;
    }
  }

  async removeCookie(url: string, name: string): Promise<void> {
    const ctx = await this.ensureContext();
    let domain: string | undefined;
    try {
      domain = new URL(url).hostname;
    } catch { domain = undefined; }
    await ctx.clearCookies({ name, domain });
  }

  // ------------------------------------------------------------- webRequest
  onBeforeSendHeaders(
    filter: { urls: string[] } | null,
    listener?: (details: { requestHeaders: Record<string, string>; url: string }, callback: (response: { requestHeaders: Record<string, string> }) => void) => void,
  ): void {
    if (!filter || !listener) {
      this.webRequestListeners.length = 0;
      return;
    }
    this.webRequestListeners.push({ urls: filter.urls || [], handler: listener });
  }

  onCompleted(
    filter: { urls: string[] } | null,
    listener?: (details: { url: string; method: string; statusCode: number; body: string }) => void,
  ): void {
    if (!filter || !listener) {
      this.responseListeners.length = 0;
      return;
    }
    this.responseListeners.push({ urls: filter.urls || [], handler: listener });
  }

  // ----------------------------------------------------------------- storage
  async clearStorageData(): Promise<void> {
    const ctx = await this.ensureContext();
    await ctx.clearCookies();
    for (const page of ctx.pages()) {
      try {
        await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* ignore */ } });
      } catch { /* ignore */ }
    }
  }

  get partitionName(): string {
    return this.partition;
  }
}

const sessions = new Map<string, PwSession>();
let defaultSession: PwSession | null = null;

function sessionFor(partition?: string): PwSession {
  if (!partition || partition === "default") {
    if (!defaultSession) defaultSession = new PwSession("default");
    return defaultSession;
  }
  let s = sessions.get(partition);
  if (!s) {
    s = new PwSession(partition);
    sessions.set(partition, s);
  }
  return s;
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export const session = {
  fromPartition(partition: string): PwSession {
    return sessionFor(partition);
  },
  get defaultSession(): PwSession {
    return sessionFor("default");
  },
};

/* -------------------------------------------------------------------------- *
 *  CDP debugger facade (used by browser.ts: yun139 webRequest fallback &
 *  the aliyun share-list network capture).
 * -------------------------------------------------------------------------- */

class PwDebugger {
  private cdp: CDPSession | null = null;
  private readonly page: Page;
  private readonly context: BrowserContext;
  private attached = false;

  constructor(page: Page, context: BrowserContext) {
    this.page = page;
    this.context = context;
  }

  async attach(_protocolVersion: string): Promise<void> {
    if (this.attached && this.cdp) return;
    this.cdp = await this.context.newCDPSession(this.page);
    this.attached = true;
  }

  async sendCommand(method: string, params?: unknown): Promise<unknown> {
    if (!this.cdp) throw new Error("debugger is not attached");
    const send = this.cdp.send.bind(this.cdp) as (m: string, p?: unknown) => Promise<unknown>;
    return await send(method, params);
  }

  on(event: string, listener: (...args: any[]) => void): void {
    if (event === "message") {
      // Playwright's CDPSession emits events under the "event" channel.
      this.cdp?.on("event", (data: { method: string; params?: unknown }) => {
        listener(null, data.method, data.params);
      });
    }
  }

  removeListener(_event: string, _listener: (...args: any[]) => void): void {
    // Playwright CDPSession has no per-listener detach; dropping the cdp
    // session is the closest equivalent and is safe here (detach is idempotent).
    return;
  }

  detach(): void {
    if (this.cdp) {
      try {
        this.cdp.detach();
      } catch { /* ignore */ }
    }
    this.attached = false;
    this.cdp = null;
  }

  isAttached(): boolean {
    return this.attached;
  }
}

/* -------------------------------------------------------------------------- *
 *  PwWindow — the `BrowserWindow` facade.
 * -------------------------------------------------------------------------- */

export interface PwWindowOptions {
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  title?: string;
  show?: boolean;
  autoHideMenuBar?: boolean;
  parent?: unknown;
  webPreferences?: { partition?: string; contextIsolation?: boolean; nodeIntegration?: boolean; sandbox?: boolean; userAgent?: string };
}

export type PwEventListener = (event: string, ...args: any[]) => void;

let windowRegistry: PwWindow[] = [];

/**
 * 把二维码元素按**自然像素**导出，并补上白色静默区（quiet zone）。
 *
 * 为什么必须这么做（2026-09-14 用 openCV 对线上样本实测，别再走弯路）：
 * - 139 登录页 `.qrcode img` 的 `src` 是**无损 `data:image/png`**：180×180、只有 **2 个灰阶**、
 *   模块≈3px。但它**四周没有静默区**——QR 图形直接顶到画布边缘（四边白色占比仅 0.39~0.51）。
 *   实测：原图直解 **FAIL**；**补 16px 白边后 OK**，解出
 *   `https://yun.139.com/w/#/qrcLogin?sID=…&dID=…&cType=9`。
 * - 而 `page.screenshot({clip})` 是**重采样**：198×198、**178 个灰阶**（干净 QR 只有 2 个）
 *   → 模块互相洇开，**补白边也救不回来**。即"截图裁剪"这条路推给前端的二维码**必然扫不上**
 *   （"QR 已推送"不等于"能扫"，上一轮就是把前者当成了成功）。
 *
 * 所以：元素自带像素（`<img>`/`<canvas>`）时一律先走这条无损路径；只有它不适用
 * （元素是 CSS 画的、图还没加载完、或跨域图片污染 canvas 导致 `toDataURL` 抛错）才回退截图。
 * 返回 `null` = "这条路径不适用"，由调用方回退。
 */
async function captureQrNaturalPixels(locator: Locator): Promise<string | null> {
  const result = await locator
    .evaluate((node) => {
      type Pixels = { source: CanvasImageSource; width: number; height: number };
      const pick = (el: Element | null | undefined): Pixels | null => {
        if (!el) return null;
        const tag = el.tagName.toLowerCase();
        if (tag === "img") {
          const img = el as HTMLImageElement;
          if (!img.complete || !img.naturalWidth || !img.naturalHeight) return null;
          return { source: img, width: img.naturalWidth, height: img.naturalHeight };
        }
        if (tag === "canvas") {
          const canvas = el as HTMLCanvasElement;
          if (!canvas.width || !canvas.height) return null;
          return { source: canvas, width: canvas.width, height: canvas.height };
        }
        return pick(el.querySelector("img, canvas"));
      };
      const found = pick(node);
      if (!found) return { dataUrl: "" };
      // 静默区：QR 规范要求 >=4 个模块。139 实测模块≈3px，16px 足够；这里取 10% 但不低于 16px。
      const quiet = Math.max(16, Math.round(Math.min(found.width, found.height) * 0.1));
      const canvas = document.createElement("canvas");
      canvas.width = found.width + quiet * 2;
      canvas.height = found.height + quiet * 2;
      const ctx = canvas.getContext("2d");
      if (!ctx) return { dataUrl: "" };
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(found.source, quiet, quiet, found.width, found.height);
      try {
        return {
          dataUrl: canvas.toDataURL("image/png"),
          width: canvas.width,
          height: canvas.height,
          natural: `${found.width}x${found.height}`,
          quiet,
        };
      } catch {
        // 跨域图片会污染 canvas，交给调用方回退截图。
        return { dataUrl: "" };
      }
    })
    .catch(() => null);
  if (!result || !result.dataUrl) return null;
  return result.dataUrl;
}

export class PwWindow {
  readonly webContents: PwWebContents;
  private readonly partition?: string;
  private readonly sessionRef: PwSession;
  private page: Page | null = null;
  private context: BrowserContext | null = null;
  private destroyed = false;
  private readonly listeners = new Map<string, Set<PwEventListener>>();
  private titleValue: string;
  private boundsWidth: number;
  private boundsHeight: number;

  constructor(options: PwWindowOptions = {}) {
    this.partition = options.webPreferences?.partition;
    this.sessionRef = sessionFor(this.partition);
    this.titleValue = options.title || "cloudbridge";
    this.boundsWidth = options.width || 560;
    this.boundsHeight = options.height || 760;
    this.webContents = new PwWebContents(this);
    windowRegistry.push(this);
  }

  get session(): PwSession {
    return this.sessionRef;
  }

  // ---------------------------------------------------------- page lifecycle
  private async ensurePage(): Promise<Page> {
    if (this.destroyed) throw new Error("window is destroyed");
    if (this.page && !this.page.isClosed()) return this.page;
    try {
      return await this.buildPage();
    } catch (error) {
      // The shared headless browser may have died under us (OOM / killed) while
      // its context stayed cached. Relaunch it and retry once — otherwise every
      // `ctx.newPage()` keeps throwing "browser has been closed" forever.
      const message = error instanceof Error ? error.message : "";
      if (/has been closed|Target page|browserClosed/i.test(message)) {
        await relaunchBrowser();
        return await this.buildPage();
      }
      throw error;
    }
  }

  private async buildPage(): Promise<Page> {
    const ctx = await this.sessionRef.ensureContext();
    this.context = ctx;
    const page = await ctx.newPage();
    this.page = page;
    page.on("close", () => {
      if (this.page === page) {
        this.page = null;
        this.destroyed = true;
        this.emit("closed");
      }
    });
    return page;
  }

  async loadURL(url: string, options?: { userAgent?: string }): Promise<void> {
    if (options?.userAgent) {
      try {
        const page = await this.ensurePage();
        await page.setExtraHTTPHeaders({ "user-agent": options.userAgent });
      } catch { /* best-effort */ }
    }
    const page = await this.ensurePage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120_000 });
    } catch (error) {
      // Electron's loadURL also rejects on net errors; keep the message so the
      // ERR_ABORTED tolerance in browser.ts/safeLoad still works.
      throw new Error(error instanceof Error ? error.message : "navigation failed");
    }
  }

  getURL(): string {
    return this.page && !this.page.isClosed() ? this.page.url() : "";
  }

  /**
   * Headless screenshot of the current page as a PNG data URL — the Web-renderer
   * equivalent of showing the Electron login window. The Docker backend has no
   * visible window, so the QR/login page is captured here and streamed to the
   * web client (WS `account:login-qr`) for the user to scan.
   * Returns `null` if there is no live page or the capture fails.
   */
  async captureScreenshot(): Promise<string | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    try {
      const buffer = await page.screenshot({ type: "png" });
      return `data:image/png;base64,${buffer.toString("base64")}`;
    } catch {
      return null;
    }
  }

  /**
   * Headless screenshot cropped to a QR/login element. The full-page capture
   * is useless in the Web renderer: the QR sits inside a 560x760 page and gets
   * squashed below a scannable size. This locates the first element matching
   * one of `selectors`, scrolls it into view, and clips the viewport to that
   * element so the delivered image is (nearly) the QR itself.
   * Falls back to the full-page capture when no element is found or selectors
   * are empty.
   */
  async captureQrScreenshot(selectors: string[], minSize = 90): Promise<string | null> {
    const page = this.page;
    if (!page || page.isClosed()) return null;
    if (!selectors || selectors.length === 0) return this.captureScreenshot();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      // Use Playwright locators instead of an in-page query: `page.locator` pierces
      // iframes, and `boundingBox()` reports coordinates in the *main-viewport*
      // frame, which is exactly what `page.screenshot({clip})` expects. This matters
      // for Baidu whose QR sits inside a passport iframe — a document.querySelectorAll
      // only saw the top page and fell back to a full-page shot (no visible QR).
      const deadline = Date.now() + 8000;
      let box: { x: number; y: number; width: number; height: number } | null = null;
      let target: Locator | null = null;
      while (Date.now() < deadline) {
        for (const sel of selectors) {
          const loc = page.locator(sel);
          const n = await loc.count().catch(() => 0);
          for (let i = 0; i < n; i += 1) {
            const l = loc.nth(i);
            const b = await l.boundingBox().catch(() => null);
            if (b && b.width >= minSize && b.height >= minSize) {
              try {
                await l.scrollIntoViewIfNeeded({ timeout: 2000 });
                box = await l.boundingBox();
              } catch { /* keep last known box */ }
              if (box) { target = l; break; }
            }
          }
          if (box) break;
        }
        if (box) break;
        await sleep(500);
      }
      // ① 无损路径：元素自带像素（<img>/<canvas>）时取**自然像素**并补白色静默区。
      //    这一步才是二维码"扫得上"的关键，见 captureQrNaturalPixels 的注释。
      if (target) {
        const lossless = await captureQrNaturalPixels(target).catch(() => null);
        if (lossless) return lossless;
      }
      // ② 回退：视口截图裁剪（元素没有自然像素 / 图没加载完 / canvas 被跨域污染）。
      if (box) {
        const pad = 8;
        const clip = {
          x: Math.max(0, (box.x ?? 0) - pad / 2),
          y: Math.max(0, (box.y ?? 0) - pad / 2),
          width: (box.width || 0) + pad,
          height: (box.height || 0) + pad,
        };
        if (clip.width > 0 && clip.height > 0) {
          const buffer = await page.screenshot({ clip });
          return `data:image/png;base64,${buffer.toString("base64")}`;
        }
      }
      return await this.captureScreenshot();
    } catch {
      return await this.captureScreenshot();
    }
  }

  async reload(): Promise<void> {
    const page = await this.ensurePage();
    await page.reload().catch(() => undefined);
  }

  async executeJavaScript(script: string): Promise<any> {
    const page = await this.ensurePage();
    return await page.evaluate(script);
  }

  /**
   * 可信鼠标点击（viewport CSS 坐标）。
   *
   * 为什么不能用 `executeJavaScript` 里的 `el.click()` / `dispatchEvent`：那是**非可信**
   * 事件（`isTrusted === false`），很多前端框架的校验链路会因为拿不到真实手势状态而
   * 拒绝执行（实测：139 短信登录页用合成事件点「获取验证码」不会有任何反应，而这里的
   * 可信点击能真的发出 `POST /user/sms/getSmsCode`）。走 CDP 的 mouse 通道，渲染进程
   * 收到的事件与真人点击无异。
   *
   * ⚠️ 坐标为 viewport 内 CSS 像素，且必须落在视口内：元素被滚动出视口时 Playwright 会
   *    直接抛错。调用方先用 `getBoundingClientRect()` 取中心点即可（默认视口 1280×720）。
   */
  async inputClick(x: number, y: number): Promise<void> {
    const page = await this.ensurePage();
    const cx = Math.round(x);
    const cy = Math.round(y);
    await page.mouse.move(cx, cy);
    await page.mouse.click(cx, cy, { delay: 60 });
  }

  /**
   * 可信键盘逐字输入。
   *
   * 同理必须走真实按键：只把 value 写进 DOM（原生 setter + 手发 input 事件）**不会**让
   * 139 的「手机号是否合法」状态翻真，于是「获取验证码」一直是禁用态、点了也没用——
   * 这是当初把根因误判成"反爬拦截点击"的直接原因。真实按键（keydown/keypress/input/
   * keyup 全套）才能让表单进入可提交状态。
   */
  async inputType(text: string): Promise<void> {
    const page = await this.ensurePage();
    await page.keyboard.type(String(text), { delay: 80 });
  }

  /** 可信按键（如 "Enter" / "Tab"）。 */
  async inputPress(key: string): Promise<void> {
    const page = await this.ensurePage();
    await page.keyboard.press(key);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    this.destroyed = true;
    const p = this.page;
    if (p && !p.isClosed()) {
      void p.close().catch(() => undefined);
    }
    this.page = null;
    this.emit("closed");
  }

  // ---------------------------------------------------------------- geometry
  show(): this {
    this.emit("show");
    return this;
  }

  hide(): this {
    this.emit("hide");
    return this;
  }

  focus(): this {
    return this;
  }

  setTitle(title: string): this {
    this.titleValue = title;
    return this;
  }

  getTitle(): string {
    return this.titleValue;
  }

  setSize(width: number, height: number): this {
    this.boundsWidth = width;
    this.boundsHeight = height;
    return this;
  }

  setMinimumSize(_w: number, _h: number): this {
    return this;
  }

  getBounds(): { width: number; height: number } {
    return { width: this.boundsWidth, height: this.boundsHeight };
  }

  // ----------------------------------------------------------------- events
  on(event: string, listener: PwEventListener): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: PwEventListener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  private emit(event: string, ...args: any[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event, ...args);
      } catch { /* a listener that throws must not break the emitter */ }
    }
  }

  /** `BrowserWindow.getAllWindows()`. */
  static getAllWindows(): PwWindow[] {
    return windowRegistry.filter((w) => !w.isDestroyed());
  }
}

/* -------------------------------------------------------------------------- *
 *  PwWebContents — the `webContents` facade.
 * -------------------------------------------------------------------------- */

export class PwWebContents {
  readonly session: PwSession;
  private readonly owner: PwWindow;

  constructor(owner: PwWindow) {
    this.owner = owner;
    this.session = owner.session;
  }

  get debugger(): PwDebugger {
    const windowRef = this.owner as unknown as { page: Page | null; context: BrowserContext | null };
    return new PwDebugger(windowRef.page as Page, windowRef.context as BrowserContext);
  }

  getURL(): string {
    return this.owner.getURL();
  }

  /** Electron `webContents.capturePage()` — headless PNG data URL of the page. */
  capturePage(): Promise<string | null> {
    return this.owner.captureScreenshot();
  }

  async executeJavaScript(script: string, _userGesture?: boolean): Promise<any> {
    return this.owner.executeJavaScript(script);
  }

  async reload(): Promise<void> {
    await this.owner.reload();
  }

  /**
   * 可信鼠标点击的 `webContents` 代理 —— 与 `executeJavaScript` 同一入口风格，调用方
   * （browser.ts 的 yun139 短信流程）不必关心窗口是 facade 还是真 Electron。
   *
   * 为什么不用 `executeJavaScript` 里的 `el.click()`：那是 `isTrusted === false` 的合成
   * 事件，139 的按钮不认；只有这条 CDP 真实鼠标通道才被当成真人点击（实测能发出
   * `POST /user/sms/getSmsCode`）。
   */
  async inputClick(x: number, y: number): Promise<void> {
    await this.owner.inputClick(x, y);
  }

  /** 可信键盘逐字输入代理（真实 keydown/keypress/input/keyup）。 */
  async inputType(text: string): Promise<void> {
    await this.owner.inputType(text);
  }

  /** 可信按键代理（如 "Enter" / "Tab"）。 */
  async inputPress(key: string): Promise<void> {
    await this.owner.inputPress(key);
  }
}

/* -------------------------------------------------------------------------- *
 *  Cookie mapping helpers
 * -------------------------------------------------------------------------- */

function mapCookieToElectron(cookie: Cookie): PwCookie {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: cookie.sameSite || "no_restriction",
    session: cookie.expires <= 0,
    expirationDate: cookie.expires > 0 ? cookie.expires : undefined,
  };
}

function mapCookieFromElectron(cookie: Record<string, unknown>): {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
} {
  const out: {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    url?: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
  } = {
    name: String(cookie.name || ""),
    value: String(cookie.value || ""),
  };
  if (typeof cookie.domain === "string" && cookie.domain) out.domain = cookie.domain;
  if (typeof cookie.path === "string" && cookie.path) out.path = cookie.path;
  if (typeof cookie.url === "string" && cookie.url) out.url = cookie.url;
  const expirationDate = (cookie.expirationDate as number | undefined) ?? (cookie.expires as number | undefined);
  if (typeof expirationDate === "number" && expirationDate > 0) out.expires = expirationDate;
  if (Boolean(cookie.httpOnly)) out.httpOnly = true;
  if (Boolean(cookie.secure)) out.secure = true;
  return out;
}

/** A clean desktop-Chrome UA (no Electron / Playwright markers). */
export function defaultUserAgent(): string {
  return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
}

// Re-export the facade constructors for `BrowserWindow` naming compatibility.
export type BrowserWindowLike = PwWindow;
export { PwWindow as BrowserWindow };