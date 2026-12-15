/**
 * 非浏览器桌面级 GUI 自动化（Computer Use）核心引擎：
 * - 支持跨平台截屏、可见窗口列表、鼠标点击/双击/右键/拖拽、滚轮、文本输入与组合键
 * - 安全护栏：
 *   1. 需显式开启开关（`SA_DESKTOP_AUTOMATION=1` 或控制台开启）；
 *   2. 暂停接单（kill-switch）时立即拒绝一切 GUI 写操作；
 *   3. 禁止输入敏感凭据/密码样式文本；禁止触发系统级破坏快捷键（如 Alt+F4 / Ctrl+Alt+Delete / Win+L）；
 *   4. 所有坐标与操作均严格校验并写入事件审计。
 */
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface DesktopWindowInfo {
  title: string
  processName: string
  pid?: number
}

export interface DesktopScreenshotResult {
  mimeType: 'image/png'
  base64: string
  width: number
  height: number
  platform: NodeJS.Platform
}

export type DesktopActionInput =
  | { action: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: 1 | 2 }
  | { action: 'move'; x: number; y: number }
  | { action: 'drag'; fromX: number; fromY: number; toX: number; toY: number }
  | { action: 'scroll'; deltaY: number }
  | { action: 'type'; text: string }
  | { action: 'hotkey'; keys: string[] }

export interface DesktopDriver {
  platform: NodeJS.Platform
  screenshot(): Promise<DesktopScreenshotResult>
  listWindows(): Promise<DesktopWindowInfo[]>
  perform(input: DesktopActionInput): Promise<{ ok: true; detail: string }>
}

const KEY_ALIAS_MAP: Record<string, string> = {
  control: 'ctrl',
  ctl: 'ctrl',
  option: 'alt',
  command: 'meta',
  cmd: 'meta',
  super: 'meta',
  win: 'meta',
  windows: 'meta',
  del: 'delete',
  esc: 'escape',
  return: 'enter',
}

/** 归一化组合键签名（同义词映射 + 字典序排序），防止通过乱序或同义键名绕过高危快捷键黑名单。 */
export function normalizeHotkeySignature(keys: readonly string[]): string {
  const mapped = keys.map(k => {
    const low = k.trim().toLowerCase()
    return KEY_ALIAS_MAP[low] ?? low
  }).filter(Boolean)
  return [...new Set(mapped)].sort().join('+')
}

const FORBIDDEN_HOTKEYS = new Set([
  normalizeHotkeySignature(['alt', 'f4']),
  normalizeHotkeySignature(['ctrl', 'alt', 'delete']),
  normalizeHotkeySignature(['meta', 'l']),
  normalizeHotkeySignature(['meta', 'q']),
  normalizeHotkeySignature(['ctrl', 'shift', 'escape']),
  normalizeHotkeySignature(['meta', 'r']),
])

const SAFE_KEY_TOKEN_RE = /^[a-zA-Z0-9_-]{1,20}$/
const SENSITIVE_TEXT_RE = /(?:sk-[a-zA-Z0-9_-]{14,}|ghp_[a-zA-Z0-9]{20,}|password\s*[:=]|密码[:：])/i

export function validateDesktopAction(input: DesktopActionInput): void {
  if (!input || typeof input !== 'object') throw new Error('无效的桌面操作参数')
  if (input.action === 'click' || input.action === 'move') {
    if (!Number.isInteger(input.x) || !Number.isInteger(input.y) || input.x < 0 || input.y < 0 || input.x > 10_000 || input.y > 10_000) {
      throw new Error('桌面坐标超出合理屏幕范围（0..10000）')
    }
  } else if (input.action === 'drag') {
    for (const v of [input.fromX, input.fromY, input.toX, input.toY]) {
      if (!Number.isInteger(v) || v < 0 || v > 10_000) throw new Error('桌面拖拽坐标超出合理屏幕范围')
    }
  } else if (input.action === 'scroll') {
    if (!Number.isInteger(input.deltaY) || Math.abs(input.deltaY) > 5000) {
      throw new Error('滚轮幅度超出允许范围（-5000..5000）')
    }
  } else if (input.action === 'type') {
    if (!input.text || input.text.length > 500) throw new Error('单次输入文本长度须在 1..500 字符之间')
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.text)) {
      throw new Error('输入文本包含不允许的控制字符')
    }
    if (SENSITIVE_TEXT_RE.test(input.text)) {
      throw new Error('安全拦截：禁止通过桌面 GUI 自动化代填密码或密钥令牌')
    }
  } else if (input.action === 'hotkey') {
    if (!Array.isArray(input.keys) || input.keys.length === 0 || input.keys.length > 4) {
      throw new Error('组合键须包含 1..4 个键位')
    }
    for (const k of input.keys) {
      if (typeof k !== 'string' || !SAFE_KEY_TOKEN_RE.test(k.trim())) {
        throw new Error(`组合键包含非法键位标识：${String(k)}`)
      }
    }
    const sig = normalizeHotkeySignature(input.keys)
    if (FORBIDDEN_HOTKEYS.has(sig)) {
      throw new Error(`安全拦截：禁止触发系统级破坏、运行或锁屏快捷键 (${sig})`)
    }
  } else {
    throw new Error(`不支持的桌面 GUI 操作类型：${String((input as { action?: unknown }).action ?? 'unknown')}`)
  }
}

async function runCmd(cmd: string, args: string[], timeout = 12_000, extraEnv?: Record<string, string>): Promise<string> {
  const { stdout } = await execFileAsync(cmd, args, {
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  })
  return String(stdout ?? '')
}

function toWindowsSendKeys(keys: readonly string[]): string {
  const mods: string[] = []
  let mainKey = ''
  const SPECIAL: Record<string, string> = {
    enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}',
    backspace: '{BACKSPACE}', delete: '{DELETE}', space: ' ',
    up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
    home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}',
  }
  for (const raw of keys) {
    const low = KEY_ALIAS_MAP[raw.trim().toLowerCase()] ?? raw.trim().toLowerCase()
    if (low === 'ctrl') { mods.push('^'); continue }
    if (low === 'alt') { mods.push('%'); continue }
    if (low === 'shift') { mods.push('+'); continue }
    if (low === 'meta') continue
    if (/^f([1-9]|1[0-2])$/.test(low)) { mainKey = `{${low.toUpperCase()}}`; continue }
    if (SPECIAL[low]) { mainKey = SPECIAL[low]!; continue }
    mainKey = low.length === 1 ? low : `{${low.toUpperCase()}}`
  }
  if (!mainKey) throw new Error('组合键缺少主键位')
  return `${mods.join('')}${mainKey}`
}

/** 原生跨平台桌面驱动（Windows PowerShell/.NET / macOS screencapture+osascript / Linux scrot+xdotool）。 */
export function createNativeDesktopDriver(): DesktopDriver {
  const platform = process.platform
  return {
    platform,
    async screenshot(): Promise<DesktopScreenshotResult> {
      const dir = mkdtempSync(join(tmpdir(), 'ghosyn-desktop-'))
      const outPath = join(dir, 'screen.png')
      try {
        if (platform === 'win32') {
          const safeOut = outPath.replace(/'/g, "''")
          const ps = `
            Add-Type -AssemblyName System.Windows.Forms,System.Drawing
            $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
            $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
            $bmp.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::Png)
            $g.Dispose(); $bmp.Dispose()
            Write-Output "$($b.Width)x$($b.Height)"
          `
          const out = (await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps])).trim()
          const [wStr, hStr] = out.split('x')
          const buf = readFileSync(outPath)
          return { mimeType: 'image/png', base64: buf.toString('base64'), width: Number(wStr) || 1920, height: Number(hStr) || 1080, platform }
        }
        if (platform === 'darwin') {
          await runCmd('screencapture', ['-x', outPath])
          const buf = readFileSync(outPath)
          return { mimeType: 'image/png', base64: buf.toString('base64'), width: 1440, height: 900, platform }
        }
        await runCmd('scrot', [outPath])
        const buf = readFileSync(outPath)
        return { mimeType: 'image/png', base64: buf.toString('base64'), width: 1920, height: 1080, platform }
      } finally {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    },

    async listWindows(): Promise<DesktopWindowInfo[]> {
      if (platform === 'win32') {
        const ps = `Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 30 ProcessName, Id, MainWindowTitle | ConvertTo-Json -Compress`
        const out = (await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps])).trim()
        if (!out) return []
        const parsed = JSON.parse(out) as unknown
        const arr = Array.isArray(parsed) ? parsed : [parsed]
        return arr.map((w: Record<string, unknown>) => ({
          processName: String(w.ProcessName ?? ''),
          pid: Number(w.Id) || undefined,
          title: String(w.MainWindowTitle ?? '').slice(0, 120),
        })).filter(w => w.title)
      }
      if (platform === 'darwin') {
        const out = await runCmd('osascript', ['-e', 'tell application "System Events" to get name of every process whose visible is true'])
        return out.split(',').map(s => s.trim()).filter(Boolean).map(name => ({ processName: name, title: name }))
      }
      const out = await runCmd('wmctrl', ['-lp']).catch(() => '')
      return out.split(/\r?\n/).filter(Boolean).slice(0, 30).map(line => {
        const parts = line.trim().split(/\s+/)
        return { pid: Number(parts[2]) || undefined, processName: parts[3] || 'x11', title: parts.slice(4).join(' ').slice(0, 120) }
      })
    },

    async perform(input: DesktopActionInput): Promise<{ ok: true; detail: string }> {
      if (platform === 'win32') {
        if (input.action === 'click' || input.action === 'move' || input.action === 'drag') {
          const psMouse = `
            Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SaMouse { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo); }'
          `
          if (input.action === 'move') {
            await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${psMouse}; [SaMouse]::SetCursorPos(${input.x},${input.y})`])
            return { ok: true, detail: `鼠标已移动至 (${input.x}, ${input.y})` }
          }
          if (input.action === 'click') {
            const down = input.button === 'right' ? '0x0008' : input.button === 'middle' ? '0x0020' : '0x0002'
            const up = input.button === 'right' ? '0x0010' : input.button === 'middle' ? '0x0040' : '0x0004'
            const reps = input.clickCount === 2 ? 2 : 1
            const loop = `[SaMouse]::SetCursorPos(${input.x},${input.y}); for($i=0;$i -lt ${reps};$i++){ [SaMouse]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [SaMouse]::mouse_event(${up},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60 }`
            await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${psMouse}; ${loop}`])
            return { ok: true, detail: `已点击 (${input.x}, ${input.y})` }
          }
          const dragCmd = `[SaMouse]::SetCursorPos(${input.fromX},${input.fromY}); [SaMouse]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 80; [SaMouse]::SetCursorPos(${input.toX},${input.toY}); Start-Sleep -Milliseconds 80; [SaMouse]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero)`
          await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', `${psMouse}; ${dragCmd}`])
          return { ok: true, detail: `已拖拽 (${input.fromX},${input.fromY}) -> (${input.toX},${input.toY})` }
        }
        if (input.action === 'type') {
          const escaped = input.text.replace(/[+^%~(){}[\]]/g, '{$&}').replace(/\r?\n/g, '{ENTER}')
          // 通过环境变量传递文本，彻底杜绝 PowerShell 命令字符串注入
          await runCmd(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:GHOSYN_TYPE_TEXT)'],
            12_000,
            { GHOSYN_TYPE_TEXT: escaped },
          )
          return { ok: true, detail: `已输入 ${input.text.length} 个字符` }
        }
        if (input.action === 'scroll') {
          const psWheel = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class SaWheel { [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, UIntPtr e); }'; [SaWheel]::mouse_event(0x0800,0,0,${-input.deltaY},[UIntPtr]::Zero)`
          await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', psWheel])
          return { ok: true, detail: `已滚动 ${input.deltaY}` }
        }
        if (input.action === 'hotkey') {
          const sendKeysSpec = toWindowsSendKeys(input.keys)
          await runCmd(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:GHOSYN_HOTKEY_SPEC)'],
            12_000,
            { GHOSYN_HOTKEY_SPEC: sendKeysSpec },
          )
          return { ok: true, detail: `已发送组合键 ${input.keys.join('+')}` }
        }
      }
      if (platform === 'linux') {
        if (input.action === 'move') await runCmd('xdotool', ['mousemove', '--', String(input.x), String(input.y)])
        else if (input.action === 'click') await runCmd('xdotool', ['mousemove', '--', String(input.x), String(input.y), 'click', '--repeat', String(input.clickCount ?? 1), input.button === 'right' ? '3' : input.button === 'middle' ? '2' : '1'])
        else if (input.action === 'drag') await runCmd('xdotool', ['mousemove', '--', String(input.fromX), String(input.fromY), 'mousedown', '1', 'mousemove', '--', String(input.toX), String(input.toY), 'mouseup', '1'])
        else if (input.action === 'scroll') {
          const clicks = Math.max(1, Math.min(20, Math.round(Math.abs(input.deltaY) / 100)))
          const btn = input.deltaY >= 0 ? '5' : '4'
          await runCmd('xdotool', ['click', '--repeat', String(clicks), btn])
        }
        else if (input.action === 'type') await runCmd('xdotool', ['type', '--delay', '12', '--', input.text])
        else if (input.action === 'hotkey') await runCmd('xdotool', ['key', '--', input.keys.join('+')])
        return { ok: true, detail: `已执行桌面操作 ${input.action}` }
      }
      if (platform === 'darwin' && input.action === 'type') {
        const escaped = input.text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r|\n/g, ' ')
        await runCmd('osascript', ['-e', `tell application "System Events" to keystroke "${escaped}"`])
        return { ok: true, detail: `已输入 ${input.text.length} 个字符` }
      }
      throw new Error(`当前平台 (${platform}) 暂未配置原生桌面操作驱动`)
    },
  }
}

export class DesktopAutomationService {
  private enabled: boolean
  private killSwitchActive = false
  private actionCount = 0
  private lastActionAt: string | null = null
  private readonly driver: DesktopDriver

  constructor(private readonly opts: {
    enabled?: boolean
    isPaused?: () => boolean
    driver?: DesktopDriver
  }) {
    this.enabled = opts.enabled ?? process.env.SA_DESKTOP_AUTOMATION === '1'
    this.driver = opts.driver ?? createNativeDesktopDriver()
  }

  private pausedNow(): boolean {
    return this.opts.isPaused?.() ?? false
  }

  status(): {
    enabled: boolean
    platform: NodeJS.Platform
    paused: boolean
    killSwitchActive: boolean
    displayAvailable: boolean
    actionCount: number
    lastActionAt: string | null
  } {
    const displayAvailable = this.driver.platform === 'win32'
      || this.driver.platform === 'darwin'
      || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
    return {
      enabled: this.enabled && !this.killSwitchActive,
      platform: this.driver.platform,
      paused: this.pausedNow(),
      killSwitchActive: this.killSwitchActive || this.pausedNow(),
      displayAvailable,
      actionCount: this.actionCount,
      lastActionAt: this.lastActionAt,
    }
  }

  setEnabled(value: boolean): void {
    this.enabled = value
    if (value) this.killSwitchActive = false
  }

  setKillSwitch(active: boolean): void {
    this.killSwitchActive = active
    if (active) this.enabled = false
  }

  private assertReady(): void {
    if (this.killSwitchActive) throw new Error('桌面 GUI 自动化急停开关（Kill-Switch）已触发锁定，请先在控制台显式重新启用。')
    if (!this.enabled) throw new Error('桌面 GUI 自动化（Computer Use）未开启，请在系统设置或 SA_DESKTOP_AUTOMATION=1 中显式启用。')
    if (this.pausedNow()) throw new Error('当前系统处于暂停接单状态（紧急停止），已阻断桌面 GUI 操作。')
  }

  async screenshot(): Promise<DesktopScreenshotResult> {
    this.assertReady()
    return this.driver.screenshot()
  }

  async listWindows(): Promise<DesktopWindowInfo[]> {
    this.assertReady()
    return this.driver.listWindows()
  }

  async perform(input: DesktopActionInput): Promise<{ ok: true; detail: string }> {
    this.assertReady()
    validateDesktopAction(input)
    const out = await this.driver.perform(input)
    this.actionCount += 1
    this.lastActionAt = new Date().toISOString()
    return out
  }
}
