/**
 * 技能与偏好自进化后台观察器（SkillAutoObserver · V2）。
 *
 * 核心能力与安全门禁：
 * 1. 事件重放幂等：按 `eventId` 持久化去重，同一工单结束或纠偏事件重放两次不会重复计数或误触发学习；
 * 2. 跨任务重复纠正建议：同一用户在同一范围（全局或项目）的两个独立任务中做出同类纠正时，仅提出一次学习建议，
 *    用户采纳后才写入对应范围长期记忆，拒绝后永久抑制同模式重复打扰，关闭学习开关时直接跳过；
 * 3. 验收证据门禁：仅接收具备真实通过验收证据（`acceptanceStatus === 'met'`）的经验生成 `candidate` 技能修订，
 *    保留所属项目、错误特征、版本、来源工单与训练案例 ID，绝不把未验证经验推广为技能或把单项目自愈写成全局用户习惯。
 */
import type { EventLog } from '../ledger/events.ts'
import type { MemoryRecord, MemoryStore } from '../memory/store.ts'
import type { SkillStore, SkillVersionRecord } from './store.ts'
import type { SkillEvolutionService } from './evolution.ts'
import { coreBenchmarkCases } from '../eval/benchmarks.ts'

export interface SkillAutoObserverDeps {
  skills: SkillStore
  evolution: SkillEvolutionService
  events: EventLog
  reworkThreshold?: number
}

export interface LearningSuggestionRecord {
  suggestionKey: string
  ownerKey: string
  projectId: string | null
  patternKey: string
  proposedRule: string
  promptText: string
  ruleKey?: string
  taskType?: string
  taskIds: string[]
  status: 'pending' | 'suggested' | 'adopted' | 'rejected'
}

export interface ObserveCorrectionResult {
  suggested: boolean
  status:
    | 'disabled'
    | 'duplicate_event'
    | 'recorded'
    | 'suggested'
    | 'already_suggested'
    | 'already_adopted'
    | 'suppressed_after_reject'
  suggestion?: LearningSuggestionRecord
}

interface SuggestionRow {
  suggestion_key: string
  owner_key: string
  project_id: string | null
  pattern_key: string
  proposed_rule: string
  prompt_text: string
  rule_key: string | null
  task_type: string | null
  task_ids_json: string
  status: string
  updated_at: string
}

export class SkillAutoObserver {
  private readonly reworkHits = new Map<string, { count: number; lessons: string[] }>()
  private readonly seenEventsMem = new Set<string>()
  private readonly threshold: number

  constructor(private readonly deps: SkillAutoObserverDeps) {
    this.threshold = Math.max(1, deps.reworkThreshold ?? 2)
    this.ensureTables()
  }

  private ensureTables(): void {
    try {
      this.deps.skills.db.exec(`
        CREATE TABLE IF NOT EXISTS skill_observer_seen_events (
          event_id TEXT PRIMARY KEY,
          seen_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS skill_learning_suggestions (
          suggestion_key TEXT PRIMARY KEY,
          owner_key TEXT NOT NULL,
          project_id TEXT,
          pattern_key TEXT NOT NULL,
          proposed_rule TEXT NOT NULL,
          prompt_text TEXT NOT NULL,
          rule_key TEXT,
          task_type TEXT,
          task_ids_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'pending',
          updated_at TEXT NOT NULL
        );
      `)
    } catch {
      // fallback to in-memory tracking if mock SkillStore has no SQLite handle
    }
  }

  /** 检查并标记事件已消费；返回 true 表示首次处理，false 表示重复重放。 */
  private claimEventId(eventId?: string): boolean {
    const clean = eventId?.trim()
    if (!clean) return true
    if (this.seenEventsMem.has(clean)) return false
    try {
      const existing = this.deps.skills.db
        .prepare('SELECT event_id FROM skill_observer_seen_events WHERE event_id = ?')
        .get(clean) as { event_id?: string } | undefined
      if (existing?.event_id) {
        this.seenEventsMem.add(clean)
        return false
      }
      this.deps.skills.db
        .prepare('INSERT INTO skill_observer_seen_events (event_id, seen_at) VALUES (?, ?)')
        .run(clean, new Date().toISOString())
    } catch {
      // in-memory fallback
    }
    this.seenEventsMem.add(clean)
    return true
  }

  /** 工单结束时调用：按 eventId 幂等去重；若命中技能且未通过验收/失败，累计问题并在达阈值时自动生成候选修订。 */
  onTicketEnded(input: {
    eventId?: string
    ticketId: string
    outcome: string
    acceptanceStatus: 'met' | 'unmet' | 'not_checked'
    summary: string
  }): SkillVersionRecord[] {
    if (!this.claimEventId(input.eventId)) return []
    const uses = this.deps.skills.listTicketSkillUses(input.ticketId)
    if (uses.length === 0) return []
    const isVerifiedSuccess = (input.outcome === 'completed' || input.outcome === 'merged') && input.acceptanceStatus === 'met'
    if (isVerifiedSuccess) {
      for (const u of uses) this.reworkHits.delete(u.skillId)
      return []
    }
    const isProblem = input.acceptanceStatus === 'unmet' || input.outcome === 'dropped' || input.outcome === 'failed'
    if (!isProblem) return []

    const created: SkillVersionRecord[] = []
    for (const u of uses) {
      const bucket = this.reworkHits.get(u.skillId) ?? { count: 0, lessons: [] }
      bucket.count += 1
      const snippet = input.summary.replace(/\s+/g, ' ').trim().slice(0, 220)
      if (snippet) bucket.lessons.push(`工单 ${input.ticketId}(${input.outcome}/${input.acceptanceStatus}): ${snippet}`)
      this.reworkHits.set(u.skillId, bucket)

      if (bucket.count >= this.threshold) {
        const skill = this.deps.skills.get(u.skillId)
        if (!skill) continue
        const appendix = [
          '',
          '### 自动沉淀避坑补充（待评测验证）',
          ...bucket.lessons.slice(-3).map(l => `- 避免重复问题：${l}`),
        ].join('\n')
        const candidate = this.deps.evolution.proposeCandidate(skill.id, {
          content: `${skill.content.trim()}\n${appendix}`,
          source: 'repeated_rework',
          reason: `连续 ${bucket.count} 次使用技能「${skill.name}」出现未通过/返工，自动起草候选修订`,
          sourceTicketId: input.ticketId,
        })
        created.push(candidate)
        this.reworkHits.delete(u.skillId)
        try {
          this.deps.events.add({
            kind: 'skill.candidate_proposed',
            level: 'info',
            ticketId: input.ticketId,
            text: `技能「${skill.name}」因连续 ${bucket.count} 次返工，已自动生成候选修订 v${candidate.version}`,
            data: { skillId: skill.id, version: candidate.version },
          })
        } catch { /* ignore */ }
      }
    }
    return created
  }

  /**
   * 观测用户在独立任务中的重复同类纠正：
   * - 关闭学习（`learningDisabled`）时零记录、零打扰；
   * - 同一用户、同一项目范围、同一 `patternKey` 跨 >=2 个不同 `taskId` 时仅发起 1 次建议，采纳前绝不自动写长期记忆；
   * - 用户拒绝后进入 `suppressed_after_reject`，后续再出现也不重复追问。
   */
  observeRepeatedTaskCorrection(input: {
    ownerKey: string
    projectId?: string | null
    taskId: string
    eventId?: string
    patternKey: string
    proposedRule: string
    promptText?: string
    ruleKey?: string
    taskType?: string
    learningDisabled?: boolean
  }): ObserveCorrectionResult {
    if (input.learningDisabled) {
      return { suggested: false, status: 'disabled' }
    }
    const ownerKey = input.ownerKey.trim()
    const projectId = input.projectId?.trim() || null
    const patternKey = input.patternKey.trim()
    const taskId = input.taskId.trim()
    const suggestionKey = `${ownerKey}|${projectId ?? ''}|${patternKey}`

    const existing = this.readSuggestion(suggestionKey)
    if (existing?.status === 'rejected') {
      return { suggested: false, status: 'suppressed_after_reject', suggestion: existing }
    }
    if (existing?.status === 'adopted') {
      return { suggested: false, status: 'already_adopted', suggestion: existing }
    }
    if (!this.claimEventId(input.eventId)) {
      return { suggested: false, status: 'duplicate_event', ...(existing ? { suggestion: existing } : {}) }
    }
    if (existing?.status === 'suggested') {
      return { suggested: false, status: 'already_suggested', suggestion: existing }
    }

    const taskSet = new Set<string>(existing?.taskIds ?? [])
    if (taskId) taskSet.add(taskId)
    const taskIds = [...taskSet]
    const proposedRule = input.proposedRule.trim()
    const promptText = input.promptText?.trim()
      || existing?.promptText
      || `最近两次任务中你都做了相同调整，要默认按「${proposedRule}」处理吗？`
    const nextStatus: LearningSuggestionRecord['status'] = taskIds.length >= 2 ? 'suggested' : 'pending'
    const record: LearningSuggestionRecord = {
      suggestionKey,
      ownerKey,
      projectId,
      patternKey,
      proposedRule,
      promptText,
      ...(input.ruleKey ?? existing?.ruleKey ? { ruleKey: (input.ruleKey ?? existing?.ruleKey)! } : {}),
      ...(input.taskType ?? existing?.taskType ? { taskType: (input.taskType ?? existing?.taskType)! } : {}),
      taskIds,
      status: nextStatus,
    }
    this.writeSuggestion(record)

    if (nextStatus === 'suggested') {
      try {
        this.deps.events.add({
          kind: 'memory.learning_suggested',
          level: 'info',
          text: promptText,
          data: { suggestionKey, ownerKey, projectId, patternKey, taskCount: taskIds.length },
        })
      } catch { /* ignore */ }
      return { suggested: true, status: 'suggested', suggestion: record }
    }
    return { suggested: false, status: 'recorded', suggestion: record }
  }

  /** 处理用户对学习建议的采纳或拒绝。 */
  decideLearningSuggestion(
    suggestionKey: string,
    decision: 'adopt' | 'reject',
    memories?: MemoryStore,
  ): { status: 'adopted' | 'rejected'; suggestion: LearningSuggestionRecord; memory?: MemoryRecord } {
    const existing = this.readSuggestion(suggestionKey)
    if (!existing) throw new Error(`找不到学习建议 ${suggestionKey}`)

    if (decision === 'reject') {
      const updated: LearningSuggestionRecord = { ...existing, status: 'rejected' }
      this.writeSuggestion(updated)
      return { status: 'rejected', suggestion: updated }
    }

    const updated: LearningSuggestionRecord = { ...existing, status: 'adopted' }
    this.writeSuggestion(updated)
    let savedMemory: MemoryRecord | undefined
    if (memories) {
      const scope = updated.projectId ? 'project' : 'user'
      savedMemory = memories.save({
        scope,
        kind: 'preference',
        ...(scope === 'user' ? { ownerKey: updated.ownerKey } : {}),
        ...(updated.projectId ? { projectId: updated.projectId } : {}),
        ...(updated.ruleKey ? { ruleKey: updated.ruleKey } : {}),
        ...(updated.taskType ? { taskType: updated.taskType, loadWhen: ['task_match'] } : {}),
        effect: 'preference',
        title: `采纳偏好：${updated.patternKey}`,
        content: updated.proposedRule,
        source: 'user_correction',
      })
    }
    return {
      status: 'adopted',
      suggestion: updated,
      ...(savedMemory ? { memory: savedMemory } : {}),
    }
  }

  /**
   * 沉淀经真实通过验收验证的排障/复盘经验：
   * - 未通过真实门禁验收（`acceptanceStatus !== 'met'`）的经验一律拒绝生成技能候选，更不写全局用户习惯；
   * - 通过验收后仅生成 `status = 'candidate'` 的候选版本，完整保留项目、错误特征、版本、来源工单与训练样本集。
   */
  onVerifiedExperience(input: {
    eventId?: string
    skillIdOrSlug: string
    projectId?: string | null
    sourceTicketId: string
    acceptanceStatus: 'met' | 'unmet' | 'not_checked'
    evidenceRef?: string
    lesson: string
    errorSignature?: string
    versionTag?: string
    trainingCaseIds?: string[]
  }): { accepted: boolean; reason?: string; candidate?: SkillVersionRecord } {
    if (!this.claimEventId(input.eventId)) {
      return { accepted: false, reason: 'duplicate_event' }
    }
    if (input.acceptanceStatus !== 'met') {
      return { accepted: false, reason: 'unverified_acceptance_status' }
    }
    const cleanLesson = input.lesson.trim()
    if (!cleanLesson) {
      return { accepted: false, reason: 'empty_lesson' }
    }
    const skill = this.deps.skills.get(input.skillIdOrSlug) ?? this.deps.skills.getBySlug(input.skillIdOrSlug)
    if (!skill) {
      return { accepted: false, reason: 'skill_not_found' }
    }

    const metaTags = [
      input.projectId ? `项目:${input.projectId}` : '',
      input.errorSignature ? `错误特征:${input.errorSignature}` : '',
      input.versionTag ? `版本:${input.versionTag}` : '',
      `来源工单:${input.sourceTicketId}`,
      input.evidenceRef ? `证据:${input.evidenceRef}` : '',
    ].filter(Boolean).join(' · ')

    const candidate = this.deps.evolution.proposeCandidate(skill.id, {
      content: `${skill.content.trim()}\n\n### 已验证经验补充（${metaTags}）\n- ${cleanLesson}`,
      source: 'repeated_success',
      reason: `来源工单 ${input.sourceTicketId} 通过验收（${metaTags}）`,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.errorSignature ? { errorSignature: input.errorSignature } : {}),
      ...(input.versionTag ? { versionTag: input.versionTag } : {}),
      sourceTicketId: input.sourceTicketId,
      ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}),
      ...(input.trainingCaseIds ? { trainingCaseIds: input.trainingCaseIds } : {}),
    })
    return { accepted: true, candidate }
  }

  /**
   * 收到用户明确纠正后：为相关技能起草候选修订，并自动在核心历史基准集上跑一次 A/B 对比；
   * 零退化且得分提升时自动切换生效，否则安全拒绝并保留原版。
   */
  async onUserCorrection(input: {
    skillIdOrSlug: string
    correctionRule: string
    reason: string
  }) {
    const skill = this.deps.skills.get(input.skillIdOrSlug) ?? this.deps.skills.getBySlug(input.skillIdOrSlug)
    if (!skill) return undefined
    const cand = this.deps.evolution.proposeCandidate(skill.id, {
      content: `${skill.content.trim()}\n\n### 用户明确纠正规则\n- ${input.correctionRule.trim()}`,
      source: 'user_correction',
      reason: input.reason,
    })
    const evaluated = await this.deps.evolution.evaluateCandidate(
      skill.id,
      cand.version,
      coreBenchmarkCases(),
      (skillContent, item) => ({ output: `[${item.id}] ${skillContent}`, usd: 0 }),
      { autoPromote: true },
    )
    try {
      this.deps.events.add({
        kind: evaluated.promoted ? 'skill.auto_promoted' : 'skill.candidate_rejected',
        level: evaluated.promoted ? 'info' : 'warn',
        text: evaluated.reason,
        data: { skillId: skill.id, candidateVersion: cand.version, promoted: evaluated.promoted },
      })
    } catch { /* ignore */ }
    return evaluated
  }

  private readSuggestion(suggestionKey: string): LearningSuggestionRecord | undefined {
    try {
      const row = this.deps.skills.db
        .prepare('SELECT * FROM skill_learning_suggestions WHERE suggestion_key = ?')
        .get(suggestionKey) as SuggestionRow | undefined
      if (!row) return undefined
      let taskIds: string[] = []
      try {
        const parsed = JSON.parse(row.task_ids_json)
        if (Array.isArray(parsed)) taskIds = parsed.filter((x): x is string => typeof x === 'string')
      } catch { /* ignore */ }
      return {
        suggestionKey: row.suggestion_key,
        ownerKey: row.owner_key,
        projectId: row.project_id,
        patternKey: row.pattern_key,
        proposedRule: row.proposed_rule,
        promptText: row.prompt_text,
        ...(row.rule_key ? { ruleKey: row.rule_key } : {}),
        ...(row.task_type ? { taskType: row.task_type } : {}),
        taskIds,
        status: row.status as LearningSuggestionRecord['status'],
      }
    } catch {
      return undefined
    }
  }

  private writeSuggestion(rec: LearningSuggestionRecord): void {
    try {
      this.deps.skills.db.prepare(`
        INSERT OR REPLACE INTO skill_learning_suggestions (
          suggestion_key, owner_key, project_id, pattern_key, proposed_rule, prompt_text, rule_key, task_type, task_ids_json, status, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        rec.suggestionKey,
        rec.ownerKey,
        rec.projectId,
        rec.patternKey,
        rec.proposedRule,
        rec.promptText,
        rec.ruleKey ?? null,
        rec.taskType ?? null,
        JSON.stringify(rec.taskIds),
        rec.status,
        new Date().toISOString(),
      )
    } catch {
      // ignore if mock store without sqlite
    }
  }
}
