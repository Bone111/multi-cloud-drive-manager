import type { ProviderId } from "../electron/types";

/**
 * 界面侧的网盘元数据表。
 *
 * 这里是渲染层唯一的能力来源：界面只展示 `capabilities` 里为 true 的能力，
 * 为 false 的能力连按钮都不出现（而不是点了才弹一句"不支持"）。
 * 与 `electron/providers/index.ts` 的一致性由 tests/providerMeta.test.ts 断言守住。
 */
export type ProviderCapabilitiesView = {
  /** 本机文件上传（含拖拽整个文件夹）。 */
  upload: boolean;
  /** 创建官方分享链接。 */
  share: boolean;
  /** 读取官方"我的分享"记录并取消。 */
  shareRecords: boolean;
  /** 同账号内复制 / 粘贴。 */
  copy: boolean;
  /**
   * 能否查到账号的会员等级（「当前账号」卡上那个标志）。
   * 中国移动云盘为 false —— 官方网页端没有会员查询接口，界面如实说"该网盘不提供"。
   */
  membership: boolean;
  /** 能否做「分享链接健康度检查」（主动探测一条已发布分享现在能否访问，alive/degraded/dead/unknown）。 */
  shareHealthCheck: boolean;
};

export type ProviderMeta = {
  id: ProviderId;
  name: string;
  /** 窄栏位用的短名。 */
  short: string;
  initials: string;
  /** 品牌主色，用于 logo 与强调文字。 */
  color: string;
  /** 品牌浅色底，用于 logo 底衬与选中态。 */
  tint: string;
  capabilities: ProviderCapabilitiesView;
  /**
   * 登录方式：
   *   `qr`          打开官方二维码由程序识别登录
   *   `page`        打开官方登录页，页内可用扫码或短信验证码，程序通过请求头捕获登录态
   *   `credential`  不开任何窗口：用户在自己浏览器登录后，把授权凭据粘贴进来
   *                 （中国移动云盘走这条，见 electron/browser.ts 的 importYun139Credential）
   */
  loginMode: "qr" | "page" | "credential";
  /** 登录弹窗里的说明文案。 */
  loginHint: string;
  /** 该网盘在能力上的已知限制，界面上要如实说明。 */
  limitation?: string;
};

export const providerList: ProviderMeta[] = [
  {
    id: "baidu",
    name: "百度网盘",
    short: "百度",
    initials: "度",
    color: "#2f6fed",
    tint: "#eef3ff",
    capabilities: { upload: true, share: true, shareRecords: true, copy: true, membership: true, shareHealthCheck: true },
    loginMode: "qr",
    loginHint: "打开官方二维码，用手机 App 扫码确认。登录成功后窗口会自动隐藏并保存账号。",
  },
  {
    id: "aliyun",
    name: "阿里云盘",
    short: "阿里",
    initials: "阿",
    color: "#e8891f",
    tint: "#fff5e9",
    capabilities: { upload: true, share: true, shareRecords: true, copy: true, membership: true, shareHealthCheck: true },
    loginMode: "qr",
    loginHint: "打开官方二维码，用手机 App 扫码确认。分享每天有条数上限，用满后会提示原因。",
    limitation: "分享链接每天有创建条数上限；备份盘内的内容不支持直接分享。",
  },
  {
    id: "quark",
    name: "夸克网盘",
    short: "夸克",
    initials: "夸",
    color: "#5361e8",
    tint: "#eef0ff",
    capabilities: { upload: true, share: true, shareRecords: true, copy: true, membership: true, shareHealthCheck: true },
    loginMode: "qr",
    loginHint: "打开官方二维码，用手机 App 扫码确认。",
    limitation: "分享有效期不支持下发给接口，只能使用永久 / 1 天 / 7 天 / 30 天。",
  },
  {
    id: "yun139",
    name: "中国移动云盘",
    short: "移动云",
    initials: "移",
    color: "#0d8ece",
    tint: "#e9f6fd",
    // 分享走编排网关 `/orchestration/personalCloud-rebuild/outlink/v1.0/*`，创建 / 列表 /
    // 取消三个接口官方网页都在真实调用（协议基准见 electron/yun139Web.ts 的分享小节）。
    // membership false：网页端没有会员查询接口（只有"扫码进会员中心"，见 providerMembership.ts）。
    capabilities: { upload: true, share: true, shareRecords: true, copy: true, membership: false, shareHealthCheck: true },
    loginMode: "credential",
    // ⚠️ 扫码 / 短信两条自动登录路都断在 139 服务端，别再改回去：
    //     短信：发码接口挂着**阿里云拼图滑块**——HTTP 200 但响应体（解密后）是
    //       `{"success":false,"code":"200059554","message":"Please Obtain a Slider Puzzle
    //       Verification Code First"}`，后台没法代为拖动。
    //     扫码：只渲染一张静态二维码、不种 Os_SSo_Sid/RMKEY 种子，兑换永远走不通；
    //       而且没有可直接调用的二维码接口，前端也拿不到可靠的图。
    //   官方网页自己每个请求都在用 Authorization 头，所以让用户把这条凭据粘一次最稳。
    loginHint: "在你自己的浏览器登录 yun.139.com 后，打开开发者工具 → 应用 → Cookie，复制 authorization 的值（或整条 Cookie）粘贴到下面。程序会自动续期，之后长期免登录。",
    limitation: "登录需粘贴一次授权凭据：官方登录页强制短信验证码、发码接口又带阿里云滑块，扫码也没有可用接口，后台都无法自动完成。分享有效期只有 永久 / 1 天 / 7 天（官方没有 30 天）；提取码由服务端生成，不能自定义。",
  },
];

export const providerFor = (id: ProviderId): ProviderMeta =>
  providerList.find((provider) => provider.id === id) || providerList[0];

/**
 * 四家统一支持的有效期取值。
 *
 * `value` 是界面上真正参与状态比较的字符串（分段控件的选中就靠它），
 * `days` 是交给接口的数字（0 = 永久）。两者必须一一对应，由测试守住。
 */
export const SHARE_DAY_CHOICES: { value: string; label: string; days: number }[] = [
  { value: "永久", label: "永久有效", days: 0 },
  { value: "1天", label: "1 天", days: 1 },
  { value: "7天", label: "7 天", days: 7 },
  { value: "30天", label: "30 天", days: 30 },
];

/** 界面上的有效期字符串 → 接口需要的天数；未知取值一律当永久。 */
export const shareDaysFromValue = (value: string): number =>
  SHARE_DAY_CHOICES.find((choice) => choice.value === value)?.days ?? 0;

/**
 * 各家**真实**支持的有效期（天），不是"四家通用表"的子集猜测。
 *
 * 移动云盘只有 永久 / 1 天 / 7 天：官方分享管理页的帮助文案明说"支持设置1天有效、
 * 7天有效、长期有效"，把整站 bundle 与全部懒加载 chunk 搜一遍也搜不到 30 天。
 * 与 `electron/shareParams.ts` 的白名单一一对应，由 tests/providerMeta.test.ts 断言守住 ——
 * 这里改多一个值，主进程就会多拒一个请求，测试会立刻发现。
 */
export const SHARE_DAYS_BY_PROVIDER: Record<ProviderId, readonly number[]> = {
  baidu: [0, 1, 7, 30],
  aliyun: [0, 1, 7, 30],
  quark: [0, 1, 7, 30],
  yun139: [0, 1, 7],
};

/** 该网盘是否接受这个时长。未知网盘按通用白名单处理，宁可多问一次也不误判成不支持。 */
export const providerSupportsShareDays = (id: ProviderId, days: number): boolean =>
  (SHARE_DAYS_BY_PROVIDER[id] || SHARE_DAY_CHOICES.map((choice) => choice.days)).includes(days);

/** 当前网盘能否做某件事；界面据此决定是否渲染入口。 */
export const providerCan = (id: ProviderId, capability: keyof ProviderCapabilitiesView): boolean =>
  providerFor(id).capabilities[capability];
