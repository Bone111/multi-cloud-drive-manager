/**
 * 分享参数的有效期校验 + 夸克分享接口的参数映射（纯逻辑，不依赖 Electron，可直接单测）。
 *
 * POST https://drive-pc.quark.cn/1/clouddrive/share 只接受两个**封闭枚举**，
 * 而且填错不会报错，只会静默产出一条参数错误的分享：
 *   url_type     1 = 公开分享（不需要提取码） / 2 = 私密分享（必须提取码）
 *   expired_type 1 = 永久, 2 = 1天, 3 = 7天, 4 = 30天
 *   passcode     提取码；键名是 passcode，不是 password，且仅当 url_type === 2 时生效
 * 官方没有"自由时长"字段（`expire_time` 会被忽略），也没有 180 天选项。
 *
 * 历史 bug：把用户选的天数直接当 expired_type 传（7 天 → 2 = 1天），url_type 恒为 1，
 * 提取码键名写成 password —— 于是一条"7 天 + 私密"的链接实际是"1 天 + 公开"，
 * 访问不需要提取码，且 1 天后就失效。
 */

/**
 * 三个网盘共同支持的有效期（天），0 = 永久。
 *
 * 180 天**三家都不可用**，2026-09-11 用真实登录态逐个实测：
 *   夸克  expired_type 只认 1/2/3/4 四个枚举值 → 180 天根本无处映射
 *   百度  period=180 → HTTP 200 + errno=2（没有 errmsg，所以旧代码只会显示"HTTP 200"）
 *   阿里  expiration=+180天 → HTTP 403 Forbidden
 * 因此界面只提供这四个值，主进程对越界值一律明确报错（绝不悄悄降级成别的时长）。
 */
export const SHARE_DAY_OPTIONS: readonly number[] = [0, 1, 7, 30];

/** 校验有效期是否受支持；不支持时抛出带网盘名的错误，便于用户在界面上直接看懂。 */
export function assertShareDaysSupported(expireDays: number, providerName: string): void {
  if (!SHARE_DAY_OPTIONS.includes(expireDays)) throw new Error(`${providerName}只支持 永久 / 1天 / 7天 / 30天 有效期，请在“分享设置”中调整后重试`);
}

/** 天数 → 夸克 expired_type。0 表示永久。夸克没有 180 天，未列出的值一律视为不支持。 */
export const QUARK_EXPIRED_TYPES: Readonly<Record<number, number>> = { 0: 1, 1: 2, 7: 3, 30: 4 };

/** 夸克有效期只有 永久/1天/7天/30天；其它时长必须明确报错，不能悄悄降级成别的时长。 */
export function quarkExpiredType(expireDays: number): number {
  assertShareDaysSupported(expireDays, "夸克网盘");
  return QUARK_EXPIRED_TYPES[expireDays];
}

export type QuarkShareParams = {
  /** 1 = 公开（无提取码），2 = 私密（必须提取码） */
  urlType: 1 | 2;
  expiredType: number;
  /** 仅私密分享才有；公开分享必须为 undefined，否则链接会出现"显示了提取码却不需要"的矛盾状态。 */
  passcode?: string;
};

export function quarkShareParams(input: {
  expireDays: number;
  isPublic: boolean;
  password?: string;
  /** 注入随机提取码生成器，保持本函数无副作用、可测。 */
  randomPasscode: () => string;
}): QuarkShareParams {
  const expiredType = quarkExpiredType(input.expireDays);
  if (input.isPublic) return { urlType: 1, expiredType };
  return { urlType: 2, expiredType, passcode: input.password?.trim() || input.randomPasscode() };
}

/**
 * 移动云盘支持的有效期（天）—— 比上面三家**少一个 30 天**。
 *
 * 官方只提供 永久 / 1 天 / 7 天：分享管理页的帮助文案明确写"支持设置1天有效、7天有效、
 * 长期有效"，网页与 App 的分享设置里也只有这三项（2026-09-12 把整站 bundle 与全部懒加载
 * chunk 都搜了一遍，分享时长里搜不到 30 天）。
 *
 * 接口的 `period` 本身是自由天数、没有封闭枚举，所以传 30 天**可能**被接受、也**可能**被
 * 静默改成别的时长 —— 而"静默改时长"正是夸克踩过的坑（选了 7 天，实际拿到 1 天的链接）。
 * 因此这里如实拒绝并给出可操作的提示，而不是让用户拿到一条时长不确定的链接。
 */
export const YUN139_SHARE_DAY_OPTIONS: readonly number[] = [0, 1, 7];

/** 移动云盘有效期校验；不支持的时长必须明确报错，不能悄悄降级。 */
export function assertYun139ShareDaysSupported(expireDays: number): void {
  if (!YUN139_SHARE_DAY_OPTIONS.includes(expireDays)) {
    throw new Error("中国移动云盘只支持 永久 / 1天 / 7天 有效期，请在“分享设置”中调整后重试");
  }
}
