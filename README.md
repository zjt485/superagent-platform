# Superagent Platform (Grok Bot) — 本地自托管 & 多角色产研数字员工平台

> 开源本地自托管的多 Agent 产研工作台与 Electron 桌面端应用：直接运行在家中或团队的闲置电脑上，可关联本机项目目录与 GitHub 仓库，无需公网 IP / 内网穿透即可通过企业微信长连接在群聊发布任务与审批合并，并在桌面端实时追踪每个项目进度与每位 Worker 的工单完成情况。

![项目概览](docs/screenshots/03-project-overview.png)

---

## 一、设计理念（Design Philosophy）

Superagent Platform 围绕「**把 AI 从一次性聊天框，变成可协作、可治理、可交付的数字研发团队**」这一目标，提炼出六条核心设计原则：

### 1. 数字员工是团队成员，而非临时会话
每个项目维护一支可编排的 **Bot 团队（Roster）**。每个 Bot 拥有独立的人设 Prompt、角色职责、模型配置、工具权限策略与持久沙箱环境（如默认内置的 4 角色产研模板：`@researcher`、`@pm`、`@engineer`、`@qa`）。成员之间可通过结构化的 `handoff` 工具显式交接上下文，形成「调研 → 拆解 → 编码提 PR → 回归验证」的流水线协作，同时受 `maxHandoffHops`、防自交接和预算熔断保护。

### 2. 外部 IM 单入口，平台内多 Bot 路由
在企业微信 / 飞书群中，团队只需拉入**一个**统一机器人入口（如 `@Superagent`），即可在群里通过纯文本 `@engineer`、`@pm` 点名委派，或直接描述需求交由 **Core Router** 按职责自动分派。所有 Bot 回帖统一携带 `[角色 · 职责]` 署名，并与 Web「协作房间」通过 SSE 实时双向同步。

### 3. 控制面与执行面严格分离（Router vs. Executor）
- **Router（决策面）**：只读取当前线程的状态板（项目策略、可用 Bot、活跃工单、历史上下文与本批触发事件），输出严格校验的结构化决策 JSON（`new` / `attach` / `ignore` / `stop` / `command`），**绝不直接读写代码或执行命令**。
- **Executor（执行面）**：在隔离的 Git Worktree 与沙箱中运行，专注读代码、改文件、跑验证与交接；**禁止 Agent 直接 `git push` 或操作远端 PR**，最终交付统一收口到平台 `GitDeliveryProvider`（通过短生命周期 GitHub App Installation Token 推送分支并开 PR），确保交付安全且可追溯。

### 4. Suggest, don't send（工具级审批与断点续跑）
对高风险操作遵循「先提议、经确认再执行」：
- 每个工具（含内置工具、浏览器工具、外部 MCP 工具）均可配置 `allow` / `confirm` / `deny` 策略；
- 命中 `confirm` 时，Executor **自动冻结当前 Turn 并将完整对话与待调用参数持久化为 `checkpoint`**，向 Web 审批收件箱与飞书交互卡片推送操作预览；
- 经人工批准或拒绝后，Turn 从断点无缝续跑，不丢失上下文；
- 代码合入主干保留人工 Review 边界，Bot 只开 PR 不私自合入 `main`。

### 5. 零门槛渐进式接入（Progressive Adoption）
所有外部系统都是可插拔连接器，而非前置门槛：
- **本地开箱即用**：默认内置嵌入式 PGlite 数据库、`fake` 运行时与 `mock` GitHub，一行 `pnpm demo` 即可完整体验；
- **按需平滑升级**：随时在 `.env` 中切换为真实 PostgreSQL + Redis、任意 OpenAI-compatible 大模型（DeepSeek / OpenAI / vLLM 等）、企业微信（智能机器人长连接 + 自建应用扫码 OAuth）、飞书、真实 GitHub App 与 Docker 持久沙箱。

### 6. 静默自治与全链路可观测（Quiet-by-Default & Observable）
- **7×24 自治巡检**：支持 Cron 定时与 GitHub 事件触发，遵循「**无事不扰（quiet-when-clean）**」原则——巡检无异常时静默归档，仅在发现问题或产出变更时通知团队；
- **实时围观与全量审计**：Web 房间右侧面板通过 SSE 实时流式呈现每个 Turn 的工具调用、终端日志、浏览器截图产物；Token 消耗、成本估算、Router 决策与所有管理操作均写入审计与用量表。

---

## 二、系统架构

### 整体分层与数据流

```mermaid
flowchart TD
    subgraph Ingress["外部入口与事件源"]
        WebUI["Web 协作房间 / 控制台<br/>(React 18 + SSE)"]
        WeCom["企业微信<br/>智能机器人 WS 长连接 + 自建应用 OAuth"]
        Feishu["飞书<br/>事件订阅 + 交互审批卡片"]
        GHWeb["GitHub Webhook<br/>(push / pull_request)"]
        Cron["7×24 Routines 调度器<br/>(5 段 Cron)"]
    end

    subgraph Control["统一控制面 (server/src/core/)"]
        Intake["Intake & 命令解析<br/>(/bind /help /status /approve /cancel /retry)"]
        Triggers[("triggers & threads")]
        Router["Core Router<br/>(Rule / LLM 状态板决策)"]
        Queue[("tickets / mandates / session_turns")]
    end

    subgraph Execution["隔离执行面 (Core Worker / Inline Worker)"]
        Dispatcher["Dispatcher (带租约心跳 / 并发上限 / 预算护栏)"]
        Worktree["Git Bare Cache + Per-Ticket Worktree<br/>(refs/remotes/origin/* 隔离追踪)"]
        Runtime["Turn Runtime<br/>(openai / command / fake)"]
        Gate{"Tool Gate<br/>allow / confirm / deny"}
        Checkpoint[("action_approvals<br/>Checkpoint 冻结/续跑")]
        subgraph Tools["Bot 能力面"]
            Sandbox["Bot 持久沙箱<br/>(Local / Docker)"]
            Browser["内置浏览器工具<br/>(Playwright + 截图产物)"]
            MCP["MCP 连接器<br/>(HTTP / SSE / Stdio)"]
        end
    end

    subgraph Delivery["交付与回传面"]
        GitDeliver["GitDeliveryProvider<br/>(支持 Agent 自提交检测 + GitHub App 推分支建 PR)"]
        Outbox[("outbox_events<br/>幂等去重 + 指数退避重试")]
        SSE["ProjectEventBus (SSE 实时广播)"]
    end

    WebUI & WeCom & Feishu --> Intake --> Triggers
    GHWeb & Cron --> Triggers
    Triggers --> Router --> Queue
    Queue --> Dispatcher
    Dispatcher --> Worktree --> Runtime
    Runtime --> Gate
    Gate -- "allow" --> Tools --> Runtime
    Gate -- "confirm" --> Checkpoint
    Checkpoint -- "批准 / 拒绝 resume" --> Queue
    Runtime -- "handoff" --> Triggers
    Runtime -- "ready" --> GitDeliver
    GitDeliver --> Outbox
    Dispatcher --> Outbox
    Dispatcher --> SSE --> WebUI
    Outbox --> WeCom & Feishu
```

### 核心子系统说明

| 子系统 | 源码位置 | 职责与关键机制 |
| --- | --- | --- |
| **HTTP API & 控制台装配** | `server/src/app/` | Fastify 实例、Cookie Session + CSRF 校验、RBAC 权限（`owner` / `maintainer` / `member` / `viewer`）、SSE 实时流、Webhook 与 REST 路由 |
| **统一决策内核（Router）** | `server/src/core/router/` | 渲染线程状态板（区分历史摘要与当前批次防提示词污染），支持 `rule` 与 `llm` 双模式，内置宽容 JSON 提取、空值归一化与成本记账 |
| **执行调度内核（Worker）** | `server/src/core/worker/` | 按项目并发上限认领 `session_turns`、租约心跳与僵死回收（Reaper）、多 Bot `handoff` 跳数与防自交接守卫、独立进程或 `INLINE_WORKER=true` 内嵌运行 |
| **多模型运行时与门禁** | `server/src/core/agent/` | `OpenAiTurnRuntime`（任意 OpenAI-compatible 端点 + Tool Calling；内置 `glob_files`、`grep_files`、行号范围 `read_file`、局部替换 `edit_file`、Per-Bot 模型配置、上下文压缩与 429/5xx 指数退避重试）、`ProcessTurnRuntime`（外部 CLI Agent）、`FakeTurnRuntime`，内置 `gate.ts` 工具审批门禁 |
| **Git 缓存与 PR 交付** | `server/src/core/worker/worktree.ts`<br/>`server/src/core/worker/delivery.ts`<br/>`server/src/worker/git.ts` | 每项目维护 `--bare` 缓存仓（`+refs/heads/*:refs/remotes/origin/*` 避免 `fetch --prune` 破坏未推分支），每工单独立 Worktree；交付阶段自动兼容「未提交改动」与「Agent 已本地 commit 领先主干」两种场景，统一推送并创建 GitHub PR |
| **沙箱 / 浏览器 / MCP** | `server/src/core/sandbox/`<br/>`server/src/core/mcp/` | `LocalProcessSandboxProvider` 与 `DockerSandboxProvider`（`deploy/bot-sandbox.Dockerfile`）；`browser_open/click/type/extract/screenshot` 产物自动归档；MCP 支持 Streamable HTTP / SSE / Stdio 协议与一键发现工具 |
| **7×24 定时与事件巡检** | `server/src/core/routines/` | 标准 5 段 Cron 解析与防重调度、GitHub `push`/`pull_request` 触发器、无异常静默（`notifyOnQuiet=false`） |
| **IM 双向适配与可靠回传** | `server/src/im/`<br/>`server/src/services/outbox.ts` | **企业微信**：智能机器人 WebSocket 长连接（群聊 `@` 与单聊 `p2p:` 自动适配）+ 自建应用 PC 扫码 `wwlogin` / 企微内 `oauth2` + `appchat` 建群与扫码入群；**飞书**：事件回调 + 交互式审批卡片；所有出站走 `outbox_events` 幂等队列 |
| **Web & 桌面工作台** | `web/src/`<br/>`desktop/src/` | Electron 主进程守护与系统托盘（`ELECTRON_RUN_AS_NODE` 拉起本地后端 + `INLINE_WORKER` + 开机自启/最小化托盘）+ React 18 全局命令中心（追踪各项目交付进度、每位 Worker 工单完成率、代码 Diff 审阅合并、本机配置与连通性测试） |
| **存储与迁移** | `server/src/db/`<br/>`server/drizzle/` | Drizzle ORM + PostgreSQL（开发/演示零配置自动回落本地 PGlite），涵盖 `0000`–`0010` 完整迁移 |

---

## 三、快速开始

环境要求：**Node.js ≥ 22**、**pnpm ≥ 10**。

### 0. Electron 桌面端（Grok Bot 家庭闲置电脑 7×24 自托管，推荐）

```bash
pnpm install
pnpm dev:desktop    # 构建前后端与桌面壳，启动 Grok Bot Electron 桌面工作台
```

打包成独立桌面安装包（Windows NSIS / macOS DMG / Linux AppImage）：

```bash
pnpm build:desktop  # 构建 web + server + desktop 产物
pnpm pack:desktop   # 生成免安装目录版（desktop/release/）
pnpm dist:desktop   # 构建完整安装器
```

桌面端专为家庭/办公室闲置主机设计：
- **免手动登录 & 托盘驻留**：自动启用 `DESKTOP_MODE=true` 与 `INLINE_WORKER=true`，关闭窗口自动缩小到系统托盘 7×24 待命，托盘菜单支持切换开机自启动；
- **关联本机项目文件夹 + GitHub PAT**：新建项目或连接器页支持调用系统原生文件夹选择框，自动检测 Git 状态（非 Git 目录可一键 `git init`）；配合 GitHub Personal Access Token（`GITHUB_MODE=pat` / `GITHUB_TOKEN`），无需注册 GitHub App 即可创建分支与 PR；
- **企业微信零内网穿透接入**：在桌面端「桌面与通道设置」填入 `WECOM_BOT_ID`、`WECOM_BOT_SECRET` 与 `WECOM_OWNER_USER_ID` 并一键测活，即可通过主动出站 WebSocket 长连接与企微群互通，家中电脑无需公网 IP 或内网穿透；
- **全局工作台 & Worker 追踪**：首页实时展示所有托管项目工单完成率、正在运行的 Worker、待审高风险操作；项目详情「概览」追踪每位 Worker 的已完成/执行中/待审/失败工单数与 Token 消耗；工单页支持直接查看代码 Diff 并一键合并 PR 或本地工作树分支。

### 1. 零凭据本地体验（Web 浏览器）

```bash
pnpm install
pnpm build          # 构建 Web 控制台与服务端
pnpm demo           # 初始化 4 角色产研团队、示例工单与 QA 巡检，并在 :3100 启动
```

浏览器打开 <http://127.0.0.1:3100>，使用**开发登录**输入 `Alice`（Owner）或 `Bob`（Member）即可体验：
1. **协作房间**：在「主协作群」`@engineer` / `@pm` 派单，右侧实时围观 SSE 执行流；
2. **Bot 团队**：编辑各角色人设、工具策略，或开启与单个 Bot 的 1v1 私聊；
3. **审批收件箱**：模拟高风险工具调用拦截、审批与断点续跑；
4. **定时巡检**：查看「每日 09:00 QA 回归与依赖巡检」并一键试跑；
5. **连接器**：绑定本地 Git 仓库 / GitHub App，或接入外部 MCP 服务。

### 2. 本地开发模式

```bash
pnpm dev:api        # 服务端 API（http://127.0.0.1:3000，设 INLINE_WORKER=true 可同进程跑 Worker）
pnpm dev:web        # 前端开发服务器（http://127.0.0.1:5173，自动代理 /v1 与 /webhooks）
pnpm dev:worker     # 独立核心 Worker 进程（生产推荐与 API 分离部署）
```

### 3. 接入真实大模型 + 企业微信 + GitHub App（端到端生产形态）

复制 `.env.example` 为根目录 `.env`，按需填入关键变量：

| 模块 | 关键环境变量 | 说明 |
| --- | --- | --- |
| **基础与运行模式** | `PUBLIC_BASE_URL`、`INLINE_WORKER`、`PGLITE_DIR` / `DATABASE_URL` | 公网 HTTPS 入口（本地联调可用 `cloudflared` 隧道）；生产建议配 `DATABASE_URL` 且关闭 `INLINE_WORKER` |
| **真实大模型** | `AGENT_RUNTIME=openai`、`CORE_ROUTER=llm`<br/>`LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY` | 支持 DeepSeek、OpenAI 及任意 OpenAI-compatible 网关 |
| **企业微信（智能机器人）** | `WECOM_BOT_NAME`、`WECOM_BOT_ID`、`WECOM_BOT_SECRET` | WebSocket 长连接收发群 `@` 与单聊消息，无需配置公网入站域名即可先跑通收发 |
| **企业微信（自建应用）** | `WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_SECRET`<br/>`WECOM_TOKEN`、`WECOM_ENCODING_AES_KEY` | 支持 PC 浏览器扫码登录（`wwlogin`）、企微内免登（`oauth2`）及应用群自动拉人 |
| **真实 GitHub App / PAT** | `GITHUB_MODE=auto\|pat\|app`<br/>`GITHUB_TOKEN` 或 `GITHUB_APP_ID` + 私钥 | `pat` 模式只需一个含 `repo` 权限的 Personal Access Token；`app` 模式需开启 Repository `Contents` 与 `Pull requests` 读写权限 |

连通性自检（不打印任何密钥）：

```bash
pnpm --dir server exec tsx src/scripts/wecom-probe.ts
```

IM 群聊 / 单聊常用指令（群聊需 `@Superagent` 触发）：

| 指令 | 作用 |
| --- | --- |
| `/bind <项目标识>` | 将当前企微群或单聊会话绑定到指定项目，并同步挂载至 Web「主协作群」 |
| `/help` | 查看可用命令列表 |
| `/status [工单号]` | 查看当前线程或指定工单的最新阶段与状态 |
| `/diff [工单号]` | 在群聊直接预览当前工单的代码改动统计与关键 Diff |
| `/approve [工单号]` | Maintainer/Owner 批准处于 `plan_review` 的计划或冻结在 `waiting_approval` 的高风险工具调用 |
| `/reject [原因]` | Maintainer/Owner 拒绝当前挂起的高风险工具审批并反馈给 Bot |
| `/merge [工单号]` | Maintainer/Owner 在群聊直接合并已就绪的 GitHub PR 或本地工作树分支并关闭工单 |
| `/retry [工单号]` | 重新排队并重试指定工单 |
| `/cancel [工单号]` | 取消进行中的工单与 Turn |

---

## 四、目录结构

```text
superagent-platform/
├── server/
│   ├── src/
│   │   ├── app/                # Fastify 应用组装与 REST/SSE/Webhook 路由
│   │   ├── core/               # 统一内核：agent(openai/gate)、router、worker、sandbox、mcp、routines
│   │   ├── services/           # 领域服务：项目、成员、Bot、Room、审批、连接器、巡检、Outbox、事件总线
│   │   ├── db/                 # Drizzle Schema、连接管理（PostgreSQL / PGlite）与迁移器
│   │   ├── domain/             # 纯域模型与规则（状态机、OAuth URL、指令解析、策略 Schema）
│   │   ├── im/                 # 企业微信（WS 智能机器人 + 自建应用）与飞书（含交互卡片）适配器
│   │   ├── github/             # GitHub App JWT 鉴权、仓库查询、PR 创建与 Webhook 验签
│   │   ├── worker/             # Git 操作封装（RealGitOps / FakeGitOps）与独立 Worker 入口
│   │   └── scripts/            # 运维诊断脚本（如 wecom-probe.ts）
│   ├── drizzle/                # SQL 数据库迁移（0000 ~ 0010）
│   └── tests/                  # Vitest 单元测试与端到端集成测试
├── desktop/                    # Electron 桌面壳（主进程守护、Preload IPC、托盘、electron-builder）
├── web/                        # React 18 + Vite + TypeScript 极简工作台（含桌面配置页）
├── deploy/                     # bot-sandbox.Dockerfile 与运行时包装模板
├── docs/                       # 架构、内核、API、部署与设计演进文档
└── docker-compose.yml          # 生产编排：api + core-worker + postgres + redis + caddy
```

---

## 五、校验与测试

```bash
pnpm typecheck      # server + web + desktop 全量 TypeScript 类型检查
pnpm test           # Vitest 单元与集成测试套件
pnpm build          # 构建 Web 静态资源、服务端及 Electron 桌面端产物
pnpm build:desktop  # 构建可执行桌面端全部产物
pnpm check          # 一键执行 typecheck + test + build
```

---

## 六、延伸文档

- [架构设计文档（Grok Bot 演进版）](docs/superpowers/specs/2026-11-26-grok-bot-architecture-design.md)
- [分阶段实施计划](docs/superpowers/plans/2026-11-26-grok-bot-implementation-plan.md)
- [系统架构说明](docs/ARCHITECTURE.md) · [核心内核说明](docs/CORE.md) · [界面说明](docs/UI.md)
- [API 文档](docs/API.md) · [部署与联调指南](docs/DEPLOYMENT.md) · [实现状态与验收对照](docs/STATUS.md)

## License

[MIT](LICENSE)
