# Ghosyn 个人助手升级｜实施与验收清单

**基线：本地 main / ecc26e4，2026-12-14（UTC+8）。** 对照范围为仓库入口与测试用例，不等同于线上已启用。本清单以这次改动前的提交为准，下面的优先级都是实施目标，不能据此宣称已交付或已验证真账号。

用户交代结果，Director 选择接口或浏览器；复杂任务再交给 Pi、Claude Code、Codex 等执行器。不要求用户换助手，不重建现有工作台。个人版优先解决三件事：不用反复登录，知道它接下来要做什么，找得到上次交付的东西。

## 已经有，直接复用

| 领域 | 仓库证据 | 还需补齐的连接 |
|---|---|---|
| 定时与事件 | `src/shared/api-types.ts` 的 ScheduleTriggerKind 为 cron、interval、once；`src/scheduler/plugin.ts` 提供预览、手动执行和历史，`src/scheduler/service.ts` 支持派单、唤醒助手和 HTTP 变化监控。GitHub 及通用 Webhook 在 `src/admin/webhooks.ts`，与计划分开。 | 同一处查看下一次触发、近期变化和异常。以事件为起点的流程还需把来源、规则、去重、结果关联到同一条运行记录。 |
| 应用与凭据 | `src/sources/email.ts` 有受控 IMAP 收件与 SMTP 回信；微信、飞书、QQ 在同目录。`src/mcp/external.ts` 有按角色发现工具，`src/admin/vault.ts` 已管机密。 | 消息来源不等于通用邮箱搜索、草稿和日历操作。未在上述主路径发现统一的个人应用授权、过期重连及日历事件面板。 |
| 长期记忆和技能 | `src/memory/store.ts` 有用户、项目、工单归属、来源与版本；`src/memory/plugin.ts` 有 skill_save 和 Worker 入口。`src/skills/store.ts`、`src/skills/auto-observer.ts` 与 `web/src/memory.tsx` 已有候选、审核、回退及编辑。 | 将已验证成功的任务转成可复用草稿，展示使用的记忆及来源；只记方法，不把登录态塞进记忆。 |
| 交付物 | `src/projects/deliverables.ts` 按工作区发现文件，`web/src/workbench.tsx` 与 `web/src/ticket-review.tsx` 可查看单个任务交付，`src/admin/routes/workbench.ts` 已有项目记录。 | 从项目记录和原对话直接找交付、筛选、继续修改；区分最新文件与当次交付版本。 |
| 浏览器与恢复 | `src/verify/browser.ts` 是验收能力。已有 `src/director/turn-wakes.ts`、`watchdog.ts` 与 `store.ts` 负责唤醒、异常和待审批动作。 | 把日常网页操作与独立验收分开；浏览器执行器、长期档案和可恢复接管不因已有验收器而自动成立。 |

## P0｜先让个人日常任务可靠

1. **持久浏览器（设计）**：优先已连接的官方 API / MCP；缺少适当动作才用 Playwright。个人专用档案由 Ghosyn 管理，用户自行登录后，可尝试跨次复用允许持久化的 Cookie、站点存储。**登录状态不等于网络缓存**：当前设计用 Playwright 请求路由限制访问，该模式[会禁用 HTTP 响应缓存](https://playwright.dev/docs/api/class-browsercontext#browser-context-route)；不能承诺保留所有响应缓存。不要拷贝 Chrome 默认档案；多账号可另建独立档案。同一档案同时只接受一个操作者；会话缓存和临时 Cookie 可能随关闭而失效，服务端也可能要求重新验证，不能承诺所有账号长期在线。原始凭据不进聊天、日志、截图、技能或源码。
2. **可见且能暂停（设计）**：按可访问性树、角色、标签和可见 DOM 识别元素，视觉兜底作为后续目标，无法可靠定位时才考虑按需用脱敏截图。普通页面显示当前来源、进度、停止和接管。进入登录或用户接管时，先停止 AI 操作、读取、录制、快照与流转给模型的画面；仅保留用户的直接操作通道。用户明确交还后重新识别当前页，不复用旧坐标。手动登录需要可操作的窗口或受认证的远程接管通道，不能拿无头截图代替。
3. **调度视图**：复用 GET /api/schedules 的 now、nextRunAt、lastStatus、lastSummary。接下来按到期先后，需关注独立汇总变化或失败；已停用须区分单次已触发和手动暂停。展示最近结果与原运行记录，不把调度正常误作工单已验收。
4. **验收**：用隔离测试站与模拟账户验证跨进程会话复用、档案互斥、过期接管、接管期间零 AI 观察、取消和重连。站点文本不能授权新动作；执行层限制来源、重定向及下载路径；高影响写入须绑定对象与内容确认。提交结果未知先查证，严禁重放。验证手机与 PC 切换视图不会触发任何计划或写请求。

## P1｜让任务有来处、结果有去处

- **成果收件箱**：以已有交付回执建立轻量索引，至少含 projectId、ticketId、runId、版本、时间、相对路径、类型和可用状态，按最近交付排序。查询按原有权限过滤，打开时重新检查根目录和文件，旧版本不存在则标记不可用。验收：同名文件不串任务，删除原件不误指向新版本，能回到原对话。
- **应用连接与事件例程**：先选一个确有需求的只读应用操作。统一显示账号、可用动作、授权范围和失效重连。把已存在的 Webhook/邮件入口接到可配置的来源过滤、事件 ID 去重、过期与暂停、运行记录和结果通知。外部内容只能作为数据；没有事先限定的动作或权限时停下。验收：重复投递只触发一次，失效授权不无限重试，无变化不刷屏，写入先给预览。
- **从结果保存方法**：在已验收的任务上生成技能草稿，包含所需应用、输入、稳定步骤、异常分支、完成条件和须确认的动作。复用技能审核和版本回退。确认后才能绑定计划，不自动开启。验收：替换输入可复用，失败不发布，撤销后不再调用原版本。

## P2｜按实际使用频率再做

- **可刷新报告**：用同一页面展示来源、最近成功时间、版本差异及失败状态。下一次运行产生新版本，不静默覆盖上次成功数据。
- **记忆来源说明**：在任务中展示本次实际选用的记忆、作用域、来源与修正入口。撤销后下次不再注入；不展示原始提示词或无关项目内容。
- **扩展接管与多端**：在完成专用档案与基础接管后，再做可选的当前标签页授权、本地与常驻主机切换。主机关机不能后台执行，应显示离线而不是继续计为工作中。

## 官方参考

- Grok Bot：[电脑、应用与会话](https://docs.grok.com/grok-bot/computer-and-apps) · [技能与事件例程](https://docs.grok.com/grok-bot/skills-routines-and-automations) · [可复用页面](https://docs.grok.com/grok-bot/pages) · [主动协作](https://docs.grok.com/grok-bot/initiative)
- Muse：[浏览与接管](https://www.meta.com/help/superintelligence/2124746764949121/) · [数据管理](https://www.meta.com/help/superintelligence/2225571704857152/) · [产物](https://www.meta.com/help/superintelligence/2074655449783957/) · [计划与提醒](https://www.meta.com/help/superintelligence/1484325780075655/)
- Playwright：[独立持久档案及并发约束](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)
