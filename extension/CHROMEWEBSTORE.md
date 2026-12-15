# Chrome Web Store Listing — Ghosyn Companion

> Last Updated: 2026-12-14

## Store Listing

**Extension Name**
Ghosyn — 随身 AI 工程宠物与多引擎工作台伴侣

**Short Description**
将自托管 Ghosyn 智能伴侣带到任意网页：侧边栏实时问答、划词分析、原地审批、地址栏快捷派单与桌面待办提醒。

**Detailed Description**
在浏览任意文档、代码仓库或监控面板时，无需反复切换标签页即可与自托管的 Ghosyn AI 工程控制台保持实时协同。

核心能力：
在浏览器侧边栏直接与 SA 助手对话，并可按需附带当前网页标题、链接与选中内容，快速总结页面或排查报错。
无需离开正在浏览的网页，直接在侧边栏批复高危操作确认、放行 DAG 任务节点、授权已入库密钥、回复阻塞工单或重试失败任务。
实时监控多引擎执行工位进度，支持原地发送改向纠偏指令，或直接指定引擎创建新工单。
在地址栏输入 ghosyn 即可直接提问、查看平台状态或快速发起新任务；右键选中任意报错片段也能一键送入分析或生成工单。
可选开启网页悬浮小宠物，随时查看待审批与告警角标，选中文本时浮现一键提问快捷入口。

使用步骤：
1. 安装后点击浏览器工具栏的 Ghosyn 图标打开侧边栏。
2. 在「连接」分页填写您的自托管 Ghosyn 控制台地址（默认 http://localhost:3000），可选填写在控制台创建的 API Key 并点击「保存并测活」。
3. 浏览任意网页时即可通过侧边栏、右键菜单、快捷键 Alt+Shift+G 或地址栏 ghosyn 指令随时协作。

隐私与安全说明：
所有配置、API Key 与页面上下文仅保存在本地浏览器，且只在您主动操作或轮询时发送到您自行配置的 Ghosyn 服务器地址，绝不向任何第三方收集或出售数据。

**Category**
Developer Tools

**Single Purpose**
Connects the browser to a user's self-hosted Ghosyn AI engineering console for webpage-assisted Q&A, task dispatching, and in-place workflow approvals.

**Primary Language**
Chinese (Simplified)

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | Ready | `icons/icon-128.png` |
| Toolbar Icon 48 | 48×48 PNG | Ready | `icons/icon-48.png` |
| Toolbar Icon 16 | 16×16 PNG | Ready | `icons/icon-16.png` |
| Screenshot 1 [REQUIRED] | 1280×800 | Needs capture | Side panel chatting with active webpage context |
| Screenshot 2 [RECOMMENDED] | 1280×800 | Needs capture | In-place approvals and multi-engine fleet control |
| Screenshot 3 [RECOMMENDED] | 1280×800 | Needs capture | Floating pet companion and selection quick-ask bar |

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `sidePanel` | permissions | Displays the persistent Ghosyn companion workspace alongside the user's current webpage for chat, approvals, and task monitoring. |
| `storage` | permissions | Stores the user's self-hosted Ghosyn server URL, optional API key, floating pet preference, and cached status snapshot locally. |
| `alarms` | permissions | Periodically refreshes task and approval counts from the user's configured Ghosyn server so toolbar badges and alerts stay current. |
| `contextMenus` | permissions | Adds right-click actions to send selected text or the current webpage to Ghosyn for analysis or task creation. |
| `notifications` | permissions | Alerts the user when urgent approvals or model circuit-breaker errors occur on their Ghosyn server, and confirms right-click actions when page overlays are unavailable. |
| `tabs` | permissions | Reads the active tab's title and URL when the user chooses to attach current webpage context or clicks to open the full Ghosyn console. |
| `tabGroups` | permissions | Places user-shared tabs into a highlighted "Ghosyn 协同" tab group so the user can visually distinguish tabs actively shared with their Ghosyn assistant. |
| `scripting` | permissions | Extracts the user's selected text or main article excerpt on demand when they explicitly request page-context analysis from the side panel. |
| `http://localhost/*`, `http://127.0.0.1/*`, `https://*/*` | host_permissions | Allows connecting to the user's self-hosted Ghosyn server (local or custom HTTPS domain) and attaching context from webpages the user actively browses. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** Yes (transmitted strictly to the user's own self-hosted Ghosyn server on user configuration/action; never collected by the extension developer)

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | Optional API Key stored locally | Only to user's configured Ghosyn server | Authenticate API requests to user's server | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity | No | No | — | No |
| Website content | Only on explicit user action | Only to user's configured Ghosyn server | Analyze selected text or active page when user clicks Ask/Dispatch | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL**
Self-hosted deployment privacy policy (host at your organization's public HTTPS URL prior to public Chrome Web Store submission).

## Distribution

**Visibility**: Unlisted / Public
**Regions**: All regions

## Developer Info

**Publisher Name**: Ghosyn Maintainers
**Contact Email**: maintainers@ghosyn.local
**Homepage URL**: https://github.com/ghosyn/ghosyn

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 1.0.0 | 2026-12-11 | Initial Manifest V3 release with Side Panel copilot, in-place approvals, fleet dispatch, Omnibox, context menus, and Shadow DOM floating pet | Draft |
| 1.1.0 | 2026-12-14 | Added shared Chrome tab groups highlight ("Ghosyn 协同"), per-site one-click allowlist toggle, page collaboration frame indicator, and Ghosyn tab bridge sync | Draft |
