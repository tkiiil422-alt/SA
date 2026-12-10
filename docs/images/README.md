# 项目展示图片与核心功能演示动图

本目录存放 Ghosyn（原 SuperAgent）README 中使用的静态视觉图与交互式核心功能演示动图（GIF）：

| 文件 | 类型 | 规格 / 体积 | 用途 |
| --- | --- | --- | --- |
| `banner.png` | PNG | 1600×520 · 493 KB | Ghosyn 项目横幅（多引擎控制平面定位与核心亮点） |
| `features.png` | PNG | 1600×1180 · 716 KB | Ghosyn 六大核心能力全景矩阵 |
| `architecture.png` | PNG | 1600×1120 · 474 KB | Ghosyn 五层架构总览图 |
| `demo-workbench.gif` | GIF | 960×560 · 64 帧 · 310 KB | 多引擎直播工作台：同题 PK × 实时改向 × 热交接 × 预览元素批注 |
| `demo-hub-plugins.gif` | GIF | 960×560 · 43 帧 · 205 KB | 能力与插件中心（`#/hub`）：四象限预设 × 零代码热装 × 在线试跑脱敏 |
| `demo-director-safety.gif` | GIF | 960×560 · 50 帧 · 238 KB | SA 助手 × 0 Token 路由 × 60s 看门狗自愈 × L3 短码审批交付 |
| `demo-tools-gateway.gif` | GIF | 960×560 · 41 帧 · 136 KB | AI 工具中心（`#/tools`）升级同步 × 三协议 5 层缓存网关与熔断切换 |

所有图片与动图均由 [`src/`](./src/) 目录下的 HTML 源文件通过 Playwright + 本机 Chrome 精确逐帧渲染并经全局 256 色调色板无损量化生成，字体清晰、体积精简且便于二次修改。

## 一键重新生成

确保已安装 Python 3、`playwright`、`Pillow` 以及 Google Chrome / Edge，在仓库根目录执行：

```bash
python docs/images/src/render_assets.py
```

脚本将自动重新渲染全部 3 张静态展示图与 4 张核心功能演示动图并输出每张文件的分辨率、有效帧数与体积统计。
