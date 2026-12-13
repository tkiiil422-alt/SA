/** 能力中心只接收连接元数据，不接收配置、工具定义或上游文本。 */
export type McpProbeIssue = 'auth' | 'forbidden' | 'timeout' | 'invalid' | 'failed'

export interface McpCheck {
  source: 'manual' | 'discovery'
  checkedAt: string
  latencyMs: number
  issue?: McpProbeIssue
  toolCount?: number
}

export interface McpConnection {
  id: string
  name: string
  transport: 'http' | 'sse' | 'stdio'
  exposeToDirector: boolean
  exposeToWorkers: boolean
  blocked?: 'disabled' | 'incomplete' | 'duplicate'
  revision?: string
  pending?: boolean
  last?: McpCheck
}

export interface McpConnectionSnapshot {
  enabled: boolean
  servers: McpConnection[]
}
