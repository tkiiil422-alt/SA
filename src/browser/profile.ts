import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, BrowserType, Page } from 'playwright-core'
import { openRelay, siteURL } from './network.ts'
import { DEFAULT_VNC_HEIGHT, DEFAULT_VNC_WIDTH, hasVncTools, startVncDisplay, type VncDisplay } from './vnc-display.ts'

export type Launch = BrowserType['launchPersistentContext']
export type BrowserWindow = {
  page: Page
  context: BrowserContext
  close: () => Promise<void>
  vncSock?: string
  vncSize?: { width: number; height: number }
}

function executable() {
  if (process.env.SA_BROWSER_EXECUTABLE) return process.env.SA_BROWSER_EXECUTABLE
  const found = (process.platform === 'win32'
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
       join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
       '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  ).find(p => existsSync(p))
  if (found) return found
  const pwExec = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  return pwExec && existsSync(pwExec) ? pwExec : undefined
}

export async function openWindow(
  stateDir: string, sites: Set<string> | (() => Set<string>), human: () => boolean, launch?: Launch, headless = false,
  blockTraffic: () => boolean = () => false, upstreamProxy?: string, useVnc = false,
  openVncDisplay?: () => Promise<VncDisplay>,
  profileDirName = 'browser-personal-v1',
): Promise<BrowserWindow> {
  const currentSites = () => (typeof sites === 'function' ? sites() : sites)
  // Only the application-owned profile. No personal Chrome directory or CDP endpoint.
  const safeDir = /^[a-zA-Z0-9._-]{1,64}$/.test(profileDirName) ? profileDirName : 'browser-personal-v1'
  const profile = join(stateDir, safeDir)
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  const stat = lstatSync(profile)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new Error('专用浏览器目录权限不安全')
  }
  const start: Launch = launch ?? (async (folder, options) => {
    const { chromium } = await import('playwright-core')
    return chromium.launchPersistentContext(folder, options)
  })
  const relay = await openRelay(sites, upstreamProxy ? { upstreamProxy } : undefined)
  let vnc: VncDisplay | undefined
  let context: BrowserContext | undefined
  const closeVnc = async () => {
    if (!vnc) return
    const target = vnc
    vnc = undefined
    await target.close().catch(() => {})
  }
  try {
    if (useVnc && (openVncDisplay || (!launch && hasVncTools()))) {
      vnc = await (openVncDisplay ? openVncDisplay() : startVncDisplay({ width: DEFAULT_VNC_WIDTH, height: DEFAULT_VNC_HEIGHT }))
    }
    const effectiveHeadless = vnc ? false : headless
    const launchArgs = [
      ...(vnc
        ? [
            '--kiosk',
            '--window-position=0,0',
            `--window-size=${vnc.width},${vnc.height}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-dev-shm-usage',
            '--disable-gpu',
          ]
        : []),
      '--disable-quic', '--disable-background-networking', '--disable-sync',
      '--disable-extensions', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ]
    context = await start(profile, {
      executablePath: executable(),
      headless: effectiveHeadless,
      timeout: 12_000,
      chromiumSandbox: true,
      acceptDownloads: false,
      serviceWorkers: 'block',
      ignoreHTTPSErrors: false,
      viewport: vnc ? { width: vnc.width, height: vnc.height } : { width: 1280, height: 800 },
      ...(vnc ? { env: { ...process.env, DISPLAY: vnc.display } } : {}),
      proxy: { server: relay.server, bypass: '<-loopback>' },
      args: launchArgs,
    })
    const ctx = context
    ctx.once('close', () => {
      relay.close()
      void closeVnc()
    })
    const page = ctx.pages()[0] ?? await ctx.newPage()
    for (const other of ctx.pages()) if (other !== page) await other.close()
    const windowObj: BrowserWindow = {
      context: ctx,
      page,
      close: async () => {
        relay.close()
        await ctx.close().catch(() => {})
        await closeVnc()
      },
      ...(vnc ? { vncSock: vnc.vncSock, vncSize: { width: vnc.width, height: vnc.height } } : {}),
    }
    const trackTab = (tab: Page) => {
      if (tab.isClosed()) return
      windowObj.page = tab
      tab.once('close', () => {
        if (windowObj.page !== tab) return
        const alive = ctx.pages().filter(p => !p.isClosed())
        if (alive.length > 0) windowObj.page = alive.at(-1)!
      })
    }
    trackTab(page)
    ctx.on('page', tab => {
      if (ctx.pages().length > 8) {
        void tab.close().catch(() => {})
        return
      }
      trackTab(tab)
    })
    // Context routing disables HTTP caching while cookies and site storage persist across turns.
    // All requests are validated against allowed public origins and SSRF relay checks.
    await ctx.route('**/*', async route => {
      const req = route.request()
      if (blockTraffic() || !siteURL(req.url(), currentSites())) {
        return route.abort('blockedbyclient').catch(() => {})
      }
      return route.fallback().catch(() => {})
    })
    page.setDefaultTimeout(8_000)
    return windowObj
  } catch (error) {
    relay.close()
    await context?.close().catch(() => {})
    await closeVnc()
    throw error
  }
}

// Assistant reads never take screenshots, enumerate storage or return field values.
// Read text from visible non-editable nodes. CAPTCHA detection is intentionally a
// heuristic; the owner can always take over before interacting with the window.
export const protectedScreen = String.raw`(() => {
  const shown = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'
  const sensitive = [
    'input[type=password]', 'input[autocomplete*=password i]', '[autocomplete=one-time-code]',
    '[autocomplete=username]', '[autocomplete^=cc-]', 'input[name*=otp i]', 'input[name*=captcha i]',
    'input[name*=verification i]', 'input[name*=passcode i]', '[id*=captcha i]', '[class*=captcha i]',
    'iframe[src*=challenge i]', 'iframe[src*=captcha i]', 'iframe[title*=verification i]'
  ].join(',')
  const bodyText = (document.body?.innerText || '').slice(0, 16000)
  return !document.body || [...document.querySelectorAll(sensitive)].some(shown) ||
    /(?:验证码|身份验证|两步验证|扫码登录|人机验证|安全验证|短信校验|图形验证|验证您是人类|一次性密码|captcha|verify (?:you are|that you)|verification code|one.time (?:password|code)|two.factor authentication|enter your password|sign in to continue)/i.test(bodyText) ||
    (bodyText.length < 1500 && /请先登录/.test(bodyText))
})()`

const visibleText = String.raw`(() => {
  if (${protectedScreen}) return null
  const exclude = 'script,style,noscript,template,form,textarea,input,select,option,[contenteditable],[role=textbox],[hidden],[aria-hidden=true]'
  const visible = e => e && !e.closest(exclude) && e.getClientRects().length > 0 &&
    getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).opacity !== '0'
  let text = '', n = 0
  const tree = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (text.length < 4000 && n++ < 5000 && tree.nextNode()) {
    const current = tree.currentNode
    const line = current.textContent.trim()
    if (line && visible(current.parentElement)) text += line.slice(0, 600) + '\n'
  }
  const links = []
  for (const a of Array.from(document.links).slice(0, 200)) {
    if (links.length === 24) break
    if (!visible(a) || !a.innerText?.trim()) continue
    if (a.href.length <= 2048) links.push({ label: a.innerText.trim().slice(0, 80), href: a.href, download: a.hasAttribute('download') })
  }
  return { text: text.slice(0, 4000), links }
})()`

export async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('读取页面超时')), 4_000)
    })])
  } finally { clearTimeout(timer) }
}

export async function needsOwner(page: Page): Promise<boolean> {
  return await bounded(page.evaluate<boolean>(protectedScreen)) !== false
}

export type PageData = { text: string; links: { label: string; href: string; download?: boolean }[] }
export function readPage(page: Page): Promise<PageData | null> {
  return bounded(page.evaluate<PageData | null>(visibleText))
}
