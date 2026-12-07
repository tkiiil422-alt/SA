<div align="center">

![SuperAgent 项目横幅](./docs/images/banner.png)

# SuperAgent

**把 AI 从「一次性聊天框」升级为 7×24 小时在岗的自托管数字工程团队与全平台控制平面**

`76,000+ 行 TypeScript / React 源码` · `88 套测试 / 1,164+ 用例` · `6 组工具 / 130+ 动作` · `Rootless Podman 沙箱` · `19 个热更新配置区`

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Sandbox](https://img.shields.io/badge/Sandbox-Rootless%20Podman%20%2B%20Pasta-892CA0?logo=podman&logoColor=white)](https://podman.io/)
[![Protocol](https://img.shields.io/badge/Protocol-MCP%20%7C%20OpenAI%20%7C%20Anthropic-111827)](#架构总览)
[![Console](https://img.shields.io/badge/Console-React%20%2B%20Vite%20%2B%20PWA-61DAFB?logo=react&logoColor=black)](#现代全栈控制台)
[![Tests](https://img.shields.io/badge/Vitest-1%2C164%2B%20Cases-6E9F18?logo=vitest&logoColor=white)](#工程质量与端到端测试背书)

[真实高能场景](#-四大真实高能场景) · [为什么选它](#-为什么选择-superagent降维打击对比) · [七大硬核技术栈](#-七大硬核能力全景) · [架构总览](#-架构总览) · [极速上手](#-极速上手)

</div>

---

> **SuperAgent** 是一个从零打磨至生产级的**自托管（Self-Hosted）多模型 AI Agent 运行时与全栈工程控制平面**。
>
> 它不是另一个“本地跑脚本的聊天套壳”，而是一整套完整的 **AI 数字团队基础设施**：每张任务单都在独立的 **`--read-only` Rootless Podman 容器**（`pasta` 微隔离网络）中运行；模型调用强制走**零密钥双协议本地网关**、**滑动窗口健康熔断**与 **Prefix Cache 省钱链路**；所有交付物必须通过 **Task Contract + 容器内 Goal 硬门禁 + 真实浏览器 `browser_verify` 留证**；你只需在 **微信 / 飞书 / QQ / Web / PWA 手机端 / CLI** 随时派单、审批卡片、批注代码行，剩下的编排、并发开发、验收、部署自愈与记忆进化全由系统闭环接管。

> 领域内核（`src/core/`）、策略/准入/限额与基础文本工具源自 MIT 开源原型 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（commit `8c32a9d`）。完整署名与许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 🎯 四大真实高能场景：它到底能为你干什么？

### 场景 1｜通勤路上手机微信 / QQ / 飞书派单，下车收 GitHub PR
在个人微信（**iLink 扫码直连，免公网 IP**）、飞书（**WS Card 2.0 交互卡片**）或 QQ 机器人（**原生可点击按钮**）发一句需求：
1. **0 Token 路由预分析**先比对最近工单与 **Pi 1.7.0 历史会话**：新需求自动拉起工单或用 `--fork` 继承旧调研上下文，遇到拿不准的岔路口自动发卡片按钮让你点一下拍板；
2. 复杂工程一键转交 **5 席位智囊会商（Council）** 敲定方案，再拆成 **可视化 DAG 任务计划（Missions）** 多工单并行走 **Git Worktree** 分支同步开工；
3. 工人做完自动跑 **`browser_verify` 真浏览器截图断言**与容器内单元测试，过门禁后给你发出**带交付回执（`DeliveryReceipt`）+ 令牌预览链接**的战报——**容器哪怕休眠退出，预览链接依然自动降级静态托管随时可点开看，绝不报 503**；
4. 控制台里直接点代码行加批注、一键合并或建 **GitHub PR**。

### 场景 2｜凌晨脚本假死 / 退出码 0 软失败？看门狗 60 秒自动排障自愈
运维最怕批量脚本跑挂了却返回 `exit 0`，或者中转 API 半夜挂起把任务拖死：
- **`command-outcome` 软失败识别**：哪怕脚本返回退出码 `0`，宿主仍自动剥离噪声逐行扫描输出里的 `FAIL / fatal: / ECONNREFUSED / Traceback` 等异常，直接判定 `partialFailure` 并唤醒总控救火；
- **60 秒后台看门狗 + `http_watch` 零 Token 巡检**：HTTP 监控靠 ETag `304` + SHA-256 指纹跑 **0 Token 消耗**，只在真变更/真异常时才唤醒大脑；发现代理掉线会**先等 2 秒防抖复检**、确认 Core 离线才重启 `mihomo.service`；
- **跨商 4 级模型自动降级 + 断链自动续跑**：主模型挂了秒切备选商，流式遇中转假死 `ping` 90 秒切断重连，遇到配置/宿主机高危改动自动停在 **L3 安全闸门** 给你推一张 4 位短码确认卡片，自愈完还能把这次踩坑自动沉淀成 `pitfall` 长期记忆。

### 场景 3｜终结“AI 嘴上说改好了”：可信交付协议 + 网页行级 Code Review
- **拒绝空口 `{"met":true}` 幻觉**：裁判模型即使口头说“已达成”，只要未给出客观 `evidence` 或最新一次 `browser_verify` 失败，**代码级硬拦截打回重写**；
- **先诊断根因，绝不盲目烧钱升贵模型**：连续 2 轮验收失败时，确定性分类器先分辨「缺凭据/401（直接停下来问你）」「缺环境包（提示修环境）」还是「真推理卡壳且剩余预算 `> $0.05`」，只有后者才携带历史失败证据自动阶梯升级强模型；
- **防篡改签核**：Worktree 审完代码签核绑定 `headSha + treeFingerprint`，只要后续又有人改动代码，立刻触发 `needsReverify` 拦截合并，主分支零污染。

### 场景 4｜越用越懂你：0 Token 学习惯 + 零退化自我进化
- 你随口说一句“以后所有报告先给结论，改代码前必须先跑单测”，**0 Token 意图学习器**直接沉淀为置顶全局偏好；
- 任务做到一半你改主意了？`contract_amend` 按 **「仅本次 / 该项目以后都这样 / 主人长期偏好」** 三档联动记忆纠正链，并只要求工人**重做受影响的条件（保留已有成果）**；
- 某个 SOP 技能连续返工？后台观察器自动起草 `candidate` 候选版本，在历史 Benchmarks 上跟旧版跑 **A/B 对比——哪怕只退化 1 条原有通过样例也一票否决**，零退化晋升且随时一键回滚。

---

## 🏆 为什么选择 SuperAgent？（降维打击对比）

| 核心维度 | 市面常见 Agent / 聊天套壳 | **SuperAgent 控制平面** |
| :--- | :--- | :--- |
| **执行边界与隔离** | 本机裸跑 shell，误删目录或 `/proc/*/environ` 泄密 | **Rootless Podman `--read-only`** + `pasta --no-map-gw` 断网微隔离，仅放通网关与 MCP 端口 |
| **凭据安全卫生** | `.env` 或 PAT/SSH 密钥直接塞容器或进进程参数 | **AES-256-GCM Vault**；SSH 密钥进 `ssh-agent` 后**当场 `rm -f`**；GitHub PAT 仅走内存 `GIT_CONFIG` |
| **模型网关与省钱** | 直连单模型，断流即报错、图片超限直接 413 死循环 | **双协议本地网关 + 5 层 Prefix Cache**、中转提示词特征重写（**实测 140s → 6s**）、超限历史图自动瘦身、**3 错 5 分钟熔断** |
| **长任务可靠性** | 受 Node 5 分钟超时限制、多步骤中断即丢、假成功无感知 | 自研 `nodeHttpFetch` 撑 **20–60 分钟深思考**；DAG **恒定 `executionId` 崩溃零重派**；退出码 0 软失败捕获 + 自动续跑 |
| **并发开发协作** | 全仓复制极慢，或同一工作区多 Agent 互相改花 | **Git Worktree 秒级并发分支** + 网页端**点击代码行批注返工** + 工单内 **5 角色 `subagent`** 全局写锁并发协作 |
| **可信验收标准** | 看模型“自觉”，往往改一半嘴硬说完成 | **Task Contract** + 容器内 **`podman exec` 硬门禁** + **Playwright / HTTP-DOM 双引擎 `browser_verify`** + 交付回执 |
| **多端触达体验** | 局限于单网页或终端，出门失联 | **个人微信 iLink 扫码** / **飞书 Card 2.0** / **QQ 原生可点击按钮** / **7 预设邮箱** / **Web PWA + Web 终端** |
| **持续演进能力** | 每次重新调教 Prompt | **5 路无截断长期记忆** + **技能 A/B 零退化进化** + **能力缺口自动发起插件研发提案（需人工批准高权）** |

---

## 🔥 七大硬核能力全景

![SuperAgent 六大核心能力](./docs/images/features.png)

### 1. 总控 AI 大脑与 L3 安全治理（Director）
- **6 路由工具收敛 130+ 原子动作**：把平台管理收敛进 `platform_query`（47 查询）、`dispatch_ticket`、`ticket_manage`（6 控制）、`subsystem_action`（34 动作）、`host_ops`（21 主机/容器/SSH 操作）与 `high_risk_action`（21 高危动作）+ 插件动态枚举；自动分流只读批量调用为 `Promise.all` 并发执行，大幅省 Token、提准确率。
- **L3 代码级安全闸门（3 档自主权）**：支持 `confirm_all`（全拦）/ `confirm_destructive`（仅拦破坏性）/ `full`（全直行）。待确认动作生成 **4 位去混淆短码**（剔除 `0/O/1/I`），**10 分钟 TTL** 到期自动清零数据库 `args_json`；全程 **8 层递归脱敏**（深入 `params_json` 字符串内部），且永久禁止读取明文密钥或修改控制台密码的工具化。
- **19 个平台分区热更新**：一句自然语言热调模型供应商、路由器、预算、并发、受理策略、飞书/QQ/微信/邮件凭据、GitHub、预览、项目、小说、协作、会商、目标、联网搜索与 SSH 全局策略。
- **Pi 1.7.0 离线审计与智能路由**：不启容器直接解析会话 JSONL（超 40 MB 自动尾读防 OOM）；`router.ts` 用双字 bigram + 精确单号匹配 0 Token 决策 `continue / fork / new / ask`，并对人类手动 `stopped` 的工单强制询问防误重启。

<details>
<summary>🔎 展开更多总控实战抗脆弱细节（Watchdog / 软失败探测 / 防幻觉 / 宿主防护）</summary>

- **60 秒零 Token 看门狗**：盯紧工单静默卡死（≥8m 无新步）、长单 5m 里程碑播报（每单最多 2 次防刷屏）、DAG 待审批/失败节点、磁盘 `< 2 GB` 告警与宿主机代理健康。
- **高危运维硬护栏**：`isSensitiveHostPath` + `realpathSync` 父子双重校验封死私钥/`.env`/`vault.key`（防 symlink 逃逸）；写文件 `.tmp + renameSync` 原子落盘；禁止杀 `PID ≤ 1` 或自身进程；重启 `superagent.service` 自动延迟 1.5s 确保回复先送达。
- **带外零延迟口令**：`/停止`、`/状态`、`/计划`、`/帮助`、`/确认`、`/取消`、`/新对话`、`/直通` 无视阻塞队列即时执行。

</details>

---

### 2. AI 研发工厂、多执行器与 DAG / 子代理双层编排
- **4 大统一执行器**：容器内 **Pi RPC（默认）**、**0 Token 确定性注册脚本（`script`）**、**Claude Code CLI** 与 **OpenCode CLI**，全员统一接入预算账本、产物清单与 Goal 验收门禁。
- **Git Worktree 并发研发工厂 + 网页行级审查**：
  - 同仓库多工单同时拉 `sa/<ticketId>` 分支互不踩踏；自动为未追踪新文件合成完整 Unified Diff（单文件 128 KB / 总计 160 KB）。
  - 控制台直接点击代码行添加 `file:line@commitSha` 行级批注 → 一键打包返工 → 合并前自动拍主树快照，冲突自动 `git merge --abort` 并列清单。
  - **GitHub 双向同步**：支持 `direct` 冲突锁保护与增量 `fetch + reset`，建 PR 严格校验仓库白名单。
- **SVG 可视化 DAG 任务计划（Missions）**：支持最多 30 节点、`ticket / council / director / approval` 4 类异构节点；**恒定 `executionId` 保证进程崩溃重启对账零重复派单**；下游自动继承上游**真实产物路径 + Git Commit SHA**；复合主键幂等审批且修订计划（`bumpPlanVersion`）后旧批准自动作废。
- **5 席位智囊会商（Council）+ 工单内 5 角色协作（Collab）**：
  - 会商采用“第 1 轮立论 + 第 2~3 轮仅输出增量异议”省 Token 机制，强隔离 `<topic>` 标签防注入，自动补全“默认项”保证人不在线也能推进。
  - 工单内部 `subagent` 扩展分派 `advisor(ask) / scout(read) / planner(read) / reviewer(shell) / helper(write)`，支持单派、最多 8 路并发与 `{previous}` 串联；**子进程禁用 MCP/外部扩展、非写角色剥除密钥、全局写锁防冲突、携带 `.<role>` 后缀令牌实现按角色独立计费与 Prefix Cache 会话隔离**。

---

### 3. 可信交付协议、三层记忆与零退化自进化引擎
- **Task Contract + 三档纠偏**：工单、定时任务与 DAG 计划共用版本化任务约定；中途纠正自动区分 `once / project / preference`，同步重算 `affectedCriteria` 差量通知工人保留已成工作。
- **容器内 Goal 硬门禁 + `browser_verify`**：支持在 Worker 容器内直跑命令 + 裁判核对；内置 **Playwright Chromium（全页截图 + trace.zip）** 与 **零外部依赖 `http-dom`（5 跳重定向 + CookieJar + 表单提交）** 双引擎 11 种浏览器断言，任何测试失败或空口 `met:true` 一律拒绝结单。
- **5 路无截断记忆召回**：`FTS5 倒排 ∪ SQL LIKE（中文 2-gram + 唯一标识符）∪ 全置顶 ∪ 当前项目全量 ∪ 最近 100 条`，300+ 噪声下依然 100% 精准召回；支持双向纠正链与真终态复盘。
- **技能 A/B 零退化进化 + 插件自提案**：
  - SQLite 与 Markdown（YAML frontmatter）双向同步；支持把特定技能自动分流给 0 Token 脚本执行器；连续返工自动起草候选版并跑历史 Benchmark 对比，**零退化才晋升、随时一键回滚**。
  - 重复能力缺口自动发起插件研发提案——凡涉及新增外部写权限或不可逆迁移一律锁死人工审批，获批后自动拉起 2 节点 DAG 研发分支交付。

---

### 4. 双协议模型网关与实战抗挂黑科技
- **5 层 Prefix Cache 极致省钱**：请求体 **byte-for-byte 原样转发**、按 `ticketId-agent` 隔离上游会话路由头、固定 MCP 工具表顺序、Anthropic 自动多点注入 `cache_control: ephemeral`、SSE 流式精确累计缓存命中并按峰谷/缓存读取价独立入账。
- **实战踩坑级稳定性保障**：
  - **中转网关卡死提速 23 倍**：自动做字节级特征替换解决部分网关含 `"pi, a coding agent harness"` 挂死 140 秒问题（**实测 140s → 6s**）。
  - **长考不断流**：超 4 分钟自动切零依赖 `nodeHttpFetch` 撑 **20–60 分钟深度推理**；专门识别仅发 `event: ping` 的伪活跃假死流；断连即毁上游连接止损但照常记账。
  - **视觉 413 自愈与截断重发**：超 16 MiB（硬顶 96 MiB）自动按从旧到新瘦身历史截图保留最新画面；检测到中转网关尾部静默截断自动按 45% 缩窗无感重发。
  - **滑动窗口健康熔断**：追踪 24h P50/P95 延迟与成功率（仅 0/408/429/5xx 计入故障，绝不被 4xx 误伤），3 连败熔断 5 分钟后自动 `half_open` 探活。

---

### 5. 军工级容器沙箱、实时预览与数据安全底座
- **Rootless Podman + `pasta` 隔离 + 11 桶持久缓存**：挂载共享 `/cache`（`npm`/`pnpm`/`yarn`/`bun`/`pip`/`uv`/`go-mod`/`go-build`/`cargo`/`huggingface`/`playwright` 11 桶 + 国内镜像加速），支持在线定制含 **Playwright / PostgreSQL / Redis / Go / JDK** 的 `Containerfile.dev`、**20 秒极速 `repack` 叠装 Pi 1.7.0**，并通过只读断网仿真容器全套 `selfTestScript` 后方允许切换上线。
- **凭据零泄漏卫生**：Vault AES-256-GCM 静态加密且禁止 AI 覆盖既有密钥与写入 `PATH/PI_*/SA_*/NODE_*`；容器通过 `env -i ssh-agent` 加载密钥后当场 `rm -f` 删除文件；内置 **144-bit 随机令牌实时预览代理**，HTML/SVG 响应锁在 **Opaque Origin CSP**（禁用 `allow-same-origin` 防偷控制台 Cookie），支持 `/sa/` 子路径前缀自适配。
- **断点续传分片上传 + 反压缩炸弹 + `VACUUM INTO` 热备**：支持 **4096 MB / 8 MiB 分片 + SHA-256 校验**、3 倍空间保护、自动校准断点与 **200x 反压缩炸弹**（30 万文件 / 12 GB 限制、GBK/UTF-8 编码自动探测）；热备不停机 `VACUUM INTO` 产出一致性快照，恢复前校验完整性并自动生成保底备份。

---

### 6. 全渠道触达、分布式节点、生态开放与垂直工作台
- **4 大 IM + 7 预设邮箱全覆盖**：个人微信 **iLink 扫码直连（免公网 IP）** + 企微/公众号/Webhook；飞书 WS **9 种 Card 2.0 交互卡片**（3 秒快返锁卡异步原地刷新）；QQ 官方机器人 v2 **原生 Ed25519 + 7 类按钮 + 自动提取回复选项按钮 + 无权限自动降级**；Gmail/QQ/163/Outlook/腾讯企业/阿里企业邮件自动安全入箱。
- **开放生态与多机协同**：
  - **多机远程执行节点（Remote Nodes）**：按 `linux/docker/gpu/arm64` 标签调度作业租约、心跳保活与 SHA-256 产物回传。
  - **Scoped API Key（`sak_`）与双向 HMAC Webhook**：支持 `read/tickets/projects/director/admin` 最小权限密钥；入站即插即用对接 **GitHub / Prometheus / Grafana / Sentry / Uptime Kuma**，出站推送 **钉钉 / 企微 / 飞书 / Slack**。
  - **零依赖外部 MCP 管理器**：支持 Streamable HTTP/SSE（含 session 维护）与 stdio，精细控制暴露给总控或工人。
- **两大高能专业工作台**：
  - **AppSec 防御工作台 + 内部红队渗透工作台**：6+6 套专业 Playbook、纯 Node 零外部依赖 **4 阶段 Web 基线（TLS/响应头/入口/14 敏感路径+随机路径抑制 Soft-404 误报）**、**12 条白盒源码高信噪比快扫**、11 种编解码器、SHA-256 证物存证与一键邮件发报告。
  - **工业级长篇网文引擎 & 番茄自动同步**：10 张强类型 Canon 设定表 + 17 条确定性设定冲突硬校验 + 26 词中文网文 AI 腔 Lint + 引文防幻觉审稿 + Best-of-N 择优 + 章节断点续跑/时光倒流回滚 + 番茄后台 30 分钟保活自动同步。

---

### 7. 现代全栈控制台（React + Vite + PWA + Web 终端）
- **23+ 一级路由 & 苹果工业风三主题**：「暖炭绒黑」「纯粹曜黑」「瓷白工作室」秒切；插件热启停同步更新侧栏导航；发版分片 404 自动自愈刷新；支持安装为手机/桌面 **PWA 应用**，待审批时自动亮起浏览器标签角标与桌面提醒。
- **62/38 宽幅总控与实时进度同屏**：总控对话支持 **逐字 SSE 流式气泡**、**Ctrl+V 粘贴截图 & 拖拽代码日志**、5 模板+自定义提示词；右侧实时显示运行工位、命令进度、5 分钟卡死预警、**待拍板卡片行内直接回复或一键「问总控」**、以及小说改稿 8 阶段进度。
- **⌘K 全局瞬搜 + 受控 Web 终端**：跨「工单 / 对话历史 / 项目 / 记忆 / 事件」5 类数据防抖瞬搜；Web 终端支持宿主机 Shell 与任意运行中 Podman 容器无缝切换，5 个一键诊断指令，输出实时脱敏 Vault 密钥并审计留痕。

---

## 🏗 架构总览

![SuperAgent 架构总览](./docs/images/architecture.png)

系统采用清晰的分层解耦设计，自上而下分为五层：
1. **Layer 01 · 多渠道与控制台接入层**：飞书 WS / 微信 iLink / QQ 官方机器人 / 邮件 / GitHub & 监控 Webhook / React PWA 控制台 / `sa` CLI / `onComplete` 自动续接。
2. **Layer 02 · 总控大脑与编排层**：Director 130+ 原子动作、0 Token 路由预分析、L3 三档安全闸门、60s 看门狗 & 退出码 0 软失败自愈、DAG Missions（崩溃零重派）、5+1 会商 Council、Task Contract 契约。
3. **Layer 03 · 能力子系统与工作台层**：容器内 Goal 门禁、`browser_verify` 双引擎、5 路无截断 Memory + 技能 A/B 自进化 + 插件自提案、0 Token `http_watch` 调度、防御/渗透安全工作台、10 表网文与番茄引擎、外部 MCP。
4. **Layer 04 · 执行器与沙箱隔离层**：4 大执行器（Pi 1.7.0 / Script / Claude Code / OpenCode）、Rootless Podman `--read-only` + `pasta --no-map-gw`、Git Worktree 并发 + 行级审查、5 角色 Collab 协作、DevEnv 11 桶缓存与 20s `repack`、远程节点集群。
5. **Layer 05 · 网关与治理基础设施层**：双协议本地网关（5 层 Prefix Cache + 熔断降级）、AES-256-GCM Vault & `ssh-agent` 零残留、Opaque Origin 预览代理、Scoped API Keys & Webhooks、SQLite `VACUUM INTO` 热备与审计账本。

> 展示图源文件位于 [`docs/images/src/`](./docs/images/src/)，可用 Headless Chrome 一键重新渲染。

---

## 🧪 工程质量与端到端测试背书

代码可靠性不是靠嘴说，全仓库包含 **195 个 TS/TSX 源文件（76,288 行）** 与 **88 套 Vitest 自动化测试（1,164+ 用例）** 及真实守护进程浏览器 DOM 端到端测试，核心覆盖：
- **可信交付与契约闭环**（Stage 1）：拒判无证据 `met:true`、320+ 噪声下唯一记忆召回与项目隔离、周报口径中途调整旧期锁死；
- **研发工厂与双引擎留证**（Stage 2）：多工单 Git Worktree 并发写同一仓库、未追踪文件 Diff、行级批注返工、改后复检失效、`browser_verify` 实测流；
- **崩溃对账与分布式节点**（Stage 3）：DAG 派单崩溃重启零重派、幂等版本审批、根因诊断再按预算升模、远程节点心跳断线重连与防重结算；
- **自我进化与热插拔**（Stage 4 & 7）：记忆替代链、技能候选 A/B 退化拦截与回滚、缺口发起插件研发提案与高危拦截、插件停用全栈同步退出；
- **实战运维自愈与平台加固**：飞书 WS 3s 快返原位更新、看门狗拉起卡死工单与避坑反哺、上游断流看门狗与全挂后台续跑、3 次失败 5 分钟熔断、双协议多模态与热备完整性校验、长篇网文单弧全流程闭环。

---

## ⚡ 极速上手

### 环境要求
- **Node.js** `>= 22.19`（原生 `node:sqlite` + `--experimental-transform-types`，免 C++ 原生模块编译）
- **pnpm** `10+`
- **Podman**（Linux 宿主机运行隔离容器所需；本地开发、构建与单测支持 Windows / macOS / Linux）

### 安装、构建与全量校验

```bash
# 1. 安装后端依赖
pnpm install

# 2. 安装并构建 React + PWA 控制台
pnpm --dir web install
pnpm --dir web build

# 3. TypeScript 类型检查 + 全量 1,164+ 测试校验
pnpm typecheck
pnpm test
pnpm check
```

### 运行守护进程与 CLI

```bash
# 启动守护进程（配置说明参见 examples/ 与 deploy/README.md）
pnpm daemon

# 命令行直接查看工单或派发任务
pnpm sa tickets
pnpm sa ask "排查当前项目测试状态并生成修复方案" --source cli
```

---

## 🚢 生产部署与目录结构

- Linux Rootless Podman、`pasta` 网络、Pi/DevEnv 容器构建、`systemd --user` 托管请参阅 [**deploy/README.md**](./deploy/README.md)（含一键脚本 [deploy/deploy.sh](./deploy/deploy.sh)、[deploy/pi-container.sh](./deploy/pi-container.sh) 与 [deploy/superagent.service](./deploy/superagent.service)）。

<details>
<summary>📁 展开查看完整工程目录结构</summary>

```text
superagent/
├── src/
│   ├── admin/          # 控制台 HTTP API、鉴权、API Keys、Webhooks、Backup、实时预览代理
│   ├── assessor/       # 复杂任务评估与模型调用封装
│   ├── cli/            # 命令行工具 `sa`
│   ├── contracts/      # 统一任务约定与三档纠偏插件
│   ├── control/        # 守护进程本地控制面
│   ├── core/           # 工单状态机与领域内核
│   ├── council/        # 5+1 多角色智囊会商服务
│   ├── director/       # 总控 AI 大脑（路由预分析、意图学习、看门狗、软失败探测、自愈、主机运维）
│   ├── effects/        # 副作用队列与持久化调度
│   ├── eval/           # 持续基准评测运行器
│   ├── executor/       # Pi 1.7.0 RPC、4 大执行器、5 角色协作、DevEnv 镜像与会话审计
│   ├── fanqie/         # 番茄作家后台保活与章节发布同步
│   ├── gateway/        # 双协议模型网关、字节重写、健康监测熔断、用量定价
│   ├── goal/           # 目标硬门禁、根因分类升模与交付回执
│   ├── infra/          # 基础设施工具、二维码与命令垫片
│   ├── ledger/         # 用量账本与事件日志
│   ├── mcp/            # 零越权 Worker MCP 服务端 & 零依赖外部 MCP 管理器
│   ├── memory/         # 三层记忆与 5 路无截断召回
│   ├── missions/       # 可视化 DAG 任务计划与崩溃对账恢复
│   ├── net/            # 代理网络请求封装（proxy-fetch）
│   ├── novel/          # 10 表 Canon 网文引擎、17 条设定校验与中文 Lint
│   ├── outbox/         # 外发消息队列
│   ├── pentest/        # 防御工作台（6 Playbook）与授权渗透引擎
│   ├── plugins/        # 热插拔插件注册表与缺口自提案进化
│   ├── projects/       # 项目库（8MB 断点续传/反炸弹解压/外置快照/Git Worktree/GitHub 同步）
│   ├── remote/         # 多机分布式执行节点池
│   ├── runtime/        # 运行时装配与控制台服务生命周期
│   ├── scheduler/      # Vixie Cron、0 Token http_watch 与主动巡检
│   ├── shared/         # 前后端共享 API 契约类型
│   ├── skills/         # Markdown 双向技能 SOP 与 A/B 零退化进化
│   ├── sources/        # 飞书 / 微信 iLink & 企微 / QQ 机器人 / 邮件 / GitHub 接入
│   ├── ssh/            # SSH 指纹固化与连接管理
│   ├── store/          # SQLite 持久化层
│   ├── verify/         # Playwright + HTTP-DOM 双引擎浏览器端到端自检
│   ├── web/            # 联网搜索与网页抓取服务
│   ├── daemon.ts       # 守护进程入口
│   └── runtime.ts      # 系统主装配入口
├── web/                # React 18 + Vite + PWA 控制台（构建产物输出至 src/admin/web-next）
├── deploy/             # Containerfile.dev/pi、pasta 容器脚本与 systemd 托管单元
├── examples/           # 配置示例
└── tests/              # 88 套 Vitest 单元与全链路端到端测试套件（1,164+ 用例）
```

</details>

---

## 🙏 致谢与开源协议

- 核心工单领域内核与部分基础模块基于 MIT 协议移植自 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)。
- 其余第三方开源致谢与完整许可证文本见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
