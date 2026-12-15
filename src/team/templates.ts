/**
 * 「幕僚长（Chief of Staff）」开箱即用主动 Routine 模板库：
 * 一键激活至 SchedulerService，支持定时晨报、日终复盘、全栈异常巡检、高管周报与收件箱分拣。
 */
import type { ScheduleActionKind, ScheduleTriggerKind } from '../shared/api-types.ts'

export interface RoutineTemplate {
  id: string
  name: string
  category: 'briefing' | 'review' | 'monitoring' | 'inbox'
  botHandle: string
  description: string
  triggerKind: ScheduleTriggerKind
  cronExpr?: string | null
  intervalSec?: number | null
  actionKind: ScheduleActionKind
  prompt: string
  allowBrowser?: boolean
}

export const CHIEF_OF_STAFF_TEMPLATES: readonly RoutineTemplate[] = [
  {
    id: 'morning-brief',
    name: '幕僚长每日晨报',
    category: 'briefing',
    botHandle: 'chief',
    description: '每天早上 08:30 自动汇总昨日工单交付、当前待审批事项、连接器今日日程与定时巡检状态，推送一页高信噪比晨报。',
    triggerKind: 'cron',
    cronExpr: '30 8 * * *',
    actionKind: 'director_prompt',
    prompt: '请以【幕僚长每日晨报】格式，查询平台概览、昨日完成与失败工单、待审批队列、定时巡检异常以及已连接 SaaS 日历/邮件关键动态，输出不超过 5 段的今日工作简报与 Top 3 优先行动建议。',
  },
  {
    id: 'evening-review',
    name: '幕僚长日终复盘',
    category: 'review',
    botHandle: 'chief',
    description: '每天 21:00 复盘当日全部任务交付、模型费用消耗、遗留阻塞项，并自动沉淀可复用经验至长期记忆库。',
    triggerKind: 'cron',
    cronExpr: '0 21 * * *',
    actionKind: 'director_prompt',
    prompt: '请执行【日终复盘】：统计今日完成工单、失败/阻塞原因与今日模型费用消耗，提炼 1-3 条值得沉淀的避坑或流程优化要点，并明确明日需优先接续的事项。',
  },
  {
    id: 'anomaly-watch',
    name: '运维哨兵异常巡检',
    category: 'monitoring',
    botHandle: 'ops',
    description: '每 30 分钟静默巡检模型熔断、通道掉线、失败工单与定时任务错误；正常时保持静默零打扰，仅发现异常时主动告警。',
    triggerKind: 'interval',
    intervalSec: 1800,
    actionKind: 'director_prompt',
    prompt: '请静默检查系统状态、模型熔断、通道连通性与最近失败工单。若全部正常请仅回复「[SILENT] 一切正常」；若发现任何故障、熔断或掉线，请详细列出根因与处置建议并立即预警。',
  },
  {
    id: 'weekly-digest',
    name: '周五高管周报与交付汇总',
    category: 'review',
    botHandle: 'secretary',
    description: '每周五 17:30 汇总本周核心成果、成本趋势与下周计划，并自动生成可下载的 Markdown + CSV 周报交付物卡片。',
    triggerKind: 'cron',
    cronExpr: '30 17 * * 5',
    actionKind: 'director_prompt',
    prompt: '请整理本周所有已交付工单、重要决策与 7 天花费统计，生成结构化周报，并调用 artifact_create 产出一份 Markdown 周报交付物卡片。',
  },
  {
    id: 'inbox-triage',
    name: '邮件与待办智能分拣',
    category: 'inbox',
    botHandle: 'secretary',
    description: '每个工作日 09:30 与 14:30 扫描已接入的连接器邮件/GitHub PR/事件收件箱，标注高优事项并起草待办清单。',
    triggerKind: 'cron',
    cronExpr: '30 9,14 * * 1-5',
    actionKind: 'director_prompt',
    prompt: '请检查当前待处理的 GitHub 评审、事件收件箱与已连接的邮箱/办公连接器动态，按【紧急需拍板 / 今日跟进 / 可延后】三级输出分拣结果。',
  },
]

export function getRoutineTemplate(id: string): RoutineTemplate | undefined {
  return CHIEF_OF_STAFF_TEMPLATES.find(t => t.id === id)
}
