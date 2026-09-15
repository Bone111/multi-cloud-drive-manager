/**
 * CloudBridge server entry — Fastify assembly + REST/WS gateway.
 *
 * This is the Web replacement for `electron/main.ts`: it maps the ~30
 * `ipcMain.handle` calls onto HTTP routes and, for event-y channels, onto
 * WebSocket pushes through `wsHub`. The business logic is untouched — it calls
 * the same `electron/browser.ts` / `electron/xgjSync.ts` / `electron/shareHealth.ts`
 * functions the desktop IPC handlers used, driving them through the Playwright
 * facade in `adapters/pwWindow.ts`.
 *
 * Flask-off for the shared hidden Chromium, static `dist/`, `/healthz`,
 * graceful shutdown, and session/task startup reconciliation all live here.
 */

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { loadConfig } from "./config.js";
import { LocalStore } from "./store.js";
import { SessionService } from "./sessionService.js";
import { WsHub, registerWebsocketRoute } from "./wsHub.js";
import { TaskInterpreter } from "./tasks.js";
import { applyTransferOutcome } from "./transferOutcome.js";
import { ensureBrowser, closeBrowser } from "../adapters/pwWindow.js";

import {
  cancelProviderShare,
  cancelProviderShares,
  captureProviderSession,
  connectBrowser,
  createProviderShare,
  debugDumpLoginWindowCookies,
  expandUploadPaths,
  getActiveSessionPayload,
  importYun139Credential,
  listProviderFiles,
  listProviderShares,
  mutateProviderFile,
  openProviderLogin,
  providerAccountInfo,
  transferProviderFile,
  transferProviderFileToTargets,
  uploadLocalPathsToProvider,
  validateProviderSession,
  type LoginStatus,
} from "../electron/browser.js";
import {
  xgjApplyPostscript,
  xgjCopyConsignSetting,
  xgjLoginFrame,
  xgjLoginInput,
  xgjLogout,
  xgjOpenLogin,
  xgjReadConfig,
  xgjReadConsigns,
  xgjSaveConfig,
  xgjStatus,
  onXgjStatusChange,
} from "../electron/xgjSync.js";
import { checkShareHealthBatch, type HealthCheckRequest } from "../electron/shareHealth.js";
import type { AppState, ProviderId, ShareCancelTarget, ShareHealthCheckTarget, Task } from "../electron/types.js";

interface AppContext {
  store: LocalStore;
  service: SessionService;
  hub: WsHub;
  tasks: TaskInterpreter;
}

async function buildServer(): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const config = loadConfig();
  const store = new LocalStore(config.dataDir, config.sessionKey);
  const service = new SessionService(store);
  service.boot();

  const hub = new WsHub();
  const tasks = new TaskInterpreter(service, hub);

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || "info" } });

  await app.register(fastifyWebsocket);
  await app.register(fastifyMultipart, { limits: { fileSize: 256 * 1024 * 1024, files: 8000 } });

  const distDir = resolve(process.env.DIST_DIR || "dist");
  if (existsSync(distDir)) {
    await app.register(fastifyStatic, { root: distDir, prefix: "/" });
  } else {
    app.get("/", async () => ({ ok: true, message: "dist/ 未构建，仅提供 API" }));
  }

  registerWebsocketRoute(app, hub);
  routeApi(app, { store, service, hub, tasks });

  app.get("/healthz", async () => {
    return { ok: true, status: "ok", ws: hub.isConnected() };
  });

  return { app, ctx: { store, service, hub, tasks } };
}

/* ============================================================ error helper */

type ErrorBody = { ok: false; error: { code: string; message: string } };

function fail(reply: FastifyReply, status: number, code: string, message: string): void {
  void reply.status(status).send({ ok: false, error: { code, message } } satisfies ErrorBody);
}

function authCode(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (/请先登录|尚未登录|请登录|未登录|需要登录|会话缺失|会话不存在|重新登录|登录已失效|登录已过期|令牌不存在|会话数据无效|unauthori[sz]ed|accesstokeninvalid/i.test(msg)) return "SESSION_MISSING";
  return "PROVIDER_ERR";
}

/* ================================================================== routes */

function routeApi(app: FastifyInstance, ctx: AppContext): void {
  const { service, store, hub } = ctx;

  const isAuthError = (e: unknown) => service.isAuthenticationError(e);
  const refresh = (accountId?: string) => {
    if (!accountId) return;
    const payload = getActiveSessionPayload(accountId);
    if (payload) store.saveSession(accountId, payload);
  };

  /**
   * 「我的分享」结果的短 TTL 缓存。
   *
   * 阿里的分享记录**只能**由隐藏窗口里官方页面自己发的那次请求读回，一次冷读要 5~15s
   * （2026-09-14 打点：restore+注入令牌 10.0s、页面内直发被 403、退回 CDP 抓包 3.8s）。
   * 用户在"我的分享"里来回切视图、连点刷新时重复付这个代价没有任何意义 —— TTL 内的
   * 结果直接复用。
   *
   * ⚠️ 任何会改变官方列表的操作（创建分享 / 取消单条 / 批量取消）都必须清掉对应账号的
   * 缓存，否则用户刚清理完的失效分享一刷新又"回来了"。
   * ⚠️ 带 `fresh=1` 的请求强制穿透 —— 界面上的"刷新官方记录"按钮走这条路。
   */
  const shareListCache = new Map<string, { at: number; records: unknown }>();
  const shareListTtlMs = 45_000;
  const shareListKey = (providerId: string, accountId: string) => `${providerId}::${accountId}`;
  const dropShareListCache = (accountId?: string) => {
    if (!accountId) { shareListCache.clear(); return; }
    for (const key of [...shareListCache.keys()]) if (key.endsWith(`::${accountId}`)) shareListCache.delete(key);
  };

  /* ------------------------------------------------------------ state ---- */
  app.get("/api/state", async () => service.getState());

  // 🔬 DEBUG-ONLY：dump 登录窗口全域名 cookie，用于探明 139 会话种子（Os_SSo_Sid/RMKEY）是否存在。
  app.get("/api/debug/dump-login-cookies", async () => debugDumpLoginWindowCookies());

  app.put("/api/state", async (req, reply) => {
    const body = req.body as AppState;
    if (!body || typeof body !== "object" || !Array.isArray(body.accounts) || !Array.isArray(body.tasks)) {
      fail(reply, 400, "BAD_STATE", "本地状态格式无效");
      return;
    }
    return service.setState(body);
  });

  app.post("/api/browser/connect", async (_req, reply) => {
    try {
      await connectBrowser(9222);
      return { ok: true };
    } catch (error) {
      fail(reply, 500, "BROWSER_ERR", error instanceof Error ? error.message : "浏览器连接失败");
    }
  });

  /* ------------------------------------------------------- auth/accounts -- */
  app.post<{ Params: { provider: string } }>("/api/auth/:provider/login", async (req, reply) => {
    const providerId = req.params.provider as ProviderId;
    try {
      const sendStatus = (status: LoginStatus) => hub.push("account:login-status", status);
      const sendQr = (qr: { providerId: ProviderId; image: string }) => hub.push("account:login-qr", qr);
      await openProviderLogin(providerId, async (session) => {
        const account = await service.saveCapturedAccount(providerId, session);
        if (!account) throw new Error(`账号保存失败`);
        hub.push("account:captured", account);
        try {
          const liveFiles = await listProviderFiles(providerId, "root", JSON.stringify(session), account.id);
          const state = service.getState();
          state.files = [...state.files.filter((f) => f.accountId !== account.id), ...liveFiles.map((f) => ({ ...f, accountId: account.id, parentId: "root" }))];
          store.setState(state);
          sendStatus({ providerId, state: "success", message: `登录成功，已读取 ${liveFiles.length} 个根目录项目` });
        } catch (error) {
          sendStatus({ providerId, state: "error", message: `已登录，但文件列表读取失败：${error instanceof Error ? error.message : "未知"}` });
        }
      }, sendStatus, sendQr);
      sendStatus({ providerId, state: "waiting", message: `正在打开登录流程` });
      return { ok: true };
    } catch (error) {
      fail(reply, 400, "AUTH_FAILED", error instanceof Error ? error.message : "登录失败");
    }
  });

  app.post<{ Params: { provider: string } }>("/api/auth/:provider/capture", async (req, reply) => {
    const providerId = req.params.provider as ProviderId;
    try {
      const session = await captureProviderSession(providerId);
      const account = await service.saveCapturedAccount(providerId, session);
      return account;
    } catch (error) {
      fail(reply, 400, "AUTH_FAILED", error instanceof Error ? error.message : "采集账号失败");
    }
  });

  // ── 中国移动云盘：粘贴授权凭据登录 ──
  // 旧版扫码依赖脆弱的 headless 截屏，短信通道又被官方发码接口的阿里云滑块堵死
  // （HTTP 200 + code:200059554 "Please Obtain a Slider Puzzle Verification Code First"），
  // 两条路在服务端就断了。改为用户在自己浏览器登录 yun.139.com 后，从开发者工具复制
  // authorization（或整条 Cookie）粘贴进来——这是官方网页每个请求都在用的凭据，稳定可靠，
  // 且会由 yun139RefreshToken 在剩余不足 15 天时自动续期。
  app.post<{ Body: { credential?: string } }>("/api/auth/yun139/import", async (req, reply) => {
    try {
      const session = await importYun139Credential(String(req.body?.credential || ""));
      const account = await service.saveCapturedAccount("yun139", session);
      if (!account) throw new Error("账号保存失败");
      hub.push("account:captured", account);
      const liveFiles = await listProviderFiles("yun139", "root", JSON.stringify(session), account.id);
      const state = service.getState();
      state.files = [...state.files.filter((f) => f.accountId !== account.id), ...liveFiles.map((f) => ({ ...f, accountId: account.id, parentId: "root" }))];
      store.setState(state);
      hub.push("account:login-status", { providerId: "yun139", state: "success", message: `登录成功，已读取 ${liveFiles.length} 个根目录项目` });
      return { ok: true, account };
    } catch (error) {
      fail(reply, 400, "CREDENTIAL_IMPORT_FAILED", error instanceof Error ? error.message : "凭据导入失败");
    }
  });

  app.post<{ Params: { id: string } }>("/api/accounts/:id/logout", async (req, reply) => {
    try {
      return await service.logoutAccount(req.params.id);
    } catch (error) {
      fail(reply, 400, "AUTH_FAILED", error instanceof Error ? error.message : "退出失败");
    }
  });

  app.post<{ Params: { id: string } }>("/api/accounts/:id/validate", async (req, reply) => {
    try {
      return await service.validateAccount(req.params.id);
    } catch (error) {
      fail(reply, 400, "AUTH_FAILED", error instanceof Error ? error.message : "校验失败");
    }
  });

  app.get<{ Params: { id: string } }>("/api/accounts/:id/info", async (req, reply) => {
    const accountId = req.params.id;
    const account = service.getAccount(accountId);
    if (!account) return { ok: false as const, message: "账号不存在或已移除" };
    try {
      const session = service.loadSessionChecked(accountId, account.providerId);
      const result = await providerAccountInfo(account.providerId, session, accountId);
      if (result.sessionPayload) store.saveSession(accountId, result.sessionPayload);
      return { ok: true as const, storage: result.storage, membership: result.membership };
    } catch (error) {
      return { ok: false as const, message: error instanceof Error ? error.message : "账号信息读取失败" };
    }
  });

  /* ------------------------------------------------------------ files ---- */
  app.post<{ Params: { pid: string }; Body: { parentId: string; accountId?: string; providerParentId?: string } }>(
    "/api/providers/:pid/files/list",
    async (req, reply) => {
      const providerId = req.params.pid as ProviderId;
      const { parentId, accountId, providerParentId } = req.body || {};
      try {
        const session = accountId ? service.loadSession(accountId) : null;
        const result = await listProviderFiles(providerId, parentId, session || undefined, accountId || providerId, providerParentId);
        refresh(accountId);
        return result;
      } catch (error) {
        fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "列目录失败");
      }
    },
  );

  app.post<{ Params: { pid: string }; Body: any }>("/api/providers/:pid/files/mutate", async (req, reply) => {
    const providerId = req.params.pid as ProviderId;
    const { operation, input, accountId } = (req.body || {}) as { operation: any; input: any; accountId?: string };
    try {
      const session = accountId ? service.loadSession(accountId) : null;
      await mutateProviderFile(providerId, operation, input, session || undefined, accountId || providerId);
      refresh(accountId);
      return true;
    } catch (error) {
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "文件操作失败");
    }
  });

  /* ------------------------------------------------------------ shares --- */
  app.post<{ Params: { pid: string }; Body: any }>("/api/providers/:pid/shares", async (req, reply) => {
    const providerId = req.params.pid as ProviderId;
    const body = req.body as { file: any; expireDays: number; isPublic: boolean; password?: string; accountId: string };
    try {
      const session = service.loadSessionChecked(body.accountId, providerId);
      const result = await createProviderShare(providerId, body, session, body.accountId);
      dropShareListCache(body.accountId);
      refresh(body.accountId);
      return result;
    } catch (error) {
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "创建分享失败");
    }
  });

  app.get<{ Params: { pid: string }; Querystring: { accountId: string; fresh?: string } }>("/api/providers/:pid/shares", async (req, reply) => {
    const providerId = req.params.pid as ProviderId;
    const accountId = (req.query as { accountId?: string }).accountId as string;
    const key = shareListKey(providerId, accountId);
    const cached = shareListCache.get(key);
    if (cached && (req.query as { fresh?: string }).fresh !== "1" && Date.now() - cached.at < shareListTtlMs) {
      return cached.records;
    }
    try {
      const session = service.loadSessionChecked(accountId, providerId);
      const result = await listProviderShares(providerId, session, accountId);
      shareListCache.set(key, { at: Date.now(), records: result });
      refresh(accountId);
      return result;
    } catch (error) {
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "读取分享失败");
    }
  });

  app.post<{ Params: { pid: string; shareId: string }; Body: { accountId: string } }>(
    "/api/providers/:pid/shares/:shareId/cancel",
    async (req, reply) => {
      const providerId = req.params.pid as ProviderId;
      const shareId = req.params.shareId;
      const accountId = req.body?.accountId as string;
      try {
        const session = service.loadSessionChecked(accountId, providerId);
        const result = await cancelProviderShare(providerId, shareId, session, accountId);
        dropShareListCache(accountId);
        refresh(accountId);
        return result;
      } catch (error) {
        fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "取消分享失败");
      }
    },
  );

  app.post<{ Body: { targets?: ShareCancelTarget[] } }>("/api/shares/cancel-batch", async (req, reply) => {
    const targets = req.body?.targets || [];
    const outcome = { canceled: [] as Array<{ accountId: string; shareId: string }>, failures: [] as Array<{ accountId: string; providerId: ProviderId; shareId: string; message: string }> };
    for (const target of targets) {
      const shareIds = (target.shareIds || []).filter((id) => typeof id === "string" && id);
      if (!shareIds.length) continue;
      const failAll = (message: string) => outcome.failures.push(...shareIds.map((shareId) => ({ accountId: target.accountId, providerId: target.providerId, shareId, message })));
      const session = service.loadSession(target.accountId);
      if (!session) {
        failAll("账号会话不存在，请重新登录");
        continue;
      }
      try {
        const result = await cancelProviderShares(target.providerId, shareIds, session, target.accountId);
        dropShareListCache(target.accountId);
        refresh(target.accountId);
        outcome.canceled.push(...result.canceled.map((id) => ({ accountId: target.accountId, shareId: id })));
        for (const failure of result.failures) outcome.failures.push({ accountId: target.accountId, providerId: target.providerId, shareId: failure.shareId, message: failure.message });
      } catch (error) {
        if (isAuthError(error)) service.setAccountStatus(target.accountId, "expired");
        failAll(error instanceof Error ? error.message : "取消分享失败");
      }
    }
    return outcome;
  });

  app.post<{ Body: { targets?: Array<ShareHealthCheckTarget & { sessionPayload?: string }> } }>("/api/shares/health-batch", async (req, reply) => {
    const targets = req.body?.targets || [];
    try {
      const sessions = new Map<string, string>();
      const requests: HealthCheckRequest[] = [];
      for (const target of targets) {
        if (!target || !target.shareId) continue;
        let payload = sessions.get(target.accountId);
        if (payload === undefined) {
          const loaded = service.loadSession(target.accountId);
          if (!loaded) throw new Error("账号会话不存在，请重新登录");
          payload = loaded;
          sessions.set(target.accountId, payload);
        }
        requests.push({ providerId: target.providerId, accountId: target.accountId, shareId: target.shareId, url: target.url, passcode: target.passcode, sessionPayload: payload });
      }
      const results = await checkShareHealthBatch(requests);
      for (const accountId of sessions.keys()) refresh(accountId);
      return results;
    } catch (error) {
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "健康度检查失败");
    }
  });

  app.post<{ Body: { record?: ShareHealthCheckTarget; accountId?: string } }>("/api/shares/health", async (req, reply) => {
    const record = req.body?.record as ShareHealthCheckTarget;
    try {
      const target = { ...(record || {}), accountId: req.body?.accountId || record?.accountId } as ShareHealthCheckTarget;
      if (!target?.shareId) return [] as unknown as import("../electron/types.js").ShareHealthResult;
      const session = service.loadSession(target.accountId);
      if (!session) throw new Error("账号会话不存在，请重新登录");
      const results = await checkShareHealthBatch([{ ...target, sessionPayload: session }]);
      refresh(target?.accountId);
      return results[0];
    } catch (error) {
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "健康度检查失败");
    }
  });

  /* ------------------------------------------------------------ upload --- */
  const dataDirHere = (): string => process.env.CLOUDBRIDGE_DATA_DIR || "/data";

  app.post<{ Body: any }>("/api/upload/tickets", async (req, reply) => {
    const { createUploadTicket } = await import("./uploadSpool.js");
    const body = req.body as { taskId: string; providerId: string; accountId: string; parentId: string; parentPath: string; files: Array<{ id: string; name: string; relativeDir: string; size: number }> };
    try {
      createUploadTicket(dataDirHere(), body);
      return { taskId: body.taskId, uploadURL: `/api/upload/stream/${body.taskId}` };
    } catch (error) {
      fail(reply, 400, "UPLOAD_SPOOL", error instanceof Error ? error.message : "创建上传任务失败");
    }
  });

  app.post<{ Params: { taskId: string } }>("/api/upload/stream/:taskId", async (req, reply) => {
    const { getTicketStream, commitTicketChunk } = await import("./uploadSpool.js");
    const taskId = req.params.taskId;
    try {
      const parts = req.parts();
      for await (const part of parts) {
        if (part.type !== "file") continue;
        const fileId = decodeURIComponent(part.filename || "");
        const fileChunks: Buffer[] = [];
        for await (const chunk of part.file) fileChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const buffer = Buffer.concat(fileChunks);
        if (getTicketStream(dataDirHere(), taskId, fileId)) {
          await commitTicketChunk(taskId, fileId, buffer);
        }
      }
      return { ok: true };
    } catch (error) {
      fail(reply, 400, "UPLOAD_SPOOL", error instanceof Error ? error.message : "上传分片失败");
    }
  });

  app.post<{ Body: any }>("/api/upload/paths", async (req, reply) => {
    const { finishUploadTicket, cleanupUploadTicket } = await import("./uploadSpool.js");
    const body = req.body as { taskId: string; providerId: string; accountId: string; parentId: string; parentPath: string };
    try {
      const entries = await finishUploadTicket(dataDirHere(), body.taskId);
      const input = { paths: entries.map((e) => e.filePath), parentId: body.parentId, parentPath: body.parentPath, taskId: body.taskId, entries };
      const session = service.loadSessionChecked(body.accountId, body.providerId as ProviderId);
      const result = await uploadLocalPathsToProvider(body.providerId as ProviderId, input, session, body.accountId, (progress) => {
        hub.push("files:upload-progress", { taskId: body.taskId, providerId: body.providerId, accountId: body.accountId, ...progress });
      });
      refresh(body.accountId);
      cleanupUploadTicket(body.taskId);
      return result;
    } catch (error) {
      // 失败后 spool 里的整份数据就没人要了（重传会重新流式上传），不清会在
      // /data/spool 里一直堆着 —— 一次 81 个文件的失败实测留下 69M。
      try { cleanupUploadTicket(body.taskId); } catch { /* best-effort */ }
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), error instanceof Error ? error.message : "上传失败");
    }
  });

  app.post<{ Body: { files?: Array<{ id: string; filePath: string; name: string; relativeDir: string; size: number }> } }>(
    "/api/upload/expand",
    async (_req, reply) => {
      // Web shim sends File metadata; the server trusts the browser's entries
      // (size/name) since the protocol-layer expansion is disk-based in desktop.
      return { entries: [], truncated: false };
    },
  );

  /* ---------------------------------------------------------- transfer --- */

  /**
   * 把一次转存的结果写进 state.json —— 服务端是权威记账人。
   *
   * 转存的循环由**渲染层**驱动（`src/App.tsx` 的 `runTransferPlan`：它 await
   * `transferFileToTargets`，再把结果回写到任务与 plan）。桌面端没问题，但 Web/Docker
   * 形态下渲染层是一个随时会被刷新的浏览器页：
   *
   * 2026-09-15 实测 —— 用户 20:57:04 发起转存（86.7MB，百度非会员限速把下载拖到 18 分钟），
   * 20:59:04 **刷新了一次页面**，在飞的 fetch 被浏览器丢弃。服务端照旧把活干完了
   * （21:15:26 三个目标全部 upload_done，文件确实落进了阿里云与夸克），可任务永远停在
   * "运行中 0%"，最后被容器重启的 `boot()` 改写成 interrupted。用户看到的就是
   * "转存结束了，一个都没成功" —— 其实早传完了。
   *
   * 所以只要这次调用带了 taskId，服务端就必须自己把结论落盘：刷新后重新加载的界面读
   * state.json 就能拿到真实结果，而不依赖那个已经死掉的浏览器请求。
   */
  const commitTransferOutcome = (
    taskId: string | undefined,
    body: { sourceAccountKey: string; sourceFile?: { id?: string; name?: string; size?: number }; targets?: Array<{ targetAccountKey?: string }>; targetAccountKey?: string },
    failureByAccount: Map<string, string>,
    allMessage?: string,
  ): void => {
    if (!taskId) return;
    const state = service.getState();
    const index = state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return;
    const updated = applyTransferOutcome(state.tasks[index], {
      sourceAccountKey: body.sourceAccountKey,
      sourceFile: body.sourceFile,
      coveredAccountKeys: (body.targets?.map((target) => target.targetAccountKey) || [body.targetAccountKey])
        .filter((key): key is string => Boolean(key)),
      failureByAccount,
      allMessage,
    });
    if (updated === state.tasks[index]) return;
    state.tasks[index] = updated;
    service.setState(state);
    hub.push("task:changed", updated);
  };

  /**
   * 长任务必须留下"跑到哪了"的痕迹。
   *
   * 转存的进度以前只顺着 WebSocket 推给**当前那个页面**，state.json 里始终是 0 ——
   * 刷新一次就再也看不出这个 20 分钟的任务有没有在动。这里按整数百分点落盘，
   * 一次转存最多写 100 次，既够看又不会写爆磁盘。
   */
  const persistTaskProgress = (taskId: string, progress: number): void => {
    const state = service.getState();
    const index = state.tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return;
    const task = state.tasks[index];
    if (task.progress === progress) return;
    const updated: Task = { ...task, progress, updatedAt: new Date().toISOString() };
    state.tasks[index] = updated;
    service.setState(state);
    hub.push("task:changed", updated);
  };

  app.post<{ Body: any }>("/api/transfer", async (req, reply) => {
    const input = req.body as {
      sourceProviderId: ProviderId; sourceAccountKey: string; sourceFile: any;
      targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string; taskId?: string;
    };
    try {
      const sourceSession = service.loadSession(input.sourceAccountKey);
      const targetSession = service.loadSession(input.targetAccountKey);
      if (!sourceSession || !targetSession) throw new Error("转存所需的源或目标账号会话不存在，请重新登录");
      await transferProviderFile(
        { ...input, sourceSessionPayload: sourceSession, targetSessionPayload: targetSession },
        (progress) => hub.push("files:upload-progress", { taskId: input.taskId, planFileId: `${input.sourceAccountKey}|${input.sourceFile?.id ?? ""}`, providerId: input.targetProviderId, accountId: input.targetAccountKey, ...progress }),
      );
      refresh(input.sourceAccountKey);
      refresh(input.targetAccountKey);
      commitTransferOutcome(input.taskId, input, new Map());
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "转存失败";
      commitTransferOutcome(input.taskId, input, new Map(), message);
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), message);
    }
  });

  app.post<{ Body: any }>("/api/transfer/batch", async (req, reply) => {
    const input = req.body as {
      sourceProviderId: ProviderId; sourceAccountKey: string; sourceFile: any;
      targets: Array<{ targetProviderId: ProviderId; targetAccountKey: string; targetParentId: string; targetParentPath: string }>;
      taskId?: string;
    };
    try {
      const sourceSession = service.loadSession(input.sourceAccountKey);
      if (!sourceSession) throw new Error("转存所需的源账号会话不存在，请重新登录");
      const targets = [];
      for (const target of input.targets) {
        const session = service.loadSession(target.targetAccountKey);
        if (!session) throw new Error("转存所需的目标账号会话不存在，请重新登录");
        targets.push({ ...target, targetSessionPayload: session });
      }
      const planFileId = `${input.sourceAccountKey}|${input.sourceFile?.id ?? ""}`;
      let lastPersisted = -1;
      const result = await transferProviderFileToTargets(
        { ...input, sourceSessionPayload: sourceSession, targets },
        (progress) => {
          hub.push("files:upload-progress", {
            taskId: input.taskId,
            planFileId,
            providerId: progress.targetProviderId || input.sourceProviderId,
            accountId: progress.targetAccountKey || input.sourceAccountKey,
            ...progress,
          });
          if (input.taskId && typeof progress.filePercent === "number") {
            const percent = Math.min(100, Math.max(0, Math.round(progress.filePercent)));
            if (percent !== lastPersisted) {
              lastPersisted = percent;
              persistTaskProgress(input.taskId, percent);
            }
          }
        },
      );
      refresh(input.sourceAccountKey);
      for (const target of input.targets) refresh(target.targetAccountKey);
      commitTransferOutcome(input.taskId, input, new Map(result.failures.map((failure) => [failure.targetAccountKey, failure.message])));
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "批量转存失败";
      // 整批挂在下载阶段时，这一项的目标一个都还没轮上，同样要记账 ——
      // 否则任务会永远停在"运行中"，用户点「继续」也只是不明所以地重跑一遍。
      commitTransferOutcome(input.taskId, input, new Map(), message);
      fail(reply, isAuthError(error) ? 401 : 500, authCode(error), message);
    }
  });

  /* -------------------------------------------------------------- xgj ---- */
  onXgjStatusChange((status) => hub.push("xgj:status-changed", status));
  app.get("/api/xgj/status", async () => xgjStatus());
  app.get("/api/xgj/config", async () => xgjReadConfig());
  app.put<{ Body: any }>("/api/xgj/config", async (req) => xgjSaveConfig(req.body));
  app.get("/api/xgj/consigns", async () => xgjReadConsigns());
  app.post<{ Body: { items?: any[] } }>("/api/xgj/apply", async (req) => xgjApplyPostscript(req.body?.items || []));
  app.post<{ Body: { productIds?: number[]; postscript?: string } }>("/api/xgj/copy", async (req) =>
    xgjCopyConsignSetting(Array.isArray(req.body?.productIds) ? req.body!.productIds!.map(Number).filter(Boolean) : [], String(req.body?.postscript || "")));
  // 登录窗口在容器里**没有屏幕**（跑的是 pwWindow 的无头 facade，`show()` 是空操作），
  // 所以画面要顺着 WS 推回浏览器：`xgj:login-frame` 送二维码（可扫）与整页截图（可看）。
  // 这跟四家网盘的 `account:login-qr` 是同一条路，别指望服务端能"弹出窗口"。
  app.post("/api/xgj/login", async () => xgjOpenLogin((frame) => hub.push("xgj:login-frame", frame)));
  app.get("/api/xgj/login-frame", async () => xgjLoginFrame());
  app.post<{ Body: import("../electron/types.js").XgjLoginInput }>("/api/xgj/login-input", async (req) => xgjLoginInput(req.body));
  app.post("/api/xgj/logout", async () => xgjLogout());

  /* ------------------------------------------------------------ tasks ---- */
  app.post<{ Body: { task?: Task; payload?: any } }>("/api/tasks", async (req, reply) => {
    const body = req.body as { task: Task; payload?: any };
    if (!body?.task?.id) {
      fail(reply, 400, "BAD_TASK", "缺少任务");
      return;
    }
    void ctx.tasks.run(body.payload || { type: body.task.type, id: body.task.id });
    return { ok: true, taskId: body.task.id };
  });
}

/* ================================================================== main -- */

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, ctx } = await buildServer();

  // 回收上次运行中「没走到 /api/upload/paths」的上传残留（关页面 / 强刷 / 任务失败）。
  try {
    const { sweepStaleSpool } = await import("./uploadSpool.js");
    const reclaimed = sweepStaleSpool(config.dataDir);
    if (reclaimed) app.log.info({ reclaimed }, "已回收过期的上传缓存目录");
  } catch (error) {
    app.log.warn({ error: error instanceof Error ? error.message : String(error) }, "上传缓存清扫失败");
  }

  // Bring up the shared headless Chromium so sessions can be restored at once.
  try {
    await ensureBrowser();
  } catch (error) {
    app.log.warn({ error: error instanceof Error ? error.message : String(error) }, "chromium 预启动失败，将在使用时重试");
  }

  await app.listen({ port: config.port, host: config.host });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "收到退出信号，开始优雅关闭");
    ctx.hub.closeAll();
    await closeBrowser();
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => app.log.error({ reason }, "unhandledRejection"));
}

// Allow imported as module for tests; run entry when executed directly.
const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  void main();
}

export { buildServer, type AppContext };