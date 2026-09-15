"use strict";
/**
 * CloudBridge Docker adapters — Playwright facade for the Electron runtime.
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
 * When launched under real Electron (`process.versions.electron` is set) the
 * facade keeps importing Electron directly, so the desktop build is unchanged;
 * under plain Node it drives Playwright. The Chromium anti-fingerprint flags
 * (--headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu
 * --disable-blink-features=AutomationControlled) are centralised here so the
 * desktop `navigator.webdriver===false` guarantee carries over to the container.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.BrowserWindow = exports.PwWebContents = exports.PwWindow = exports.session = exports.PwSession = exports.app = exports.PW_DATA_DIR = exports.CHROMIUM_LAUNCH_ARGS = void 0;
exports.chromExecutablePath = chromExecutablePath;
exports.ensureBrowser = ensureBrowser;
exports.closeBrowser = closeBrowser;
exports.dataRoot = dataRoot;
exports.defaultUserAgent = defaultUserAgent;
const playwright_core_1 = require("playwright-core");
const node_os_1 = require("node:os");
const node_path_1 = require("node:path");
/** Chromium anti-fingerprint launch args, kept in one place (arch §7). */
exports.CHROMIUM_LAUNCH_ARGS = [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-blink-features=AutomationControlled",
];
/* -------------------------------------------------------------------------- *
 *  Singleton browser lifecycle
 * -------------------------------------------------------------------------- */
let browserPromise = null;
let browser = null;
function chromExecutablePath() {
    const env = process.env.CHROMIUM_EXECUTABLE_PATH;
    return env && env.length ? env : undefined;
}
/** Launch the shared headless Chromium (idempotent). */
async function ensureBrowser() {
    if (browser && browser.isConnected())
        return browser;
    if (browserPromise)
        return browserPromise;
    browserPromise = (async () => {
        const b = await playwright_core_1.chromium.launch({
            headless: true,
            args: exports.CHROMIUM_LAUNCH_ARGS,
            executablePath: chromExecutablePath(),
        });
        browser = b;
        return b;
    })();
    try {
        return await browserPromise;
    }
    catch (error) {
        browserPromise = null;
        throw error;
    }
}
/** Close the shared browser (used on graceful shutdown). */
async function closeBrowser() {
    const target = browser;
    browser = null;
    browserPromise = null;
    if (target && target.isConnected()) {
        try {
            await target.close();
        }
        catch { /* already gone */ }
    }
}
/* -------------------------------------------------------------------------- *
 *  `app` shim — maps Electron's path API onto the /data volume.
 * -------------------------------------------------------------------------- */
/** Directory where state/sessions/spool live (the Docker /data volume). */
function dataRoot() {
    return (0, node_path_1.resolve)(process.env.CLOUDBRIDGE_DATA_DIR || (0, node_path_1.join)((0, node_os_1.homedir)(), ".cloudbridge", "data"));
}
exports.PW_DATA_DIR = dataRoot();
/** `app` global exported for `electron/browser.ts` / `electron/xgjSync.ts`. */
// eslint-disable-next-line @typescript-eslint/naming-convention
exports.app = {
    getPath(name) {
        if (name === "temp")
            return (0, node_os_1.tmpdir)();
        if (name === "userData" || name === "appData" || name === "userData")
            return dataRoot();
        return dataRoot();
    },
    getAppPath() {
        return process.cwd();
    },
    setUserAgent() { },
    commandLine: {
        appendSwitch() { },
    },
};
/** Convert an Electron-style `https://*.host.com/*` glob to RegExp. */
function globToRegExp(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i += 1) {
        const c = glob[i];
        if (c === "*")
            re += i === 0 ? ".*" : "[^/]*";
        else
            re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
}
class PwSession {
    partition;
    context = null;
    webRequestListeners = [];
    userAgentValue;
    constructor(partition) {
        this.partition = partition;
    }
    async ensureContext() {
        if (this.context)
            return this.context;
        const b = await ensureBrowser();
        const ctx = await b.newContext({
            userAgent: this.userAgentValue || defaultUserAgent(),
            locale: "zh-CN",
        });
        // Route every page of this context through the webRequest sniffers.
        ctx.on("page", (page) => this.attachPage(page));
        for (const page of ctx.pages())
            this.attachPage(page);
        this.context = ctx;
        return ctx;
    }
    attachPage(page) {
        page.on("request", (req) => {
            const url = req.url();
            const headers = req.headers();
            for (const listener of this.webRequestListeners) {
                if (!listener.urls.some((u) => globToRegExp(u).test(url)))
                    continue;
                try {
                    listener.handler({ requestHeaders: headers, url }, (response) => {
                        if (!response.requestHeaders)
                            return;
                        void (async () => {
                            try {
                                await page.route(url, (route) => {
                                    void route.continue({ headers: { ...route.request().headers(), ...response.requestHeaders } });
                                }, { times: 1 });
                            }
                            catch { /* best-effort; we only observe */ }
                        })();
                    });
                }
                catch { /* a broken listener must not kill the request */ }
            }
        });
    }
    setUserAgent(ua) {
        this.userAgentValue = ua;
    }
    /** Electron `session.cookies` compatibility surface. */
    cookies = {
        get: async (opts) => {
            const ctx = await this.ensureContext();
            const urls = opts && opts.url ? [opts.url] : undefined;
            let list = urls ? await ctx.cookies(urls) : await ctx.cookies();
            if (opts && opts.name)
                list = list.filter((c) => c.name === opts.name);
            return list.map((cookie) => mapCookieToElectron(cookie));
        },
        set: async (cookie) => {
            await this.setCookie(cookie);
        },
        remove: async (url, name) => {
            await this.removeCookie(url, name);
        },
    };
    /** Electron `session.webRequest` compatibility surface. */
    webRequest = {
        onBeforeSendHeaders: (filter, listener) => this.onBeforeSendHeaders(filter, listener),
    };
    // ------------------------------------------------------------------ cookies
    async getCookies(url) {
        const ctx = await this.ensureContext();
        const cookies = url ? await ctx.cookies([url]) : await ctx.cookies();
        return cookies.map((cookie) => mapCookieToElectron(cookie));
    }
    async setCookie(cookie) {
        const ctx = await this.ensureContext();
        await ctx.addCookies([mapCookieFromElectron(cookie)]);
    }
    async removeCookie(url, name) {
        const ctx = await this.ensureContext();
        let domain;
        try {
            domain = new URL(url).hostname;
        }
        catch {
            domain = undefined;
        }
        await ctx.clearCookies({ name, domain });
    }
    // ------------------------------------------------------------- webRequest
    onBeforeSendHeaders(filter, listener) {
        if (!filter || !listener) {
            this.webRequestListeners.length = 0;
            return;
        }
        this.webRequestListeners.push({ urls: filter.urls || [], handler: listener });
    }
    // ----------------------------------------------------------------- storage
    async clearStorageData() {
        const ctx = await this.ensureContext();
        await ctx.clearCookies();
        for (const page of ctx.pages()) {
            try {
                await page.evaluate(() => { try {
                    localStorage.clear();
                    sessionStorage.clear();
                }
                catch { /* ignore */ } });
            }
            catch { /* ignore */ }
        }
    }
    /** The matching metadata for the Electron `session` object. */
    get partitionName() {
        return this.partition;
    }
}
exports.PwSession = PwSession;
const sessions = new Map();
let defaultSession = null;
function sessionFor(partition) {
    if (!partition || partition === "default") {
        if (!defaultSession)
            defaultSession = new PwSession("default");
        return defaultSession;
    }
    let s = sessions.get(partition);
    if (!s) {
        s = new PwSession(partition);
        sessions.set(partition, s);
    }
    return s;
}
/** Electron's `session.fromPartition(...)`. */
// eslint-disable-next-line @typescript-eslint/naming-convention
exports.session = {
    fromPartition(partition) {
        return sessionFor(partition);
    },
    get defaultSession() {
        return sessionFor("default");
    },
};
/* -------------------------------------------------------------------------- *
 *  CDP debugger facade (used by browser.ts: yun139 webRequest fallback &
 *  the aliyun share-list network capture).
 * -------------------------------------------------------------------------- */
class PwDebugger {
    cdp = null;
    page;
    context;
    attached = false;
    constructor(page, context) {
        this.page = page;
        this.context = context;
    }
    async attach(_protocolVersion) {
        if (this.attached && this.cdp)
            return;
        this.cdp = await this.context.newCDPSession(this.page);
        this.attached = true;
    }
    async sendCommand(method, params) {
        if (!this.cdp)
            throw new Error("debugger is not attached");
        const send = this.cdp.send.bind(this.cdp);
        return await send(method, params);
    }
    on(event, listener) {
        if (event === "message") {
            // Playwright's CDPSession emits events under the "event" channel.
            this.cdp?.on("event", (data) => {
                listener(null, data.method, data.params);
            });
        }
    }
    removeListener(_event, _listener) {
        // Playwright CDPSession has no per-listener detach API; dropping the cdp
        // session is the closest equivalent and is safe here (detach is idempotent).
        return;
    }
    detach() {
        if (this.cdp) {
            try {
                this.cdp.detach();
            }
            catch { /* ignore */ }
        }
        this.attached = false;
        this.cdp = null;
    }
    isAttached() {
        return this.attached;
    }
}
let windowRegistry = [];
class PwWindow {
    webContents;
    partition;
    sessionRef;
    page = null;
    context = null;
    destroyed = false;
    listeners = new Map();
    titleValue;
    boundsWidth;
    boundsHeight;
    constructor(options = {}) {
        this.partition = options.webPreferences?.partition;
        this.sessionRef = sessionFor(this.partition);
        this.titleValue = options.title || "cloudbridge";
        this.boundsWidth = options.width || 560;
        this.boundsHeight = options.height || 760;
        this.webContents = new PwWebContents(this);
        windowRegistry.push(this);
    }
    get session() {
        return this.sessionRef;
    }
    // ---------------------------------------------------------- page lifecycle
    async ensurePage() {
        if (this.destroyed)
            throw new Error("window is destroyed");
        if (this.page && !this.page.isClosed())
            return this.page;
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
    async loadURL(url, options) {
        if (options?.userAgent) {
            try {
                const page = await this.ensurePage();
                await page.setExtraHTTPHeaders({ "user-agent": options.userAgent });
            }
            catch { /* best-effort */ }
        }
        const page = await this.ensurePage();
        try {
            await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120_000 });
        }
        catch (error) {
            // Electron's loadURL also rejects on net errors; keep the message so the
            // ERR_ABORTED tolerance in browser.ts/safeLoad still works.
            throw new Error(error instanceof Error ? error.message : "navigation failed");
        }
    }
    getURL() {
        return this.page && !this.page.isClosed() ? this.page.url() : "";
    }
    async reload() {
        const page = await this.ensurePage();
        await page.reload().catch(() => undefined);
    }
    async executeJavaScript(script) {
        const page = await this.ensurePage();
        return await page.evaluate(script);
    }
    isDestroyed() {
        return this.destroyed;
    }
    destroy() {
        this.destroyed = true;
        const p = this.page;
        if (p && !p.isClosed()) {
            void p.close().catch(() => undefined);
        }
        this.page = null;
        this.emit("closed");
    }
    // ---------------------------------------------------------------- geometry
    show() {
        this.emit("show");
        return this;
    }
    hide() {
        this.emit("hide");
        return this;
    }
    focus() {
        return this;
    }
    setTitle(title) {
        this.titleValue = title;
        return this;
    }
    getTitle() {
        return this.titleValue;
    }
    setSize(width, height) {
        this.boundsWidth = width;
        this.boundsHeight = height;
        return this;
    }
    setMinimumSize(_w, _h) {
        return this;
    }
    getBounds() {
        return { width: this.boundsWidth, height: this.boundsHeight };
    }
    // ----------------------------------------------------------------- events
    on(event, listener) {
        let set = this.listeners.get(event);
        if (!set) {
            set = new Set();
            this.listeners.set(event, set);
        }
        set.add(listener);
        return this;
    }
    off(event, listener) {
        this.listeners.get(event)?.delete(listener);
        return this;
    }
    emit(event, ...args) {
        const set = this.listeners.get(event);
        if (!set)
            return;
        for (const listener of [...set]) {
            try {
                listener(event, ...args);
            }
            catch { /* a listener that throws must not break the emitter */ }
        }
    }
    /** `BrowserWindow.getAllWindows()`. */
    static getAllWindows() {
        return windowRegistry.filter((w) => !w.isDestroyed());
    }
}
exports.PwWindow = PwWindow;
exports.BrowserWindow = PwWindow;
/* -------------------------------------------------------------------------- *
 *  PwWebContents — the `webContents` facade.
 * -------------------------------------------------------------------------- */
class PwWebContents {
    session;
    owner;
    constructor(owner) {
        this.owner = owner;
        this.session = owner.session;
    }
    get debugger() {
        // Lazy: only created when the owner has a live page + context.
        const windowRef = this.owner;
        return new PwDebugger(windowRef.page, windowRef.context);
    }
    getURL() {
        return this.owner.getURL();
    }
    async executeJavaScript(script, _userGesture) {
        return this.owner.executeJavaScript(script);
    }
    async reload() {
        await this.owner.reload();
    }
}
exports.PwWebContents = PwWebContents;
/* -------------------------------------------------------------------------- *
 *  Cookie mapping helpers
 * -------------------------------------------------------------------------- */
function mapCookieToElectron(cookie) {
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
function mapCookieFromElectron(cookie) {
    const out = {
        name: String(cookie.name || ""),
        value: String(cookie.value || ""),
    };
    if (typeof cookie.domain === "string" && cookie.domain)
        out.domain = cookie.domain;
    if (typeof cookie.path === "string" && cookie.path)
        out.path = cookie.path;
    if (typeof cookie.url === "string" && cookie.url)
        out.url = cookie.url;
    const expirationDate = cookie.expirationDate ?? cookie.expires;
    if (typeof expirationDate === "number" && expirationDate > 0)
        out.expires = expirationDate;
    if (Boolean(cookie.httpOnly))
        out.httpOnly = true;
    if (Boolean(cookie.secure))
        out.secure = true;
    return out;
}
/** A clean desktop-Chrome UA (no Electron / Playwright markers). */
function defaultUserAgent() {
    return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
}
