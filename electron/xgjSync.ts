/**
 * 闲管家（goofish.pro）发货附言的主进程连接器。
 * ---------------------------------------------------------------------------
 * 为什么是"隐藏窗口"而不是直连 HTTP：
 *
 * 闲管家每个业务接口都要两个头 —— `Authorization`（localStorage 里的 access_token）
 * 和 `X-Content-Security`。后者由它自己的 **WASM 模块**算出来，并且与请求体强绑定，
 * 抓包重放必然失败（实测：不带这个头 → `{"code":100001,"msg":"安全验证失败-1"}`）。
 *
 * 所以这里的做法是：开一个隐藏的 BrowserWindow 把闲管家页面正常加载起来，然后
 * **注入 webpack 运行时**拿到应用自己的 api 层（`./src/api/index.js`），直接调
 * `getConsignList` / `kamiPostscriptSave`。签名交给页面里的 WASM，对方换算法我们也不用改。
 *
 * ⚠️ 三个必须保留的细节，缺一个就"全部接口报安全验证失败"：
 *   1. `navigator.webdriver` 必须为假。闲管家的签名 WASM 检测到自动化环境时**不报错、
 *      不抛异常，安静地返回一个假签名 `"emsc"`**，于是每个接口都回安全验证失败、
 *      页面整片白屏 —— 看起来极像"登录失效"或"接口挂了"。开关在 main.ts 顶部的
 *      `--disable-blink-features=AutomationControlled`（必须在 app ready 之前加）。
 *   2. UA 要抹掉 Electron 标识（`app.setUserAgent`），Electron 默认 UA 里带
 *      `Electron/36.x`，是最明显的自动化指纹。
 *   3. 用**独立持久化分区** `persist:xgj`：登录态落在自己的目录里，
 *      与四家网盘的登录窗口互不干扰，也不会被"退出网盘账号"顺手清掉。
 *
 * 页面里那条链路的两个坑（都实际踩过）：
 *   - webpack 运行时对象是 `window.webpackJsonp`，往它 `push` 一个自定义 chunk 就能
 *     拿到 `__webpack_require__`；但**必须在页面脚本起来之后再注入**（首次导航前注入会
 *     被 SPA 的初始化覆盖掉），所以这里是"加载完成后注入 + 轮询等 `__xgjRequire`"。
 *   - 注入必须幂等：每次导航都是新文档，`window.__xgjReady` 自然失效，重新注入即可。
 */

import { app, BrowserWindow, session } from "./pwWindow.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginLog } from "./browser.js";
// 这两个常量是**值**不是类型：它们定义"哪个 tab 值塞进哪个请求字段"，
// 界面与主进程必须看同一份（详见 types.ts 上的注释）。
import { XGJ_PRODUCT_STATUS_ON_SALE, XGJ_SEND_TYPE_PAID } from "./types.js";
import type {
  ProviderId, XgjApplyItem, XgjApplyOutcome, XgjConsign, XgjConnectionState, XgjCopyOutcome,
  XgjLoginFrame, XgjLoginInput, XgjProduct, XgjReadResult, XgjStatus, XgjSyncConfig,
} from "./types.js";

const PARTITION = "persist:xgj";
const ORIGIN = "https://www.goofish.pro";
const HOME_URL = `${ORIGIN}/`;
/** 发货设置列表页：SPA 的任意一页都会把 api 层与签名 WASM 一起加载起来。 */
const ENTRY_URL = `${ORIGIN}/kam/send/consign-setting/list`;
const API_MODULE = "./src/api/index.js";

const PAGE_LOAD_TIMEOUT_MS = 60_000;
const API_CALL_TIMEOUT_MS = 20_000;
const LOGIN_WAIT_MS = 5 * 60_000;

/**
 * 登录二维码在登录页里的位置（2026-09-14 对线上页面实测）。
 *
 * 结构是 `#wechat-bind-code > canvas(display:none) + img[alt="Scan me!"]`：
 * 元素自带**自然像素**（200×200 的无损 PNG），所以 `captureQrScreenshot` 会走无损路径
 * 并替它补白静默区 —— 这条链路才是"推出去的二维码扫得上"的前提。
 * ⚠️ 选择器必须落在 **img** 上（不能只写容器）：容器里那个 canvas 是 `display:none`，
 * 优先取 canvas 会拿到一块空白。
 */
const XGJ_QR_SELECTORS = ['#wechat-bind-code img', 'img[alt="Scan me!"]', ".bind-code-scan img"];

/** 登录检测的心跳间隔。 */
const LOGIN_TICK_MS = 2_000;
/** 每几个心跳重拍一次整页画面（截图实测 150~220ms，2:3 的占空比对设备可忽略）。 */
const PAGE_FRAME_EVERY = 3;
/** 每几个心跳重拍一次二维码（页面不会自己换码，重拍是为了兜住"失效后自动补刷"）。 */
const QR_FRAME_EVERY = 2;
/** 连拍多少次都还是"已失效遮罩"就放弃自动补刷，避免对着一个点不动的按钮空转。 */
const QR_REFRESH_MAX = 6;

/**
 * 闲管家的安全校验失败标记。
 *
 * `100001` 是它的业务码，`安全验证失败` 是文案；两者都可能单独出现，一起匹配。
 * 见到它就意味着"签名没被接受"，而**不是**登录态问题。
 */
const SECURITY_MARK = /安全验证失败|"code"\s*:\s*100001/;
/** 明确的登录态失效（token 没了 / 被踢）。 */
const AUTH_MARK = /未登录|登录失效|登录过期|重新登录|401|unauthori[sz]ed/i;

const KNOWN_PROVIDERS: ProviderId[] = ["baidu", "aliyun", "quark", "yun139"];

let xgjWindow: BrowserWindow | null = null;
let xgjLoadedUrl: string | null = null;
let xgjLoginPolling = false;
let status: XgjStatus = { state: "unknown", message: "尚未连接闲管家" };
const statusListeners = new Set<(status: XgjStatus) => void>();

/**
 * 串行锁：隐藏窗口只有一个，两个并发的导航/调用会把彼此的页面顶掉
 * （与 browser.ts 的 `withRestoreLock` 同一个理由）。
 */
let queue: Promise<unknown> = Promise.resolve();
function withXgjLock<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function setStatus(next: XgjConnectionState, message: string, extra: Partial<XgjStatus> = {}): XgjStatus {
  const previous = status;
  status = { ...status, state: next, message, ...extra };
  // 状态没变就不广播：渲染层会因为这个事件重新拉一次配置与商品列表，
  // 每次读取都广播会造成"读一次 → 再读一次"的自激。
  if (previous.state !== status.state || previous.message !== status.message || previous.userName !== status.userName) {
    for (const listener of statusListeners) {
      try { listener(status); } catch { /* 监听方自己的异常不该影响主流程 */ }
    }
  }
  return status;
}

/** 订阅状态变化（main.ts 用它把事件转发给渲染层）。 */
export function onXgjStatusChange(listener: (status: XgjStatus) => void): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

/**
 * 意外异常（页面没加载起来、注入失败、超时）**不能**被翻译成"登录失效"：
 * 那会把用户支去重新登录，而问题其实在网络或页面本身。状态保持原样，只更新文案。
 */
function setStatusFromUnexpected(message: string): XgjStatus {
  const keep: XgjConnectionState = status.state === "ready" || status.state === "blocked" ? status.state : "unknown";
  return setStatus(keep, message);
}

/**
 * Electron 默认 UA 里带着 `Electron/36.9.5` 和应用名，是最容易被识别的自动化指纹。
 * 换成一份干净的 Chrome UA —— 版本号取自当前 Electron 真正在跑的 Chromium，
 * 免得写出一个"声称 Chrome 100 却跑着 Chrome 136 特性"的矛盾指纹。
 */
function chromeUserAgent(): string {
  const major = String(process.versions.chrome || "136").split(".")[0];
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function ensureXgjWindow(): BrowserWindow {
  if (xgjWindow && !xgjWindow.isDestroyed()) return xgjWindow;
  // 分区必须先取一次并设好 UA，再建窗口 —— 窗口一建出来就会用当时会话上的 UA。
  const partition = session.fromPartition(PARTITION);
  partition.setUserAgent(chromeUserAgent());
  xgjWindow = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 900,
    minHeight: 640,
    title: "闲管家登录",
    autoHideMenuBar: true,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: PARTITION },
  });
  xgjWindow.on("closed", () => {
    xgjWindow = null;
    xgjLoadedUrl = null;
    xgjLoginPolling = false;
  });
  loginLog("xgj_window_created", { partition: PARTITION });
  return xgjWindow;
}

async function readAccessToken(window: BrowserWindow): Promise<string> {
  return await window.webContents
    .executeJavaScript("(localStorage.getItem('access_token')||'')", true)
    .then((value) => (typeof value === "string" ? value : ""))
    .catch(() => "");
}

async function loadPage(window: BrowserWindow, url: string): Promise<void> {
  await window.loadURL(url, { userAgent: chromeUserAgent() });
  xgjLoadedUrl = url;
}

/** 保证窗口停在闲管家的某个页面上（已经在该域下就不重新导航，省掉一次 3~8 秒的 SPA 启动）。 */
async function ensureLoaded(window: BrowserWindow): Promise<void> {
  const current = window.webContents.getURL();
  if (xgjLoadedUrl && current.startsWith(ORIGIN)) return;
  await loadPage(window, ENTRY_URL);
}

/**
 * 页面里注入的脚本：轮询往 `window.webpackJsonp` 推一个自定义 chunk，
 * 借 webpack 自己的机制把 `__webpack_require__` 换出来。
 */
const INJECT_SCRIPT = `(() => {
  if (window.__xgjRequire) return "ready";
  if (window.__xgjInstalling) return "installing";
  window.__xgjInstalling = true;
  let seq = 0;
  window.__xgjTimer = setInterval(() => {
    if (window.__xgjRequire) { clearInterval(window.__xgjTimer); return; }
    let got = null;
    const id = 90000 + (seq++);
    const modules = {};
    modules["__xgj" + id + "__"] = function (module, exports, require) { got = require; };
    const bag = window.webpackJsonp;
    try {
      if (bag && typeof bag.push === "function") bag.push([[id], modules, [["__xgj" + id + "__"]]]);
    } catch (error) { window.__xgjPushError = String(error); }
    if (got) { window.__xgjRequire = got; clearInterval(window.__xgjTimer); }
  }, 30);
  return "installing";
})()`;

/** 调用页面上 api 层的公共前缀：拿 api 模块 + 把回调式接口包成 Promise。 */
const CALL_HELPERS = `
  const api = (() => { const m = window.__xgjRequire(${JSON.stringify(API_MODULE)}); return (m && m.default) || m; })();
  const call = (fn, payload) => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("闲管家接口 ${API_CALL_TIMEOUT_MS / 1000} 秒没有响应")); } }, ${API_CALL_TIMEOUT_MS});
    const ok = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const bad = (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error); };
    try { fn(payload, { success: ok, error: bad }); } catch (error) { bad(error); }
  });
`;

/**
 * 等页面把 webpack 运行时准备好，并注入取 require 的轮询。
 *
 * 必须"注入 → 轮询"而不是"注入后立刻调用"：SPA 启动要几秒，注入那一刻 webpack 可能
 * 还没装好 jsonp 回调，push 会被丢掉（注入脚本自己每 30ms 重试，所以这里耐心等就行）。
 */
async function ensureApi(window: BrowserWindow): Promise<void> {
  await window.webContents.executeJavaScript(INJECT_SCRIPT, true).catch(() => undefined);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ready = await window.webContents.executeJavaScript("Boolean(window.__xgjRequire)", true).catch(() => false);
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const pushError = await window.webContents.executeJavaScript("window.__xgjPushError||''", true).catch(() => "");
  throw new Error(`闲管家的接口模块没有就绪${pushError ? `（${pushError}）` : ""}`);
}

/** 把页面里跑出来的失败翻译成一句人话，并顺手判断要不要改状态。 */
function describeApiFailure(raw: string): { message: string; state: XgjConnectionState | null } {
  const text = raw.trim() || "闲管家接口返回了空响应";
  if (SECURITY_MARK.test(text)) {
    return {
      state: "blocked",
      message: "闲管家的安全校验拒绝了这次请求（安全验证失败）——这不是登录失效，重新登录也没用。"
        + "它说明闲管家的签名模块识别出了非普通浏览器环境。",
    };
  }
  if (AUTH_MARK.test(text)) {
    return { state: "logged-out", message: "闲管家的登录态已经失效，需要重新登录" };
  }
  return { state: null, message: text };
}

/**
 * 调一次发货设置列表接口，回传**原始 JSON 字符串**。
 *
 * 抽出来的原因：「已设置-买家付款后发货」和「销售中」用的是**同一个接口**
 * （`POST /v1/kami/consign/list`），只是筛选字段不同（见 `types.ts` 里那两条
 * XGJ_ 常量的注释）。窗口、注入、登录态检查、失败翻译这一整套两处必须完全一致 ——
 * 复制一份出来迟早会漂移。
 *
 * ⚠️ 调用方必须**已经持有** `withXgjLock`：隐藏窗口只有一个，两次并发调用会把彼此的
 * 页面顶掉。所以这里故意不再自己上锁（否则会自锁死）。
 */
async function callConsignList(
  window: BrowserWindow,
  body: Record<string, unknown>,
): Promise<{ ok: true; raw: string } | { ok: false; message: string }> {
  const raw = await window.webContents.executeJavaScript(`(async () => {
    ${CALL_HELPERS}
    try {
      const data = await call(api.getConsignList, ${JSON.stringify(body)});
      return { ok: true, data: JSON.stringify(data) };
    } catch (error) {
      return { ok: false, message: String((error && (error.msg || error.message)) || error) };
    }
  })()`, true) as { ok: boolean; data?: string; message?: string };
  if (!raw?.ok) return { ok: false, message: raw?.message || "" };
  return { ok: true, raw: raw.data || "" };
}

/**
 * 读商品：**已设置「买家付款后发货」的记录** + **销售中的商品**。
 *
 * 为什么要两份（2026-09-14 用户提出）：
 *   - 「已设置-买家付款后发货」是唯一能写附言的一列（有 `consign_id`）；
 *   - 「销售中」是**正在卖**的商品，其中一部分**根本没配过发货设置**。这种商品买家付款后
 *     不会自动发货，是最需要被看见的；只列"已设置"的那些，等于把问题商品藏起来。
 *
 * ⚠️ `show_postscript: true` 是必须的：不带这个参数时接口照常 200，但每条记录的
 * `postscript` 恒为空串 —— 那会让界面显示"附言都是空的"，看起来像用户的附言被清掉了。
 */
export async function xgjReadConsigns(): Promise<XgjReadResult> {
  return withXgjLock(async () => {
    const window = ensureXgjWindow();
    try {
      await ensureLoaded(window);
      const token = await readAccessToken(window);
      if (!token) {
        const next = setStatus("logged-out", "还没有登录闲管家，点「登录闲管家」扫码登录一次");
        return { ok: false, message: next.message, status: next };
      }
      await ensureApi(window);

      // 1) 已设置「买家付款后发货」—— 带 consign_id，是这次真正要写入的目标。
      const main = await callConsignList(window, {
        show_postscript: true, show_sku: true, page_no: 1, page_size: 200,
        send_type: XGJ_SEND_TYPE_PAID, product_id: [],
      });
      if (!main.ok) {
        const failure = describeApiFailure(main.message);
        const next = setStatus(failure.state || "ready", failure.message);
        loginLog("xgj_read_failed", { state: next.state, message: failure.message.slice(0, 200) });
        return { ok: false, message: failure.message, status: next };
      }
      const consigns = mapConsigns(main.raw);

      // 2) 销售中：**另一个筛选字段**（product_status=22，不是 send_type）。
      //    传错字段接口不报错，只会安静地回空列表，所以这两处必须分开写。
      let products: XgjProduct[] = [];
      let productsError: string | undefined;
      let onSaleFailureState: XgjConnectionState | null = null;
      const onSale = await callConsignList(window, {
        show_postscript: true, show_sku: true, page_no: 1, page_size: 200,
        product_status: XGJ_PRODUCT_STATUS_ON_SALE,
      });
      if (onSale.ok) {
        products = mapProducts(onSale.raw);
      } else {
        // 销售中列表是**补充信息**：它没读到不该把已经拿到的发货设置一起判死
        // （那会让用户以为连登录态都掉了，跑去重新扫码）。
        const failure = describeApiFailure(onSale.message);
        productsError = failure.message;
        onSaleFailureState = failure.state;
        loginLog("xgj_read_onsale_failed", { message: failure.message.slice(0, 200) });
      }

      const next = onSaleFailureState
        ? setStatus(onSaleFailureState, productsError || "销售中列表读取失败")
        : setStatus("ready", `已连接闲管家，读到 ${consigns.length} 条发货设置`, {
          lastReadAt: new Date().toISOString(),
        });
      loginLog("xgj_read_ok", { count: consigns.length, onSale: products.length });
      return { ok: true, consigns, products, productsError, status: next };
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取闲管家发货设置失败";
      const next = setStatusFromUnexpected(message);
      loginLog("xgj_read_error", { message: message.slice(0, 200) });
      return { ok: false, message, status: next };
    }
  });
}

/** 接口返回的 `list` 数组（接口有时直接把数组当 data 返回，两种都兜住）。 */
function listRows(payload: string): any[] {
  let parsed: any;
  try { parsed = JSON.parse(payload); } catch { return []; }
  return Array.isArray(parsed?.list) ? parsed.list : Array.isArray(parsed) ? parsed : [];
}

/** 一行里的「发货设置」那三个字段。两个 mapper 共用，免得同一套字段名写两遍。 */
function consignFields(row: any): { consignId: number; postscript: string; modifyTime?: string } {
  const data = row?.consign_data || {};
  return {
    consignId: Number(data.consign_id) || 0,
    postscript: typeof data.postscript === "string" ? data.postscript : "",
    modifyTime: data.modify_time ? String(data.modify_time) : undefined,
  };
}

/** 接口返回的原始行 → 界面用的结构。字段名保持闲管家的原样，方便对着抓包排查。 */
function mapConsigns(payload: string): XgjConsign[] {
  return listRows(payload).map((row: any) => ({
    productId: Number(row?.product_id) || 0,
    title: String(row?.title || ""),
    ...consignFields(row),
  })).filter((item: XgjConsign) => item.productId);
}

/**
 * 「销售中」的原始行 → 界面用的结构。
 *
 * ⚠️ 必须**容忍没有发货设置的行**：正在卖但从来没配过发货的商品，接口给的
 * `consign_data` 是空对象（或压根没有这个字段）。这种行不是坏数据，恰恰是最要看的那种
 * —— 它们会以 `consignId === 0` 出来，界面据此标「未设置发货」并引导去闲管家补配。
 */
function mapProducts(payload: string): XgjProduct[] {
  const rows = listRows(payload);
  if (rows.length) {
    // 只记**字段名**、不记值：对方改返回结构时这条日志是唯一的线索，
    // 而商品标题之类的用户数据不该进日志。
    loginLog("xgj_products_shape", { count: rows.length, keys: Object.keys(rows[0] || {}).sort().join(",") });
  }
  return rows.map((row: any) => ({
    productId: Number(row?.product_id) || 0,
    // 标题字段各家页面写法不一（标题列 / 商品名），按命中优先级取，避免显示成空行。
    title: String(row?.title || row?.goods_name || row?.product_title || ""),
    ...consignFields(row),
    // 「复制发货设置」（consign/copy）要用这三个字段定位商品；列表行顶层就带，
    // 与「批量设置发货」对话框取的是同一批字段（bundle：selectList.map(...authorize_id/item_id)）。
    authorizeId: Number(row?.authorize_id) || 0,
    itemId: Number(row?.item_id) || 0,
    productSku: Number(row?.product_sku) || 0,
  })).filter((item: XgjProduct) => item.productId);
}

/**
 * 批量写入发货附言。
 *
 * 逐条发（不打包成一次 items 数组）：闲管家那边 `postscript/save` 虽然支持 items 数组，
 * 但一次请求里有一条不合法就会整批失败，而界面要的是"哪几个成功、哪几个失败"。
 * 商品数量本来就是个位数，逐条的代价可以忽略。
 */
export async function xgjApplyPostscript(items: XgjApplyItem[]): Promise<XgjApplyOutcome> {
  const outcome: XgjApplyOutcome = { written: [], failures: [], status };
  if (!items.length) return { ...outcome, status };
  return withXgjLock(async () => {
    const window = ensureXgjWindow();
    try {
      await ensureLoaded(window);
      await ensureApi(window);
      for (const item of items) {
        const raw = await window.webContents.executeJavaScript(`(async () => {
          ${CALL_HELPERS}
          try {
            const data = await call(api.kamiPostscriptSave, ${JSON.stringify({
              send_type: 1,
              items: [{ consign_id: item.consignId, postscript: item.postscript, product_id: item.productId, product_sku: 0 }],
              adjust_price: {
                adjust_way: 0, want_profit_ratio: 0, want_profit_amount: "", min_sale_price: "",
                min_profit_ratio: 0, min_profit_amount: "", max_profit_ratio: 0, max_profit_amount: "",
                amount_decimal: 0, auto_offline_rules: "", is_check_price: true, is_failed_refund: false, status: 0,
              },
            })});
            return { ok: true, data: JSON.stringify(data).slice(0, 200) };
          } catch (error) {
            return { ok: false, message: String((error && (error.msg || error.message)) || error) };
          }
        })()`, true) as { ok: boolean; data?: string; message?: string };
        if (raw?.ok) {
          outcome.written.push({ consignId: item.consignId, productId: item.productId, title: item.title });
          continue;
        }
        const failure = describeApiFailure(raw?.message || "");
        if (failure.state) setStatus(failure.state, failure.message);
        outcome.failures.push({ consignId: item.consignId, productId: item.productId, title: item.title, message: failure.message });
        loginLog("xgj_write_failed", { productId: item.productId, message: failure.message.slice(0, 200) });
        // 登录态/安全校验出问题就停手：后面每一条都会以同样的方式失败，
        // 继续跑只会把"闲管家拒绝"重复成十几条一模一样的失败记录。
        if (failure.state) break;
      }
      if (outcome.written.length && !outcome.failures.length) {
        setStatus("ready", `已同步 ${outcome.written.length} 个商品`);
      }
      loginLog("xgj_write_done", { written: outcome.written.length, failed: outcome.failures.length });
      return { ...outcome, status };
    } catch (error) {
      const message = error instanceof Error ? error.message : "写入闲管家发货附言失败";
      const next = setStatusFromUnexpected(message);
      loginLog("xgj_write_error", { message: message.slice(0, 200) });
      return { written: [], failures: items.map((item) => ({ consignId: item.consignId, productId: item.productId, title: item.title, message })), status: next };
    }
  });
}

/**
 * 给「未设置发货」的销售中商品补配发货设置 + 写入附言模板。
 *
 * 流程（2026-09-15 按用户要求改过一版）：**来源不是用户挑的商品**，而是自动取
 * 闲管家里任意一条「已设置-买家付款后发货」的设置（send_type=1 列表的第一条）
 * —— 那就是用户说的「我现在的设置」。复制用闲管家自己的「复制 / 粘贴设置」接口
 * （`POST /v1/kami/consign/copy`，api 层 `kamiPostscriptCopy`），**不自己拼
 * save 请求**：新建发货设置还要卡种 / 发货形式等只有用户才知道的选项，copy 是把
 * 一份已经跑通的配置原样搬过去。
 *
 * 复制成功后紧接着调 `postscript/save` 把界面渲染好的**发货附言模板**写进新设置
 * —— 用户要的正是「勾选 → 模板直接写入闲管家」，不想复制完再去左栏逐个同步。
 *
 * ⚠️ 目标商品的 `authorize_id` / `item_id` **每次现读**：界面传来的只是勾选意图，
 * 数据以此刻最新的列表为准（界面上那份可能已经旧了）。
 */
export async function xgjCopyConsignSetting(
  productIds: number[],
  postscript: string,
): Promise<XgjCopyOutcome> {
  const outcome: XgjCopyOutcome = { written: [], failures: [], skipped: [], status };
  if (!productIds.length) return { ...outcome, status };
  return withXgjLock(async () => {
    const window = ensureXgjWindow();
    try {
      await ensureLoaded(window);
      const token = await readAccessToken(window);
      if (!token) {
        const next = setStatus("logged-out", "还没有登录闲管家，点「登录闲管家」扫码登录一次");
        return { ...outcome, status: next };
      }
      await ensureApi(window);

      // 来源：已设置（send_type=1）列表的第一条。一条都没有就没法复制 ——
      // 「我现在的设置」尚不存在，得先去闲管家配出一个来。
      const configured = await callConsignList(window, {
        show_postscript: true, show_sku: true, page_no: 1, page_size: 200,
        send_type: XGJ_SEND_TYPE_PAID, product_id: [],
      });
      if (!configured.ok) {
        const failure = describeApiFailure(configured.message);
        if (failure.state) setStatus(failure.state, failure.message);
        return { ...outcome, status };
      }
      const sourceConsignId = listRows(configured.raw)
        .map((row: any) => Number(row?.consign_data?.consign_id) || 0)
        .find((id: number) => id > 0) || 0;
      if (!sourceConsignId) {
        outcome.failures.push({
          productId: 0, title: "",
          message: "闲管家里还没有任何「买家付款后发货」的设置：先在闲管家给一个商品配置好发货，再回来给销售中商品补配。",
        });
        return { ...outcome, status };
      }

      // 目标商品的 authorize_id / item_id 只在销售中列表里 —— 现读。
      const onSale = await callConsignList(window, {
        show_postscript: true, show_sku: true, page_no: 1, page_size: 200,
        product_status: XGJ_PRODUCT_STATUS_ON_SALE,
      });
      if (!onSale.ok) {
        const failure = describeApiFailure(onSale.message);
        if (failure.state) setStatus(failure.state, failure.message);
        return { ...outcome, status };
      }
      const rows = listRows(onSale.raw);
      const postscriptText = String(postscript || "");

      for (const productId of productIds) {
        const row = rows.find((item: any) => Number(item?.product_id) === productId);
        if (!row) {
          outcome.skipped.push({ productId, title: "", reason: "不在销售中列表里（可能已下架）" });
          continue;
        }
        const title = String(row?.title || row?.goods_name || "");
        if (Number(row?.consign_data?.consign_id) || 0) {
          outcome.skipped.push({ productId, title, reason: "已经有发货设置，无需复制" });
          continue;
        }
        const body = {
          product_id: productId,
          product_sku: Number(row?.product_sku) || 0,
          consign_id: sourceConsignId,
          authorize_id: Number(row?.authorize_id) || 0,
          item_id: Number(row?.item_id) || 0,
        };
        if (!body.authorize_id || !body.item_id) {
          outcome.skipped.push({ productId, title, reason: "列表里缺少商品的授权信息（authorize_id/item_id），无法复制" });
          continue;
        }
        const raw = await window.webContents.executeJavaScript(`(async () => {
          ${CALL_HELPERS}
          try {
            const data = await call(api.kamiPostscriptCopy, ${JSON.stringify(body)});
            return { ok: true, data: JSON.stringify(data).slice(0, 200) };
          } catch (error) {
            return { ok: false, message: String((error && (error.msg || error.message)) || error) };
          }
        })()`, true) as { ok: boolean; data?: string; message?: string };
        if (!raw?.ok) {
          const failure = describeApiFailure(raw?.message || "");
          if (failure.state) setStatus(failure.state, failure.message);
          outcome.failures.push({ productId, title, message: failure.message });
          loginLog("xgj_copy_failed", { productId, message: failure.message.slice(0, 200) });
          // 与附言写入同一策略：登录态/安全校验出问题，后面每条都会一样失败，停手。
          if (failure.state) break;
          continue;
        }
        let newConsignId = 0;
        try { newConsignId = Number(JSON.parse(raw.data || "{}")?.consign_id) || 0; } catch { /* 解析不出就记 0，不影响成功判定 */ }

        // 第二步：把附言模板写进新设置。附言为空（模板还没写）就只算复制成功。
        let postscriptApplied = false;
        if (postscriptText.trim() && newConsignId) {
          const saved = await window.webContents.executeJavaScript(`(async () => {
            ${CALL_HELPERS}
            try {
              await call(api.kamiPostscriptSave, ${JSON.stringify({
                send_type: 1,
                items: [{ consign_id: newConsignId, postscript: postscriptText, product_id: productId, product_sku: 0 }],
                adjust_price: {
                  adjust_way: 0, want_profit_ratio: 0, want_profit_amount: "", min_sale_price: "",
                  min_profit_ratio: 0, min_profit_amount: "", max_profit_ratio: 0, max_profit_amount: "",
                  amount_decimal: 0, auto_offline_rules: "", is_check_price: true, is_failed_refund: false, status: 0,
                },
              })});
              return { ok: true };
            } catch (error) {
              return { ok: false, message: String((error && (error.msg || error.message)) || error) };
            }
          })()`, true) as { ok: boolean; message?: string };
          if (saved?.ok) {
            postscriptApplied = true;
          } else {
            const failure = describeApiFailure(saved?.message || "");
            // 设置本身已经复制过去了，只是附言没写上：不算整体失败，
            // 单独告诉用户"去左栏对它跑一次普通同步"就行。
            loginLog("xgj_copy_postscript_failed", { productId, message: failure.message.slice(0, 200) });
          }
        }
        outcome.written.push({ productId, title, newConsignId, postscriptApplied });
      }
      const fullCount = outcome.written.filter((item) => item.postscriptApplied).length;
      if (outcome.written.length && !outcome.failures.length) {
        setStatus("ready", postscriptText.trim()
          ? `已给 ${fullCount}/${outcome.written.length} 个商品配置发货并写入附言模板`
          : `已给 ${outcome.written.length} 个商品复制发货设置`);
      }
      loginLog("xgj_copy_done", {
        written: outcome.written.length, postscriptApplied: fullCount,
        failed: outcome.failures.length, skipped: outcome.skipped.length,
      });
      return { ...outcome, status };
    } catch (error) {
      const message = error instanceof Error ? error.message : "复制发货设置失败";
      const next = setStatusFromUnexpected(message);
      loginLog("xgj_copy_error", { message: message.slice(0, 200) });
      return { ...outcome, status: next };
    }
  });
}

/**
 * 当前状态。
 *
 * 只做**便宜**的判定（窗口在不在、localStorage 里有没有 token），不去打接口：
 * 每次打开视图都发一次真实请求会平白多出几秒等待，而"签名到底通不通"由真正的
 * 读取动作来回答（`xgjReadConsigns` 会把结果写回状态）。
 */
export async function xgjStatus(): Promise<XgjStatus> {
  return withXgjLock(async () => {
    const window = ensureXgjWindow();
    try {
      if (window.webContents.getURL().startsWith(ORIGIN)) {
        const token = await readAccessToken(window);
        if (!token) return setStatus("logged-out", "还没有登录闲管家，点「登录闲管家」扫码登录一次");
        if (status.state === "blocked") return status;
        return setStatus("ready", status.lastReadAt ? status.message : "已登录闲管家，可以读取发货设置");
      }
      await loadPage(window, HOME_URL);
      const token = await readAccessToken(window);
      if (!token) return setStatus("logged-out", "还没有登录闲管家，点「登录闲管家」扫码登录一次");
      if (status.state === "blocked") return status;
      return setStatus("ready", status.lastReadAt ? status.message : "已登录闲管家，可以读取发货设置");
    } catch (error) {
      const message = error instanceof Error ? error.message : "闲管家页面加载失败";
      loginLog("xgj_status_error", { message: message.slice(0, 200) });
      return setStatus("unknown", `闲管家页面没能加载：${message}`);
    }
  });
}

/* ============================================================ 登录画面推流 */

/**
 * 一次登录会话里"已经推到哪儿了"的记账。
 *
 * 只在 `xgjLoginPolling` 这个一次性循环里用，所以放在登录流程的局部变量里而不是模块级
 * —— 进程里同时只可能有一次登录会话。
 */
type LoginFrameState = {
  /** 上一次推出去的二维码图像，用来去重（内容没变就不必反复推这 16KB）。 */
  qrImage: string | null;
  /** 已经替用户点过几次"刷新二维码"。 */
  refreshClicks: number;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 拍一帧整页画面推出去。
 *
 * 这一帧是**只读的"看见"**：登录页是 SPA，用户可能在密码/验证码标签页上，画面里能看到
 * 自己正处于哪一步。但真正要"操作"请用 `xgjLoginInput`（坐标来源就是这里回的
 * `width/height` 视口尺寸）。
 */
async function pushLoginPageFrame(
  window: BrowserWindow,
  sink: (frame: XgjLoginFrame) => void,
): Promise<void> {
  const image = await window.webContents.capturePage().catch(() => null);
  if (!image) return;
  // 视口尺寸随截图一起给：界面按它把点击坐标换算回页面坐标，不要靠图自己猜。
  const viewport = await window.webContents
    .executeJavaScript("({ width: innerWidth, height: innerHeight })")
    .catch(() => null) as { width: number; height: number } | null;
  sink({ kind: "page", image, width: viewport?.width, height: viewport?.height });
}

/**
 * 拍二维码推出去，顺手处理"二维码已失效"。
 *
 * 失效时页面会盖一层 `.bind-code-scan .mask`（里面那个 `i` 是刷新按钮），**它不会自己
 * 消失**：真实浏览器里要用户点一下。界面那侧没有鼠标，所以这一步由我们代劳 —— 并且必须
 * 走 `inputClick` 这条**可信**通道（合成 `el.click()` 点了没反应，见 pwWindow 的注释）。
 */
async function pushLoginQrFrame(
  window: BrowserWindow,
  state: LoginFrameState,
  sink: (frame: XgjLoginFrame) => void,
): Promise<boolean> {
  const expiredHit = await window.webContents
    .executeJavaScript(`(() => {
      const box = document.querySelector('.bind-code-scan');
      if (!box) return null;
      const mask = box.querySelector('.mask');
      if (!mask) return null;
      const cs = getComputedStyle(mask);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return null;
      const hit = mask.querySelector('i') || mask;
      const rect = hit.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`)
    .catch(() => null) as { x: number; y: number } | null;

  if (expiredHit) {
    if (state.refreshClicks < QR_REFRESH_MAX) {
      state.refreshClicks += 1;
      state.qrImage = null; // 旧码已经废了，补刷出来的新码必须重新推一次
      try {
        await window.webContents.inputClick(expiredHit.x, expiredHit.y);
      } catch { /* 点不动就下一轮再说，不要因此中断登录检测 */ }
      loginLog("xgj_login_qr_expired", { refreshClicks: state.refreshClicks });
      await sleep(1500);
    } else if (state.qrImage) {
      // 连点多次还是失效：把"失效"这件事告诉界面，让用户自己重开一次，别继续空转。
      sink({ kind: "qr", image: state.qrImage, expired: true });
      return false;
    }
  } else {
    state.refreshClicks = 0;
  }

  // 走 captureQrScreenshot 的无损路径（自然像素 + 补静默区），**不要**自己截图裁剪。
  const image = await window.captureQrScreenshot(XGJ_QR_SELECTORS).catch(() => null);
  if (!image) return false;
  if (image === state.qrImage && !expiredHit) return true;
  state.qrImage = image;
  sink({ kind: "qr", image, expired: false });
  return true;
}

/**
 * 手动取一帧整页画面（界面上的「刷新画面」按钮，以及每次远程操作之后）。
 *
 * 不挂在 `withXgjLock` 上：截图是只读的，和"导航/调接口"互不阻塞；登录窗口的响应速度
 * 比严格串行更重要。
 */
export async function xgjLoginFrame(): Promise<XgjLoginFrame | null> {
  const window = ensureXgjWindow();
  if (!window.webContents.getURL().startsWith(ORIGIN)) return null;
  const image = await window.webContents.capturePage().catch(() => null);
  if (!image) return null;
  const viewport = await window.webContents
    .executeJavaScript("({ width: innerWidth, height: innerHeight })")
    .catch(() => null) as { width: number; height: number } | null;
  return { kind: "page", image, width: viewport?.width, height: viewport?.height };
}

/**
 * 把界面上的操作转成登录窗口里的**可信输入**。
 *
 * 坐标是相对截图的视口 CSS 像素 —— 界面必须按 `XgjLoginFrame.width/height` 等比换算后再发，
 * 不要直接发鼠标在页面上的坐标（截图被 CSS 缩放显示时两者不是一个数）。
 */
export async function xgjLoginInput(input: XgjLoginInput): Promise<boolean> {
  const window = ensureXgjWindow();
  try {
    if (input.type === "click") {
      await window.webContents.inputClick(Number(input.x) || 0, Number(input.y) || 0);
    } else if (input.type === "type") {
      if (!input.text) return true;
      await window.webContents.inputType(String(input.text));
    } else {
      await window.webContents.inputPress(String(input.key));
    }
    return true;
  } catch (error) {
    loginLog("xgj_login_input_error", {
      type: input.type,
      message: error instanceof Error ? error.message.slice(0, 160) : "unknown",
    });
    return false;
  }
}

/**
 * 打开登录窗口。
 *
 * 立即返回（不阻塞渲染层），登录成功后由 `onXgjStatusChange` 广播出去 —— 用户在窗口里
 * 可能要花几分钟扫码/输密码，把这个时长挂在一次 IPC 上会让界面一直转圈。
 *
 * ⚠️ **登录窗口没有屏幕**：桌面端与 Docker 端都跑在 `pwWindow` 这个无头 facade 上，
 * `window.show()` 骗不了任何人。真正的"打开"是 `onFrame` 这一路推送 ——
 * 二维码（可扫）+ 整页画面（可看），见 XgjLoginFrame 的注释。
 * 宿主（main.ts / server/index.ts）负责把它接到自己的传输层上；传空就退化成
 * "只有状态、没有画面"（旧行为）。
 */
export async function xgjOpenLogin(onFrame?: (frame: XgjLoginFrame) => void): Promise<XgjStatus> {
  const window = ensureXgjWindow();
  window.show();
  window.focus();
  // 已经在闲管家域名下就别再导航一次：登录页是 SPA，重新导航会把**已经推给用户的二维码
  // 换掉**（用户刚扫的那个当场作废），还白付一次 ~8 秒的加载。用户连点两次「登录闲管家」
  // 是很常见的动作（上一版每次点击都重载，日志里能看到连续五六个 POST /api/xgj/login）。
  const alreadyLoaded = Boolean(xgjLoadedUrl) && window.webContents.getURL().startsWith(ORIGIN);
  void withXgjLock(async () => {
    try {
      if (!alreadyLoaded) await loadPage(window, HOME_URL);
      setStatus("logged-out", "登录窗口已打开：用微信扫一扫下面的二维码，或在窗口画面里直接操作");
    } catch (error) {
      setStatus("unknown", `登录窗口加载失败：${error instanceof Error ? error.message : "未知原因"}`);
    }
  });
  if (!xgjLoginPolling) {
    xgjLoginPolling = true;
    const frameState: LoginFrameState = { qrImage: null, refreshClicks: 0 };
    void (async () => {
      const deadline = Date.now() + LOGIN_WAIT_MS;
      let tick = 0;
      try {
        while (Date.now() < deadline) {
          await sleep(LOGIN_TICK_MS);
          if (!xgjWindow || xgjWindow.isDestroyed()) return;
          const scr = xgjWindow;
          const token = await readAccessToken(scr);
          if (token) {
            scr.hide();
            setStatus("ready", "闲管家登录成功");
            loginLog("xgj_login_ok", { tokenLength: token.length });
            return;
          }
          if (!onFrame) continue;
          // 页面还停在 about:blank / 跳转途中（loadURL 实测约 8 秒）什么都拍不到，
          // 先跳过，省掉必然失败的截图开销。
          if (!scr.webContents.getURL().startsWith(ORIGIN)) continue;
          tick += 1;
          try {
            if (tick === 1 || tick % QR_FRAME_EVERY === 1) await pushLoginQrFrame(scr, frameState, onFrame);
            if (tick % PAGE_FRAME_EVERY === 0) await pushLoginPageFrame(scr, onFrame);
          } catch { /* 画面是顺带给的，拍不到不该打断登录检测 */ }
        }
        setStatus("logged-out", "等了 5 分钟没有检测到登录，可以再点一次「登录闲管家」");
      } finally {
        xgjLoginPolling = false;
      }
    })();
  }
  return status;
}

/**
 * 退出闲管家登录：清掉分区里的存储（localStorage 里的 access_token 就在那儿）。
 *
 * 只清 `persist:xgj` 这个分区，不碰四家网盘的会话 —— 这也是当初把闲管家放在独立分区
 * 里的原因之一。
 */
export async function xgjLogout(): Promise<XgjStatus> {
  return withXgjLock(async () => {
    try {
      await session.fromPartition(PARTITION).clearStorageData();
    } catch (error) {
      loginLog("xgj_logout_error", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    }
    xgjLoadedUrl = null;
    if (xgjWindow && !xgjWindow.isDestroyed()) {
      await loadPage(xgjWindow, HOME_URL).catch(() => undefined);
    }
    loginLog("xgj_logout");
    return setStatus("logged-out", "已退出闲管家登录");
  });
}

/* ================================================================ 配置落盘 */

function configPath(): string {
  const dir = join(app.getPath("userData"), "data");
  mkdirSync(dir, { recursive: true });
  return join(dir, "xgj.json");
}

/**
 * 读配置。**没有存过就返回 null**，而不是在这里编一份默认值 ——
 * 默认模板与默认来源规则只存在一处（`src/xgjTemplate.ts`），
 * 两边各写一份迟早会漂移，而模板是直接发给买家的文本，漂移了很难发现。
 */
export function xgjReadConfig(): XgjSyncConfig | null {
  const path = configPath();
  if (!existsSync(path)) return null;
  try {
    return sanitizeConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    loginLog("xgj_config_read_error", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
    return null;
  }
}

export function xgjSaveConfig(config: unknown): XgjSyncConfig {
  const clean = sanitizeConfig(config);
  writeFileSync(configPath(), JSON.stringify(clean, null, 2), { mode: 0o600 });
  return clean;
}

/** 结构消毒：磁盘上的东西可能是旧版本写的、也可能被手工改坏过，不能让界面拿到脏对象。 */
function sanitizeConfig(input: unknown): XgjSyncConfig {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<XgjSyncConfig>;
  const sources = (Array.isArray(raw.sources) ? raw.sources : [])
    .filter((rule): rule is XgjSyncConfig["sources"][number] => Boolean(rule) && typeof rule === "object")
    .map((rule) => ({
      key: String(rule.key || "").trim(),
      label: String(rule.label || "").trim(),
      providerId: (KNOWN_PROVIDERS as string[]).includes(String(rule.providerId)) ? rule.providerId : "baidu" as ProviderId,
      keyword: String(rule.keyword || ""),
    }))
    .filter((rule) => rule.key);
  const productIds = (Array.isArray(raw.productIds) ? raw.productIds : [])
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  return { template: typeof raw.template === "string" ? raw.template : "", sources, productIds };
}
