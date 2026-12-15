/**
 * 零依赖 RFC 6455 二进制 WebSocket 服务端：将认证后的控制台连接全双工桥接到会话私有 `vnc.sock`。
 *
 * - 支持 `Sec-WebSocket-Protocol: binary`（noVNC 默认要求）与 `head` 初始粘包消费；
 * - 完整处理客户端掩码解包、16/64 位长度、分片续帧、ping/pong、close 及单帧 4MB 上限；
 * - 对接 Unix socket（或测试用 `tcp:host:port`），双向实施背压控制并支持服务端主动掐断。
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_BACKPRESSURE_BYTES = 2 * 1024 * 1024
const VNC_CHUNK_SIZE = 65_536
const PING_INTERVAL_MS = 25_000

export interface VncWsBridge {
  close: (code?: number) => void
  closed: Promise<void>
}

function buildWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function connectTarget(target: string): Socket {
  if (target.startsWith('tcp:')) {
    const rest = target.slice(4)
    const idx = rest.lastIndexOf(':')
    if (idx > 0) {
      const host = rest.slice(0, idx)
      const port = Number(rest.slice(idx + 1))
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        return createConnection({ host, port })
      }
    }
  }
  return createConnection(target)
}

function rejectUpgrade(socket: Duplex, statusLine: string): VncWsBridge {
  try {
    if (socket.writable) {
      socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    } else {
      socket.destroy()
    }
  } catch {
    socket.destroy()
  }
  return {
    close: () => { try { socket.destroy() } catch { /* ignore */ } },
    closed: Promise.resolve(),
  }
}

/** 接受已通过鉴权的 WebSocket Upgrade 并全双工转发 RFB 字节流到 `vncSockPath`。 */
export function acceptVncWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  vncSockPath: string,
  opts?: { onActivity?: () => void; onClose?: () => void },
): VncWsBridge {
  const upgrade = String(req.headers.upgrade ?? '').trim().toLowerCase()
  const rawKey = req.headers['sec-websocket-key']
  const wsKey = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (upgrade !== 'websocket' || !wsKey || /[\r\n]/.test(wsKey)) {
    opts?.onClose?.()
    return rejectUpgrade(socket, '400 Bad Request')
  }

  const rawProto = req.headers['sec-websocket-protocol']
  const protoList = (Array.isArray(rawProto) ? rawProto.join(',') : rawProto ?? '')
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)
  const hasBinary = protoList.some(p => p.toLowerCase() === 'binary')

  let closed = false
  let handshakeDone = false
  let pausedVnc = false
  let pausedSocket = false
  let rxBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let pingTimer: ReturnType<typeof setInterval> | undefined
  let resolveClosed!: () => void
  const closedPromise = new Promise<void>(resolve => { resolveClosed = resolve })

  const vnc = connectTarget(vncSockPath)

  const close = (wsCloseCode?: number): void => {
    if (closed) return
    closed = true
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = undefined
    }
    if (handshakeDone && typeof wsCloseCode === 'number' && socket.writable && !socket.destroyed) {
      const codeBuf = Buffer.allocUnsafe(2)
      codeBuf.writeUInt16BE(wsCloseCode, 0)
      try {
        socket.end(buildWsFrame(0x8, codeBuf))
      } catch {
        socket.destroy()
      }
    } else {
      try { socket.destroy() } catch { /* ignore */ }
    }
    try { vnc.destroy() } catch { /* ignore */ }
    opts?.onClose?.()
    resolveClosed()
  }

  const drainRxFrames = (): void => {
    while (!closed && rxBuf.length >= 2) {
      const b0 = rxBuf[0]!
      const b1 = rxBuf[1]!
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const lenCode = b1 & 0x7f
      let offset = 2
      let payloadLen = lenCode

      if (lenCode === 126) {
        if (rxBuf.length < 4) return
        payloadLen = rxBuf.readUInt16BE(2)
        offset = 4
      } else if (lenCode === 127) {
        if (rxBuf.length < 10) return
        const bigLen = rxBuf.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          close(1009)
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (!masked || payloadLen > MAX_FRAME_BYTES) {
        close(payloadLen > MAX_FRAME_BYTES ? 1009 : 1002)
        return
      }
      if (opcode >= 0x8 && payloadLen > 125) {
        close(1002)
        return
      }

      const frameTotal = offset + 4 + payloadLen
      if (rxBuf.length < frameTotal) return

      const maskKey = rxBuf.subarray(offset, offset + 4)
      const maskedPayload = rxBuf.subarray(offset + 4, frameTotal)
      const payload = Buffer.allocUnsafe(payloadLen)
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = maskedPayload[i]! ^ maskKey[i & 3]!
      }
      rxBuf = frameTotal < rxBuf.length ? Buffer.from(rxBuf.subarray(frameTotal)) : Buffer.alloc(0)

      if (opcode === 0x8) {
        close(1000)
        return
      }
      if (opcode === 0x9) {
        opts?.onActivity?.()
        if (socket.writable && !socket.destroyed) {
          socket.write(buildWsFrame(0xA, payload))
        }
        continue
      }
      if (opcode === 0xA) {
        opts?.onActivity?.()
        continue
      }
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        opts?.onActivity?.()
        if (payload.length > 0 && vnc.writable && !vnc.destroyed) {
          const ok = vnc.write(payload)
          if (!ok && !closed && !pausedSocket) {
            pausedSocket = true
            socket.pause()
            vnc.once('drain', () => {
              pausedSocket = false
              if (!closed) socket.resume()
            })
          }
        }
        continue
      }
      close(1002)
      return
    }
  }

  vnc.once('connect', () => {
    if (closed || socket.destroyed) {
      close()
      return
    }
    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64')
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(hasBinary ? ['Sec-WebSocket-Protocol: binary'] : []),
      '',
      '',
    ]
    socket.write(lines.join('\r\n'))
    handshakeDone = true

    pingTimer = setInterval(() => {
      if (closed || !socket.writable || socket.destroyed) return
      try {
        socket.write(buildWsFrame(0x9, Buffer.alloc(0)))
      } catch {
        close()
      }
    }, PING_INTERVAL_MS)
    pingTimer.unref?.()

    if (rxBuf.length > 0) drainRxFrames()
  })

  vnc.on('data', (chunk: Buffer) => {
    if (closed || !handshakeDone || !socket.writable || socket.destroyed) return
    opts?.onActivity?.()
    for (let i = 0; i < chunk.length; i += VNC_CHUNK_SIZE) {
      const slice = chunk.subarray(i, Math.min(i + VNC_CHUNK_SIZE, chunk.length))
      const ok = socket.write(buildWsFrame(0x2, slice))
      if ((!ok || socket.writableLength > MAX_BACKPRESSURE_BYTES) && !pausedVnc) {
        pausedVnc = true
        vnc.pause()
        socket.once('drain', () => {
          pausedVnc = false
          if (!closed) vnc.resume()
        })
      }
    }
  })

  vnc.once('error', () => {
    if (!handshakeDone && !closed) {
      try {
        if (socket.writable) {
          socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        }
      } catch { /* ignore */ }
    }
    close(handshakeDone ? 1011 : undefined)
  })
  vnc.once('close', () => close(handshakeDone ? 1000 : undefined))

  socket.on('data', (chunk: Buffer) => {
    if (closed) return
    if (rxBuf.length + chunk.length > MAX_FRAME_BYTES * 2) {
      close(1009)
      return
    }
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk)
    if (handshakeDone) drainRxFrames()
  })
  socket.once('error', () => close())
  socket.once('close', () => close())

  return { close, closed: closedPromise }
}
