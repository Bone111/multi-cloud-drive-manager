import { describe, expect, it } from "vitest";
import {
  XGJ_DEFAULT_CONFIG, XGJ_DEFAULT_SOURCES, XGJ_DEFAULT_TEMPLATE,
  addSourceToTemplate, buildXgjValues, diffXgjLines, nextSourceKey, nextSourceLabel,
  normalizeXgjPostscript, pickXgjShare, planXgjSync, removeSourceFromTemplate,
  renderXgjPostscript, xgjPlanBlockReason, xgjSourceKeys, xgjTemplateKeys,
} from "../src/xgjTemplate";
import type { ShareRecord, XgjConsign, XgjSourceRule } from "../electron/types";

const share = (over: Partial<ShareRecord> & { providerId: ShareRecord["providerId"]; fileName: string }): ShareRecord => ({
  id: "s1",
  accountId: `${over.providerId}-1`,
  status: "active",
  url: "https://example.com/s/1",
  password: "abcd",
  createdAt: "2026-09-12T01:00:00.000Z",
  ...over,
});

const consign = (over: Partial<XgjConsign> = {}): XgjConsign => ({
  consignId: 1752805360423045,
  productId: 1071925463091589,
  title: "MobaXterm专业版",
  postscript: "",
  ...over,
});

describe("xgjTemplateKeys / xgjSourceKeys", () => {
  it("按出现顺序去重取出占位符", () => {
    expect(xgjTemplateKeys("{b} {a} {b} 纯文本 {a_pwd}")).toEqual(["b", "a", "a_pwd"]);
  });

  it("_pwd 与链接本身算同一个来源，避免同一条规则查两遍分享", () => {
    expect(xgjSourceKeys("{baidu} 提取码 {baidu_pwd} / {quark}")).toEqual(["baidu", "quark"]);
  });

  it("模板里的花括号对不上时不会当成占位符", () => {
    expect(xgjTemplateKeys("{baidu 未闭合 } {中文} {}")).toEqual([]);
  });
});

describe("renderXgjPostscript", () => {
  it("缺失的键渲染成空串，不会把 {baidu} 原样发给买家", () => {
    expect(renderXgjPostscript("链接：{baidu} 码：{baidu_pwd}", { baidu: "https://x/1" }))
      .toBe("链接：https://x/1 码：");
  });

  it("同一占位符出现多次都会被替换", () => {
    expect(renderXgjPostscript("{a}+{a}", { a: "1" })).toBe("1+1");
  });
});

describe("pickXgjShare", () => {
  const rule: XgjSourceRule = { key: "baidu", label: "百度云", providerId: "baidu", keyword: "MobaXterm" };

  it("优先选还在分享中的那条", () => {
    const records = [
      share({ providerId: "baidu", fileName: "MobaXterm", status: "expired", createdAt: "2026-09-11T00:00:00.000Z" }),
      share({ providerId: "baidu", fileName: "MobaXterm 汉化", status: "active", createdAt: "2026-09-05T00:00:00.000Z" }),
    ];
    expect(pickXgjShare(records, rule).record?.createdAt).toBe("2026-09-05T00:00:00.000Z");
    expect(pickXgjShare(records, rule).stale).toBe(false);
  });

  it("同为分享中时取最新的一条（7 天轮换后的那条才是本次的）", () => {
    const records = [
      share({ providerId: "baidu", fileName: "MobaXterm", createdAt: "2026-09-01T00:00:00.000Z" }),
      share({ providerId: "baidu", fileName: "MobaXterm", createdAt: "2026-09-08T00:00:00.000Z" }),
    ];
    expect(pickXgjShare(records, rule).record?.createdAt).toBe("2026-09-08T00:00:00.000Z");
  });

  it("一条分享中都没有时退回最新那条并标记 stale，而不是假装没找到", () => {
    const records = [share({ providerId: "baidu", fileName: "MobaXterm", status: "expired" })];
    const pick = pickXgjShare(records, rule);
    expect(pick.record).not.toBeNull();
    expect(pick.stale).toBe(true);
  });

  it("不会跨网盘命中：夸克的分享不能填进百度的位置", () => {
    const records = [share({ providerId: "quark", fileName: "MobaXterm" })];
    expect(pickXgjShare(records, rule).record).toBeNull();
  });

  it("关键词为空时不匹配任何记录（空串会命中该网盘所有分享，太危险）", () => {
    const records = [share({ providerId: "baidu", fileName: "随便什么" })];
    expect(pickXgjShare(records, { ...rule, keyword: "  " }).record).toBeNull();
  });

  it("没有链接的记录不算命中", () => {
    const records = [share({ providerId: "baidu", fileName: "MobaXterm", url: undefined })];
    expect(pickXgjShare(records, rule).record).toBeNull();
  });
});

describe("buildXgjValues", () => {
  it("只处理模板真的用到的来源：配置里多余的规则没命中也不该判成缺链接", () => {
    const template = "{baidu} 码 {baidu_pwd}";
    const sources: XgjSourceRule[] = [
      { key: "baidu", label: "百度云", providerId: "baidu", keyword: "MobaXterm" },
      { key: "caiyun", label: "移动云", providerId: "yun139", keyword: "MobaXterm" },
    ];
    const result = buildXgjValues(template, sources, [share({ providerId: "baidu", fileName: "MobaXterm" })]);
    expect(result.missing).toEqual([]);
    expect(result.picks).toHaveLength(1);
    expect(result.values).toEqual({ baidu: "https://example.com/s/1", baidu_pwd: "abcd" });
  });

  it("模板用了 {caiyun} 却没命中 → 进 missing", () => {
    const result = buildXgjValues("{baidu} / {caiyun}", XGJ_DEFAULT_SOURCES, [share({ providerId: "baidu", fileName: "MobaXterm" })]);
    expect(result.missing).toEqual(["caiyun"]);
  });

  it("没有提取码时填空串（公开分享本来就没有码，写个「无」会被当成真的码）", () => {
    const result = buildXgjValues("{baidu_pwd}", XGJ_DEFAULT_SOURCES, [share({ providerId: "baidu", fileName: "MobaXterm", password: undefined })]);
    expect(result.values.baidu_pwd).toBe("");
  });
});

describe("diffXgjLines", () => {
  it("按行号对齐，改了一行只报一行", () => {
    expect(diffXgjLines("a\nb\nc", "a\nB\nc")).toEqual([
      { kind: "same", before: "a", after: "a" },
      { kind: "changed", before: "b", after: "B" },
      { kind: "same", before: "c", after: "c" },
    ]);
  });

  it("行数不同时多出来的行记成 added / removed", () => {
    expect(diffXgjLines("a", "a\nb")).toEqual([
      { kind: "same", before: "a", after: "a" },
      { kind: "added", after: "b" },
    ]);
    expect(diffXgjLines("a\nb", "a")).toEqual([
      { kind: "same", before: "a", after: "a" },
      { kind: "removed", before: "b" },
    ]);
  });
});

describe("normalizeXgjPostscript", () => {
  it("换行符与首尾空白的差异不算「变了」，否则每轮都会白发一次等值请求", () => {
    expect(normalizeXgjPostscript("a\r\nb\r\n")).toBe(normalizeXgjPostscript("a\nb"));
    expect(normalizeXgjPostscript("  x  ")).toBe("x");
  });

  it("真的不同仍然不同", () => {
    expect(normalizeXgjPostscript("a")).not.toBe(normalizeXgjPostscript("b"));
  });
});

describe("planXgjSync", () => {
  const records = [
    share({ providerId: "baidu", fileName: "MobaXterm专业版", url: "https://pan.baidu.com/s/1new", password: "1111", createdAt: "2026-09-08T00:00:00.000Z" }),
    share({ providerId: "quark", fileName: "MobaXterm", url: "https://pan.quark.cn/s/2new", password: "2222", createdAt: "2026-09-08T00:00:00.000Z" }),
    share({ providerId: "yun139", fileName: "MobaXterm", url: "https://caiyun.139.com/m/i?3new", password: "3333", createdAt: "2026-09-08T00:00:00.000Z" }),
  ];

  it("附言已经是渲染结果时判为幂等：changed=false，不该写入", () => {
    const config = { ...XGJ_DEFAULT_CONFIG, productIds: [1071925463091589] };
    const rendered = planXgjSync({ config, records, consigns: [] }).rendered;
    const plan = planXgjSync({ config, records, consigns: [consign({ postscript: rendered })] });
    expect(plan.changedTargets).toHaveLength(0);
    expect(xgjPlanBlockReason(plan)).toContain("已经是这份附言");
  });

  it("换行符差异不算变化（服务端归一化过的那份不该被重写）", () => {
    const config = { ...XGJ_DEFAULT_CONFIG, productIds: [1071925463091589] };
    const rendered = planXgjSync({ config, records, consigns: [] }).rendered;
    const plan = planXgjSync({ config, records, consigns: [consign({ postscript: `\r\n${rendered.replace(/\n/g, "\r\n")}\r\n` })] });
    expect(plan.changedTargets).toHaveLength(0);
  });

  it("链接变了就报出变化，并且 diff 能指出是哪一行", () => {
    const config = { ...XGJ_DEFAULT_CONFIG, productIds: [1071925463091589] };
    // 旧附言 = 同一份模板 + 三个来源的旧值，这样只有百度那一行该被报成 changed
    const old = renderXgjPostscript(XGJ_DEFAULT_TEMPLATE, {
      baidu: "https://pan.baidu.com/s/1old", baidu_pwd: "0000",
      quark: "https://pan.quark.cn/s/2new", quark_pwd: "2222",
      caiyun: "https://caiyun.139.com/m/i?3new", caiyun_pwd: "3333",
    });
    const plan = planXgjSync({ config, records, consigns: [consign({ postscript: old })] });
    expect(plan.changedTargets).toHaveLength(1);
    const changedLines = plan.changedTargets[0].diff.filter((line) => line.kind === "changed");
    expect(changedLines).toHaveLength(1);
    expect(changedLines[0].before).toContain("1old");
    expect(changedLines[0].after).toContain("1new");
  });

  // ⚠️ 这里是**显式白名单**，不是"空 = 全部"。落点是往外部系统写文本，
  // 用户在界面上取消勾选必须等于"不做"；反过来变成"全部"会把所有商品的附言刷成同一段话。
  it("productIds 为空 = 一个都不碰", () => {
    const plan = planXgjSync({
      config: { ...XGJ_DEFAULT_CONFIG, productIds: [] },
      records,
      consigns: [consign(), consign({ consignId: 2, productId: 999, title: "别的商品" })],
    });
    expect(plan.targets).toHaveLength(0);
    expect(plan.changedTargets).toHaveLength(0);
    expect(xgjPlanBlockReason(plan)).toContain("还没有勾选");
  });

  it("只同步选中的商品", () => {
    const plan = planXgjSync({
      config: { ...XGJ_DEFAULT_CONFIG, productIds: [999] },
      records,
      consigns: [consign(), consign({ consignId: 2, productId: 999, title: "别的商品" })],
    });
    expect(plan.targets.map((target) => target.productId)).toEqual([999]);
  });

  it("只有 product_id、没有 consign_id 的商品单独列出来（闲管家那边没有发货设置）", () => {
    const plan = planXgjSync({
      // 勾上了它，但它没有 consign_id → 进 unsupported 而不是 targets（接口改不了）
      config: { ...XGJ_DEFAULT_CONFIG, productIds: [1071925463091589] },
      records,
      consigns: [consign({ consignId: 0 })],
    });
    expect(plan.targets).toHaveLength(0);
    expect(plan.unsupported).toHaveLength(1);
  });

  it("缺链接时拒绝执行，并且说清缺的是哪一个", () => {
    const plan = planXgjSync({
      // 商品勾上了，但分享记录里只有百度那一条 —— 缺链接必须**优先于**"没勾选"被报出来，
      // 否则用户会以为是自己忘了勾选，而真正的原因是要去网盘里补一条分享。
      config: { ...XGJ_DEFAULT_CONFIG, productIds: [1071925463091589] },
      records: [records[0]],
      consigns: [consign()],
    });
    expect(xgjPlanBlockReason(plan)).toContain("{quark}");
    expect(xgjPlanBlockReason(plan)).toContain("{caiyun}");
  });

  it("模板为空时拒绝执行", () => {
    const plan = planXgjSync({ config: { ...XGJ_DEFAULT_CONFIG, template: "   " }, records, consigns: [consign()] });
    expect(xgjPlanBlockReason(plan)).toContain("模板是空的");
  });

  it("默认模板的三个来源键与默认规则一一对应（防漂移）", () => {
    expect(xgjSourceKeys(XGJ_DEFAULT_TEMPLATE).sort()).toEqual(XGJ_DEFAULT_SOURCES.map((rule) => rule.key).sort());
  });

  it("默认模板不会被渲染出残留的花括号", () => {
    const values: Record<string, string> = {};
    for (const rule of XGJ_DEFAULT_SOURCES) { values[rule.key] = "https://x/1"; values[`${rule.key}_pwd`] = "0000"; }
    expect(renderXgjPostscript(XGJ_DEFAULT_TEMPLATE, values)).not.toMatch(/\{\w+\}/);
  });
});

// 界面上删掉一条来源，模板里那一行必须跟着消失 —— 否则渲染出来是「夸克：  提取码：」，
// 一条没有链接的链接行发给买家，比少一行更像故障。
describe("removeSourceFromTemplate", () => {
  it("删掉一家来源时，模板里那一行整行消失", () => {
    const next = removeSourceFromTemplate(XGJ_DEFAULT_TEMPLATE, "quark");
    expect(next).not.toContain("quark");
    expect(next).not.toContain("夸克");
    expect(next).toContain("百度云：{baidu}");
    expect(next).toContain("备用移动云盘链接");
    expect(xgjSourceKeys(next)).toEqual(["baidu", "caiyun"]);
  });

  it("删行留下的连续空行会折叠，附言不会越删越松散", () => {
    expect(removeSourceFromTemplate(XGJ_DEFAULT_TEMPLATE, "quark")).not.toMatch(/\n{3,}/);
  });

  it("同一行还引用了别的来源时只抹占位符，不整行删", () => {
    const next = removeSourceFromTemplate("百度：{baidu} / 夸克：{quark} 提取码 {quark_pwd}", "quark");
    expect(next).not.toContain("quark");
    expect(next).toContain("{baidu}");
  });

  it("模板里没有这家来源时原样返回（不顺手归一化用户的排版）", () => {
    const custom = "只有百度\r\n{baidu}\r\n";
    expect(removeSourceFromTemplate(custom, "quark")).toBe(custom);
  });

  it("删掉之后不会再被判成「缺链接」，写入重新放行", () => {
    const template = removeSourceFromTemplate(XGJ_DEFAULT_TEMPLATE, "quark");
    const plan = planXgjSync({
      config: { ...XGJ_DEFAULT_CONFIG, template, productIds: [1071925463091589] },
      // 分享记录里只有百度和移动云 —— 删掉夸克来源之前，这里会报「缺 {quark}」。
      records: [share({ providerId: "baidu", fileName: "MobaXterm" }), share({ providerId: "yun139", fileName: "MobaXterm" })],
      consigns: [consign()],
    });
    expect(plan.missing).toEqual([]);
    expect(xgjPlanBlockReason(plan)).toBeNull();
  });
});

describe("addSourceToTemplate", () => {
  const rule = { key: "aliyun", label: "阿里云盘" };

  it("插在最后一个来源行的下一行，不是插到「好评」那些说明文字后面", () => {
    const lines = addSourceToTemplate(XGJ_DEFAULT_TEMPLATE, rule).split("\n");
    const index = lines.findIndex((line) => line.includes("{aliyun}"));
    expect(index).toBeGreaterThan(-1);
    expect(lines[index - 1]).toContain("{caiyun}");
    expect(lines[index + 1]).toBe("");
    expect(lines[lines.length - 1]).toContain("好评");
    expect(xgjSourceKeys(lines.join("\n"))).toEqual(["baidu", "quark", "caiyun", "aliyun"]);
  });

  it("新行链接与提取码两个占位符都带上", () => {
    expect(addSourceToTemplate("", rule)).toBe("阿里云盘：{aliyun}  提取码：{aliyun_pwd}");
    expect(xgjTemplateKeys(addSourceToTemplate("", rule))).toEqual(["aliyun", "aliyun_pwd"]);
  });

  it("模板里已经有这个键时不再插重复行", () => {
    const once = addSourceToTemplate(XGJ_DEFAULT_TEMPLATE, rule);
    expect(addSourceToTemplate(once, rule)).toBe(once);
  });

  it("模板里一个来源行都没有时追加到末尾", () => {
    expect(addSourceToTemplate("说明文字", rule)).toBe("说明文字\n\n阿里云盘：{aliyun}  提取码：{aliyun_pwd}");
  });

  it("删了再加是可逆的：加回来的行能被正常取值", () => {
    const removed = removeSourceFromTemplate(XGJ_DEFAULT_TEMPLATE, "quark");
    const back = addSourceToTemplate(removed, { key: "quark", label: "夸克" });
    expect(xgjSourceKeys(back)).toEqual(["baidu", "caiyun", "quark"]);
    const values = buildXgjValues(back, XGJ_DEFAULT_SOURCES, [
      share({ providerId: "baidu", fileName: "MobaXterm" }),
      share({ providerId: "quark", fileName: "MobaXterm", url: "https://pan.quark.cn/s/back" }),
      share({ providerId: "yun139", fileName: "MobaXterm" }),
    ]);
    expect(values.missing).toEqual([]);
    expect(renderXgjPostscript(back, values.values)).toContain("https://pan.quark.cn/s/back");
  });
});

describe("nextSourceKey / nextSourceLabel", () => {
  it("移动云盘沿用现网模板里的 caiyun 键名（改成 yun139 会让模板那一行对不上）", () => {
    expect(nextSourceKey("yun139", [])).toBe("caiyun");
  });

  it("键名被占用时加序号，不会覆盖已有来源", () => {
    expect(nextSourceKey("baidu", XGJ_DEFAULT_SOURCES)).toBe("baidu2");
    expect(nextSourceKey("baidu", [...XGJ_DEFAULT_SOURCES, { key: "baidu2", label: "x", providerId: "baidu", keyword: "" }])).toBe("baidu3");
  });

  it("默认显示名重复时加序号，界面上两条规则不会都叫「百度云」", () => {
    expect(nextSourceLabel("baidu", XGJ_DEFAULT_SOURCES)).toBe("百度云 2");
    expect(nextSourceLabel("aliyun", XGJ_DEFAULT_SOURCES)).toBe("阿里云盘");
  });
});
