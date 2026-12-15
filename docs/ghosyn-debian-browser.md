# Ghosyn 个人浏览器：Debian 13 无桌面部署与只读诊断

网页控制台能打开不等于服务器装了浏览器。专用浏览器由 **Ghosyn 后端所在主机**启动，不是访问控制台的手机或电脑上的 Chrome，也不是 Pi 容器或工单的 `browser_verify`。要同时满足三个条件：服务能启动 Chromium、有明确的站点许可、本人能在 HTTPS 控制台接管。先做只读检查，未经授权不要安装、编辑配置或重启服务。

## 一、只读检查

用**运行服务的普通账号**进入实际发布目录。仓库的 [单元模板](../deploy/superagent.service) 是用户单元，使用 `%h/superagent`、`/usr/local/bin/node`、`EnvironmentFile=%h/.config/superagent/env`。如果机器上使用系统单元，请把下列两处 `--user` 都换成 `--system`，不要假定系统单元也读取同一个文件。若另有安装路径，使用服务真实的工作目录和 Node 路径。

```sh
cd "$HOME/superagent" || exit 1
systemctl --user show superagent.service -p LoadState -p ActiveState -p SubState -p MainPID
/usr/local/bin/node --version
/usr/local/bin/node deploy/browser-doctor.mjs --user
```

- 需项目要求的 Node ≥22.19，诊断脚本和 `src/browser/network.ts` 要来自同一版。检查只查询固定服务的 MainPID；确认非 root、相同账号、相同工作目录和 Node 后，读取该进程的 [启动环境块](https://manpages.debian.org/trixie/manpages/proc_pid_environ.5.en.html)，只解码白名单变量，再清零临时缓冲。不输出原值、站点、路径、错误详情；不读配置文件、浏览器资料或业务日志，不访问网站，不运行浏览器。不要发完整环境、Cookie、令牌或认证链接。
- 退出码 `0`：静态前提检查通过，不代表网站可用。`1`：至少一项配置或依赖需要处理，包含可选表单配置错误。`2`：用法错误或无法核实服务（如权限不足、服务未启动、Node 不同、目录不符、进程已换）。不要为此关闭安全策略或改用 root。手工执行 `node deploy/browser-doctor.mjs --shell` 只检查当前终端，**不能证明服务已加载**。进程启动后在程序内改变的环境不反映在启动环境块。
- 脚本不会检测 Playwright 自有缓存中的版本、不探测 HTTPS、DNS、网络连通性、沙箱或系统库，也不能判断插件是否在界面中被停用。路径可执行不证明它真的是兼容版本的浏览器。离线回归：`node --test tests/browser-doctor.test.mjs`，其中 systemd 和进程信息为模拟数据。

## 二、仅在批准的维护窗口实施

1. 保留原服务配置，确认没有运行中的任务或人工接管。发布相匹配的后端、前端和锁文件。使用项目的安装与构建流程（根目录 `pnpm install --frozen-lockfile`，在独立发布目录构建前端）。`playwright-core` 不等于浏览器。若无兼容的系统浏览器，Debian 13 可从受信任的系统仓库安装：

   ```sh
   sudo apt-get update
   sudo apt-get install chromium chromium-sandbox
   test -x /usr/bin/chromium && echo 'Chromium candidate: executable'
   ```

   [Debian Chromium 路径](https://packages.debian.org/trixie/amd64/chromium/filelist)与[沙箱包](https://packages.debian.org/trixie/chromium-sandbox)。已有受信任且兼容的 Chrome 可直接指定实际路径。程序启用 Chromium 沙箱；不要以 root 运行服务、不要加 `--no-sandbox` 或开放远程调试端口。依赖版本变化需重新实测，[Playwright 不保证兼容任意系统版本](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)。

2. 只在**该单元实际引用**的环境文件中新增或替换以下四个键。不要覆盖原文件、用 `source` 执行它或把值发到聊天中。保持文件仅配置所有者可读写。以下 **example.com 仅占位**，务必替换成你已核对、确实需要访问的 HTTPS 站点来源：

   ```ini
   SA_BROWSER_EXECUTABLE=/usr/bin/chromium
   SA_BROWSER_ORIGINS=https://portal.example.com,https://login.example.com
   SA_BROWSER_REMOTE=1
   SA_BROWSER_HEADLESS=1
   ```

   - 例如登录入口是 `https://portal.example.com/client.php?p=login`，只将 `https://portal.example.com` 写入来源。来源之间用英文逗号，不写路径、账号、参数、通配符、非默认端口、IP 或内网主机名。**任何一项无效（含尾逗号）会使整组失效**。重定向、静态资源、登录域另行逐个核准。连接要求外部公网 IPv4、HTTPS 443、有效证书；主机还需允许本地回环连接。初始打开地址除字面量 `?p=login` 外不带查询参数或片段。
   - 关闭 `SA_DEV_AUTO_AUTH`。无桌面时两开关必须都是字面量 `1`；只设无头会导致插件停用。登录不需要表单草稿，默认不设 `SA_BROWSER_FORM_ORIGINS`。专用档案是后端状态目录下的 `browser-personal-v1`；服务账号需能创建和写入，目录不可是符号链接、不可开放组或其他用户权限（通常 `0700`）。不复制个人 Chrome 档案，不承诺网站登录永不过期。
   - 用户访问控制台也要走同源 HTTPS（只有本机回环可用 HTTP）。反向代理保留外部 Host 与 Origin，包括实际非默认端口；不要缓存接管画面、记录请求正文或暴露内网后台端口。**控制台域名与目标网站列表是两回事**，不要为远程接管把后台或任意站点放进目标白名单。

3. 只改了已有 [EnvironmentFile](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 内容，获准后重启服务才会用新值；若修改了单元或 drop-in，先按实际范围执行 `systemctl --user daemon-reload`。以下以用户单元为例（[systemctl 手册](https://manpages.debian.org/trixie/systemd/systemctl.1.en.html)）：

   ```sh
   systemctl --user restart superagent.service
   systemctl --user is-active superagent.service
   /usr/local/bin/node deploy/browser-doctor.mjs --user
   ```

## 三、验收与回退

1. 检查能力中心「个人浏览器」已启用，后端未暂停接单。先在已登录网页控制台的私人 Web 会话中，打开一个获准、无需登录的普通页面，确认能读到预期内容。然后在实际使用的会话复验；会话范围和入口以[个人浏览器说明](personal-browser.md)为准，不能据此推断原生聊天客户端可控制浏览器。
2. 点「我来接管 → 打开远程画面」，确认域名与页面，尝试滚动，交还助手后再读取。需要登录时由本人在受信页面操作。不要在聊天窗口输入口令或验证码。可见正确页面、本人接管和交还都通过，才算浏览器链路可用；打开登录页不等于账户状态已核实。
3. 无法启动：看可执行文件、沙箱、档案权限；页面空白：核对必要来源、公网 IPv4、证书和站点兼容性（WebSocket、多窗口等有限制）；无法接管：先查控制台 HTTPS、同源、登录态。不要通过禁用沙箱、忽略证书或无限扩大来源绕过错误。
4. 回退时由获准的维护者恢复本次修改前的环境值，按相同范围重新加载必要的单元并重启，确认原有任务服务正常。若此前未启用，撤下新增的来源即可禁用。不要删除账号档案、状态库或共享缓存。
