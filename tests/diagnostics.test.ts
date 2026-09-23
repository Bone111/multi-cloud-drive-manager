import { describe, expect, it } from "vitest";
import { diagnose, formatDiagnosisForClipboard, looksLikeSessionError, type Notice } from "../src/diagnostics";

/**
 * 诊断规则是"出错时告诉用户为什么"的唯一来源，所以每条规则都要有真实文案做样本。
 * 样本全部取自代码里真实会抛出的字符串，不自己编。
 */
describe("规则命中", () => {
  const cases: [string, string][] = [
    ["文件列表接口未加载，请重启应用", "bridge-missing"],
    ["登录令牌不存在，请重新登录", "session-expired"],
    ["百度网盘删除失败：缺少云盘文件 ID，请刷新文件列表后重试", "missing-file-id"],
    ["目标目录已存在同名文件“报告.pdf”", "name-conflict"],
    ["百度网盘已接受新建请求，但列表暂未确认“测试”，请稍后刷新", "listing-lag"],
    ["阿里云盘创建分享失败：SharelinkCreateExceedDailyLimit", "share-daily-limit"],
    ["阿里云盘分享失败：Forbidden", "share-forbidden"],
    ["百度网盘上传失败：RapidProofNeed", "rapid-proof"],
    ["百度网盘分享失败：HTTP 31045", "download-rejected"],
    ["阿里云盘没有返回下载链接：“CentOS-7-x86_64-DVD-1810.mp4”（4.3 GB）超过了账号的下载大小上限，阿里云盘对非会员只发放 100 MB 以内文件的直链（接口回 200 但 url 为空，实测 88.4 MB 可以、240.3 MB 不行）。", "download-size-limit"],
    ["夸克网盘下载链接获取失败：download file size limit[ff22472bed554973b7436cd4dbe4356e]", "download-size-limit"],
    ["百度网盘新建文件夹失败：HTTP 403", "http-403"],
    ["夸克网盘复制任务超时（任务状态未完成）", "task-timeout"],
    ["fetch failed", "network"],
    ["源账号登录已失效，转存已暂停并保存进度；重新登录该账号后可继续。", "session-expired"],
    ["有文件已从本机移动或删除，无法继续；请重新拖入这些文件", "local-file-lost"],
    ["拖入的内容里没有可上传的文件", "nothing-to-upload"],
    ["请先登录百度网盘", "no-account"],
    ["请先连接一个不同于源文件的目标网盘账号", "wrong-target"],
    ["请先勾选文件", "nothing-selected"],
    ["目标网盘未确认创建目录“照片”", "listing-lag"],
    ["移动云盘分享失败：名称含敏感词（错误码 200000768）", "share-name-blocked"],
    ["移动云盘分享失败：文件（夹）不存在，可能已被删除或移动（错误码 200000400）", "share-file-missing"],
    ["云盘接口未返回官方分享链接", "share-no-url"],
    ["移动云盘分享失败：接口未返回分享链接", "share-no-url"],
    ["中国移动云盘只支持 永久 / 1天 / 7天 有效期，请在“分享设置”中调整后重试", "share-days"],
    ["阿里云盘官方分享页没有进入登录态，这次没有读到分享记录", "aliyun-share-page-no-login"],
    ["阿里云盘分享记录获取失败：阿里云盘登录设备数已达上限（10 台），请先在阿里云盘「设置 → 设备管理 / 登录设备」里退出不再使用的设备（重点是旧的「Electron浏览器 Windows网页版」），再回来重试", "device-limit"],
    ["阿里云盘登录已失效，请重新登录", "session-expired"],
    // 139 的失效文案里同样有"登录已失效、请重新登录"，必须抢在通用规则前面命中，
    // 否则会给用户"去扫码"的修复建议 —— 而移动云盘已经没有扫码入口了。
    ["移动云盘登录已失效，请重新登录（暂无权限！）", "yun139-credential-invalid"],
    ["识别到了 auth_token，但缺少手机号、拼不出授权串：请把开发者工具里的**整条 Cookie**（含 authorization）一起复制粘贴", "yun139-credential-invalid"],
    ["无法识别这段凭据：请在浏览器登录 yun.139.com，从开发者工具 → 应用 → Cookie 里复制 authorization（或整条 Cookie）后重试", "yun139-credential-invalid"],
    ["请先粘贴中国移动云盘的授权凭据", "yun139-credential-invalid"],
  ];

  it.each(cases)("%s → %s", (message, code) => {
    expect(diagnose(message).code).toBe(code);
  });

  it("每条命中规则都要给出原因和处理，否则用户还是不知道为什么", () => {
    for (const [message] of cases) {
      const result = diagnose(message);
      expect(result.why, message).toBeTruthy();
      expect(result.fix, message).toBeTruthy();
      expect(result.title.length).toBeGreaterThan(3);
    }
  });
});

describe("成功提示不会被误判成错误", () => {
  it("『已上传 401 个文件』不能因为出现 401 就被当成未授权", () => {
    const result = diagnose("已上传 401 个文件到百度网盘");
    expect(result.kind).toBe("success");
    expect(result.code).toBe("done");
  });

  it("『已刷新百度网盘文件列表，共 30 项』是完成提示", () => {
    expect(diagnose("已刷新百度网盘文件列表，共 30 项").kind).toBe("success");
  });

  it("但带失败字样的完成提示不能算成功", () => {
    const result = diagnose("已上传 10 个文件，失败 2 个");
    expect(result.kind).not.toBe("success");
  });

  it("普通说明既不是成功也不是错误", () => {
    expect(diagnose("任务将在当前请求结束后暂停").kind).toBe("info");
  });
});

describe("兜底与覆盖", () => {
  it("没命中规则的报错也要给出可执行的解释，而不是原样回抛", () => {
    const result = diagnose("百度网盘删除失败：HTTP 418");
    expect(result.kind).toBe("error");
    expect(result.code).toBe("error-generic");
    expect(result.why).toBeTruthy();
    expect(result.fix).toBeTruthy();
    expect(result.detail).toBe("百度网盘删除失败：HTTP 418");
  });

  it("调用方可以强制指定严重级别（成功提示被复用时用得上）", () => {
    expect(diagnose("已复制分享链接", { kind: "info" }).kind).toBe("info");
  });

  it("只给一个覆盖字段时，其余字段保留规则内容而不是被清空", () => {
    const result = diagnose("请先登录百度网盘", { kind: "warn", why: undefined, fix: undefined });
    expect(result.kind).toBe("warn");
    expect(result.code).toBe("no-account");
    expect(result.why).toBeTruthy();
    expect(result.fix).toBeTruthy();
  });

  it("Error 对象与空值都能安全处理", () => {
    expect(diagnose(new Error("fetch failed")).code).toBe("network");
    expect(diagnose(undefined).kind).toBe("info");
    expect(diagnose("").kind).toBe("info");
  });
});

describe("登录态判定", () => {
  it("识别各家网盘的会话失效文案", () => {
    expect(looksLikeSessionError(new Error("阿里云盘删除失败：登录令牌不存在，请重新登录"))).toBe(true);
    expect(looksLikeSessionError(new Error("中国移动云盘列表失败：未登录"))).toBe(true);
    expect(looksLikeSessionError(new Error("HTTP 401"))).toBe(true);
  });

  it("普通失败不能被当成登录失效，否则会把好账号标成过期", () => {
    expect(looksLikeSessionError(new Error("目标目录已存在同名文件"))).toBe(false);
    expect(looksLikeSessionError(new Error("百度网盘分享失败：HTTP 403"))).toBe(false);
    expect(looksLikeSessionError("已上传 401 个文件")).toBe(false);
  });

  /**
   * 阿里的分享记录只能由它的官方网页读回来，而网页有自己的登录态（页面上的
   * localStorage 令牌），跟账号的接口凭据是两套东西：网页这次没进入登录态时，
   * 同一账号的 user/get、文件列表、下载上传都可能完全正常。
   * 所以这句话**必须**落在"不是登录失效"这一边 —— 一旦被当成失效，账号会被标成
   * 待重新登录并落盘，界面上就会"提示说失效、账号池显示已连接"。
   */
  it("阿里云盘『官方分享页没进入登录态』不是账号失效", () => {
    const message = "阿里云盘官方分享页没有进入登录态，这次没有读到分享记录";
    expect(looksLikeSessionError(new Error(message))).toBe(false);
    expect(diagnose(message).code).toBe("aliyun-share-page-no-login");
    // 真的需要重新登录时（刷新令牌本身被作废）仍然是失效语义，别改坏了。
    expect(looksLikeSessionError(new Error("阿里云盘登录已失效，请重新登录"))).toBe(true);
  });

  /**
   * 网盘在"同时登录的设备数"满了之后会拦下操作：阿里把网页顶到 `/drive/exceed`，
   * 其它家在登录页 / 提示里直接写。四种措辞都要落到 `device-limit`，而且**必须**是
   * "不是登录失效"这一边 —— 账号的接口凭据是好的，退出旧设备就好，
   * 让用户去重新扫码是白费功夫。
   */
  it("四家的『登录设备数已满』都翻译成同一条提示，且不是账号失效", () => {
    const messages = [
      "阿里云盘分享记录获取失败：阿里云盘登录设备数已达上限（10 台），请先在阿里云盘「设置 → 设备管理 / 登录设备」里退出不再使用的旧设备（云桥开过的网页窗口显示为「Chrome浏览器 Windows网页版」，退掉这些最有用；手机/平板那台要留着），再回来重试",
      // 老版本文案（点名的是早期桌面端留下的「Electron浏览器」）仍然要能命中 ——
      // 用户日志里、以及从旧版本升上来时都会见到它，别因为改了措辞就漏判。
      "阿里云盘分享记录获取失败：阿里云盘登录设备数已达上限（10 台），请先在阿里云盘「设置 → 设备管理 / 登录设备」里退出不再使用的设备（重点是旧的「Electron浏览器 Windows网页版」），再回来重试",
      "阿里云盘登录设备数已达上限（10 台），请先在阿里云盘「设置 → 设备管理 / 登录设备」里退出不再使用的设备，再回来重试",
      "百度网盘登录设备数已达上限，请先在百度网盘「设置 → 设备管理 / 登录设备」里退出不再使用的设备，再回来重试",
      "中国移动云盘登录设备数已达上限，请先在中国移动云盘「设置 → 设备管理 / 登录设备」里退出不再使用的设备，再回来重试",
      "夸克网盘提示：当前同时登录的设备数已达上限，请先退出一台旧设备",
    ];
    for (const message of messages) {
      expect(looksLikeSessionError(new Error(message)), message).toBe(false);
      const result = diagnose(message);
      expect(result.code, message).toBe("device-limit");
      expect(result.kind, message).toBe("warn");
      expect(result.why, message).toBeTruthy();
      // 处理建议里必须真的说清"去哪退、退哪些"，否则这条提示等于没说。
      expect(result.fix, message).toContain("设备管理");
      expect(result.fix, message).toContain("不再使用的设备");
    }
  });
});

describe("可复制的排查说明", () => {
  it("把结论、原因、处理、原文一起输出", () => {
    const notice: Notice = { ...diagnose("目标目录已存在同名文件“a.txt”"), id: "n1", at: 0 };
    const text = formatDiagnosisForClipboard(notice);
    expect(text).toContain("【出错了】");
    expect(text).toContain("原因：");
    expect(text).toContain("处理：");
    expect(text).toContain("原文：目标目录已存在同名文件“a.txt”");
  });
});
