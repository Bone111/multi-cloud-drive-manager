#!/usr/bin/env node
/**
 * 构建脚本。
 *
 * 背景：本机 Git Bash 的 shim 已残缺（`cd` / `dirname` 不可用），
 * 无法用 `cd 项目目录 && npm run build` 执行三段 tsc + vite。
 * 这里用 process.chdir() 固定工作目录，再逐步 spawn。
 *
 * ⚠️ 这里**同时编服务端**（tsconfig.server.json）。以前它只归 `npm run build:server`，
 * 于是"只跑 build.mjs 就部署"会让容器里的 server/*.js 留在旧代码上：改了对不上、
 * 日志也看不出异常（2026-09-14 踩到，见 .workbuddy/memory）。编译产物是一个整体，
 * 前端和服务端必须同批产出。
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
process.chdir(root);

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const vite = path.join(root, "node_modules", "vite", "bin", "vite.js");

const steps = [
  ["渲染层类型检查 (tsconfig.json)", [tsc, "-p", "tsconfig.json", "--noEmit"]],
  ["主进程编译 (tsconfig.electron.json)", [tsc, "-p", "tsconfig.electron.json"]],
  ["预加载脚本编译 (tsconfig.preload.json)", [tsc, "-p", "tsconfig.preload.json"]],
  ["服务端编译 (tsconfig.server.json)", [tsc, "-p", "tsconfig.server.json"]],
  ["渲染层打包 (vite build)", [vite, "build"]],
];

let ok = true;
for (const [label, args] of steps) {
  const started = Date.now();
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "pipe", encoding: "utf8" });
  const cost = ((Date.now() - started) / 1000).toFixed(1);
  const passed = result.status === 0;
  console.log(`${passed ? "PASS" : "FAIL"}  ${label}  (${cost}s)`);
  if (!passed) {
    ok = false;
    const output = `${result.stdout || ""}${result.stderr || ""}`.split("\n").filter(Boolean);
    console.log(output.slice(0, 40).map((line) => "      " + line).join("\n"));
    break;
  }
}

console.log(ok ? "结果：构建成功" : "结果：构建失败");
process.exit(ok ? 0 : 1);
