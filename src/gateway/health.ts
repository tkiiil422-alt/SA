/**
 * 上游模型健康监测与滑动窗口熔断器（Circuit Breaker）。
 *
 * 按 `provider/model` 维度维护近 24 小时调用指标（成功率、P50/P95 延迟、连续失败次数与熔断状态）：
 * - 连续发生可恢复故障（网络中断/超静默/5xx/429）达到阈值后自动打开熔断器，冷却期内自动跳过该节点；
 * - 冷却期满进入 `half_open` 探活态，放行一次请求，成功后立即恢复 `closed`；
 * - 启动时可从 SQLite `usage_calls` 回填近 24h 统计，保证控制台立即可见真实可用率。
 */
import type { DatabaseSync } from 'node:sqlite'

export type CircuitState = 'closed' | 'open' | 'half_open'

export interface ModelCallSample {
  at: number
  ok: boolean
  status: number
  latencyMs: number
  error?: string
}

export interface ModelHealthSnapshot {
  ref: string
  provider: string
  model: string
  calls24h: number
  okCalls24h: number
  errorCalls24h: number
  successRate: number
  p50Ms: number
  p95Ms: number
  consecutiveFailures: number
  circuitState: CircuitState
  openUntil?: string
  lastError?: string
  lastAt?: string
}

export interface ModelHealthOptions {
  /** 连续失败多少次触发熔断，默认 3。 */
  failureThreshold?: number
  /** 熔断冷却时长（毫秒），默认 5 分钟。 */
  cooldownMs?: number
  /** 统计窗口（毫秒），默认 24 小时。 */
  windowMs?: number
  /** 每个模型最多保留的样本数，默认 200。 */
  maxSamples?: number
  /** 时钟源（便于测试注入）。 */
  now?: () => number
}

interface Bucket {
  provider: string
  model: string
  samples: ModelCallSample[]
  consecutiveFailures: number
  openUntil: number
  lastError: string
  lastAt: number
}

function isCircuitFailure(status: number, ok: boolean): boolean {
  if (ok) return false
  // 0 表示网络断连/超时/流式卡死；429/5xx 为上游限流或服务端故障；4xx 客户端参数错不触发熔断
  return status === 0 || status === 408 || status === 429 || status >= 500
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Math.round(sorted[idx] ?? 0)
}

export class ModelHealthTracker {
  private readonly buckets = new Map<string, Bucket>()
  private readonly failureThreshold: number
  private readonly cooldownMs: number
  private readonly windowMs: number
  private readonly maxSamples: number
  private readonly now: () => number

  constructor(options: ModelHealthOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3)
    this.cooldownMs = Math.max(5_000, options.cooldownMs ?? 5 * 60_000)
    this.windowMs = Math.max(60_000, options.windowMs ?? 24 * 60 * 60_000)
    this.maxSamples = Math.max(20, options.maxSamples ?? 200)
    this.now = options.now ?? (() => Date.now())
  }

  /** 启动时从 `usage_calls` 回填最近 24 小时调用记录（不触发冷启动误熔断）。 */
  seedFromSqlite(db: DatabaseSync): void {
    try {
      const since = new Date(this.now() - this.windowMs).toISOString()
      const rows = db.prepare(`
        SELECT provider, model, status, latency_ms, at
        FROM usage_calls
        WHERE at >= ? AND provider != '' AND model != ''
        ORDER BY id DESC
        LIMIT 2000
      `).all(since) as Array<{ provider: string; model: string; status: number; latency_ms: number; at: string }>
      for (const row of rows.reverse()) {
        const ref = `${row.provider}/${row.model}`
        const bucket = this.ensureBucket(ref, row.provider, row.model)
        const at = Date.parse(row.at) || this.now()
        const ok = row.status >= 200 && row.status < 400
        bucket.samples.push({ at, ok, status: Number(row.status) || 0, latencyMs: Number(row.latency_ms) || 0 })
        if (bucket.samples.length > this.maxSamples) bucket.samples.shift()
        bucket.lastAt = Math.max(bucket.lastAt, at)
      }
    } catch {
      // 容忍表不存在或空库
    }
  }

  /** 记录一次模型调用结果并更新熔断器状态。 */
  record(
    provider: string,
    model: string,
    outcome: { ok: boolean; status?: number; latencyMs?: number; error?: string },
  ): void {
    if (!provider || !model) return
    const ref = `${provider}/${model}`
    const nowMs = this.now()
    const bucket = this.ensureBucket(ref, provider, model)
    const status = outcome.status ?? (outcome.ok ? 200 : 0)
    const latencyMs = Math.max(0, Math.round(outcome.latencyMs ?? 0))
    bucket.samples.push({
      at: nowMs,
      ok: outcome.ok,
      status,
      latencyMs,
      ...(outcome.error ? { error: outcome.error.slice(0, 200) } : {}),
    })
    this.prune(bucket, nowMs)
    bucket.lastAt = nowMs

    if (outcome.ok) {
      bucket.consecutiveFailures = 0
      bucket.openUntil = 0
      bucket.lastError = ''
      return
    }
    if (outcome.error) bucket.lastError = outcome.error.slice(0, 200)
    if (isCircuitFailure(status, outcome.ok)) {
      bucket.consecutiveFailures += 1
      if (bucket.consecutiveFailures >= this.failureThreshold) {
        bucket.openUntil = nowMs + this.cooldownMs
      }
    }
  }

  /** 判断指定 `provider/model` 当前是否可路由（`closed` 或冷却已过的 `half_open` 返回 true）。 */
  isAvailable(ref: string): boolean {
    const bucket = this.buckets.get(ref)
    if (!bucket || bucket.openUntil === 0) return true
    return this.now() >= bucket.openUntil
  }

  /** 读取单个模型当前熔断状态。 */
  stateOf(ref: string): CircuitState {
    const bucket = this.buckets.get(ref)
    if (!bucket || bucket.openUntil === 0) return 'closed'
    return this.now() < bucket.openUntil ? 'open' : 'half_open'
  }

  /** 手动重置指定模型或全部模型的熔断状态。 */
  reset(ref?: string): number {
    if (ref) {
      const bucket = this.buckets.get(ref)
      if (!bucket) return 0
      bucket.consecutiveFailures = 0
      bucket.openUntil = 0
      bucket.lastError = ''
      return 1
    }
    let count = 0
    for (const bucket of this.buckets.values()) {
      if (bucket.openUntil > 0 || bucket.consecutiveFailures > 0) count += 1
      bucket.consecutiveFailures = 0
      bucket.openUntil = 0
      bucket.lastError = ''
    }
    return count
  }

  /** 返回全部已追踪模型的健康快照（按异常优先、调用量降序排列）。 */
  snapshot(): ModelHealthSnapshot[] {
    const nowMs = this.now()
    const out: ModelHealthSnapshot[] = []
    for (const [ref, bucket] of this.buckets.entries()) {
      this.prune(bucket, nowMs)
      const calls24h = bucket.samples.length
      const okCalls24h = bucket.samples.filter(s => s.ok).length
      const errorCalls24h = calls24h - okCalls24h
      const latencies = bucket.samples
        .filter(s => s.latencyMs > 0)
        .map(s => s.latencyMs)
        .sort((a, b) => a - b)
      const state = this.stateOf(ref)
      out.push({
        ref,
        provider: bucket.provider,
        model: bucket.model,
        calls24h,
        okCalls24h,
        errorCalls24h,
        successRate: calls24h === 0 ? 1 : okCalls24h / calls24h,
        p50Ms: percentile(latencies, 0.5),
        p95Ms: percentile(latencies, 0.95),
        consecutiveFailures: bucket.consecutiveFailures,
        circuitState: state,
        ...(state === 'open' && bucket.openUntil > nowMs ? { openUntil: new Date(bucket.openUntil).toISOString() } : {}),
        ...(bucket.lastError ? { lastError: bucket.lastError } : {}),
        ...(bucket.lastAt > 0 ? { lastAt: new Date(bucket.lastAt).toISOString() } : {}),
      })
    }
    const rank = { open: 0, half_open: 1, closed: 2 }
    out.sort((a, b) => rank[a.circuitState] - rank[b.circuitState] || b.calls24h - a.calls24h || a.ref.localeCompare(b.ref))
    return out
  }

  private ensureBucket(ref: string, provider: string, model: string): Bucket {
    let bucket = this.buckets.get(ref)
    if (!bucket) {
      bucket = { provider, model, samples: [], consecutiveFailures: 0, openUntil: 0, lastError: '', lastAt: 0 }
      this.buckets.set(ref, bucket)
    }
    return bucket
  }

  private prune(bucket: Bucket, nowMs: number): void {
    const cutoff = nowMs - this.windowMs
    while (bucket.samples.length > 0 && bucket.samples[0]!.at < cutoff) {
      bucket.samples.shift()
    }
    if (bucket.samples.length > this.maxSamples) {
      bucket.samples.splice(0, bucket.samples.length - this.maxSamples)
    }
  }
}
