// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkbenchPage } from '../src/workbench'
import { LiveContext } from '../src/useLive'
import { DialogHost, ToastHost } from '../src/ui'

describe('R1 工作台检查器「文件」板块前端交互测试', () => {
  const origFetch = globalThis.fetch
  let requests: Array<{ url: string; method: string; body?: any }> = []
  let saveShouldConflict = false
  let withPreview = false
  let savedContents: Record<string, string> = {}

  beforeEach(() => {
    localStorage.clear()
    location.hash = '#/workbench/tk_files_1'
    requests = []
    saveShouldConflict = false
    withPreview = false
    savedContents = {
      'src/index.ts': 'export const hello = "world"\nexport const n = 1',
      'src/nested/deep.ts': 'export const deep = true\n',
      'README.md': '# 项目说明\n\n这是 **Ghosyn** 文件面板测试。',
    }

    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    Element.prototype.scrollIntoView = vi.fn()

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method || 'GET'
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url, method, body: parsedBody })

      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (url.startsWith('api/workbench/fleet')) {
        return jsonRes({
          now: '2026-12-08T12:00:00.000Z',
          slots: { used: 1, max: 4, reservedForPerson: 1 },
          runners: [
            { id: 'claude-code', name: 'Claude Code', kind: 'agent', available: true },
          ],
          items: [{
            ticketId: 'tk_files_1',
            title: 'R1 文件检查器验证工单',
            status: 'open',
            stage: 'working',
            needsPerson: false,
            runnerId: 'claude-code',
            model: 'sonnet',
            projectName: 'demo-repo',
            projectMode: 'worktree',
            diffStats: { files: 1, added: 3, removed: 1 },
            createdAt: '2026-12-08T12:00:00.000Z',
            updatedAt: '2026-12-08T12:00:00.000Z',
            costUsd: 0.02,
          }],
        })
      }
      if (url.startsWith('api/models')) return jsonRes({ default: 'p1/m', items: [] })
      if (url.startsWith('api/runners')) return jsonRes({ items: [], scripts: [] })
      if (url.startsWith('api/projects')) return jsonRes({ items: [] })
      if (url.startsWith('api/tickets/tk_files_1/activity')) return jsonRes({ items: [], last: 0 })
      if (url.startsWith('api/tickets/tk_files_1/terminal')) return jsonRes({ ticketId: 'tk_files_1', text: 'ready' })

      if (url.startsWith('api/tickets/tk_files_1/diff')) {
        return jsonRes({
          available: true,
          mode: 'worktree',
          branch: 'sa/tk_files_1',
          headSha: 'abcdef123456',
          files: [{ path: 'src/index.ts', status: 'M', additions: 3, deletions: 1 }],
          diff: 'diff --git a/src/index.ts b/src/index.ts\n@@ -1,1 +1,2 @@\n+export const n = 1',
          truncated: false,
          reviews: [],
        })
      }

      if (url.startsWith('api/tickets/tk_files_1/files/tree')) {
        const u = new URL(url, 'http://localhost')
        const scope = u.searchParams.get('scope') || 'project'
        const path = u.searchParams.get('path') || ''
        if (scope === 'output') {
          return jsonRes({
            scope: 'output',
            availableScopes: ['project', 'workspace', 'output'],
            rootLabel: '产出',
            path,
            items: [
              { name: 'report.md', path: 'report.md', kind: 'file', size: 120, mtime: '2026-12-08T12:00:00.000Z', ext: 'md' },
            ],
            truncated: false,
          })
        }
        if (path === 'src/nested') {
          return jsonRes({
            scope,
            availableScopes: ['project', 'workspace', 'output'],
            rootLabel: '项目 · demo-repo',
            path: 'src/nested',
            items: [
              { name: 'deep.ts', path: 'src/nested/deep.ts', kind: 'file', size: 32, mtime: '2026-12-08T12:00:00.000Z', ext: 'ts' },
            ],
            truncated: false,
          })
        }
        if (path === 'src') {
          return jsonRes({
            scope,
            availableScopes: ['project', 'workspace', 'output'],
            rootLabel: '项目 · demo-repo',
            path: 'src',
            items: [
              { name: 'nested', path: 'src/nested', kind: 'dir', size: 0, mtime: '2026-12-08T12:00:00.000Z', hasChildren: true },
              { name: 'index.ts', path: 'src/index.ts', kind: 'file', size: 64, mtime: '2026-12-08T12:00:00.000Z', ext: 'ts' },
            ],
            truncated: false,
          })
        }
        return jsonRes({
          scope,
          availableScopes: ['project', 'workspace', 'output'],
          rootLabel: '项目 · demo-repo',
          path: '',
          items: [
            { name: 'src', path: 'src', kind: 'dir', size: 0, mtime: '2026-12-08T12:00:00.000Z', hasChildren: true },
            { name: 'node_modules', path: 'node_modules', kind: 'dir', size: 0, mtime: '2026-12-08T12:00:00.000Z', hasChildren: true, ignored: true },
            { name: 'README.md', path: 'README.md', kind: 'file', size: 48, mtime: '2026-12-08T12:00:00.000Z', ext: 'md' },
            { name: 'logo.png', path: 'logo.png', kind: 'file', size: 512, mtime: '2026-12-08T12:00:00.000Z', ext: 'png' },
            { name: 'archive.bin', path: 'archive.bin', kind: 'file', size: 1024, mtime: '2026-12-08T12:00:00.000Z', ext: 'bin' },
          ],
          truncated: false,
        })
      }

      if (url.startsWith('api/tickets/tk_files_1/files/content') && method === 'GET') {
        const u = new URL(url, 'http://localhost')
        const path = u.searchParams.get('path') || ''
        if (path === 'logo.png') {
          return jsonRes({
            ok: true,
            kind: 'image',
            path: 'logo.png',
            size: 512,
            mime: 'image/png',
            rawUrl: 'api/tickets/tk_files_1/files/content?scope=project&path=logo.png&raw=1',
            downloadUrl: 'api/tickets/tk_files_1/files/content?scope=project&path=logo.png&download=1',
            mtime: '2026-12-08T12:00:00.000Z',
          })
        }
        if (path === 'archive.bin') {
          return jsonRes({
            ok: true,
            kind: 'binary',
            path: 'archive.bin',
            size: 1024,
            mime: 'application/octet-stream',
            downloadUrl: 'api/tickets/tk_files_1/files/content?scope=project&path=archive.bin&download=1',
            mtime: '2026-12-08T12:00:00.000Z',
          })
        }
        return jsonRes({
          ok: true,
          kind: 'text',
          path,
          size: (savedContents[path] ?? '').length,
          mime: 'text/plain; charset=utf-8',
          language: path.endsWith('.md') ? 'markdown' : 'typescript',
          content: savedContents[path] ?? `// ${path}`,
          truncated: false,
          mtime: '2026-12-08T12:00:00.000Z',
        })
      }

      if (url === 'api/tickets/tk_files_1/files/content' && method === 'PUT') {
        if (saveShouldConflict) {
          return jsonRes({ error: 'conflict', message: '文件已被其他操作修改，请刷新最新内容。' }, 409)
        }
        savedContents[parsedBody.path] = parsedBody.content
        return jsonRes({
          ok: true,
          path: parsedBody.path,
          size: parsedBody.content.length,
          mtime: '2026-12-08T12:05:00.000Z',
        })
      }

      if (url.startsWith('api/tickets/tk_files_1')) {
        return jsonRes({
          id: 'tk_files_1',
          title: 'R1 文件检查器验证工单',
          status: 'open',
          runnerId: 'claude-code',
          project: { id: 'p_demo', name: 'demo-repo', preparing: false, mode: 'worktree' },
          prompt: { text: '检查项目文件', at: '2026-12-08T12:00:00.000Z' },
          inputs: [],
          deliverables: [],
          previews: withPreview ? [{ port: 9080, title: '测试网页', url: '/preview/tk_files_1/9080/', active: true }] : [],
        })
      }

      return jsonRes({})
    }) as typeof fetch
  })

  afterEach(() => {
    cleanup()
    globalThis.fetch = origFetch
  })

  it('支持检查器「文件」Tab 懒加载目录树、打开各类文件、受控保存/409冲突与插入 @路径 到对话', async () => {
    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_files_1' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    // 1. 展开右侧检查器并验证 4 Tab（终端 / Diff / 文件 / 预览）
    fireEvent.click(await screen.findByRole('button', { name: '检查器' }))
    expect(document.querySelector('.wb-inspector__tabs.is-4tabs')).toBeTruthy()
    const filesTab = screen.getByRole('tab', { name: '文件' })
    fireEvent.click(filesTab)

    // 2. 初始仅请求根目录 tree（懒加载），未展开 src 前不请求 path=src
    expect(await screen.findByRole('treeitem', { name: /README\.md/ })).toBeTruthy()
    expect(requests.some(r => r.url.includes('files/tree') && r.url.includes('path=src'))).toBe(false)
    expect(screen.getByRole('tab', { name: '项目目录' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '工作区' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '产出' })).toBeTruthy()

    // 3. 点击展开 src 目录 -> 懒加载 path=src，点击 index.ts 打开代码视图
    fireEvent.click(screen.getByRole('treeitem', { name: /src/ }))
    const indexItem = await screen.findByRole('treeitem', { name: /index\.ts/ })
    expect(requests.some(r => r.url.includes('files/tree') && r.url.includes('path=src'))).toBe(true)

    fireEvent.click(indexItem)
    expect(await screen.findByText(/export const hello = "world"/)).toBeTruthy()

    // 4. 一键插入 @src/index.ts 到工作台输入框
    fireEvent.click(screen.getByRole('button', { name: '引用 @路径' }))
    const composer = screen.getByPlaceholderText(/实时改向指令|发下一条消息/) as HTMLTextAreaElement
    expect(composer.value).toContain('@src/index.ts')

    // 5. 受控编辑保存 + 409 冲突提示
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    const editor = screen.getByLabelText('编辑文件内容') as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'export const hello = "ghosyn"\n' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const putReq = requests.find(r => r.url === 'api/tickets/tk_files_1/files/content' && r.method === 'PUT')
      expect(putReq?.body).toMatchObject({
        scope: 'project',
        path: 'src/index.ts',
        content: 'export const hello = "ghosyn"\n',
        expectedMtime: '2026-12-08T12:00:00.000Z',
      })
    })

    // 模拟 409 冲突
    saveShouldConflict = true
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByLabelText('编辑文件内容'), { target: { value: 'conflict' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByText(/文件已被其他操作修改/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // 6. 打开 Markdown、图片与二进制文件
    fireEvent.click(screen.getByRole('treeitem', { name: /README\.md/ }))
    expect(await screen.findByRole('button', { name: '渲染预览' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '渲染预览' }))
    expect(await screen.findByText('项目说明')).toBeTruthy()

    fireEvent.click(screen.getByRole('treeitem', { name: /logo\.png/ }))
    const img = await screen.findByAltText('logo.png') as HTMLImageElement
    expect(img.getAttribute('src')).toContain('raw=1')

    fireEvent.click(screen.getByRole('treeitem', { name: /archive\.bin/ }))
    expect(await screen.findByText(/二进制文件暂不支持在线文本预览/)).toBeTruthy()
  })

  it('从 Diff 面板点击文件或「在文件中查看」可联动跳转至「文件」板块并打开对应文件', async () => {
    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_files_1' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    fireEvent.click(await screen.findByRole('button', { name: '检查器' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Diff' }))

    const jumpBtn = await screen.findByRole('button', { name: '在文件中查看' })
    fireEvent.click(jumpBtn)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '文件' }).getAttribute('aria-pressed')).toBe('true')
    })
    expect(await screen.findByText(/export const hello = "world"/)).toBeTruthy()
  })

  it('打开嵌套目录文件后点击面包屑中间目录不会复位到根目录或清空已打开文件', async () => {
    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(React.Fragment, null, React.createElement(WorkbenchPage, { ticketId: 'tk_files_1' }), React.createElement(ToastHost), React.createElement(DialogHost)),
      ),
    )

    fireEvent.click(await screen.findByRole('button', { name: '检查器' }))
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))

    // 逐层展开 src -> nested -> 打开 deep.ts
    fireEvent.click(await screen.findByRole('treeitem', { name: /src/ }))
    fireEvent.click(await screen.findByRole('treeitem', { name: /nested/ }))
    const deepItem = await screen.findByRole('treeitem', { name: /deep\.ts/ })
    fireEvent.click(deepItem)

    expect(await screen.findByText(/export const deep = true/)).toBeTruthy()
    const crumbsNav = screen.getByRole('navigation', { name: '文件路径面包屑' })
    expect(crumbsNav.textContent).toContain('根目录')
    expect(crumbsNav.textContent).toContain('src')
    expect(crumbsNav.textContent).toContain('nested')
    expect(crumbsNav.textContent).toContain('deep.ts')

    const rootTreeCountBefore = requests.filter(r => {
      if (!r.url.includes('files/tree')) return false
      const u = new URL(r.url, 'http://localhost')
      return (u.searchParams.get('path') || '') === ''
    }).length

    // 点击面包屑中间目录 `src`
    const srcCrumbBtn = Array.from(crumbsNav.querySelectorAll('button')).find(btn => btn.textContent === 'src')!
    expect(srcCrumbBtn).toBeTruthy()
    fireEvent.click(srcCrumbBtn)

    // 验证未触发根目录复位，目录聚焦到 `/src`，且已打开文件 `deep.ts` 保持显示
    expect(await screen.findByText('目录：/src')).toBeTruthy()
    expect(screen.queryByText('项目目录树')).toBeNull()
    expect(screen.getByText(/export const deep = true/)).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: /index\.ts/ })).toBeTruthy()
    expect(screen.getByRole('treeitem', { name: /nested/ })).toBeTruthy()
    expect(crumbsNav.textContent).toContain('src')
    expect(crumbsNav.textContent).toContain('nested')
    expect(crumbsNav.textContent).toContain('deep.ts')

    const rootTreeCountAfter = requests.filter(r => {
      if (!r.url.includes('files/tree')) return false
      const u = new URL(r.url, 'http://localhost')
      return (u.searchParams.get('path') || '') === ''
    }).length
    expect(rootTreeCountAfter).toBe(rootTreeCountBefore)
  })

  it.each([false, true])('输入框不再显示快捷指令或预览，页面预览仍可打开（手机：%s）', async (mobile) => {
    withPreview = true
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: mobile && q.includes('max-width: 959px'), media: q, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
      removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    }))
    const { container } = render(
      <LiveContext.Provider value={{ live: true, err: '', skew: 0 }}>
        <WorkbenchPage ticketId="tk_files_1" />
      </LiveContext.Provider>,
    )
    await screen.findAllByText('R1 文件检查器验证工单')
    const footer = container.querySelector<HTMLElement>('.wb-dock')!
    expect(footer).toBeTruthy()
    if (!mobile) fireEvent.click(await screen.findByRole('button', { name: '检查器' }))
    const preview = await screen.findByRole('tab', { name: '预览 (1)' })
    expect(within(footer).queryByRole('button', { name: /快捷|预览/ })).toBeNull()
    expect(within(footer).getByRole('button', { name: /附件/ })).toBeTruthy()
    if (!mobile) {
      expect(within(footer).getByRole('button', { name: '终端日志' })).toBeTruthy()
      expect(within(footer).getByRole('button', { name: '项目文件' })).toBeTruthy()
    }
    fireEvent.click(preview)
    expect(preview.getAttribute('aria-pressed')).toBe('true')
  })

  it('移动端渲染包含「文件」的 5 视图导航栏', async () => {
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q.includes('max-width: 959px'),
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    render(
      React.createElement(
        LiveContext.Provider,
        { value: { live: true, err: '', skew: 0 } },
        React.createElement(WorkbenchPage, { ticketId: 'tk_files_1' }),
      ),
    )

    expect(await screen.findByRole('tab', { name: '对话流' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '终端' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Diff' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '文件' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '预览' })).toBeTruthy()
    expect(document.querySelector('.wb-mtabs.is-5tabs')).toBeTruthy()
  })
})
