// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiToolsPage } from '../src/tools'
import { DevEnv } from '../src/devenv'

function mockDaemon(piLauncherMode?: string, piSharedEnabled = true) {
  const calls: Array<{ path: string; body?: unknown }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url)
    calls.push({ path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    const images = piLauncherMode !== 'host' || path.includes('includePiContainer=1')
    if (path.startsWith('api/tools/status')) return Response.json({
      piLauncherMode, piSharedEnabled, tools: [], ...(images ? { piContainer: { image: 'demo', version: '1.2.3', images: [] } } : {}),
    })
    if (path.startsWith('api/devenv/status')) return Response.json({
      piLauncherMode, shared: { enabled: piSharedEnabled, buckets: [], tools: [], toolsDir: '/demo/tools' },
      hostTools: { tools: [] }, ...(images ? { image: 'demo', devImages: [] } : {}),
    })
    return Response.json({})
  }))
  return calls
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Pi launcher mode in the version and environment pages', () => {
  it('uses the host CLI page, links shared tools and excludes images from update checks', async () => {
    const calls = mockDaemon('host')
    render(<AiToolsPage />)
    await screen.findByText('宿主机 · 共用开发环境')
    expect(screen.getByRole('link', { name: /开发环境与共享缓存/ }).getAttribute('href')).toBe('#/devenv')
    expect(screen.queryByRole('tab', { name: /Pi 容器镜像/ })).toBeNull()
    expect(screen.queryByText('手动读取备用镜像')).toBeNull()
    fireEvent.click(screen.getByText('检查全部更新'))
    await waitFor(() => expect(calls).toContainEqual({ path: 'api/tools/check', body: { includePiContainer: false } }))
    expect(calls.some(c => c.path.includes('includePiContainer=1') || c.path.startsWith('api/pi/'))).toBe(false)
  })

  it('does not claim the daemon is sharing tools when shared paths were disabled', async () => {
    mockDaemon('host', false)
    const tools = render(<AiToolsPage />)
    await screen.findByText('宿主机 · 共享已关闭')
    tools.unmount()
    render(<DevEnv />)
    await screen.findByText('宿主机 · 共享已关闭')
    expect(screen.queryByText('宿主机 · 共用开发环境')).toBeNull()
    expect(screen.queryByText('当前镜像状态')).toBeNull()
  })

  it('preserves the old Pi bookmark but only inspects backups after an explicit click', async () => {
    const calls = mockDaemon('host')
    render(<AiToolsPage initialTab="pi-container" />)
    const read = await screen.findByText('手动读取备用镜像')
    expect(calls.some(c => c.path.includes('includePiContainer=1'))).toBe(false)
    fireEvent.click(read)
    await screen.findByText('备用容器镜像')
    expect(calls.some(c => c.path === 'api/tools/status?includePiContainer=1')).toBe(true)
    fireEvent.click(screen.getByText('返回宿主机工具'))
    await screen.findByText('手动读取备用镜像')
    expect(screen.queryByText('备用容器镜像')).toBeNull()
  })

  it('preserves shared cache and host toolchain without loading development images by default', async () => {
    const calls = mockDaemon('host')
    render(<DevEnv />)
    await screen.findByText('宿主机 · 共用开发环境')
    expect(screen.getByText('跨任务共享缓存与全局工具链')).toBeTruthy()
    expect(screen.getByText('宿主机 SSH 与全局编译工具链')).toBeTruthy()
    expect(screen.getByRole('link', { name: /管理备用 Pi 镜像/ }).getAttribute('href')).toBe('#/pi')
    expect(screen.queryByText('重建开发环境镜像')).toBeNull()
    expect(calls.some(c => c.path.includes('includePiContainer=1'))).toBe(false)
    fireEvent.click(screen.getByText('手动读取备用开发镜像'))
    await screen.findByText('备用镜像状态')
    expect(screen.getByText('重建开发环境镜像')).toBeTruthy()
    fireEvent.click(screen.getByText('收起备用开发镜像'))
    await screen.findByText('手动读取备用开发镜像')
    expect(screen.queryByText('重建开发环境镜像')).toBeNull()
  })

  it.each([
    ['container', '容器 · 独立 Pi 镜像'],
    ['custom', '自定义 · 未确认'],
    [undefined, '运行模式未确认'],
    ['future', '运行模式未确认'],
  ])('retains image management for %s', async (mode, label) => {
    mockDaemon(mode)
    const tools = render(<AiToolsPage />)
    await screen.findByText(label!)
    fireEvent.click(screen.getByRole('tab', { name: /Pi 容器镜像/ }))
    expect(screen.getByText('当前容器镜像')).toBeTruthy()
    tools.unmount()
    render(<DevEnv />)
    await screen.findByText(label!)
    expect(screen.getByText('当前镜像状态')).toBeTruthy()
    expect(screen.getByText('重建开发环境镜像')).toBeTruthy()
  })
})
