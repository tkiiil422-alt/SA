import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chromium, type Page } from 'playwright-core'
import { describe, expect, it, vi } from 'vitest'
import { HumanView } from '../src/browser/remote.ts'

const origin = 'https://remote.example.invalid'
const run = { sessionId: 'test-session', runId: randomUUID() }
const start = { ...run, action: 'start' }
const binding = 'local-owner'
const human = () => true
function fake() {
  const meta = { width: 1024, height: 768, canType: true, x: 0, y: 0, documentId: 1, focus: 'text' }
  const mouse = { click: vi.fn(), wheel: vi.fn() }
  const keyboard = { insertText: vi.fn(), press: vi.fn() }
  const screenshot = vi.fn<() => Promise<Buffer>>(async () => Buffer.from('fake-jpg'))
  const page = { isClosed: () => false, url: () => origin + '/private?test=hidden', evaluate: async () => meta, screenshot, mouse, keyboard } as unknown as Page
  const view = new HumanView()
  const execute = (raw: unknown) => view.execute(raw, page, human, binding)
  return { page, meta, mouse, keyboard, screenshot, view, execute }
}
async function open(page: Page, view: HumanView) {
  const result = await view.execute(start, page, human, binding)
  if (!('frameId' in result) || !result.token) throw new Error('no frame')
  return { ...run, token: result.token, frameId: result.frameId }
}

describe('限制为本人接管的已授权网页', () => {
  it('未接管、跨运行、跨登录、过期与撤回都不能读取画面或发送输入', async () => {
    const h = fake()
    await expect(h.view.execute(start, h.page, () => false, binding)).rejects.toThrow()
    expect(h.screenshot).not.toHaveBeenCalled()
    const first = await open(h.page, h.view)
    const tap = { ...first, action: 'tap', x: 7, y: 9 }
    await expect(h.execute({ ...tap, runId: randomUUID() })).rejects.toThrow()
    await expect(h.execute({ ...tap, sessionId: 'other' })).rejects.toThrow()
    await expect(h.view.execute(tap, h.page, human, 'other-login')).rejects.toThrow()
    await expect(h.execute({ ...tap, token: randomUUID() })).rejects.toThrow()
    await expect(h.execute({ ...tap, x: -1 })).rejects.toThrow()
    await expect(h.execute({ ...tap, key: 'Control' })).rejects.toThrow()
    await expect(h.execute({ ...first, action: 'type', text: 'x\ny' })).rejects.toThrow()
    expect(h.screenshot).toHaveBeenCalledTimes(1)
    h.view.reset()
    await expect(h.execute(tap)).rejects.toThrow()
    expect(h.mouse.click).not.toHaveBeenCalled()
    vi.useFakeTimers()
    try {
      const second = await open(h.page, h.view)
      vi.advanceTimersByTime(20001)
      expect(h.view.active).toBe(false)
      await expect(h.execute({ ...second, action: 'tap', x: 1, y: 1 })).rejects.toThrow()
    } finally { vi.useRealTimers() }
  })

  it('同帧不能重复输入，页面布局变化必须由用户重新查看；不返回敏感地址或原文', async () => {
    const h = fake()
    const id = await open(h.page, h.view)
    const tap = { ...id, action: 'tap', x: 14, y: 15 }
    const next = await h.execute(tap)
    expect(h.mouse.click).toHaveBeenCalledWith(14, 15)
    expect(JSON.stringify(next)).not.toContain('hidden')
    await expect(h.execute(tap)).resolves.toMatchObject({ stale: true })
    expect(h.mouse.click).toHaveBeenCalledTimes(1)
    const fresh = await open(h.page, h.view)
    h.meta.x = 50
    await expect(h.execute({ ...tap, ...fresh })).resolves.toMatchObject({ stale: true })
    expect(h.mouse.click).toHaveBeenCalledTimes(1)
    const latest = await open(h.page, h.view)
    await expect(h.execute({ ...latest, action: 'tap', x: 1024, y: 15 })).rejects.toThrow()
    expect(h.view.active).toBe(false)
  })

  it('没有焦点不写入；截屏进行中不排队且撤回后清除结果', async () => {
    const h = fake()
    h.meta.canType = false
    const first = await open(h.page, h.view)
    await expect(h.execute({ ...first, action: 'type', text: 'private' })).rejects.toThrow()
    expect(h.keyboard.insertText).not.toHaveBeenCalled()
    const id = await open(h.page, h.view)
    const image = Promise.withResolvers<Buffer>()
    h.screenshot.mockImplementationOnce(() => image.promise)
    const flight = h.execute({ ...id, action: 'tap', x: 5, y: 8 })
    await Promise.resolve()
    expect(h.view.busy).toBe(true)
    await expect(h.execute({ ...id, action: 'tap', x: 7, y: 8 })).rejects.toThrow()
    h.view.reset()
    image.resolve(Buffer.from('fake-jpg'))
    await expect(flight).rejects.toThrow()
    expect(h.view.busy).toBe(false)
    expect(h.mouse.click).not.toHaveBeenCalled()
  })

  it('主动退出销毁会话，浏览器驱动错误不会回传输入正文', async () => {
    const h = fake()
    const { token } = await open(h.page, h.view)
    await expect(h.execute({ ...run, token, action: 'end' })).resolves.toEqual({ ended: true })
    await expect(h.execute({ ...run, token, action: 'frame' })).rejects.toThrow()
    const id = await open(h.page, h.view)
    h.keyboard.insertText.mockRejectedValueOnce(new Error('private test data'))
    await expect(h.execute({ ...id, action: 'type', text: 'private test data' })).rejects.toThrow(/^远程操作未确认/)
    expect(h.view.active).toBe(false)
  })
})

// Explicit opt-in; all navigation is fulfilled in-memory on a reserved test origin.
it.runIf(process.env.SA_BROWSER_FIXTURE === '1')('真实 Chrome: 手动点按、普通输入、退格、滚动和拒绝过期帧', async () => {
  const executablePath = [process.env.SA_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(p => p && existsSync(p))
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true })
  const view = new HumanView()
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 })
    await page.route('**/*', route => route.request().url() === origin + '/' ? route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<body style="height:1800px"><input style="position:absolute;left:20px;top:20px;width:200px;height:45px"><p id="status">测试</p></body>',
    }) : route.abort())
    await page.goto(origin)
    const id = await open(page, view)
    const send = async (args: object) => {
      const result = await view.execute({ ...id, ...args }, page, human, binding)
      if (!('frameId' in result)) throw new Error('no frame')
      id.frameId = result.frameId
      return result
    }
    const clicked = await send({ action: 'tap', x: 100, y: 42 })
    expect(clicked).toMatchObject({ width: 800, height: 600, canType: true, stale: false })
    expect(clicked.image.startsWith('/9j/')).toBe(true)
    expect((await send({ action: 'type', text: '本地样例' })).stale).toBe(false)
    expect(await page.locator('input').inputValue()).toBe('本地样例')
    expect((await send({ action: 'key', key: 'Backspace' })).stale).toBe(false)
    expect(await page.locator('input').inputValue()).toBe('本地样')
    await page.evaluate('document.querySelector("#status").style.background = "red"')
    expect((await send({ action: 'tap', x: 300, y: 80 })).stale).toBe(true)
    await send({ action: 'scroll', deltaY: 350 })
    await page.waitForFunction('scrollY > 0', undefined, { timeout: 2000 })
  } finally {
    view.reset()
    await browser.close()
  }
}, 20000)
