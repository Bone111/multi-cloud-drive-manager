#!/usr/bin/env node
/**
 * 界面复核脚本：把构建好的 dist/ 用真实 Chromium 渲染出来，逐屏截图。
 *
 * 为什么不用 Electron：Electron 会真的连网盘、真的写本机会话文件。
 * 这里要验的是「渲染层长什么样、有没有运行时报错」，所以用假数据把
 * window.cloudBridge 顶掉，既能量到真实排版，又不会碰任何真实账号。
 *
 * file:// 下 ES module 会被 CORS 拦，因此先起一个本地静态服务。
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { chromium } from "playwright-core";
import QRCode from "qrcode";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dist = path.join(root, "dist");
const outDir = path.join(root, "ui-shots");

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";

/* ---------------------------------- 假数据 --------------------------------- */

// `diskUsed` / `diskTotal` 是**假 bridge 报给界面的容量**，不是账号本身的字段
// （真实实现里容量不落盘，见 electron/types.ts 里 Account 上的注释）。
// `membership` 同理：它是假 bridge 按账号返回的会员等级，用来验「当前账号」卡上那个标志。
// 移动云盘那个账号**刻意不给** membership —— 它网页端没有会员接口（能力位 false），
// 界面应当显示「会员信息不可查」而不是编一个等级。
const accounts = [
  { id: "acc-baidu", providerId: "baidu", displayName: "百度网盘 · 个人会员", nickname: "云桥演示", diskUsed: 428 * 1024 ** 3, diskTotal: 2048 * 1024 ** 3, membership: { kind: "vip", label: "会员", code: "1" }, status: "connected", createdAt: "2026-08-01T09:00:00+08:00", updatedAt: "2026-09-12T01:20:00+08:00" },
  { id: "acc-aliyun", providerId: "aliyun", displayName: "阿里云盘 · 资源库", nickname: "云桥演示", diskUsed: 96 * 1024 ** 3, diskTotal: 1024 * 1024 ** 3, membership: { kind: "none", label: "普通用户", code: "0" }, status: "connected", createdAt: "2026-08-03T09:00:00+08:00", updatedAt: "2026-09-12T01:20:00+08:00" },
  { id: "acc-quark", providerId: "quark", displayName: "夸克网盘 · 会员", nickname: "云桥演示", diskUsed: 310 * 1024 ** 3, diskTotal: 6144 * 1024 ** 3, membership: { kind: "trialSvip", label: "体验超级会员", code: "EXP_SVIP", expiresAt: 1797955200000 }, status: "connected", createdAt: "2026-08-05T09:00:00+08:00", updatedAt: "2026-09-12T01:20:00+08:00" },
  { id: "acc-yun139", providerId: "yun139", displayName: "中国移动云盘 · 138****6612", status: "expired", createdAt: "2026-07-28T09:00:00+08:00", updatedAt: "2026-09-10T18:02:00+08:00" },
];

const baiduFiles = [
  { id: "bd-1", accountId: "acc-baidu", parentId: "root", name: "工作文档", type: "folder", modifiedAt: "2026-09-11T14:02:00+08:00", providerMeta: { path: "/工作文档", fsId: "1024" } },
  { id: "bd-2", accountId: "acc-baidu", parentId: "root", name: "项目资料", type: "folder", modifiedAt: "2026-09-09T10:31:00+08:00", providerMeta: { path: "/项目资料", fsId: "1025" } },
  { id: "bd-3", accountId: "acc-baidu", parentId: "root", name: "照片备份", type: "folder", modifiedAt: "2026-08-30T20:11:00+08:00", providerMeta: { path: "/照片备份", fsId: "1026" } },
  { id: "bd-4", accountId: "acc-baidu", parentId: "root", name: "季度汇报.pptx", type: "file", size: 18_432_000, modifiedAt: "2026-09-11T09:12:00+08:00", providerMeta: { path: "/季度汇报.pptx", fsId: "2048" } },
  { id: "bd-5", accountId: "acc-baidu", parentId: "root", name: "产品演示.mp4", type: "file", size: 1_610_612_736, modifiedAt: "2026-09-08T16:40:00+08:00", providerMeta: { path: "/产品演示.mp4", fsId: "2049" } },
  { id: "bd-6", accountId: "acc-baidu", parentId: "root", name: "数据备份.zip", type: "file", size: 3_221_225_472, modifiedAt: "2026-09-05T11:05:00+08:00", providerMeta: { path: "/数据备份.zip", fsId: "2050" } },
  { id: "bd-7", accountId: "acc-baidu", parentId: "root", name: "费用明细.xlsx", type: "file", size: 742_400, modifiedAt: "2026-09-12T08:30:00+08:00", providerMeta: { path: "/费用明细.xlsx", fsId: "2051" } },
];

const onMountFiles = {
  baidu: baiduFiles,
  aliyun: [
    { id: "al-1", accountId: "acc-aliyun", parentId: "root", name: "素材库", type: "folder", modifiedAt: "2026-09-10T11:00:00+08:00", providerMeta: { path: "/素材库", fileId: "al1" } },
    { id: "al-2", accountId: "acc-aliyun", parentId: "root", name: "设计稿最终版.sketch", type: "file", size: 240_123_904, modifiedAt: "2026-09-11T19:22:00+08:00", providerMeta: { path: "/设计稿最终版.sketch", fileId: "al2" } },
  ],
  quark: [
    { id: "qk-1", accountId: "acc-quark", parentId: "0", name: "影视资源", type: "folder", modifiedAt: "2026-09-07T21:00:00+08:00", providerMeta: { path: "/影视资源", fid: "qk1" } },
  ],
  yun139: [],
};

const tasks = [
  {
    id: "t-1", type: "transfer", status: "running", title: "产品演示.mp4 → 阿里云盘", source: "百度网盘",
    targets: [{ accountId: "acc-aliyun", providerId: "aliyun", parentId: "root", parentPath: "/" }],
    progress: 62, errorCount: 0, createdAt: "2026-09-12T02:41:00+08:00", updatedAt: "2026-09-12T02:57:00+08:00",
    plan: [
      { id: "p1", sourceAccountId: "acc-baidu", sourceProviderId: "baidu", name: "产品演示.mp4", size: 1_610_612_736, sourceFile: baiduFiles[4], targets: [{ accountId: "acc-aliyun", providerId: "aliyun", parentId: "root", parentPath: "/", status: "pending" }] },
    ],
  },
  {
    id: "t-2", type: "transfer", status: "failed", title: "数据备份.zip → 夸克网盘", source: "百度网盘",
    targets: [{ accountId: "acc-quark", providerId: "quark", parentId: "0", parentPath: "/" }],
    progress: 0, errorCount: 1, createdAt: "2026-09-12T01:10:00+08:00", updatedAt: "2026-09-12T01:12:00+08:00",
    plan: [
      { id: "p2", sourceAccountId: "acc-baidu", sourceProviderId: "baidu", name: "数据备份.zip", size: 3_221_225_472, sourceFile: baiduFiles[5], targets: [{ accountId: "acc-quark", providerId: "quark", parentId: "0", parentPath: "/", status: "failed", message: "目标网盘剩余空间不够" }] },
    ],
  },
  {
    id: "t-3", type: "share", status: "succeeded", title: "批量分享 2 个文件", source: "百度网盘",
    targets: [{ accountId: "acc-baidu", providerId: "baidu", parentId: "root", parentPath: "/" }],
    progress: 100, errorCount: 0, createdAt: "2026-09-11T22:03:00+08:00", updatedAt: "2026-09-11T22:04:00+08:00",
  },
  {
    id: "t-4", type: "upload", status: "interrupted", title: "上传 12 个文件到中国移动云盘", source: "本机",
    targets: [{ accountId: "acc-yun139", providerId: "yun139", parentId: "/", parentPath: "/" }],
    progress: 34, errorCount: 0, createdAt: "2026-09-10T23:40:00+08:00", updatedAt: "2026-09-11T00:02:00+08:00",
  },
];

const shareResults = [
  { id: "sr-1", taskId: "t-3", accountId: "acc-baidu", providerId: "baidu", fileId: "bd-4", fileName: "季度汇报.pptx", url: "https://pan.baidu.com/s/1AbCdEfGhIj", password: "7k3p", status: "succeeded" },
  { id: "sr-2", taskId: "t-3", accountId: "acc-baidu", providerId: "baidu", fileId: "bd-7", fileName: "费用明细.xlsx", url: "https://pan.baidu.com/s/1ZzYyXxWwVv", password: "m9q2", status: "succeeded" },
  { id: "sr-3", taskId: "t-3", accountId: "acc-quark", providerId: "quark", fileId: "qk-1", fileName: "影视资源", status: "failed", error: "夸克网盘分享失败：该位置不支持创建分享" },
];

const shareRecords = [
  { id: "rec-1", accountId: "acc-baidu", providerId: "baidu", fileName: "季度汇报.pptx", url: "https://pan.baidu.com/s/1AbCdEfGhIj", password: "7k3p", viewCount: 42, createdAt: "2026-09-11T17:40:38+08:00", status: "active", expiresKind: "dated", expiresAt: "2026-10-12T09:00:00+08:00" },
  { id: "rec-2", accountId: "acc-baidu", providerId: "baidu", fileName: "费用明细.xlsx", url: "https://pan.baidu.com/s/1ZzYyXxWwVv", password: "m9q2", viewCount: 8, createdAt: "2026-09-10T08:12:00+08:00", status: "active", expiresKind: "permanent" },
  { id: "rec-3", accountId: "acc-aliyun", providerId: "aliyun", fileName: "设计稿最终版.sketch", url: "https://www.aliyundrive.com/s/KkLlMmNn", password: "abcd", viewCount: 117, createdAt: "2026-07-21T09:00:00+08:00", status: "expired", expiresKind: "dated", expiresAt: "2026-08-20T09:00:00+08:00" },
  // 没有提取码的那种（公开分享 / 官方记录里 passwd 为空）：界面必须明说"无"，
  // 而不是显示"云盘未返回"这种把内部状态当内容的话。
  { id: "rec-4", accountId: "acc-baidu", providerId: "baidu", fileName: "公开素材包.zip", url: "https://pan.baidu.com/s/1GongKaiSuCai", viewCount: 3, createdAt: "2026-09-11T22:03:00+08:00", status: "active", expiresKind: "dated", expiresAt: "2026-09-19T09:00:00+08:00" },
  // 第二条已失效记录，且属于**另一家网盘**：一键取消必须跨账号、跨网盘一起清，
  // 只有一条时"按账号分组"这条逻辑等于没验（见下面的端到端检查）。
  { id: "rec-5", accountId: "acc-quark", providerId: "quark", fileName: "影视资源打包.zip", url: "https://pan.quark.cn/s/QuarkExpired", viewCount: 5, createdAt: "2026-08-01T10:00:00+08:00", status: "expired", expiresKind: "dated", expiresAt: "2026-08-31T09:00:00+08:00" },
];

/**
 * 闲管家登录面板的替身素材。
 *
 * 二维码用 `qrcode` 现生成一张**真二维码**（200×200，和线上登录页那个元素同尺寸）：
 * 面板要验的关键点是"推给用户的是二维码元素的自然像素、放大时保持硬边"，
 * 拿一张随便的占位图就看不出 `image-rendering: pixelated` 有没有生效。
 *
 * 窗口画面用一张 1280×720 的 SVG：真实截图是重采样图（222KB base64），
 * 这里要验的是"面板按视口尺寸等比摆放、点击坐标换算得回来"，一张尺寸确定的 16:9 就够。
 */
const xgjQr = await QRCode.toDataURL("https://www.goofish.pro/xgj-login-verify", { width: 200, margin: 0 });
const xgjPage = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">`
  + `<rect width="1280" height="720" fill="#f7f7f7"/>`
  + `<rect x="40" y="40" width="1200" height="640" rx="12" fill="#ffffff" stroke="#e0e0e0"/>`
  + `<text x="640" y="150" font-size="36" text-anchor="middle" fill="#333333">闲管家账号登录（验收替身）</text>`
  + `<text x="640" y="230" font-size="22" text-anchor="middle" fill="#888888">这个画面就是登录窗口本身，可以点</text>`
  + `</svg>`,
);

const state = {
  accounts,
  files: baiduFiles,
  shareQueue: [baiduFiles[3], baiduFiles[6], baiduFiles[1]],
  transferQueue: [baiduFiles[2], baiduFiles[6]],
  tasks,
  shareResults,
};

/* -------------------------------- 静态服务 -------------------------------- */

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml" };

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const relative = url.pathname === "/" ? "/index.html" : url.pathname;
  // 浏览器总会自己去要 favicon；没这个文件会记一条 console 404，
  // 把"有没有真报错"的判定搅浑。直接回 204。
  if (relative === "/favicon.ico") { response.writeHead(204).end(); return; }
  const target = path.join(dist, decodeURIComponent(relative));
  if (!target.startsWith(dist)) { response.writeHead(403).end(); return; }
  try {
    const body = await readFile(target);
    response.writeHead(200, { "content-type": MIME[path.extname(target)] || "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404).end();
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

/* --------------------------------- 截图 ---------------------------------- */

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const context = await browser.newContext({ viewport: { width: 1512, height: 950 }, deviceScaleFactor: 2, locale: "zh-CN" });

const problems = [];
context.on("weberror", (error) => problems.push("weberror: " + error.error().message));
const page = await context.newPage();
page.on("console", (message) => { if (message.type() === "error") problems.push("console: " + message.text()); });
page.on("pageerror", (error) => problems.push("pageerror: " + error.message));

/**
 * 假 bridge。Playwright 会把这个函数**序列化**后注入页面，所以它必须自包含 ——
 * 外部的一切都只能通过 payload 传进去（下面的调用点就是这么做的）。
 *
 * 账号信息（accountInfo）刻意照真实 IPC 的两种形状返回：
 *   - 成功：`{ok:true, storage:{total,used}|null, membership:{kind,label,...}|null}`
 *     （storage 为 null = 接口没给出可用数字；membership 为 null = 该网盘没这个接口或没读到）
 *   - 失败：`{ok:false, message}` —— 界面据此显示"读取失败"而不是 0 B
 */
const fakeBridge = (payload) => {
  const listeners = { upload: [], captured: [], login: [] };
  window.cloudBridge = {
    getState: async () => payload.state,
    setState: async (next) => { payload.state = next; return next; },
    connectBrowser: async () => true,
    openLogin: async () => true,
    captureAccount: async () => payload.accounts[0],
    logoutAccount: async () => payload.state,
    /**
     * ⚠️ 必须像真实主进程那样**把新状态落盘并回传**（account_validation = 标 connected + 持久化）。
     * 早先这里只回一句 "connected" 却不改 payload.state，于是"校验通过后界面该恢复"这类断言
     * 全是测了个寂寞 —— 界面读到的还是旧状态。
     */
    validateAccount: async (id) => {
      payload.state = {
        ...payload.state,
        accounts: payload.state.accounts.map((account) => account.id === id ? { ...account, status: "connected", updatedAt: new Date().toISOString() } : account),
      };
      return { state: payload.state, status: "connected", message: "账号可用：" + id };
    },
    accountInfo: async (accountId) => {
      const account = payload.accounts.find((item) => item.id === accountId);
      if (!account) return { ok: false, message: "账号不存在或已移除" };
      if ((payload.storageFailIds || []).includes(accountId)) return { ok: false, message: "接口返回 HTTP 503，容量暂时读不到" };
      // 没给 diskTotal 的账号 = 这家接口没回可用数字 → null（界面显示"读取失败"）
      const membership = account.membership || null;
      if (!account.diskTotal) return { ok: true, storage: null, membership };
      return { ok: true, storage: { total: account.diskTotal, used: account.diskUsed || 0 }, membership };
    },
    onAccountCaptured: (callback) => { listeners.captured.push(callback); return () => {}; },
    onLoginStatus: (callback) => { listeners.login.push(callback); return () => {}; },
    listFiles: async (providerId) => payload.filesByProvider[providerId] || [],
    mutateFile: async () => true,
    createShare: async () => ({ url: "https://pan.baidu.com/s/1NewShareLink", password: "a1b2", shareId: "s-new" }),
    // 故障开关：脚本通过 `window.__cloudBridgeFaults = { listShares: "aliyun", error: "…" }`
    // 让某家的分享读取失败，用来走一遍真实的失败链路 —— 断言"提示卡 / 右栏当前账号 / 顶栏胶囊 /
    // 账号池卡片"四处口径一致（见下面的「提示与账号状态必须一致」）。不传 error 时用登录失效文案。
    listShares: async (providerId) => {
      const faults = window.__cloudBridgeFaults || {};
      if (faults.listShares === providerId) throw new Error(faults.error || `${providerId} 登录已失效，请重新登录`);
      return payload.shareRecords.filter((record) => record.providerId === providerId);
    },
    cancelShare: async () => true,
    // 一键取消：把收到的分组目标留在 window 上，脚本据此断言"分组形状对不对"，
    // 而不是只看界面变没变 —— 界面变了但每条 ID 都发错账号，光看截图是看不出来的。
    cancelShares: async (targets) => {
      (window.__cancelCalls ||= []).push(targets);
      return { canceled: targets.flatMap((target) => target.shareIds.map((shareId) => ({ accountId: target.accountId, shareId }))), failures: [] };
    },
    pickFiles: async () => [],
    getDroppedFilePath: () => "",
    expandUploadPaths: async () => ({ entries: [], truncated: false }),
    uploadFile: async () => true,
    uploadLocalPaths: async () => ({ uploaded: 0, uploadedIds: [], failed: [], truncated: false, listingLag: [] }),
    transferFile: async () => true,
    transferFileToTargets: async () => ({ completed: 1, failures: [] }),
    onUploadProgress: () => () => {},
    // 二维码登录回调。真实实现只在 **web bridge**（`src/web/bridge.ts`，经 WS `account:login-qr`）
    // 里接了线；桌面版 preload 目前还没有。桩在这里必须存在，否则 App 挂载时
    // `window.cloudBridge.onLoginQr(...)` 直接 TypeError，**整页白屏** —— 脚本里所有屏都会
    // 变成一张空白图，看起来像"界面坏了"，实际只是桩落后于新代码。
    onLoginQr: () => () => {},
    /**
     * 中国移动云盘：粘贴授权凭据登录（扫码 / 短信入口已删除，见 README）。
     * 和 `onLoginQr` 同理 —— 桩必须存在，否则打开登录弹窗点「连接」时
     * `window.cloudBridge.yun139Import` 是 undefined，直接 TypeError。
     */
    yun139Import: async () => payload.accounts[0],
    openExternal: async () => {},
    /**
     * 闲管家。登录窗口是一张**无头页面**（桌面端 / Docker 端都跑在 pwWindow 的 facade 上），
     * 所以"打开窗口"= 往这里推画面帧。桩必须把这些方法都补齐：漏一个
     * `window.cloudBridge.xgj.onLoginFrame(...)` 就是 TypeError → **整页白屏**
     * （见上面 onLoginQr 的同类注释）。
     */
    xgj: {
      status: async () => ({ state: "logged-out", message: "还没有登录闲管家，点「登录闲管家」扫码登录一次" }),
      // 真实实现在打开后由后台定时推帧；这里一次性补齐首帧，好让脚本立刻量到布局。
      openLogin: async () => {
        for (const notify of (window.__xgjFrameSinks || [])) {
          notify({ kind: "qr", image: payload.xgjQr, expired: false });
          notify({ kind: "page", image: payload.xgjPage, width: 1280, height: 720 });
        }
        return { state: "logged-out", message: "登录窗口已打开：用微信扫一扫下面的二维码，或在窗口画面里直接操作" };
      },
      logout: async () => ({ state: "logged-out", message: "已退出闲管家登录" }),
      readConfig: async () => null,
      saveConfig: async (config) => config,
      /**
       * 两份列表一起回：**已设置-买家付款后发货**（能写） + **销售中**（未设置的
       * 可勾选，勾上→自动按当前已配置的设置复制，并把发货附言模板写进去）。
       *
       * 第二栏是 2026-09-14 新开的：`consignId: 0` 的行是"正在卖却没配过发货设置"，
       * 必须能渲染出来且排在最前面 —— 最需要被看见的恰恰是它们。
       */
      readConsigns: async () => ({
        ok: true,
        consigns: [
          { productId: 1071525463051589, title: "MobaXterm专业版（汉化/英文 永久使用 最新版本）", consignId: 901, postscript: "" },
          { productId: 1122334455667788, title: "老商品（已下架，但配过买家付款后发货）", consignId: 903, postscript: "" },
        ],
        products: [
          { productId: 1071525463051589, title: "MobaXterm专业版（汉化/英文 永久使用 最新版本）", consignId: 901, postscript: "", authorizeId: 71, itemId: 88001, productSku: 0 },
          { productId: 1180026651289632, title: "批量启动工具 免安装 绿色版（配的是收货后赠送）", consignId: 902, postscript: "", authorizeId: 71, itemId: 88002, productSku: 0 },
          { productId: 190926651571285, title: "ARM版 Win11 24H2 中文镜像 适用苹果Mac", consignId: 0, postscript: "", authorizeId: 71, itemId: 88003, productSku: 0 },
          { productId: 107525444428263, title: "【自动发货】多国语言版简 购买成功即解锁链接", consignId: 0, postscript: "", authorizeId: 71, itemId: 88004, productSku: 0 },
        ],
        status: { state: "ready", message: "已连接闲管家（验收替身）" },
      }),
      // 左栏（已设置-买家付款后发货）走这条：直接写附言。记下来，断言"底部一个按钮
      // 把两栏都办了"时两边都要收到调用。
      applyPostscript: async (items) => {
        (window.__xgjApplyCalls ||= []).push(items);
        return {
          written: (items || []).map((item) => ({ consignId: item.consignId, productId: item.productId, title: item.title })),
          failures: [],
          status: { state: "ready", message: "已连接闲管家（验收替身）" },
        };
      },
      // 右栏（销售中 · 未设置发货）走这条：复制发货设置 + 写附言。签名是
      // (productIds, postscript)：来源不用界面挑，附言就是模板面板渲染出来的那份。
      copyConsign: async (productIds, postscript) => {
        (window.__xgjCopyCalls ||= []).push({ productIds, postscript });
        return {
          written: productIds.map((id) => ({ productId: id, title: "", newConsignId: 9999, postscriptApplied: true })),
          failures: [], skipped: [],
          status: { state: "ready", message: "已连接闲管家（验收替身）" },
        };
      },
      // 把订阅收下来：脚本要靠它把"登录成功"推给界面（主进程里的状态本来就是自己变的，
      // 扫码成功后走的正是这条路）。少了它就没法把界面从 logged-out 推到 ready，
      // 也就点不到「读取发货设置」，新加的那栏压根不会渲染。
      onStatusChanged: (callback) => { (window.__xgjStatusSinks ||= []).push(callback); return () => {}; },
      onLoginFrame: (callback) => { (window.__xgjFrameSinks ||= []).push(callback); return () => {}; },
      loginFrame: async () => ({ kind: "page", image: payload.xgjPage, width: 1280, height: 720 }),
      // 记录界面发回来的操作，脚本据此断言"点击坐标换算得对不对"，而不是只看截图。
      sendLoginInput: async (input) => { (window.__xgjInputs ||= []).push(input); return true; },
    },
  };
};

await page.addInitScript(fakeBridge, { state, accounts, filesByProvider: onMountFiles, shareRecords, storageFailIds: [], xgjQr, xgjPage });

await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load" });
await page.waitForTimeout(1200);

const shots = [
  ["01-文件管理", "文件管理"],
  ["02-批量转存", "批量转存"],
  ["03-批量分享", "批量分享"],
  ["04-我的分享", "我的分享"],
  ["05-任务中心", "任务中心"],
  ["06-账号池", "账号池"],
  // 编号 11 起：01~10 已经被容量失败态 / 会员不可查 / 移动云盘凭据那几屏占用了。
  ["11-闲管家同步", "闲管家同步"],
];

const bad = [];
const layout = [];
for (const [file, label] of shots) {
  const button = page.getByRole("button", { name: new RegExp("^" + label) }).first();
  try {
    await button.click({ timeout: 3000 });
  } catch (error) {
    bad.push(`点不到「${label}」导航：${error.message.split("\n")[0]}`);
    continue;
  }
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(outDir, file + ".png") });
  console.log("已截图 " + file);

  if (file === "03-批量分享") {
    // 分段选择器的滑块必须**正好盖住**激活按钮。曾经用 `100 / options.length` 等分算宽度 ——
    // 「访问权限」两个选项时滑块只有 92px、按钮 116px，「（需提取码）」整段从滑块右边漏到灰底上。
    // 这种错位要靠肉眼贴着看才看得出来，所以用几何断言卡住。
    const segments = await page.evaluate(() => {
      const round = (n) => Math.round(n * 10) / 10;
      return Array.from(document.querySelectorAll(".segmented")).map((seg) => {
        const thumb = seg.querySelector(".segmented-thumb").getBoundingClientRect();
        const active = seg.querySelector("button.is-active");
        const activeRect = active ? active.getBoundingClientRect() : thumb;
        return {
          name: seg.getAttribute("aria-label"),
          label: active ? active.textContent.trim() : "(无激活项)",
          hasActive: Boolean(active),
          buttons: Array.from(seg.querySelectorAll("button")).map((b) => b.textContent.trim()),
          thumbWidth: round(thumb.width),
          activeWidth: round(activeRect.width),
          leftGap: round(activeRect.left - thumb.left),
          rightGap: round(thumb.right - activeRect.right),
        };
      });
    });
    if (!segments.length) layout.push("批量分享：页面上没有任何分段选择器");
    for (const seg of segments) {
      console.log(`  分段「${seg.name}」激活「${seg.label}」：滑块 ${seg.thumbWidth}px / 按钮 ${seg.activeWidth}px（左差 ${seg.leftGap}、右差 ${seg.rightGap}）`);
      // ⚠️ 没有激活项时上面三处差值都会退化成 0，光看差值会"假通过" —— 必须单独卡。
      if (!seg.hasActive) {
        layout.push(`批量分享：分段「${seg.name}」[${seg.buttons.join("/")}] 里没有任何选项是选中态`);
        continue;
      }
      if (Math.abs(seg.leftGap) > 1 || Math.abs(seg.rightGap) > 1) {
        layout.push(`批量分享：分段「${seg.name}」的滑块没盖住激活按钮（滑块 ${seg.thumbWidth}px、按钮 ${seg.activeWidth}px）`);
      }
    }
  }

  if (file === "04-我的分享") {
    // 「我的分享」的可读性回归：分享时间/到期时间必须单行，操作列不能被裁掉。
    const metrics = await page.evaluate(() => {
      const table = document.querySelector(".record-table");
      if (!table) return null;
      const card = table.closest(".table-card");
      // td 的高度等于整行高度（被链接那两行撑起来），量不出"时间列有没有换行"。
      // 只对单元格里的**文字节点**取 Range：行盒数量就是真实行数。单元格里
      // 只有元素子节点时（状态胶囊，自带 nowrap）一律算 1 行 —— 否则 Range
      // 会把 inline-flex 的容器盒和里面的文字盒各算一行，报出假的 2 行。
      const lines = (el) => {
        const text = Array.from(el.childNodes).find((node) => node.nodeType === 3 && node.textContent.trim());
        if (!text) return 1;
        const range = document.createRange();
        range.selectNodeContents(text);
        return range.getClientRects().length;
      };
      const timeCells = Array.from(document.querySelectorAll(".record-table .cell-time"));
      const detail = timeCells.map((el) => ({
        text: (el.textContent || "").trim().slice(0, 20),
        lines: lines(el),
        width: Math.round(el.getBoundingClientRect().width),
      }));
      const maxLines = detail.reduce((max, item) => Math.max(max, item.lines), 0);
      const lastCell = document.querySelector(".record-table tbody tr td:last-child");
      // 操作列：复制链接 / 取消分享 必须并排。被列宽挤到第二行时它们的 top
      // 会不一样 —— 用 top 的**去重个数**判断，比看截图可靠。
      const actionCell = document.querySelector(".record-table tbody tr td:last-child .row-actions");
      const actionButtons = actionCell ? Array.from(actionCell.querySelectorAll(".btn")) : [];
      const actionTops = actionButtons.map((button) => Math.round(button.getBoundingClientRect().top));
      // 「已过期的分享也要能取消」的回归断言：逐行配对"状态列文案"与"操作列按钮"。
      // 只看第一行会漏 —— 过期行排在最后，曾经它的按钮是灰掉的"已过期"（见 canCancelShareRecord）。
      const rowActions = Array.from(document.querySelectorAll(".record-table tbody tr")).map((row) => {
        const status = (row.querySelector("td:nth-child(7)")?.textContent || "").trim();
        const buttons = Array.from(row.querySelectorAll(".row-actions button"));
        const cancelButton = buttons.find((button) => button.textContent.trim() === "取消分享");
        return {
          status,
          lastButton: buttons.length ? buttons[buttons.length - 1].textContent.trim() : "(无按钮)",
          cancelEnabled: Boolean(cancelButton) && !cancelButton.disabled,
        };
      });
      // 每一列（表头 + 首行单元格）的内容都不能被 overflow:hidden 裁掉。
      // 记录表是 table-layout:fixed + 百分比列宽，列分窄了**不是换行，是把字直接切掉**
      // （「检测」按钮曾只剩半个「测」、「分享中」裂成半个）。截图上看只像"有点挤"，
      // 所以必须算：内容最右边界 vs 单元格的内容盒右边界。
      const clipped = [];
      const align = [];
      // 字形级对齐：盒子对齐 ≠ 看起来对齐。「检测」「复制链接」是 variant="ghost"
      // 的按钮，平时透明无边框，`.btn-compact` 的 9px 左内边距就是一段**看不见的空白**——
      // 盒子左沿与表头齐（上面那条 align 断言全 0），但眼睛看到的字形整体右偏 ~10px，
      // 用户截图圈的就是这个。所以这里单独量「表头首个字形 vs 该列首个字形」。
      const glyph = [];
      const overflowOf = (cell) => {
        const box = cell.getBoundingClientRect();
        const cellStyle = getComputedStyle(cell);
        const left = box.left + parseFloat(cellStyle.paddingLeft);
        const limit = box.right - parseFloat(cellStyle.paddingRight);
        let rightmost = left;
        const bump = (rect) => { if (rect && rect.width) rightmost = Math.max(rightmost, rect.right); };
        for (const node of cell.querySelectorAll("*")) bump(node.getBoundingClientRect());
        // ⚠️ 纯文本子节点不是元素，querySelectorAll 抓不到 —— 必须用 Range 量，
        // 否则「分享时间」这种只有文字的列会被算成"一点都没超"。
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(text);
          for (const rect of range.getClientRects()) bump(rect);
        }
        return rightmost - limit;
      };
      for (const th of document.querySelectorAll(".record-table thead th")) {
        const over = overflowOf(th);
        if (over > 0.5) clipped.push(`表头「${th.textContent.trim()}」超出 ${Math.round(over)}px`);
      }
      const firstRow = document.querySelector(".record-table tbody tr");
      // td 裁切 + 表头/内容对齐都基于首行，放在同一个 firstRow 块里。
      if (firstRow) {
        Array.from(firstRow.querySelectorAll("td")).forEach((td, index) => {
          const over = overflowOf(td);
          if (over > 0.5) clipped.push(`第 ${index + 1} 列「${(td.textContent || "").trim().slice(0, 10)}」超出 ${Math.round(over)}px`);
        });
        // 列对齐：表头文字的物理左边界 应等于 该列首行 td 内容盒左边界（左对齐列）。
        // 右对齐列（text-align:right）除外。
        const heads = document.querySelectorAll(".record-table thead th");
        const tds = firstRow.querySelectorAll("td");
        const leftBox = (el) => {
          let l = Infinity;
          const bump = (rect) => { if (rect && rect.width) l = Math.min(l, rect.left); };
          for (const node of el.querySelectorAll("*")) bump(node.getBoundingClientRect());
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            if (!text.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(text);
            for (const rect of range.getClientRects()) bump(rect);
          }
          return l === Infinity ? null : l;
        };
        heads.forEach((th, index) => {
          const td = tds[index];
          if (!td) return;
          const hLeft = leftBox(th);
          if (hLeft === null) return;
          const cellStyle = getComputedStyle(td);
          const cLeft = td.getBoundingClientRect().left + parseFloat(cellStyle.paddingLeft);
          align.push({ col: index, label: th.textContent.trim(), delta: Math.round(hLeft - cLeft) });
          // 字形：只取「文字 Range」和「svg 图标盒」，刻意跳过按钮/pill 的背景盒
          // （那正是要忽略的透明内边距）。标题是纯文字，天然就是字形左沿。
          let gl = Infinity;
          const bump = (rect) => { if (rect && rect.width) gl = Math.min(gl, rect.left); };
          for (const icon of td.querySelectorAll("svg")) bump(icon.getBoundingClientRect());
          const textWalker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
          for (let node = textWalker.nextNode(); node; node = textWalker.nextNode()) {
            if (!node.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const rect of range.getClientRects()) bump(rect);
          }
          if (gl === Infinity) return;
          glyph.push({
            col: index,
            label: th.textContent.trim(),
            delta: Math.round(gl - hLeft),
            // 有胶囊的列（网盘/到期/状态）文字本来就在胶囊里内缩 5px —— 那是胶囊的固有
            // 设计，盒左沿与表头是齐的，容差放宽；没胶囊的列（健康/操作）必须真的对齐。
            hasPill: !!td.querySelector(".pill"),
          });
        });
      }
      return {
        overflowX: table.scrollWidth - card.clientWidth,
        tableWidth: table.scrollWidth,
        cardWidth: card.clientWidth,
        timeLines: maxLines,
        detail,
        clipped,
        align,
        glyph,
        actionLabels: actionButtons.map((button) => button.textContent.trim()),
        actionRows: new Set(actionTops).size,
        rowActions,
        lastCellRight: lastCell ? Math.round(lastCell.getBoundingClientRect().right) : null,
        cardRight: Math.round(card.getBoundingClientRect().right),
      };
    });
    if (!metrics) {
      layout.push("我的分享：找不到 .record-table");
    } else {
      console.log(`  表格宽 ${metrics.tableWidth} / 容器宽 ${metrics.cardWidth}（横向溢出 ${metrics.overflowX}px），时间列最多 ${metrics.timeLines} 行`);
      for (const item of metrics.detail) console.log(`    · "${item.text}" → ${item.lines} 行 / ${item.width}px`);
      console.log(`  操作列按钮 [${metrics.actionLabels.join(" / ")}] 占 ${metrics.actionRows} 行`);
      // 底部横着一条能拖的滚动条很违和：表格必须正好落在容器里。
      if (metrics.overflowX > 0) layout.push(`我的分享：表格横向溢出 ${metrics.overflowX}px（会出现横向滚动条）`);
      if (metrics.timeLines > 1) layout.push(`我的分享：时间列换行了（${metrics.timeLines} 行）`);
      if (metrics.actionRows > 1) layout.push(`我的分享：操作列按钮没有并排（占 ${metrics.actionRows} 行）`);
      if (metrics.actionLabels.length < 2) layout.push(`我的分享：操作列少了按钮（只找到 ${metrics.actionLabels.length} 个）`);
      console.log(`  列内容裁切检查：${metrics.clipped.length ? metrics.clipped.join("；") : "每列都放得下"}`);
      if (metrics.clipped.length) layout.push(`我的分享：有列被裁（${metrics.clipped.join("；")}）`);
      // 列对齐护栏：表头必须和该列内容在同一垂直线上（除右对齐列）。
      // 之前操作列被改回右对齐时，表头「操作」会被单独推到列右端、跟按钮错位 128px。
      const misaligned = (metrics.align || []).filter((column) => Math.abs(column.delta) > 1);
      console.log(`  列对齐：${metrics.align.map((column) => `${column.label}=${column.delta}px`).join(" ")}`);
      if (misaligned.length) layout.push(`我的分享：列对齐异常（${misaligned.map((column) => `${column.label} 偏 ${column.delta}px`).join("；")}）`);
      // 字形对齐护栏：上一条只看盒子，测不出幽灵按钮的透明内边距 ——
      // 必须按「实际看到的字形」再卡一道。有胶囊的列放宽到 6px（胶囊内边距是设计），
      // 没胶囊的列（健康/操作）卡 3px。「检测」图标自带矢量留白，0 是做不到的，
      // 3px 是这套图标的实测下限（曾偏 12px）。
      const glyphOff = (metrics.glyph || []).filter((column) => Math.abs(column.delta) > (column.hasPill ? 6 : 3));
      console.log(`  字形对齐：${(metrics.glyph || []).map((column) => `${column.label}=${column.delta >= 0 ? "+" : ""}${column.delta}${column.hasPill ? "(胶囊)" : ""}`).join(" ")}`);
      if (glyphOff.length) layout.push(`我的分享：字形没对齐（${glyphOff.map((column) => `${column.label} 偏 ${column.delta}px`).join("；")}）`);
      for (const row of metrics.rowActions) {
        console.log(`    · 状态"${row.status}" 的可取消按钮：「${row.lastButton}」（${row.cancelEnabled ? "可点" : "不可点"}）`);
      }
      const blocked = metrics.rowActions.filter((row) => row.status === "已过期" && !row.cancelEnabled);
      if (blocked.length) layout.push(`我的分享：${blocked.length} 行已过期分享的取消按钮不可点（官方页面是可取消的）`);
      if (metrics.lastCellRight !== null && metrics.lastCellRight > metrics.cardRight + 1) layout.push("我的分享：最后一列超出容器右边界");
    }

    // 「一键取消失效分享」端到端走一遍：按钮 → confirm → 分组 payload → 行状态 → 按钮回落。
    // 只断言"按钮存在"是不够的：把分享 ID 发给了别的账号、或只取消了一家网盘，
    // 截图上看不出任何异常，所以必须看真正的 IPC 参数（假 bridge 把入参留在 window 上）。
    const bulkBefore = await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll(".view-head-actions button")).find((el) => (el.textContent || "").includes("一键取消失效分享"));
      const rows = Array.from(document.querySelectorAll(".record-table tbody tr")).map((row) => ({
        name: (row.querySelector(".name-text")?.textContent || "").trim(),
        status: (row.querySelector("td:nth-child(7)")?.textContent || "").trim(),
      }));
      return {
        label: button ? button.textContent.trim() : "",
        disabled: button ? button.disabled : true,
        expired: rows.filter((row) => row.status === "已过期").map((row) => row.name),
      };
    });
    if (!bulkBefore.label) {
      layout.push("我的分享：找不到「一键取消失效分享」按钮");
    } else {
      console.log(`  一键取消失效分享：「${bulkBefore.label}」（${bulkBefore.disabled ? "禁用" : "可点"}），失效 ${bulkBefore.expired.length} 条`);
      if (bulkBefore.disabled) layout.push(`我的分享：有 ${bulkBefore.expired.length} 条失效分享时按钮却是禁用的`);
      if (!bulkBefore.label.includes(`（${bulkBefore.expired.length}）`)) layout.push(`我的分享：按钮没报出失效条数（按钮「${bulkBefore.label}」，实际 ${bulkBefore.expired.length} 条）`);
      if (!bulkBefore.disabled) {
        // headless 下不接住 confirm 会被自动取消（返回 false），点了等于没点。
        page.once("dialog", (dialog) => void dialog.accept());
        await page.getByRole("button", { name: /一键取消失效分享/ }).click();
        await page.waitForTimeout(900);
        const bulkAfter = await page.evaluate(() => {
          const button = Array.from(document.querySelectorAll(".view-head-actions button")).find((el) => (el.textContent || "").includes("一键取消失效分享"));
          const rows = Array.from(document.querySelectorAll(".record-table tbody tr")).map((row) => ({
            name: (row.querySelector(".name-text")?.textContent || "").trim(),
            status: (row.querySelector("td:nth-child(7)")?.textContent || "").trim(),
          }));
          return {
            label: button ? button.textContent.trim() : "",
            disabled: button ? button.disabled : false,
            rows,
            // 假 bridge 把收到的分组目标留在 window.__cancelCalls 上
            calls: (window.__cancelCalls || []).flat(),
            notices: Array.from(document.querySelectorAll(".notice-title")).map((el) => (el.textContent || "").trim()),
          };
        });
        const canceled = bulkAfter.rows.filter((row) => row.status === "已取消").map((row) => row.name);
        const providers = bulkAfter.calls.map((call) => call.providerId).sort().join(",") || "(无)";
        console.log(`  取消后：已取消 ${canceled.length} 条（${canceled.join("、")}），按钮「${bulkAfter.label}」，请求 ${bulkAfter.calls.length} 次，目标网盘 [${providers}]`);
        console.log(`  提示：${bulkAfter.notices.join(" | ") || "(无)"}`);
        if (canceled.length !== bulkBefore.expired.length) layout.push(`我的分享：一键取消只标了 ${canceled.length}/${bulkBefore.expired.length} 条`);
        if (bulkAfter.calls.length !== 2) layout.push(`我的分享：一键取消发出 ${bulkAfter.calls.length} 次请求（应为 2 次：阿里、夸克各一个账号一次）`);
        if (providers !== "aliyun,quark") layout.push(`我的分享：一键取消的目标网盘是 [${providers}]，应为 [aliyun,quark]（要覆盖所有已登录网盘）`);
        if (bulkAfter.calls.some((call) => !call.accountId || !call.shareIds?.length)) layout.push("我的分享：一键取消的目标里有空 accountId 或空 shareIds");
        if (!bulkAfter.disabled) layout.push("我的分享：清完失效分享后按钮没有禁用");
        if (!bulkAfter.notices.some((text) => text.includes("已取消"))) layout.push("我的分享：一键取消完成后没有结果提示");
        // 取消"之后"的样子单独留一张图：上面的 04 是点击前，结果状态得有据可查。
        await page.screenshot({ path: path.join(outDir, "04b-我的分享-一键取消后.png") });
        console.log("已截图 04b-我的分享-一键取消后");
      }
    }
  }

  // 「提示与账号状态必须一致」——踩过两次的坑（见 src/sessionHealth.ts 头注释，以及
  // 2026-09-12 用户报的"阿里云盘提示登录失效、右栏却写着已连接"）。让阿里的分享读取报
  // "登录失效"，走一遍**真实链路**，再核对同一屏上的三处口径：点名提示 / 顶栏胶囊 / 右栏当前账号。
  // 最后撤掉故障重刷一次：校验通过后提示必须被收走，不能留在屏幕上自相矛盾。
  if (file === "06-账号池") {
    const readConsistency = () => page.evaluate(() => {
      const notices = Array.from(document.querySelectorAll(".notice")).map((el) => (el.textContent || "").trim());
      const chip = Array.from(document.querySelectorAll(".provider-chip")).find((el) => (el.textContent || "").includes("阿里"));
      const rail = document.querySelector(".rail-account");
      const card = Array.from(document.querySelectorAll(".account-card")).find((el) => (el.textContent || "").includes("阿里云盘"));
      const rows = card ? Array.from(card.querySelectorAll(".account-row")).map((el) => (el.textContent || "").trim()) : [];
      return {
        expiredNotice: notices.find((text) => text.includes("登录状态已失效")) || "",
        chipUnhealthy: Boolean(chip && chip.className.includes("is-unhealthy")),
        railName: (rail?.querySelector("strong")?.textContent || "").trim(),
        railPill: (rail?.querySelector(".pill")?.textContent || "").trim(),
        cardDegraded: Boolean(card && card.className.includes("is-degraded")),
        poolBadRow: rows.some((text) => text.includes("登录已失效")),
        poolConnectedRow: rows.some((text) => text.includes("已连接")),
      };
    });

    // 先切到阿里：顶栏胶囊选中哪家，右栏「当前账号」就是哪家 —— 用户截的正是这一屏。
    await page.locator(".provider-chip").filter({ hasText: "阿里" }).first().click({ timeout: 3000 });
    await page.waitForTimeout(400);
    await page.evaluate(() => { window.__cloudBridgeFaults = { listShares: "aliyun" }; });
    await page.getByRole("button", { name: /^我的分享/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(1600);
    const failed = await readConsistency();
    console.log(`  一致性(失效)：提示「${failed.expiredNotice.slice(0, 40)}」`);
    console.log(`  一致性(失效)：阿里胶囊变黄=${failed.chipUnhealthy} 右栏=${failed.railName}/${failed.railPill}`);
    if (!failed.expiredNotice) layout.push("一致性：阿里分享读取报了登录失效，界面上却没有点名提示");
    else if (!failed.expiredNotice.includes("阿里云盘")) layout.push(`一致性：失效提示没有点名到网盘（「${failed.expiredNotice.slice(0, 40)}」）`);
    if (failed.expiredNotice && !failed.chipUnhealthy) layout.push("一致性：提示说登录失效，顶栏胶囊却没有变黄");
    if (failed.expiredNotice && failed.railName.includes("阿里") && failed.railPill === "已连接") {
      layout.push("一致性：提示说阿里云盘登录失效，同一屏右栏却写着「已连接」");
    }
    await page.screenshot({ path: path.join(outDir, "06b-失效一致性-我的分享.png") });
    console.log("已截图 06b-失效一致性-我的分享");

    // 同一份状态在账号池里也必须是一致的（卡片降级 + 失效行排最前）。
    await page.getByRole("button", { name: /^账号池/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(600);
    const pool = await readConsistency();
    console.log(`  一致性(失效)：账号池阿里卡片降级=${pool.cardDegraded} 失效行=${pool.poolBadRow} 仍显示已连接=${pool.poolConnectedRow}`);
    if (failed.expiredNotice && !pool.cardDegraded) layout.push("一致性：提示说登录失效，账号池卡片却没有降级");
    if (failed.expiredNotice && !pool.poolBadRow) layout.push("一致性：提示说登录失效，账号行却不是失效态");
    if (failed.expiredNotice && pool.poolConnectedRow) layout.push("一致性：提示说登录失效，同一张卡片上却仍显示「已连接」");

    // 第二阶段：账号_validate 通过、但**分享读取仍然失败**（用的是修复后那条"官方分享页没进入
    // 登录态"的文案 —— 它不是登录失效）。这正是旧实现会留下矛盾提示的场景：自愈路径把账号拉回
    // connected，屏幕上那句"登录状态已失效"却没人收走。
    await page.evaluate(() => { window.__cloudBridgeFaults = { listShares: "aliyun", error: "阿里云盘官方分享页没有进入登录态，这次没有读到分享记录" }; });
    await page.getByRole("button", { name: /^我的分享/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(1600);
    await page.getByRole("button", { name: /^账号池/ }).first().click({ timeout: 3000 });
    await page.waitForTimeout(600);
    const healed = await readConsistency();
    const pageShareNotice = await page.evaluate(() => Array.from(document.querySelectorAll(".notice")).map((el) => (el.textContent || "").trim()).find((text) => text.includes("官方分享页")) || "");
    console.log(`  一致性(自愈后)：残留登录失效提示=${healed.expiredNotice ? "有 ❌" : "无 ✅"} 卡片降级=${healed.cardDegraded} 胶囊变黄=${healed.chipUnhealthy} 右栏=${healed.railPill}`);
    console.log(`  一致性(自愈后)：分享页提示「${pageShareNotice.slice(0, 34)}」`);
    if (healed.expiredNotice) layout.push("一致性：账号重新验证通过后，旧的「登录状态已失效」提示还留在屏幕上");
    if (healed.cardDegraded || healed.chipUnhealthy) layout.push("一致性：账号验证通过后账号池/顶栏还是失效态");
    if (healed.railPill && healed.railPill !== "已连接") layout.push(`一致性：账号验证通过后右栏显示「${healed.railPill}」`);
    // 分享页这次只是"没读到记录"，不能升级成整个账号失效 —— 提示必须是那条可照做的说明。
    if (!pageShareNotice) layout.push("一致性：分享页读不到记录时没有任何提示");
    else if (!pageShareNotice.includes("官方分享页")) layout.push(`一致性：分享页失败没有走"官方分享页没进入登录态"这条诊断（「${pageShareNotice.slice(0, 40)}」）`);
    await page.screenshot({ path: path.join(outDir, "06c-失效恢复后.png") });
    console.log("已截图 06c-失效恢复后");
  }

  /**
   * 闲管家登录面板 —— "登录窗口打不开"那个 bug 的回归护栏。
   *
   * 登录窗口本质是一张**无头页面**，没有屏幕能显示它，所以"打开窗口"必须是
   * "把画面推进面板"。这里断言三件事，每一件都对应一种实际的坏法：
   *   1. 点「登录闲管家」后面板真的出现（推流链路没断）；
   *   2. 二维码按自然像素放大且 `image-rendering: pixelated`（否则放大会糊到扫不出来）；
   *   3. 点窗口画面的坐标被**换算回视口像素**再发出去（画面被 CSS 缩小时，
   *      直接发鼠标坐标会整体点偏 —— 光看截图看不出来，只能算）。
   */
  if (file === "11-闲管家同步") {
    const opened = await page.getByRole("button", { name: /^登录闲管家$/ }).first()
      .click({ timeout: 3000 }).then(() => true).catch(() => false);
    if (!opened) layout.push("闲管家：点不到「登录闲管家」按钮");
    await page.waitForTimeout(700);
    await page.screenshot({ path: path.join(outDir, "11b-闲管家登录面板.png") });
    console.log("已截图 11b-闲管家登录面板");

    const panel = await page.evaluate(() => {
      const root = document.querySelector(".xgj-login");
      if (!root) return null;
      const qr = root.querySelector(".xgj-login-qr");
      const pageImg = root.querySelector(".xgj-login-page");
      const rootBox = root.getBoundingClientRect();
      const box = (el) => el ? el.getBoundingClientRect() : null;
      const qrBox = box(qr);
      const pageBox = box(pageImg);
      return {
        text: (root.textContent || "").replace(/\s+/g, " ").slice(0, 48),
        qr: qr && qrBox ? {
          width: Math.round(qrBox.width), natural: qr.naturalWidth + "x" + qr.naturalHeight,
          rendering: getComputedStyle(qr).imageRendering,
        } : null,
        page: pageImg && pageBox ? {
          width: Math.round(pageBox.width), ratio: Math.round((pageBox.width / pageBox.height) * 100) / 100,
          natural: pageImg.naturalWidth + "x" + pageImg.naturalHeight,
          overflowRight: Math.round(pageBox.right - rootBox.right),
        } : null,
      };
    });

    if (!panel) {
      layout.push("闲管家：点了「登录闲管家」却没有出现登录面板（无头窗口没有画面推过来）");
    } else {
      console.log(`  面板「${panel.text}…」二维码 ${panel.qr ? `${panel.qr.width}px/${panel.qr.natural}/${panel.qr.rendering}` : "缺失"}，窗口画面 ${panel.page ? `${panel.page.width}px 比例 ${panel.page.ratio}（原图 ${panel.page.natural}）` : "缺失"}`);
      if (!panel.qr) layout.push("闲管家：面板里没有二维码 —— 用户没有可扫的东西");
      else {
        // 200px 的二维码缩到 100px 以内，手机就很难扫上；这里卡住"必须放大显示"。
        if (panel.qr.width < 180) layout.push(`闲管家：二维码只显示了 ${panel.qr.width}px，太小不好扫`);
        if (panel.qr.natural !== "200x200") layout.push(`闲管家：二维码不是自然像素（${panel.qr.natural}）—— 截图裁剪版扫不上`);
        if (panel.qr.rendering !== "pixelated") layout.push(`闲管家：二维码放大时没有保持硬边（image-rendering: ${panel.qr.rendering}）`);
      }
      if (!panel.page) layout.push("闲管家：面板里没有登录窗口画面 —— 用户看不到窗口里发生了什么");
      else {
        // 1280×720 的画面必须等比摆放，不能被压扁。
        if (Math.abs(panel.page.ratio - 1280 / 720) > 0.05) layout.push(`闲管家：窗口画面被压扁（宽高比 ${panel.page.ratio}，应为 1.78）`);
        if (panel.page.overflowRight > 1) layout.push("闲管家：窗口画面超出面板右边界");
      }
    }

    const pageBox = await page.locator(".xgj-login-page").boundingBox().catch(() => null);
    if (!pageBox) {
      layout.push("闲管家：点不到登录窗口画面");
    } else {
      await page.mouse.click(pageBox.x + pageBox.width * 0.25, pageBox.y + pageBox.height * 0.5);
      await page.waitForTimeout(300);
      const sent = await page.evaluate(() => (window.__xgjInputs || [])[0] || null);
      const expectX = Math.round(1280 * 0.25);
      const expectY = Math.round(720 * 0.5);
      console.log(`  远程点击 → 发出 ${sent ? `${sent.type} ${sent.x},${sent.y}` : "(无)"}，应为 click ${expectX},${expectY}`);
      if (!sent || sent.type !== "click") layout.push("闲管家：点窗口画面没有把点击发给主进程，面板是只读的");
      else if (Math.abs(sent.x - expectX) > 3 || Math.abs(sent.y - expectY) > 3) {
        layout.push(`闲管家：点击坐标没有换算回视口像素（发出 ${sent.x},${sent.y}，应为 ${expectX},${expectY}）`);
      }
    }

    /**
     * 「销售中商品」那一栏 —— 2026-09-14 新增栏的回归护栏。
     *
     * 光看截图只能确认"画出来了"，确认不了三件最容易坏的事：
     *   1. 没设置发货的行**排在最前面**（这一栏的意义就是把它顶上来，排错就白加了）；
     *   2. 没设置发货的行标的是「未设置发货」，而不是跟着显示成"已设置"；
     *   3. 勾选 → 写入附言模板 这条链路真的通（未设置的行有勾选框、已设置的行没有）。
     */
    await page.evaluate(() => {
      for (const notify of (window.__xgjStatusSinks || [])) {
        notify({ state: "ready", message: "已连接闲管家（验收替身）" });
      }
    });
    await page.waitForTimeout(300);
    const read = await page.getByRole("button", { name: /^读取发货设置$/ }).first()
      .click({ timeout: 3000 }).then(() => true).catch(() => false);
    if (!read) {
      layout.push("闲管家：登录成功后点不到「读取发货设置」按钮");
    } else {
      await page.waitForTimeout(600);
      // 新栏在首屏折叠线以下，不滚过去截图就只有页面顶部 —— 看图的人根本看不到它。
      await page.evaluate(() => {
        (document.querySelector(".panel.xgj-onsale") || { scrollIntoView() {} }).scrollIntoView({ block: "center" });
      });
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(outDir, "11c-闲管家销售中商品.png") });
      console.log("已截图 11c-闲管家销售中商品");

      const onsale = await page.evaluate(() => {
        const panel = document.querySelector(".panel.xgj-onsale");
        if (!panel) return null;
        const rows = Array.from(panel.querySelectorAll(".xgj-onsale-item"));
        const cols = Array.from((document.querySelector(".xgj-columns") || {}).children || []).map((el) => {
          const box = el.getBoundingClientRect();
          return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width) };
        });
        const copyBar = panel.querySelector(".xgj-onsale-copy");
        return {
          head: ((panel.querySelector(".panel-head span") || {}).textContent || "").replace(/\s+/g, " ").trim(),
          rows: rows.map((row) => ({
            unset: row.classList.contains("is-unset"),
            pill: ((row.querySelector(".pill") || {}).textContent || "").trim(),
            checkboxes: row.querySelectorAll("input[type=checkbox]").length,
          })),
          hasCopyBar: Boolean(copyBar),
          copyBarText: ((copyBar || {}).textContent || "").replace(/\s+/g, " ").trim(),
          // 工具条里绝不该再有"模板商品"下拉（2026-09-15 按用户要求去掉了）。
          hasSourceSelect: Boolean(copyBar && copyBar.querySelector("select")),
          // 也绝不该再有按钮：写入入口只留页面底部那一个。这里挂个按钮的话，用户会勾完
          // 去点底部那个（因为左栏没勾选而变灰）的大按钮，从而以为工具不给他写。
          hasCopyButton: Boolean(copyBar && copyBar.querySelector("button")),
          cols,
        };
      });

      if (!onsale) {
        layout.push("闲管家：读取后没有「销售中商品」那栏（新加的栏没渲染出来）");
      } else {
        console.log(`  销售中：${onsale.rows.length} 行，说明「${onsale.head}」`);
        if (onsale.rows.length !== 4) layout.push(`闲管家：「销售中商品」应有 4 行，实际 ${onsale.rows.length}`);
        const unsetRows = onsale.rows.filter((row) => row.unset);
        if (unsetRows.length !== 2) layout.push(`闲管家：未设置发货的应有 2 行，实际 ${unsetRows.length}`);
        if (onsale.rows[0] && !onsale.rows[0].unset) layout.push("闲管家：没设置发货的没有排在最前面（这一栏的意义就是把它顶上来）");
        if (unsetRows.some((row) => row.pill !== "未设置发货")) {
          layout.push(`闲管家：未设置发货的行没标对（${unsetRows.map((row) => `「${row.pill}」`).join("、")}）`);
        }
        if (!onsale.rows.some((row) => row.pill === "已设置-买家付款后发货")) {
          layout.push("闲管家：已设置发货的行没标出「已设置-买家付款后发货」");
        }
        if (!onsale.rows.some((row) => row.pill === "已设置其它发货方式")) {
          layout.push("闲管家：配了别的发货方式的行没标出来（会被误认为可同步）");
        }
        // 2026-09-15 起这一栏可勾选（勾上→把上方发货附言模板写进闲管家）：未设置的行
        // 必须有勾选框，已设置的行不能有（它们归左栏管，重复勾选会让同一次设置配两遍）。
        if (unsetRows.some((row) => row.checkboxes !== 1)) {
          layout.push("闲管家：未设置发货的行没有勾选框 —— 写入发货附言模板的入口丢了");
        }
        if (onsale.rows.filter((row) => !row.unset).some((row) => row.checkboxes)) {
          layout.push("闲管家：已设置发货的行也出现了勾选框 —— 会和左栏的勾选重复");
        }
        if (!onsale.hasCopyBar) {
          layout.push("闲管家：没有「销售中商品」的说明条（勾选后会发生什么、去点哪个按钮）");
        } else if (!/写入闲管家/.test(onsale.copyBarText)) {
          layout.push(`闲管家：说明条没把用户指到「写入闲管家」（「${onsale.copyBarText.slice(0, 50)}」）`);
        }
        // 模板商品下拉已经删掉了（2026-09-15 用户要求按"我现在的设置"来，不再挑商品）：
        // 它一旦回来，用户就又要先想"选哪个商品当模板"，正是这次要去掉的那一步。
        if (onsale.hasSourceSelect) {
          layout.push("闲管家：销售中栏又出现了「模板商品」下拉 —— 现在是按当前已配置的设置自动当来源");
        }
        // 写入入口只能有一个（页面底部）。这一栏再挂一个按钮，"勾了商品却没地方写"的
        // 那次事故就会原样回来：用户会去点底部那个因为左栏没勾选而变灰的大按钮。
        if (onsale.hasCopyButton) {
          layout.push("闲管家：销售中栏里又出现了第二个写入按钮 —— 写入入口必须只有底部那一个");
        }
        // 1512px 视口下两栏必须真的左右并排，且第二栏还看得清；塌成一栏或挤成细条都算坏。
        if (onsale.cols.length !== 2) layout.push(`闲管家：商品两栏没有并排渲染（列数 ${onsale.cols.length}）`);
        else {
          const [left, right] = onsale.cols;
          if (right.x < left.x + left.width - 2) layout.push("闲管家：两栏没有左右并排（第二栏掉到第一栏下面了）");
          if (right.width < 300) layout.push(`闲管家：「销售中商品」栏只有 ${right.width}px，商品标题会被截没`);
          if (Math.abs(left.y - right.y) > 1) {
            layout.push(`闲管家：两栏顶没对齐（左 ${left.y}px / 右 ${right.y}px，差 ${Math.abs(left.y - right.y)}px）`);
          }
        }

        // 勾选 → 写入 的链路。**这次要盯死的回归**：勾了「销售中商品」里的商品之后，
        // 页面底部那唯一的「写入闲管家」必须变成可点的，并且把这一条算进它的计数 ——
        // 2026-09-15 用户勾了商品、底部按钮却是灰的、旁边还写着"还没有勾选要同步的商品"，
        // 他的结论就是"为什么不给我写入"。
        //
        // 先把模板改成不含占位符的一段（模拟用户已经写好的模板），免得验收里的分享记录
        // 凑不齐 {baidu}/{quark}/{caiyun} 三家的链接。
        const ACCEPT_TEMPLATE = "百度云：https://pan.baidu.com/s/1AbCdEfGhIj 提取码: 7k3p\n\n好用的话麻烦给个好评，谢谢~^.^";
        await page.locator(".xgj-textarea").first().fill(ACCEPT_TEMPLATE);
        await page.waitForTimeout(200);

        const runButton = page.locator(".xgj-run button").first();
        const readRun = () => runButton.evaluate((el) => ({
          disabled: el.disabled,
          label: (el.textContent || "").replace(/\s+/g, " ").trim(),
        }));
        const idle = await readRun();
        if (!idle.disabled) {
          layout.push("闲管家：一个都没勾选时「写入闲管家」却是可点的 —— 会写出一堆不该动的东西");
        }
        // 只勾右栏（左栏一个都不勾）：这正是用户当时的操作。
        await page.locator(".xgj-onsale-item.is-unset input[type=checkbox]").first().check();
        await page.waitForTimeout(250);
        const picked = await readRun();
        if (picked.disabled) {
          layout.push(`闲管家：勾了「未设置发货」的商品，底部「写入闲管家」还是灰的（按钮「${picked.label}」）`
            + " —— 用户会以为工具不给他写");
        }
        if (!/（1）/.test(picked.label)) {
          layout.push(`闲管家：底部按钮没把销售中栏的勾选算进去（按钮写着「${picked.label}」，应为「写入闲管家（1）」）`);
        }
        const runTitle = await page.locator(".xgj-run-title").first().textContent().catch(() => "");
        if (/还没有勾选/.test(runTitle || "")) {
          layout.push(`闲管家：勾了销售中的商品，底下却说「${(runTitle || "").trim()}」—— 左右两栏的勾选必须一起算`);
        }
        // 把"勾了销售中商品、底部按钮亮起"这个状态留一张图：这是这次修的那件事，
        // 光看 11c（还没勾选）看不出它有没有好。截图前先做两件事：
        //   1. 收掉提示栈 —— 它浮在右下角、正好压住写入按钮（本轮之前一直如此）；
        //   2. 把底部那条滚进视野 —— 不然图里只有商品列表，最关键的按钮在折叠线下面。
        await page.evaluate(() => {
          for (const el of document.querySelectorAll(".notice-stack .notice-close")) el.click();
        });
        await page.waitForTimeout(150);
        await page.locator(".xgj-run").scrollIntoViewIfNeeded();
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(outDir, "11d-闲管家勾选后可写.png") });
        console.log("已截图 11d-闲管家勾选后可写");

        // 点下去之前先记下提示栈里已有的文案：栈里会积着 warn/error 类**不会自动消失**的
        // 旧提示（比如各网盘登录态的提醒），拿"最后一条"当真会读到它们。
        const noticeTexts = () => page.evaluate(() => Array.from(
          document.querySelectorAll(".notice-stack .notice"),
        ).map((el) => (el.textContent || "").replace(/\s+/g, " ").trim()));
        const noticesBefore = await noticeTexts();

        if (await runButton.click({ timeout: 3000 }).then(() => true).catch(() => false)) {
          await page.waitForTimeout(800);
          const calls = await page.evaluate(() => window.__xgjCopyCalls || []);
          if (!calls.length) {
            layout.push("闲管家：点了「写入闲管家」但桥接层没收到补配发货设置的调用");
          } else {
            const call = calls[calls.length - 1];
            if (JSON.stringify(call.productIds) !== JSON.stringify([190926651571285])) {
              layout.push(`闲管家：写入的目标传错了（${JSON.stringify(call.productIds)}，应为 [190926651571285]）`);
            }
            if (typeof call.postscript !== "string" || !call.postscript.includes("1AbCdEfGhIj")) {
              layout.push(`闲管家：写进闲管家的附言不是模板那份（收到 ${JSON.stringify(String(call.postscript).slice(0, 60))}）`);
            }
            if (/\{[A-Za-z0-9_]+\}/.test(String(call.postscript || ""))) {
              layout.push("闲管家：写出去的附言里还留着 {占位符} —— 那是会被买家看到的故障");
            }
            // 左栏一个都没勾，就不该往 postscript/save 发空请求。
            const applyCalls = await page.evaluate(() => window.__xgjApplyCalls || []);
            if (applyCalls.some((items) => !items.length)) {
              layout.push("闲管家：左栏没勾选却发了一次空的附言写入请求");
            }
            // 成功提示必须说清"设置配好了 + 附言也写进去了"，只报一半会让用户以为漏了一步。
            const fresh = (await noticeTexts()).filter((text) => !noticesBefore.includes(text));
            if (!fresh.length) {
              layout.push("闲管家：写入完成了但界面没给任何新提示 —— 用户会不知道点没点上");
            } else if (!fresh.some((text) => /附言/.test(text))) {
              layout.push(`闲管家：写入后的提示没提附言（「${fresh.join(" | ").slice(0, 80)}」）`);
            }
          }
        } else {
          layout.push("闲管家：勾选后点不到底部的「写入闲管家」按钮");
        }
      }
    }
  }

  // 容量条（侧栏「所有云盘合计」+ 右栏「本盘容量」）：
  // 假数据里 百度 428/2048 GB、阿里 96/1024 GB、夸克 310/6144 GB（移动云盘账号是失效态，不参与）。
  // 断言方式偏"关系"而不是死比字符串：容量条必须真的画出来（高度、填充宽度），
  // 数字必须等于三个账号之和，且**不能**出现 0 B 或 "—" —— 那正是旧版被迫下线的样子。
  if (file === "01-文件管理") {
    const measured = await page.evaluate(() => {
      const read = (selector) => {
        const box = document.querySelector(selector);
        if (!box) return null;
        const track = box.querySelector(".progress");
        const fill = box.querySelector(".progress i");
        return {
          label: (box.querySelector(".storage-label")?.textContent || "").trim(),
          value: (box.querySelector(".storage-value")?.textContent || "").trim(),
          foot: (box.querySelector(".storage-foot")?.textContent || "").trim(),
          note: (box.querySelector(".storage-note")?.textContent || "").trim(),
          height: Math.round(box.getBoundingClientRect().height),
          trackWidth: track ? Math.round(track.getBoundingClientRect().width) : 0,
          fillWidth: fill ? Math.round(fill.getBoundingClientRect().width) : 0,
          right: Math.round(box.getBoundingClientRect().right),
          parentRight: Math.round((box.parentElement?.getBoundingClientRect().right ?? 0)),
          title: box.getAttribute("title") || "",
          isError: box.classList.contains("is-error"),
        };
      };
      return { sidebar: read(".sidebar-storage .storage"), rail: read(".rail-account .storage") };
    });
    for (const [name, box] of [["侧栏合计", measured.sidebar], ["右栏本盘", measured.rail]]) {
      if (!box) { layout.push(`容量条：${name}没有渲染出来`); continue; }
      console.log(`  ${name}「${box.label}」${box.value}（${box.foot}）条高 ${box.height}px，填充 ${box.fillWidth}/${box.trackWidth}px`);
      if (box.height < 30) layout.push(`容量条：${name}被压成 ${box.height}px，实际看不见`);
      if (box.trackWidth < 60 || box.fillWidth <= 0) layout.push(`容量条：${name}的进度条没有真正画出填充（${box.fillWidth}/${box.trackWidth}px）`);
      if (box.fillWidth >= box.trackWidth) layout.push(`容量条：${name}的填充占满整条，与已用比例不符`);
      if (box.value.includes("—") || box.value.startsWith("0 B")) layout.push(`容量条：${name}显示成「${box.value}」，说明读数链路没通`);
      if (box.isError) layout.push(`容量条：${name}在能读到容量时却是错误态`);
      if (box.right > box.parentRight + 1) layout.push(`容量条：${name}超出容器右边界`);
    }
    // 428 + 96 + 310 = 834 GB，2048 + 1024 + 6144 = 9216 GB（= 9.0 TB），已用 9%
    if (measured.sidebar && !measured.sidebar.value.includes("834 GB")) layout.push(`容量条：侧栏合计不是三个账号之和（显示「${measured.sidebar.value}」，应为 834 GB / 9.0 TB）`);
    if (measured.sidebar && !measured.sidebar.foot.includes("已用 9%")) layout.push(`容量条：侧栏合计的百分比不对（显示「${measured.sidebar.foot}」，应为 已用 9%）`);
    if (measured.rail && !measured.rail.value.includes("428 GB")) layout.push(`容量条：右栏本盘显示的是「${measured.rail.value}」，与当前账号（百度 428 GB）不符`);

    // 会员标志：当前账号是百度（假数据 kind:vip）→ 卡片上要出现「会员」。
    // ⚠️ 能读到等级时，"等级未读到 / 等级读取失败 / 普通用户"这三种文案**都是错的**，
    // 所以这里不只断言"有东西"，而是断言文案与样式类都对得上。
    const badge = await page.evaluate(() => {
      const node = document.querySelector(".rail-account .membership");
      if (!node) return null;
      return {
        text: (node.textContent || "").trim(),
        className: node.className,
        title: node.getAttribute("title") || "",
        width: Math.round(node.getBoundingClientRect().width),
      };
    });
    if (!badge) layout.push("会员标志：当前账号卡上没有渲染出来");
    else {
      console.log(`  会员标志「${badge.text}」宽 ${badge.width}px（${badge.className}）title=${badge.title || "(无)"}`);
      if (badge.text !== "会员") layout.push(`会员标志：显示成「${badge.text}」，与假数据（百度 / 会员）不符`);
      if (!badge.className.includes("is-vip")) layout.push(`会员标志：付费等级没有走金色样式（class=${badge.className}）`);
      if (badge.width <= 0) layout.push("会员标志：宽度为 0，实际看不见");
      if (!badge.title.includes("接口枚举：1")) layout.push(`会员标志：悬停说明没带出原始枚举（title=${badge.title}）`);
    }
  }
}

// 容量读不到时的样子：夸克那家失败，侧栏必须**照实少算并说明**，而不是显示 0 B 或整块变错误态。
{
  const failPage = await context.newPage();
  failPage.on("console", (message) => { if (message.type() === "error") problems.push("console(fail-case): " + message.text()); });
  failPage.on("pageerror", (error) => problems.push("pageerror(fail-case): " + error.message));
  await failPage.addInitScript(fakeBridge, { state, accounts, filesByProvider: onMountFiles, shareRecords, storageFailIds: ["acc-quark"], xgjQr, xgjPage });
  await failPage.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load" });
  await failPage.waitForTimeout(1200);
  const failCase = await failPage.evaluate(() => {
    const box = document.querySelector(".sidebar-storage .storage");
    return box ? {
      value: (box.querySelector(".storage-value")?.textContent || "").trim(),
      foot: (box.querySelector(".storage-foot")?.textContent || "").trim(),
      note: (box.querySelector(".storage-note")?.textContent || "").trim(),
      title: box.getAttribute("title") || "",
      isError: box.classList.contains("is-error"),
    } : null;
  });
  await failPage.screenshot({ path: path.join(outDir, "07-容量读取失败.png") });
  console.log("已截图 07-容量读取失败");
  if (!failCase) {
    layout.push("容量失败态：侧栏容量条没渲染");
  } else {
    console.log(`  「${failCase.value}」${failCase.foot} / 备注：${failCase.note}`);
    console.log(`  悬停说明：${failCase.title}`);
    // 428 + 96 = 524 GB，2048 + 1024 = 3072 GB
    if (!failCase.value.includes("524 GB")) layout.push(`容量失败态：合计没有按"读到的部分"累加（显示「${failCase.value}」）`);
    if (!failCase.note.includes("1 个账号")) layout.push(`容量失败态：没有说明有账号没读到（备注「${failCase.note}」）`);
    if (!failCase.title.includes("夸克")) layout.push(`容量失败态：悬停说明没点名是哪家失败（「${failCase.title}」）`);
    if (failCase.isError) layout.push("容量失败态：还有账号能读到容量时不该整块变成错误态");
    if (failCase.value.includes("0 B")) layout.push("容量失败态：把读不到的账号当成 0 B 加进去了");
  }
  await failPage.close();
}

// 没有会员接口的网盘（移动云盘）：卡片上必须**如实说"不可查"**。
// 显示成"普通用户"是替厂家下结论，显示成"等级未读到"会让人以为多刷几次就有了 —— 两种都是错的。
{
  const yunOnly = accounts.map((account) => account.id === "acc-yun139" ? { ...account, status: "connected" } : account);
  const yunState = { ...state, accounts: yunOnly, files: [] };
  const yunPage = await context.newPage();
  yunPage.on("console", (message) => { if (message.type() === "error") problems.push("console(yun139): " + message.text()); });
  yunPage.on("pageerror", (error) => problems.push("pageerror(yun139): " + error.message));
  await yunPage.addInitScript(fakeBridge, { state: yunState, accounts: yunOnly, filesByProvider: {}, shareRecords: [], storageFailIds: [] });
  await yunPage.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load" });
  await yunPage.waitForTimeout(1200);
  // ⚠️ 顶栏默认选中"百度"，`providerId` 不会因为账号池里只有移动云就自己切过去 ——
  // 必须真的点一下那颗网盘 chip，否则右栏压根不渲染（第一版就是这么假通过的）。
  await yunPage.locator(".provider-chip").filter({ hasText: "移动云" }).first().click({ timeout: 3000 });
  await yunPage.waitForTimeout(600);
  const yunBadge = await yunPage.evaluate(() => {
    const node = document.querySelector(".rail-account .membership");
    return node ? { text: (node.textContent || "").trim(), className: node.className, title: node.getAttribute("title") || "" } : null;
  });
  await yunPage.screenshot({ path: path.join(outDir, "08-会员信息不可查.png") });
  console.log("已截图 08-会员信息不可查");
  if (!yunBadge) layout.push("会员标志：移动云盘账号卡上没有渲染说明");
  else {
    console.log(`  会员标志「${yunBadge.text}」(${yunBadge.className})`);
    if (yunBadge.text !== "会员信息不可查") layout.push(`会员标志：移动云盘显示成「${yunBadge.text}」，应如实说"不可查"`);
    if (!yunBadge.className.includes("is-muted")) layout.push(`会员标志：不可查状态没有走中性样式（class=${yunBadge.className}）`);
    if (!yunBadge.title.includes("没有查询会员等级")) layout.push("会员标志：不可查状态缺少原因说明（悬停）");
  }
  await yunPage.close();
}

// 中国移动云盘的登录入口是「粘贴授权凭据」——扫码 / 短信两条路已从代码里删除（原因见 README）。
// 真的打开一次登录弹窗：断言渲染的是凭据粘贴区，且**没有任何**二维码 / 短信残留。
// 「删了源码、界面还留着旧入口」这种半成品只看截图看不出来，所以这里逐项断言。
{
  const emptyState = { ...state, accounts: [], files: [] };
  const credPage = await context.newPage();
  credPage.on("console", (message) => { if (message.type() === "error") problems.push("console(yun139-login): " + message.text()); });
  credPage.on("pageerror", (error) => problems.push("pageerror(yun139-login): " + error.message));
  await credPage.addInitScript(fakeBridge, { state: emptyState, accounts: [], filesByProvider: {}, shareRecords: [], storageFailIds: [] });
  await credPage.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "load" });
  await credPage.waitForTimeout(1000);
  // 顶栏默认选中"百度"，先切到移动云，连接面板才会只渲染它那张卡。
  await credPage.locator(".provider-chip").filter({ hasText: "移动云" }).first().click({ timeout: 3000 });
  await credPage.waitForTimeout(400);
  await credPage.locator(".connect-card").first().click({ timeout: 3000 });
  await credPage.waitForTimeout(600);
  const cred = await credPage.evaluate(() => {
    const box = document.querySelector(".login-credential");
    const input = document.querySelector(".login-credential-input");
    const text = box ? (box.textContent || "") : "";
    return {
      hasBox: Boolean(box),
      hasInput: Boolean(input),
      inputWidth: input ? Math.round(input.getBoundingClientRect().width) : 0,
      mentionsAuthorization: text.includes("authorization"),
      legacySms: document.querySelectorAll(".login-sms, .login-sms-row, .login-sms-input").length,
      qrBlock: document.querySelectorAll(".login-qr").length,
      footer: Array.from(document.querySelectorAll(".modal-actions button")).map((b) => (b.textContent || "").trim()),
      pickerLabel: (() => {
        const active = document.querySelector(".login-option.is-active small");
        return active ? (active.textContent || "").trim() : "";
      })(),
    };
  });
  await credPage.screenshot({ path: path.join(outDir, "09-移动云盘-粘贴凭据.png") });
  console.log(`已截图 09-移动云盘-粘贴凭据（输入框 ${cred.inputWidth}px，选项标签「${cred.pickerLabel}」，按钮 ${cred.footer.join(" / ") || "无"}）`);
  if (!cred.hasBox) layout.push("移动云盘登录：没有渲染凭据粘贴区（.login-credential）");
  if (!cred.hasInput) layout.push("移动云盘登录：凭据区里没有输入框（.login-credential-input）");
  if (cred.inputWidth < 300) layout.push(`移动云盘登录：凭据输入框太窄（${cred.inputWidth}px），长 base64 粘进去看不见`);
  if (!cred.mentionsAuthorization) layout.push("移动云盘登录：指引里没提到 authorization，用户不知道该复制哪个 Cookie");
  if (cred.legacySms) layout.push(`移动云盘登录：界面上还留着已删除的短信入口（命中 ${cred.legacySms} 个节点）`);
  if (cred.qrBlock) layout.push("移动云盘登录：弹窗里还留着二维码区块（.login-qr）");
  if (!cred.footer.includes("连接")) layout.push(`移动云盘登录：主按钮不是「连接」（实际：${cred.footer.join(" / ") || "无"}）`);
  if (cred.pickerLabel !== "粘贴授权凭据") layout.push(`网盘选择器：移动云的标签是「${cred.pickerLabel}」，应显示"粘贴授权凭据"`);
  await credPage.close();
}

// ⚠️ **先出结论，再拆舞台**（2026-09-15 踩到）：本机沙箱里 `browser.close()` 会挂住不返回，
// 收尾排在结论前面时汇总行永远打不出来 —— 跑完看起来像"过了"，其实 verdict 被吞了，
// 排版有没有问题根本没人知道。
console.log("");
// 计数从 shots 数组来：写死"六个页面"的话，加了新屏之后这句话就开始骗人。
console.log(bad.length ? "导航问题：\n  " + bad.join("\n  ") : `${shots.length} 个页面都能正常切换`);
console.log(layout.length ? "排版问题：\n  " + layout.join("\n  ") : "我的分享排版检查通过");
console.log(problems.length ? "运行时问题：\n  " + problems.slice(0, 12).join("\n  ") : "无控制台报错");
const failed = bad.length || problems.length || layout.length ? 1 : 0;
// 截图已经落盘，没必要等浏览器慢慢关：给它 3 秒，超时就硬退。
await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 3000))]).catch(() => undefined);
try { server.close(); } catch { /* 已经关掉了 */ }
process.exit(failed);
