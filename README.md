<div align="center">

![Ghosyn 项目横幅](./docs/images/banner.png)

# Ghosyn

**统一驾驭 Claude Code · Codex · Antigravity · Pi 容器 · OpenCode 的自托管 AI 工程与智能指挥台**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Engines](https://img.shields.io/badge/Engines-Claude%20%7C%20Codex%20%7C%20AGY%20%7C%20Pi%20%7C%20OpenCode-E08B5B?style=flat-square)](#-核心功能演示)
[![Sandbox](https://img.shields.io/badge/Sandbox-Rootless%20Podman%20%2B%20Pasta-892CA0?style=flat-square&logo=podman&logoColor=white)](https://podman.io/)
[![Gateway](https://img.shields.io/badge/Gateway-Chat%20%7C%20Responses%20%7C%20Anthropic-111827?style=flat-square)](#5-三协议网关与容器沙箱)

[核心功能演示](#-核心功能演示) · [核心能力](#-核心能力) · [架构总览](#-架构总览) · [快速开始](#-快速开始) · [部署指南](./deploy/README.md)

</div>

---

**Ghosyn**（原 SuperAgent）是一款自托管的多引擎 AI Agent 运行时与商业级全平台控制平面。它将 **Claude Code、OpenAI Codex、Antigravity (`agy`)、Rootless Podman 隔离容器（Pi）、OpenCode 与 0 Token 脚本**接入统一指挥台，打通从 **微信 / 飞书 / QQ / 邮件 / Web 控制台（含随身工作舱 PetDeck）** 派单，到 Git Worktree 并发开发、容器硬门禁验收与自动运维自愈的完整工程闭环。

> 领域内核（`src/core/`）、策略/准入/限额及基础文本工具源自 MIT 开源原型 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（commit `8c32a9d`）。完整署名与许可证见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 🎬 核心功能演示

### 1. 多引擎直播工作台（`#/workbench`）：同题 PK × 实时改向 × 热交接 × 预览批注
> 同时向多个引擎派发独立 Worktree 分支并行实现；实时展示思考流与文件变更，支持 25 MB 附件直传与工作区文件编辑、运行中 `Steer` 纠偏、跨引擎 `Handoff` 交接及预览点击元素改码。

<div align="center">
  <img src="./docs/images/demo-workbench.gif" alt="Ghosyn 多引擎直播工作台演示：同题对比、实时改向、热交接与预览批注" width="900" />
</div>

### 2. 能力与插件中心（`#/hub`）：四象限预设 × 零代码声明式插件热装试跑
> 内置办公、编程、规划、设计四象限预设与场景角色；支持通过表单或 JSON 免重启热加载自定义 HTTP / 受控 CLI / SOP 模板插件，并提供在线试跑与 Vault 密钥脱敏。

<div align="center">
  <img src="./docs/images/demo-hub-plugins.gif" alt="Ghosyn 能力与插件中心演示：四象限预设、零代码插件热装与试跑" width="900" />
</div>

### 3. SA 助手 × 0 Token 路由 × 看门狗自愈 × L3 短码安全闸门
> 多端消息经 0 Token 路由预分析决策续做 / 分叉 / 新建；60 秒看门狗捕获 `exit 0` 软失败并自动排障归因；涉及高危配置或宿主机变更时由 L3 闸门推送 4 位短码卡片等待确认。

<div align="center">
  <img src="./docs/images/demo-director-safety.gif" alt="Ghosyn SA助手与 L3 安全闸门演示：多端派单、路由预分析、软失败自愈与短码审批" width="900" />
</div>

### 4. AI 工具中心（`#/tools`）& 三协议 5 层缓存网关与健康熔断
> 统一探测、升级与管理宿主机 AI CLI 和 Podman 容器镜像，支持跨工具 MCP / Skill 无损同步；底层三协议网关提供 5 层 Prefix Cache 省钱、特征重写提速与 3 错熔断切备源。

<div align="center">
  <img src="./docs/images/demo-tools-gateway.gif" alt="Ghosyn AI 工具中心与三协议网关演示：一键升级、缓存命中与熔断切换" width="900" />
</div>

---

## 🔥 核心能力

![Ghosyn 六大核心能力全景矩阵](./docs/images/features.png)

### 1. 多引擎工作台与 6 大执行器
- **统一执行器矩阵**：同时接入 `pi`（Podman 容器）、`claude-code`、`codex`、`agy`（Antigravity CLI）、`opencode` 与 `script`（0 Token 确定性脚本），统一走实时 SSE 过程总线与账本计量。
- **附件直传与工作区管理**：支持最高 **25 MB** 任意二进制与图片流式上传及未建单零竞态暂存（`workbench-attachments.ts`），内置工单文件树浏览、新建目录与受控编辑（`FileInspector`）。
- **直播协作流**：支持多引擎同题对比（`/api/workbench/compare`）、运行中改向（`steer`）、跨引擎热交接（`handoff`）及应用预览点击 DOM 元素回传改码。

### 2. SA 助手、随身工作舱与 L3 安全治理
- **全渠道直达与随身工作舱（PetDeck）**：支持微信（个人 iLink 扫码免公网 IP / 企微 / 公众号）、飞书（长连接 WS Card 2.0）、QQ 机器人（原生交互按钮）、7 种预设邮箱及控制台；控制台内置 **Ghosyn 巡游浮宠与四标签随身工作舱（待办 / 工位 / 问 SA / 脉搏）**，支持跨页原地审批与防双响轻提示音。
- **0 Token 路由与 167 动作**：新需求自动判别原地续做 / `--fork` 继承 Pi 会话 / 新建 / 按钮询问；以 6 组工具收敛 167 个原子动作，支持按领域渐进裁剪工具描述与 18 个配置区自然语言热更新。
- **看门狗自愈与 L3 闸门**：60 秒后台盯盘配合 `command-outcome` 识别退出码 `0` 软失败并自动排障与活动归因；高危动作经 3 档自主权拦截，生成 4 位短码二次确认并全链路脱敏密钥。

### 3. 研发工厂、DAG 编排与可信门禁
- **Git Worktree 并发与行级审查**：同仓库多工单独立分支并行改码，网页端支持点击代码行添加批注打包返工，签核绑定 SHA 与树指纹防篡改，合并冲突自动回滚保护主干。
- **SVG DAG 编排与智囊会商**：支持最多 30 节点（工单 / 会商 / SA 助手 / 人工审批）混合编排，恒定 `executionId` 确保崩溃重启零重复派单；支持 5 角色子代理工单内并发协作与写锁控制。
- **容器硬门禁与 `browser_verify`**：Goal 验收拒判无证据 `met:true`，内置 Playwright + `http-dom` 双引擎端到端校验并签发结构化交付回执；连续失败先诊断根因，再按预算阶梯升级模型。

### 4. 插件中心、工具同步与长期进化
- **全能中心与零代码插件**：提供四象限内置套件、5 套场景角色预设，以及无需写后端代码即可热启停的声明式扩展（HTTP / 受控 CLI `shell:false` / SOP 模板），支持停用与后端路由 404 联动。
- **跨工具 MCP / Skill 同步（`#/tools`）**：统一探测宿主机 AI 工具版本与登录状态、一键升切并支持 `npmmirror` 自动回退；基于无损 JSONC/TOML 编辑为 `pi / claude-code / codex / opencode / agy` 五大工具同步 MCP 与 SKILL 目录，并支持服务商双模式与本地代理实测。
- **记忆与技能自进化**：三层记忆支持 5 路无截断精确召回与 0 Token 偏好学习；技能返工自动起草候选版并跑历史 Benchmark 做 A/B 零退化检验，随时可回滚。

### 5. 三协议网关与容器沙箱
- **三协议省钱模型网关**：统一代理 `openai-completions`、`openai-responses` 与 `anthropic-messages`，支持 `/v1` 去重、5 层 Prefix Cache 命中精算、中转字节重写提速、长推理防断流、超限截图自动瘦身、4 级跨商降级与 3 错 5 分钟熔断。
- **Rootless Podman 沙箱与凭据卫生**：工单容器强制 `--read-only` 与 `pasta --no-map-gw` 微隔离，共享 11 桶依赖缓存与 20 秒极速 `repack` 镜像叠装；Vault 采用 AES-256-GCM 静态加密，SSH 私钥入 `ssh-agent` 即删、GitHub PAT 仅走内存变量、预览代理锁定 Opaque Origin CSP，并提供 8 MiB 校验断点上传、反炸弹解压与 SQLite `VACUUM INTO` 不停机热备。

### 6. 全端控制台与开放生态
- **现代 PWA 控制台**：24 个一级路由、PC 侧边栏 + 手机 5 格底栏全适配、三套工程主题、⌘K 全局跨库瞬搜及受控脱敏 Web 终端。
- **开放运维能力**：支持多机远程执行节点集群（Remote Nodes）、五域最小权限 Scoped API Key（`sak_`）、双向 HMAC Webhook（对接 GitHub 与常见监控告警）、0 Token `http_watch` 巡检及内置 AppSec 攻防双安全工作台。

---

## 🏗 架构总览

![Ghosyn 五层架构总览](./docs/images/architecture.png)

系统自上而下分为五层：**多端与开放接入层 → SA 助手与编排层 → 能力插件与可信层 → 多引擎与容器沙箱工厂 → 三协议网关与治理底座**。消息与事件从各渠道进入后，由 SA 助手完成路由、编排与 L3 审批；任务调度至各执行引擎或独立 Podman 容器运行；模型流量统一走零密钥三协议网关、健康熔断与 Vault 脱敏。

> 全部展示图与动图源文件位于 [`docs/images/src/`](./docs/images/src/)，执行 `python docs/images/src/render_assets.py` 可一键重新生成。

---

## ⚡ 快速开始

### 环境要求
- **Node.js** `>= 22.19`（使用内置 `node:sqlite` 与 `--experimental-transform-types`）
- **pnpm** `10+`
- **Podman**（Linux 宿主机运行隔离容器所需；本地开发、CLI 执行器与单测支持 Windows / macOS / Linux）

### 安装、构建与校验

```bash
# 安装后端依赖并构建控制台（产物输出至 src/admin/web-next）
pnpm install
pnpm --dir web install
pnpm --dir web build

# 类型检查与自动化测试
pnpm typecheck
pnpm --dir web typecheck
pnpm test
pnpm --dir web test
```

### 运行守护进程与 CLI

```bash
# Linux / macOS / Git Bash 本地开发体验
pnpm dev

# Windows PowerShell 本地启动示例
$env:SA_ADMIN_HOST="0.0.0.0"; $env:SA_ADMIN_PORT="3000"; $env:SA_DEV_AUTO_AUTH="1"; pnpm daemon -- --config examples/config.local.json

# 生产模式启动与命令行调用
pnpm daemon
pnpm sa tickets
pnpm sa ask "用 Codex 审查当前仓库鉴权边界" --source cli
```

- **Linux 生产部署**：Rootless Podman、`pasta` 网络、容器构建与 `systemd --user` 托管详见 [**deploy/README.md**](./deploy/README.md)（脚本：[deploy/deploy.sh](./deploy/deploy.sh)、[deploy/pi-container.sh](./deploy/pi-container.sh)、[deploy/superagent.service](./deploy/superagent.service)）。

<details>
<summary>📁 展开查看目录结构（217 源文件 / 99 测试套件）</summary>

```text
ghosyn/ (superagent)
├── src/
│   ├── admin/          # 控制台 API、鉴权、25MB 附件暂存、API Key、Webhook、热备与双态预览代理
│   ├── assessor/       # 任务评估与多协议模型调用封装
│   ├── cli/            # 命令行工具 `sa`
│   ├── contracts/      # 统一任务契约与三档纠偏
│   ├── control/        # 守护进程本地控制面
│   ├── core/           # 工单状态机与领域内核
│   ├── council/        # 5+1 多角色智囊会商
│   ├── director/       # SA 助手（0 Token 路由、167 动作、L3 闸门、看门狗、软失败自愈与故障归因）
│   ├── effects/        # 副作用队列
│   ├── eval/           # 持续基准评测
│   ├── executor/       # 6 大执行器（Pi / Claude / Codex / AGY / OpenCode / Script）、Activity 总线与工具版本中心
│   ├── gateway/        # 三协议本地网关、字节重写、健康熔断与缓存计费
│   ├── goal/           # 容器硬门禁、根因分类升模与交付回执
│   ├── infra/          # 基础设施工具与命令垫片
│   ├── ledger/         # 用量账本与审计日志
│   ├── mcp/            # Worker MCP 服务端 & 外部 MCP 管理器
│   ├── memory/         # 三层记忆与 5 路召回
│   ├── missions/       # SVG 可视化 DAG 编排与崩溃零重派
│   ├── net/            # 代理网络请求与长超时传输封装（proxy-fetch / long-fetch）
│   ├── outbox/         # 外发消息队列
│   ├── pentest/        # AppSec 防御工作台与授权渗透引擎
│   ├── plugins/        # 热插拔插件注册表、四象限套件、角色预设与零代码自定义加载器
│   ├── projects/       # 项目库（断点上传 / 反炸弹解压 / 快照 / Git Worktree / GitHub 同步）
│   ├── remote/         # 远程执行节点池
│   ├── runtime/        # 插件装配与控制台生命周期
│   ├── scheduler/      # Vixie Cron、0 Token http_watch 与巡检
│   ├── shared/         # 前后端共享 API 契约与路径安全守卫（path-guard.ts）
│   ├── skills/         # 技能 SOP 与 A/B 零退化进化
│   ├── sources/        # 微信 / 飞书 / QQ / 邮箱 / GitHub 通道接入
│   ├── ssh/            # SSH 指纹固化与连接管理
│   ├── store/          # SQLite 持久化层
│   ├── tools/          # 跨工具 MCP/Skill 无损同步引擎、本地代理与连通探测
│   ├── verify/         # Playwright + HTTP-DOM 双引擎浏览器端到端自检
│   ├── web/            # 联网搜索与网页抓取
│   ├── daemon.ts       # 守护进程入口
│   └── runtime.ts      # 系统主装配入口
├── web/                # React 18 + Vite + PWA 前端（24 路由 / 文件浏览器 / 随身工作舱 PetDeck / 构建至 src/admin/web-next）
├── docs/images/        # 展示静态图、演示动图与渲染脚本
├── deploy/             # Containerfile、pasta 容器脚本与 systemd 单元
├── examples/           # 配置示例
└── tests/              # 92 套后端测试（另 web/tests/ 含 7 套前端测试）
```

</details>

---

## 🙏 致谢与协议

- 核心领域内核及基础模块基于 MIT 协议移植自 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)。
- 其余第三方开源致谢与完整许可证见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
