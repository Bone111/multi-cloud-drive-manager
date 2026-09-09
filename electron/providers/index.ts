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
    capabilities: { loginMode: "hybrid", upload: true, remoteDownload: true, directCopy: true, share: true, customExpire: true, customPassword: true, publicPrivateMode: true, batchShare: true },
  },
  aliyun: {
    name: "阿里云盘",
    domains: ["www.alipan.com", "www.aliyundrive.com", "auth.aliyundrive.com", "passport.aliyundrive.com", "user.aliyundrive.com", "api.aliyundrive.com"],
    loginUrl: "https://www.alipan.com/drive",
    capabilities: { loginMode: "hybrid", upload: true, remoteDownload: true, directCopy: true, share: true, customExpire: true, customPassword: true, publicPrivateMode: true, batchShare: true },
  },
  quark: {
    name: "夸克网盘",
    domains: ["pan.quark.cn", "drive-pc.quark.cn", "drive-m.quark.cn", "uop.quark.cn", "su.quark.cn", "uc.quark.cn"],
    loginUrl: "https://pan.quark.cn/",
    capabilities: { loginMode: "browser", upload: true, remoteDownload: true, directCopy: false, share: true, customExpire: false, customPassword: true, publicPrivateMode: true, batchShare: true },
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
      const account: Account = { id: `${id}-${Date.now()}`, providerId: id, displayName: `${item.name}账号`, nickname: "待识别账号", status: "connected", storageUsed: 0, storageTotal: 0, createdAt: now, updatedAt: now };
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
} satisfies Record<ProviderId, CloudProvider>;

export const providerNames: Record<ProviderId, string> = { baidu: "百度网盘", aliyun: "阿里云盘", quark: "夸克网盘" };
