/**
 * 闲管家「发货附言」同步的纯逻辑（不依赖 React / Electron，可直接单测）。
 *
 * 这一层只回答五个问题，界面和主进程都从这里取答案：
 *   1. 附言模板里都用到了哪些变量？（`xgjTemplateKeys`）
 *   2. 拿当前分享记录，每个变量该填什么？（`buildXgjValues`）
 *   3. 渲染出来的附言跟闲管家现在存的那份差在哪几行？（`diffXgjLines`）
 *   4. 这一次点「写入」到底要动哪几个商品、发什么内容？（`planXgjSync`）
 *   5. 增删一条来源规则时，模板里对应的那一行怎么跟着变？
 *      （`addSourceToTemplate` / `removeSourceFromTemplate` —— 界面上删掉「夸克」这条来源，
 *       模板里那行 `夸克：{quark} …` 必须一起消失，否则渲染出来就是一条空链接）
 *
 * 全部是**幂等**的：渲染结果与当前附言完全一致时 `changed` 为 false，调用方据此跳过写入
 * —— 闲管家的 `modify_time` 会被无意义的等值写入刷新，7 天一轮的自动化跑下来，
 * 列表里全是"刚刚改过"，反而看不出哪次是真的换了链接。
 */

import type { ProviderId, ShareRecord, XgjConsign, XgjSourceRule, XgjSyncConfig } from "../electron/types";

/**
 * 默认发货附言模板。
 *
 * 取自用户现网正在用的那一版（闲管家「发货设置 → 发货附言」里的原文）。
 * `{key}` 是链接、`{key}_pwd` 是提取码，键名与 `XGJ_DEFAULT_SOURCES` 一一对应。
 */
export const XGJ_DEFAULT_TEMPLATE = `百度云：{baidu} 提取码: {baidu_pwd}

夸克：{quark}   提取码：{quark_pwd}

备用移动云盘链接: {caiyun}  提取码:{caiyun_pwd}（移动云盘登录就可以网页下载，不需要下载客户端）

云盘存储习惯每个人不同，且部分云盘容易和谐难以频繁维护，已力求让大家最简单下载方式。如不便，请谅解

好用的话麻烦给个好评，谢谢~^.^`;

/**
 * 默认的来源规则：三家网盘各一条，都按分享文件名里的 `MobaXterm` 命中。
 *
 * 移动云盘那一行在模板里写的是"备用链接"——它在用户的实际用法里是兜底，
 * 所以即使没命中（比如没做移动云的分享），也不该拦着另外两家更新。
 */
export const XGJ_DEFAULT_SOURCES: XgjSourceRule[] = [
  { key: "baidu", label: "百度云", providerId: "baidu", keyword: "MobaXterm" },
  { key: "quark", label: "夸克", providerId: "quark", keyword: "MobaXterm" },
  { key: "caiyun", label: "移动云", providerId: "yun139", keyword: "MobaXterm" },
];

export const XGJ_DEFAULT_CONFIG: XgjSyncConfig = {
  template: XGJ_DEFAULT_TEMPLATE,
  sources: XGJ_DEFAULT_SOURCES,
  productIds: [],
};

/** 模板里出现的所有占位符（按出现顺序去重）。`{baidu_pwd}` 会以 `baidu_pwd` 返回。 */
export function xgjTemplateKeys(template: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const match of template.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    const key = match[1];
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/**
 * 模板引用到的**来源**键（去掉 `_pwd` 后缀、去重、保持出现顺序）。
 *
 * `{baidu}` 与 `{baidu_pwd}` 只算一个来源 `baidu` —— 否则同一条规则会被查两遍分享。
 */
export function xgjSourceKeys(template: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const raw of xgjTemplateKeys(template)) {
    const key = raw.endsWith("_pwd") ? raw.slice(0, -"_pwd".length) : raw;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** 一个来源在模板里的两个占位符（链接 + 提取码）。 */
function sourceTokens(key: string): string[] {
  return [`{${key}}`, `{${key}_pwd}`];
}

/** 这一行里有没有占位符（用来判断"这行是不是来源行"）。 */
function hasPlaceholder(line: string): boolean {
  return /\{[A-Za-z0-9_]+\}/.test(line);
}

/**
 * 从模板里摘掉一个来源（界面上删掉一条来源规则时调用）。
 *
 * 判定按**行**：含该来源占位符的行整行删掉 —— 那一行本来就是
 * 「夸克：{quark}   提取码：{quark_pwd}」，只把占位符抹成空串会留下一行
 * 「夸克：   提取码：」，比整行删掉更像系统故障。
 *
 * 但如果同一行还引用了**别的**来源（用户把两家写在同一行），就不能整行删，
 * 只抹掉这一家的占位符 —— 否则顺手删掉的是另一家正在用的链接。
 *
 * 没命中任何一行时**原样返回**（连换行符都不动）：用户手写的模板不该被顺手归一化。
 */
export function removeSourceFromTemplate(template: string, key: string): string {
  const wanted = (key || "").trim();
  if (!wanted) return template;
  const tokens = sourceTokens(wanted);
  const lines = template.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  // `mutated` 与 `removed` 要分开：只抹占位符（同一行还有别家来源）也算改动过，
  // 但它没有删行，所以不该顺手去折叠用户自己的空行。
  let mutated = false;
  let removed = false;
  for (const line of lines) {
    if (!tokens.some((token) => line.includes(token))) {
      kept.push(line);
      continue;
    }
    let stripped = line;
    for (const token of tokens) stripped = stripped.split(token).join("");
    if (hasPlaceholder(stripped)) {
      kept.push(stripped);
      mutated = true;
      continue;
    }
    mutated = true;
    removed = true;
  }
  if (!mutated) return template;
  if (!removed) return kept.join("\n");
  // 删掉的行前后通常各有一个空行，直接拼起来会留下"双空行"；折叠一下，
  // 免得来源越删越少、附言却越删越松散。
  const compact: string[] = [];
  for (const line of kept) {
    const blank = !line.trim();
    if (blank && (!compact.length || !compact[compact.length - 1].trim())) continue;
    compact.push(line);
  }
  while (compact.length && !compact[compact.length - 1].trim()) compact.pop();
  return compact.join("\n");
}

/**
 * 往模板里加一个来源的一行（界面上新增一条来源规则时调用）。
 *
 * 位置**不是追加到末尾**：模板末尾通常是「好评/免责」这类说明文字，把链接行插到它下面，
 * 买家读到的顺序会很怪。所以插在**最后一个来源行的下一行**，让所有链接行聚在一起。
 *
 * 模板里已经有这个键的占位符时原样返回 —— 界面允许手写模板，不该插出重复行。
 */
export function addSourceToTemplate(template: string, rule: { key: string; label?: string }): string {
  const key = (rule.key || "").trim();
  if (!key) return template;
  const text = template.replace(/\r\n?/g, "\n");
  if (sourceTokens(key).some((token) => text.includes(token))) return template;
  const line = `${(rule.label || key).trim()}：{${key}}  提取码：{${key}_pwd}`;
  const lines = text.split("\n");
  let lastSource = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (hasPlaceholder(lines[index])) lastSource = index;
  }
  if (lastSource < 0) {
    // 模板里一个来源行都没有：空的直接就是这一行，否则追加到末尾（前面留一个空行）。
    const head = text.replace(/\s+$/, "");
    return head ? `${head}\n\n${line}` : line;
  }
  lines.splice(lastSource + 1, 0, line);
  return lines.join("\n");
}

/**
 * 用变量表渲染模板。
 *
 * 缺失的键替换成空串（而不是留下 `{baidu}` 原样发给闲管家）—— 附言是发给买家的，
 * 买家看到 `{baidu}` 只会当成系统故障。**但调用方必须把缺的键报出来**（见
 * `buildXgjValues` 的 `missing`），静默渲染出一份"链接被抹掉"的附言比报错更糟。
 */
export function renderXgjPostscript(template: string, values: Record<string, string>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_all, key: string) => values[key] ?? "");
}

/**
 * 附言文本的归一形式，**只用于比较**（`changed` 的判定）。
 *
 * 统一换行符、去掉首尾空白：闲管家在服务端可能把 `\r\n` 归一成 `\n`，
 * 若拿原文逐字节比，每次都会得出"变了"，于是每轮都白发一次等值请求。
 * 展示与写入用的仍是原文。
 */
export function normalizeXgjPostscript(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

/** 一条来源规则命中的结果。 */
export type XgjSourcePick = {
  rule: XgjSourceRule;
  record: ShareRecord | null;
  /** 命中的那条不是「分享中」（已过期 / 状态未知）→ 界面要提醒，别当成新鲜链接用。 */
  stale: boolean;
};

/**
 * 在分享记录里挑出这条规则要用的那一条。
 *
 * 选择顺序：先按 `providerId` + 文件名包含 `keyword` + **有链接**筛出候选，然后
 *   1. 优先 `status === "active"` 的（正在分享的才是能用的链接）；
 *   2. 同为 active 时取 `createdAt` 最新的 —— 用户 7 天轮换一次，最新的那条才是本次的；
 *   3. 一条 active 都没有时，退回"最新的任意一条"并标 `stale: true`，
 *      让界面明说"这条已经过期了"，而不是假装没找到。
 *
 * `keyword` 为空串时不匹配任何记录（返回 null）：空关键词会命中该网盘所有分享，
 * 那种"随便拿一条"的行为在自动写入的链路上是危险的。
 */
export function pickXgjShare(records: ShareRecord[], rule: XgjSourceRule): XgjSourcePick {
  const keyword = rule.keyword.trim();
  if (!keyword) return { rule, record: null, stale: false };
  const candidates = records.filter((record) =>
    record.providerId === rule.providerId
    && Boolean(record.url)
    && record.fileName.includes(keyword));
  if (!candidates.length) return { rule, record: null, stale: false };
  const newest = (list: ShareRecord[]): ShareRecord =>
    [...list].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))[0];
  const active = candidates.filter((record) => record.status === "active");
  if (active.length) return { rule, record: newest(active), stale: false };
  return { rule, record: newest(candidates), stale: true };
}

/** 变量表 + 缺了哪些键。 */
export type XgjValueResult = {
  values: Record<string, string>;
  picks: XgjSourcePick[];
  /** 模板用到、但没能拿到链接的来源键。 */
  missing: string[];
  /** 命中了记录、但那条记录已不是"分享中"的来源键。 */
  stale: string[];
};

/**
 * 用当前分享记录算出模板变量。
 *
 * 只处理**模板真的用到**的来源键：配置里留着一条没写进模板的规则，不该因为它没命中
 * 就把整个计划判成"缺链接"。反过来，模板用了 `{caiyun}` 却拿不到链接，一定进 `missing`
 * —— 那意味着渲染结果里那一段会变成空字符串。
 */
export function buildXgjValues(template: string, sources: XgjSourceRule[], records: ShareRecord[]): XgjValueResult {
  const wanted = new Set(xgjSourceKeys(template));
  const values: Record<string, string> = {};
  const picks: XgjSourcePick[] = [];
  const missing: string[] = [];
  const stale: string[] = [];
  for (const rule of sources) {
    if (!wanted.has(rule.key)) continue;
    const pick = pickXgjShare(records, rule);
    picks.push(pick);
    if (!pick.record?.url) {
      missing.push(rule.key);
      continue;
    }
    if (pick.stale) stale.push(rule.key);
    values[rule.key] = pick.record.url;
    // 没有提取码时填空串：公开分享本来就没有码，写个"无"会被买家当成真的码。
    values[`${rule.key}_pwd`] = pick.record.password || "";
  }
  return { values, picks, missing, stale };
}

export type XgjDiffKind = "same" | "changed" | "added" | "removed";

export type XgjDiffLine = {
  kind: XgjDiffKind;
  /** 旧附言里的这一行（`added` 时没有）。 */
  before?: string;
  /** 新附言里的这一行（`removed` 时没有）。 */
  after?: string;
};

/**
 * 行级 diff。
 *
 * 刻意**不做** LCS：发货附言是固定模板渲染出来的，行数和行序都稳定，按行号对齐就够，
 * 而且"第 1 行的链接换了"这种结论比 LCS 的最小编辑脚本更好读。行数不同时多出来的行
 * 记成 added / removed。
 */
export function diffXgjLines(before: string, after: string): XgjDiffLine[] {
  const oldLines = before.replace(/\r\n?/g, "\n").split("\n");
  const newLines = after.replace(/\r\n?/g, "\n").split("\n");
  const lines: XgjDiffLine[] = [];
  const max = Math.max(oldLines.length, newLines.length);
  for (let index = 0; index < max; index += 1) {
    const oldLine = oldLines[index];
    const newLine = newLines[index];
    if (oldLine === undefined) lines.push({ kind: "added", after: newLine });
    else if (newLine === undefined) lines.push({ kind: "removed", before: oldLine });
    else if (oldLine === newLine) lines.push({ kind: "same", before: oldLine, after: newLine });
    else lines.push({ kind: "changed", before: oldLine, after: newLine });
  }
  return lines;
}

/** 一次同步要动的商品。 */
export type XgjSyncTarget = {
  consignId: number;
  productId: number;
  title: string;
  /** 闲管家现在存着的附言。 */
  current: string;
  /** 这次要写进去的附言（全部目标共用渲染结果）。 */
  next: string;
  /** 归一化后是否真的不同。false = 幂等跳过。 */
  changed: boolean;
  diff: XgjDiffLine[];
};

export type XgjSyncPlan = {
  rendered: string;
  values: Record<string, string>;
  picks: XgjSourcePick[];
  /** 模板用到却没拿到链接的来源键。非空时**不该**执行写入。 */
  missing: string[];
  stale: string[];
  targets: XgjSyncTarget[];
  changedTargets: XgjSyncTarget[];
  /** 闲管家里根本没有对应发货设置的商品（只有 product_id、没有 consign_id）。 */
  unsupported: XgjConsign[];
};

/**
 * 生成一次同步计划。
 *
 * `config.productIds` 是**显式白名单**：没勾选的商品一个都不碰（空数组 = 什么都不做）。
 * 落点是往外部系统写文本，"取消勾选"必须等于"不做"，不能反过来变成"全部"。
 */
export function planXgjSync(input: {
  config: XgjSyncConfig;
  records: ShareRecord[];
  consigns: XgjConsign[];
}): XgjSyncPlan {
  const { config, records, consigns } = input;
  const template = config.template || "";
  const { values, picks, missing, stale } = buildXgjValues(template, config.sources || [], records);
  const rendered = renderXgjPostscript(template, values);
  const wanted = new Set(config.productIds || []);
  const inScope = consigns.filter((item) => wanted.has(item.productId));
  const targets: XgjSyncTarget[] = inScope
    .filter((item) => item.consignId)
    .map((item) => ({
      consignId: item.consignId,
      productId: item.productId,
      title: item.title,
      current: item.postscript || "",
      next: rendered,
      changed: normalizeXgjPostscript(item.postscript || "") !== normalizeXgjPostscript(rendered),
      diff: diffXgjLines(item.postscript || "", rendered),
    }));
  return {
    rendered,
    values,
    picks,
    missing,
    stale,
    targets,
    changedTargets: targets.filter((target) => target.changed),
    unsupported: inScope.filter((item) => !item.consignId),
  };
}

/** 计划能不能执行；不能时给一句人话。 */
export function xgjPlanBlockReason(plan: XgjSyncPlan): string | null {
  if (!plan.rendered.trim()) return "发货附言模板是空的，先写点内容再同步";
  if (plan.missing.length) return `模板里的 ${plan.missing.map((key) => `{${key}}`).join("、")} 没有取到分享链接`;
  if (!plan.targets.length) return "还没有勾选要同步的商品";
  if (!plan.changedTargets.length) return "所有选中的商品都已经是这份附言了，不需要写入";
  return null;
}

/** 界面上显示"哪家网盘的哪条分享被用上了"。 */
export function describeXgjPick(pick: XgjSourcePick): string {
  if (!pick.record) return `没有找到文件名含「${pick.rule.keyword}」的分享`;
  const code = pick.record.password ? ` 提取码 ${pick.record.password}` : " 无提取码";
  return `${pick.record.fileName}${code}${pick.stale ? "（已不是分享中，可能是过期链接）" : ""}`;
}

/** 各家网盘在闲管家附言里通常叫什么（模板默认值的提示用）。 */
export const XGJ_PROVIDER_HINT: Record<ProviderId, string> = {
  baidu: "百度云",
  aliyun: "阿里云盘",
  quark: "夸克",
  yun139: "移动云盘",
};

/**
 * 各家网盘在模板里推荐的占位符键名。
 *
 * 移动云盘用的是 `caiyun` 而不是 `yun139`：用户现网模板里写的就是 `{caiyun}`，
 * 换个"更规范"的键名会让模板里那一行跟来源规则对不上，等于凭空把链接删掉一次。
 */
export const XGJ_SOURCE_KEY_HINT: Record<ProviderId, string> = {
  baidu: "baidu",
  aliyun: "aliyun",
  quark: "quark",
  yun139: "caiyun",
};

/** 生成一个没被占用的来源键名：`baidu` 被占了就 `baidu2`、`baidu3`… */
export function nextSourceKey(providerId: ProviderId, sources: XgjSourceRule[]): string {
  const base = XGJ_SOURCE_KEY_HINT[providerId] || providerId;
  const taken = new Set(sources.map((rule) => rule.key));
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base}${seq}`)) seq += 1;
  return `${base}${seq}`;
}

/** 新来源的默认显示名：同名时加序号，免得界面上两条规则都叫「百度云」。 */
export function nextSourceLabel(providerId: ProviderId, sources: XgjSourceRule[]): string {
  const base = XGJ_PROVIDER_HINT[providerId] || providerId;
  const taken = new Set(sources.map((rule) => rule.label));
  if (!taken.has(base)) return base;
  let seq = 2;
  while (taken.has(`${base} ${seq}`)) seq += 1;
  return `${base} ${seq}`;
}
