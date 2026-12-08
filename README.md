<div align="center">

![SuperAgent 3.0 项目横幅](./docs/images/banner.png)

# SuperAgent 3.0

**统一驾驭 Claude Code · Codex · Pi 容器 · OpenCode 的 7×24 小时自托管 AI 工程与全能控制平面**

`84,300+ 行 TS/React 源码` · `87 套测试 / 1,095+ 实测用例` · `5 大统一执行器` · `167 个原子动作` · `12 内置插件 + 零代码自定义` · `24 路由 PC+手机全适配`

[![Version](https://img.shields.io/badge/Release-v3.0%20Full%20Overhaul-4C8DFF?style=flat-square)](#-30-全面重构从单一容器代理跃迁为全能多引擎控制平面)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Engines](https://img.shields.io/badge/Engines-Claude%20%7C%20Codex%20%7C%20Pi%20%7C%20OpenCode%20%7C%20Script-E08B5B?style=flat-square)](#-核心功能动图实景演示)
[![Sandbox](https://img.shields.io/badge/Sandbox-Rootless%20Podman%20%2B%20Pasta-892CA0?style=flat-square&logo=podman&logoColor=white)](https://podman.io/)
[![Protocol](https://img.shields.io/badge/Gateway-OpenAI%20Chat%20%7C%20Responses%20%7C%20Anthropic-111827?style=flat-square)](#5-三协议省钱模型网关与实战抗挂黑科技)
[![Tests](https://img.shields.io/badge/Vitest-1%2C075%2B%20Cases-2AC27E?style=flat-square&logo=vitest&logoColor=white)](#-工程质量与全链路测试背书)

[🎬 动图实景演示](#-核心功能动图实景演示) · [🚀 3.0 重构亮点](#-30-全面重构从单一容器代理跃迁为全能多引擎控制平面) · [🎯 四大高能场景](#-四大真实高能场景它到底能为你干什么) · [🏆 降维对比](#-为什么选择-superagent-30降维打击对比) · [🔥 六大能力全景](#-六大硬核能力全景) · [🏗 架构总览](#-五层架构总览) · [⚡ 极速上手](#-极速上手)

</div>

---

> **别再在 Claude Code 终端、Codex 窗口、本地容器、模型中转和飞书/微信之间反复横跳了。**
>
> **SuperAgent 3.0** 是一个从零打磨至生产级的**自托管（Self-Hosted）多引擎 AI 工程运行时与全能控制平面**。它把 **Claude Code、OpenAI Codex、Rootless Podman 隔离容器（Pi）、OpenCode 与 0 Token 脚本**收编进同一座 **ORCA 级实时直播工作台**——支持同题并行对比 PK、运行中实时改向（Steer）、跨引擎热交接（Handoff）与预览页面点击元素批注回传；内置**办公 / 编程 / 规划 / 设计四象限开箱能力中心**与**零代码热插拔插件工作室**；底层依托**三协议 5 层 Prefix Cache 省钱网关**、**滑动窗口健康熔断**、**Goal 硬门禁 + 真浏览器 `browser_verify` 留证**与 **L3 短码安全闸门**，让你在 **微信 / 飞书 / QQ / 桌面与手机 PWA 端**一句话派单，全链路自动闭环交付。

> 领域内核（`src/core/`）、策略/准入/限额与基础文本工具源自 MIT 开源原型 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（commit `8c32a9d`）。完整署名与许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 🎬 核心功能动图实景演示

> 眼见为实——以下 4 组动图完整呈现 SuperAgent 3.0 最核心的实时协同与工程自治能力。

### 1. ORCA 多引擎直播工作台：同题对比 × 实时改向 × 热交接 Codex × 预览元素批注
> 一句话同时派发 **Claude Code** 与 **Codex** 在独立 Git Worktree 分支同题 PK；实时流式展示思考过程、终端 stdout 与 Diff，工具结束自动折叠为分类摘要；执行中途随时发 **`Steer` 实时改向**（携 `sessionId` 续跑），一键 **`Handoff` 热交接**给另一引擎接力审查，更支持在**应用预览里直接点击 DOM 元素写批注**，携 CSS 选择器与视口坐标秒传回引擎改代码！

<div align="center">
  <img src="./docs/images/demo-workbench.gif" alt="ORCA 多引擎直播工作台动态演示：同题对比、实时改向、热交接 Codex 与预览元素批注" width="920" />
</div>

---

### 2. 万物皆插件 · 全能能力中心（`#/hub`）：四象限一键开箱 × 零代码自定义插件热装试跑
> 顶部**办公 / 编程 / 规划 / 设计**四象限场景预设与 5 大内置角色一键开跑；切换到「零代码插件工作室」，只需表单填几项或贴一段 JSON，就能把内部 **HTTP REST 接口**、**受控宿主机 CLI**（强制 `shell:false` + 零密钥环境）或 **团队 SOP 模板**瞬间热加载为 AI 工具，**无需重启服务**，支持**一键在线试跑并自动经 Vault 密钥库将敏感明文打码为 `***`**！

<div align="center">
  <img src="./docs/images/demo-hub-plugins.gif" alt="全能能力与插件中心动态演示：四象限预设、零代码声明式插件热启用与在线试跑脱敏" width="920" />
</div>

---

### 3. 多端 SA助手 × 0 Token 路由 × 60s 看门狗软失败自愈 × L3 短码审批交付
> 在手机微信 / 飞书 / QQ 发出需求：**0 Token 路由预分析**秒级拆解 3 节点 DAG；遇到脚本返回 `exit 0` 却暗藏 `ECONNREFUSED` 的软失败，**60 秒看门狗自动捕获并唤醒 SA助手自愈**；触及重启宿主机服务等高危动作时自动停在 **L3 安全闸门**，向手机推送 **4 位去混淆短码确认卡片**，点一下确认即可完成原子发布与 **Playwright `browser_verify` 留证交付**！

<div align="center">
  <img src="./docs/images/demo-director-safety.gif" alt="SA助手与 L3 安全闸门动态演示：手机派单、0 Token 路由、软失败自愈、L3 短码确认与交付回执" width="920" />
</div>

---

### 4. AI 工具版本中心（`#/tools`）一键升级自检 × 三协议 5 层缓存省钱网关与熔断
> 宿主机 4 大 AI CLI（Claude Code / Codex / Pi CLI / OpenCode）+ Podman Pi 容器镜像统一检测、**优先国内源 `npmmirror` 一键升级（失败自动回退官方 npm）**，安装完自动跑 `--version` 自检且全局 409 并发互斥；底层**三协议本地网关（OpenAI Chat / OpenAI Responses / Anthropic）**靠 5 层 Prefix Cache 实打实省钱，主节点 3 连败即刻熔断并**毫秒级无感切流跨商备源**！

<div align="center">
  <img src="./docs/images/demo-tools-gateway.gif" alt="AI 工具版本中心与三协议省钱网关动态演示：一键升级自检、5 层缓存提速与 3 错熔断切备源" width="920" />
</div>

---

## 🚀 3.0 全面重构：从单一容器代理跃迁为全能多引擎控制平面

本次系统全面升级围绕**「多引擎融合、插件化拓展、三协议省钱、全端商业级体验」**完成了六大核心跃迁：

| 升级维度 | 3.0 全新能力 | 带给你的直接收益 |
| :--- | :--- | :--- |
| **⚡ ORCA 多引擎直播工作台** | 深度接入 **Claude Code (`stream-json`)**、**OpenAI Codex (`exec / review / resume`)**、**Pi Podman 容器**、**OpenCode** 与 **0 Token 脚本**，统一走实时 `ActivityLog` SSE 总线 | 再也不用手动开一堆黑框终端；同题对比 PK、运行中实时改向、跨引擎热交接、预览点击元素批注一屏搞定 |
| **❖ 万物皆插件 · 能力中心** | 全新 `#/hub` 四象限内置套件（办公/编程/规划/设计）+ 5 套开箱角色预设 + **零代码自定义声明式插件引擎**（HTTP / Command / SOP） | 不写后端代码、不重启进程，3 分钟把公司内部 API、巡检脚本和团队 SOP 变成 AI 可调用工具并在线试跑 |
| **🔧 AI 工具版本管理中心** | 全新 `#/tools` 统一托管 4 大 AI CLI 与 Podman Pi 容器镜像，支持国内源优先自动回退、409 锁保护与安装后 `--version` 自检 | 告别逐台服务器手敲 `npm i -g` 和环境串味，`systemd` 环境下也能零密钥泄露一键升级切换历史版本 |
| **🌐 三协议网关与计费升级** | 网关正式新增 **`openai-responses` 协议**、`/v1` 路径前缀自动去重、POST 缺 `model` 拦截，并精确区分 Responses 与 Anthropic 缓存分账 | Codex / GPT-5 / Claude 全家桶统走零密钥网关，Prefix Cache 命中率与成本归因精准到每一次调用 |
| **📱 商业级全端 AppShell** | 重构单一真相源导航注册表（24 路由）、PC 可折叠侧边栏 + 手机原生 5 格底栏（弹软键盘自动收起）、**钛灰工作站 / 暗夜曜石 / 晴空工程**三主题、Vite 哈希资源 `immutable` 缓存 | 桌面宽屏像精密仪表盘，手机竖屏（390px）零横向溢出、按钮触控热区 ≥ 44px，安装 PWA 随时随地控全场 |
| **🎯 架构减负与安全加固** | 下线非核心网文/番茄子系统；`pentest` 插件停用与后端路由双向 404 联动；`apiKeyAllowsRoute` 五域最小权限覆盖全部 v3 接口；路径穿越与子进程敏感环境彻底封死 | 代码库更聚焦纯粹的通用工程与全能控制平面，安全边界更紧固、维护与部署零冗余负担 |

---

## 🎯 四大真实高能场景：它到底能为你干什么？

### 场景 1｜一句需求同时派 Claude Code + Codex 同题 PK，边跑边改向、无缝热交接
面对高难度跨模块改造或前端精细重构，不再把鸡蛋放进一个模型篮子：
1. 在 **ORCA 工作台（`#/workbench`）** 点「多引擎对比」，同一目标同时派发 **Claude Code** 与 **Codex** 在独立 **Git Worktree** 分支开工，零文件冲突；
2. 实时观看逐字思考流（`thought_delta`）、终端 stdout 增量与文件 Diff 变化；发现方向微偏？无需停掉重来，直接发 **`Steer` 实时改向**，系统自动携带外部 `sessionId` 中断续跑；
3. 主架构搭完后一键 **`Handoff` 热交接给 Codex** 跑 `exec review --json` 做边界审查与单测补全；顺手打开右侧应用预览，直接点一下略显拥挤的按钮写一句批注——CSS 选择器与视口坐标自动回传引擎改好！

### 场景 2｜通勤路上手机微信 / 飞书 / QQ 派单，下车收可信 GitHub PR
在个人微信（**iLink 扫码直连，免公网 IP**）、飞书（**WS Card 2.0 交互卡片**）或 QQ 机器人（**原生 Ed25519 可点击按钮**）发一句话：
1. **0 Token 路由预分析**先比对最近工单与 **Pi 历史会话**：自动判断原地续做、`--fork` 承接旧上下文或新建工单，遇到歧义岔路口主动推卡片按钮让你点一下拍板；
2. 复杂项目可转交 **5+1 席位智囊会商（Council）** 拍板方案，再拆成 **SVG 可视化 DAG（Missions）** 多分支并行开发；
3. 交付物必须过 **Task Contract + 容器内 Goal 硬门禁 + 双引擎 `browser_verify` 截图留证**，随后给你推送带**交付回执（`DeliveryReceipt`）+ 令牌预览链接**的战报——哪怕容器休眠退出，预览仍自动降级静态托管随时可看，绝不 503！

### 场景 3｜3 分钟零代码把内部系统与团队 SOP 变成全能 AI 技能
不想为接一个内部查数接口改后端源码？打开 **能力与插件中心（`#/hub`）**：
- 日常写周报、开会纪要、写 PRD、做移动端 UI 审查？直接点顶部**办公 / 编程 / 规划 / 设计四象限预设**开箱即用；
- 想让 AI 查公司指标库、跑特定巡检脚本或遵循发版核验 SOP？在**零代码插件工作室**填一个 `http` / `command` / `prompt_template` 清单，点「保存并零重启热启用」立刻挂载给 SA助手与工人，当场在线试跑验证且自动经 Vault 密钥库将响应中的敏感明文打码为 `***`！

### 场景 4｜凌晨脚本假死 / 退出码 0 软失败？看门狗 60 秒自愈 + 零退化自我进化
运维最怕脚本报错却返回 `exit 0`、或中转半夜挂死拖垮整夜任务：
- **`command-outcome` 软失败识别 + 60 秒看门狗**：逐行扫描 `FAIL / fatal: / ECONNREFUSED / Traceback` 异常并自动拉起 SA助手排障；HTTP 巡检（`http_watch`）靠 ETag `304` + SHA-256 指纹跑 **0 Token 零费用监控**；
- **三协议抗挂网关 + L3 安全护栏**：中转特征重写提速 **23 倍（实测 140s → 6s）**；3 连败熔断 5 分钟无缝切备源；高危宿主机变更自动停在 **L3 闸门** 发 4 位短码等你拍板；
- **越用越懂你**：随口提一句偏好即由 **0 Token 学习器**置顶沉淀；SOP 技能连续返工自动起草候选版并跑历史 Benchmark **A/B 零退化门禁**——只要退化 1 条旧用例即一票否决！

---

## 🏆 为什么选择 SuperAgent 3.0？（降维打击对比）

| 核心维度 | 市面常见聊天套壳 / 单引擎 CLI | **SuperAgent 3.0 控制平面** |
| :--- | :--- | :--- |
| **执行引擎协同** | 绑定单一工具，多任务靠人肉开多个终端窗口切换 | **5 大引擎统一驾驭**（Claude Code / Codex / Pi / OpenCode / Script），**同题对比 PK + 运行中 Steer + 跨引擎 Handoff** |
| **视觉与交互闭环** | 只能盲猜 CSS 或人工截图贴回对话框描述 | **应用预览直接点击 DOM 元素批注**，自动携带选择器、标签与坐标回传改码；PC + 手机 PWA 全适配零溢出 |
| **执行边界与隔离** | 本机裸跑 shell，误删目录或环境变量泄露全盘密钥 | **Rootless Podman `--read-only`** + `pasta --no-map-gw` 微隔离；外部 CLI 强制 `buildSafeCliEnv()` 零密钥白名单环境 |
| **扩展与插件生态** | 改功能必须改源码重启，或引入不受控第三方代码 | **万物皆插件中心**：四象限内置套件 + **零代码声明式插件**（HTTP/安全 CLI/SOP），**零重启热加载与在线试跑脱敏** |
| **模型网关与省钱** | 直连单模型，断流报错、图片超限 413 死循环 | **三协议本地网关**（Chat / **Responses** / Anthropic）+ **5 层 Prefix Cache** + **140s → 6s 字节重写** + **3 错 5m 熔断降级** |
| **长任务可靠性** | 5 分钟超时断链、假成功无感知、崩溃重派乱套 | `nodeHttpFetch` 撑 **60 分钟深思考**；DAG **恒定 `executionId` 崩溃零重派**；`exit 0` 软失败捕获 + 60s 看门狗自愈 |
| **可信验收标准** | 靠模型“自觉”，经常改一半嘴硬说已完成 | **Task Contract** + 容器内 **Goal 硬门禁**（拒判空口 `met:true`）+ **Playwright / HTTP-DOM 双引擎 `browser_verify`** |
| **工具与运维管理** | 手动升级各 CLI、版本回退麻烦、服务器盲盒运维 | **AI 工具版本中心**（4 CLI + 容器镜像一键升切、npmmirror 自动回退）+ **脱敏 Web 终端** + `VACUUM INTO` 热备 |
| **多端触达与演进** | 离开电脑即失联，每次任务重新调教 Prompt | **微信 iLink / 飞书 Card 2.0 / QQ 按钮 / 7 预设邮箱 / 手机 PWA** + **5 路无截断记忆 + 技能 A/B 零退化进化** |

---

## 🔥 六大硬核能力全景

![SuperAgent 3.0 六大核心能力全景矩阵](./docs/images/features.png)

### 1. ORCA 多引擎直播工作台与 5 大统一执行器（`#/workbench`）
- **5 大执行器统一调度契约（`MultiRunnerExecutor`）**：
  - **Pi 隔离容器（默认）**：Rootless Podman `--read-only` 沙箱，完整 Worker MCP、5 角色子代理协作与离线 JSONL 会话审计；
  - **Claude Code CLI**：原生 `stream-json` 实时流式解析（思考增量、正文增量、工具调用/结果、文件 Diff、精确缓存费用与 `--resume` / `--fork-session` 会话持久化）；
  - **OpenAI Codex CLI**：完整支持 `codex exec --json` / `exec resume <threadId>` 与 **`exec review --json` 交叉代码审查**，实时上报推理流、命令输出增量与文件变更摘要；
  - **OpenCode CLI**：`opencode run --format json --thinking` 开源多模型终端助手；
  - **0 Token 确定性脚本（`script`）**：内置 `workspace-manifest`、`sales-report-check` 等零模型费用确定性工具（强制工作区路径越界防御）。
- **ORCA 实时过程轨 × Claude 桌面版交互体验**：
  - 后端 `ActivityLog` 事件总线实时推送 SSE `delta` + `step` 与 96 KB 终端缓冲；
  - 连续的思考、文件读写、命令执行与子代理自动归组为 **ORCA ExecutionTraceCard**，运行中/异常自动展开流式输出，完成后折叠为单行分类统计摘要（如 `读 3 · 改 2 · 命令 1 · 1.8s`）；
  - 0ms 乐观用户气泡上屏 + 历史工单 `prompt/inputs` 无重复回填 + 桌面端可折叠右侧检查器（终端 / Diff 行级审查 / 应用预览 / 会话轨迹）。
- **四大高能协同操控**：
  - **同题对比（`/api/workbench/compare`）**：一次向 2~4 个执行引擎派发同一任务并自动分配独立 Git Worktree；
  - **运行中改向（`/api/workbench/tickets/:id/steer`）**：支持 `steer`（立即中止当前步并携 `sessionId` 续跑）与 `follow_up`（队列排队追问）；
  - **跨引擎热交接（`/api/workbench/tickets/:id/handoff`）**：运行中平滑切引擎或已完结工单分叉交接，无缝保留工作区已有成果；
  - **预览元素批注（`/api/workbench/design-feedback`）**：实时预览页面直接点选 DOM 元素写意见，携带选择器、标签与坐标回传当前引擎精准改码。

---

### 2. 万物皆插件 · 全能能力中心（`#/hub`）
- **四象限内置套件（开箱即用）**：`office-suite`（周报/纪要/对账/提案模版）、`coding-suite`（安全重构/PR 审查/排障/性能清单）、`planning-suite`（PRD/架构评审/Roadmap/竞品矩阵）、`design-suite`（PC+390px 手机全适配/44px 热区/无障碍审查），均作为标准插件注册并支持一键热启停。
- **5 大场景角色预设库（`AgentPresetStore`）**：内置「办公与文档全能助手」「全栈编程工程师」「极速修复与代码审查」「架构与方案规划师」「全端界面与交互设计师」5 套受保护内置预设，同时支持用户自由增删改查自定义角色预设，一键派单直达工作台。
- **零代码自定义声明式插件工作室（`CustomPluginManager`）**：
  - 支持可视化表单与 JSON 清单双模同步编辑，内置 HTTP 接口、本地巡检脚本、发版核验 SOP 3 套开箱示例模板；
  - 三类执行动作全链路安全隔离：`http`（仅放行 `http/https`、自动 URL 编码插值与响应 Vault 密钥脱敏）、`command`（强制 `shell:false` 参数数组 + `buildSafeCliEnv()` 彻底屏蔽敏感变量防注入）、`prompt_template`（零代码专家知识注入）；
  - 持久化落盘至 `<stateDir>/plugins/<id>/manifest.json`，支持**零重启热注册 / 热更新 / 热卸载与一键在线试跑验证**；
  - **12 个内置插件全栈联动**：停用任一领域插件（如 `pentest`、`missions`、`scheduler`）即刻同步下线对应后端 API（返回 404）、SA助手工具枚举与控制台侧栏导航，直链访问自动展示友好的一键启用引导卡。

---

### 3. SA助手 AI 大脑、渐进式工具披露与 L3 安全治理（Director）
- **6 组高内聚路由工具收敛 167 个原子动作**：`platform_query`（62 查询）、`dispatch_ticket`、`ticket_manage`（6 控制）、`subsystem_action`（56 动作）、`host_ops`（21 主机/容器/SSH 运维）与 `high_risk_action`（21 高危治理）+ 插件动态扩展；支持**按对话领域渐进式裁剪工具枚举**大幅省 Token，只读批量调用自动并发执行。
- **L3 代码级安全闸门（3 档自主权）**：支持 `confirm_all` / `confirm_destructive` / `full`；高危待确认动作生成 **4 位去混淆短码**（剔除 `0/O/1/I`）与 **10 分钟 TTL** 自动销毁；全程 **8 层递归脱敏**（穿透 `params_json` 字符串内部），永久禁止工具化读取明文密钥或修改控制台口令。
- **0 Token 路由预分析 + 18 配置区自然语言热更新**：双字 bigram + 单号匹配 0 Token 决策 `continue / fork / new / ask`；一句话热调模型、路由、预算、并发、渠道、代理、目标、预览、项目、SSH 等 **18 个 SA助手配置分区**（控制台 `#/settings` 共含 **20 个设置分区**：除在连接中心管理的 `ssh` 外，另覆盖外部 MCP、Webhook 与账号口令/API Key）。

<details>
<summary>🔎 展开更多 SA助手实战抗脆弱细节（Watchdog / exit 0 软失败探测 / 宿主防护 / 带外口令）</summary>

- **60 秒零 Token 看门狗**：盯紧工单静默卡死（≥8m 无新步）、长单里程碑播报、DAG 待审批/失败节点、磁盘 `< 2 GB` 告警与宿主机代理健康（2 秒防抖复检）。
- **`command-outcome` 软失败识别**：哪怕脚本返回退出码 `0`，依然自动剥离噪声扫描 `FAIL / fatal: / ECONNREFUSED / Traceback` 异常并判定 `partialFailure` 触发 SA助手自愈。
- **高危运维硬护栏**：`isSensitiveHostPath` + `realpathSync` 父子双校验封死私钥/`.env`/`vault.key`（防 symlink 逃逸）；写文件 `.tmp + renameSync` 原子落盘；禁止杀 `PID ≤ 1` 或自身进程；重启 `superagent.service` 延迟 1.5s 确保消息先送达。
- **带外零延迟口令**：`/停止`、`/状态`、`/计划`、`/帮助`、`/确认`、`/取消`、`/新对话`、`/直通` 无视阻塞队列即时响应。

</details>

---

### 4. AI 研发工厂、可信交付协议与零退化自进化引擎
- **Git Worktree 秒级并发工厂 + 网页行级 Code Review**：同仓库多工单拉 `sa/<ticketId>` 分支互不踩踏；自动合成未追踪新文件 Diff；控制台点击代码行加 `file:line@commitSha` 批注一键打包返工；签核绑定 `headSha + treeFingerprint` 防篡改，合并前自动拍快照、冲突自动 `git merge --abort`。
- **SVG 可视化 DAG 任务计划（Missions）+ 5+1 席位智囊会商（Council）+ 5 角色子代理协作（Collab）**：
  - DAG 支持最多 30 节点、`ticket / council / director / approval` 4 类异构节点，**恒定 `executionId` 崩溃零重派**，复合主键幂等审批；
  - 工单内 `subagent` 分派 `advisor / scout / planner / reviewer / helper`，支持最多 8 路并发与 `{previous}` 串联、全局写锁与按角色后缀令牌独立计费和 Prefix Cache 隔离。
- **Task Contract + Goal 硬门禁 + 双引擎 `browser_verify`**：
  - 拒判空口 `{"met":true}` 幻觉，强制要求客观证据；连续 2 轮失败先用确定性分类器诊断根因（缺凭据/缺环境/真推理卡壳），仅真卡壳且预算充足才自动阶梯升模；
  - 内置 **Playwright Chromium（全页截图 + trace.zip）** 与 **零依赖 `http-dom`** 双引擎 **11 种步骤与断言动作**（6 类页面交互操作 + 5 类端到端断言）。
- **5 路无截断记忆召回 + 技能 A/B 零退化进化**：`FTS5 ∪ SQL LIKE（中文 2-gram + 唯一标识符）∪ 全置顶 ∪ 当前项目全量 ∪ 最近 100 条`，300+ 噪声下 100% 精准召回；技能连续返工自动起草候选版并在历史 Benchmarks 跑 **A/B 零退化门禁**，零退化方准晋升且支持一键回滚。

---

### 5. 三协议省钱模型网关与实战抗挂黑科技
- **三大主流模型协议统一零密钥代理**：原生支持 **`openai-completions` / `openai-responses`（新增，全面适配 Codex 与最新 Responses API） / `anthropic-messages`**，自动执行 `/v1` 路径前缀去重、拦截 POST 缺 `model` 非法请求，并准确区分 OpenAI Responses 与 Anthropic 缓存读取/写入分账。
- **5 层 Prefix Cache 极致省钱**：请求体 byte-for-byte 原样转发、按 `ticketId-agent` 隔离上游会话路由头、固定 MCP 工具表顺序、Anthropic 多点自动注入 `cache_control: ephemeral`、SSE 流式精确累计缓存命中费用。
- **实战踩坑级稳定性黑科技**：
  - **中转特征重写提速 23 倍**：自动字节级替换解决部分中转网关挂死 140s 问题（**实测 140s → 6s**）；
  - **60 分钟深思考不断流 + 视觉防 413**：超 4 分钟切零依赖 `nodeHttpFetch` 突破 Node 超时限制；识别仅发 `event: ping` 的假死流 90s 切断重连；历史多图超限自动从旧到新瘦身，尾部静默截断自动按 45% 缩窗无感重发；
  - **滑动窗口健康熔断**：追踪 24h P50/P95 延迟与成功率（绝不被 4xx 客户端错误伤），3 连败熔断 5 分钟后 `half_open` 探活，配合跨商 4 级自动降级保障任务零中断。

---

### 6. 军工容器沙箱、AI 工具版本中心、全渠道生态与商业级 AppShell
- **AI 工具版本管理中心（`#/tools`）**：并行探测宿主机 **Claude Code / OpenAI Codex / Pi CLI / OpenCode** 路径、真实版本与登录目录状态（只检存在性绝不读凭据），以及 Podman Pi 容器镜像；支持国内源 `npmmirror` 加速与官方源自动回退、409 并发互斥锁与安装后 `--version` 自检；支持 **20 秒极速 `repack`** 继承开发底座叠装新版本并经断网只读仿真自检通过方准上线。
- **Rootless Podman + `pasta` 微隔离 + 共享开发环境**：只读容器仅放通本地网关与 Worker MCP 端口；**11 桶持久缓存**（`npm / pnpm-store / yarn / bun / pip / uv / go-mod / go-build / cargo / huggingface / playwright`）与宿主机共享开发工具链按需注入（仅注入 Agent 引擎，绝不污染 0 Token 脚本环境）。
- **零残留凭据卫生 + 断点分片 + 热备恢复**：Vault AES-256-GCM 静态加密；SSH 密钥进 `ssh-agent` 后当场 `rm -f`；GitHub PAT 仅走内存 `GIT_CONFIG`；144-bit 令牌双态实时预览锁在 **Opaque Origin CSP**（容器休眠自动降级静态页）；支持 4096 MB / 8 MiB SHA-256 断点续传与 200x 反压缩炸弹；`VACUUM INTO` 不停机一致热备与恢复前保底快照。
- **4 大 IM + 7 预设邮箱 + 开放生态**：个人微信 **iLink 扫码直连（免公网 IP）** + 企微/公众号；飞书 WS **9 种 Card 2.0 交互卡片**（3 秒快返原地刷新）；QQ 官方机器人 v2 **Ed25519 + 交互按钮 + 选项自动提取**；7 预设邮箱安全入箱；**多机远程节点池（Remote Nodes）**、**五域最小权限 Scoped API Key（`sak_`）**、**双向 HMAC Webhook（GitHub/Prometheus/Grafana/Sentry → 钉钉/企微/飞书/Slack）**、**零依赖外部 MCP 管理器**与 **AppSec 防御 / 红队渗透双安全工作台**。
- **商业级 Precision Instrument 全端控制台（React 18 + Vite + PWA）**：
  - **24 个一级路由单一真相源注册表（`web/src/nav.ts`）**：PC 端可折叠侧边栏（228px / 64px 轨道）+ 48px 上下文域导航顶栏；移动端（`<960px`）磨砂顶栏 + 子域横滑胶囊 + 原生 5 格底栏（弹软键盘自动收起），390px 竖屏零横向溢出；
  - **三套高质感工程主题秒切**：「**钛灰工作站**（默认深灰）」「**暗夜曜石**（纯黑 OLED）」「**晴空工程**（通透明亮白）」；
  - **⌘K / Ctrl+K 全局瞬搜 + 受控 Web 终端**：跨工单 / SA助手历史 / 项目 / 记忆 / 事件防抖瞬搜与子设置直达；受控 Web 终端支持宿主机与任意运行中 Podman 容器切换，输出实时脱敏留痕；Vite 哈希资源 `immutable` 强缓存 + PWA 桌面/手机安装。

---

## 🏗 五层架构总览

![SuperAgent 3.0 五层架构总览](./docs/images/architecture.png)

系统采用严格分层与插件化松耦合设计，自上而下分为五层：
1. **Layer 01 · 多端与开放接入层**：微信 iLink & 企微 / 飞书 WS Card 2.0 / QQ 官方机器人 / 7 预设邮箱 / 商业级 AppShell PWA（24 路由 + ⌘K）/ 双向 Webhook / `sa` CLI & `onComplete` 续接。
2. **Layer 02 · SA助手与任务编排层**：0 Token 路由预分析、6 组工具 167 动作渐进式领域披露、L3 三档安全闸门、60s 看门狗与 `exit 0` 软失败自愈、SVG DAG Missions、5+1 智囊会商与 Task Contract 契约。
3. **Layer 03 · 能力插件与可信子系统层**：四象限内置套件 & 5 角色预设、零代码自定义声明式插件热插拔、Goal 硬门禁与根因升模、`browser_verify` 双引擎、5 路记忆与技能 A/B 零退化进化、0 Token `http_watch` & Cron、AppSec 攻防工作台与外部 MCP。
4. **Layer 04 · 多引擎与隔离工厂层**：ORCA 实时工作台（Compare / Steer / Handoff / 预览批注）、5 大统一执行器（Pi / Claude Code / Codex / OpenCode / Script）、AI 工具版本管理中心、Rootless Podman + `pasta`、Git Worktree 并发 + 行级审查、5 角色 Collab 协作、DevEnv 11 桶共享缓存与远程节点集群。
5. **Layer 05 · 三协议网关与安全治理底座**：三协议本地网关（OpenAI Chat / Responses / Anthropic）、5 层 Prefix Cache 与字节重写、滑动窗口健康熔断与 4 级降级、AES-256-GCM Vault & SSH 零残留、双态 Opaque CSP 预览代理、Scoped API Key（`sak_` 五域）、8 MiB 反炸弹分片与 `VACUUM INTO` 热备。

> 全部展示静态图与动图源文件位于 [`docs/images/src/`](./docs/images/src/)，运行 `python docs/images/src/render_assets.py` 即可一键重新渲染全部 PNG 与 GIF。

---

## 🧪 工程质量与全链路测试背书

代码可靠性不是靠嘴说——全仓库包含 **191 个 TS/TSX 源文件（84,359 行 TypeScript / React 源码 + 3,180 行现代三主题响应样式）** 与 **87 套自动化测试套件（84 套后端 Vitest 共 1,085 项用例，以及 3 套前端 Vitest 测试 `app.test.tsx`、`workbench.test.ts`、`director.test.tsx` 共 12 个用例）**，核心回归覆盖：
- **v3.0 多引擎与 ORCA 工作台闭环**（`upgrade-v3-engines.spec.ts` / `workbench.test.ts`）：安全路径防穿越与敏感环境剥离、Gateway `/v1` 去重与 OpenAI Responses vs Anthropic 计费区分、`ClaudeCodeRunner` / `CodexRunner` / `OpenCodeRunner` 真实子进程流式事件解析、`MultiRunnerExecutor` 排队追问/Steer 续跑/Handoff 切换/Goal 回环、SSE `delta+step` 与 `/api/workbench/*` 全链路 E2E、Claude 桌面版 × ORCA 时间线归组与乐观去重；
- **v3.0 万物皆插件与工具版本中心**（`upgrade-v3-plugins-hub.spec.ts` / `ai-tool-versions.spec.ts` / `system-polish.spec.ts`）：四象限内置套件热启停、声明式 HTTP/CLI/SOP 插件热装试跑脱敏与重启重载、`pentest` 停用双向 404 隔离、4 大 CLI 版本探测与国内源自动回退官方源及 409 并发锁、Scoped API Key 五域最小权限边界、Vite 哈希资源 `immutable` 缓存与 `diffStats` 并发去重缓存；
- **可信交付、并发工厂、崩溃对账与自进化**（Stage 1~4 & Stage 7）：拒判空口 `met:true`、320+ 噪声唯一记忆召回、多工单 Git Worktree 并发写同仓与行级批注返工、DAG 崩溃重启零重派、技能 A/B 退化一票否决与回滚、飞书/QQ/微信全渠道与看门狗实战自愈。

---

## ⚡ 极速上手

### 环境要求
- **Node.js** `>= 22.19`（原生 `node:sqlite` + `--experimental-transform-types`，免 C++ 原生模块编译）
- **pnpm** `10+`
- **Podman**（Linux 宿主机运行 Rootless 隔离容器所需；本地开发、构建、CLI 执行器与单测支持 Windows / macOS / Linux）

### 安装、构建与全量校验

```bash
# 1. 安装后端依赖
pnpm install

# 2. 安装并构建 React + PWA 控制台（构建产物输出至 src/admin/web-next）
pnpm --dir web install
pnpm --dir web build

# 3. 前后端 TypeScript 类型检查 + 全量自动化测试校验
pnpm typecheck
pnpm --dir web typecheck
pnpm test
pnpm --dir web exec vitest run
```

### 运行守护进程与 CLI

```bash
# Linux / macOS / Git Bash 本地开发模式快速体验（自动免密登录，监听 3000 端口）
pnpm dev

# Windows PowerShell 本地开发模式启动示例
$env:SA_ADMIN_HOST="0.0.0.0"; $env:SA_ADMIN_PORT="3000"; $env:SA_DEV_AUTO_AUTH="1"; pnpm daemon -- --config examples/config.local.json

# 生产守护进程启动（完整配置参见 examples/ 与 deploy/README.md）
pnpm daemon

# 命令行直接查看工单或派发任务
pnpm sa tickets
pnpm sa ask "用 Codex 审查当前仓库鉴权边界并补齐回归测试" --source cli
```

> 提示：前端真实守护进程浏览器 DOM 端到端测试位于 [`web/tests/app.test.tsx`](./web/tests/app.test.tsx)，将运行中守护进程的连接信息（`{ url, password }`）写入 `SA_UI_INFO` 指向的 JSON 文件后执行 `pnpm --dir web exec vitest run tests/app.test.tsx` 即可全自动走查登录、派单、核心多路由切换（覆盖工作台 / 能力中心 / DAG / 记忆 / 项目 / 渗透 / 工具版本 / 多设置子页等 20+ 视图）、预算保存、密钥新增与退出登录全流程。

---

## 🚢 生产部署与目录结构

- Linux Rootless Podman、`pasta` 微隔离网络、Pi / DevEnv 镜像构建与 `systemd --user` 生产托管请参阅 [**deploy/README.md**](./deploy/README.md)（含一键脚本 [deploy/deploy.sh](./deploy/deploy.sh)、[deploy/pi-container.sh](./deploy/pi-container.sh) 与 [deploy/superagent.service](./deploy/superagent.service)）。

<details>
<summary>📁 展开查看 SuperAgent 3.0 完整工程目录结构</summary>

```text
superagent/
├── src/
│   ├── admin/
│   │   ├── routes/           # 模块化管理路由（workbench / hub / tickets / settings / councils-runtime / pentest 等）
│   │   ├── web-next/         # React 18 + PWA 控制台生产构建产物（immutable 哈希静态资源）
│   │   ├── api-keys.ts       # 五域最小权限 Scoped API Key（sak_）
│   │   ├── backup.ts         # SQLite VACUUM INTO 热备与完整性校验恢复
│   │   └── preview.ts        # 双态 Opaque Origin CSP 实时预览代理
│   ├── assessor/             # 复杂任务评估与多协议模型调用封装
│   ├── cli/                  # 命令行工具 `sa`
│   ├── contracts/            # 统一任务契约与三档纠偏（once / project / preference）
│   ├── control/              # 守护进程本地控制面
│   ├── core/                 # 工单状态机与领域内核
│   ├── council/              # 5+1 多角色智囊会商服务
│   ├── director/             # SA助手大脑（0 Token 路由、167 动作渐进披露、L3 闸门、看门狗、软失败自愈、主机运维）
│   ├── effects/              # 副作用队列与持久化调度
│   ├── eval/                 # 持续基准评测运行器
│   ├── executor/             # 5 大统一执行器（Pi RPC / Claude Code / Codex / OpenCode / Script）、MultiRunnerExecutor、ActivityLog SSE 总线、AI 工具版本中心与 DevEnv
│   ├── gateway/              # 三协议本地网关（Chat/Responses/Anthropic）、字节重写、健康熔断与缓存分账
│   ├── goal/                 # 容器内目标硬门禁、根因分类升模与交付回执
│   ├── infra/                # 基础设施工具、二维码与命令垫片
│   ├── ledger/               # 用量账本与事件审计日志
│   ├── mcp/                  # 零越权 Worker MCP 服务端 & 零依赖外部 MCP 管理器
│   ├── memory/               # 三层记忆与 5 路无截断召回
│   ├── missions/             # SVG 可视化 DAG 任务计划与崩溃零重派恢复
│   ├── net/                  # 代理网络请求封装（proxy-fetch）
│   ├── outbox/               # 外发消息队列
│   ├── pentest/              # AppSec 防御工作台与授权红队渗透引擎（支持插件热启停 404 联动）
│   ├── plugins/              # 热插拔注册表、四象限内置套件（suites）、5 角色预设（presets）、零代码自定义插件引擎（custom-loader）与缺口自提案
│   ├── projects/             # 项目库（8 MiB 断点续传/反炸弹解压/快照/Git Worktree/GitHub 同步）
│   ├── remote/               # 多机分布式执行节点池
│   ├── runtime/              # 运行时插件装配与控制台服务生命周期
│   ├── scheduler/            # Vixie Cron、0 Token http_watch 与主动巡检
│   ├── shared/               # 前后端共享 API 契约类型
│   ├── skills/               # Markdown 双向技能 SOP 与 A/B 零退化进化
│   ├── sources/              # 微信 iLink & 企微 / 飞书 WS Card 2.0 / QQ 机器人 v2 / 7 预设邮箱 / GitHub 接入
│   ├── ssh/                  # SSH 指纹固化与连接管理
│   ├── store/                # SQLite 持久化层
│   ├── verify/               # Playwright + HTTP-DOM 双引擎浏览器端到端自检
│   ├── web/                  # 联网搜索与网页抓取服务
│   ├── daemon.ts             # 守护进程入口
│   └── runtime.ts            # 系统主装配入口
├── web/
│   ├── src/
│   │   ├── components/       # 商业级 AppShell 外壳与 ⌘K 全局命令面板
│   │   ├── nav.ts            # 24 路由单一真相源导航注册表
│   │   ├── workbench.tsx     # ORCA 多引擎直播工作台 × Claude 桌面版时间线
│   │   ├── hub.tsx           # 全能能力与零代码插件中心
│   │   ├── tools.tsx         # 多 AI CLI 与 Podman Pi 镜像版本管理中心
│   │   ├── director.tsx      # SA助手实时流式工作区
│   │   ├── tickets.tsx       # 全部任务管理与审批
│   │   └── style.css         # Precision Instrument 三主题 PC+手机全适配设计系统
│   └── tests/                # 前端真实守护进程 DOM 测试与 ORCA 时间线单元测试
├── docs/images/              # 静态架构/能力横幅（PNG）、4 组核心功能演示动图（GIF）与一键渲染源码
├── deploy/                   # Containerfile.dev/pi、pasta 容器脚本与 systemd 托管单元
├── examples/                 # 本地与生产配置示例
└── tests/                    # 82 套后端 Vitest 单元与全链路端到端测试套件（1,075+ 可执行用例）
```

</details>

---

## 🙏 致谢与开源协议

- 核心工单领域内核与部分基础模块基于 MIT 协议移植自 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)。
- 其余第三方开源致谢与完整许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
