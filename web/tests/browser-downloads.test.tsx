// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserDownloads } from '../src/components/BrowserDownloads'

const receipt = { name: '周报.txt', origin: 'https://fixture.example.invalid', size: 20, sha256: 'a'.repeat(64), expiresAt: 1797200000000, id: 'file1' }
const choice = { name: '月报.pdf', origin: receipt.origin, ref: 'file2' }
const reply = (items: unknown[], choices: unknown[]) => new Response(JSON.stringify({ items, choices }), { headers: { 'content-type': 'application/json' } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
describe('浏览器文件抽屉', () => {
  it('空闲状态仅懒加载本对话文件，不触发浏览器操作，领取链接不包含站点地址', async () => {
    const fetch = vi.fn(async () => reply([receipt], []))
    vi.stubGlobal('fetch', fetch)
    render(<BrowserDownloads sessionId="a/b" />)
    expect(fetch).not.toHaveBeenCalled()
    click('浏览器文件')
    const link = await screen.findByRole('link', { name: '下载 周报.txt' })
    expect(link.getAttribute('href')).toBe('api/browser/files?sessionId=a%2Fb&id=file1')
    expect(screen.getByText(receipt.sha256)).toBeTruthy()
    expect(screen.queryByText('识别本页文件')).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('用户点击才提交当前引用，不把原始路径作为下载参数；切换会话后旧结果不再可见', async () => {
    const writes: unknown[] = []
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)))
        return reply([receipt], [])
      }
      return reply([], String(url).includes('sessionId=s1') ? [choice] : [])
    })
    const app = render(<BrowserDownloads sessionId="s1" runId="run" />)
    click('浏览器文件')
    await screen.findByText('月报.pdf')
    expect(writes).toHaveLength(0)
    click('保存到对话')
    await screen.findByText('下载 周报.txt')
    expect(writes).toEqual([{ action: 'save', sessionId: 's1', runId: 'run', ref: 'file2' }])
    app.rerender(<BrowserDownloads sessionId="s2" />)
    await screen.findByText('本对话还没有可领取的文件。')
    expect(screen.queryByText('下载 周报.txt')).toBeNull()
  })

  it('取消在途下载后重新确认状态，不直接宣称成功', async () => {
    const writes: string[] = []
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const { action } = JSON.parse(String(init.body))
        writes.push(action)
        if (action === 'save') return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error())))
      }
      return reply([], writes.length > 0 ? [] : [choice])
    })
    render(<BrowserDownloads sessionId="s1" runId="run" />)
    click('浏览器文件')
    await screen.findByText('月报.pdf')
    click('保存到对话')
    click('取消下载')
    await waitFor(() => expect(screen.queryByText('月报.pdf')).toBeNull())
    expect(writes).toEqual(['save', 'cancel'])
    expect(screen.queryByText(/已存入/)).toBeNull()
  })
})
