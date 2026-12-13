import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, BrowserType, Page } from 'playwright-core'
import { openRelay, siteURL } from './network.ts'

export type Launch = BrowserType['launchPersistentContext']
export type BrowserWindow = {
  page: Page
  context: BrowserContext
  close: () => Promise<void>
}

function executable() {
  if (process.env.SA_BROWSER_EXECUTABLE) return process.env.SA_BROWSER_EXECUTABLE
  return (process.platform === 'win32'
    ? [join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
       join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  ).find(p => existsSync(p))
}

export async function openWindow(
  stateDir: string, sites: Set<string>, human: () => boolean, launch?: Launch, headless = false,
  blockTraffic: () => boolean = () => false,
): Promise<BrowserWindow> {
  // Only the application-owned profile. No personal Chrome directory or CDP endpoint.
  const profile = join(stateDir, 'browser-personal-v1')
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  const stat = lstatSync(profile)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new Error('专用浏览器目录权限不安全')
  }
  const start: Launch = launch ?? (async (folder, options) => {
    const { chromium } = await import('playwright-core')
    return chromium.launchPersistentContext(folder, options)
  })
  const relay = await openRelay(sites)
  let context: BrowserContext | undefined
  try {
    context = await start(profile, {
      executablePath: executable(), headless, timeout: 12_000,
      chromiumSandbox: true, acceptDownloads: false, serviceWorkers: 'block',
      ignoreHTTPSErrors: false, viewport: null,
      proxy: { server: relay.server, bypass: '<-loopback>' },
      args: ['--disable-quic', '--disable-background-networking', '--disable-sync',
        '--disable-extensions', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    })
    context.once('close', relay.close)
    const page = context.pages()[0] ?? await context.newPage()
    for (const other of context.pages()) if (other !== page) await other.close()
    context.on('page', tab => { if (tab !== page) void tab.close().catch(() => {}) })
    // Context routing disables HTTP caching. Cookies and site storage still persist.
    // While the owner controls the window, forms can submit only to configured sites.
    await context.route('**/*', async route => {
      const req = route.request()
      if (blockTraffic() || !siteURL(req.url(), sites) || (!human() && !['GET', 'HEAD'].includes(req.method()))) {
        return route.abort('blockedbyclient').catch(() => {})
      }
      return route.fallback().catch(() => {})
    })
    await context.routeWebSocket('**/*', async socket => { await socket.close().catch(() => {}) })
    page.setDefaultTimeout(5_000)
    const ctx = context
    return { context, page, close: async () => { relay.close(); await ctx.close().catch(() => {}) } }
  } catch (error) {
    relay.close()
    await context?.close().catch(() => {})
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
  return !document.body || [...document.querySelectorAll(sensitive)].some(shown) ||
    /(?:验证码|身份验证|两步验证|扫码登录|人机验证|安全验证|请先登录|短信校验|图形验证|验证您是人类|一次性密码|captcha|verify (?:you are|that you)|verification code|one.time (?:password|code)|two.factor authentication|enter your password|sign in to continue)/i.test(document.body.innerText.slice(0, 16000))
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
