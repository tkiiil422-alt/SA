/**
 * 主人意图与偏好学习纯逻辑模块（0 Token 零额外模型调用开销）：
 * 1. 先识别消息来源、不可信块、引用/翻译范围、疑问句、拒绝记住、撤销指令与本轮临时要求；
 * 2. 对明确且低风险的偏好与强制约束拆分为具备独立 `ruleKey`、`taskType`、`effect`、`loadWhen` 的原子规则；
 * 3. 保留 `buildOwnerIntentProfile` 供后台画像管理查询，不再用于普通对话无条件全量拼接。
 */
import type {
  MemoryActionTarget,
  MemoryEffect,
  MemoryKind,
  MemoryLoadTrigger,
  MemoryRecord,
} from '../shared/api-types.ts'
import type { DirectorTurnIntentKind, EphemeralTurnDirective } from '../plugins/types.ts'
import { computeTextSimilarity, MEMORY_SIMILARITY_THRESHOLD } from '../memory/store.ts'

export interface DetectedIntentSignal {
  kind: MemoryKind
  title: string
  content: string
  tags: string[]
  pinned: boolean
  confidence: number
  projectId?: string
  ruleKey?: string
  taskType?: string
  effect?: MemoryEffect
  loadWhen?: MemoryLoadTrigger[]
  actionTarget?: MemoryActionTarget
  /** 用户显式要求记住/纠正/约束（需等待数据库事务落库完成后再回复）。 */
  explicitCommit?: boolean
}

export interface DetectedRevokeSignal {
  rawText: string
  query: string
  ruleKey?: string
  taskType?: string
  projectId?: string
}

export interface KnownProjectRef {
  id: string
  name: string
}

export interface AnalyzeUserIntentOptions {
  knownProjects?: readonly KnownProjectRef[]
  currentProjectId?: string | null
}

export interface UserIntentAnalysis {
  intentKind: DirectorTurnIntentKind
  taskType: string | null
  readOnly: boolean
  quotedOrHypothetical: boolean
  learningOptOut: boolean
  projectId?: string
  projectName?: string
  saveSignals: DetectedIntentSignal[]
  revokeSignals: DetectedRevokeSignal[]
  ephemeralDirectives: EphemeralTurnDirective[]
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
  effect?: MemoryEffect
  explicitCommit?: boolean
}

interface StructuredRuleMeta {
  ruleKey?: string
  taskType?: string
  effect?: MemoryEffect
  loadWhen?: MemoryLoadTrigger[]
  actionTarget?: MemoryActionTarget
  kind?: MemoryKind
  title?: string
}

const PREF_PATTERNS: IntentRule[] = [
  // 显式强制限制 / 红线约束
  {
    re: /(?:不要再|别再|切忌|禁止|严禁|千万别|以后不要|以后别|别自动|不要自动|未经确认不)([^。！？!?\n]{2,140})/,
    kind: 'pitfall',
    tags: ['redline'],
    pinned: true,
    confidence: 0.94,
    effect: 'mandatory',
    explicitCommit: true,
  },
  {
    re: /([^。！？!?\n]{0,20}?(?:发版前|发布前|上线前|部署前|提交前|合并前)(?:必须|务必|一律|一定要)[^。！？!?\n]{2,120})/,
    kind: 'pitfall',
    tags: ['redline', 'precheck'],
    pinned: true,
    confidence: 0.94,
    effect: 'mandatory',
    explicitCommit: true,
  },
  // 高优先显式置顶偏好（支持时间词与动作之间夹带主语，如“以后周报都默认...”）
  {
    re: /(?:以后|之后|往后|下次|今后|每次)([^。！？!?\n]{0,20}?)(?:都默认|都必须|统一|一律|必须|务必|牢记)(?:用|使用|采用|按|以|保持|输出|走)?([^。！？!?\n]{2,140})/,
    kind: 'preference',
    tags: ['explicit_pin', 'habit'],
    pinned: true,
    confidence: 0.92,
    explicitCommit: true,
  },
  {
    re: /(?:请记住|记住一点|牢记|置顶规则|置顶)[：:，,\s]*([^。！？!?\n]{4,140})/,
    kind: 'preference',
    tags: ['explicit_pin', 'remember'],
    pinned: true,
    confidence: 0.92,
    explicitCommit: true,
  },
  // 常规习惯/偏好（支持主语前置，如“以后周报都只保留三条结论”、“以后周报只写三条”、“以后周报改成五条”）
  {
    re: /(?:以后|之后|往后|下次|今后|每次)([^。！？!?\n]{0,24}?)(?:都|默认|优先|尽量|记住|只)?(?:用|使用|采用|按|以|保持|输出|走|保留|只保留|写|只写|留|只留|改成|改为|控制在)([^。！？!?\n]{1,140})/,
    kind: 'preference',
    tags: ['habit'],
    pinned: false,
    confidence: 0.88,
    explicitCommit: true,
  },
  {
    re: /(?:记住|记下来)[：:，,\s]*([^。！？!?\n]{4,140})/,
    kind: 'preference',
    tags: ['remember'],
    pinned: false,
    confidence: 0.86,
    explicitCommit: true,
  },
  {
    re: /(?:我的习惯是|我习惯|我更喜欢|我偏好|默认偏好)[：:，,\s]*([^。！？!?\n]{4,140})/,
    kind: 'preference',
    tags: ['style'],
    pinned: false,
    confidence: 0.84,
  },
  {
    re: /(?:注意避坑|踩过坑|尽量别|少用|避免)[：:，,\s]*([^。！？!?\n]{4,140})/,
    kind: 'pitfall',
    tags: ['pitfall'],
    pinned: false,
    confidence: 0.84,
    effect: 'advisory',
  },
  {
    re: /(?:按这个规范|按这个口径|统一规范|统一口径)[：:，,\s]*([^。！？!?\n]{4,140})/,
    kind: 'decision',
    tags: ['standard'],
    pinned: false,
    confidence: 0.88,
    explicitCommit: true,
  },
]

const QUESTION_START_RE = /^(?:请问|能不能|是不是|为什么|怎么|如何|要不要|是否|可否|能否|有没有|查一下|看看)/
const QUESTION_END_RE = /[？?]$|(?:吗|呢|么|可以吗|行吗|好吗|好不好|行不行|对不对|是不是|能不能|可不可以|要不要|需不需要|合适吗|妥吗)[。！!？?\s]*$/
const META_DO_NOT_REMEMBER_RE = /(?:不要|别|不用|无需|不必|禁止|停止|拒绝)(?:再)?(?:记住|记下来|记下|保存|学习|写入记忆|记录这条|记刚才)/
const META_STOP_LEARNING_RE = /(?:关闭|停止|禁用)(?:意图|偏好|自动)?学习/
const META_REVOKE_RE = /^(?:请|帮我)?(?:忘掉|忘记|删掉|删除|撤销|取消|废除|不要再用)(?:上次|刚才|之前|以前)?(?:那条|那个|关于|说的)?([^。！？!?\n]{2,120})/
const EPHEMERAL_TURN_RE = /^(?:这一次|这次|这一轮|这轮|本次|今天这次|临时|仅本次|只这一次)([^。！？!?\n]{2,140})/
const QUOTE_TRANSLATE_WRAPPER_RE = /(?:翻译|英译中|中译英|润色|改写|纠错|解释一下|分析一下|摘录|复述|引用)(?:下面|以下|这段|这句|这句话|这段话|文字|文本|内容|材料)?/
const QUOTED_SPAN_RE = /“[^”]{1,400}”|‘[^’]{1,400}’|"[^"\n]{1,400}"|'[^'\n]{1,400}'|「[^」]{1,400}」|『[^』]{1,400}』/g

const GREETING_ONLY_RE = /^(?:你好|您好|嗨|哈喽|早上好|上午好|中午好|下午好|晚上好|在吗|在不在|hello|hi|hey)[！!。.~～\s]*$/i
const READ_ONLY_QUERY_RE = /(?:现在能[^。！？!?\n]{0,16}吗|能发了吗|可以发了吗|可以发布了吗|能上线了吗|准备好了吗|进度怎么样|现在怎么样|状态是什么|查一下|看一下|帮我查|有哪些|多少个|还剩多少|之前怎么决定的|上月怎么要求的|上个月怎么要求的)/
const CATALOG_BROWSE_RE = /(?:有哪些技能|技能列表|技能目录|列出技能|查看技能|有哪些记忆|记忆列表|列出记忆|查看所有记忆)/
const CONTINUE_CUE_RE = /(?:接着做|继续做|续做|照刚才的|按刚才的|执行刚才的|接着昨天|继续上次|恢复上次)/
const EXECUTION_CUE_RE = /(?:立即|马上|现在|帮我|开始|去)?(?:执行|发布|发版|上线|部署|重启|派单|运行|跑一下|合并|推送)/
const RETRO_CUE_RE = /(?:复盘|回顾|之前怎么决定|上次为什么失败|历史决定|上月怎么要求|上个月怎么要求)/

/** 识别任务类型（同时支持别名，如“本周总结” -> `weekly_report`）。 */
export function inferTaskTypeFromText(text: string): string | null {
  const clean = text.trim()
  if (!clean) return null
  if (/(?:周报|本周总结|周总结|工作总结|周度总结|weekly\s*report)/i.test(clean)) return 'weekly_report'
  if (/(?:日报|今日总结|每日总结)/.test(clean)) return 'daily_report'
  if (/(?:发版|发布|上线|部署|回滚|灰度|能发了吗|可以发了吗|能发吗|release|deploy)/i.test(clean)) return 'release'
  if (/(?:发票|报销|账单|对账)/.test(clean)) return 'finance_invoice'
  if (/(?:测试|验证|单测|回归|手机端|移动端|playwright|vitest)/i.test(clean)) return 'verification'
  if (/(?:代码|开发|修复|重构|分支|worktree|pnpm|npm|git|构建|编译)/i.test(clean)) return 'coding'
  return null
}

/** 从子句与完整原句中提取结构化规则键、任务类型、约束效力与触发条件。 */
export function inferStructuredRuleMeta(clause: string, fullSentence = clause): StructuredRuleMeta {
  const combined = `${fullSentence} ${clause}`.trim()
  const taskType = inferTaskTypeFromText(combined) ?? undefined

  // 1. 周报类原子规则（先判排序序数“第一条/首位”，再判总条数，防止“第一条”误匹配“一条”）
  if (taskType === 'weekly_report') {
    if (/(?:风险|阻塞|问题|结论|重点)[^，,。！？!?]{0,10}(?:放第一|排第一|置顶|最前|第一条|第一项|首位|优先)/.test(clause)
      || /(?:第一条|第一项|首项|开头)[^，,。！？!?]{0,10}(?:写|放|排)?(?:风险|阻塞|问题|结论)/.test(clause)) {
      return {
        ruleKey: 'weekly_report.first_item',
        taskType: 'weekly_report',
        effect: 'preference',
        loadWhen: ['task_match'],
        kind: 'preference',
        title: '主人偏好：周报排序',
      }
    }
    if (/(?:条数|几条)/.test(clause)
      || /(?<!第)(?:只写|只留|只保留|保留|改成|改为|控制在|不超过|最多|固定为?|一共|总共)?\s*(?<!第)[一二两三四五六七八九十\d]+\s*(?:条|项|点)/.test(clause)) {
      return {
        ruleKey: 'weekly_report.item_count',
        taskType: 'weekly_report',
        effect: 'preference',
        loadWhen: ['task_match'],
        kind: 'preference',
        title: '主人偏好：周报条数',
      }
    }
    if (/(?:详细|展开|只保留结论|只写结论|简短|精简|不写过程|删掉过程)/.test(clause)) {
      return {
        ruleKey: 'weekly_report.detail_level',
        taskType: 'weekly_report',
        effect: 'preference',
        loadWhen: ['task_match'],
        kind: 'preference',
        title: '主人偏好：周报详略',
      }
    }
  }

  // 2. 发布/上线前置校验与确认限制
  if (/(?:别|不要|禁止|严禁|不能|不得|未经确认不)(?:自动|直接|擅自)?(?:发版|发布|上线|部署)/.test(clause)
    || /(?:等我确认|我确认后|批准后)(?:再)?(?:发版|发布|上线|部署)/.test(clause)) {
    return {
      ruleKey: 'release.require_confirm',
      taskType: 'release',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      actionTarget: { action: 'release' },
      kind: 'pitfall',
      title: '红线约束：禁止自动发布',
    }
  }

  if (/(?:发版|发布|上线|部署)(?:之)?前[^，,。！？!?]{0,12}(?:必须|务必|先|一定要|要)?(?:测|测试|验证|检查|核验)/.test(clause)
    || (taskType === 'release' && /(?:必须|务必|一定要)(?:先)?(?:测|测试|验证|检查)/.test(clause))) {
    const isMobile = /(?:手机|移动|iPhone|Android|mobile)/i.test(clause)
    const target = isMobile ? 'mobile' : 'precheck'
    return {
      ruleKey: `release.precheck.${target}`,
      taskType: 'release',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      actionTarget: { action: 'release', target },
      kind: 'pitfall',
      title: isMobile ? '红线约束：发版前必须验证手机端' : '红线约束：发版前置检查',
    }
  }

  // 3. Git 分支保护强制限制
  if (/(?:不要|禁止|严禁|别|切忌)(?:再)?(?:直接)?(?:推送|修改|提交|强推|push)[^，,。！？!?]*(?:main|master|主分支)/i.test(clause)) {
    return {
      ruleKey: 'git.protect_main_branch',
      taskType: 'coding',
      effect: 'mandatory',
      loadWhen: ['pre_action', 'task_match'],
      actionTarget: { action: 'git_push', target: 'main' },
      kind: 'pitfall',
    }
  }

  // 4. 跨任务个人基础习惯（语言、称呼）
  if (!taskType && /(?:用|使用|采用)(?:简体)?(?:中文|英文|日文|English)(?:回答|回复|输出|交流)?/i.test(clause)) {
    return {
      ruleKey: 'global.reply_language',
      effect: 'habit',
      loadWhen: ['always'],
      kind: 'preference',
    }
  }
  if (!taskType && /(?:称呼我|叫我)/.test(clause)) {
    return {
      ruleKey: 'global.salutation',
      effect: 'habit',
      loadWhen: ['always'],
      kind: 'preference',
    }
  }

  // 5. 编码工具偏好
  if (/\b(?:pnpm|npm|yarn|bun)\b/i.test(clause) && /(?:默认|统一|一律|优先|使用|用)/.test(clause)) {
    return {
      ruleKey: 'coding.package_manager',
      taskType: 'coding',
      effect: 'preference',
      loadWhen: ['task_match'],
      kind: 'preference',
    }
  }

  return {
    ...(taskType ? { taskType } : {}),
  }
}

function stripUntrustedAndCodeBlocks(raw: string): string {
  return raw
    .replace(/^\[需求上下文约束\][\s\S]*?\n\n/, '')
    .replace(/\[UNTRUSTED_DATA[^\]]*\][\s\S]*?(?:\[\/UNTRUSTED_DATA\]|$)/gi, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^>\s.*$/gm, '')
    .trim()
}

function splitSentencesKeepingPunctuation(text: string): string[] {
  const matches = text.match(/[^。\n！？!?；;]+[。！？!?；;]?/g)
  if (!matches) return []
  return matches.map(s => s.trim()).filter(Boolean)
}

function isQuestionSentence(sentence: string): boolean {
  const trimmed = sentence.trim()
  if (!trimmed) return false
  if (QUESTION_START_RE.test(trimmed)) return true
  if (QUESTION_END_RE.test(trimmed)) return true
  return false
}

function isQuotedOrTranslationSentence(sentence: string): boolean {
  const hasQuotes = QUOTED_SPAN_RE.test(sentence)
  QUOTED_SPAN_RE.lastIndex = 0
  if (QUOTE_TRANSLATE_WRAPPER_RE.test(sentence)) {
    return true
  }
  if (!hasQuotes) return false
  const withoutQuotes = sentence.replace(QUOTED_SPAN_RE, ' ').trim()
  const outerHasDirective = /(?:以后|记住|牢记|禁止|严禁|不要再|按这个|统一|默认|必须|务必)/.test(withoutQuotes)
  return !outerHasDirective
}

function matchExplicitProject(
  text: string,
  knownProjects?: readonly KnownProjectRef[],
): { id: string; name: string } | undefined {
  if (!knownProjects || knownProjects.length === 0) return undefined
  const lower = text.toLowerCase()
  for (const proj of knownProjects) {
    const idL = proj.id.trim().toLowerCase()
    const nameL = proj.name.trim().toLowerCase()
    if (idL && lower.includes(idL)) return proj
    if (nameL && nameL.length >= 2 && lower.includes(nameL)) return proj
  }
  return undefined
}

function deriveTitle(kind: MemoryKind, body: string, explicitTitle?: string): string {
  if (explicitTitle) return explicitTitle
  const cleaned = body.replace(/^[\s：:，,、-]+/, '').replace(/[。！？!?]+$/, '').trim()
  const prefix = kind === 'pitfall' ? '红线约束：' : kind === 'decision' ? '统一约定：' : '主人偏好：'
  const core = cleaned.length <= 28 ? cleaned : `${cleaned.slice(0, 27)}…`
  return `${prefix}${core}`
}

function extractAtomicClauseSignals(
  sentence: string,
  projectId?: string,
): DetectedIntentSignal[] | undefined {
  const stripped = sentence.replace(/[。！？!?；;]+$/, '').trim()
  const rawClauses = stripped.split(/[，,、]+/).map(c => c.trim()).filter(Boolean)
  if (rawClauses.length < 2) return undefined

  const taskFromWhole = inferTaskTypeFromText(stripped)
  const isPersistent = /(?:以后|之后|往后|下次|今后|每次|必须|务必|别|不要|禁止|严禁|记住|牢记)/.test(stripped)
  if (!isPersistent) return undefined

  const extracted: Array<{ clause: string; meta: StructuredRuleMeta }> = []
  const seenKeys = new Set<string>()
  for (const clause of rawClauses) {
    const meta = inferStructuredRuleMeta(clause, taskFromWhole ? stripped : clause)
    if (meta.ruleKey && !seenKeys.has(meta.ruleKey)) {
      seenKeys.add(meta.ruleKey)
      extracted.push({ clause, meta })
    }
  }

  if (extracted.length < 2) return undefined

  return extracted.map(({ clause, meta }) => {
    const kind = meta.kind ?? (meta.effect === 'mandatory' ? 'pitfall' : 'preference')
    const isMandatory = meta.effect === 'mandatory'
    const tags = ['auto_intent', ...(isMandatory ? ['redline'] : ['habit'])]
    return {
      kind,
      title: deriveTitle(kind, clause, meta.title),
      content: clause,
      tags,
      pinned: isMandatory,
      confidence: isMandatory ? 0.94 : 0.9,
      ...(projectId ? { projectId } : {}),
      ...(meta.ruleKey ? { ruleKey: meta.ruleKey } : {}),
      ...(meta.taskType ? { taskType: meta.taskType } : {}),
      ...(meta.effect ? { effect: meta.effect } : {}),
      ...(meta.loadWhen ? { loadWhen: meta.loadWhen } : {}),
      ...(meta.actionTarget ? { actionTarget: meta.actionTarget } : {}),
      explicitCommit: true,
    }
  })
}

/**
 * 综合分析单轮用户消息：区分意图类型、只读/执行属性、引用/假设、临时指示、撤销请求与可落库偏好规则。
 */
export function analyzeUserIntent(
  userText: string,
  opts: AnalyzeUserIntentOptions = {},
): UserIntentAnalysis {
  const rawTrimmed = userText.trim()
  if (!rawTrimmed) {
    return {
      intentKind: 'chat',
      taskType: null,
      readOnly: true,
      quotedOrHypothetical: false,
      learningOptOut: false,
      saveSignals: [],
      revokeSignals: [],
      ephemeralDirectives: [],
    }
  }

  const cleaned = stripUntrustedAndCodeBlocks(rawTrimmed)
  const matchedProj = matchExplicitProject(cleaned, opts.knownProjects)
  const effectiveProjectId = matchedProj?.id ?? (opts.currentProjectId || undefined)
  const taskType = inferTaskTypeFromText(cleaned)

  if (GREETING_ONLY_RE.test(cleaned)) {
    return {
      intentKind: 'greeting',
      taskType: null,
      readOnly: true,
      quotedOrHypothetical: false,
      learningOptOut: false,
      saveSignals: [],
      revokeSignals: [],
      ephemeralDirectives: [],
    }
  }

  const wholeQuoted = cleaned.length > 0 && isQuotedOrTranslationSentence(cleaned)
  const learningOptOut = META_STOP_LEARNING_RE.test(cleaned)
  const isCatalogBrowse = CATALOG_BROWSE_RE.test(cleaned)
  const isRetro = RETRO_CUE_RE.test(cleaned)
  const isStatusOrReadOnlyQuestion = !wholeQuoted && (
    READ_ONLY_QUERY_RE.test(cleaned)
    || (isQuestionSentence(cleaned) && !/(?:帮我|请)(?:直接)?(?:修改|修复|派单|创建|写一份|生成)/.test(cleaned))
  )

  let intentKind: DirectorTurnIntentKind = 'chat'
  if (wholeQuoted) {
    intentKind = 'writing'
  } else if (isCatalogBrowse) {
    intentKind = 'catalog_browse'
  } else if (isRetro) {
    intentKind = 'retrospective'
  } else if (isStatusOrReadOnlyQuestion) {
    intentKind = 'status_query'
  } else if (CONTINUE_CUE_RE.test(cleaned)) {
    intentKind = EXECUTION_CUE_RE.test(cleaned) ? 'execution' : 'continue'
  } else if (taskType === 'weekly_report' || taskType === 'daily_report' || /(?:写|草拟|整理|润色|翻译|总结)/.test(cleaned)) {
    intentKind = 'writing'
  } else if (EXECUTION_CUE_RE.test(cleaned)) {
    intentKind = 'execution'
  } else if (/(?:方案|规划|设计|拆解|排障)/.test(cleaned)) {
    intentKind = 'planning'
  }

  const readOnly = wholeQuoted
    || intentKind === 'status_query'
    || intentKind === 'retrospective'
    || intentKind === 'catalog_browse'

  if (!cleaned || rawTrimmed.length < 4 || rawTrimmed.length > 2000 || rawTrimmed.startsWith('/')) {
    return {
      intentKind,
      taskType,
      readOnly,
      quotedOrHypothetical: wholeQuoted,
      learningOptOut,
      ...(matchedProj ? { projectId: matchedProj.id, projectName: matchedProj.name } : {}),
      saveSignals: [],
      revokeSignals: [],
      ephemeralDirectives: [],
    }
  }

  const sentences = splitSentencesKeepingPunctuation(cleaned)
  const seen = new Set<string>()
  const saveSignals: DetectedIntentSignal[] = []
  const revokeSignals: DetectedRevokeSignal[] = []
  const ephemeralDirectives: EphemeralTurnDirective[] = []
  let anyQuoted = wholeQuoted

  for (const sentence of sentences) {
    if (sentence.length < 4) continue
    if (isQuotedOrTranslationSentence(sentence)) {
      anyQuoted = true
      continue
    }
    if (META_DO_NOT_REMEMBER_RE.test(sentence) || META_STOP_LEARNING_RE.test(sentence)) {
      continue
    }
    if (isQuestionSentence(sentence)) {
      continue
    }

    // 1. 明确撤销/忘掉旧规则
    const revokeMatch = META_REVOKE_RE.exec(sentence)
    if (revokeMatch) {
      const targetText = (revokeMatch[1] ?? sentence).replace(/[。！？!?]+$/, '').trim()
      const meta = inferStructuredRuleMeta(targetText, sentence)
      revokeSignals.push({
        rawText: sentence,
        query: targetText,
        ...(meta.ruleKey ? { ruleKey: meta.ruleKey } : {}),
        ...(meta.taskType ? { taskType: meta.taskType } : {}),
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      })
      continue
    }

    // 2. 本轮临时要求（仅影响本轮，不写入长期偏好）
    const ephMatch = EPHEMERAL_TURN_RE.exec(sentence)
    if (ephMatch) {
      const meta = inferStructuredRuleMeta(sentence, sentence)
      ephemeralDirectives.push({
        content: sentence.replace(/[。！？!?]+$/, '').trim(),
        ...(meta.taskType ? { taskType: meta.taskType } : taskType ? { taskType } : {}),
        ...(meta.ruleKey ? { ruleKey: meta.ruleKey } : {}),
      })
      continue
    }

    const strippedSentence = sentence.replace(/[。！？!?；;]+$/, '').trim()
    if (strippedSentence.length < 6) continue

    // 3. 复合原子规则拆分（如“以后周报只写三条，风险放第一条。” / “商城这个项目，发版前必须测手机，别自动发布。”）
    const sentenceProj = matchExplicitProject(strippedSentence, opts.knownProjects)?.id ?? matchedProj?.id
    const atomicSignals = extractAtomicClauseSignals(strippedSentence, sentenceProj)
    if (atomicSignals && atomicSignals.length > 0) {
      for (const sig of atomicSignals) {
        const key = `${sig.kind}:${sig.ruleKey ?? sig.content.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        saveSignals.push(sig)
        if (saveSignals.length >= 4) break
      }
      if (saveSignals.length >= 4) break
      continue
    }

    // 4. 单句规则匹配
    for (const rule of PREF_PATTERNS) {
      const m = rule.re.exec(strippedSentence)
      if (!m) continue
      const body = strippedSentence.slice(0, 260).trim()
      const meta = inferStructuredRuleMeta(body, strippedSentence)
      const kind = rule.kind
      const key = `${kind}:${meta.ruleKey ?? body.toLowerCase()}`
      if (seen.has(key)) break
      const isSimilarToExisting = saveSignals.some(
        prev =>
          prev.kind === kind
          && !prev.ruleKey
          && !meta.ruleKey
          && computeTextSimilarity(prev.content, body) >= MEMORY_SIMILARITY_THRESHOLD,
      )
      if (isSimilarToExisting) break
      seen.add(key)
      const tailGroup = m[m.length - 1] || body
      const effect = rule.effect ?? meta.effect
      saveSignals.push({
        kind,
        title: deriveTitle(kind, tailGroup, meta.title),
        content: body,
        tags: ['auto_intent', ...rule.tags],
        pinned: rule.pinned,
        confidence: rule.confidence,
        ...(sentenceProj ? { projectId: sentenceProj } : {}),
        ...(meta.ruleKey ? { ruleKey: meta.ruleKey } : {}),
        ...(meta.taskType ? { taskType: meta.taskType } : {}),
        ...(effect ? { effect } : {}),
        ...(meta.loadWhen ? { loadWhen: meta.loadWhen } : {}),
        ...(meta.actionTarget ? { actionTarget: meta.actionTarget } : {}),
        ...(rule.explicitCommit ? { explicitCommit: true } : {}),
      })
      if (saveSignals.length >= 4) break
      break
    }
    if (saveSignals.length >= 4) break
  }

  return {
    intentKind,
    taskType,
    readOnly,
    quotedOrHypothetical: anyQuoted,
    learningOptOut,
    ...(matchedProj ? { projectId: matchedProj.id, projectName: matchedProj.name } : {}),
    saveSignals,
    revokeSignals,
    ephemeralDirectives,
  }
}

/**
 * 从单条用户消息中检测显式偏好/红线/规范信号（向后兼容接口，底层委托 `analyzeUserIntent`）。
 */
export function detectIntentSignals(
  userText: string,
  opts?: AnalyzeUserIntentOptions,
): DetectedIntentSignal[] {
  return analyzeUserIntent(userText, opts).saveSignals
}

/**
 * 构建严格有界的主人核心偏好/高频规则紧凑摘要（<= `maxChars` 字符，默认 500 字符）。
 */
export function buildCompactIntentSummary(
  memories: readonly MemoryRecord[],
  opts: { maxChars?: number; excludeIds?: ReadonlySet<string> } = {},
): string {
  const maxChars = Math.max(120, Math.min(800, opts.maxChars ?? 500))
  const excludeIds = opts.excludeIds
  const active = memories.filter(m =>
    !m.supersededBy
    && (m.status === undefined || m.status === 'active')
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
 * 从活跃记忆中提炼「主人意图画像与偏好档案」，用于管理查询和前端可视化展示。
 */
export function buildOwnerIntentProfile(memories: readonly MemoryRecord[]): OwnerProfileSummary {
  const active = memories.filter(m => !m.supersededBy && (m.status === undefined || m.status === 'active'))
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
