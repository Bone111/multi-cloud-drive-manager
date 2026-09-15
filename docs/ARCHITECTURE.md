# 架构说明

## 一、双形态，一套业务实现

桌面版和 Docker 版**共用全部网盘协议实现与前端界面**，差异被压到两个薄适配层里。

```mermaid
flowchart TB
  subgraph R["渲染层 src/  （两形态完全相同）"]
    APP["App.tsx 状态机"] --> VIEWS["views.tsx / xgjView.tsx 七个视图"]
    VIEWS --> BRIDGE["src/web/bridge.ts<br/>统一能力接口"]
  end

  BRIDGE -->|桌面形态：IPC| PRELOAD["electron/preload.ts"]
  BRIDGE -->|浏览器形态：HTTP + WebSocket| HTTP["server/index.ts（Fastify）"]

  PRELOAD --> MAIN["electron/main.ts<br/>IPC 路由 / 窗口"]
  HTTP --> SVC["server/sessionService.ts<br/>store / tasks / wsHub"]

  MAIN --> BIZ["electron/browser.ts  各网盘请求 · 上传 · 转存 · 分享"]
  SVC --> BIZ

  BIZ --> PW["adapters/pwWindow.js（Playwright facade）"]
  PW -->|桌面：webContents 直驱| CW["本机 Chrome/Chromium"]
  PW -->|Docker：playwright-core| HC["容器内无头 Chromium"]
```

要点：

- **`adapters/pwWindow.js` 是唯一的浏览器抽象层**。同一套登录/嗅探代码，桌面形态下驱动
  Electron 的 `webContents`，容器形态下驱动 playwright-core 启动的 Chromium。业务代码不需要知道自己在哪。
- **渲染层不区分形态**。`src/web/bridge.ts` 把 IPC 与 HTTP/WS 两种通道收敛成同一个能力对象，
  视图层只用这一套接口。
- **服务端不需要重写业务**。`server/index.ts` 只做协议转换与状态持久化，业务调用与 IPC 路由指向同一批函数。

## 二、模块划分

| 层 | 目录 | 职责 |
| --- | --- | --- |
| 渲染层 | `src/` | 状态机、七个视图、任务状态工具、显示规则唯一入口 |
| 桌面壳 | `electron/main.ts`、`preload.ts` | 窗口、IPC 路由、登录窗口生命周期 |
| 业务核心 | `electron/browser.ts` | 各网盘统一入口：列表、变更、上传、转存、分享 |
| 网盘协议 | `electron/baiduWeb.ts`、`yun139Web.ts`、`shareHealth.ts`、`xgjSync.ts` | 单平台协议细节 |
| 浏览器抽象 | `adapters/pwWindow.js` | 无头/有头浏览器驱动、请求嗅探、可信输入 |
| 服务端 | `server/` | Fastify HTTP/WS、会话服务、任务、上传暂存、转存记账 |
| 构建脚本 | `scripts/` | 全量构建、测试、容器字体、界面验收 |

**显示规则的唯一入口**（避免同一个判断散落在多个视图里）：

| 规则 | 唯一入口 |
| --- | --- |
| 登录态是否失效 | `src/sessionHealth.ts` |
| 容量 / 会员等级 | `src/storage.ts` + `src/ui.tsx` 的 `StorageBar` / `MembershipBadge` |
| 报错文案 | `src/diagnostics.ts` |
| 任务卡结束状态文案 | `src/views.tsx` 的 `taskEndedLabel` |
| 网盘能力表（是否支持分享等） | `src/providerMeta.ts` |

## 三、关键链路与设计取舍

### 1. 上传：本地文件/目录 → 网盘

```mermaid
sequenceDiagram
  participant U as 用户
  participant R as 渲染层
  participant B as browser.ts
  participant P as 网盘

  U->>R: 拖入文件或整个目录
  R->>R: 展开目录树（浏览器形态走 webkitGetAsEntry 递归）
  R->>B: 提交「文件列表 + 祖先目录计划」
  B->>P: 逐层创建缺失目录（mkdir 后重列父目录捞 ID，有限次重试）
  B->>P: 分片上传（5xx/网络异常重试，重建请求体）
  B->>P: 提交合并
  B-->>R: 三阶段进度（哈希 / 上传 / 提交）
```

设计取舍：

- **祖先目录必须全量推导**，不能只取“文件所在目录”，否则只含子目录的中间层会被漏掉，
  处理更深层文件时父目录查不到，整单失败。
- **目录 ID 读取有唯一入口**：列表接口返回的字段各家不同（百度只给 `fsId`），
  统一走 `fileId || fsId || id` 的取值函数，否则会出现“创建成功但拿不到 ID”。
- **mkdir 之后必须重列父目录并重试**：列表是异步的，新目录不是立即出现。
- **重试必须重建请求体**：`ReadableStream` 只能消费一次。

### 2. 转存：跨网盘

源盘取临时下载直链 → 落本机/容器中转目录 → 上传到目标盘。多目标时逐目标独立记账，
**任意一个目标失败不影响其它目标**。

**记账由服务端权威**（`server/transferOutcome.ts`）：转存循环过去由渲染层驱动，
浏览器一刷新前端循环就没了，而服务端照旧跑完，结果没人接收、状态停在 0%。
现在成功与失败两条分支都由服务端落盘，且**只覆盖本次请求涉及的目标，永不覆盖已经成功的**。
状态判定与渲染层逐字对齐，保证刷新后看到的终态和实际一致。

### 3. 分享健康度

「我的分享」不只信任服务端记录里的状态字段，而是**从外部视角真实探测链接能否打开**，
把登录态、失效页、风控页区分开，判定逻辑集中在 `electron/shareHealthVerdict.ts`。

### 4. 登录驱动（无头浏览器）

- 只使用**可信输入原语**（`inputClick` / `inputType`）；合成 `el.click()` 与“原生 setter 写 value”
  在 Vue 表单里不会触发真实校验。
- 判定“验证码已发送”只能靠**观测到真实请求**，不能“点完就返回已发送”。
- 容器内**必须有字体**，否则纯文本元素高度塌成 0，按钮既看不见也点不到。

### 5. 安全与会话

| 形态 | 加密 | 细节 |
| --- | --- | --- |
| Windows | DPAPI → `safeStorage` 回退 | 存 `%APPDATA%\<app>\data\sessions.json`，值为 `dpapi:<b64>` / `safe:<b64>` 字符串 |
| Docker | AES-256-GCM | 密钥来自 `CLOUDBRIDGE_SESSION_KEY`，缺失直接拒绝启动，不退化成明文 |

会话凭据只落数据目录，不写进项目文件、导出内容或调试日志。

## 四、构建产物

```text
npm run build（scripts/build.mjs，5 步）
  1. tsc -p tsconfig.json --noEmit          渲染层类型检查
  2. tsc -p tsconfig.electron.json          主进程 → dist-electron/
  3. tsc -p tsconfig.preload.json           preload → dist-electron-preload/
  4. tsc -p tsconfig.server.json            服务端 → dist-server/
  5. vite build                             前端 → dist/
```

- **五步是一个整体**：只跑其中几步就部署，容易出现“前端新、服务端旧”的对不上问题，且日志里看不出异常。
- 桌面形态运行 `dist-electron/`，Docker 形态运行 `dist-server/` + `dist/`。
- Dockerfile 直接消费 `dist/` 与 `dist-server/`，因此**构建必须先于镜像构建**（见部署文档）。
