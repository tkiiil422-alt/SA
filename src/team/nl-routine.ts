/**
 * 自然语言 Routine 确定性编译器（Natural Language -> Cron / Interval + ActionConfig + Bot）：
 * 支持中文/英文口语化定时描述，编译为可审阅预览并一键落盘到 SchedulerService 的标准计划任务。
 */
import { previewCronTimes } from '../scheduler/cron.ts'
import type { ScheduleActionKind, ScheduleTriggerKind } from '../shared/api-types.ts'

export interface CompiledRoutineSpec {
  name: string
  description: string
  triggerKind: ScheduleTriggerKind
  cronExpr: string | null
  intervalSec: number | null
  runAt: string | null
  actionKind: ScheduleActionKind
  botHandle: string
  actionConfig: Record<string, unknown>
  humanSchedule: string
  nextRunsPreview: string[]
}

const WEEKDAY_MAP: Record<string, number> = {
  日: 0, 天: 0, sun: 0, sunday: 0,
  一: 1, mon: 1, monday: 1,
  二: 2, tue: 2, tuesday: 2,
  三: 3, wed: 3, wednesday: 3,
  四: 4, thu: 4, thursday: 4,
  五: 5, fri: 5, friday: 5,
  六: 6, sat: 6, saturday: 6,
}

function parseClockTime(text: string): { hour: number; minute: number } {
  // 匹配 8:30 / 08:30 / 8点30 / 8点半 / 下午5点 / 晚上9点15
  const isAfternoon = /(?:下午|晚上|晚间|pm)/i.test(text)
  const colonMatch = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(text)
  if (colonMatch) {
    let h = Number(colonMatch[1])
    const m = Math.min(59, Number(colonMatch[2]))
    if (isAfternoon && h >= 1 && h <= 11) h += 12
    return { hour: Math.min(23, Math.max(0, h)), minute: Math.max(0, m) }
  }
  const cnMatch = /(\d{1,2})\s*点\s*(?:(半)|(\d{1,2})\s*分?)?/.exec(text)
  if (cnMatch) {
    let h = Number(cnMatch[1])
    const m = cnMatch[2] ? 30 : cnMatch[3] ? Math.min(59, Number(cnMatch[3])) : 0
    if (isAfternoon && h >= 1 && h <= 11) h += 12
    return { hour: Math.min(23, Math.max(0, h)), minute: Math.max(0, m) }
  }
  if (/早[上晨]|晨报/.test(text)) return { hour: 8, minute: 30 }
  if (/中午|午间/.test(text)) return { hour: 12, minute: 0 }
  if (/晚[上间]|日终|复盘/.test(text)) return { hour: 21, minute: 0 }
  return { hour: 9, minute: 0 }
}

function detectBotHandle(text: string): string {
  const mention = /@([a-zA-Z0-9_\u4e00-\u9fa5-]{2,20})/.exec(text)
  if (mention?.[1]) {
    const raw = mention[1].toLowerCase()
    if (raw === '幕僚长' || raw === 'chief') return 'chief'
    if (raw === '研究员' || raw === '深度研究员' || raw === 'researcher') return 'researcher'
    if (raw === '工程专家' || raw === '工程师' || raw === 'engineer') return 'engineer'
    if (raw === '运维哨兵' || raw === '运维' || raw === 'ops') return 'ops'
    if (raw === '私人秘书' || raw === '秘书' || raw === 'secretary') return 'secretary'
    return raw
  }
  if (/运维|告警|健康|巡检服务器|熔断/.test(text)) return 'ops'
  if (/调研|浏览器|比价|新闻|抓取|监控网页/.test(text)) return 'researcher'
  if (/周报|邮件|日历|纪要|待办/.test(text)) return 'secretary'
  if (/代码|工单|重构|测试|构建/.test(text)) return 'engineer'
  return 'chief'
}

export function compileNaturalLanguageRoutine(rawText: string, now = new Date()): CompiledRoutineSpec {
  const text = rawText.trim()
  if (!text) throw new Error('请输入自然语言定时任务描述')

  const urlMatch = /https?:\/\/[^\s，。！？；、）】》」"']+/.exec(text)
  const url = urlMatch?.[0]
  const wantsBrowser = Boolean(url && /(?:浏览器|网页|打开|巡检|抓取|登录|截图|页面|browser)/i.test(text))
  const wantsHttpWatch = Boolean(url && !wantsBrowser && /(?:http|接口|状态码|健康检查|ping|监控地址)/i.test(text))
  const wantsTicket = /(?:派单|建工单|执行代码|跑测试|dispatch)/i.test(text)

  const actionKind: ScheduleActionKind = wantsBrowser
    ? 'browser_routine'
    : wantsHttpWatch
      ? 'http_watch'
      : wantsTicket
        ? 'dispatch_ticket'
        : 'director_prompt'

  const botHandle = detectBotHandle(text)

  let triggerKind: ScheduleTriggerKind = 'cron'
  let cronExpr: string | null = null
  let intervalSec: number | null = null
  let humanSchedule = ''

  // 1. 间隔类：每隔 N 分钟 / 每 N 小时 / every N minutes
  const intervalMatch = /每(?:隔)?\s*(\d+)\s*(秒|分钟|分|小时|时|minutes?|mins?|hours?|hrs?)/i.exec(text)
  if (intervalMatch) {
    const n = Math.max(1, Number(intervalMatch[1]))
    const unit = intervalMatch[2]!.toLowerCase()
    triggerKind = 'interval'
    if (unit.startsWith('秒')) {
      intervalSec = Math.max(30, n)
      humanSchedule = `每隔 ${intervalSec} 秒`
    } else if (unit.startsWith('分') || unit.startsWith('min')) {
      intervalSec = Math.max(60, n * 60)
      humanSchedule = `每隔 ${n} 分钟`
    } else {
      intervalSec = Math.max(3600, n * 3600)
      humanSchedule = `每隔 ${n} 小时`
    }
  } else {
    const { hour, minute } = parseClockTime(text)
    const hhmm = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    const weekdayMatch = /每(?:周|星期)(日|天|一|二|三|四|五|六)/.exec(text)
      || /every\s+(sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?)/i.exec(text)
    const monthDayMatch = /每月\s*(\d{1,2})\s*[日号]/.exec(text)

    if (weekdayMatch) {
      const dow = WEEKDAY_MAP[weekdayMatch[1]!.toLowerCase()] ?? 1
      cronExpr = `${minute} ${hour} * * ${dow}`
      humanSchedule = `每周${weekdayMatch[1]} ${hhmm}`
    } else if (monthDayMatch) {
      const dom = Math.max(1, Math.min(28, Number(monthDayMatch[1])))
      cronExpr = `${minute} ${hour} ${dom} * *`
      humanSchedule = `每月 ${dom} 日 ${hhmm}`
    } else if (/工作日|周一到周五|weekdays?/i.test(text)) {
      cronExpr = `${minute} ${hour} * * 1-5`
      humanSchedule = `每个工作日 ${hhmm}`
    } else if (/每小时|hourly/i.test(text)) {
      cronExpr = `${minute} * * * *`
      humanSchedule = `每小时第 ${minute} 分`
    } else {
      cronExpr = `${minute} ${hour} * * *`
      humanSchedule = `每天 ${hhmm}`
    }
  }

  let nextRunsPreview: string[] = []
  if (triggerKind === 'cron' && cronExpr) {
    try {
      nextRunsPreview = previewCronTimes(cronExpr, 3, now)
    } catch { nextRunsPreview = [] }
  } else if (triggerKind === 'interval' && intervalSec) {
    nextRunsPreview = [1, 2, 3].map(i => new Date(now.getTime() + intervalSec! * 1000 * i).toISOString())
  }

  const cleanTitle = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^(?:请|帮我|麻烦|每天|每周[一二三四五六日天]|工作日|每隔?\d+[分小时秒]+)\s*/g, '')
    .trim()
    .slice(0, 36) || `自动巡检（${humanSchedule}）`

  const actionConfig: Record<string, unknown> = actionKind === 'browser_routine'
    ? {
        url: url!,
        prompt: text,
        botHandle,
        notifyOnlyOnChange: /变化|变更|更新|异常|降价/.test(text),
        deliverToWechat: true,
      }
    : actionKind === 'http_watch'
      ? {
          url: url!,
          expectStatus: 200,
          detectChange: true,
          onChangePrompt: text,
        }
      : {
          prompt: text,
          botHandle,
          allowBrowser: Boolean(url),
          deliverToWechat: true,
        }

  return {
    name: cleanTitle,
    description: `自然语言托管 Routine（${humanSchedule} · 负责角色 @${botHandle}）`,
    triggerKind,
    cronExpr,
    intervalSec,
    runAt: null,
    actionKind,
    botHandle,
    actionConfig,
    humanSchedule,
    nextRunsPreview,
  }
}
