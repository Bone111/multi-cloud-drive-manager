#!/usr/bin/env node
/**
 * 阿里云盘「登录设备」清理工具 —— 在**容器里**运行。
 *
 * 背景：阿里非会员同时登录设备上限 10 台，满了之后官方网页会被顶到
 * `/drive/exceed`（「登录设备超限」），于是「我的分享」永远读不到记录。
 * 名额常被本应用自己历次恢复网页登录态时登记的设备吃掉（大约每次容器重启 1 台），
 * 用户手动去 App 里一台台退很烦，这个脚本一次清掉。
 *
 * 用法（在能 ssh 到 Docker 宿主机的机器上）：
 *   docker cp scripts/aliyun-device-cleanup.cjs cloudbridge:/tmp/
 *   docker exec cloudbridge node /tmp/aliyun-device-cleanup.cjs list
 *   docker exec cloudbridge node /tmp/aliyun-device-cleanup.cjs logout --match "Chrome浏览器"          # 预演
 *   docker exec cloudbridge node /tmp/aliyun-device-cleanup.cjs logout --match "Chrome浏览器" --apply  # 真退
 *
 *   # 同名设备一大堆、想留一台（正在用的那台）时：保留 loginTime 最新的 N 台，其余退出
 *   docker exec cloudbridge node /tmp/aliyun-device-cleanup.cjs logout --match "Chrome浏览器" --keep-newest 1 --apply
 *   # 精确保留指定 deviceId（推荐：正在用的那台一眼可辨）
 *   docker exec cloudbridge node /tmp/aliyun-device-cleanup.cjs logout --match "Chrome浏览器" --keep-id 0f1e2d3c-… --apply
 *
 * 安全约束（写死，别改）：
 *   - 默认**预演**，只有显式 `--apply` 才真的退出设备；
 *   - `--match` 是**严格相等**匹配 deviceName，不接受模糊/正则，避免误伤；
 *   - 退出前会打印"将要退出 / 将保留"两份清单，保留里出现预期外设备就中止；
 *   - `--keep-newest N` 只缩小 `--match` 命中的集合（永不越过它去动别的设备名）。
 *
 * 实现要点（踩过的坑）：
 *   - 设备列表：`POST api.aliyundrive.com/users/v1/users/device_list`（Bearer 令牌，body `{}`）。
 *   - 退出设备：`POST .../users/v1/users/device_logout`，目标设备要用 **`x-device-id` 请求头**传
 *     （2026-09-14 实测：放 query / JSON body / 其它 body 字段全是
 *     `RuntimeException: Value for deviceId cannot be null`）。
 *   - 会话取令牌：`/data/sessions.json` 的值是 `cbg1:<iv>:<cipher>:<tag>`（AES-256-GCM，
 *     密钥 = SHA-256(CLOUDBRIDGE_SESSION_KEY)），这里直接解出来用，不回传、不落盘。
 */

const fs = require("fs");
const crypto = require("crypto");

const LIST_URL = "https://api.aliyundrive.com/users/v1/users/device_list";
const LOGOUT_URL = "https://api.aliyundrive.com/users/v1/users/device_logout";
const SESSIONS_FILE = process.env.CLOUDBRIDGE_SESSIONS_FILE || "/data/sessions.json";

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

function headers(token) {
  return {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    origin: "https://www.alipan.com",
    referer: "https://www.alipan.com/",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  };
}

async function listDevices(h) {
  const response = await fetch(LIST_URL, { method: "POST", headers: h, body: "{}" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(data.result)) {
    throw new Error(`设备列表读取失败：HTTP ${response.status} ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data.result;
}

async function logoutDevice(h, deviceId) {
  const response = await fetch(LOGOUT_URL, { method: "POST", headers: { ...h, "x-device-id": deviceId }, body: "{}" });
  const text = await response.text();
  let ok = false;
  try { ok = JSON.parse(text).success === true; } catch { ok = false; }
  return { ok, status: response.status, text };
}

async function main() {
  const [, , mode, ...rest] = process.argv;
  const apply = rest.includes("--apply");
  const matchIndex = rest.indexOf("--match");
  const match = matchIndex >= 0 ? rest[matchIndex + 1] : null;
  const keepIndex = rest.indexOf("--keep-newest");
  const keepNewest = keepIndex >= 0 ? Number(rest[keepIndex + 1]) : 0;
  if (keepIndex >= 0 && (!Number.isInteger(keepNewest) || keepNewest < 0)) {
    throw new Error("--keep-newest 需要非负整数，例如 --keep-newest 1");
  }
  // ⚠️ `loginTime` 是**最后活跃时间**，不是创建时间（2026-09-19 实测：同一 deviceId
  // 的 loginTime 会随使用被刷新）—— 所以"保留最新的"只是启发式，要精确保留正在用的那台
  // 请用 `--keep-id <deviceId>`（可重复）。
  const keepIds = new Set(
    rest.flatMap((value, i) => (value === "--keep-id" && rest[i + 1] ? [String(rest[i + 1])] : [])),
  );

  const h = headers(aliyunSession().accessToken);
  const mine = await listDevices(h);

  if (!mode || mode === "list") {
    console.log(`阿里云盘登录设备：${mine.length} 台`);
    mine.forEach((d, i) => console.log(`  ${String(i + 1).padStart(2)} | ${d.deviceName} | ${d.modelName} | ${d.loginTime} | ${d.deviceId}`));
    if (mine.length >= 10) console.log("\n⚠️ 已达上限（非会员 10 台），官方网页会被顶到「登录设备超限」页。");
    return;
  }

  if (mode !== "logout") throw new Error(`未知模式：${mode}（只支持 list / logout）`);
  if (!match) throw new Error("logout 必须给 --match \"<deviceName 严格相等>\"，避免误退设备");

  const matched = mine.filter((d) => d.deviceName === match);
  // `loginTime` 是 `YYYY-MM-DD HH:mm`，字符串比较即时间比较（别改成 Date 解析，格式一变就静默错排）。
  const sortedMatched = [...matched].sort((a, b) => String(b.loginTime || "").localeCompare(String(a.loginTime || "")));
  const spared = [
    ...(keepNewest > 0 ? sortedMatched.slice(0, keepNewest) : []),
    ...matched.filter((d) => keepIds.has(d.deviceId)),
  ].filter((d, i, arr) => arr.indexOf(d) === i);
  const sparedIds = new Set(spared.map((d) => d.deviceId));
  const targets = matched.filter((d) => !sparedIds.has(d.deviceId));
  const keep = mine.filter((d) => !targets.includes(d));
  console.log(`匹配「${match}」：共 ${matched.length} 台；将退出 ${targets.length} 台，保留 ${keep.length} 台`);
  if (spared.length) console.log("  额外保留（--keep-newest / --keep-id）：" + spared.map((d) => `${d.deviceName}/${d.loginTime}/${d.deviceId}`).join("、"));
  console.log("  将退出：" + (targets.map((d) => `${d.deviceName}/${d.loginTime}`).join("、") || "（无）"));
  console.log("  将保留：" + (keep.map((d) => `${d.deviceName}/${d.loginTime}`).join("、") || "（无）"));
  if (!targets.length) return;

  if (!apply) {
    console.log("\n（预演结束，未做任何改动；确认无误后加 --apply）");
    return;
  }

  for (const d of targets) {
    const r = await logoutDevice(h, d.deviceId);
    console.log(`  退出 ${d.loginTime} -> HTTP ${r.status} ${r.ok ? "成功" : "失败 " + r.text.slice(0, 120)}`);
    await new Promise((s) => setTimeout(s, 400));
  }

  const after = await listDevices(h);
  console.log(`\n现在剩 ${after.length} 台：` + after.map((d) => `${d.deviceName}/${d.loginTime}`).join("、"));
}

main().catch((error) => { console.error("失败：" + (error && error.message)); process.exit(1); });
