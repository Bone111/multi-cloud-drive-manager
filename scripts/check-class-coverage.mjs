#!/usr/bin/env node
/**
 * 类名覆盖自检。
 *
 * 背景：新增一组样式时最常见的错误是「JSX 里写了类名、styles.css 里没写」。
 * 无头截图能看出来，但要等截图 + 逐张看；静态比对几毫秒就能报出来。
 * 反过来（CSS 里定义了但源码里没人用）通常是改名后的残骸，顺手报出来。
 *
 * 用法：
 *   node scripts/check-class-coverage.mjs            # 有缺失 → 退出码 1
 *   node scripts/check-class-coverage.mjs --warn     # 只报告，永远退出码 0
 *   node scripts/check-class-coverage.mjs --prefix xgj-   # 只看某个前缀（噪声更少）
 *
 * ⚠️ 本机 Git Bash 的 shim 残缺（`cd` / `dirname` 全废），所以用 process.chdir()。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
process.chdir(root);

const args = process.argv.slice(2);
const warnOnly = args.includes("--warn");
const prefixArg = (() => {
  const i = args.indexOf("--prefix");
  return i >= 0 ? args[i + 1] : null;
})();

const SRC_DIR = "src";
const CSS_FILE = "src/styles.css";

/**
 * 不需要样式的类名。分两类，都必须写清理由 —— 这个清单是例外，不是垃圾桶。
 * 新加一条前先问：是不是漏写样式了？
 */
const NO_STYLE_BY_DESIGN = new Map([
  // 第三方组件库自己注入样式
  ["lucide", "lucide-react 图标"],
  // 稳定的测试选择器钩子：样式由元素选择器（`table` / `tbody tr td`）提供，
  // 这个类名只为了 `tests/ui-smoke.mjs` 能选中，删掉会打断冒烟测试。
  ["file-table", "ui-smoke.mjs 的选择器钩子（样式走元素选择器）"],
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const tsxFiles = walk(SRC_DIR).filter((f) => f.endsWith(".tsx"));
if (tsxFiles.length === 0) {
  console.error(`没在 ${SRC_DIR}/ 下找到 .tsx 文件`);
  process.exit(1);
}

/**
 * 从 className 表达式里抠类名 token。
 * - 去掉 `${...}` 插值（动态部分无法静态判定，如 `plan-${state}`）；
 *   去掉后若剩下 `plan-` 这种半截前缀，会因为没有对应选择器而误报，
 *   所以再要求 token 不以 `-` 结尾。
 */
const CLASS_TOKEN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/; // 至少带一个连字符 → 排除单字工具类噪声

const used = new Map(); // token -> Set<file>
/**
 * 动态拼接前缀，如 `btn-${variant}` / `dot-${state}` / `"is-" + x`。
 * 这些前缀下的类名会被源码"用到"但静态看不见 → 反向清单里要排除，否则 59 条噪声里
 * 全是真的在用的组合类，把真正的废弃项淹掉。
 */
const dynamicPrefixes = new Set();
const classNameRe = /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([\s\S]*?)\})/g;

for (const file of tsxFiles) {
  const text = readFileSync(file, "utf8");
  for (const match of text.matchAll(classNameRe)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    // `${...}` 抹掉后留下的半截（`btn-`）就是动态前缀；整段里出现过的 `xxx-` 字面量同理。
    for (const fragment of raw.split(/[^A-Za-z0-9_-]+/)) {
      if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-$/.test(fragment)) dynamicPrefixes.add(fragment);
    }
    const cleaned = raw.replace(/\$\{[^}]*\}/g, " ");
    for (const token of cleaned.split(/[^A-Za-z0-9_-]+/)) {
      if (!token || token.endsWith("-") || token.startsWith("-")) continue;
      if (!CLASS_TOKEN.test(token)) continue;
      if (prefixArg && !token.startsWith(prefixArg)) continue;
      if (!used.has(token)) used.set(token, new Set());
      used.get(token).add(path.relative(root, file));
    }
  }
}

if (!existsSync(CSS_FILE)) {
  console.error(`找不到样式表 ${CSS_FILE}`);
  process.exit(1);
}
const css = readFileSync(CSS_FILE, "utf8");

/** 宽松匹配：只要 CSS 里出现过 `.token` 就算定义了（含 `:hover` / `.a .b` 等位置）。 */
const defined = new Set();
for (const match of css.matchAll(/\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g)) {
  defined.add(match[1]);
}

const missing = [...used.keys()]
  .filter((t) => !defined.has(t) && !NO_STYLE_BY_DESIGN.has(t))
  .sort();

// 反向：CSS 里有、源码里没人直接用。
// 动态拼接（`btn-${variant}`）与 CSS 内组合（`.a .b`）都会造成误报，所以只当提示，不参与退出码。
const unused = [...defined]
  .filter((t) => CLASS_TOKEN.test(t) && !used.has(t))
  .filter((t) => !prefixArg || t.startsWith(prefixArg))
  .filter((t) => ![...dynamicPrefixes].some((p) => t.startsWith(p)))
  .sort();

console.log(`扫描 ${tsxFiles.length} 个 .tsx / ${used.size} 个类名 / 样式表 ${defined.size} 个选择器`);
if (prefixArg) console.log(`（只看前缀 ${prefixArg}）`);
if (dynamicPrefixes.size > 0) {
  console.log(`动态拼接前缀（反向清单已排除）：${[...dynamicPrefixes].sort().join(" ")}`);
}

if (missing.length > 0) {
  console.log("");
  console.log(`✗ 有类名、无样式（${missing.length}）：`);
  for (const token of missing) {
    console.log(`  .${token}   ← ${[...used.get(token)].join(", ")}`);
  }
} else {
  console.log("✓ 所有类名都有对应样式");
}

if (unused.length > 0) {
  console.log("");
  console.log(`· 有样式、源码里没直接用（${unused.length}，可能被动态拼接或已废弃）：`);
  console.log("  " + unused.map((t) => "." + t).join("  "));
}

process.exit(missing.length > 0 && !warnOnly ? 1 : 0);
