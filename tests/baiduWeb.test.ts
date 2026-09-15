import { describe, expect, it } from "vitest";
import { baiduShareRecordUrl } from "../electron/baiduWeb";

// 回归护栏：2026-09-12 用户报"百度云明明有提取码，界面却显示无"。
// 根因不是字段名（`passwd` 早就接对了），而是请求少了 `is_batch=1` ——
// 真实登录态对照实验：同一个账号同一条分享，带 `is_batch=1` 返回 passwd:"447y"，
// 不带则恒为 ""（换 start/page/order 都没用）。所以这条参数必须在地址里。
describe("baiduShareRecordUrl", () => {
  it("必须带 is_batch=1，否则服务端不回提取码", () => {
    expect(baiduShareRecordUrl("tok")).toContain("is_batch=1");
  });

  it("保持官方分享记录页那套参数（web=1 / app_id / 分页）", () => {
    const url = baiduShareRecordUrl("tok");
    expect(url).toContain("https://pan.baidu.com/share/record?");
    expect(url).toContain("channel=chunlei");
    expect(url).toContain("web=1");
    expect(url).toContain("app_id=250528");
    expect(url).toContain("clienttype=0");
    expect(url).toContain("num=100");
  });

  it("bdstoken 要转义后再拼进查询串", () => {
    expect(baiduShareRecordUrl("a+b/c=d")).toContain("bdstoken=a%2Bb%2Fc%3Dd");
  });
});
