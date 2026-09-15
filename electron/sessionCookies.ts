// Cookie-header construction shared by every provider client.
//
// The saved jar can hold two cookies with the same name scoped to different
// domains: a probe of a real Baidu session found `STOKEN` under both
// `.pan.baidu.com` and `.passport.baidu.com`. Collapsing them by name alone
// picked the passport value, and `/api/filemetas` then answered HTTP 200 with
// `errno: -6` ("身份验证失败") instead of a dlink. Sending only the cookies whose
// domain covers the target host - with a host-scoped cookie beating a
// broader-domain one of the same name - is what a browser would do.

export type CookieJar = Record<string, string>;
export type CookieSession = { cookies?: Array<Record<string, unknown>> };

export function cookieHeader(jar: CookieJar): string {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join("; ");
}

/** Domain-scoped header; a cookie scoped to the host itself wins over a broader one. */
export function sessionCookieHeader(session: CookieSession, host?: string): string {
  const target = host?.trim().toLowerCase();
  const broader = new Map<string, string>();
  const exact = new Map<string, string>();
  for (const cookie of session.cookies || []) {
    const name = String(cookie.name || "");
    if (!name) continue;
    const domain = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
    if (target && domain) {
      const matches = domain === target || target.endsWith(`.${domain}`);
      if (!matches) continue;
    }
    if (target && domain === target) exact.set(name, String(cookie.value || ""));
    else broader.set(name, String(cookie.value || ""));
  }
  return cookieHeader(Object.fromEntries([...broader, ...exact]));
}

/**
 * 恢复会话时该用哪个 httpOnly 标志。
 *
 * Chromium 拒绝把**已经存在的 HttpOnly** cookie 覆盖成非 HttpOnly，日志里是：
 *   `Failed to set cookie - The cookie would have overwritten an HttpOnly cookie,
 *    and was not allowed to do so. EXCLUDE_OVERWRITE_HTTP_ONLY, DO_NOT_WARN, ...`
 * 关键是它**静默失败**：新值根本没写进 cookie jar，接口继续拿旧值，于是夸克回
 * `request_failed`、文件列表回"请重新登录" —— 用户看到的就是"登录已失效"。
 *
 * 而夸克/阿里登录时抓下来的 cookie 一律记成 `httpOnly: false`
 * （见 browser.ts 的 `cookieRecords`），所以每次恢复都可能踩到这条。
 *
 * 规则：只要 jar 里已经有一条 HttpOnly 的同名 cookie 就保持 HttpOnly。
 * 覆盖 **值** 才是恢复流程的目的，把 httpOnly 降级不是。
 */
export function resolveHttpOnly(savedHttpOnly: unknown, existing: Array<{ httpOnly?: boolean }>): boolean {
  if (savedHttpOnly === true) return true;
  return existing.some((cookie) => cookie.httpOnly === true);
}

/**
 * 从响应头的 `Set-Cookie` 原文里取出指定名字的 cookie，拼成请求头。
 *
 * 存在的理由（2026-09-13 实测）：夸克 `POST /1/clouddrive/file/download` 除了回
 * `download_url`，还会 `Set-Cookie: __puus=…`；那个直链落在 OSS 上（`dl-pc-sz.pds.quark.cn`），
 * 它的回调校验的就是**这次请求新下发**的 `__puus`。只带会话里保存的 cookie 一律
 * 403 `RequestDeniedByCallback / require login [auth miss]` —— 会话里根本没有 `__puus`
 * 这个键，它只在下载请求的响应里出现。浏览器靠 cookie jar 自动带上，Node 端没有这层，
 * 必须自己接过去。
 *
 * 用 `headers.get("set-cookie")` 而不是 `getSetCookie()`：项目的 `types` 只装 `node`，
 * undici 类型里没有 `getSetCookie`。多个 cookie 会被逗号拼在一起，而 cookie 值本身
 * 不含 `,`（base64 只会出现 `+` `/` `=`），所以按名字定位到第一个 `;`/`,` 之前即可。
 */
export function issuedCookieHeader(raw: string | null | undefined, names: string[]): string {
  if (!raw) return "";
  const pairs: string[] = [];
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|[;,\\s])${escaped}=([^;,]*)`).exec(raw);
    const value = match?.[1]?.trim();
    if (value) pairs.push(`${name}=${value}`);
  }
  return pairs.join("; ");
}

/** Domain- and path-scoped header, mirroring exactly what a browser would send. */
export function sessionCookieHeaderForHost(session: CookieSession, host: string, path = "/"): string {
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
