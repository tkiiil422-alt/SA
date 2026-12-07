<div align="center">

![SuperAgent 项目横幅](./docs/images/banner.png)

# SuperAgent

**把 AI 从「一次性聊天框」升级为 7×24 小时在岗的自托管数字工程团队与全平台控制平面**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Sandbox](https://img.shields.io/badge/Sandbox-Rootless%20Podman%20%2B%20Pasta-892CA0?logo=podman&logoColor=white)](https://podman.io/)
[![Protocol](https://img.shields.io/badge/Protocol-MCP%20%7C%20OpenAI%20%7C%20Anthropic-111827)](#架构总览)
[![Console](https://img.shields.io/badge/Console-React%20%2B%20Vite%20%2B%20PWA-61DAFB?logo=react&logoColor=black)](#快速开始)

[核心亮点](#-为什么选择-superagent) · [六大能力矩阵](#-六大核心能力矩阵) · [架构总览](#-架构总览) · [极速上手](#-极速上手) · [部署与运维](#-部署与运维)

</div>

---

> **SuperAgent** 是一个**生产级自托管（Self-Hosted）多模型 AI Agent 运行时与全栈指挥中心**。
> 它将每一次代码研发、主机运维、安全审计与内容生产任务放进**受限的 rootless Podman 沙箱容器**，通过**统一双协议模型网关、成本账本、Vault 密钥保险库与 MCP 协议**严格管控模型与工具权限，并用一套横跨 **Web / PWA / 飞书 / 微信 / QQ / 邮件 / CLI** 的总控大脑，帮你把需求直接变成可验收、可回滚、可追踪的真实交付。

> 核心领域内核（`src/core/`）、策略/准入/限额及基础文本工具源自 MIT 开源原型 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（commit `8c32a9d`）。完整署名与许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## ⚡ 为什么选择 SuperAgent？

市面上的多数 Agent 工具仍停留在「本机裸跑脚本 + 单轮对话」的玩具阶段；**SuperAgent 为真实宿主机与长期工程而生**：

| 维度 | 传统 Agent 工具 | **SuperAgent** |
| :--- | :--- | :--- |
| **执行安全** | 直接在宿主机裸跑命令，误删文件或泄露 `.env` 风险极高 | 每个工单运行在独立 `--read-only` rootless **Podman** 容器，`pasta` 网络仅放行网关与 MCP 端口，彻底隔离宿主机 |
| **交互入口** | 局限于单一网页或终端 | **飞书 / 微信 / QQ（原生交互按钮）/ 邮件 / Web 控制台 / PWA 手机端 / Web 终端 / CLI** 全端同步 |
| **上下文与延续** | 换个需求就重开对话，前功尽弃 | 自动读取 **Pi 1.7.0 历史会话**，智能判断**续做旧工单 / 分叉承接 / 新建任务**，支持 `onComplete` 自动续接 |
| **多模型治理** | 单一模型写死，断连即挂、花费失控 | 兼容 **OpenAI & Anthropic** 双协议网关，自动发现模型、健康探测与故障自动降级、缓存命中统计与预算熔断 |
| **高危管控** | 模型幻觉误操作直接改崩配置 | **L3 安全闸门**：写配置、宿主机命令、服务启停、密钥变更强制代码级 `/确认` 短码审批 + 日志递归脱敏 |
| **开发与交付** | 改完即止，缺少规范与回滚 | 支持 **Git Worktree / Copy / Direct（自动快照回滚）**、**GitHub 双向同步**、DAG 任务编排与命令+AI 联合验收 |

---

## 🚀 六大核心能力矩阵

![SuperAgent 六大核心能力](./docs/images/features.png)

### 1. 总控 AI 助手（Director）—— 懂全局、会路由、能自愈的指挥官
- **全渠道无缝指挥**：原生接入**飞书**（Webhook / 长连接 WebSocket）、**微信**（个人微信 iLink 扫码 / 企业微信 / 公众号 / Webhook）、**QQ 官方机器人**（支持原生可点击交互卡片按钮）、**Web 控制台**（真·逐字 SSE 流式输出 + 乐观发送气泡）与 **CLI**。
- **代码级任务路由预分析**：收到新消息先做路由评估，自动识别**原工单续做 / 分叉承接 / 新建工单 / 先问清楚**；低风险直接执行，拿不准时生成交互按钮交由主人拍板。
- **命令自愈与看门狗（Watchdog & Command Outcome）**：实时感知执行异常与卡顿，支持 `onComplete` 自动续接下游动作（部署、验收、汇报），并在主模型故障或超时时自动降级到备选模型无缝接管。
- **全平台与宿主机掌管**：一句话查询全局态势与花费，支持动态调整**全部 17 个平台配置分区**（模型路由、并发预算、受理策略、通道凭据、联网搜索、协作角色、SSH 全局策略等）及受控宿主机巡检（自动屏蔽敏感路径）。
- **L3 安全闸门与递归脱敏**：所有写配置、宿主机操作、服务启停、镜像删除与密钥变更均需 `/确认` 或 `/取消` 二次放行；确认卡片与审计日志自动递归脱敏密钥。

### 2. 容器沙箱与研发工厂（Podman + DevEnv + GitHub Sync）
- **Rootless Podman 强隔离**：每个工单独占 `--read-only` 容器实例，`pasta` 网络仅转发网关与 MCP 端口，从网络层阻断容器对宿主机本地内网服务的探测。
- **Pi 版本与共享开发环境管理**：支持在线检查/构建/切换 Pi 执行器镜像（`Containerfile.pi`），以及一键构建或极速复用（`repack`）预装浏览器、数据库与调试工具链的开发环境镜像（`Containerfile.dev`）。
- **项目库、多模式挂载与 GitHub 同步**：支持目录导入与大文件分片上传，提供 `copy`（沙箱副本）、`direct`（直改原件 + 自动快照可回滚）与 `worktree` 隔离模式；支持 `AGENTS.md` 规范注入、**GitHub 仓库同步与 PR 联动**，以及带令牌的**实时预览代理（Preview Proxy）**。

### 3. 多模型统一网关、DAG 编排与多角色协作
- **双协议统一网关与健康自愈**：统一托管 `openai-completions` 与 `anthropic-messages` 上游，内置模型自动拉取（`discover`）、代理请求（`proxy-fetch`）、连通性测通、健康监测（`gateway/health`）、Prefix Cache 命中统计与每日花费熔断。
- **智能路由与团队协作**：集成任务前选模评估（`assessor`）、多角色讨论会商（`council`）、工单内多子代理并行协作（`collab`），以及可视化 **DAG 多阶段任务编排（Missions）** 与 **Goal 命令+AI 联合验收闭环**。

### 4. 三层长期记忆、技能 SOP 与主动巡检
- **越用越懂你的三层记忆（Memory）**：自动沉淀并检索**用户偏好、项目知识、任务复盘**，持续对齐你的工作习惯与代码品味。
- **技能库与插件系统（Skills & Plugins）**：将成熟工作流固化为可复用 SOP 技能，支持热插拔子系统扩展。
- **定时调度与零成本巡检（Scheduler）**：支持 Cron 定时派单、总控周期性巡检以及零 Token 消耗的 HTTP 站点探活监控。

### 5. 安全防御工作台、密钥保险库与远程终端
- **防御工作台（`#/defense`）与渗透工作台（`#/pentest`）**：提供纯防御视角的应用安全代码审查、基线核查与加固闭环（内置 6 套防御 Playbook），以及内部红队评估工作台，支持一键生成并邮件推送安全报告。
- **Vault 密钥保险库 & SSH 托管**：凭据加密存储于宿主端，仅在工单明确授权后按需注入，容器内绝不留存宿主机明文密钥；支持 Web 远程终端（`#/terminal`）与远程节点管理（`#/remote`）。

### 6. 开放集成生态与 PWA 移动体验
- **开放 API 与外部生态**：提供可细粒度管理的 **API Keys**、**Webhooks 事件推送**、**外部 MCP 服务挂载（`mcp/external`）** 以及 **IMAP/SMTP 邮件通道**，轻松接入现有 CI/CD 与内部系统。
- **全功能现代控制台（React + Vite + PWA）**：支持暗色曜黑/暖炭/瓷白多主题、**PWA 桌面/手机安装（`manifest.json`）**，内置长篇小说流水线与番茄发布引擎（`fanqie`）等垂直工作台。

---

## 🏗 架构总览

![SuperAgent 架构总览](./docs/images/architecture.png)

系统采用清晰的分层解耦设计，自上而下分为五层：

1. **多渠道接入层**：飞书 / 微信 / QQ / 邮件 / GitHub / Web 控制台（PWA）/ CLI 统一接入与卡片交互渲染。
2. **总控与编排层**：Director 完成意图理解、代码级任务路由预分析、Pi 历史会话续接、DAG 任务编排（Missions）、多角色会商（Council）与 L3 安全闸门。
3. **能力子系统层**：三层记忆（Memory）、技能库（Skills）、定时调度（Scheduler）、目标验收（Goal）、防御/渗透工作台、小说引擎与外部 MCP 插件。
4. **执行与隔离层**：Rootless Podman + `pasta` 网络隔离、Pi RPC 执行器、子代理协作（Collab）、共享开发环境（DevEnv）与 Git Worktree / 快照引擎。
5. **基础设施层**：双协议模型网关与健康检查、SQLite 持久化存储、Vault 密钥保险库、用量账本（Ledger）、API Keys & Webhooks 治理底座。

> 架构图与展示图源文件位于 [`docs/images/src/`](./docs/images/src/)，可使用 Headless Chrome 随时重新渲染生成。

---

## 📁 目录结构

```text
superagent/
├── src/
│   ├── admin/          # 控制台 HTTP API、鉴权、API Keys、Webhooks、Backup 与静态资源服务
│   ├── assessor/       # 任务复杂度评估与模型路由调用封装
│   ├── cli/            # 命令行工具 `sa`
│   ├── control/        # 守护进程本地控制面
│   ├── core/           # 工单状态机与领域内核
│   ├── council/        # 多角色会商服务
│   ├── director/       # 总控 AI 助手（流式对话、路由预分析、自愈看门狗、主机运维、自动续接）
│   ├── effects/        # 副作用队列与持久化调度
│   ├── eval/           # 评测运行器
│   ├── executor/       # Pi RPC 执行器、协作扩展、Pi 版本与开发环境镜像管理
│   ├── fanqie/         # 番茄小说同步与发布集成
│   ├── gateway/        # 多模型代理网关、健康探活、路径重写与用量定价
│   ├── goal/           # 目标循环验收服务
│   ├── infra/          # 基础设施工具、二维码与命令垫片
│   ├── ledger/         # 用量账本、事件日志与模型选择记录
│   ├── mcp/            # Worker MCP 服务端与外部 MCP 集成
│   ├── memory/         # 三层记忆存储与检索
│   ├── missions/       # DAG 多阶段任务编排
│   ├── net/            # 代理网络请求封装（proxy-fetch）
│   ├── novel/          # 长篇小说流水线与章节质量校验
│   ├── outbox/         # 外发消息队列
│   ├── pentest/        # 防御工作台与安全评估服务
│   ├── plugins/        # 插件注册表与加载器
│   ├── projects/       # 项目库管理、分片上传、快照、worktree 与 GitHub 同步
│   ├── runtime/        # 运行时装配与控制台服务生命周期管理
│   ├── scheduler/      # Cron / Watch 定时调度器
│   ├── shared/         # 前后端共享 API 契约类型
│   ├── skills/         # 技能 SOP 库
│   ├── sources/        # 飞书 / 微信 / QQ / 邮件 / GitHub 消息源接入
│   ├── ssh/            # SSH 连接配置与主机指纹扫描
│   ├── store/          # SQLite 持久化层
│   ├── web/            # 联网搜索与网页抓取服务
│   ├── daemon.ts       # 守护进程入口
│   └── runtime.ts      # 系统主装配入口
├── web/                # React + Vite + PWA 控制台前端（构建产物输出至 src/admin/web-next）
├── deploy/             # Podman Containerfile、容器启动脚本、systemd 单元与部署指南
├── examples/           # 示例配置文件
└── tests/              # Vitest 单元测试与端到端测试套件
```

---

## 🛠 极速上手

### 环境要求
- **Node.js** `>= 22.19`（使用内置 `node:sqlite` 与 `--experimental-transform-types`，零原生编译烦恼）
- **pnpm** `10+`
- **Podman**（Linux 宿主机运行隔离执行容器所需；本地开发、构建与单测可在 Windows / macOS / Linux 直接运行）

### 安装、构建与全量校验

```bash
# 1. 安装后端依赖
pnpm install

# 2. 安装并构建前端控制台（含 PWA 清单与流式 UI）
pnpm --dir web install
pnpm --dir web build

# 3. 类型检查与全量测试
pnpm typecheck
pnpm test
pnpm check
```

### 启动守护进程与 CLI

```bash
# 启动守护进程（需先参照 examples/ 与 deploy/README.md 准备配置文件）
pnpm daemon

# 使用 CLI 查看工单或直接下达指令
pnpm sa tickets
pnpm sa ask "排查当前项目测试状态并生成修复方案" --source cli
```

---

## 🚢 部署与运维

Debian / Linux 宿主机上的 Rootless Podman 配置、`pasta` 网络隔离、Pi / DevEnv 容器构建、`systemd --user` 托管与一键更新脚本，请参阅：

- 部署指南：[deploy/README.md](./deploy/README.md)
- 一键脚本：[deploy/deploy.sh](./deploy/deploy.sh)、[deploy/pi-container.sh](./deploy/pi-container.sh)
- 服务模板：[deploy/superagent.service](./deploy/superagent.service)

---

## 🙏 致谢与协议

- 核心领域内核与部分基础模块基于 MIT 协议移植自 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)。
- 其余第三方开源致谢与完整许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
