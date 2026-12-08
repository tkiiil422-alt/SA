# 项目展示图片与核心功能演示动图

本目录存放 README 中使用的静态视觉图与交互式核心功能演示动图（GIF）：

| 文件 | 类型 | 规格 / 体积 | 用途 |
| --- | --- | --- | --- |
| `banner.png` | PNG | 1600×520 · 498 KB | SuperAgent 3.0 项目横幅（定位 + 实测数据 + 多引擎控制平面视觉） |
| `features.png` | PNG | 1600×1180 · 716 KB | SuperAgent 3.0 六大核心能力全景矩阵 |
| `architecture.png` | PNG | 1600×1120 · 478 KB | SuperAgent 3.0 五层架构总览图 |
| `demo-workbench.gif` | GIF | 960×560 · 64 帧 · 316 KB | ORCA 多引擎直播工作台：同题对比 × 实时改向 × 热交接 Codex × 预览元素批注 |
| `demo-hub-plugins.gif` | GIF | 960×560 · 43 帧 · 205 KB | 全能能力与插件中心（`#/hub`）：四象限预设 × 表单/JSON 实时同步热装 × 在线试跑脱敏 |
| `demo-director-safety.gif` | GIF | 960×560 · 50 帧 · 307 KB | 多端 SA助手 × 0 Token 路由 × 60s 看门狗软失败自愈 × L3 短码审批与留证交付 |
| `demo-tools-gateway.gif` | GIF | 960×560 · 41 帧 · 136 KB | AI 工具版本中心（`#/tools`）一键升级自检 × 三协议 5 层缓存省钱网关与 3 错熔断切备源 |

所有图片与动图均由 [`src/`](./src/) 目录下的 HTML 源文件通过 Playwright + 本机 Chrome 精确逐帧渲染并经全局 256 色调色板无损量化生成，字体清晰、体积精简且便于二次修改。

## 一键重新生成

确保已安装 Python 3、`playwright`、`Pillow` 以及 Google Chrome / Edge，在仓库根目录执行：

```bash
python docs/images/src/render_assets.py
```

脚本将自动重新渲染全部 3 张静态展示图与 4 张核心功能演示动图并输出每张文件的分辨率、有效帧数与体积统计。
