# Ghosyn 轻量桌面托盘壳（Tauri 2）

本目录提供开箱即用的 Tauri 2 桌面托盘壳工程，用于在 Windows / macOS / Linux 上为自托管 Ghosyn 控制台提供原生桌面体验：

- **系统托盘常驻**：关闭窗口时驻留托盘，单击托盘图标瞬时唤起工作台；
- **全局快捷键**：`Alt + Shift + Space` 在任意应用上方一键呼出/隐藏 Ghosyn；
- **原生本地目录权限授权**：通过操作系统原生文件选择器授权/撤销本地项目目录白名单，持久化保存在系统应用配置目录；
- **多实例切换**：支持随时切换本地（`http://127.0.0.1:3000`）或远程 HTTPS Ghosyn 守护进程地址。

## 本地开发与打包

1. 确保已安装 Rust 工具链（`rustup`）与 Node.js >= 22。
2. 在本目录执行：
   ```bash
   pnpm install
   pnpm dev
   ```
3. 打包原生安装包（`.msi` / `.dmg` / `.AppImage`）：
   ```bash
   pnpm build
   ```
