/**
 * 把中文字体 + fontconfig 配置装进运行 cloudbridge 的容器，然后重启它。
 *
 * 为什么需要：服务端的登录页由**无头 Chromium** 驱动，而镜像里通常既没有
 * `/etc/fonts/fonts.conf` 也没有任何字体（只有 libfontconfig.so.1 这个 Chromium 依赖）。
 * fontconfig 没有内置默认值，零字体 → 每个文本 run 的排布高度为 0 → 纯文本元素的内容框
 * 塌成 0 高，**既不可见也点不到**。139 短信登录的「获取验证码」按钮就是这样失效的，还会
 * 被误判成"反爬 SDK 拦截了合成点击"。
 *
 * `docker cp` 只写进容器的**可写层**：`docker restart` 之后还在，但容器一旦被删除/重建就没了。
 * 所以每次重建容器后都要重跑一次本脚本。
 *
 * 用法（需要一台能 ssh 到 Docker 宿主机的环境）：
 *   node scripts/install-container-fonts.mjs [容器名] [远端主机]
 *
 * 环境变量（本脚本刻意不内置任何默认主机，避免把本机环境写进仓库）：
 *   CB_HOST        ssh 主机别名或 user@host
 *   CB_SSH_CONFIG  ssh 配置文件路径（可选；给了就等价于 ssh -F <path>）
 *   CB_FONT_DIR    本机字体目录，默认 C:\Windows\Fonts
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const container = process.argv[2] || process.env.CB_CONTAINER || "cloudbridge";
const host = process.argv[3] || process.env.CB_HOST || "";
if (!host) {
  console.error("缺少远端主机：请设置环境变量 CB_HOST，或作为第 2 个参数传入（如 user@192.168.1.10）。");
  process.exit(1);
}
const sshConfig = process.env.CB_SSH_CONFIG || "";
const fontDir = process.env.CB_FONT_DIR || "C:\\Windows\\Fonts";

// 需要的中文字体：msyh.ttc 覆盖 UI 中文，segoeui.ttf 兜底拉丁字形。
const FONTS = ["msyh.ttc", "msyhbd.ttc", "segoeui.ttf"];

const FONTCONF = `<?xml version="1.0"?>
<!-- 见 scripts/install-container-fonts.mjs 顶部注释：没有这份配置 + 字体，无头 Chromium
     渲染出的纯文本元素会塌成 0 高，按钮既看不见也点不到。 -->
<fontconfig>
  <dir>/usr/share/fonts</dir>
  <dir>/usr/local/share/fonts</dir>
  <cachedir>/var/cache/fontconfig</cachedir>
  <alias>
    <family>sans-serif</family>
    <prefer>
      <family>Microsoft YaHei</family>
      <family>DejaVu Sans</family>
      <family>Segoe UI</family>
    </prefer>
  </alias>
  <alias>
    <family>system-ui</family>
    <prefer>
      <family>Microsoft YaHei</family>
      <family>Segoe UI</family>
    </prefer>
  </alias>
</fontconfig>
`;

/** 只有显式给了 CB_SSH_CONFIG 才加 -F，否则交给 ssh 自己的默认配置/密钥发现。 */
function sshArgs(tail) {
  return sshConfig ? ["-F", sshConfig, host, ...tail] : [host, ...tail];
}

function ssh(cmd) {
  const r = spawnSync("ssh", sshArgs([cmd]), { encoding: "utf8", timeout: 120000 });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}

function scp(local, remote) {
  const r = spawnSync("scp", sshConfig ? ["-O", "-F", sshConfig, local, `${host}:${remote}`] : ["-O", local, `${host}:${remote}`], { encoding: "utf8", timeout: 240000 });
  if (r.error) throw r.error;
  return { code: r.status, err: (r.stderr || "").trim() };
}

function step(label, fn) {
  const r = fn();
  const ok = r && (r.code === 0 || r.code === null);
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${r && r.err ? "  " + r.err.slice(0, 160) : ""}`);
  if (!ok) process.exitCode = 1;
  return ok;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-fonts-"));
const confPath = path.join(tmp, "fonts.conf");
fs.writeFileSync(confPath, FONTCONF, "utf8");

const available = FONTS.filter((f) => fs.existsSync(path.join(fontDir, f)));
if (!available.length) {
  console.error(`在 ${fontDir} 下没找到任何可用字体（试过：${FONTS.join(", ")}）`);
  process.exit(1);
}
console.log(`容器=${container} 主机=${host} 字体=${available.join(", ")}`);

// 1) 远端暂存
step("创建远端字体目录", () => ssh("mkdir -p /tmp/cb-fonts /tmp/cb-fonts-conf"));
for (const f of available) step(`上传 ${f}`, () => scp(path.join(fontDir, f), `/tmp/cb-fonts/${f}`));
step("上传 fonts.conf", () => scp(confPath, "/tmp/cb-fonts-conf/fonts.conf"));

// 2) 拷进容器
step("容器内建目录", () => ssh(`docker exec ${container} mkdir -p /usr/share/fonts/truetype/custom /var/cache/fontconfig /etc/fonts`));
step("拷入字体", () => ssh(`docker cp /tmp/cb-fonts/. ${container}:/usr/share/fonts/truetype/custom/`));
step("拷入 fonts.conf", () => ssh(`docker cp /tmp/cb-fonts-conf/fonts.conf ${container}:/etc/fonts/fonts.conf`));

// 3) 重启并复核
step("重启容器", () => ssh(`docker restart ${container}`));
const check = ssh(`docker exec ${container} sh -c 'ls /usr/share/fonts/truetype/custom; ls /etc/fonts/fonts.conf; docker_ok=1'`);
console.log(`复核：${check.out || check.err}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(process.exitCode ? "有步骤失败，请查看上面的 FAIL 行。" : "完成。容器已带字体运行。");
