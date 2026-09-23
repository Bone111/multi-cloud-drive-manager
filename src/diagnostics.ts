/**
 * 把一条提示/报错翻译成「发生了什么 + 为什么 + 怎么办」。
 *
 * 界面里几乎每个 catch 都只说了一句"失败"，用户看到的是结果而不是原因。
 * 所有面向用户的文案都要经过这里，原因与处理建议集中维护，纯函数、可测试。
 *
 * 规则顺序敏感：越具体的规则越靠前，兜底规则永远在最后。
 */

export type NoticeKind = "success" | "info" | "warn" | "error";

export type Diagnosis = {
  /** 稳定标识，便于在测试里断言命中了哪条规则。 */
  code: string;
  kind: NoticeKind;
  /** 一句话说清发生了什么。 */
  title: string;
  /** 为什么会出问题。 */
  why?: string;
  /** 用户下一步该做什么。 */
  fix?: string;
  /** 触发这条诊断的原始文案，供「原文」一行展示。 */
  detail?: string;
};

export type Notice = Diagnosis & {
  id: string;
  at: number;
  /**
   * 这条提示是哪个账号引起的。
   *
   * 只有登录态失效类提示会带：账号一旦恢复连接，界面就要按它把旧提示清掉
   * （见 src/sessionHealth.ts 的 dropAccountNotices）。不带 accountId 的提示
   * 不受账号状态变化影响。
   */
  accountId?: string;
};

/** 提示卡片的标题词。界面与「复制排查说明」共用一套，避免同一个错误有两种叫法。 */
export const NOTICE_KIND_LABEL: Record<NoticeKind, string> = {
  success: "完成",
  info: "提示",
  warn: "需要注意",
  error: "出错了",
};

type Rule = { code: string; kind: NoticeKind; test: RegExp; title: string; why?: string; fix?: string };

/** 成功/进行中的口吻，用于把"已上传 401 个文件"这类文案和 HTTP 401 区分开。 */
const POSITIVE_PREFIX = /^(已|成功|正在|开始|完成|本次|共)/;
/** 出现这些词就说明不是一条纯粹的好消息，不能走成功捷径。 */
const ERROR_WORDS = /失败|错误|异常|无法|不能|不允许|拒绝|超时|未返回|未确认|未完成|不存在|已失效|已过期|不支持|中断|超出|超过|达到|冲突|损坏|权限|风控|缺少|没有/;

/** 四家网盘统一只支持这四个时长，界面上不要出现别的值。 */
const SHARE_DAY_HINT = "四家网盘都只接受 永久 / 1 天 / 7 天 / 30 天这几个时长，其它值会被服务端直接拒绝。其中中国移动云盘只开放 永久 / 1 天 / 7 天，选 30 天会被它拒绝。";

const RULES: Rule[] = [
  {
    code: "bridge-missing",
    kind: "error",
    test: /接口未加载|接口未就绪|应用接口未加载|文件列表接口未加载|转存接口未加载|账号验证接口未加载|文件扫描接口未加载/,
    title: "桌面端内部通道没有就绪",
    why: "界面的请求需要通过主进程转发，这次调用没有找到已注册的处理器。通常是后台代码改过但没有重新编译，或上一次退出时进程没退干净。",
    fix: "完全退出应用（含托盘图标）后重新打开。仍然报错就重新执行一次构建。",
  },

  {
    // ⚠️ 必须排在 session-expired **前面**：139 失效时抛的正是"移动云盘登录已失效，请重新登录（…）"，
    // 被下面那条通用规则吃掉的话，会给出"去扫码"的修复建议——而 139 根本没有扫码入口了。
    code: "yun139-credential-invalid",
    kind: "warn",
    test: /移动云盘登录已失效|暂无权限|无法识别这段凭据|请先粘贴中国移动云盘的授权凭据|缺少手机号/,
    title: "中国移动云盘这条授权凭据不能用了",
    why: "移动云盘不开扫码 / 短信，登录靠你在浏览器里复制的那条 authorization（令牌最后一段就是它的过期毫秒）。在别处重新登录、或风控命中，都会让这条凭据提前作废；只复制到半条（例如只给了 auth_token）同样拼不出可用凭据。",
    fix: "重新在浏览器登录 yun.139.com，开发者工具 → 应用 → Cookie 里复制 authorization 的值（或整条 Cookie），回「账号池」点「重新登录」粘贴一次即可。已经在复制的请确认复制的是整条 Cookie，而不是单独一个 auth_token。",
  },

  {
    code: "session-expired",
    kind: "warn",
    test: /登录.{0,6}(失效|过期)|重新登录|令牌不存在|令牌已过期|accesstokeninvalid|unauthori[sz]ed|未登录|not.?login/i,
    title: "这个账号的登录状态已经失效",
    why: "网盘的会话凭据有有效期，长期没使用、在别处重新登录、或风控命中都会让旧凭据作废，之后所有请求都会被拒。",
    fix: "到「账号池」找到该账号点「重新登录」：百度 / 阿里 / 夸克会打开扫码窗口，中国移动云盘则是粘贴一次新的授权凭据。任务的进度都保存在本机，恢复后可以直接继续。",
  },

  {
    code: "aliyun-share-page-no-login",
    kind: "warn",
    // ⚠️ 这条规则必须排在 session-expired 的**匹配范围之外**：它说的不是账号失效。
    test: /官方分享页没有进入登录态/,
    title: "阿里云盘的官方分享页这次没有进入登录态",
    why: "阿里的分享记录只能由它自己的网页发出的请求读到（直连接口会被按客户端版本挡回），而网页的登录态存在页面自己的存储里。页面重新加载的那一刻如果令牌没跟上，就会被重定向到登录页，这一次自然读不到记录。这不代表账号失效——同一账号的文件列表、下载、上传走的是另一套凭据，所以账号池里它仍然是「已连接」。",
    fix: "点「刷新官方记录」再试一次即可（程序自己也会补一次令牌重试）。如果每次都失败，再到账号池对这条账号点一次「重新验证」。",
  },

  {
    code: "device-limit",
    kind: "warn",
    // 「登录设备数已满」是四家共有的**账号状态**：阿里会因此把网页顶到 `/drive/exceed`
    // （分享请求永远发不出），其它家则在登录页 / 提示条里直接写出来。
    // ⚠️ 后端的识别入口只有一个：electron/browser.ts 的 `deviceLimitPattern`；
    // 这里的匹配范围必须与它对齐 —— 后端识别到了、界面翻译不出来，用户就只剩一句原文。
    test: /登录设备数已达上限|超出最多允许同时登录的设备数|登录设备超限|设备数已达上限|设备数量已达上限|已达设备上限|同时登录的设备数|登录设备数已满|设备数量已满/,
    title: "这个账号的登录设备数已经满了",
    why: "网盘对同时登录的设备数量有上限（阿里云盘非会员是 10 台）。阿里认的「设备身份」是官方网页自己存在浏览器里的一个编号，云桥以前每重建一次浏览器档案（容器重启、崩溃自愈重启）都会被网页当成一台新设备，攒满之后云端就会拦下这次操作：阿里把网页顶到「登录设备超限」页（于是分享记录永远读不到），其它家则直接在登录页或提示里写明。这不是账号失效——同一个账号的文件列表、上传、转存走的是另一套凭据，仍然是好的。",
    fix: "到该网盘（手机 App 或网页版）的「设置 → 设备管理 / 登录设备」里，把不再使用的设备退出登录——重点是旧的「Chrome浏览器 Windows网页版」那几条（云桥历次开网页留下的，退掉它们不影响其它功能；手机/平板那台要留着）。云桥现在会一直复用同一个设备身份，所以清理一次之后不会再变多。",
  },

  {
    code: "missing-file-id",
    kind: "warn",
    test: /缺少云盘文件 ID|缺少.*文件 ID/,
    title: "拿不到这个文件在云盘里的真实 ID",
    why: "当前列表来自本机缓存，或者云盘这次没在列表里返回文件标识，所以无法定位到具体对象。",
    fix: "点右上角刷新，让列表重新从云端拉取一次再操作。",
  },

  {
    code: "name-conflict",
    kind: "error",
    test: /已存在同名文件|同名文件/,
    title: "目标位置已经有同名文件",
    why: "四家网盘在写入时都不允许同目录下的重名冲突，部分接口会直接拒绝而不是自动改名。",
    fix: "先改掉本机文件的名字，或到云盘里把同名文件改名 / 移走后再上传。",
  },

  {
    code: "listing-lag",
    kind: "info",
    test: /列表暂未确认|暂未确认|未确认创建目录|列表有延迟|稍后才显示|未确认复制|数量未增加/,
    title: "云盘还没把结果返回给列表",
    why: "写操作是成功的，但云盘的目录索引有秒级到十几秒的可见性延迟，刷新时还可能读到旧的一版。",
    fix: "等几秒再刷新一次即可，不需要重新执行操作。",
  },

  {
    code: "share-daily-limit",
    kind: "warn",
    test: /SharelinkCreateExceedDailyLimit|当日.{0,4}上限|每日.{0,4}上限|今日.{0,4}已|超出.{0,4}上限/,
    title: "这个账号今天的分享条数已经用满",
    why: "阿里云盘对单账号每天新建的分享链接条数有硬性上限（实测只有个位数），到点后接口会一直返回拒绝。",
    fix: "换一个同网盘账号继续分享，或等到第二天额度重置。已生成的链接不受影响。",
  },

  {
    code: "share-forbidden",
    kind: "warn",
    test: /Forbidden|该位置不支持|不支持在此位置|位置不支持/,
    title: "这个位置不允许创建分享",
    why: "部分网盘把「备份盘 / 相册」等特殊空间设为不可分享，只有「我的文件 / 资源库」里的内容才能生成链接。",
    fix: "把文件移动到资源库或我的文件后再分享；如果账号分享额度已满，也会返回同样的拒绝。",
  },

  {
    code: "rapid-proof",
    kind: "info",
    test: /RapidProofNeed/,
    title: "秒传校验被服务端驳回，已回退为完整上传",
    why: "秒传依赖服务端已有同哈希文件，当该文件被其它账号删除或标记不可复用时，服务端会要求重新传一遍。",
    fix: "不用处理，程序已经改用完整上传继续。速度会变慢，但结果一致。",
  },

  {
    code: "share-days",
    kind: "error",
    test: /180|只支持.*天|时长不支持|有效期/,
    title: "这个分享时长网盘不接受",
    why: SHARE_DAY_HINT,
    fix: "改回 永久 / 1 天 / 7 天 / 30 天其中之一（中国移动云盘没有 30 天）。界面不会帮你悄悄改成别的值。",
  },

  {
    code: "download-size-limit",
    kind: "warn",
    // ⚠️ 必须排在 http-403 / download-rejected 之前：这类失败的表现是"接口成功但没给直链"，
    // 文案里带"未返回下载链接"，很容易被通用规则吞掉，用户就只看到一句"失败"。
    test: /下载大小上限|单文件下载大小限制|download file size limit|23018|超过了账号的下载/,
    title: "这个文件超过了该账号的下载大小上限",
    why: "阿里云盘对非会员只发放 100 MB 以内文件的下载直链（接口回 200 但 url 为空，实测 88.4 MB 可以、240.3 MB 不行）；夸克对免费 / 体验账号的限制更低，约 50 MB 起就取不到直链（实测 49.9 MB 可以、53.2 MB 被拒）。跨网盘转存必须先在本机把文件完整下载下来，所以这一步绕不过去——和网速、登录状态、文件内容都无关。",
    fix: "① 用该网盘的官方客户端单独下载这个文件（客户端不受这个上限约束）；② 如果只是要在同一个网盘内挪动，用「复制」，同盘复制不经过本机；③ 开通会员后重试。",
  },

  {
    code: "download-rejected",
    kind: "warn",
    test: /31045|31326|直链.*(?:失效|拒绝)|下载被拒/,
    title: "网盘拒绝了下载请求",
    why: "百度对直链下载同时校验登录 Cookie 和客户端标识，非会员、异地登录或触发风控的会话会被拦截，同一个链接换个文件也可能表现不同。",
    fix: "重新登录该账号后重试；大文件建议避开高峰时段。",
  },

  {
    code: "cookie-mismatch",
    kind: "warn",
    test: /errno["\s:：]*-6|=-6\b/,
    title: "带过去的 Cookie 不是这个域名的",
    why: "同名 Cookie 可能同时存在于网盘域和登录域，取错了那一份，网盘就会认为未登录并返回 -6。",
    fix: "重新登录该账号，让程序用一份完整的会话重新发起请求。",
  },

  {
    code: "http-401",
    kind: "warn",
    test: /HTTP\s*401\b|状态码\s*401\b/,
    title: "网盘认为这次请求没有登录",
    why: "请求带上的凭据已过期，或这次调用没走到正确的域名上。",
    fix: "重新登录该账号后重试。",
  },

  {
    code: "http-403",
    kind: "warn",
    test: /HTTP\s*403\b|状态码\s*403\b|403\s*Forbidden/,
    title: "网盘明确拒绝了这次操作",
    why: "常见原因是：该文件或目录不允许分享 / 下载、账号额度已满、或触发了频率限制。",
    fix: "先确认这类内容在官方客户端里能正常操作；如果官方也不行，就是平台限制，不是本工具的问题。",
  },

  {
    code: "http-429",
    kind: "warn",
    test: /HTTP\s*429\b|状态码\s*429\b|too many requests|请求过于频繁/i,
    title: "请求太频繁被限流了",
    why: "短时间内发起了太多请求，网盘启动了临时频率保护。",
    fix: "等 1 到 5 分钟再试，并把批量操作拆小一些。",
  },

  {
    code: "http-5xx",
    kind: "warn",
    test: /HTTP\s*5\d\d\b|状态码\s*5\d\d\b|服务(?:器)?(?:异常|不可用)|bad gateway|gateway time-?out/i,
    title: "网盘服务端自己出错了",
    why: "这是对方接口的临时故障，和本机的登录状态、文件内容都无关。",
    fix: "过几分钟重试即可。任务进度已保存，可以直接点「继续」。",
  },

  {
    code: "no-quota",
    kind: "error",
    test: /空间不足|容量不足|存储空间不足|空间已满|配额不足/,
    title: "目标网盘剩余空间不够",
    why: "云盘在写入前会校验剩余容量，不足时直接拒绝，不会写入半个文件。",
    fix: "到该网盘清理一些文件，或把目标换成其它账号。",
  },

  {
    code: "throttled",
    kind: "info",
    test: /限速|速度限制|下载速度/,
    title: "正在被网盘限速",
    why: "限速是按账号下发的，随时间段浮动，换客户端、换分片大小都绕不过去。",
    fix: "非高峰时段通常更快。任务可以挂着慢慢跑，暂停后进度会保留。",
  },

  {
    code: "network",
    kind: "error",
    test: /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network error|网络(?:错误|异常|不可达)|请求超时|连接超时|TimeoutError|aborted/i,
    title: "网络连接中断了",
    why: "请求在传输过程中被断开，可能是本机网络抖动、代理 / VPN 切换，或对方服务端主动断链。",
    fix: "确认网络可用后点「继续」，任务只处理没完成的部分，不会从头再来。",
  },

  {
    code: "local-file-lost",
    kind: "error",
    test: /已从本机移动或删除|本地路径|没有读取到拖入文件/,
    title: "读不到源文件的本地路径",
    why: "上传需要先在本机读到文件才能计算哈希，文件被移动、改名、删除，或者拖进来的内容没有携带真实路径时就会失败。",
    fix: "把文件重新拖入一次，或改用「上传」按钮选择文件。",
  },

  {
    code: "nothing-to-upload",
    kind: "info",
    test: /没有可上传的文件/,
    title: "拖入的内容里没有可上传的文件",
    why: "这次拖拽只带进来了空文件夹或非文件对象。",
    fix: "重新拖入包含文件的目录。空文件夹不会在云盘里创建。",
  },

  {
    code: "task-timeout",
    kind: "warn",
    test: /任务超时|任务状态未完成|超时（|超时\(/,
    title: "这一步在云盘侧处理超时",
    why: "复制、移动这类操作在云端是异步任务，网盘长时间没有把任务推进到完成状态，本机会先判定超时并放弃等待。",
    fix: "稍后重试一次；如果反复超时，把批量操作拆小一些。已经成功的项目不会重复处理。",
  },

  {
    code: "wrong-target",
    kind: "warn",
    test: /不同于源文件的目标网盘|来自其他网盘或账号|请先连接一个不同于/,
    title: "目标网盘和来源是同一个账号",
    why: "同账号内的同内容复制走的是网盘的复制接口；跨账号搬运必须经过本机中转，两者不能混用。",
    fix: "选择另一个已登录的网盘账号作为目标；如果只是想在同账号内复制，直接用「复制 / 粘贴」。",
  },

  {
    code: "no-account",
    kind: "warn",
    test: /请先登录|请先选择已登录|尚未登录|未登录|没有已登录|没有可用的目标账号/,
    title: "还没有可用的账号",
    why: "所有云端操作都必须带上一个真实登录的账号，本机不会伪造登录态。",
    fix: "到「账号池」添加账号：百度 / 阿里 / 夸克扫码一次，中国移动云盘粘贴一次授权凭据，之后都会自动复用。",
  },

  {
    code: "share-name-blocked",
    kind: "warn",
    test: /名称含敏感词|含敏感词/,
    title: "这个文件名被网盘的风控拦下了",
    why: "分享链接的标题会先过一遍内容风控。文件名里出现敏感词时，网盘会直接拒绝创建分享，而不是换个名字继续（中国移动云盘用错误码 9470 / 200000767 / 200000768 表示这种情况）。",
    fix: "把文件（或所在文件夹）改成不含敏感词的普通名字后再分享。",
  },

  {
    code: "share-file-missing",
    kind: "warn",
    test: /文件（夹）不存在|该文件不存在/,
    title: "要分享的内容在网盘里已经找不到了",
    why: "创建分享时网盘会按文件 ID 再查一次。文件被删除、被移走、或列表里的 ID 已经过期（例如刚上传完还没同步）都会得到这个结果（中国移动云盘返回错误码 200000400）。",
    fix: "刷新一次文件列表，确认文件确实还在，再重新发起分享。",
  },

  {
    code: "share-no-url",
    kind: "warn",
    test: /未返回官方分享链接|未返回分享链接|未返回链接|没有返回链接/,
    title: "云盘没有返回分享链接",
    why: "接口这次成功返回了，但响应里没有链接字段。常见原因是该文件被风控拦截、这种内容不允许分享，或账号的分享额度已经用满。",
    fix: "先确认这个文件在官方客户端里能否正常分享；如果官方也失败，属于平台限制，不是本工具的问题。",
  },

  {
    code: "nothing-selected",
    kind: "info",
    test: /请先勾选|请先选择文件|剪贴板为空|列表为空|记录为空|没有可复制|没有可清除|没有可继续|没有运行中/,
    title: "还没有选中要处理的内容",
    why: "这一步需要一个操作对象才能继续。",
    fix: "在列表里勾选文件，或先在文件管理里把内容加入对应的列表。",
  },

  {
    code: "folder-unreadable",
    kind: "error",
    test: /源目录读取失败|目录.{0,10}转存失败|展开.{0,6}目录/,
    title: "有一层目录没能读出来",
    why: "转存前需要递归展开源目录，其中某个子目录的读取被网盘拒绝或超时，该目录下的内容会被跳过。",
    fix: "到源网盘里确认该目录还能正常打开，然后单独把这一项重新加入转存。",
  },

  {
    code: "empty-result",
    kind: "warn",
    test: /没有剩余可继续|没有保存可续传|需要重新发起/,
    title: "这个任务没有可续传的记录了",
    why: "续传依赖本机保存的逐文件清单，这次任务在写清单之前就结束了，只能重新发起。",
    fix: "重新执行一次这项操作即可。",
  },
];

function textOf(input: unknown): string {
  if (input instanceof Error) return input.message;
  if (typeof input === "string") return input;
  if (input === null || input === undefined) return "";
  try {
    return String(input);
  } catch {
    return "";
  }
}

/** 判断是否为「登录态失效」类错误：这类失败要把账号标成过期并引导重新登录。 */
export function looksLikeSessionError(input: unknown): boolean {
  return /登录.{0,6}(失效|过期)|重新登录|令牌不存在|accesstokeninvalid|unauthori[sz]ed|未登录|HTTP\s*401\b/i.test(textOf(input));
}

/**
 * 丢掉显式为 undefined 的键。
 *
 * 调用方常常只指定其中一个字段（例如只给 kind），其余键是 undefined；
 * 留着它们会在下面的对象展开里把已经匹配到的规则内容覆盖成空。
 */
function cleanOverride(override?: Partial<Diagnosis>): Partial<Diagnosis> | undefined {
  if (!override) return undefined;
  const entries = Object.entries(override).filter(([, value]) => value !== undefined && value !== "");
  return entries.length ? Object.fromEntries(entries) as Partial<Diagnosis> : undefined;
}

/**
 * 把任意提示文案 / 异常翻译成结构化诊断。
 *
 * `override` 用于调用方已经知道更多上下文的情况（例如主动指定这是成功提示）。
 */
export function diagnose(input: unknown, override?: Partial<Diagnosis>): Diagnosis {
  override = cleanOverride(override);
  const text = textOf(input).trim();
  if (!text) {
    return { code: "empty", kind: "info", title: "操作已处理", ...override };
  }

  // 一条纯粹的完成提示不该被文案里的数字（例如"401 个文件"）误判成 HTTP 错误。
  if (POSITIVE_PREFIX.test(text) && !ERROR_WORDS.test(text)) {
    return { code: "done", kind: "success", title: text, ...override };
  }

  for (const rule of RULES) {
    if (!rule.test.test(text)) continue;
    return { code: rule.code, kind: rule.kind, title: rule.title, why: rule.why, fix: rule.fix, detail: text, ...override };
  }

  if (ERROR_WORDS.test(text)) {
    return {
      code: "error-generic",
      kind: "error",
      title: text,
      why: "云盘接口没有按预期返回结果，这次的响应里也没有说明具体原因。",
      fix: "先刷新重试一次；如果反复出现，请把这条提示里的原文留作排查依据。",
      detail: text,
      ...override,
    };
  }

  return { code: "info-generic", kind: "info", title: text, detail: text, ...override };
}

/** 把诊断结果压成一段可复制的文本，便于用户反馈问题时附上。 */
export function formatDiagnosisForClipboard(notice: Notice): string {
  return [
    `【${NOTICE_KIND_LABEL[notice.kind]}】${notice.title}`,
    notice.why ? `原因：${notice.why}` : "",
    notice.fix ? `处理：${notice.fix}` : "",
    notice.detail && notice.detail !== notice.title ? `原文：${notice.detail}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
