export type ProviderId = "baidu" | "aliyun" | "quark" | "yun139";

export type ProviderCapabilities = {
  /**
   * 登录方式：
   *   official  打开官方登录页由程序嗅探登录态
   *   browser   打开浏览器窗口人工登录后再采集
   *   hybrid    两者皆可
   *   credential 不开窗口：用户在自己浏览器登录后把授权凭据粘贴进来
   *             （中国移动云盘走这条——官方登录页被短信验证码 + 阿里云滑块锁死，
   *             核心实现见 electron/browser.ts 的 importYun139Credential）
   */
  loginMode: "official" | "browser" | "hybrid" | "credential";
  upload: boolean;
  remoteDownload: boolean;
  directCopy: boolean;
  share: boolean;
  customExpire: boolean;
  customPassword: boolean;
  publicPrivateMode: boolean;
  batchShare: boolean;
  /**
   * 能不能查到账号的**会员等级**（「当前账号」卡上那个标志）。
   *
   * 中国移动云盘为 false：它的网页端**没有**会员查询接口（官方 bundle 里只有一句
   * i18n「尚未开通会员」和一个"扫码进入会员中心"的弹窗，PC 端是跳出去让手机看的），
   * 所以界面上要如实说"该网盘不提供"，而不是显示一个编出来的等级。
   */
  membership: boolean;
  /**
   * 能不能做「分享链接健康度检查」：主动探测一条已发布的分享链接现在从外部能否访问，
   * 归一到 alive / degraded / dead / unknown 四态。四家都支持（实现见 electron/shareHealth.ts）。
   */
  shareHealthCheck: boolean;
};

export type Account = {
  id: string;
  providerId: ProviderId;
  displayName: string;
  nickname?: string;
  // ⚠️ 容量**不**存在账号上。这里曾经有 storageUsed / storageTotal 两个字段，但从来
  // 没有人往里写真实值（导入会话时只填 0），界面读了就只能显示 "- / -"，一度被迫把
  // 「已用/总容量」整块从侧栏删掉。现在改为主进程按需去读（`account:info` →
  // `electron/providerQuota.ts`），渲染层存在内存里 —— 落盘的容量数字下次启动会先以
  // 过期的旧值出现，而那比空着更容易误导。别再把它们加回来。
  status: "connected" | "expired" | "error";
  createdAt: string;
  updatedAt: string;
};

/**
 * 一个云盘账号的容量占用。单位**一律是字节** —— 移动云盘那类以 MB 返回的，
 * 在 `electron/providerQuota.ts` 里就换算好了，界面不需要再关心单位。
 *
 * 读不到容量时整条为 `null`（而不是 `{total:0,used:0}`）：0 会让容量条显示成
 * "已用 0 B / 共 0 B"，看着像盘是空的，而真相是接口没给。
 */
export type AccountStorage = {
  /** 总容量（字节）。 */
  total: number;
  /** 已用容量（字节）。允许大于 `total`（超额占用），界面自行处理。 */
  used: number;
};

/**
 * 账号的会员等级，显示在「当前账号」卡片上。
 *
 * 与容量同理：**不落盘**（`Account` 上没有会员字段），主进程每次按需去读 —— 会员是会
 * 到期、会续费的，落盘的等级下次启动就会以过期值出现。
 *
 * 等级只在各家自己的枚举里成立，所以这里归一成有限的几档；**认不出来的枚举一律落到
 * `unknown` 并把原始 code 带出来**，绝不猜成"会员"或"非会员"。
 */
export type MembershipKind = "none" | "vip" | "svip" | "trialVip" | "trialSvip" | "unknown";

export type AccountMembership = {
  kind: MembershipKind;
  /** 界面直接显示的中文等级名（如「超级会员」「体验超级会员」）。 */
  label: string;
  /** 接口给的原始等级码（如 `EXP_SVIP`、`svip.8t`），悬停说明与排查用。 */
  code?: string;
  /** 到期时间（毫秒时间戳）。接口给了才带（百度不给）。 */
  expiresAt?: number;
};

export type RemoteItem = {
  id: string;
  accountId: string;
  parentId: string | null;
  name: string;
  type: "file" | "folder";
  size?: number;
  modifiedAt?: string;
  providerMeta?: Record<string, string>;
};

export type OperationTarget = {
  accountId: string;
  providerId: ProviderId;
  parentId: string;
  parentPath: string;
};

export type TaskType = "upload" | "transfer" | "share";
export type TaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "retrying"
  | "succeeded"
  | "partial_failed"
  | "failed"
  | "canceled"
  // Set at startup for any task that was still queued/running when the previous
  // process died. The transfer loop lives in the renderer, so a restarted app
  // cannot keep it alive; marking it interrupted is what stops the task centre
  // from showing a frozen "running" row that is not actually doing anything.
  | "interrupted";

/**
 * One destination of one file inside a persisted transfer plan.
 *
 * `status` is the resume primitive: a file is done only when every one of its
 * targets is `succeeded`, so a restart can re-run just the destinations that
 * did not finish instead of downloading the whole file list again.
 */
export type TaskPlanTarget = OperationTarget & {
  status: "pending" | "succeeded" | "failed";
  message?: string;
};

/**
 * One source file of a transfer, with the folder ids resolved for every target.
 *
 * The plan is written to disk before the first byte is downloaded so a restart
 * has everything it needs (source file ids, resolved destination folder ids) to
 * continue. Directory expansion and target folder creation happen once, when the
 * plan is built, and are never repeated on resume.
 */
export type TaskPlanFile = {
  id: string;
  sourceAccountId: string;
  sourceProviderId: ProviderId;
  name: string;
  size?: number;
  sourceFile: RemoteItem;
  targets: TaskPlanTarget[];
  /**
   * Local-upload plans only: the file on disk that has to be pushed to
   * `targets`. A transfer reads its bytes from the source provider instead, so
   * the field is absent there. Storing it makes a dropped folder resumable
   * across a restart — the plan is on disk before the first byte is read.
   */
  localPath?: string;
  /** Local-upload plans only: remote folder for this file, relative to the drop root ("" = the opened folder). */
  relativeDir?: string;
};

export type Task = {
  id: string;
  type: TaskType;
  status: TaskStatus;
  title: string;
  source?: string;
  targets: OperationTarget[];
  progress: number;
  errorCount: number;
  createdAt: string;
  updatedAt: string;
  /** Persisted work list; only present for transfer tasks. */
  plan?: TaskPlanFile[];
  /** Directories that could not be expanded when the plan was built. */
  planFailures?: number;
};

export type ShareResult = {
  id: string;
  taskId: string;
  accountId: string;
  providerId: ProviderId;
  fileId: string;
  fileName: string;
  url?: string;
  password?: string;
  status: "succeeded" | "failed" | "unsupported";
  error?: string;
};

export type ShareRecord = {
  id: string;
  accountId: string;
  providerId: ProviderId;
  fileName: string;
  url?: string;
  password?: string;
  viewCount?: number;
  createdAt?: string;
  /** 明确的到期时刻（ISO）。服务端没给具体时刻时为空。 */
  expiresAt?: string;
  /** 到期语义：dated=有明确到期时刻；permanent=服务端标为长期/永久有效；unknown=接口没提供。 */
  expiresKind?: "dated" | "permanent" | "unknown";
  /** 服务端标的是"长期"策略、但仍给了硬性到期时刻（百度：长期 = 创建时间 + 365 天）。 */
  expiresLongTerm?: boolean;
  status: "active" | "expired" | "canceled" | "unknown";
};

/**
 * 「一键取消失效分享」的一次批量目标：**同一个账号**下的一批分享 ID。
 *
 * 按账号分组的理由在实现里：阿里/夸克的会话恢复要独占隐藏窗口导航（单次 1~2 秒），
 * 逐条调用就得为每条分享重新导航一遍；按账号归组后一次 IPC 只恢复一次。
 */
export type ShareCancelTarget = {
  providerId: ProviderId;
  accountId: string;
  shareIds: string[];
};

/** 批量取消的结果：逐条记成功与失败，失败带接口原文（界面交给 diagnose() 翻译）。 */
export type ShareCancelOutcome = {
  canceled: Array<{ accountId: string; shareId: string }>;
  failures: Array<{ accountId: string; providerId: ProviderId; shareId: string; message: string }>;
};

/**
 * 一条分享链接的健康度四态。
 *
 *   - `alive`    ：确定可访问，且（能查到时）内容完整 —— 没有任何被过滤/隐藏的文件。
 *   - `degraded` ：链接本身存在（=alive），但部分内容被过滤/隐藏，接收方看到的是不完整目录。
 *   - `dead`     ：只命中确定性错误码（分享不存在/已失效/被删）。
 *   - `unknown`  ：拿不准 —— 网络异常、超时、未知错误码、字段缺失都归这里，绝不是"链接有问题"。
 *
 * 铁律：判 `alive`/`degraded`/`dead` 只命中**确定性**信号；畸形输入永远归 `unknown`。
 */
export type ShareHealthVerdictKind = "alive" | "degraded" | "dead" | "unknown";

/**
 * 单次探测的归一结果（编排层返回给渲染层的单位）。
 *
 * `verdict` 只在接口明确给出结论时为 alive/degraded/dead；任何网络异常、超时、未知错误码、
 * 字段缺失都归 `unknown`（`unknown` 是"暂时查不出来"，不是"链接有问题"）。
 */
export type ShareHealthResult = {
  providerId: ProviderId;
  accountId: string;
  /** 分享记录的主键（可能不是 URL token，仅作结果归位用）。 */
  shareId: string;
  verdict: ShareHealthVerdictKind;
  /** 判定直接原因（中文，界面可显示 / 悬浮）。 */
  reason: string;
  /** 接口回的原始错误码 / 状态码，悬浮排查用；接口没回就是 undefined。 */
  providerCode?: string;
  /** degraded 时命中的被过滤/隐藏文件数；没探到就不带。 */
  filteredCount?: number;
  /** degraded 时被过滤/隐藏的文件清单（名称 + 可选大小）；没探到就不带。 */
  filteredFiles?: { name: string; size?: number }[];
  /**
   * 提取码是否正确。`true` = 接口确认提取码正确；`false` = 接口给出**确定性**的"提取码错误"标志；
   * `null`/缺省 = 探不到（接口要么不校验提取码、要么没给可辨识的码错标志），界面按"未校验"显示。
   * 铁律：只有确定性码错标志才判 `false`，拿不准一律 `null`。
   */
  passcodeOk?: boolean | null;
  /** 单次探测耗时（毫秒）。 */
  latencyMs?: number;
  /** 探测完成时刻（ISO）。 */
  checkedAt: string;
};

/** 一次健康度检查的目标：一条分享链接。url/passcode 缺失时仍能跑，但趋向 unknown（不误伤）。 */
export type ShareHealthCheckTarget = {
  providerId: ProviderId;
  accountId: string;
  shareId: string;
  url?: string;
  passcode?: string;
};

export type AppState = {
  accounts: Account[];
  files: RemoteItem[];
  shareQueue: RemoteItem[];
  transferQueue: RemoteItem[];
  tasks: Task[];
  shareResults: ShareResult[];
};

/* ================================================================ 闲管家同步 */

/**
 * 闲管家（goofish.pro）「发货设置」里的一条记录。
 *
 * 它就是「发货设置 → 发货附言」那个输入框背后的东西：`postscript` 即发货附言原文。
 * 注意 `consignId` 和 `productId` 是两个不同的 id，写入时必须同时带上 ——
 * `postscript/save` 是按 `consign_id` 定位、按 `product_id` 校验归属的。
 */
export type XgjConsign = {
  consignId: number;
  productId: number;
  /** 商品标题（闲管家侧的原样文本，界面直接显示）。 */
  title: string;
  /** 发货附言原文。读接口必须带 `show_postscript`，否则这一项恒为空串。 */
  postscript: string;
  /** 服务端记录的最后修改时间（原样字符串，格式由对方决定，不解析）。 */
  modifyTime?: string;
};

/**
 * 闲管家的连接状态。
 *
 * - `unknown`：还没探过（首次进入界面时的默认值）。
 * - `logged-out`：分区里没有 `access_token`，需要打开登录窗口。
 * - `ready`：有登录态，且最近一次接口调用是通的。
 * - `blocked`：**有登录态，但请求被「安全验证失败」拦下**。这不是登录问题，
 *   而是闲管家的签名 WASM 认出了自动化环境（详见 `electron/xgjSync.ts` 顶部注释）。
 *   把它单独列一档，是为了不把这种情况误报成"请重新登录"——重登一百次也没用。
 */
export type XgjConnectionState = "unknown" | "logged-out" | "ready" | "blocked";

export type XgjStatus = {
  state: XgjConnectionState;
  /** 界面上直接显示的一句话。 */
  message: string;
  /** 闲管家侧的登录名（读得到才有）。 */
  userName?: string;
  /** 最近一次成功读到发货设置的时间（ISO）。 */
  lastReadAt?: string;
};

/**
 * 一条「发货附言里的某段链接该从哪儿取」的规则。
 *
 * 例如 `{ key: "baidu", label: "百度云", providerId: "baidu", keyword: "MobaXterm" }`
 * 表示：在百度网盘的「我的分享」里，找文件名含 `MobaXterm` 的那条分享，
 * 用它的链接填进模板的 `{baidu}`、用它的提取码填 `{baidu_pwd}`。
 */
export type XgjSourceRule = {
  /** 模板占位符前缀，`baidu` → `{baidu}` / `{baidu_pwd}`。 */
  key: string;
  /** 界面上的名字。 */
  label: string;
  providerId: ProviderId;
  /** 分享文件名里**包含**这个词就算命中（空串 = 该网盘任意一条分享，不推荐）。 */
  keyword: string;
};

export type XgjSyncConfig = {
  /** 发货附言模板，`{key}` 会被链接替换。 */
  template: string;
  sources: XgjSourceRule[];
  /**
   * 要同步的商品 `product_id`，**显式白名单**。
   *
   * 空数组 = 一个都不选（不是"全部"）：这个功能的落点是把文本写进外部系统，
   * "没勾选"必须是"什么都不做"，否则用户在界面上取消勾选反而会把所有商品的附言
   * 刷成同一段话。要同步全部就走界面上的「全选」，那会把 id 一个个填进来。
   */
  productIds: number[];
};

/** 一次写入请求里的一项（界面算出计划后交给主进程执行）。 */
export type XgjApplyItem = {
  consignId: number;
  productId: number;
  title: string;
  postscript: string;
};

/** 批量写入的结果：逐条记成功与失败，失败的带接口原文。 */
export type XgjApplyOutcome = {
  written: Array<{ consignId: number; productId: number; title: string }>;
  failures: Array<{ consignId: number; productId: number; title: string; message: string }>;
  /** 写完（或写失败）之后的最新连接状态，界面据此更新顶部的状态卡。 */
  status: XgjStatus;
};

/**
 * 闲管家「销售中」列表里的一个商品。
 *
 * 与 `XgjConsign` 的区别很重要：`XgjConsign` 是**已经配好发货设置**的记录，
 * 而这里列的是**正在卖的商品**——其中一部分根本还没配过发货设置（`consignId === 0`）。
 * 对没配过的商品，闲管家的 `postscript/save` 没有 `consign_id` 可定位，**写不进去**；
 * 界面上必须把这种商品标出来并引导去闲管家配置，不能给一个点了没用的写入入口。
 */
export type XgjProduct = {
  productId: number;
  title: string;
  /**
   * 「买家付款后发货」那条设置的 id。
   * `0` = 这个商品还没配过卖家付款后发货（哪怕它正在卖）。
   */
  consignId: number;
  /** 这条设置的发货附言（没配过就是空串）。读接口必须带 `show_postscript`。 */
  postscript: string;
  /** 服务端记录的最后修改时间（原样字符串，不解析）。 */
  modifyTime?: string;
  /**
   * 闲鱼号授权 id —— 「复制发货设置」（`/v1/kami/consign/copy`）的必填字段，
   * 每个商品挂在哪个闲鱼号下面。未设置发货的商品也要靠它 + `itemId` 定位。
   */
  authorizeId: number;
  /** 闲管家里的商品 item id，`copy` 接口的必填字段（与 `productId` 不同源）。 */
  itemId: number;
  /** 规格 id；单规格商品恒为 0。 */
  productSku: number;
};

/**
 * 「复制发货设置」的结果：把一个已配置商品的整套发货设置（发货方式、卡种、附言…）
 * 原样复制到勾选的、还没设置发货的销售中商品上（接口：`POST /v1/kami/consign/copy`，
 * 就是闲管家页面里「复制 / 粘贴设置」按钮走的同一个接口）。
 *
 * 失败同样**用返回值表达**，理由与 `XgjReadResult` 相同。
 */
export type XgjCopyOutcome = {
  /**
   * 复制成功的商品（`newConsignId` 是闲管家新建的那条设置的 id）。
   * `postscriptApplied` 为 false = 设置复制过去了、但附言模板没写进去（单独失败），
   * 界面要提醒用户去左栏对它跑一次普通同步。
   */
  written: { productId: number; title: string; newConsignId: number; postscriptApplied: boolean }[];
  /** 请求发出去了但被拒绝的。 */
  failures: { productId: number; title: string; message: string }[];
  /** 没发请求就跳过的（已配置过 / 不在销售中列表 / 缺 authorize_id）。 */
  skipped: { productId: number; title: string; reason: string }[];
  status: XgjStatus;
};

/**
 * 闲管家「发货设置」列表的筛选条件 —— 就是页面上那一排 tab。
 *
 * ⚠️ **两种筛选不在同一个字段上**（2026-09-14 从线上 bundle 里挖出来的，
 * `views/storage/kam/consign-setting/list/index.vue`）：
 *
 *   - 「已设置-买家付款后发货 / 收货后赠送 / 好评后赠送」→ `send_type: 1 | 2 | 3`
 *   - 「销售中 / 待发布 / 售出下架 / 手动下架」→ `product_status: 22 | 21 | 23 | 31`
 *
 * tab 的取值本身是混在一起的一列数（1、2、3、21、22、23、31），页面靠
 * "这个值在不在 [1,2,3] 里" 决定塞进哪个字段。**传错字段接口不报错**，
 * 只会安静地把结果筛成空列表 —— 所以这里把两个常量分开写死。
 */
export const XGJ_SEND_TYPE_PAID = 1;
export const XGJ_PRODUCT_STATUS_ON_SALE = 22;

/**
 * 读发货设置的结果。
 *
 * 与 `account:info` 一样**用返回值表达失败而不是抛异常**：登录态没了、被安全校验拦下、
 * 页面没加载起来，都是这条链路上的正常分支，界面要给不同的指引（重新登录 / 不是登录问题），
 * 用异常表达只会让每个调用点都写一遍 try/catch 再猜原因。
 */
export type XgjReadResult =
  | {
    ok: true;
    /** 已设置「买家付款后发货」的记录 —— 这是**唯一可写入**的那一列。 */
    consigns: XgjConsign[];
    /** 「销售中」的商品（含还没配过发货设置的）。读不到时为空数组 + `productsError`。 */
    products: XgjProduct[];
    /**
     * 销售中列表单独失败时的原因。
     *
     * 拆成一条独立信息、而不是让整次读取变 `ok: false`：销售中列表是**补充信息**，
     * 它没读到不该把已经拿到的发货设置一起判死（用户会以为连登录都掉了）。
     */
    productsError?: string;
    status: XgjStatus;
  }
  | { ok: false; message: string; status: XgjStatus };

/**
 * 闲管家登录窗口推给界面的一帧画面。
 *
 * 为什么需要它：云桥的登录窗口其实是 **Playwright 里的一个无头页面** —— 桌面端和
 * Docker 端用的是同一套 `pwWindow` facade（见 `electron/pwWindow.ts`），
 * `BrowserWindow.show()` 只是一次空事件，**根本没有屏幕可以显示它**。所以"打开登录
 * 窗口"必须变成"把窗口里的画面推给界面"，走四家网盘二维码登录同一条路。
 *
 * 两种 `kind` 的用途**不能混**：
 *   - `qr`：二维码元素的**自然像素**（无损 PNG + 补白静默区），只有它扫得上；
 *   - `page`：整页截图（重采样后的图），只用来"看见窗口里发生了什么"、并作为点击
 *     画面的坐标来源 —— 拿它去扫必然失败（截图会把二维码的二值边缘洇成灰阶）。
 */
export type XgjLoginFrame = {
  kind: "qr" | "page";
  /** `data:image/png;base64,...` */
  image: string;
  /** 仅 `kind === "page"`：截图对应的视口尺寸，界面按它把点击坐标换算回页面坐标。 */
  width?: number;
  height?: number;
  /** 二维码已失效（页面盖上了"已失效"遮罩）时为真 —— 界面据此提示正在自动刷新。 */
  expired?: boolean;
};

/**
 * 界面对着登录画面发回来的操作。
 *
 * 走的是 `pwWindow` 的**可信输入**原语（CDP 真实鼠标/键盘通道），不是页面里的
 * `el.click()` —— 后者 `isTrusted === false`，闲管家登录页的 Vue 表单不会认。
 */
export type XgjLoginInput =
  | { type: "click"; x: number; y: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string };
