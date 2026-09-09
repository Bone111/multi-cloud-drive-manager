import { chromium } from "playwright-core";

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts()[0].pages()[0];
const state = await page.evaluate(async () => await window.cloudBridge.getState());
const account = state.accounts.find((item) => item.providerId === "baidu" && item.status === "connected");
if (!account) throw new Error("没有可用于 UI 测试的已连接百度账号");

await page.getByRole("combobox").nth(1).selectOption(account.id);
await page.waitForTimeout(600);
const name = `codex-ui-smoke-${Date.now()}`;
const closeExisting = page.locator(".folder-modal");
if (await closeExisting.count()) await closeExisting.getByRole("button", { name: "取消", exact: true }).click();
const createButton = page.getByRole("button", { name: "新建文件夹", exact: true }).first();
if (!(await createButton.isVisible())) throw new Error("新建文件夹按钮不可见");
if (!(await createButton.isEnabled())) throw new Error("新建文件夹按钮被禁用");
await createButton.click();
const folderInput = page.getByPlaceholder("请输入文件夹名称", { exact: true });
await folderInput.waitFor({ state: "visible", timeoutMs: 2000 });
await folderInput.fill(name);
await page.getByRole("button", { name: "创建并同步", exact: true }).click();
await page.waitForTimeout(4000);
const visibleNameCount = await page.locator("tr").filter({ hasText: name }).count();
const notice = await page.locator(".toast").innerText().catch(() => "");
if (visibleNameCount < 1) throw new Error(`UI 未显示新建目录 ${name}，提示：${notice}`);

const row = page.locator("tr").filter({ hasText: name }).first();
await row.getByRole("button", { name: "删除", exact: true }).click();
const confirm = await page.getJsDialog();
if (!confirm || confirm.type !== "confirm") throw new Error("删除测试目录没有弹出确认框");
await confirm.accept();
await page.waitForTimeout(3000);
const remaining = await page.locator("tr").filter({ hasText: name }).count();
if (remaining) throw new Error(`测试目录删除后仍显示：${name}`);

console.log(JSON.stringify({ provider: "baidu", name, visibleNameCount, notice, deleted: true }));
await browser.close();
