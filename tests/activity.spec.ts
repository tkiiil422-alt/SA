import { describe, expect, it } from 'vitest'
import { ActivityLog, argsSummary, resultText } from '../src/executor/activity.ts'

describe('activity log', () => {
  it('records a tool call as one step that moves forward when it finishes, keeping its id', () => {
    let t = 0
    const log = new ActivityLog(() => new Date(Date.UTC(2026, 10, 6, 0, 0, 0, t)))
    log.record('t1', { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls -la /workspace' } })
    const started = log.list('t1')
    expect(started.items).toHaveLength(1)
    expect(started.items[0]).toMatchObject({ kind: 'tool', tool: 'bash', summary: 'ls -la /workspace', status: 'running' })
    const id = started.items[0]!.id
    t = 1500
    log.record('t1', { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a\nb\n' }] } })
    const after = log.list('t1', started.last)
    expect(after.items).toHaveLength(1)
    expect(after.items[0]).toMatchObject({ id, status: 'done', detail: 'a\nb', ms: 1500 })
    expect(after.last).toBeGreaterThan(started.last)
  })

  it('keeps what the worker said and thought, ignores deltas, and marks open tools failed at the end of a turn', () => {
    const log = new ActivityLog()
    log.record('t1', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } })
    log.record('t1', { type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '先看目录' }, { type: 'text', text: '好的，开始' }] } })
    log.record('t1', { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'a.png' } })
    log.record('t1', { type: 'agent_settled' })
    const kinds = log.list('t1').items.map(item => `${item.kind}:${item.status}`)
    expect(kinds).toEqual(['think:done', 'say:done', 'tool:error', 'turn:done'])
  })

  it('never stores image bytes and caps the log', () => {
    expect(resultText({ content: [{ type: 'text', text: 'Read image' }, { type: 'image', data: 'AAAA' }] })).toBe('Read image\n[图片]')
    expect(argsSummary({ url: 'http://x' })).toBe('http://x')
    const log = new ActivityLog()
    for (let index = 0; index < 400; index += 1) log.note('t1', `step ${index}`)
    const view = log.list('t1', 0, 300)
    expect(view.items).toHaveLength(300)
    expect(view.items.at(-1)!.summary).toBe('step 399')
    expect(log.list('other').items).toEqual([])
  })
})

import { DatabaseSync } from 'node:sqlite'
describe('ActivityLog persistence', () => {
  it('keeps steps across a restart and marks a dangling running step as error', () => {
    const db = new DatabaseSync(':memory:')
    const a = new ActivityLog(undefined, db)
    a.record('t1', { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } } as never)
    a.note('t1', 'hello')
    const b = new ActivityLog(undefined, db)
    const view = b.list('t1')
    expect(view.items.map(i => i.summary)).toEqual(['ls', 'hello'])
    expect(view.items[0]?.status).toBe('error')
    b.note('t1', 'next')
    expect(b.list('t1').last).toBeGreaterThan(view.last)
    b.forget('t1')
    expect(new ActivityLog(undefined, db).list('t1').items).toEqual([])
  })

  it('records user turns with 5s deduplication, terminal echo, diff steps, and preserves 4k+ AI replies', () => {
    let ms = 1_000
    const db = new DatabaseSync(':memory:')
    const a = new ActivityLog(() => new Date(Date.UTC(2026, 11, 8, 3, 0, 0, ms)), db)

    const u1 = a.recordUser('t_u', '请修复登录页面 404 问题并跑通单测', { mode: 'initial', runnerId: 'claude-code' })
    expect(u1).toMatchObject({ kind: 'user', phase: 'user', tool: 'initial', runnerId: 'claude-code', status: 'done' })
    expect(a.getTerminal('t_u').text).toContain('> [你] 请修复登录页面 404 问题并跑通单测')

    // 5 秒内重复同文案直接复用防重
    ms += 1_500
    const dup = a.recordUser('t_u', '  请修复登录页面 404 问题并跑通单测  ', { mode: 'steer', runnerId: 'claude-code' })
    expect(dup?.id).toBe(u1?.id)

    // 超过 5 秒后的同文案再次发言可正常落盘为新消息
    ms += 6_000
    const u2 = a.recordUser('t_u', '请修复登录页面 404 问题并跑通单测', { mode: 'follow_up', runnerId: 'claude-code' })
    expect(u2?.id).not.toBe(u1?.id)

    a.recordDiff('t_u', ['web/src/workbench.tsx', 'web/src/style.css'], '修改工作台界面', { runnerId: 'claude-code' })
    const longReply = '正文段落。'.repeat(700) // ~3500 chars > 旧 1600 限制
    a.recordSay('t_u', longReply, { runnerId: 'claude-code', model: 'claude-sonnet-4-6' })

    // 验证重启持久化后长正文未在 1600 字被截断且用户对话与 diff 完整保留
    const reloaded = new ActivityLog(undefined, db).list('t_u').items
    expect(reloaded.filter(i => i.kind === 'user')).toHaveLength(2)
    expect(reloaded.find(i => i.tool === 'file_change')?.detail).toContain('web/src/workbench.tsx')
    expect(reloaded.find(i => i.kind === 'say')?.detail?.length).toBeGreaterThan(3_000)
  })
})

describe('ActivityLog segmented terminal', () => {
  it('returns default tail chunk, supports before pagination and after incremental polling, and keeps UTF-8 intact', () => {
    const log = new ActivityLog()
    for (let i = 0; i < 60; i += 1) {
      log.appendTerminal('t_seg', `行号-${String(i).padStart(3, '0')}: 中文日志内容用于测试多字节边界对齐\n`)
    }

    // 1. 默认 tailBytes 分段拉取最新日志
    const tail = log.getTerminal('t_seg', { tailBytes: 1024 })
    expect(tail.endOffset).toBe(tail.totalBytes)
    expect(tail.startOffset).toBeGreaterThan(0)
    expect(tail.hasMore).toBe(true)
    expect(tail.text).toContain('行号-059')
    expect(tail.text).not.toContain('�')

    // 2. 向上加载更早分段（before=startOffset）
    const older = log.getTerminal('t_seg', { before: tail.startOffset, limit: 1024 })
    expect(older.endOffset).toBe(tail.startOffset)
    expect(older.startOffset).toBeLessThan(older.endOffset)
    expect(older.text).not.toContain('�')
    expect(older.text.length).toBeGreaterThan(0)

    // 3. 持续拉取直到开头
    let cursor = older.startOffset
    let hasMore = older.hasMore
    const chunks = [older.text, tail.text]
    while (hasMore && cursor > 0) {
      const prev = log.getTerminal('t_seg', { before: cursor, limit: 1024 })
      expect(prev.endOffset).toBe(cursor)
      expect(prev.text).not.toContain('�')
      chunks.unshift(prev.text)
      cursor = prev.startOffset
      hasMore = prev.hasMore
    }
    expect(hasMore).toBe(false)
    expect(cursor).toBe(0)
    const reconstructed = chunks.join('')
    expect(reconstructed).toContain('行号-000')
    expect(reconstructed).toContain('行号-059')

    // 4. 运行中增量轮询（after=endOffset）
    const idle = log.getTerminal('t_seg', { after: tail.endOffset })
    expect(idle.text).toBe('')
    expect(idle.startOffset).toBe(tail.endOffset)
    expect(idle.endOffset).toBe(tail.endOffset)

    log.appendTerminal('t_seg', '行号-060: 增量新增输出\n')
    const delta = log.getTerminal('t_seg', { after: tail.endOffset })
    expect(delta.text).toBe('行号-060: 增量新增输出\n')
    expect(delta.startOffset).toBe(tail.endOffset)
    expect(delta.endOffset).toBeGreaterThan(tail.endOffset)
    expect(delta.totalBytes).toBe(delta.endOffset)
  })

  it('trims oldest bytes cleanly when exceeding ring buffer cap and tracks baseOffset', () => {
    const log = new ActivityLog()
    const line = `${'A'.repeat(1000)}\n`
    for (let i = 0; i < 300; i += 1) {
      log.appendTerminal('t_big', `${String(i).padStart(4, '0')}:${line}`)
    }
    const view = log.getTerminal('t_big', { tailBytes: 4096 })
    expect(view.totalBytes).toBeGreaterThan(256 * 1024)
    expect(view.endOffset).toBe(view.totalBytes)
    expect(view.text).toContain('0299:')
    expect(view.hasMore).toBe(true)

    // 读取超过被裁剪基准之前的 offset 不会报错且返回 hasMore=false
    const oldest = log.getTerminal('t_big', { before: 10, limit: 1024 })
    expect(oldest.text).toBe('')
    expect(oldest.hasMore).toBe(false)
  })
})
