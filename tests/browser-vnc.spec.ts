import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createConnection, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAdminApi } from '../src/admin/api.ts'
import { AdminAuth } from '../src/admin/auth.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { PreviewStore } from '../src/admin/preview.ts'
import { createBrowserPlugin } from '../src/browser/plugin.ts'
import { acceptVncWebSocket } from '../src/browser/vnc-ws.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { PluginRegistry } from '../src/plugins/registry.ts'
import { createConsoleServer } from '../src/runtime/console-server.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function sendClientWsFrame(socket: Socket, opcode: number, payload: Buffer): void {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | len
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  const mask = randomBytes(4)
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!
  socket.write(Buffer.concat([header, mask, masked]))
}

async function openRawWs(port: number, path: string, headers: Record<string, string>) {
  const wsKey = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1')
    .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64')
  const sock = createConnection(port, '127.0.0.1')
  let raw = Buffer.alloc(0)
  const waitClose = new Promise<void>(resolve => { sock.once('close', () => resolve()) })

  const statusAndHeaders = await new Promise<{ status: number; headText: string }>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk])
      const idx = raw.indexOf('\r\n\r\n')
      if (idx === -1) return
      sock.off('data', onData)
      const headText = raw.subarray(0, idx).toString('latin1')
      raw = raw.subarray(idx + 4)
      const m = /^HTTP\/1\.1\s+(\d+)/.exec(headText)
      resolve({ status: m ? Number(m[1]) : 0, headText })
    }
    sock.on('data', onData)
    sock.once('error', reject)
    sock.once('connect', () => {
      const reqLines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${headers.host ?? `127.0.0.1:${port}`}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers)
          .filter(([k]) => k.toLowerCase() !== 'host')
          .map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      sock.write(reqLines.join('\r\n'))
    })
  })

  if (statusAndHeaders.status !== 101) {
    sock.destroy()
    return { ...statusAndHeaders, expectedAccept, sock, frames: [] as { opcode: number; payload: Buffer }[], nextFrame: async () => null, waitClose }
  }

  let buf: Buffer = Buffer.from(raw)
  const queue: Array<{ opcode: number; payload: Buffer }> = []
  const waiters: Array<() => void> = []
  const parseLoop = () => {
    while (buf.length >= 2) {
      const b0 = buf[0]!
      const b1 = buf[1]!
      const opcode = b0 & 0x0f
      const lenCode = b1 & 0x7f
      let offset = 2
      let len = lenCode
      if (lenCode === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (lenCode === 127) {
        if (buf.length < 10) return
        len = Number(buf.readBigUInt64BE(2))
        offset = 10
      }
      if (buf.length < offset + len) return
      const payload = Buffer.from(buf.subarray(offset, offset + len))
      buf = Buffer.from(buf.subarray(offset + len))
      queue.push({ opcode, payload })
      while (waiters.length) waiters.shift()!()
    }
  }
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    parseLoop()
  })
  parseLoop()

  const nextFrame = async (timeoutMs = 3000): Promise<{ opcode: number; payload: Buffer } | null> => {
    const deadline = Date.now() + timeoutMs
    while (queue.length === 0) {
      if (sock.destroyed) return null
      const left = deadline - Date.now()
      if (left <= 0) return null
      await Promise.race([
        new Promise<void>(r => waiters.push(r)),
        waitClose,
        new Promise<void>(r => setTimeout(r, left)),
      ])
    }
    return queue.shift() ?? null
  }

  return { ...statusAndHeaders, expectedAccept, sock, nextFrame, waitClose }
}

describe('VNC 实时桌面与 WebSocket-RFB 桥接', () => {
  it('acceptVncWebSocket 支持 binary 子协议、掩码解包、>64KB 分片透传、ping/pong 与断开清理', async () => {
    const vncReceived: Buffer[] = []
    let vncPeer!: Socket
    const mockVnc = createNetServer(sock => {
      vncPeer = sock
      sock.write(Buffer.from('RFB 003.008\n', 'latin1'))
      sock.on('data', chunk => { vncReceived.push(Buffer.from(chunk)) })
    })
    await new Promise<void>(resolve => mockVnc.listen(0, '127.0.0.1', resolve))
    const vncPort = (mockVnc.address() as { port: number }).port

    let activityCount = 0
    let closeCount = 0
    let activeBridge: ReturnType<typeof acceptVncWebSocket> | undefined
    const httpSrv = createHttpServer()
    httpSrv.on('upgrade', (req, socket, head) => {
      activeBridge = acceptVncWebSocket(req, socket, head, `tcp:127.0.0.1:${vncPort}`, {
        onActivity: () => { activityCount += 1 },
        onClose: () => { closeCount += 1 },
      })
    })
    await new Promise<void>(resolve => httpSrv.listen(0, '127.0.0.1', resolve))
    const httpPort = (httpSrv.address() as { port: number }).port
    cleanups.push(async () => {
      activeBridge?.close()
      await new Promise<void>(r => httpSrv.close(() => r()))
      await new Promise<void>(r => mockVnc.close(() => r()))
    })

    const ws = await openRawWs(httpPort, '/ws', {
      'Sec-WebSocket-Protocol': 'binary',
    })
    expect(ws.status).toBe(101)
    expect(ws.headText).toContain(`Sec-WebSocket-Accept: ${ws.expectedAccept}`)
    expect(ws.headText.toLowerCase()).toContain('sec-websocket-protocol: binary')

    const banner = await ws.nextFrame()
    expect(banner?.opcode).toBe(0x2)
    expect(banner?.payload.toString('latin1')).toBe('RFB 003.008\n')

    // 客户端发 70KB 大二进制帧验证 64KB+16bit 扩展长度解包与 VNC 转发
    const clientBig = Buffer.alloc(70_000, 0x5a)
    sendClientWsFrame(ws.sock, 0x2, clientBig)
    await vi.waitFor(() => {
      expect(Buffer.concat(vncReceived).length).toBe(70_000)
    })
    expect(Buffer.concat(vncReceived).equals(clientBig)).toBe(true)

    // Mock VNC 回传 130KB 数据，验证服务端 <=64KB 分片回传
    const serverBig = randomBytes(130_000)
    vncPeer.write(serverBig)
    const receivedChunks: Buffer[] = []
    let total = 0
    while (total < 130_000) {
      const f = await ws.nextFrame()
      expect(f?.opcode).toBe(0x2)
      expect(f!.payload.length).toBeLessThanOrEqual(65_536)
      receivedChunks.push(f!.payload)
      total += f!.payload.length
    }
    expect(Buffer.concat(receivedChunks).equals(serverBig)).toBe(true)

    // 验证 ping -> pong
    sendClientWsFrame(ws.sock, 0x9, Buffer.from('hb'))
    const pong = await ws.nextFrame()
    expect(pong?.opcode).toBe(0xA)
    expect(pong?.payload.toString('utf8')).toBe('hb')

    expect(activityCount).toBeGreaterThan(0)
    activeBridge?.close(1000)
    await ws.waitClose
    expect(closeCount).toBe(1)
  })

  it('四重校验 + /api/browser/vnc 辅助操作 + 交还/关闭即时断开活跃 VNC 流', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-vnc-e2e-'))
    const db = new DatabaseSync(':memory:')
    const mockVnc = createNetServer(sock => {
      sock.write(Buffer.from('RFB 003.008\n', 'latin1'))
    })
    await new Promise<void>(resolve => mockVnc.listen(0, '127.0.0.1', resolve))
    const vncPort = (mockVnc.address() as { port: number }).port

    const typedTexts: string[] = []
    const vncCloseSpy = vi.fn(async () => {})
    let pageUrl = 'https://vnc.example.invalid/home'
    const makePage = (urlVal: string, labelTitle: string) => ({
      isClosed: () => false,
      url: () => urlVal,
      title: async () => labelTitle,
      goto: vi.fn(async (nextUrl: string) => { pageUrl = nextUrl }),
      goBack: vi.fn(async () => {}),
      goForward: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      bringToFront: vi.fn(async () => {}),
      once: () => {},
      setDefaultTimeout: () => {},
      evaluate: async () => false,
      keyboard: { insertText: vi.fn(async (t: string) => { typedTexts.push(t) }), press: vi.fn(async () => {}) },
      mouse: { click: vi.fn(async () => {}), wheel: vi.fn(async () => {}) },
      screenshot: async () => Buffer.from('jpg'),
      context: () => fakeCtx,
    }) as unknown as Page & { _closed?: boolean }

    const pages: Page[] = []
    const fakeCtx = {
      pages: () => pages,
      newPage: async () => pages[0]!,
      route: async () => {},
      on: () => {},
      once: () => {},
      close: async () => {},
    }
    const page1 = makePage(pageUrl, '主标签')
    const page2 = {
      ...makePage('https://vnc.example.invalid/sub', '子标签'),
      bringToFront: vi.fn(async () => {}),
      close: vi.fn(async function (this: { _closed?: boolean }) {
        this._closed = true
        const idx = pages.indexOf(page2)
        if (idx >= 0) pages.splice(idx, 1)
      }),
    } as unknown as Page
    page1.url = () => pageUrl
    pages.push(page1)

    const store = new (await import('../src/director/store.ts')).DirectorStore(db)
    const session = store.getOrCreateSession('web', 'console')
    const opts = defaultOptions({})
    const optionsStore = new OptionsStore(join(dir, 'options.json'), opts)
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const auth = new AdminAuth({ stateDir: dir, env: { SA_ADMIN_PASSWORD: 'test-vnc-password' } })
    auth.init()
    const loginA = auth.login('127.0.0.1', 'test-vnc-password')
    const loginB = auth.login('127.0.0.1', 'test-vnc-password')
    if (!loginA.ok || !loginB.ok) throw new Error('login failed')

    const plugins = new PluginRegistry().register(createBrowserPlugin({
      stateDir: dir,
      origins: 'https://vnc.example.invalid',
      remoteEnabled: true,
      vncEnabled: true,
      headless: true,
      paused: () => false,
      redact: s => s,
      session: id => store.getSession(id),
      launch: async () => fakeCtx as unknown as Parameters<typeof createBrowserPlugin>[0]['launch'] extends ((...a: any[]) => infer R) | undefined ? Awaited<R> : never,
      openVncDisplay: async () => ({
        display: ':188',
        vncSock: `tcp:127.0.0.1:${vncPort}`,
        width: 1280,
        height: 800,
        close: vncCloseSpy,
      }),
    }))

    const host = {
      overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [], host: { diskFreeGb: 100 }, upstream: { ok: true } }),
      info: () => ({ stateDir: dir, uptimeSec: 1 }),
      listTickets: () => ({ items: [], total: 0 }),
    } as unknown as AdminHost
    const api = createAdminApi({ host, auth, options: optionsStore, ledger, events, plugins })
    const server = createConsoleServer({
      api,
      auth,
      plugins,
      previews: new PreviewStore({ db, options: () => optionsStore.get().preview, isRunning: () => false }),
      optionsStore,
      workspaceRoot: dir,
      feishu: { handleHttp: async () => {} } as never,
      wechat: { handleHttp: async () => {} } as never,
      port: 0,
    })

    cleanups.push(async () => {
      await plugins.get('personal-browser')?.stop?.()
      await server.close()
      db.close()
      await new Promise<void>(r => mockVnc.close(() => r()))
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    })

    const { port } = await server.listen()
    const base = `http://127.0.0.1:${port}`
    const hdrA = { cookie: `sa_session=${loginA.token}`, origin: base, 'x-sa-request': '1', 'content-type': 'application/json' }
    const postApi = async (path: string, body: object, headers = hdrA) => {
      const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) })
      return { status: r.status, data: await r.json() as Record<string, any> }
    }

    // 1. 打开并接管，状态返回 vncEnabled: true
    const opened = await postApi('/api/browser/control', { sessionId: session.id, action: 'open', url: 'https://vnc.example.invalid/home' })
    expect(opened.status).toBe(200)
    expect(opened.data.vncEnabled).toBe(true)
    const runId = String(opened.data.runId)

    const taken = await postApi('/api/browser/control', { sessionId: session.id, runId, action: 'takeover', force: true })
    expect(taken.status).toBe(200)
    expect(taken.data.state).toBe('human')
    expect(taken.data.vncEnabled).toBe(true)

    // 模拟用户在网页点击打开了第二个标签页
    pages.push(page2)

    // 2. 签发一次性 ticket 并验证四重拒绝逻辑（无 Cookie / 跨 Origin / 跨 Cookie / 重放）
    const t1 = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'ticket' })
    expect(t1.status).toBe(200)
    expect(String(t1.data.wsPath)).toContain('/api/browser/vnc/ws?ticket=')
    expect(t1.data.width).toBe(1280)
    expect(t1.data.tabs).toHaveLength(2)

    const wsNoCookie = await openRawWs(port, String(t1.data.wsPath), { Origin: base })
    expect(wsNoCookie.status).toBe(401)

    const wsBadOrigin = await openRawWs(port, String(t1.data.wsPath), { Origin: 'https://evil.invalid', Cookie: hdrA.cookie })
    expect(wsBadOrigin.status).toBe(403)

    const wsWrongCookie = await openRawWs(port, String(t1.data.wsPath), { Origin: base, Cookie: `sa_session=${loginB.token}` })
    expect(wsWrongCookie.status).toBe(403)

    // Ticket 已被跨 Cookie 尝试消费并作废，Cookie A 再试必须也 403
    const wsSpent = await openRawWs(port, String(t1.data.wsPath), { Origin: base, Cookie: hdrA.cookie })
    expect(wsSpent.status).toBe(403)

    // 3. 重新签发并成功建连 + 接收 RFB banner + 重放第二次被拒 403
    const t2 = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'ticket' })
    const wsLive = await openRawWs(port, String(t2.data.wsPath), {
      Origin: base,
      Cookie: hdrA.cookie,
      'Sec-WebSocket-Protocol': 'binary',
    })
    expect(wsLive.status).toBe(101)
    const rfbBanner = await wsLive.nextFrame()
    expect(rfbBanner?.payload.toString('latin1')).toBe('RFB 003.008\n')

    const wsReplay = await openRawWs(port, String(t2.data.wsPath), { Origin: base, Cookie: hdrA.cookie })
    expect(wsReplay.status).toBe(403)

    // 4. POST /api/browser/vnc 辅助操控：中文插入、导航、切标签、关标签
    const typed = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'type', text: '你好世界' })
    expect(typed.status).toBe(200)
    expect(typedTexts).toEqual(['你好世界'])

    const navRes = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'navigate', command: 'goto', url: 'https://vnc.example.invalid/search?q=ok' })
    expect(navRes.status).toBe(200)
    expect(navRes.data.pathname).toBe('/search')

    const switched = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'switch_tab', index: 1 })
    expect(switched.status).toBe(200)
    expect(switched.data.title).toBe('子标签')

    const closedTab = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'close_tab', index: 1 })
    expect(closedTab.status).toBe(200)
    expect(closedTab.data.tabs).toHaveLength(1)

    // 4.5 移动端 VNC 辅助动作：滚屏（scroll）与快捷按键（key）及非法参数拒绝 400
    const scrolled = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'scroll', deltaY: 350 })
    expect(scrolled.status).toBe(200)
    expect(page1.mouse.wheel).toHaveBeenCalledWith(0, 350)

    const keyed = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'key', key: 'Enter' })
    expect(keyed.status).toBe(200)
    expect(page1.keyboard.press).toHaveBeenCalledWith('Enter')

    const badScroll = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'scroll', deltaY: 9999 })
    expect(badScroll.status).toBe(400)

    const badKey = await postApi('/api/browser/vnc', { sessionId: session.id, runId, action: 'key', key: 'F12' })
    expect(badKey.status).toBe(400)

    // 5. 交还助手立即强制掐断活跃 VNC WebSocket；停止会话彻底释放 Xvfb/VNC
    const resumed = await postApi('/api/browser/control', { sessionId: session.id, runId, action: 'resume' })
    expect(resumed.status).toBe(200)
    await wsLive.waitClose

    const stopped = await postApi('/api/browser/control', { sessionId: session.id, runId, action: 'stop' })
    expect(stopped.status).toBe(200)
    expect(vncCloseSpy).toHaveBeenCalledTimes(1)
  })
})
