// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BrowserFormPanel } from '../src/components/BrowserFormPanel'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const owner = { sessionId: 'session', runId: 'run' }
const draft = { draftId: 'one-use', origin: 'https://fixture.example.invalid',
  path: '/feedback', fields: [{ label: '标题', text: '月报' }], expires: Date.now() + 120000 }

it.each(['apply', 'cancel'])('用户核对表单后才允许 %s，一次仅发送草稿短码', async action => {
  const api = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(draft))
  api.mockResolvedValueOnce(Response.json(draft)).mockResolvedValueOnce(Response.json({ filled: true }))
  vi.stubGlobal('fetch', api)
  const refresh = vi.fn()
  render(<BrowserFormPanel {...owner} refresh={refresh} />)
  await screen.findByText('月报')
  expect(screen.getByText(draft.origin + draft.path)).toBeTruthy()
  expect(api).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(api.mock.calls[0]![1]!.body))).toEqual({ ...owner, action: 'preview' })
  const control = screen.getByText(action === 'apply' ? '填入并接管' : '放弃草稿')
  fireEvent.click(control)
  fireEvent.click(control)
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(api).toHaveBeenCalledTimes(2)
  expect(api.mock.calls[1]![0]).toBe('api/browser/form')
  expect(JSON.parse(String(api.mock.calls[1]![1]!.body))).toEqual({ ...owner, action, draftId: draft.draftId })
})

it('提交前确认结果不明时不重放、不把网络错误正文放进组件', async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json(draft)).mockRejectedValueOnce(new Error('private-error'))
  vi.stubGlobal('fetch', api)
  render(<BrowserFormPanel {...owner} refresh={vi.fn()} />)
  fireEvent.click(await screen.findByText('填入并接管'))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('不要重复')
  expect(alert.textContent).not.toContain('private-error')
  expect(screen.queryByText('填入并接管')).toBeNull()
  expect(api).toHaveBeenCalledTimes(2)
})
