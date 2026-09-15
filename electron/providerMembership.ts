/**
 * 各家云盘「会员等级」的字段归一化。
 *
 * 纯函数模块，**不 import electron**，所以 vitest 直接跑它，也不用起 GUI。
 * 取数据的传输路径（百度走主进程直连，其余两家走 providerRequest / 已有的 member 接口）
 * 留在 browser.ts。
 *
 * 四家的字段名与枚举（均为 2026-09-12 用真实登录态实测，不是照文档猜的）：
 *
 * | 网盘 | 接口 | 字段 | 枚举 |
 * |---|---|---|---|
 * | 百度 | `GET pan.baidu.com/rest/2.0/xpan/nas?method=uinfo` | `vip_type` | 0=普通 / 1=会员 / 2=超级会员 |
 * | 阿里 | `POST api.aliyundrive.com/business/v1.0/users/vip/info` | `vipList[].code` | `vip` / `svip`(含 `svip.8t`) |
 * | 夸克 | `GET drive-pc.quark.cn/1/clouddrive/member` | `data.member_type` | NORMAL / VIP / SUPER_VIP / EXP_VIP / EXP_SVIP |
 * | 移动 139 | —— | —— | **官方网页端没有会员接口**，恒为 null（见下） |
 *
 * ⚠️ 三个容易踩的点：
 *
 *   1. **夸克那个 `member_type` 就在我们读容量用的同一个响应里**（信封 `data`），
 *      不用多发一次请求；`EXP_` 前缀是"体验"（官方前端自己算 `isVip = VIP || EXP_VIP`、
 *      `isSVip = SUPER_VIP || EXP_SVIP`），所以体验期不能显示成正式会员。
 *   2. **阿里 `vipList` 为空数组 = 没有付费会员**（不是"读不到"）。官方前端的
 *      `isVipMember` 就是 `vipList` 里找得到 `code === "vip"` 且 `expire` 还没到 —— 空数组
 *      恒为 false。所以空数组要落到 `none`，别当成 `unknown`。
 *   3. **阿里 `expire` 是秒**（官方前端 `dayjs.unix(expire)`），夸克 `exp_at` 是毫秒，
 *      直接当毫秒用会让阿里的到期时间跑到 1970 年。
 */

import type { AccountMembership, MembershipKind, ProviderId } from "./types.js";

const LABELS: Record<MembershipKind, string> = {
  none: "普通用户",
  vip: "会员",
  svip: "超级会员",
  trialVip: "体验会员",
  trialSvip: "体验超级会员",
  unknown: "等级未知",
};

function membership(kind: MembershipKind, code?: string, expiresAt?: number): AccountMembership {
  return { kind, label: LABELS[kind], ...(code ? { code } : {}), ...(expiresAt ? { expiresAt } : {}) };
}

/**
 * 把秒/毫秒时间戳统一成毫秒；0 与负数视为"没给"。
 *
 * 阈值取 1e12：秒级时间戳要跑到公元 33658 年才够 1e12，毫秒级 2001 年就超过了，
 * 所以小于它的一律按秒解释。
 */
function toMillis(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed < 1e12 ? Math.round(parsed * 1000) : Math.round(parsed);
}

/** 百度：uinfo 的 `vip_type`。0=普通用户，1=会员，2=超级会员；其余值不敢认。 */
export function baiduMembership(payload: unknown): AccountMembership | null {
  const data = payload as { vip_type?: unknown } | null | undefined;
  const raw = data?.vip_type;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(value)) return null;
  if (value === 0) return membership("none", String(value));
  if (value === 1) return membership("vip", String(value));
  if (value === 2) return membership("svip", String(value));
  return membership("unknown", String(value));
}

/**
 * 阿里：`vip/info` 的 `{identity, status, vipCode, vipList:[{code, expire}]}`。
 *
 * `vipList` 为空数组是**确定的"没有付费会员"**（官方前端就这么判）；字段整个缺失才是读不到。
 */
export function aliyunMembership(payload: unknown): AccountMembership | null {
  const data = payload as { vipList?: unknown } | null | undefined;
  if (!Array.isArray(data?.vipList)) return null;
  const list = data.vipList as Array<Record<string, unknown>>;
  if (!list.length) return membership("none");
  const codes = list.map((entry) => String(entry?.code || "")).filter(Boolean);
  // svip 优先：同一个账号可能同时挂着 `vip` 与 `svip`（升级后旧会员未到期）。
  const pick = codes.find((code) => code.startsWith("svip")) || codes.find((code) => code.startsWith("vip")) || "";
  if (!pick) return membership("unknown", codes[0]);
  const entry = list.find((item) => String(item?.code || "") === pick);
  const expiresAt = toMillis(entry?.expire);
  if (pick.startsWith("svip")) return membership("svip", pick, expiresAt);
  if (pick.startsWith("vip")) return membership("vip", pick, expiresAt);
  return membership("unknown", pick, expiresAt);
}

/** 夸克：`member` 信封里 `data.member_type`（枚举见文件头）。 */
export function quarkMembership(payload: unknown): AccountMembership | null {
  const envelope = payload as { data?: Record<string, unknown> } | null | undefined;
  const data = (envelope?.data && typeof envelope.data === "object" ? envelope.data : envelope) as Record<string, unknown> | null | undefined;
  const raw = data?.member_type;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const code = raw.trim().toUpperCase();
  const expiresAt = toMillis(data?.exp_at);
  switch (code) {
    case "NORMAL": return membership("none", code);
    case "VIP": return membership("vip", code, expiresAt);
    case "EXP_VIP": return membership("trialVip", code, expiresAt);
    case "SUPER_VIP": return membership("svip", code, expiresAt);
    case "EXP_SVIP": return membership("trialSvip", code, expiresAt);
    default: return membership("unknown", code, expiresAt);
  }
}

/**
 * 移动 139：**官方网页端没有会员查询接口**，恒返回 null。
 *
 * 2026-09-12 逐条实测过（都不是"猜"）：
 *   - `/user/status/query` 只回账号归属（cutoverStatus / belongsPlatform / phoneNumber /
 *     userDomainId / siteCode / nationCode / userAssetFlag / bmpUserId），**没有任何会员字段**；
 *   - `/user/disk/quota/detail` 只有容量（diskSize / freeDiskSize / quotaList）；
 *   - `/user/disk/getPersonalDiskInfo` 恒回 `05050006 暂无权限`；`getDiskInfo` 要 `spaceType`；
 *   - 官方 bundle 里会员相关的只有一句 i18n `Membership_has_not_been_activated`
 *     （"尚未开通会员"）和一个**"手机扫码进入会员中心"**的弹窗 —— PC 端是跳出去让手机看的，
 *     它自己根本不查等级；
 *   - 个人云网关（`personal-kd-njs.yun.139.com/hcy`）上试过的 `/member/v*`、
 *     `/personalCloud/user/v*` 全部 404/503。
 *
 * 所以这里恒 null，界面按"该网盘不提供会员信息"如实展示（能力位 `membership:false`）。
 */
export function yun139Membership(): AccountMembership | null {
  return null;
}

/** 按网盘分派。各家的字段名只在这个文件里出现一次，界面/测试都走它。 */
export function normalizeProviderMembership(providerId: ProviderId, payload: unknown): AccountMembership | null {
  switch (providerId) {
    case "baidu": return baiduMembership(payload);
    case "aliyun": return aliyunMembership(payload);
    case "quark": return quarkMembership(payload);
    case "yun139": return yun139Membership();
    default: {
      const exhaustive: never = providerId;
      return exhaustive;
    }
  }
}
