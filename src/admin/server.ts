/**
 * HTTP server for the admin console.
 *
 * It hands each request to the API first, then to the static handler, and answers 404 itself. The default bind address is
 * loopback: the public entry point is the host's reverse proxy, and the control-style ports must never be exposed.
 * `close()` also drops keep-alive connections so a restart does not wait on idle clients.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

export interface AdminServerOptions {
  /** Returns true when it handled the request (including its own 404 for unknown `/api/*` routes). */
  api: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>
  /** Returns true when it handled the request (a file or its own 404). */
  staticHandler: (req: IncomingMessage, res: ServerResponse) => boolean
  /** Optional WebSocket / HTTP upgrade handler; returns true when it took ownership of the socket. */
  upgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean | Promise<boolean>
  /** Defaults to `127.0.0.1`; only the reverse proxy may listen publicly. */
  host?: string
  /** Defaults to 8787; tests pass 0 for an ephemeral port. */
  port?: number
  /** Optional routes outside `/api` (such as the Feishu callback). Returns true when it handled the request. */
  callbacks?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>
}

export interface AdminServer {
  listen(): Promise<{ port: number }>
  close(): Promise<void>
}

function safeLogPath(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://admin.invalid').pathname
  } catch {
    return String(rawUrl ?? '/').split('?')[0]?.slice(0, 160) || '/'
  }
}

function sendNotFound(res: ServerResponse, req?: IncomingMessage): void {
  if (!process.env.VITEST && req) {
    const ref = req.headers.referer ? ` referer=${safeLogPath(String(req.headers.referer))}` : ''
    console.warn(`superagentd: [404:server] ${req.method ?? 'GET'} ${safeLogPath(req.url)}${ref}`)
  }
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy()
    return
  }
  const payload = JSON.stringify({ error: 'not_found', message: '没有这个地址。' })
  res.writeHead(404, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(process.env.SA_ALLOW_IFRAME === '1' ? {} : { 'x-frame-options': 'DENY' }),
    'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:",
  })
  res.end(payload)
}

export function createAdminServer(options: AdminServerOptions): AdminServer {
  const { api, staticHandler, upgrade, host = '127.0.0.1', port = 8787, callbacks } = options
  let listening = false

  const dispatch = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (callbacks && await callbacks(req, res)) return
    if (await api(req, res)) return
    if (staticHandler(req, res)) return
    sendNotFound(res, req)
  }

  const server = createServer((req, res) => {
    void dispatch(req, res).catch(() => {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy()
        return
      }
      const payload = JSON.stringify({ error: 'internal', message: '后台处理请求时出错了，请稍后重试。' })
      res.writeHead(500, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(Buffer.byteLength(payload)),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(process.env.SA_ALLOW_IFRAME === '1' ? {} : { 'x-frame-options': 'DENY' }),
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:",
      })
      res.end(payload)
    })
  })
  const rejectUpgrade = (socket: Duplex, statusLine: string): void => {
    try {
      if (socket.writable) {
        socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      } else {
        socket.destroy()
      }
    } catch {
      socket.destroy()
    }
  }
  server.on('upgrade', (req, socket, head) => {
    if (!upgrade) {
      rejectUpgrade(socket, '404 Not Found')
      return
    }
    void Promise.resolve(upgrade(req, socket, head)).then(handled => {
      if (!handled && !socket.destroyed) rejectUpgrade(socket, '404 Not Found')
    }).catch(() => {
      if (!socket.destroyed) rejectUpgrade(socket, '500 Internal Server Error')
    })
  })
  // 取消 Node 默认 5 分钟请求总超时，避免长推理 SSE 对话被服务端提前掐断
  server.requestTimeout = 0
  server.on('clientError', (err, socket) => {
    const code = (err as NodeJS.ErrnoException).code
    if (!process.env.VITEST && code !== 'ECONNRESET') {
      console.warn(`superagentd: [400:clientError] ${code || 'ERR'} ${err.message}`)
    }
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    } else {
      socket.destroy()
    }
  })

  return {
    listen: () => new Promise((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server.once('error', onError)
      server.listen(port, host, () => {
        server.off('error', onError)
        listening = true
        resolve({ port: (server.address() as AddressInfo).port })
      })
    }),
    close: () => new Promise(resolve => {
      if (!listening) {
        resolve()
        return
      }
      listening = false
      server.closeAllConnections()
      server.close(() => resolve())
    }),
  }
}
