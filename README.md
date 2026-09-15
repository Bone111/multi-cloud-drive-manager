# 云桥 CloudBridge

**一个把多家网盘合并到一个界面里管理的工具：跨盘转存、批量分享、分享健康度巡检、闲管家（闲鱼卖家后台）同步。**

![云桥 CloudBridge 文件管理界面](docs/images/01-files.png)

支持 **百度网盘 / 阿里云盘 / 夸克网盘 / 中国移动云盘（139）** 四家，一套代码两种形态：

| 形态 | 说明 | 适合 |
| --- | --- | --- |
| **Windows 桌面版** | Electron 应用，会话用 Windows DPAPI 加密，本地读写文件无大小限制 | 个人主力机，要传大文件 |
| **x86 Docker 版** | 单容器 = Node HTTP/WS 服务 + 无头 Chromium + 打包好的前端，浏览器访问 | 挂在服务器 / NAS / 低配小主机上 7×24 跑，多设备共用一份账号池 |

> 项目处于 `0.1.0` 开发阶段。它直接调用各网盘**网页端当前使用的接口**，接口、权限与风控策略可能被服务商随时调整。请仅对自己有权访问的账号和文件使用。

---

## 功能一览

| 视图 | 做什么 |
| --- | --- |
| **文件管理** | 四个网盘同一套文件列表：进入目录 / 返回上级 / 关键字筛选 / 新建目录 / 重命名 / 删除 / 同盘复制粘贴 / 本地文件与整个目录拖拽上传 / 多选加入转存或分享列表 |
| **批量转存** | 勾选一批文件 → 选多个目标账号（可跨网盘）→ 一次跑完，逐文件报结果，支持中断后继续 |
| **批量分享** | 勾选一批文件 → 统一设有效期 / 公开或私密 / 提取码 → 批量生成**官方**分享链接，一键复制全部结果 |
| **我的分享** | 汇总各家官方分享记录，显示有效期与状态；**健康度检查**判断链接在外部还能不能打开；**一键取消失效分享** |
| **任务中心** | 上传 / 转存 / 分享任务的统一台账：排队 / 运行 / 暂停 / 完成 / 部分失败 / 失败 / 已取消，逐文件结果可查；刷新页面进度不丢 |
| **账号池** | 四家账号集中管理：扫码或凭据登录、会话有效性校验、容量与会员等级、累计容量统计、失效账号重登入口 |
| **闲管家同步** | 对接闲管家（goofish.pro）卖家后台，把「销售中 / 已售」商品批量同步为网盘分享附言模板，支持白名单与模板变量 |

完整功能清单、平台能力矩阵与未完成项见 **[docs/FEATURES.md](docs/FEATURES.md)**。

---

## 界面预览

> 截图由 `scripts/ui-shots.mjs` 用**假数据**驱动真实界面渲染生成，全程不连接任何网盘账号；
> 图中的账号名、文件、分享链接、商品均为示例数据。

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/images/02-transfer.png" alt="批量转存"><br><b>批量转存</b><br><sub>勾一批文件、选多个目标账号（可跨网盘），目录结构原样保留，逐文件报结果</sub></td>
    <td width="50%" align="center"><img src="docs/images/03-share.png" alt="批量分享"><br><b>批量分享</b><br><sub>统一设有效期 / 公开或私密 / 提取码，一次批量生成官方分享链接</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/04-my-shares.png" alt="我的分享"><br><b>我的分享</b><br><sub>汇总各家官方分享记录，健康度检查判断链接还能不能打开，一键取消失效分享</sub></td>
    <td width="50%" align="center"><img src="docs/images/05-tasks.png" alt="任务中心"><br><b>任务中心</b><br><sub>上传 / 转存 / 分享的统一台账，可暂停与继续，刷新页面进度不丢</sub></td>
  </tr>
  <tr>
    <td width="50%" align="center"><img src="docs/images/06-accounts.png" alt="账号池"><br><b>账号池</b><br><sub>四家账号集中管理：扫码登录、会话有效性校验、容量与会员等级、累计容量统计</sub></td>
    <td width="50%" align="center"><img src="docs/images/07-xgj-sync.png" alt="闲管家同步"><br><b>闲管家同步</b><br><sub>把「销售中 / 已售」商品批量同步为网盘分享附言模板，支持白名单与模板变量</sub></td>
  </tr>
</table>

---

## 支持平台与能力

| 能力 | 百度网盘 | 阿里云盘 | 夸克网盘 | 中国移动云盘 |
| --- | :-: | :-: | :-: | :-: |
| 登录方式 | 网页扫码 | 网页扫码 | 网页扫码 | 粘贴授权凭据 |
| 会话校验 / 文件列表 | ✅ | ✅ | ✅ | ✅ |
| 新建目录 / 重命名 / 删除 / 同账号复制 | ✅ | ✅ | ✅ | ✅ |
| 本地上传（含目录、断点重试） | ✅ | ✅ | ✅ | ✅ |
| 跨盘转存 | ✅ | ✅ | ✅ | ✅ |
| 创建分享 / 读取分享 / 取消分享 | ✅ | ✅ | ✅ | ✅ |
| 分享健康度检查 | ✅ | ✅ | ✅ | ✅ |
| 容量与会员等级 | ✅ | ✅ | ✅ | ✅ |

上表表示请求链路已实现；真实可用性取决于账号权限、接口变更、文件类型/大小与风控状态。

---

## 快速开始

### A. Windows 桌面版

```powershell
npm install
npm run dev        # 开发模式：Vite + Electron
# 或
npm run build      # 生产构建
npm start
```

### B. Docker 版（x86_64）

```bash
npm install && npm run build          # 必须先构建，Dockerfile 直接消费 dist/ 与 dist-server/
mkdir -p docker && printf 'CLOUDBRIDGE_SESSION_KEY=%s\n' "$(openssl rand -hex 32)" > docker/.env
docker compose -f docker/docker-compose.yml up -d --build
# 浏览器打开 http://<服务器IP>:8080
```

> 密钥必须持久保存：换了密钥，已保存的登录会话就解不开了。

两个形态的详细步骤、环境变量、升级与排错见 **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**。

---

## 项目结构

```text
src/                     React 渲染层（界面 / 视图 / 状态工具）
  App.tsx                主状态机：账号、文件、转存、分享、任务
  views.tsx              七个视图的展示层
  xgjView.tsx            闲管家同步视图
  web/                   浏览器形态的 bridge（HTTP + WebSocket）
electron/                Electron 主进程 + 全部网盘协议实现
  main.ts                IPC 路由、窗口、登录窗口
  browser.ts             各网盘请求、上传、转存、分享的统一实现
  baiduWeb.ts            百度协议（主进程直连）
  yun139Web.ts           移动云盘协议（纯 Node 实现）
  xgjSync.ts             闲管家同步
  shareHealth.ts         分享健康度探测
server/                  浏览器形态的服务端（Fastify + WS）
  index.ts               HTTP / WebSocket 路由
  sessionService.ts      会话加解密与账号服务
  uploadSpool.ts         上传暂存与回收
  transferOutcome.ts     转存记账（服务端权威，刷新页面不丢进度）
adapters/pwWindow.js     无头 Chromium 的 Playwright facade
docker/                  Dockerfile / compose / entrypoint / healthcheck
scripts/                 构建、测试、容器字体、界面验收脚本
tests/                   单元测试（vitest）
docs/                    部署、功能、架构文档
```

## 技术栈

Electron 36 · React 18 · TypeScript 5 · Vite 6 · Fastify 5 · WebSocket · playwright-core · vitest

---

## 数据与隐私

- 账号、会话、任务、分享记录全部保存在**本机用户数据目录**或容器 `/data` 卷，**不进仓库、不进代码**。
- Windows 优先 DPAPI 加密；Docker 用 `CLOUDBRIDGE_SESSION_KEY` 做 AES-256-GCM 加密，密钥缺失时**直接拒绝启动**而不是退化成明文。
- 跨盘转存会在本机/容器内产生短暂中转文件，流程结束或启动时清扫。
- 仓库内**没有任何真实账号、Cookie、令牌、手机号与内网地址**；`tests/` 里全部是占位数据。

## 已知限制

- 网盘服务不是稳定的公开 API。接口变化时，相关功能需要跟着调整。
- 本仓库目前**不提供安装包**，`npm run build` 只生成可直接运行的构建目录。
- 移动云盘不做短信/扫码自动登录：官方登录页有滑块验证码，且新版登录不种种子 Cookie，所以走「粘贴授权凭据」，详见部署文档。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Windows 桌面版与 x86 Docker 版的部署安装、环境变量、升级、排错 |
| [docs/FEATURES.md](docs/FEATURES.md) | 功能介绍、已完成功能清单、平台能力矩阵、路线图 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 双形态架构、进程/模块划分、关键链路设计取舍 |

## 许可证

[MIT](LICENSE)
