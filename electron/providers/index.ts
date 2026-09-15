import type { Account, ProviderCapabilities, ProviderId, RemoteItem, ShareResult } from "../types.js";

export type LoginInput = { providerId: ProviderId; debugPort: number };
export type BrowserSession = { providerId: ProviderId; cookies: unknown[]; localStorage: Record<string, string> };
export type AccountSession = { account: Account; encryptedSession: string };
export type ShareInput = { accountId: string; file: RemoteItem; expireDays: number; isPublic: boolean; password?: string };

export interface CloudProvider {
  readonly id: ProviderId;
  readonly name: string;
  readonly domains: string[];
  readonly capabilities: ProviderCapabilities;
  connectLogin(input: LoginInput): Promise<{ loginUrl: string }>;
  importBrowserSession(session: BrowserSession): Promise<AccountSession>;
  validateSession(accountId: string): Promise<Account["status"]>;
  listFiles(accountId: string, parentId: string): Promise<RemoteItem[]>;
  createShare(input: ShareInput): Promise<ShareResult>;
}

const metadata: Record<ProviderId, { name: string; domains: string[]; loginUrl: string; capabilities: ProviderCapabilities }> = {
  baidu: {
    name: "百度网盘",
    domains: ["pan.baidu.com", "passport.baidu.com"],
    loginUrl: "https://pan.baidu.com/",
    capabilities: { loginMode: "hybrid", upload: true, remoteDownload: true, directCopy: true, share: true, customExpire: true, customPassword: true, publicPrivateMode: true, batchShare: true, membership: true, shareHealthCheck: true },
  },
  aliyun: {
    name: "阿里云盘",
    domains: ["www.alipan.com", "www.aliyundrive.com", "auth.aliyundrive.com", "passport.aliyundrive.com", "user.aliyundrive.com", "api.aliyundrive.com"],
    loginUrl: "https://www.alipan.com/drive",
    capabilities: { loginMode: "hybrid", upload: true, remoteDownload: true, directCopy: true, share: true, customExpire: true, customPassword: true, publicPrivateMode: true, batchShare: true, membership: true, shareHealthCheck: true },
  },
  quark: {
    name: "夸克网盘",
    domains: ["pan.quark.cn", "drive-pc.quark.cn", "drive-m.quark.cn", "uop.quark.cn", "su.quark.cn", "uc.quark.cn"],
    loginUrl: "https://pan.quark.cn/",
    capabilities: { loginMode: "browser", upload: true, remoteDownload: true, directCopy: false, share: true, customExpire: false, customPassword: true, publicPrivateMode: true, batchShare: true, membership: true, shareHealthCheck: true },
  },
  yun139: {
    name: "中国移动云盘",
    // 新个人云的接口域名由路由策略接口下发（形如 https://xxx.yun.139.com），所以这里
    // 只能列已知的固定域名；登录态真正的载体是 Authorization 头，不是 Cookie。
    domains: ["yun.139.com", "user-njs.yun.139.com", "aas.caiyun.feixin.10086.cn", "mail.10086.cn", "smsrebuild1.mail.10086.cn", "share-kd-njs.yun.139.com"],
    loginUrl: "https://yun.139.com/",
    // 分享走**编排网关** `/orchestration/personalCloud-rebuild/outlink/v1.0/{getOutLink,
    // getOutLinkList,delOutLink}`，这三个接口官方网页的分享/分享管理页都在真实调用
    // （协议基准见 yun139Web.ts 的分享小节）。旧注释"个人云接口没开放分享"是错的 ——
    // 那是从 AList 只能反向挂载别人分享这一点误推出来的。
    //   customExpire   false：官方只给 永久 / 1天 / 7天，没有 30 天（shareParams.ts 守着）
    //   customPassword false：提取码由服务端生成，接口没有自定义密码字段
    //   membership     false：网页端没有会员查询接口（只有"扫码进会员中心"，见 providerMembership.ts）
    //   loginMode   credential：不开登录窗口，改由用户粘贴 Authorization 凭据
    //               （官方登录页被短信验证码 + 阿里云滑块锁死，扫码/短信后台都走不通）
    capabilities: { loginMode: "credential", upload: true, remoteDownload: true, directCopy: true, share: true, customExpire: false, customPassword: false, publicPrivateMode: true, batchShare: true, membership: false, shareHealthCheck: true },
  },
};

function makeProvider(id: ProviderId): CloudProvider {
  const item = metadata[id];
  return {
    id,
    name: item.name,
    domains: item.domains,
    capabilities: item.capabilities,
    async connectLogin() { return { loginUrl: item.loginUrl }; },
    async importBrowserSession(session) {
      const now = new Date().toISOString();
      const account: Account = { id: `${id}-${Date.now()}`, providerId: id, displayName: `${item.name}账号`, nickname: "待识别账号", status: "connected", createdAt: now, updatedAt: now };
      return { account, encryptedSession: JSON.stringify(session) };
    },
    async validateSession() { return "connected"; },
    async listFiles(accountId, parentId) {
      return [];
    },
    async createShare(input) {
      return { id: crypto.randomUUID(), taskId: "", accountId: input.accountId, providerId: id, fileId: input.file.id, fileName: input.file.name, status: "unsupported", error: "真实平台分享接口尚未完成验证，当前仅保留任务与结果模型" };
    },
  };
}

export const providers = {
  baidu: makeProvider("baidu"),
  aliyun: makeProvider("aliyun"),
  quark: makeProvider("quark"),
  yun139: makeProvider("yun139"),
} satisfies Record<ProviderId, CloudProvider>;

export const providerNames: Record<ProviderId, string> = { baidu: "百度网盘", aliyun: "阿里云盘", quark: "夸克网盘", yun139: "中国移动云盘" };
