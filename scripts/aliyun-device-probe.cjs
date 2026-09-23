#!/usr/bin/env node
/**
 * 阿里云盘「网页登录态的设备身份」探针 —— 在**容器里**运行。
 *
 * 要回答的问题（"我的分享"老是撞「登录设备超限」的根因）：
 *   阿里的网页版是靠什么把自己认成"某一台设备"的？
 *   - 如果设备 id 存在 `localStorage` / cookie / IndexedDB 里，那么
 *     **只要档案被重建（容器重启 / relaunchBrowser / 清 storage），阿里就会登记一台新设备**；
 *   - 那么修法就是把这个身份**持久化**（或每次注入同一个固定 id）。
 *
 * 这个探针把"一台上线后的阿里网页"里所有可能承载设备身份的地方都打出来：
 *   1. `localStorage` 的全部 key（值只打长度 + 前 80 字，绝不回显令牌正文）；
 *   2. IndexedDB 的库名（设备 id 若在里面，就说明 storageState 救不了、必须持久档案）；
 *   3. 真正发往 `api.aliyundrive.com` 的 `x-device-id` **值**（这是阿里认定的身份）；
 *   4. 用同一份会话跑两次（`--runs 2`），看两次的 `x-device-id` 是否一致。
 *
 * 用法（在能 ssh 到 Docker 宿主机的机器上）：
 *   docker cp scripts/aliyun-device-probe.cjs cloudbridge:/tmp/
 *   docker exec cloudbridge node /tmp/aliyun-device-probe.cjs            # 默认跑 1 次
 *   docker exec cloudbridge node /tmp/aliyun-device-probe.cjs --runs 2
 *   # 指定持久档案目录（验证"持久化后 id 是否稳定"）：
 *   docker exec cloudbridge node /tmp/aliyun-device-probe.cjs --profile /data/browser-profile
 *
 * ⚠️ 每次跑都会**真的打开一次官方网页**。在账号接近上限时，这可能占掉一个名额 ——
 *    跑之前先用 `aliyun-device-cleanup.cjs list` 看一眼还有几个空位。
 */

const fs = require("fs");
const crypto = require("crypto");

const SESSIONS_FILE = process.env.CLOUDBRIDGE_SESSIONS_FILE || "/data/sessions.json";
const ALIYUN_SHARE_URL = "https://www.alipan.com/drive/file/share?_f=tab";
const RESTORE_URL = "https://www.alipan.com/drive";
const TOKEN_URL = "https://api.aliyundrive.com/v2/account/token";

/** ⚠️ 2026-09-19 实测：阿里认的「设备身份」就是 `localStorage.cna`（一个 UUID），
 *  请求头 `x-device-id` 与它逐字相等。所以"钉住设备"= 钉住这个 key。 */
const DEVICE_LS_KEY = "cna";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function aesKey() {
  const key = process.env.CLOUDBRIDGE_SESSION_KEY || "";
  if (!key) throw new Error("环境变量 CLOUDBRIDGE_SESSION_KEY 不在，无法解密会话");
  return crypto.createHash("sha256").update(key, "utf8").digest();
}

function decryptSession(encoded, key) {
  const P = "cbg1:";
  if (typeof encoded !== "string" || !encoded.startsWith(P)) return null;
  const [ivB64, cipherB64, tagB64] = encoded.slice(P.length).split(":");
  if (!ivB64 || !cipherB64 || !tagB64) return null;
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  d.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([d.update(Buffer.from(cipherB64, "base64")), d.final()]).toString("utf8");
}

function aliyunSession() {
  const key = aesKey();
  const map = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  for (const enc of Object.values(map)) {
    let payload = null;
    try { payload = JSON.parse(decryptSession(enc, key)); } catch { continue; }
    if ((payload.providerId || payload.provider) === "aliyun") return payload;
  }
  throw new Error("sessions.json 里没有阿里云盘账号");
}

/** 与 electron/browser.ts 的 aliyunWebTokenScript 保持一致（字段名是网页自己写的那个）。 */
function tokenScript(session, deviceId) {
  const token = {
    token_type: "Bearer",
    access_token: String(session.accessToken || ""),
    refresh_token: String(session.refreshToken || ""),
    expires_in: 7200,
    expire_time: new Date(Date.now() + 7200_000).toISOString(),
  };
  const pin = deviceId ? `try { localStorage.setItem(${JSON.stringify(DEVICE_LS_KEY)}, ${JSON.stringify(deviceId)}); } catch (e) {}` : "";
  return `(() => { try { localStorage.setItem("token", ${JSON.stringify(JSON.stringify(token))}); } catch (e) {} ${pin} return String((localStorage.getItem("token") || "").length); })()`;
}

/** 令牌刷新（与 refreshAliyunSessionToken 同款请求）。探针里必须做，否则拿到的是过期令牌。 */
async function refreshToken(session) {
  if (!session.refreshToken) return false;
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ refresh_token: session.refreshToken, grant_type: "refresh_token" }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) { console.log(`令牌刷新失败：HTTP ${response.status} ${JSON.stringify(data).slice(0, 160)}`); return false; }
  session.accessToken = String(data.access_token);
  session.refreshToken = String(data.refresh_token || session.refreshToken);
  return true;
}

async function main() {
  const argv = process.argv.slice(2);
  const runsIndex = argv.indexOf("--runs");
  const runs = runsIndex >= 0 ? Math.max(1, Number(argv[runsIndex + 1]) || 1) : 1;
  const profileIndex = argv.indexOf("--profile");
  const profile = profileIndex >= 0 ? argv[profileIndex + 1] : null;
  const pinIndex = argv.indexOf("--pin");
  const pinned = pinIndex >= 0 ? argv[pinIndex + 1] : null;

  const session = aliyunSession();
  const refreshed = await refreshToken(session);
  const { chromium } = require("playwright-core");
  const exec = process.env.CHROMIUM_EXECUTABLE_PATH || undefined;

  console.log(`模式：${profile ? `持久档案 ${profile}` : "非持久档案（与生产一致）"}；跑 ${runs} 次；钉设备=${pinned || "否"}；令牌刷新=${refreshed ? "成功" : "跳过"}`);
  console.log(`会话：accessToken=${session.accessToken ? "有" : "无"} refreshToken=${session.refreshToken ? "有" : "无"} cookies=${(session.cookies || []).length}`);

  const results = [];
  for (let run = 1; run <= runs; run += 1) {
    const deviceIds = new Set();
    const apiUrls = new Set();
    let ctx;
    let browser = null;
    if (profile) {
      ctx = await chromium.launchPersistentContext(profile, {
        headless: true,
        args: ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"],
        executablePath: exec,
        userAgent: UA,
        locale: "zh-CN",
      });
    } else {
      browser = await chromium.launch({
        headless: true,
        args: ["--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-blink-features=AutomationControlled"],
        executablePath: exec,
      });
      ctx = await browser.newContext({ userAgent: UA, locale: "zh-CN" });
    }

    const page = ctx.pages()[0] || (await ctx.newPage());
    page.on("request", (req) => {
      const url = req.url();
      if (!/api\.aliyundrive\.com|\.alipan\.com\//.test(url)) return;
      const headers = req.headers();
      if (headers["x-device-id"]) deviceIds.add(headers["x-device-id"]);
      if (/api\.aliyundrive\.com/.test(url)) apiUrls.add(`${req.method()} ${url.split("?")[0]}`);
    });

    await page.goto(RESTORE_URL, { waitUntil: "domcontentloaded", timeout: 120000 }).catch(() => {});
    // 与生产一致：等源对了再写令牌，写两次（/sign/in 的启动脚本可能清一次）。
    for (let i = 0; i < 3; i += 1) {
      const host = await page.evaluate("location.host").catch(() => "");
      if (!/alipan\.com$/i.test(host)) { await page.waitForTimeout(200); continue; }
      await page.evaluate(tokenScript(session, pinned)).catch(() => {});
      await page.waitForTimeout(600);
      const kept = await page.evaluate('(localStorage.getItem("token")||"").length').catch(() => 0);
      if (kept > 100) break;
    }
    await page.goto(ALIYUN_SHARE_URL, { waitUntil: "domcontentloaded", timeout: 120000 }).catch(() => {});
    await page.waitForTimeout(9000);

    const ls = await page.evaluate(`(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        const v = String(localStorage.getItem(k) || "");
        out[k] = v.length + " :: " + v.slice(0, 80).replace(/\\s+/g, " ");
      }
      return out;
    })()`).catch(() => ({}));
    const dbs = await page.evaluate(`(async () => {
      try { const list = await indexedDB.databases(); return list.map((d) => d.name); } catch (e) { return ["(indexedDB.databases 不可用)"]; }
    })()`).catch(() => []);
    const finalUrl = page.url();

    console.log(`\n--- run ${run} ---`);
    console.log(`最终页面：${finalUrl}`);
    console.log(`localStorage（${Object.keys(ls).length} 项）：`);
    for (const [k, v] of Object.entries(ls)) console.log(`   ${k}  ->  ${v}`);
    console.log(`IndexedDB：${JSON.stringify(dbs)}`);
    console.log(`localStorage.${DEVICE_LS_KEY} = ${ls[DEVICE_LS_KEY] || "(缺失)"}`);
    console.log(`x-device-id：${JSON.stringify([...deviceIds])}`);
    console.log(`打到的 api.aliyundrive.com 请求：${JSON.stringify([...apiUrls].slice(0, 12))}`);

    results.push({ deviceIds: [...deviceIds], localStorageKeys: Object.keys(ls).sort() });

    if (browser) await browser.close(); else await ctx.close();
  }

  if (results.length > 1) {
    console.log("\n=== 两次对比 ===");
    results.forEach((r, i) => console.log(`run ${i + 1}: x-device-id=${JSON.stringify(r.deviceIds)}`));
    const same = JSON.stringify(results[0].deviceIds) === JSON.stringify(results[1].deviceIds);
    console.log(same ? "→ 设备身份**稳定**（同一 id）" : "→ 设备身份**每次不同**（档案没留住身份）");
  }
}

main().catch((error) => { console.error("失败：" + (error && error.message)); process.exit(1); });
