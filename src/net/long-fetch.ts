/**
 * 基于 `node:http` / `node:https` 的零依赖长超时 Fetch 适配器。
 *
 * 绕开 Node.js 内置 undici `fetch` 默认 5 分钟（300 秒）的 `headersTimeout` / `bodyTimeout` 硬限制，
 * 将 socket 超时设为 0 并启用 TCP Keepalive，使长耗时模型推理、目标判定与流式响应稳定运行并严格响应 `AbortSignal`。
 */
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

export function makeAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason
  return Object.assign(new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted'), { name: 'AbortError' })
}

function toNodeHeaders(raw: RequestInit['headers'] | undefined): { headers: Record<string, string> } {
  const headers: Record<string, string> = {}
  if (!raw) return { headers }
  new Headers(raw).forEach((value, key) => {
    headers[key] = value
  })
  return { headers }
}

function toWebHeaders(raw: IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') headers.append(k, v)
    else if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item)
    }
  }
  return headers
}

/** 绕开 undici 300 秒硬限制的 `node:http`/`node:https` Fetch 适配器。 */
export function nodeHttpFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const parsed = new URL(urlStr)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new TypeError(`Unsupported protocol: ${parsed.protocol}`))
  }

  const signal = init?.signal ?? undefined
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason))
  }

  const { headers } = toNodeHeaders(init?.headers)
  let bodyBuf: Buffer | undefined
  if (typeof init?.body === 'string') {
    bodyBuf = Buffer.from(init.body, 'utf8')
  } else if (init?.body instanceof Uint8Array) {
    bodyBuf = Buffer.from(init.body)
  } else if (init?.body instanceof ArrayBuffer) {
    bodyBuf = Buffer.from(init.body)
  }
  if (bodyBuf && !('content-length' in headers)) {
    headers['content-length'] = String(bodyBuf.byteLength)
  }

  const requester = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const req = requester(parsed, {
      method: init?.method ?? 'GET',
      headers,
      timeout: 0,
      // 长超时请求统一禁用连接池复用，避免被代理/TUN 或 NAT 静默回收产生半开 TLS 断连
      agent: false,
    })
    req.setTimeout(0)
    // 开启 TCP Keepalive 探测，及时发现 WiFi/NAT/CDN 静默回收造成的半开 TLS 连接
    req.on('socket', socket => {
      if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 30_000)
    })

    let activeRes: import('node:http').IncomingMessage | undefined
    let onStreamAbort: ((err: Error) => void) | undefined

    const cleanupSignal = (): void => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      const err = makeAbortError(signal?.reason)
      cleanupSignal()
      req.destroy(err)
      if (activeRes) activeRes.destroy(err)
      if (!settled) {
        settled = true
        reject(err)
      } else {
        onStreamAbort?.(err)
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', err => {
      cleanupSignal()
      if (!settled) {
        settled = true
        reject(err)
      } else {
        onStreamAbort?.(err)
      }
    })

    req.on('response', res => {
      activeRes = res
      if (typeof res.socket?.setKeepAlive === 'function') res.socket.setKeepAlive(true, 30_000)
      const status = res.statusCode ?? 502
      const resHeaders = toWebHeaders(res.headers)
      if (NULL_BODY_STATUSES.has(status)) {
        res.resume()
        cleanupSignal()
        if (!settled) {
          settled = true
          resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers: resHeaders }))
        }
        return
      }

      let streamDone = false
      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const finishError = (err: Error): void => {
            if (streamDone) return
            streamDone = true
            cleanupSignal()
            try { controller.error(err) } catch { /* stream already errored */ }
          }
          onStreamAbort = finishError

          res.on('data', (chunk: Buffer) => {
            if (streamDone) return
            controller.enqueue(new Uint8Array(chunk))
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              res.pause()
            }
          })
          res.on('end', () => {
            if (streamDone) return
            streamDone = true
            cleanupSignal()
            try { controller.close() } catch { /* stream already closed */ }
          })
          res.on('error', err => finishError(err))
          res.on('aborted', () => finishError(new Error('Upstream response aborted')))
          res.on('close', () => {
            if (streamDone) return
            if (res.complete) {
              streamDone = true
              cleanupSignal()
              try { controller.close() } catch { /* stream already closed */ }
            } else {
              finishError(new Error('Upstream response closed prematurely'))
            }
          })
        },
        pull() {
          if (!streamDone) res.resume()
        },
        cancel() {
          streamDone = true
          cleanupSignal()
          res.destroy()
          req.destroy()
        },
      })

      if (!settled) {
        settled = true
        resolve(new Response(bodyStream, { status, statusText: res.statusMessage ?? '', headers: resHeaders }))
      }
    })

    if (bodyBuf && bodyBuf.byteLength > 0) req.write(bodyBuf)
    req.end()
  })
}
