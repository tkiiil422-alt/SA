# Ghosyn Chrome 浏览器伴侣扩展（Manifest V3）

将 Ghosyn 智能宠物、SA 助手、原地审批与多引擎工作台带到浏览器的任意网页中。

## 本地加载安装

1. 打开 Chrome 浏览器访问 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」，选择目录：`superagent/extension`
4. 点击工具栏中的 Ghosyn 图标，打开侧边栏并在「连接」分页配置你的 Ghosyn 地址（默认 `http://localhost:3000`）与 API Key（若已登录本地控制台也可留空复用 Cookie）。

## 核心功能

- **侧边栏随身工作舱（Side Panel）**：与任意网页并排停留，一键读取当前网页标题、URL、划选文字或正文摘要，实时流式对话 SA 助手。
- **原地审批中心**：不切页即可批准 SA 高危操作、放行 DAG 节点、授权已入库密钥、回复阻塞工单或重试失败任务。
- **多引擎工位与极速派单**：查看在跑工位、实时 Steer 改向，或直接选引擎（Claude Code / Codex / AGY / Pi / OpenCode）创建工单。
- **全网页悬浮宠物精灵**：Shadow DOM 强隔离、自由拖拽、待办角标同步、划词浮现「问 Ghosyn」，在 Ghosyn 自身控制台页面自动静默避免重影。
- **地址栏快捷召唤（Omnibox）**：地址栏输入 `ghosyn` + 空格即可直问 SA 或输入 `! 任务描述` 极速派单。
- **快捷键**：`Alt+Shift+G` 打开侧边栏，`Alt+Shift+P` 切换网页悬浮宠物。
