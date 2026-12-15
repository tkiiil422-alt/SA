/**
 * 按需虚拟桌面（Xvfb + 无边框 Openbox + 私有 Unix Socket x11vnc）生命周期管理。
 *
 * - 闲时零后台桌面进程；仅在 Linux 且启用 `SA_BROWSER_VNC=1` 时随浏览器会话按需拉起；
 * - 仅监听会话私有的 `vnc.sock`（权限 `0600`）且关闭 TCP 监听（`-nolisten tcp`），不暴露任何网络端口；
 * - 会话关闭或服务退出时自动向整棵子进程树发送终止信号并清理临时目录，防止孤儿进程残留。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export const DEFAULT_VNC_WIDTH = 1280
export const DEFAULT_VNC_HEIGHT = 800

const DISPLAY_START = 95
const DISPLAY_END = 195
const XVFB_TIMEOUT_MS = 5_000
const VNC_TIMEOUT_MS = 10_000

/** 无边框全屏 Openbox 配置：最大化铺满屏幕，屏蔽 Alt+F4 等窗口快捷键防止误关浏览器。 */
export const OPENBOX_RC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <resistance>
    <strength>0</strength>
    <screen_edge_strength>0</screen_edge_strength>
  </resistance>
  <focus>
    <focusNew>yes</focusNew>
    <followMouse>no</followMouse>
    <focusLast>yes</focusLast>
    <underMouse>no</underMouse>
    <focusDelay>0</focusDelay>
    <raiseOnFocus>yes</raiseOnFocus>
  </focus>
  <placement>
    <policy>Smart</policy>
    <center>yes</center>
  </placement>
  <theme>
    <name>Clearlooks</name>
    <titleLayout></titleLayout>
    <keepBorder>no</keepBorder>
    <animateIconify>no</animateIconify>
  </theme>
  <desktops>
    <number>1</number>
    <firstdesk>1</firstdesk>
    <popupTime>0</popupTime>
  </desktops>
  <keyboard>
    <!-- 禁用系统窗口管理快捷键（含 Alt+F4 / Alt+Tab / Alt+Space） -->
  </keyboard>
  <mouse>
    <context name="Client">
      <mousebind button="Left" action="Press">
        <action name="Focus"/>
        <action name="Raise"/>
      </mousebind>
      <mousebind button="Middle" action="Press">
        <action name="Focus"/>
        <action name="Raise"/>
      </mousebind>
      <mousebind button="Right" action="Press">
        <action name="Focus"/>
        <action name="Raise"/>
      </mousebind>
    </context>
  </mouse>
  <applications>
    <application class="*">
      <decor>no</decor>
      <maximized>yes</maximized>
      <focus>yes</focus>
    </application>
  </applications>
</openbox_config>
`

export interface VncDisplay {
  display: string
  vncSock: string
  width: number
  height: number
  close: () => Promise<void>
}

function commandExists(cmd: string): boolean {
  const dirs = ['/usr/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]
  for (const dir of dirs) {
    const candidate = join(dir, cmd)
    try {
      accessSync(candidate, constants.X_OK)
      return true
    } catch { /* 继续探测下一目录 */ }
  }
  return false
}

/** 检测当前 Linux 宿主机是否已安装 `Xvfb`、`openbox` 与 `x11vnc`。 */
export function hasVncTools(): boolean {
  if (process.platform !== 'linux') return false
  return commandExists('Xvfb') && commandExists('openbox') && commandExists('x11vnc')
}

function pickFreeDisplayNumber(): number {
  const span = DISPLAY_END - DISPLAY_START + 1
  const startOffset = Math.floor(Math.random() * span)
  for (let i = 0; i < span; i += 1) {
    const n = DISPLAY_START + ((startOffset + i) % span)
    if (!existsSync(`/tmp/.X11-unix/X${n}`)) return n
  }
  throw new Error('没有可用的 Xvfb 虚拟显示编号。')
}

function signalProcessGroup(proc: ChildProcess | undefined, sig: NodeJS.Signals): void {
  if (!proc?.pid) return
  try {
    process.kill(-proc.pid, sig)
  } catch {
    try {
      proc.kill(sig)
    } catch { /* 进程可能已退出 */ }
  }
}

function probeRfbBanner(vncSock: string): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      s.destroy()
      resolve(ok)
    }
    const s = createConnection(vncSock)
    s.setTimeout(1500, () => done(false))
    s.once('data', chunk => done(chunk.toString('latin1').startsWith('RFB ')))
    s.once('error', () => done(false))
    s.once('close', () => done(false))
  })
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** 为单次浏览器会话启动独立的 `Xvfb + openbox + x11vnc` 虚拟桌面。 */
export async function startVncDisplay(opts?: { width?: number; height?: number }): Promise<VncDisplay> {
  if (!hasVncTools()) {
    throw new Error('当前主机未安装 Xvfb / openbox / x11vnc，无法启用 VNC 实时画面。')
  }
  const width = Math.max(800, Math.min(2560, Math.round(opts?.width ?? DEFAULT_VNC_WIDTH)))
  const height = Math.max(600, Math.min(1600, Math.round(opts?.height ?? DEFAULT_VNC_HEIGHT)))
  const dispNum = pickFreeDisplayNumber()
  const display = `:${dispNum}`
  const dir = mkdtempSync(join(tmpdir(), 'sa-browser-vnc-'))
  chmodSync(dir, 0o700)

  const rcFile = join(dir, 'openbox-rc.xml')
  writeFileSync(rcFile, OPENBOX_RC_XML, { mode: 0o600 })
  const vncSock = join(dir, 'vnc.sock')
  const env = { ...process.env, DISPLAY: display }

  let xvfb: ChildProcess | undefined
  let openbox: ChildProcess | undefined
  let vnc: ChildProcess | undefined
  let closing: Promise<void> | undefined

  const close = (): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      const targets = [vnc, openbox, xvfb]
      for (const proc of targets) signalProcessGroup(proc, 'SIGTERM')
      await delay(250)
      for (const proc of targets) {
        if (proc && proc.exitCode === null) signalProcessGroup(proc, 'SIGKILL')
      }
      vnc = undefined
      openbox = undefined
      xvfb = undefined
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch { /* ignore */ }
    })()
    return closing
  }

  try {
    xvfb = spawn(
      'Xvfb',
      [display, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp'],
      { detached: true, stdio: 'ignore' },
    )
    xvfb.unref?.()

    const x11Sock = `/tmp/.X11-unix/X${dispNum}`
    const x11Deadline = Date.now() + XVFB_TIMEOUT_MS
    let x11Ready = false
    while (Date.now() < x11Deadline) {
      if (xvfb.exitCode !== null) {
        throw new Error(`Xvfb 启动退出（code=${xvfb.exitCode}）`)
      }
      if (existsSync(x11Sock)) {
        x11Ready = true
        break
      }
      await delay(80)
    }
    if (!x11Ready) throw new Error('Xvfb 虚拟桌面启动超时。')

    openbox = spawn('openbox', ['--config-file', rcFile], {
      env,
      detached: true,
      stdio: 'ignore',
    })
    openbox.unref?.()
    await delay(180)

    vnc = spawn(
      'x11vnc',
      [
        '-display', display,
        '-unixsock', vncSock,
        '-nopw',
        '-forever',
        '-shared',
        '-noxdamage',
        '-wait', '40',
        '-defer', '40',
        '-quiet',
      ],
      { env, detached: true, stdio: 'ignore' },
    )
    vnc.unref?.()

    const vncDeadline = Date.now() + VNC_TIMEOUT_MS
    let vncReady = false
    while (Date.now() < vncDeadline) {
      if (vnc.exitCode !== null) {
        throw new Error(`x11vnc 启动退出（code=${vnc.exitCode}）`)
      }
      if (existsSync(vncSock)) {
        try { chmodSync(vncSock, 0o600) } catch { /* ignore */ }
        if (await probeRfbBanner(vncSock)) {
          vncReady = true
          break
        }
      }
      await delay(120)
    }
    if (!vncReady) throw new Error('x11vnc 服务未在预期时间内就绪。')

    return { display, vncSock, width, height, close }
  } catch (error) {
    await close()
    throw error
  }
}
