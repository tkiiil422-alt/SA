/**
 * 主人意图与偏好学习纯逻辑模块（0 Token 零额外调用开销）：
 * 1. 从自然语言对话中精准识别显式偏好、习惯约定与红线纠正信号（如“以后都用…/记住…/不要再…/默认采用…”）；
 * 2. 将长期记忆中的偏好、决策、避坑与高命中记录综合为简洁的「主人画像（Owner Intent Profile）」，
 *    注入 SA助手与执行者提示词，让系统越用越懂主人意图（同时向后兼容历史记忆中的旧称谓匹配）。
 */
import type { MemoryKind, MemoryRecord } from '../shared/api-types.ts'
import { computeTextSimilarity, MEMORY_SIMILARITY_THRESHOLD } from '../memory/store.ts'

export interface DetectedIntentSignal {
  kind: MemoryKind
  title: string
  content: string
  tags: string[]
  pinned: boolean
  confidence: number
}

export interface OwnerProfileSummary {
  preferences: MemoryRecord[]
  decisions: MemoryRecord[]
  pitfalls: MemoryRecord[]
  recentCorrections: MemoryRecord[]
  autoLearnedCount: number
  totalActive: number
  promptBlock: string
}

interface IntentRule {
  re: RegExp
  kind: MemoryKind
  tags: string[]
  pinned: boolean
  confidence: number
}

const PREF_PATTERNS: IntentRule[] = [
  // 显式红线约束：允许直接置顶
  {
    re: /(?:不要再|别再|切忌|禁止|严禁|千万别|以后不要|以后别)([^。！？\n]{4,140})/,
    kind: 'pitfall',
    tags: ['redline'],
    pinned: true,
    confidence: 0.94,
  },
  // 高优先显式置顶偏好（都默认 / 必须 / 务必 / 一律 / 牢记 / 置顶 / 请记住）
  {
    re: /(?:以后|之后|往后|下次|今后|每次)(?:都默认|都必须|统一|一律|必须|务必|牢记)(?:用|使用|采用|按|以|保持|输出|走)?([^。！？\n]{4,140})/,
    kind: 'preference',
    tags: ['explicit_pin', 'habit'],
    pinned: true,
    confidence: 0.92,
  },
  {
    re: /(?:请记住|记住一点|牢记|置顶规则|置顶)[：:，,\s]*([^。！？\n]{4,140})/,
    kind: 'preference',
    tags: ['explicit_pin', 'remember'],
    pinned: true,
    confidence: 0.92,
  },
  // 常规习惯/偏好/避坑/口径：不再默认无节制设 pinned=true，按需召回即可
  {
    re: /(?:以后|之后|往后|下次|今后|每次)(?:都|默认|优先|尽量|记住)?(?:用|使用|采用|按|以|保持|输出|走)([^。！？\n]{4,140})/,
    kind: 'preference',
    tags: ['habit'],
    pinned: false,
    confidence: 0.86,
  },
  {
    re: /(?:记住|记下来)[：:，,\s]*([^。！？\n]{4,140})/,
    kind: 'preference',
    tags: ['remember'],
    pinned: false,
    confidence: 0.85,
  },
  {
    re: /(?:我的习惯是|我习惯|我更喜欢|我偏好|默认偏好)[：:，,\s]*([^。！？\n]{4,140})/,
    kind: 'preference',
    tags: ['style'],
    pinned: false,
    confidence: 0.84,
  },
  {
    re: /(?:注意避坑|踩过坑|尽量别|少用|避免)[：:，,\s]*([^。！？\n]{4,140})/,
    kind: 'pitfall',
    tags: ['pitfall'],
    pinned: false,
    confidence: 0.84,
  },
  {
    re: /(?:按这个规范|按这个口径|统一规范|统一口径)[：:，,\s]*([^。！？\n]{4,140})/,
    kind: 'decision',
    tags: ['standard'],
    pinned: false,
    confidence: 0.88,
  },
]

const SKIP_QUESTION_RE = /[？?]$|^(?:请问|能不能|是不是|为什么|怎么|如何|查一下|看看)/

function deriveTitle(kind: MemoryKind, body: string): string {
  const cleaned = body.replace(/^[\s：:，,、-]+/, '').trim()
  const prefix = kind === 'pitfall' ? '红线约束：' : kind === 'decision' ? '统一约定：' : '主人偏好：'
  const core = cleaned.length <= 28 ? cleaned : `${cleaned.slice(0, 27)}…`
  return `${prefix}${core}`
}

/**
 * 从单条用户消息中检测显式偏好/红线/规范信号。
 * 保守过滤问句、命令和过短片段，防止误写入噪音记忆。
 */
export function detectIntentSignals(userText: string): DetectedIntentSignal[] {
  const trimmed = userText.trim()
  if (trimmed.length < 6 || trimmed.length > 2000 || trimmed.startsWith('/')) return []
  // 去掉前端附加的「[需求上下文约束]」块，只分析用户真实意图
  const cleaned = trimmed.replace(/^\[需求上下文约束\][\s\S]*?\n\n/, '').trim()
  if (!cleaned) return []

  const sentences = cleaned
    .split(/[\n。！？；;]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 6 && !SKIP_QUESTION_RE.test(s))

  const seen = new Set<string>()
  const signals: DetectedIntentSignal[] = []

  for (const sentence of sentences) {
    for (const rule of PREF_PATTERNS) {
      const m = rule.re.exec(sentence)
      if (!m) continue
      const body = sentence.slice(0, 260).trim()
      const key = `${rule.kind}:${body.toLowerCase()}`
      if (seen.has(key)) break
      const isSimilarToExisting = signals.some(
        prev => prev.kind === rule.kind && computeTextSimilarity(prev.content, body) >= MEMORY_SIMILARITY_THRESHOLD,
      )
      if (isSimilarToExisting) break
      seen.add(key)
      signals.push({
        kind: rule.kind,
        title: deriveTitle(rule.kind, m[1] || body),
        content: body,
        tags: ['auto_intent', ...rule.tags],
        pinned: rule.pinned,
        confidence: rule.confidence,
      })
      if (signals.length >= 3) return signals
      break
    }
  }
  return signals
}

/**
 * 构建严格有界的主人核心偏好/高频规则紧凑摘要（<= `maxChars` 字符，默认 500 字符）。
 * 仅消费少量 Top 高优条目（不再全量拉取 120 条拼接），避免上下文膨胀。
 */
export function buildCompactIntentSummary(
  memories: readonly MemoryRecord[],
  opts: { maxChars?: number; excludeIds?: ReadonlySet<string> } = {},
): string {
  const maxChars = Math.max(120, Math.min(800, opts.maxChars ?? 500))
  const excludeIds = opts.excludeIds
  const active = memories.filter(m =>
    !m.supersededBy
    && (!excludeIds || !excludeIds.has(m.id))
    && (m.kind === 'preference' || m.kind === 'pitfall' || m.kind === 'decision'),
  )
  if (active.length === 0) return ''

  const sorted = [...active].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned)
    || Number(Boolean(b.supersedesId)) - Number(Boolean(a.supersedesId))
    || (b.useCount * 0.5 + b.confidence * 2) - (a.useCount * 0.5 + a.confidence * 2)
    || b.updatedAt.localeCompare(a.updatedAt),
  ).slice(0, 5)

  const kindLabel: Record<string, string> = { preference: '偏好', pitfall: '避坑', decision: '口径' }
  const lines: string[] = ['### 主人意图摘要（Top-5 精炼）']
  let used = lines[0]!.length

  for (const m of sorted) {
    const cleanTitle = m.title.replace(/\s+/g, ' ').slice(0, 32)
    const cleanBody = m.content.replace(/\s+/g, ' ').slice(0, 72)
    const line = `- [${kindLabel[m.kind] ?? m.kind}] ${cleanTitle}：${cleanBody}`
    if (used + 1 + line.length > maxChars) {
      const remain = maxChars - used - 2
      if (remain >= 24) {
        lines.push(`${line.slice(0, remain)}…`)
      }
      break
    }
    lines.push(line)
    used += 1 + line.length
  }

  return lines.length > 1 ? lines.join('\n').slice(0, maxChars) : ''
}

/**
 * 从活跃记忆中提炼「主人意图画像与偏好档案」，用于 SA助手提示词注入和前端可视化展示。
 */
export function buildOwnerIntentProfile(memories: readonly MemoryRecord[]): OwnerProfileSummary {
  const active = memories.filter(m => !m.supersededBy)
  const sortPriority = (a: MemoryRecord, b: MemoryRecord): number =>
    Number(b.pinned) - Number(a.pinned)
    || Number(Boolean(b.supersedesId)) - Number(Boolean(a.supersedesId))
    || b.confidence - a.confidence
    || b.useCount - a.useCount
    || b.updatedAt.localeCompare(a.updatedAt)

  const preferences = active
    .filter(m => m.scope === 'user' && m.kind === 'preference')
    .sort(sortPriority)
    .slice(0, 8)
  const decisions = active
    .filter(m => m.kind === 'decision')
    .sort(sortPriority)
    .slice(0, 6)
  const pitfalls = active
    .filter(m => m.kind === 'pitfall')
    .sort(sortPriority)
    .slice(0, 6)
  const recentCorrections = active
    .filter(m => Boolean(m.supersedesId) || m.source === 'user_correction' || m.source === 'auto_intent')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)
  const autoLearnedCount = active.filter(m => m.source === 'auto_intent' || m.source === 'auto_retro' || m.source === 'user_correction').length

  const lines: string[] = []
  if (preferences.length > 0 || pitfalls.length > 0 || decisions.length > 0) {
    lines.push('## 主人意图画像与偏好档案（持续学习）')
    if (preferences.length > 0) {
      lines.push('### 核心习惯与偏好（默认遵守，无需反复询问）')
      for (const m of preferences.slice(0, 5)) {
        lines.push(`- ${m.pinned ? '[置顶]' : ''} ${m.title}：${m.content.replace(/\s+/g, ' ').slice(0, 140)}`)
      }
    }
    if (pitfalls.length > 0) {
      lines.push('### 红线约束与避坑经验（严格避免重犯）')
      for (const m of pitfalls.slice(0, 4)) {
        lines.push(`- ${m.title}：${m.content.replace(/\s+/g, ' ').slice(0, 140)}`)
      }
    }
    if (decisions.length > 0) {
      lines.push('### 已敲定的长期决策与口径')
      for (const m of decisions.slice(0, 4)) {
        lines.push(`- ${m.title}：${m.content.replace(/\s+/g, ' ').slice(0, 140)}`)
      }
    }
  }

  return {
    preferences,
    decisions,
    pitfalls,
    recentCorrections,
    autoLearnedCount,
    totalActive: active.length,
    promptBlock: lines.join('\n'),
  }
}
