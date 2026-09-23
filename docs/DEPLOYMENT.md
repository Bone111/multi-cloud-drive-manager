# 部署与安装说明

云桥 CloudBridge 有两套运行形态，共用同一份网盘协议实现与前端界面：

| | Windows 桌面版 | x86 Docker 版 |
| --- | --- | --- |
| 运行位置 | 你的 Windows 电脑 | x86_64 Linux 服务器 / 软路由 / NAS |
| 访问方式 | 直接开窗口 | 浏览器访问 `http://<IP>:<端口>` |
| 网盘协议实现 | Electron 主进程内直连 | 容器内 Node 服务直连 |
| 无头浏览器 | 用本机 Chrome/Chromium | 镜像内置 Playwright Chromium |
| 会话加密 | Windows DPAPI（回退 `safeStorage`） | 环境变量密钥 AES-256-GCM |
| 上传来源 | 本机任意路径（含整目录拖拽） | 浏览器上传，落到容器 spool 再转存 |

---

## 一、Windows 桌面版

### 1. 环境要求

| 项 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11（会话加密针对 DPAPI 优化） |
| Node.js | 20 或更高 |
| 浏览器 | 本机需有 Chrome / Edge / Chromium（登录窗口与二维码渲染用它） |
| 磁盘 | 跨盘转存会在系统临时目录落中转文件，预留足够空间 |

### 2. 安装与运行

```powershell
git clone https://github.com/dandanliangle/multi-cloud-drive-manager.git
cd multi-cloud-drive-manager

npm install

# 开发（Vite 热更新 + Electron，默认 127.0.0.1:5173）
npm run dev

# 生产构建 + 启动
npm run build
npm start
```

`npm run build` 会依次执行 5 步（渲染层类型检查 → 主进程 → preload → 服务端 → vite 打包），
任何一步失败都会中断并打印前 40 行错误。只想跑构建、不要其余副作用时：

```powershell
node scripts/build.mjs
```

### 3. 数据目录

| 内容 | 位置 |
| --- | --- |
| 状态（账号、任务、分享、闲管家配置） | `%APPDATA%\multi-cloud-drive-manager\data\state.json` |
| 登录会话（加密） | `%APPDATA%\multi-cloud-drive-manager\data\sessions.json` |
| 运行日志 | `%APPDATA%\multi-cloud-drive-manager\logs\app.log` |
| 转存中转文件 | 系统临时目录（流程结束自动清理） |

`sessions.json` 的值是字符串 `dpapi:<base64>` 或 `safe:<base64>`，**不是 JSON 对象**。
备份/迁移时整目录拷走即可；换台机器后 DPAPI 解不开，需要重新登录（这是预期行为）。

### 4. 使用前检查

1. 打开应用 → **账号池** → 选择网盘 → 扫码登录；
2. 中国移动云盘点「粘贴授权凭据」（做法见下文第 4 节说明）；
3. 回到**文件管理**确认能列出根目录，再使用转存 / 分享功能。

### 5. 移动云盘为什么不用扫码/短信

- **短信**：官方隐私政策要求账号密码登录必须下发短信验证码，而发码接口挂了阿里云拼图滑块
  （HTTP 200 + `Please Obtain a Slider Puzzle Verification Code First`）。服务端逐次拦住，后台没法代替用户拖动。
- **扫码**：没有可直接调用的二维码接口，且新版登录不种 `Os_Sso_Sid` / `RMKEY` 种子 Cookie，
  “种子兑令牌”的路线同样走不通。

所以走**粘贴授权凭据**，它是官方网页每个请求都在用的 `Authorization` 头，绕开了登录环节本身：

1. 任意浏览器登录 `yun.139.com`；
2. 开发者工具 → 应用 → Cookie → `https://yun.139.com`，复制 `authorization` 的值（或整条 Cookie）；
3. 粘进应用登录弹窗点「连接」。整条 Cookie、单条 `authorization`、一行 curl、裸 base64 都认。

导入时会**真打一次接口**校验（手上那张令牌经常已经过期），剩余有效期不足 15 天会自动续期。

---

## 二、Docker 版（x86_64）

单容器同时提供：Node HTTP/WS 服务 + 无头 Chromium + 已打包的前端静态资源。

### 1. 前置条件

- Docker Engine 20.10+ 与 Docker Compose v2（`docker compose` 子命令）
- 架构 **x86_64 / amd64**（镜像基于 `node:20-bookworm-slim`，未做 arm 适配）
- 约 2 GB 可用内存、2 GB 磁盘（含 Chromium 运行时依赖）

### 2. 构建产物（关键顺序）

**必须在 `docker compose build` 之前先完成一次前端与服务端构建**：Dockerfile 直接消费
`dist/`（前端）与 `dist-server/`（服务端编译产物），镜像内部不装 vite / esbuild。

```bash
npm install
npm run build          # 产出 dist/ 与 dist-server/
```

### 3. 生成会话密钥

```bash
mkdir -p docker
printf 'CLOUDBRIDGE_SESSION_KEY=%s\n' "$(openssl rand -hex 32)" > docker/.env
```

- 密钥至少 32 字节，缺失或过短时容器会**直接退出**并打印 `FATAL: 缺少 CLOUDBRIDGE_SESSION_KEY`。
- **密钥必须持久保存**：更换密钥后 `sessions.json` 全部解不开，所有账号需要重新登录。
- 不要把 `.env` 提交进版本库。

### 4. 启动

```bash
docker compose -f docker/docker-compose.yml up -d --build
docker compose -f docker/docker-compose.yml logs -f
curl -fsS http://127.0.0.1:8080/healthz && echo OK
```

浏览器打开 `http://<服务器IP>:8080`。

不用 compose 时：

```bash
docker build -t cloudbridge:latest -f docker/Dockerfile .
docker run -d --name cloudbridge --restart unless-stopped \
  -p 8080:8080 \
  -e PORT=8080 \
  -e CLOUDBRIDGE_SESSION_KEY="$(openssl rand -hex 32)" \
  -v cloudbridge_data:/data \
  cloudbridge:latest
```

### 5. 环境变量

| 变量 | 默认 | 必填 | 说明 |
| --- | :-: | :-: | --- |
| `CLOUDBRIDGE_SESSION_KEY` | — | ✅ | 会话加密密钥，≥32 字节。缺失即拒绝启动 |
| `PORT` | `8080` | | 监听端口（Dockerfile 里 ENV 是 10000，compose 覆盖为 8080） |
| `HOST` | `0.0.0.0` | | 监听地址 |
| `DATA_DIR` / `CLOUDBRIDGE_DATA_DIR` | `/data` | | 持久化数据目录 |
| `DIST_DIR` | `/app/dist` | | 前端静态资源目录 |
| `CHROMIUM_NO_SANDBOX` | `1` | | 容器内以 `--no-sandbox` 启动 Chromium |
| `CHROMIUM_EXECUTABLE_PATH` | 自动发现 | | **一般不要设置**。留空时按 playwright 缓存目录自动定位；写死路径会因版本目录名变化而失效，导致登录窗口打不开 |
| `UPLOAD_SPOOL_GB` | `4` | | 上传暂存上限（GB），超出后拒绝新上传票据 |

### 6. 数据卷

`/data` 里落地这些内容，`docker compose down` 不会删，`down -v` 才会：

```text
/data/state.json          账号、任务、分享记录、闲管家配置
/data/sessions.json       登录会话（AES-256-GCM 加密）
/data/aliyun-device-id    阿里云盘「设备身份」（一个 UUID，别删）
/data/logs/               运行日志
/data/spool/              上传暂存（未走到 /api/upload/paths 的会由启动清扫按 6 小时回收）
/data/xgj/                闲管家同步数据
```

> `/data/aliyun-device-id` 是阿里云盘认「这台机器」的唯一依据（官方网页把设备身份存在
> `localStorage.cna` 里，请求头 `x-device-id` 与它逐字相等）。云桥每次恢复网页登录态都会把
> 这个固定值写进去，所以**不管容器重启多少次都只占一个登录设备名额**（阿里非会员上限 10 台，
> 满了之后「我的分享」会因为官方网页被顶到「登录设备超限」页而永远读不到）。
> 删掉它不会坏，但下一个名额会被重新占用；想换一台设备身份就删掉它再重启。

备份：`docker run --rm -v cloudbridge_data:/d -v "$PWD:/b" alpine tar czf /b/cloudbridge-$(date +%F).tar.gz -C /d .`

### 7. 容器字体（无头登录的硬前提）

**镜像里如果没有字体，纯文本元素的内容框会塌成 0 高——按钮既看不见也点不到**，
表现为「获取验证码」这类按钮 `getBoundingClientRect().height === 0`，
很容易被误判成“被反爬 SDK 拦了合成点击”。**不是**，缺字体才是真凶。

`docker cp` 只写进容器可写层：`docker restart` 能活、容器重建就没了。重建后请重跑：

```bash
# cb-host 换成你的 ssh 主机别名或 user@host
node scripts/install-container-fonts.mjs cloudbridge cb-host
```

脚本把本机 `C:\Windows\Fonts` 下的中文字体 + 一份 fontconfig 配置拷进容器并重启它。
若字体目录或 ssh 配置不在默认位置，用 `CB_FONT_DIR` / `CB_SSH_CONFIG` 覆盖；主机必须显式给出
（`CB_HOST` 或第 2 个参数），脚本刻意不内置任何默认主机。

### 8. 反向代理与 HTTPS（建议）

置于 Nginx / Caddy 之后并启用 HTTPS。注意一个坑：

> **局域网明文 HTTP + 非回环地址不是「安全上下文」**，浏览器会禁用 `crypto.randomUUID` 等 API，
> 表现为点「开始转存」没反应、不建任务、无提示。用 `http://127.0.0.1:8080` 访问不会复现。
> 给个自签证书或域名走 HTTPS 即可根治。

### 9. 升级

```bash
git pull
npm install && npm run build          # 必须重新构建 dist/ 与 dist-server/
docker compose -f docker/docker-compose.yml up -d --build
docker exec cloudbridge sh -c 'ls -l /app/dist-server/server/index.js'   # 复核产物时间
```

`/data` 卷保留原样，账号与任务不会丢；`CLOUDBRIDGE_SESSION_KEY` 若没变则无需重新登录。

### 10. 卸载

```bash
docker compose -f docker/docker-compose.yml down        # 保留数据
docker compose -f docker/docker-compose.yml down -v     # 连同数据卷一起删除
docker rmi cloudbridge:latest
```

---

## 三、通用排错

| 现象 | 先查这里 |
| --- | --- |
| 容器起不来，日志 `FATAL: 缺少 CLOUDBRIDGE_SESSION_KEY` | `docker/.env` 是否存在、是否 ≥32 字节 |
| 登录窗口/二维码打不开 | `CHROMIUM_EXECUTABLE_PATH` 是否被写死成不存在的版本目录（删掉该变量） |
| 登录页文字全空白、按钮点不动 | 容器缺字体，跑 `scripts/install-container-fonts.mjs` |
| 点转存没反应、无提示 | 是否用局域网明文 HTTP 访问（非安全上下文） |
| 刷新页面后任务进度不对 | 服务端转存记账见 `server/transferOutcome.ts`；先看 `GET /api/state` 里 `plan[].targets[].message` |
| 列目录 500 | 列目录接口 body 是 `{accountId, parentId}`，不是 `{path}` |
| 上传大文件失败 | `/data/spool` 空间、`UPLOAD_SPOOL_GB` 上限、容器内存限额 |
| 想知道某条失败的真实原因 | 直接看 `GET /api/state` 的 `plan[].targets[].message`，比翻日志快 |

## 四、开发与自检

```bash
npm run dev            # 桌面开发模式
npm run dev:server     # 只跑服务端（tsx watch）
npm run build:server   # 只编服务端
npm test               # vitest 单元测试
node scripts/build.mjs # 五步全量构建（含服务端）
```

> 在受限 shell 环境里跑测试若出现「No test suite found / failed to find the current suite」，
> 是子进程池起不来，加 `--pool=threads` 即可，不是测试写坏了。
