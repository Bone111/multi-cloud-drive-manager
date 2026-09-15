/**
 * 真机冒烟：连到正在运行的 Electron 上，验证界面真的能用。
 *
 * 前提：应用以调试端口启动，例如
 *   VITE_DEV_SERVER_URL=... electron . --remote-debugging-port=9222
 * 然后：node tests/ui-smoke.mjs
 *
 * 默认只读——只检查导航、网盘切换、账号选择、文件表是否渲染出来。
 * 只有显式设置 CLOUDBRIDGE_SMOKE_MUTATE=1 时才会真的在云盘里建一个目录再删掉，
 * 用来验证"新建文件夹"链路；这一步会写用户的真实网盘，所以默认不做。
 */
import { chromium } from "playwright-core";

const MUTATE = process.env.CLOUDBRIDGE_SMOKE_MUTATE === "1";
const NAV_LABELS = ["文件管理", "批量转存", "批量分享", "我的分享", "任务中心", "账号池"];

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts()[0].pages()[0];

const state = await page.evaluate(async () => await window.cloudBridge.getState());
const account = state.accounts.find((item) => item.providerId === "baidu" && item.status === "connected");
if (!account) throw new Error("没有可用于冒烟测试的已连接百度账号");

const report = { provider: "baidu", accountId: account.id, nav: [], files: 0, mutated: false };

// 1) 六个导航入口都要能切过去，且切换后主区域有内容。
for (const label of NAV_LABELS) {
  const button = page.locator(".nav-item").filter({ hasText: label }).first();
  if (!(await button.count())) throw new Error(`侧栏缺少「${label}」入口`);
  await button.click();
  await page.waitForTimeout(400);
  const heading = (await page.locator(".view-head h1, .workspace h1").first().innerText().catch(() => "")).trim();
  if (!heading) throw new Error(`切到「${label}」后没有渲染出标题`);
  report.nav.push(`${label}=${heading}`);
}

// 2) 回到文件管理，选账号，确认文件表真的渲染出行。
await page.locator(".nav-item").filter({ hasText: "文件管理" }).first().click();
await page.locator(".account-select select").selectOption(account.id);
await page.waitForTimeout(2500);
const rows = await page.locator(".file-table tbody tr").count();
if (!rows) throw new Error("文件表没有渲染出任何行，可能是列表接口没返回数据");
report.files = rows;

// 3) 可选：真机上跑一次"新建文件夹 → 删除"，验证写链路。
if (MUTATE) {
  const name = `cloudbridge-smoke-${Date.now()}`;
  await page.getByRole("button", { name: "新建文件夹" }).first().click();
  const input = page.getByPlaceholder("请输入文件夹名称");
  await input.waitFor({ state: "visible" });
  await input.fill(name);
  await page.getByRole("button", { name: "创建并同步" }).click();

  await page.waitForTimeout(4000);
  const created = page.locator(".file-table tbody tr").filter({ hasText: name });
  if ((await created.count()) < 1) {
    const notice = await page.locator(".notice-stack").innerText().catch(() => "");
    throw new Error(`界面没有显示新建目录 ${name}；提示：${notice}`);
  }

  // 删除会走 window.confirm，必须接住对话框，否则这一步会一直挂着。
  page.once("dialog", (dialog) => void dialog.accept());
  await created.first().getByRole("button", { name: `删除 ${name}` }).click();

  await page.waitForTimeout(3000);
  if (await page.locator(".file-table tbody tr").filter({ hasText: name }).count()) {
    throw new Error(`目录删除后仍然显示：${name}`);
  }
  report.mutated = true;
}

console.log(JSON.stringify(report, null, 1));
await browser.close();
