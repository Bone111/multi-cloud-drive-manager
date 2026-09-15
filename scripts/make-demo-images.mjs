#!/usr/bin/env node
/**
 * 把 ui-shots/ 里的高分屏截图转成 README / 文档配图，输出到 docs/images/。
 *
 * 为什么需要这一步：
 *   `scripts/ui-shots.mjs` 为了保证文字锐利，是用 deviceScaleFactor=2 截的，
 *   因此每张 PNG 都是 3024×1900（约 400~650KB）。README 用不上这么高的分辨率，
 *   直接引用会让仓库无谓地膨胀。这里按 2×2 均值做整数倍降采样：
 *   3024×1900 → 1512×950，正好还原界面设计时的 CSS 像素尺寸，
 *   而且在整数倍下做 box filter 不会引入重采样模糊（缩略图反而更实）。
 *
 * 依赖顺序：
 *   1. npm run build            （ui-shots 要读 dist/）
 *   2. node scripts/ui-shots.mjs （产出 ui-shots/*.png）
 *   3. node scripts/make-demo-images.mjs （产出 docs/images/*.png，本脚本）
 *
 * 注意：截图脚本用的是假数据，产物不含任何真实账号信息；本脚本只做缩放，不改内容。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const srcDir = path.join(root, "ui-shots");
const outDir = path.join(root, "docs", "images");

/**
 * 界面截图 → 配图文件名。
 *
 * 故意改成英文名：文档里要按路径引用，英文名在 URL、命令行和别处都不会变转义。
 * 顺序就是文档里的展示顺序（文件管理排在最前，它同时用作 README 首图）。
 */
const MAP = [
  ["01-文件管理.png", "01-files.png"],
  ["02-批量转存.png", "02-transfer.png"],
  ["03-批量分享.png", "03-share.png"],
  ["04-我的分享.png", "04-my-shares.png"],
  ["05-任务中心.png", "05-tasks.png"],
  ["06-账号池.png", "06-accounts.png"],
  // 闲管家用「销售中商品」那张：比空状态那张更能说明这个视图在做什么
  ["11c-闲管家销售中商品.png", "07-xgj-sync.png"],
];

if (!fs.existsSync(srcDir)) {
  console.error(`找不到 ${path.relative(root, srcDir)}/ —— 请先执行 node scripts/ui-shots.mjs 生成原始截图。`);
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

let missing = 0;
for (const [src, out] of MAP) {
  const srcPath = path.join(srcDir, src);
  if (!fs.existsSync(srcPath)) {
    console.error(`跳过：缺少 ${path.relative(root, srcPath)}`);
    missing += 1;
    continue;
  }

  const image = PNG.sync.read(fs.readFileSync(srcPath));
  const width = image.width >> 1;
  const height = image.height >> 1;
  const dst = new PNG({ width, height });

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      // 2×2 box filter：四邻域求平均，避免最近邻降采样把细笔画（1px 边框、小字）丢掉
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const si = ((y * 2 + dy) * image.width + (x * 2 + dx)) << 2;
          r += image.data[si];
          g += image.data[si + 1];
          b += image.data[si + 2];
          a += image.data[si + 3];
        }
      }
      const di = (y * width + x) << 2;
      dst.data[di] = r >> 2;
      dst.data[di + 1] = g >> 2;
      dst.data[di + 2] = b >> 2;
      dst.data[di + 3] = a >> 2;
    }
  }

  const buffer = PNG.sync.write(dst, { deflateLevel: 9, colorType: 6 });
  fs.writeFileSync(path.join(outDir, out), buffer);

  const before = Math.round(fs.statSync(srcPath).size / 1024);
  const after = Math.round(buffer.length / 1024);
  console.log(
    `${out.padEnd(18)} ${image.width}x${image.height} -> ${width}x${height}  ${before}KB -> ${after}KB`
  );
}

console.log(`\n已写入 ${path.relative(root, outDir)}/`);
if (missing > 0) {
  console.error(`有 ${missing} 张源图缺失，请先重新执行 node scripts/ui-shots.mjs`);
  process.exit(1);
}
