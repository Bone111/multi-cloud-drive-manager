#!/usr/bin/env node
/**
 * 测试运行器。
 *
 * 背景：本机 Git Bash 的 shim 已残缺（`cd` / `dirname` 全废），
 * 无法用 `cd 项目目录 && node vitest` 的方式跑测试。
 * 这里用 process.chdir() 代替 shell 的 cd，再用 spawnSync 调 vitest。
 *
 * 输出：results.json（结构化）+ 控制台摘要（只打印失败项，避免乱码刷屏）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
process.chdir(root);

const jsonOut = path.join(root, "vitest.json");
if (existsSync(jsonOut)) rmSync(jsonOut);

const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
const result = spawnSync(
  process.execPath,
  [vitest, "run", "--reporter=json", `--outputFile=${jsonOut}`, ...process.argv.slice(2)],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
);

if (!existsSync(jsonOut)) {
  console.error("测试未产出结果文件，vitest 进程输出：");
  console.error((result.stdout || "").slice(-4000));
  console.error((result.stderr || "").slice(-4000));
  process.exit(result.status ?? 1);
}

const report = JSON.parse(readFileSync(jsonOut, "utf8"));
const total = report.numTotalTests ?? 0;
const failed = report.numFailedTests ?? 0;
const passed = report.numPassedTests ?? 0;
// ⚠️ 两个容易看错的计数：
//   numTotalTestSuites 数的是 describe **块**（本仓库 11 个测试文件里有 52 个 describe），
//     不是测试文件数 —— 拿它当"测试文件 N 个"会印出一个永远偏大的数。
//   numFailedTestSuites / success 才是"文件级失败"（编译/导入/收集阶段报错）的出口。
//     这类失败**不计入** numFailedTests：vitest 只把它记在 testResults[].message 上，
//     用例数一个不加。于是"整个测试文件语法错误"会表现为"用例 148/148 全部通过"。
//     2026-09-12 实测踩过：shareParams.test.ts 的正则少转义一个斜杠，全站测试照样报绿，
//     连 `success: false` 都被无视了。所以下面必须把文件级失败单独算一遍。
const fileCount = (report.testResults || []).length;
const failedSuites = report.numFailedTestSuites ?? 0;

const problems = [];
for (const file of report.testResults || []) {
  const assertionFailures = (file.assertionResults || []).filter((assertion) => assertion.status === "failed");
  // 文件级失败的特征：这个文件没能跑出任何用例级失败，但自身状态是 failed（或带了 message）。
  if (assertionFailures.length === 0 && (file.status === "failed" || file.message)) {
    problems.push({
      file: file.name,
      name: "(文件未能加载 / 编译失败)",
      message: file.message || "该测试文件整体失败，但没有给出可读的原因",
    });
    continue;
  }
  for (const assertion of assertionFailures) {
    problems.push({
      file: file.name,
      name: assertion.fullName || assertion.title,
      message: (assertion.failureMessages || []).join("\n"),
    });
  }
}

console.log(`测试文件 ${fileCount} 个（失败 ${failedSuites}）| 用例 ${total} 个 | 通过 ${passed} | 失败 ${failed}`);
const ok = failed === 0 && failedSuites === 0 && problems.length === 0 && report.success !== false;
console.log(ok ? "结果：全部通过" : "结果：存在失败");

for (const problem of problems) {
  console.log("");
  console.log("FAIL " + path.basename(problem.file) + " > " + problem.name);
  console.log(problem.message.split("\n").slice(0, 12).join("\n"));
}

process.exit(ok ? 0 : 1);
