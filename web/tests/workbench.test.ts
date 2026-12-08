// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { buildConversationBlocks } from '../src/workbench'
import type { Step } from '../src/useSteps'

describe('buildConversationBlocks (Claude Desktop × ORCA timeline)', () => {
  it('merges user steps, backfills historical prompt/inputs without duplicates, and groups ORCA traces', () => {
    const steps: Step[] = [
      { id: 1, seq: 1, at: '2026-12-08T10:00:00.000Z', kind: 'user', tool: 'initial', summary: '重构工作台界面', detail: '重构工作台界面', status: 'done', runnerId: 'claude-code' },
      { id: 2, seq: 2, at: '2026-12-08T10:00:01.000Z', kind: 'think', summary: '先检查代码', detail: '先检查 web/src/workbench.tsx', status: 'done', runnerId: 'claude-code' },
      { id: 3, seq: 3, at: '2026-12-08T10:00:02.000Z', kind: 'tool', tool: 'Read', summary: 'web/src/workbench.tsx', status: 'done', ms: 400, runnerId: 'claude-code' },
      { id: 4, seq: 4, at: '2026-12-08T10:00:03.000Z', kind: 'tool', tool: 'Edit', summary: 'web/src/workbench.tsx', status: 'done', ms: 600, runnerId: 'claude-code' },
      { id: 5, seq: 5, at: '2026-12-08T10:00:04.000Z', kind: 'say', summary: '已完成首轮重构。', detail: '已完成首轮重构。', status: 'done', runnerId: 'claude-code', model: 'claude-sonnet-4-6' },
      { id: 6, seq: 6, at: '2026-12-08T10:00:10.000Z', kind: 'user', tool: 'steer', summary: '请补充移动端样式', detail: '请补充移动端样式', status: 'done', runnerId: 'claude-code' },
      { id: 7, seq: 7, at: '2026-12-08T10:00:11.000Z', kind: 'tool', tool: 'Bash', summary: 'pnpm --dir web run build', status: 'running', runnerId: 'claude-code' },
    ]

    const blocks = buildConversationBlocks({
      steps,
      // 与 step 1 相同的 prompt 不得重复生成一个用户气泡
      prompt: { text: '重构工作台界面', at: '2026-12-08T09:59:59.000Z' },
      inputs: [
        { id: 'in_hist', kind: 'text', at: '2026-12-08T10:00:08.000Z', text: 'A person sent a new instruction on this ticket: 记得保留多引擎对比按钮' },
      ],
      optimisticMsgs: [
        // 已被 step 6 同步，应自动消除；另一条未同步的乐观追问应立即可见
        { id: 'opt_dup', ticketId: 'tk1', at: '2026-12-08T10:00:09.000Z', tag: '实时改向', text: '请补充移动端样式' },
        { id: 'opt_new', ticketId: 'tk1', at: '2026-12-08T10:00:15.000Z', tag: '排队追问', text: '顺便跑一下 vitest' },
      ],
      isRunning: true,
      streamingThought: '正在输出最终验证报告',
      streamingText: '正在运行构建脚本…',
      fallbackRunnerId: 'claude-code',
    })

    const userTexts = blocks.filter(b => b.type === 'user').map(b => b.text)
    expect(userTexts).toEqual([
      '重构工作台界面',
      '记得保留多引擎对比按钮',
      '请补充移动端样式',
      '顺便跑一下 vitest',
    ])

    const traces = blocks.filter((b): b is Extract<typeof blocks[number], { type: 'trace' }> => b.type === 'trace')
    expect(traces).toHaveLength(3)
    // 第一段已完成（主动折叠态），统计包含 读 1 · 改 1
    expect(traces[0]?.active).toBe(false)
    expect(traces[0]?.counts).toEqual(expect.arrayContaining([
      { cat: 'read', label: '读', count: 1 },
      { cat: 'edit', label: '改', count: 1 },
    ]))
    // 第二段包含进行中的 Bash 工具调用
    expect(traces[1]?.active).toBe(true)
    expect(traces[1]?.counts).toEqual(expect.arrayContaining([{ cat: 'term', label: '命令', count: 1 }]))
    // 第三段紧接用户最新排队消息，展示实时思考流
    expect(traces[2]?.active).toBe(true)
    expect(traces[2]?.liveThought).toBe('正在输出最终验证报告')

    const replies = blocks.filter((b): b is Extract<typeof blocks[number], { type: 'assistant' }> => b.type === 'assistant')
    expect(replies).toHaveLength(2)
    expect(replies[0]?.text).toBe('已完成首轮重构。')
    expect(replies[1]).toMatchObject({ text: '正在运行构建脚本…', live: true })
  })

  it('backfills historical tickets that predate kind=user activity steps', () => {
    const blocks = buildConversationBlocks({
      steps: [
        { id: 10, seq: 10, at: '2026-12-07T08:01:00.000Z', kind: 'tool', tool: 'bash', summary: 'ls -la', status: 'done', ms: 120 },
        { id: 11, seq: 11, at: '2026-12-07T08:01:05.000Z', kind: 'say', summary: '目录查看完成', detail: '目录查看完成', status: 'done' },
      ],
      prompt: { text: '检查旧工单工作区目录', at: '2026-12-07T08:00:50.000Z' },
      inputs: [],
      isRunning: false,
    })

    expect(blocks.map(b => b.type)).toEqual(['user', 'trace', 'assistant'])
    expect(blocks[0]).toMatchObject({ type: 'user', tag: '初始任务', text: '检查旧工单工作区目录' })
  })
})
