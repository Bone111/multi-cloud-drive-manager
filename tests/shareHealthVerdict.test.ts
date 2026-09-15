import { describe, expect, it } from "vitest";
import {
  aliyunContentVerdict,
  aliyunVerdict,
  baiduVerdictWithReason,
  degradedVerdictByCount,
  probeFailure,
  quarkDegradedVerdict,
  quarkPasscodeVerdict,
  quarkVerdict,
  yun139ContentVerdict,
  yun139Verdict,
} from "../electron/shareHealthVerdict";

/**
 * 三态归一的白名单与铁律：
 *   - 判 dead 只命中各家确定性错误码（探针实测，见 share-health-probe.md）；
 *   - 任何畸形输入、未知码、字段缺失 → unknown，绝不判 dead。
 */

describe("baiduVerdict", () => {
  it("响应带 shareid → alive，与 errno 是 -3/-9/0 无关", () => {
    expect(baiduVerdictWithReason(-3, true).kind).toBe("alive");
    expect(baiduVerdictWithReason(-9, true).kind).toBe("alive");
    expect(baiduVerdictWithReason(0, true).kind).toBe("alive");
  });

  it("errno 140 → dead（实测 dead 码），-21 → dead（防御）", () => {
    expect(baiduVerdictWithReason(140, false).kind).toBe("dead");
    expect(baiduVerdictWithReason(-21, false).kind).toBe("dead");
  });

  it("errno -9 即使没有 shareid 也保守归 alive（分享存在但需提取码）", () => {
    expect(baiduVerdictWithReason(-9, false).kind).toBe("alive");
  });

  it("errno 2 / -6 → unknown", () => {
    expect(baiduVerdictWithReason(2, false).kind).toBe("unknown");
    expect(baiduVerdictWithReason(-6, false).kind).toBe("unknown");
  });

  it("未知 / 缺 errno → unknown，不判 dead", () => {
    expect(baiduVerdictWithReason(12345, false).kind).toBe("unknown");
    expect(baiduVerdictWithReason(undefined, false).kind).toBe("unknown");
    expect(baiduVerdictWithReason(null, false).kind).toBe("unknown");
  });
});

describe("quarkVerdict", () => {
  it("httpOk 且 code 0 → alive", () => {
    expect(quarkVerdict(0, true).kind).toBe("alive");
  });

  it("非 2xx + 41006 → dead（实测），41004/41010/41011/41012/41031 → dead（候选族）", () => {
    expect(quarkVerdict(41006, false).kind).toBe("dead");
    for (const code of [41004, 41010, 41011, 41012, 41031]) {
      expect(quarkVerdict(code, false).kind, String(code)).toBe("dead");
    }
  });

  it("未知 code / 缺 code → unknown；httpOk 但 code 非 0 → unknown", () => {
    expect(quarkVerdict(12345, false).kind).toBe("unknown");
    expect(quarkVerdict(undefined, false).kind).toBe("unknown");
    expect(quarkVerdict(41006, true).kind).toBe("unknown"); // 就算 HTTP 200，41006 也不是正常成功
  });

  it("httpOk + 41007（码错）→ alive：服务端已找到分享、只是停在校验码这步", () => {
    expect(quarkVerdict(41007, true).kind).toBe("alive");
  });

  it("httpOk + 41008（需码未给）→ unknown，不判 alive/dead", () => {
    expect(quarkVerdict(41008, true).kind).toBe("unknown");
  });
});

describe("yun139Verdict", () => {
  it("isOutLinkInvalid 0（含字符串 '0'）→ alive", () => {
    expect(yun139Verdict(0).kind).toBe("alive");
    expect(yun139Verdict("0").kind).toBe("alive");
  });

  it("非 0（1 等）→ dead", () => {
    expect(yun139Verdict(1).kind).toBe("dead");
    expect(yun139Verdict("1").kind).toBe("dead");
  });

  it("缺失 / 无法识别 → unknown", () => {
    expect(yun139Verdict(undefined).kind).toBe("unknown");
    expect(yun139Verdict(null).kind).toBe("unknown");
    expect(yun139Verdict("abc").kind).toBe("unknown");
  });
});

describe("yun139ContentVerdict（消费端分享根真空 → degraded，与阿里同判据）", () => {
  it("alive + probe.empty=true → degraded（真空分享，web 即“没有分享的文件”）", () => {
    const v = yun139ContentVerdict({ kind: "alive", reason: "x" }, { empty: true });
    expect(v.kind).toBe("degraded");
    expect(v.providerCode).toBe("200-empty");
    expect(v.reason).toContain("打开链接看不到任何文件");
  });

  it("alive + probe.empty=false / 未探到 → 保持 alive，绝不误判 degraded", () => {
    expect(yun139ContentVerdict({ kind: "alive", reason: "x" }, { empty: false }).kind).toBe("alive");
    expect(yun139ContentVerdict({ kind: "alive", reason: "x" }, undefined).kind).toBe("alive");
  });

  it("底层非 alive（dead/unknown）→ 原样返回，probe 不改判", () => {
    expect(yun139ContentVerdict({ kind: "dead", reason: "x" }, { empty: true }).kind).toBe("dead");
    expect(yun139ContentVerdict({ kind: "unknown", reason: "x" }, { empty: true }).kind).toBe("unknown");
  });

  it("回归防线：只有 empty===true 才 degraded，二进制 truthy/字符串一律 alive", () => {
    expect(yun139ContentVerdict({ kind: "alive", reason: "x" }, false as unknown as undefined).kind).toBe("alive");
    expect(yun139ContentVerdict({ kind: "alive", reason: "x" }, { empty: "true" } as unknown as undefined).kind).toBe("alive");
  });
});

describe("aliyunVerdict", () => {
  it("HTTP 200 → alive", () => {
    expect(aliyunVerdict(200, undefined).kind).toBe("alive");
  });

  it("HTTP 404 + NotFound.ShareLink → dead（实测 dead 码）", () => {
    expect(aliyunVerdict(404, "NotFound.ShareLink").kind).toBe("dead");
  });

  it("HTTP 404 其它 code / 其它状态 → unknown", () => {
    expect(aliyunVerdict(404, "SomeOtherError").kind).toBe("unknown");
    expect(aliyunVerdict(500, undefined).kind).toBe("unknown");
    expect(aliyunVerdict(401, undefined).kind).toBe("unknown");
  });
});

describe("aliyunContentVerdict（分享根真空 → degraded）", () => {
  it("alive + probe.empty=true → degraded（真空分享，web 端即“该文件夹下没有分享的文件”）", () => {
    const v = aliyunContentVerdict(200, undefined, { empty: true });
    expect(v.kind).toBe("degraded");
    expect(v.providerCode).toBe("200-empty");
    expect(v.reason).toContain("该文件夹下没有分享的文件");
  });

  it("alive + probe.empty=false / 未探到 → 保持 alive，绝不误判 degraded", () => {
    // 探针实测：file_count 数的是分享根顶层条目数（=那 1 个被分享对象）→ 恒≥1，绝不是真空判据。
    // 真空只认分享根列表探测确认 empty=true；没探到/非 true → alive。
    expect(aliyunContentVerdict(200, undefined, { empty: false }).kind).toBe("alive");
    expect(aliyunContentVerdict(200, undefined, undefined).kind).toBe("alive"); // 没探到 → 保守 alive
  });

  it("底层非 alive（dead/unknown）→ 原样返回，probe 不改判", () => {
    expect(aliyunContentVerdict(404, "NotFound.ShareLink", { empty: true }).kind).toBe("dead");
    expect(aliyunContentVerdict(404, "NotFound.ShareLink", undefined).kind).toBe("dead");
    expect(aliyunContentVerdict(500, undefined, { empty: true }).kind).toBe("unknown");
    expect(aliyunContentVerdict(404, "SomeOtherError", { empty: true }).kind).toBe("unknown");
  });

  it("回归防线：不接受二进制/字符串“真空”断言，只有 empty===true 才 degraded", () => {
    // 警醒历史：同一函数名 aliyunContentVerdict 早期用「根列表 items:[]」强判 degraded 而不递归确认，
    // 把“单文件/扁平/分页看着空”误伤成内容异常（用户投诉）。现在 probe.empty 必须显式为 true 才降级，
    // 二进制 truthy/字符串/对象一律 alive。
    expect(aliyunContentVerdict(200, undefined, false as unknown as undefined).kind).toBe("alive");
    expect(aliyunContentVerdict(200, undefined, { empty: "true" } as unknown as undefined).kind).toBe("alive");
  });
});

describe("probeFailure", () => {
  it("恒 unknown", () => {
    expect(probeFailure("读不到").kind).toBe("unknown");
  });
});

describe("degradedVerdictByCount（文件数对比 → degraded）", () => {
  it("owner === share → alive（内容完整）", () => {
    expect(degradedVerdictByCount(3, 3).kind).toBe("alive");
    expect(degradedVerdictByCount("3", 3).kind).toBe("alive");
  });

  it("owner > share → degraded，带被过滤数；可带被过滤名单", () => {
    const v = degradedVerdictByCount(1, 3, ["a.zip", "b.zip"]);
    expect(v.kind).toBe("degraded");
    expect(v.filteredCount).toBe(2);
    expect(v.filteredFiles).toEqual([{ name: "a.zip" }, { name: "b.zip" }]);
  });

  it("share > owner（反常）或计数缺失/畸形 → unknown，不判 degraded", () => {
    expect(degradedVerdictByCount(5, 1).kind).toBe("unknown");
    expect(degradedVerdictByCount(undefined, 3).kind).toBe("unknown");
    expect(degradedVerdictByCount(3, undefined).kind).toBe("unknown");
    expect(degradedVerdictByCount(null, 1).kind).toBe("unknown");
    expect(degradedVerdictByCount("abc", 1).kind).toBe("unknown");
    expect(degradedVerdictByCount(0.5, 1).kind).toBe("unknown"); // 小数不认
  });
});

describe("quarkDegradedVerdict（owner 侧 invalid/file/list）", () => {
  it("code 0 + 非空 file_list → degraded，带文件清单", () => {
    const v = quarkDegradedVerdict(0, true, [
      { name: "MobaXterm25.2.zip", size: 120638167 },
      { name: "隐藏.zip", file_size: "500" },
    ]);
    expect(v.kind).toBe("degraded");
    expect(v.filteredCount).toBe(2);
    expect(v.filteredFiles?.[0]).toMatchObject({ name: "MobaXterm25.2.zip", size: 120638167 });
    expect(v.filteredFiles?.[1]).toMatchObject({ name: "隐藏.zip", size: 500 });
  });

  it("code 0 + file_list（live 用 file_name 字段）→ degraded，能正确取到文件名/数量", () => {
    // live 实测：invalid/file/list 的条目用 `file_name`（不是 `name`），否则会漏掉被过滤文件。
    const v = quarkDegradedVerdict(0, true, [
      { file_name: "MobaXterm25.2.zip", size: 120638167 },
      { file_name: "MobaXterm26.4.zip", size: 190386663 },
    ]);
    expect(v.kind).toBe("degraded");
    expect(v.filteredCount).toBe(2);
    expect(v.filteredFiles?.map((f) => f.name)).toEqual(["MobaXterm25.2.zip", "MobaXterm26.4.zip"]);
  });

  it("code 0 + 空/缺 file_list → alive（内容完整）", () => {
    expect(quarkDegradedVerdict(0, true, []).kind).toBe("alive");
    expect(quarkDegradedVerdict(0, true, undefined).kind).toBe("alive");
  });

  it("非 owner（401）/ 其它异常 → unknown，不误判 degraded", () => {
    expect(quarkDegradedVerdict(undefined, false, undefined).kind).toBe("unknown");
    expect(quarkDegradedVerdict(0, true, "not-an-array").kind).toBe("alive");
    expect(quarkDegradedVerdict(12345, true, [{ name: "x" }]).kind).toBe("unknown");
  });
});

describe("quarkPasscodeVerdict（提取码校验）", () => {
  it("带码请求 + code 0 → passcodeOk 为 true", () => {
    expect(quarkPasscodeVerdict(0, true, true).passcodeOk).toBe(true);
  });

  it("未带码请求但 code 0 → passcodeOk 为 null（无码/已放行分享，无码语义可判）", () => {
    expect(quarkPasscodeVerdict(0, true, false).passcodeOk).toBeNull();
  });

  it("code 41007（提取码错误）→ passcodeOk 为 false，与是否带码无关", () => {
    expect(quarkPasscodeVerdict(41007, true, true).passcodeOk).toBe(false);
    expect(quarkPasscodeVerdict(41007, true, false).passcodeOk).toBe(false);
  });

  it("code 41008（需要提取码但未给）→ passcodeOk 为 null", () => {
    expect(quarkPasscodeVerdict(41008, true, true).passcodeOk).toBeNull();
    expect(quarkPasscodeVerdict(41008, true, false).passcodeOk).toBeNull();
  });

  it("非 2xx / 未知 code / 畸形 → passcodeOk 为 null，绝不判 false", () => {
    expect(quarkPasscodeVerdict(12345, true, true).passcodeOk).toBeNull();
    expect(quarkPasscodeVerdict(undefined, false, true).passcodeOk).toBeNull();
    for (const g of ["abc", null, {}, [], NaN, true, false, 0.5, "41007", ""] as const) {
      expect(quarkPasscodeVerdict(g, false, true).passcodeOk, `qpv ${String(g)}`).toBeNull();
    }
  });
});

// 回归保护：把各家函数丢一批畸形输入，期望一个 dead 都不出现。
describe("畸形输入永远不判 dead", () => {
  const garbage = [undefined, null, "abc", {}, [], NaN, -0, true, false, "41006", "", "0", 0.5];
  it("baidu", () => {
    for (const g of garbage) expect(baiduVerdictWithReason(g, false).kind, `baidu ${String(g)}`).not.toBe("dead");
  });
  it("quark", () => {
    // 41006 是夸克"确定性死码"的合法表示（字符串也判 dead），不算畸形输入，故从耦合回归集中剔除。
    const quarkGarbage = garbage.filter((g) => g !== "41006");
    for (const g of quarkGarbage) expect(quarkVerdict(g, false).kind, `quark ${String(g)}`).not.toBe("dead");
  });
  it("yun139", () => {
    for (const g of garbage) expect(yun139Verdict(g).kind, `yun139 ${String(g)}`).not.toBe("dead");
  });
  it("aliyun（异常 HTTP/code 组合）", () => {
    for (const g of garbage) {
      const status = typeof g === "number" && Number.isFinite(g) ? Number(g) : 418;
      expect(aliyunVerdict(status, g).kind, `aliyun ${String(g)}`).not.toBe("dead");
    }
  });
  it("degradedVerdictByCount：畸形计数绝不判 degraded", () => {
    // 只喂“确定不是个数”的畸形值；0/"0"/"41006" 这类合法计数本来就会给出结论，不算畸形输入。
    const countGarbage = [undefined, null, "abc", {}, [], NaN, true, false, 0.5, ""];
    for (const g of countGarbage) {
      expect(degradedVerdictByCount(g, 3).kind, `degraded share ${String(g)}`).not.toBe("degraded");
      expect(degradedVerdictByCount(3, g).kind, `degraded owner ${String(g)}`).not.toBe("degraded");
    }
  });
  it("quarkDegradedVerdict：畸形 response 绝不判 degraded", () => {
    for (const g of garbage) {
      expect(quarkDegradedVerdict(g, false, undefined).kind, `qdeg ${String(g)}`).not.toBe("degraded");
    }
  });
});