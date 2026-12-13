import { lookup } from 'node:dns/promises'
import { createServer } from 'node:http'
import { BlockList, connect, isIP, type Socket } from 'node:net'

// Fail closed. Direct IP literals, single-label intranet names and non-HTTPS are not a
// supported deployment mode. Resolve at CONNECT time and dial the *validated IP*.
const excluded = new BlockList()
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '168.63.129.16/32',
]) {
  const [address, prefix] = cidr.split('/')
  excluded.addSubnet(address!, Number(prefix))
}

export function publicIPv4(address: string): boolean {
  return isIP(address) === 4 && !excluded.check(address)
}

function validOrigin(u: URL): boolean {
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && !isIP(u.hostname)
    && /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z][a-z0-9-]{1,62}$/.test(u.hostname)
    && !/\.(?:local|localhost|internal|lan|home|arpa|onion)$/.test(u.hostname)
}

export function allowedSites(value: string): Set<string> {
  const sites = new Set<string>()
  for (const part of value.split(',')) {
    try {
      const origin = new URL(part.trim())
      if (!validOrigin(origin) || origin.href !== origin.origin + '/') return new Set()
      sites.add(origin.origin)
    } catch { return new Set() }
  }
  return sites
}

export function siteURL(value: string, allowed: Set<string>, plain = false): URL | undefined {
  if (value.length > 4096 || /[\s\\]/.test(value) || (plain && /[?#]/.test(value))) return
  try {
    const url = new URL(value)
    return validOrigin(url) && allowed.has(url.origin) ? url : undefined
  } catch { return }
}

// A loopback-only HTTPS CONNECT relay, not a CDP port. Never decrypts TLS, accepts
// HTTP, follows redirects, logs headers or forwards a hostname for a second lookup.
export async function openRelay(allowed: Set<string>) {
  const sockets = new Set<Socket>()
  let closed = false
  const remember = (s: Socket) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
    s.on('error', () => s.destroy())
    s.setTimeout(45_000, () => s.destroy())
  }
  const server = createServer((_req, res) => { res.writeHead(403).end() })
  server.on('connection', remember)
  server.on('connect', async (req, client, initial) => {
    const target = /^([a-z0-9.-]+):443$/i.exec(req.url ?? '')?.[1]?.toLowerCase()
    if (!target || !allowed.has('https://' + target)) return client.destroy()
    try {
      const records = await lookup(target, { family: 4, all: true })
      if (closed || client.destroyed || !records.length || !records.every(r => publicIPv4(r.address))) return client.destroy()
      const remote = connect(443, records[0]!.address)
      remember(remote)
      client.once('close', () => remote.destroy())
      remote.once('close', () => client.destroy())
      remote.once('connect', () => {
        if (closed || client.destroyed) return remote.destroy()
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (initial.length) remote.write(initial)
        client.pipe(remote).pipe(client)
      })
    } catch { client.destroy() }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('浏览器网络未就绪') }
  return {
    server: 'http://127.0.0.1:' + address.port,
    close() {
      if (closed) return
      closed = true
      server.close()
      for (const s of sockets) s.destroy()
    },
  }
}
