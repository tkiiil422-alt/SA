// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useWorkbenchDraftField } from '../src/useWorkbenchDraftField'

afterEach(cleanup)

describe('工作台草稿隔离', () => {
  it('新切换的会话无旧内容，返回旧会话找回草稿', () => {
    const { result, rerender } = renderHook(({ id }) => useWorkbenchDraftField(id, ''), { initialProps: { id: 'A' } })
    act(() => result.current[1]('尚未发送 A'))
    rerender({ id: 'B' })
    expect(result.current[0]).toBe('')
    act(() => result.current[1]('尚未发送 B'))
    rerender({ id: 'A' })
    expect(result.current[0]).toBe('尚未发送 A')
    act(() => result.current[2]('A'))
    expect(result.current[0]).toBe('')
    rerender({ id: 'B' })
    expect(result.current[0]).toBe('尚未发送 B')
  })

  it('延迟完成的附件更新与发送失败各自写回原会话', () => {
    const empty: string[] = []
    const { result, rerender } = renderHook(({ id }) => useWorkbenchDraftField(id, empty), { initialProps: { id: 'A' } })
    const lateA = result.current[1]
    rerender({ id: 'B' })
    act(() => result.current[1](['B 的附件']))
    act(() => lateA(current => [...current, 'A 的迟到回执']))
    expect(result.current[0]).toEqual(['B 的附件'])
    rerender({ id: 'A' })
    expect(result.current[0]).toEqual(['A 的迟到回执'])
  })

  it('预览版本变化时不会将旧批注带去另一页', () => {
    const { result, rerender } = renderHook(({ page }) => useWorkbenchDraftField(JSON.stringify(['ticket', page]), ''), {
      initialProps: { page: 'preview-a' },
    })
    act(() => result.current[1]('只改上半部分'))
    rerender({ page: 'preview-b' })
    expect(result.current[0]).toBe('')
    rerender({ page: 'preview-a' })
    expect(result.current[0]).toBe('只改上半部分')
  })
})
