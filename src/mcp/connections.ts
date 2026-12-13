import { createHmac, randomBytes } from 'node:crypto'
import type { ExternalMcpServer } from '../admin/options.ts'
import type { McpCheck, McpConnection, McpConnectionSnapshot } from '../shared/mcp-connections.ts'
import type { ExternalMcpTestResult } from './external.ts'

interface Entry {
  fingerprint: string
  revision: string
  pending: number
  generation: number
  last?: McpCheck
}

function incomplete(server: ExternalMcpServer): boolean {
  if (server.transport === 'stdio') return !server.command.trim()
  try {
    const url = new URL(server.url)
    return !['http:', 'https:'].includes(url.protocol) || !!url.username || !!url.password
  } catch { return true }
}

/** 仅在当前守护进程保留每个服务最近一次探测摘要。未保存的临时配置不写入。 */
export class McpConnectionHistory {
  private readonly key = randomBytes(32)
  private readonly entries = new Map<string, Entry>()

  private entry(server: ExternalMcpServer): Entry {
    const fingerprint = createHmac('sha256', this.key).update(JSON.stringify(server)).digest('hex')
    const old = this.entries.get(server.id)
    if (old?.fingerprint === fingerprint) return old
    // 不用配置摘要作为客户端标识；换凭证、换地址、进程重启均使旧按钮失效。
    const entry = { fingerprint, revision: randomBytes(16).toString('hex'), pending: 0, generation: 0 }
    this.entries.set(server.id, entry)
    return entry
  }

  snapshot(config: { enabled: boolean; servers: ExternalMcpServer[] }): McpConnectionSnapshot {
    const seen = new Set<string>()
    const servers = config.servers.map((s): McpConnection => {
      const base = { id: s.id, name: s.name, transport: s.transport,
        exposeToDirector: s.exposeToDirector, exposeToWorkers: s.exposeToWorkers }
      if (!config.enabled || !s.enabled) return { ...base, blocked: 'disabled' }
      if (config.servers.filter(other => other.id === s.id).length !== 1) return { ...base, blocked: 'duplicate' }
      if (incomplete(s)) return { ...base, blocked: 'incomplete' }
      seen.add(s.id)
      const { revision, pending, last } = this.entry(s)
      return { ...base, revision, pending: pending > 0, ...(last ? { last: { ...last } } : {}) }
    })
    for (const id of this.entries.keys()) if (!seen.has(id)) this.entries.delete(id)
    return { enabled: config.enabled, servers }
  }

  async observe(server: ExternalMcpServer, source: McpCheck['source'], check: () => Promise<ExternalMcpTestResult>) {
    const entry = this.entry(server)
    const generation = ++entry.generation
    entry.pending++
    try {
      const result = await check()
      // 较慢的旧请求不能覆盖后启动的检查，配置变更会替换整个条目。
      if (entry.generation === generation) {
        entry.last = {
          source, checkedAt: new Date().toISOString(), latencyMs: result.latencyMs,
          ...(result.ok ? { toolCount: result.tools.length } : { issue: result.issue ?? 'failed' }),
        }
      }
      return result
    } finally {
      entry.pending--
    }
  }
}
