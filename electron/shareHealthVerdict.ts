/**
 * 分享链接健康度判定的**纯逻辑** —— 零网络、零 Electron，可直接单测。
 *
 * 输入是各家分享状态接口的原始信号（errno / code / 失效标记 / HTTP + code），
 * 输出统一四态 alive / degraded / dead / unknown + 中文 reason + 可选的提取码结论。
 *
 * 铁律（对齐架构 §7）：
 *   - 判 `dead` 只命中各家**确定性错误码**白名单（见下方每个函数上的注释）；
 *   - 判 `degraded` 只命中明确的“内容被过滤/隐藏”信号（文件数为 0 但 owner 侧有，
 *     或 owner 侧 `invalid/file/list` 明确列出被过滤文件）；
 *   - 提取码 `passcodeOk` 只在接口给出**确定性**的码错标志时才判 `false`，否则一律 `null`；
 *   - 任何网络异常、超时、未知错误码、字段缺失、拿不准 → **一律 `unknown`**；
 *   - 任何畸形输入都不得被判成 dead/degraded（由 shareHealthVerdict.test.ts 的回归断言守住）。
 */

import type { ShareHealthVerdictKind } from "./types.js";

/** 一条归一化的健康度结论。 */
export type ShareHealthVerdict = {
  kind: ShareHealthVerdictKind;
  /** 判定理由（中文，界面可直接显示 / 悬浮）。 */
  reason: string;
  /** 接口回的原始错误码 / 状态码，悬浮排查用；接口没回就是 undefined。 */
  providerCode?: string;
  /** 被过滤/隐藏的文件数（degraded 时才有；没探到就不带）。 */
  filteredCount?: number;
  /** 被过滤/隐藏的文件清单（名称 + 可选大小；degraded 时才有）。 */
  filteredFiles?: { name: string; size?: number }[];
  /**
   * 提取码是否正确。`true`/`false` 只在接口给出确定性信号时填；拿不准一律 `null`
   *（undefined 也按 null 处理，界面统一显示"未校验"）。
   */
  passcodeOk?: boolean | null;
};

/** 任何"查询不出来"的兜底：恒 unknown，绝不判 dead。 */
export function probeFailure(reason: string): ShareHealthVerdict {
  return { kind: "unknown", reason };
}

/** 网络异常 / 响应不可解析时用的统一兜底。 */
export function probeFailureWithHttp(label: string, httpStatus: number | undefined, error?: string): ShareHealthVerdict {
  const detail = [label, httpStatus ? `HTTP ${httpStatus}` : "", error].filter(Boolean).join("：");
  return { kind: "unknown", reason: `探测失败（${detail || "未知原因"}）` };
}

/**
 * 百度 `/api/shorturlinfo` 判定（探针实测，见 share-health-probe.md）。
 *
 * 关键结论：
 *   - **alive**：响应里带 `shareid`（数字 > 0）即分享存在 —— 无论 errno 是 `-3`（带登录态）、
 *     `-9`（匿名态、分享存在但需提取码）还是 `0`。
 *   - **dead**：`errno === 140`（“啊哦，链接出错了”，分享不存在/已失效/被删）；`-21` 保留作防御码。
 *   - **unknown**：`errno === 2`（URL 提取出畸形 shorturl）、`-6`（登录/风控类）、其它/字段缺失。
 */
const BAIDU_DEAD_ERRNOS = new Set([140, -21]);

export function baiduVerdictWithReason(errno: unknown, hasShareid: boolean): ShareHealthVerdict {
  // 判定存活以“解析到分享”为准，而不是 errno 是不是 0 —— 有效分享在带登录态时回 -3、匿名时回 -9。
  if (hasShareid) {
    return { kind: "alive", reason: "接口返回分享信息，链接可访问", providerCode: errno == null ? undefined : String(errno) };
  }
  const code = Number(errno);
  if (Number.isFinite(code) && BAIDU_DEAD_ERRNOS.has(code)) {
    return { kind: "dead", reason: code === 140 ? "分享链接不存在或已失效" : "分享链接不存在（-21）", providerCode: String(code) };
  }
  // -9 在没有 shareid 的罕见情况下也保守归 alive（它语义是“分享存在但需提取码”，不是失效）。
  if (Number.isFinite(code) && code === -9) {
    return { kind: "alive", reason: "分享存在但需提取码（errno -9），不判死", providerCode: String(code) };
  }
  if (Number.isFinite(code) && code === -6) {
    return { kind: "unknown", reason: "百度登录态/风控异常（errno -6），非链接失效", providerCode: String(code) };
  }
  if (Number.isFinite(code) && code === 2) {
    return { kind: "unknown", reason: "分享短链格式无法解析（errno 2）", providerCode: String(code) };
  }
  return { kind: "unknown", reason: "未命中百度确定性判定码", providerCode: errno == null ? undefined : String(errno) };
}

/**
 * 夸克 `POST share/sharepage/token` 存在性判定（探针实测，见 share-health-probe.md §4.2）。
 *
 *   - **alive**：HTTP 2xx 且 `code === 0`（码对，回到分享信息）；**或 `code === 41007`**（码错，
 *     但服务端已明确找到分享、只是停在"校验码"这步 → 分享本身是活的，判 alive）。
 *   - **unknown**：HTTP 2xx 且 `code === 41008`（需提取码但未提供/未匹配）。
 *   - **dead**：HTTP 非 2xx 且 `code` 命中分享失效/不存在族 —— `41006` 已实测确认，
 *     `41004/41010/41011/41012/41031` 为厂家候选族（未逐码触发，保守也归 dead）。
 *   - **unknown**：其余一切（网络异常、超时、未知 code、字段缺失）。
 *
 * 注：`passcodeOk` 不在此归一一`quarkPasscodeVerdict` 单独负责（本函数只管 alive/dead/unknown 存在性）。
 */
const QUARK_DEAD_CODES = new Set([41004, 41006, 41010, 41011, 41012, 41031]);

export function quarkVerdict(code: unknown, httpOk: boolean): ShareHealthVerdict {
  const num = Number(code);
  if (httpOk && Number.isFinite(num)) {
    if (num === 0) {
      return { kind: "alive", reason: "夸克返回分享信息，链接可访问", providerCode: "0" };
    }
    if (num === 41007) {
      return { kind: "alive", reason: "夸克分享可访问，但提取码错误（code 41007）", providerCode: "41007" };
    }
    if (num === 41008) {
      return { kind: "unknown", reason: "夸克分享需要提取码但未提供/未匹配（code 41008）", providerCode: "41008" };
    }
  }
  if (!httpOk && Number.isFinite(num) && QUARK_DEAD_CODES.has(num)) {
    const hint = num === 41006 ? "分享不存在" : `分享失效/不存在（code ${num}）`;
    return { kind: "dead", reason: `夸克：${hint}`, providerCode: String(num) };
  }
  return { kind: "unknown", reason: "未命中夸克确定性判定码", providerCode: code == null ? undefined : String(code) };
}

/**
 * 移动云盘 yun139 判定（探针收敛，见 share-health-probe.md §3）。
 *
 * 健康的可靠信号是 owner `getOutLinkList` 里该 linkID 的 `isOutLinkInvalid`：
 *   - `0` → **alive**（外链有效、可访问）；
 *   - 非 `0`（多为 1）= 已失效/过期/被删 → **dead**；
 *   - 字段缺失 / 加密消费接口拿不到 → **unknown**。
 */
export function yun139Verdict(isOutLinkInvalid: unknown): ShareHealthVerdict {
  // 真实接口 isOutLinkInvalid 只有 0（有效）/ 1（失效）两个整数枚举值。
  // 用字符串精确匹配这两个离散值：唯一确定 alive/dead；其它任何输入 ——
  // true/false、0.5、"41006"、null、[] 等畸形值一律走 unknown，
  // 绝不因 Number() 强转把 true(=1)/0.5/其它数字串误判成 dead（铁律）。
  const raw = isOutLinkInvalid == null ? "" : String(isOutLinkInvalid);
  if (raw === "0") {
    return { kind: "alive", reason: "外链有效可访问（isOutLinkInvalid=0）", providerCode: "0" };
  }
  if (raw === "1") {
    return { kind: "dead", reason: "分享已失效/过期/被删除（isOutLinkInvalid 非 0）", providerCode: "1" };
  }
  return { kind: "unknown", reason: "移动云盘未返回可识别的外链失效标记", providerCode: isOutLinkInvalid == null ? undefined : String(isOutLinkInvalid) };
}

/**
 * 移动云盘分享「内容为真空」判定 —— 用**接收者视角的消费端目录清单**分辨「外链活但里面没文件」。
 *
 * 判据与阿里 `aliyunContentVerdict` 同型（2026-09 真实账号只读探针实测锁定）：
 *   139 owner 侧 `getOutLinkList` 的内容信号字段（fnum/tolSize/audit*）**全为 null**，没有
 *   确定性「内容被过滤」信号 → 之前结论是"139 只 alive/dead/unknown"。但 data foundation 打通后
 *   （`share-kd-njs.yun.139.com` 消费端 `getOutLinkInfoV6`，owner 会话可控、旁路提取码），可以
 *   像阿里一样用「接收者打开分享所见根目录」来判真空：
 *     - 根目录 `caLst`(文件夹) 与 `coLst`(文件) 都空 → **degraded**（= web「没有分享的文件」）；
 *     - 根目录仅 1 个文件夹且内部也空 → **degraded**（真空文件夹，镜像阿里 probeAliyunShareVacuum）；
 *     - 有内容 / 单文件 / 扁平 / 探测失败 → 保持 **alive**（绝不冤枉好链接）。
 * 入参 `base` 是底层 `yun139Verdict` 的结果（非 alive 原样返回，保住 dead/unknown）；
 * `probe.empty === true` 才 degraded，否则原样返回 alive。
 */
export type Yun139ContentProbe = {
  /** 分享根是否确认为真空。只认确定 true，拿不准就得 false。 */
  empty: boolean;
};

export function yun139ContentVerdict(base: ShareHealthVerdict, probe: Yun139ContentProbe | undefined): ShareHealthVerdict {
  if (base.kind !== "alive") return base;
  if (probe?.empty === true) {
    return {
      kind: "degraded",
      reason: "移动云分享可访问，但分享内容为空（打开链接看不到任何文件）",
      providerCode: "200-empty",
    };
  }
  return base;
}

/**
 * 阿里云盘 alipan 判定（探针实测，见 share-health-probe.md §4）。
 *
 * `POST api.alipan.com/adrive/v2/share_link/get_share_by_anonymous`：
 *   - HTTP 200 + 有 share 数据 → **alive**（存在性不校验提取码，pwd 错/缺仍 200）；
 *   - HTTP 404 + `code === "NotFound.ShareLink"` → **dead**（分享不存在/已删除/已取消）；
 *   - 其它 404 / 其它状态 / 网络异常 → **unknown**。
 */
export function aliyunVerdict(httpStatus: number, code: unknown): ShareHealthVerdict {
  if (httpStatus === 200) {
    return { kind: "alive", reason: "阿里返回分享信息，链接可访问", providerCode: "200" };
  }
  if (httpStatus === 404 && String(code) === "NotFound.ShareLink") {
    return { kind: "dead", reason: "分享不存在或已删除（NotFound.ShareLink）", providerCode: "NotFound.ShareLink" };
  }
  if (httpStatus === 404) {
    return { kind: "unknown", reason: "阿里未命中确定性判死码（HTTP 404 其它 code）", providerCode: code == null ? String(httpStatus) : String(code) };
  }
  return { kind: "unknown", reason: `阿里未知响应（HTTP ${httpStatus}）`, providerCode: code == null ? String(httpStatus) : String(code) };
}

// ---------------------------------------------------------------------------
// 四态扩展：degraded（内容被过滤/隐藏） + 提取码校验
// ---------------------------------------------------------------------------

/**
 * 一个"非负整数计数"的守卫：只认确定的非负整数（number 或纯数字字符串）。
 * `0.5`、`true`、`null`、`[]`、`"abc"`、`""` 一律不认 —— 保证下面的判断
 * 绝不因为畸形强转把 0.5/null 这类值误判成 alive/degraded（铁律）。
 */
function isNonNegativeCount(value: unknown): value is number | string {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 0;
}

/**
 * 阿里分享「内容为空」判定 —— 用 `get_share_by_anonymous` 的**权威字段 `file_count`** 分辨
 * 「分享可达但目录为空」。
 *
 * ⚠️ **为什么不用「分享根目录列成空」判 degraded（那会误报）**：曾用 `POST /adrive/v3/file/list`
 * 探分享根、据 `items:[]` 判「该文件夹下没有分享的文件」。但单文件分享 / 扁平列表 / 分页都会让
 * 根列表回 `items:[]` —— 那只是"根下没有可列的文件夹层"，与内容被过滤或真真空是两回事。据此判
 * degraded 会把「文件齐全、无和谐」的分享误判成「内容异常」（用户投诉的原误报）。
 *
 * 改用**权威计数**：`get_share_by_anonymous` 响应自带 `file_count`（该分享内的条目数，顶层层级）：
 *   - `file_count` 明确等于 `0` → 分享内容真空（web 端即显示「该文件夹下没有分享的文件」）→ **degraded**；
 *   - `file_count` 为 `>0` 整数 / 字段缺失 / 畸形 → 拿不到确定性空信号 → 保持 **alive**（绝不冤枉好链接）。
 *
 * 只在 alive 基础上细化：底层先 `aliyunVerdict(status, code)`，非 alive → 原样返回（保住 404 dead / 其它 unknown）。
 */
/**
 * 阿里分享「内容为真空」判定 —— 用**接收者视角的分享根清单**分辨「分享可达但里面没有文件」。
 *
 * ⚠️ 本函数取代早期的 `aliyunEmptyShareVerdict(file_count===0)`。探针实测（2026-09，真实账号）：
 *   `get_share_by_anonymous` 的 `file_count` **数的是分享根顶层的条目数，永远不会是 0** —— 分享根
 *   永远是那个被分享的对象（单个文件夹时 `file_count=1`；单文件也是 1；只有"分享了个空目录"这类
 *   才可能 >0 而内部为空）。所以「分享根是一个空文件夹」才是「该文件夹下没有分享的文件」的确切形态，
 *   `file_count===0` 那个条件在实际数据里永远触发不了（这正是上一版误报漏网的原因）。
 *
 * 入参（由编排层喂的**接收者视角最终可见清单**，`shareHealth.ts` 负责递归到叶子层后归一）：
 *   - `rootItemsResolver()`：惰性返回分享根列表 `{ items: unknown[], kind: "file"|"folder" }`（见
 *     `aliyunShareRoot`）。编排层用这次结果决定是否再深挖一层，并把**最终"根是不是个空文件夹"**的
 *     结论归给本函数。为让本函数纯性可测，入参是 `AliyunContentProbe`：
 *        `{ empty: boolean }` —— `empty=true` 表示"分享根是空文件夹"（接收者打开就是「该文件夹下
 *        没有分享的文件」）。
 *
 * 判定（铁律：只命中确定性真空信号，绝不猜）：
 *   - 底层先 `aliyunVerdict(httpStatus, code)`：非 alive → 原样返回（保住 404 dead / 其它 unknown）。
 *   - alive 之上，仅当 `empty === true` → **degraded**（`200-empty`，「该文件夹下没有分享的文件」）。
 *   - 其余（`empty` 不是 true / 没探到 → `empty=false`）→ 保持 **alive**，绝不冤枉好链接
 *     （单文件分享 / 扁平列表 / 分页 / 拿不准 一律 alive）。
 */
export type AliyunContentProbe = {
  /** 分享根是否确认为真空（空文件夹）。只认确定 true，拿不准就得 false。 */
  empty: boolean;
};

export function aliyunContentVerdict(
  httpStatus: number,
  code: unknown,
  probe: AliyunContentProbe | undefined,
): ShareHealthVerdict {
  const base = aliyunVerdict(httpStatus, code);
  if (base.kind !== "alive") return base;
  // 只认确定性真空信号；没探到/非 true → alive（铁律）。
  if (probe?.empty === true) {
    return {
      kind: "degraded",
      reason: "阿里分享可访问，但分享内容为空（该文件夹下没有分享的文件）",
      providerCode: "200-empty",
    };
  }
  return base;
}

/**
 * 用「接收方能看到的文件数 vs owner 侧实际文件数」判 `degraded`。
 *
 * 探针结论（share-health-probe.md §3）：夸克分享里被过滤/隐藏的文件，接收方在
 * `sharepage/detail` 里**看不到**（total 偏小），owner 侧 `file/sort` 才列得全 ——
 * 两者之差就是被过滤的数量。该比较在文件数粒度上是确定性的：
 *
 *   - owner === share  → **alive**（内容完整，接收方与 owner 看到一样多）；
 *   - owner > share    → **degraded**（分享存在但 `owner - share` 项被过滤/隐藏）；
 *   - share > owner    → 反常（接收方比 owner 还多），拿不准 → **unknown**；
 *   - 任一计数缺失/畸形 → **unknown**，绝不判 degraded（没有确定性证据就不冤枉好链接）。
 *
 * `filteredNames` 为可选的被过滤文件名单（探得到时带上，增强 degraded 的悬浮说明）。
 */
export function degradedVerdictByCount(shareCount: unknown, ownerCount: unknown, filteredNames?: unknown[]): ShareHealthVerdict {
  if (!isNonNegativeCount(shareCount) || !isNonNegativeCount(ownerCount)) {
    return probeFailure("目录文件数缺失或畸变，无法比较内容是否完整，不判 degraded");
  }
  const share = Number(shareCount);
  const owner = Number(ownerCount);
  if (share === owner) {
    return { kind: "alive", reason: "分享内容完整（接收方与 owner 侧文件数一致）" };
  }
  if (owner > share) {
    const diff = owner - share;
    const files = (Array.isArray(filteredNames) ? filteredNames : [])
      .filter((n): n is string => typeof n === "string" && n.length > 0)
      .map((name) => ({ name }));
    return {
      kind: "degraded",
      reason: `分享存在但内容不完整：接收方可见 ${share} 项，owner 侧 ${owner} 项，${diff} 项被过滤/隐藏`,
      filteredCount: diff,
      ...(files.length ? { filteredFiles: files } : {}),
    };
  }
  return probeFailure(`目录文件数与 owner 不一致且接收方更多（${share} > ${owner}），无法判定`);
}

/**
 * 用夸克 owner 侧 `POST share/invalid/file/list` 直接判 `degraded`。
 *
 * 探针结论（share-health-probe.md §3）：该接口只有 owner 账号能调（匿名/非 owner → HTTP 401），
 * 成功时回 `data.file_list[]` —— 正是分享里被过滤/隐藏、接收方看不到的文件。健康度检查跑在
 * "已发布该分享的账号"名下，正好是 owner，所以这是最直接的 degraded 证据。
 *
 *   - `code 0` + `file_list` 非空数组 → **degraded**（带 filteredCount / filteredFiles）；
 *   - `code 0` + `file_list` 为空/缺 → **alive**（无被过滤内容，内容完整）；
 *   - 非 owner / 其它异常 → **unknown**，不误判 degraded。
 */
export function quarkDegradedVerdict(code: unknown, httpOk: boolean, fileList: unknown): ShareHealthVerdict {
  const num = Number(code);
  if (httpOk && Number.isFinite(num) && num === 0) {
    const entries = Array.isArray(fileList)
      ? fileList.filter((item): item is Record<string, unknown> => item != null && typeof item === "object")
      : [];
    if (entries.length > 0) {
      const files: { name: string; size?: number }[] = [];
      for (const item of entries) {
        // live 实测：invalid/file/list 的条目用 `file_name`（不是 `name`）；两者都兼容。
        const name = typeof item.file_name === "string" ? item.file_name : typeof item.name === "string" ? item.name : "";
        if (!name) continue;
        let sizeNum: number | undefined;
        for (const key of ["size", "file_size", "fileSize"] as const) {
          const raw = item[key];
          const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
          if (Number.isFinite(n)) { sizeNum = n; break; }
        }
        files.push(sizeNum !== undefined && sizeNum >= 0 ? { name, size: sizeNum } : { name });
      }
      return {
        kind: "degraded",
        reason: `分享存在但有 ${files.length} 个文件被过滤/隐藏（接收方不可见）`,
        filteredCount: files.length,
        ...(files.length ? { filteredFiles: files } : {}),
      };
    }
    return { kind: "alive", reason: "分享内容完整，无被过滤/隐藏文件" };
  }
  // 非 owner / 未返回无效文件清单：拿不到确定性 degraded 证据 → unknown（不误伤）。
  return probeFailure("无法确认分享内容是否被过滤（非 owner 或无确定性信号），不判 degraded");
}

/**
 * 夸克提取码校验判定。
 *
 * 探针实测（share-health-probe.md §4.2）：`POST share/sharepage/token` **确实校验提取码**，
 * 且回确定性、登录态无关的信号 —— 正确码→`code 0`（给 stoken）/ 错误码→`code 41007`（msg"提取码错误"）/
 * 空码→`code 41008`（msg"需要提取码"）。信号集中在 token 一处。
 *
 * 判定（`httpOk` 为 HTTP 2xx，入参 `code` 是 token 响应的 `code`）：
 *   - `code 0` + **确实带了 passcode 请求** → `passcodeOk:true`（存储的码对）；
 *     `code 0` 但 **没带 passcode** → 说明该分享无需码/已放行，`passcodeOk:null`（无码语义可判）。
 *   - `code 41007` → `passcodeOk:false`（字典白名单；明确"提取码错误"）。
 *   - `code 41008` → `passcodeOk:null`（需要提取码但未提供/未匹配）。
 *   - 非 2xx / 其余未知 code / 畸形输入 → `passcodeOk:null`（铁律：只认确定性信号，绝不猜错）。
 */
const QUARK_PASSWORD_WRONG_CODES = new Set<number | string>([41007]);

export function quarkPasscodeVerdict(code: unknown, httpOk: boolean, passcodeProvided: boolean): { passcodeOk: boolean | null; reason: string } {
  const num = Number(code);
  if (httpOk && Number.isFinite(num) && num === 0) {
    if (passcodeProvided) {
      return { passcodeOk: true, reason: "提取码正确（token code 0）" };
    }
    return { passcodeOk: null, reason: "分享无需提取码或已放行（未带码请求即 code 0），无码语义可判" };
  }
  if (httpOk && Number.isFinite(num) && QUARK_PASSWORD_WRONG_CODES.has(num)) {
    return { passcodeOk: false, reason: "提取码错误（code 41007）" };
  }
  if (httpOk && Number.isFinite(num) && num === 41008) {
    return { passcodeOk: null, reason: "分享需要提取码但未提供/未匹配（code 41008）" };
  }
  return { passcodeOk: null, reason: "夸克未返回可辨识的提取码结论" };
}