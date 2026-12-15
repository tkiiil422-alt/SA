/**
 * 桌面级 GUI 自动化插件（Desktop Computer Use Plugin）：
 * - HTTP API：`/api/desktop/status`、`/api/desktop/toggle`、`/api/desktop/windows`、`/api/desktop/screenshot`、`/api/desktop/action`
 * - Director 工具：`desktop_status` / `desktop_windows` / `desktop_screenshot`（只读查询）+ `desktop_action`（高危二次确认）
 */
import type { EventLog } from '../ledger/events.ts'
import type { SubsystemPlugin } from '../plugins/types.ts'
import { DesktopAutomationService, type DesktopActionInput, type DesktopDriver } from './computer-use.ts'

export function createDesktopPlugin(deps: {
  isPaused: () => boolean
  events: EventLog
  enabled?: boolean
  driver?: DesktopDriver
}): { plugin: SubsystemPlugin; service: DesktopAutomationService } {
  const service = new DesktopAutomationService({
    enabled: deps.enabled,
    isPaused: deps.isPaused,
    driver: deps.driver,
  })

  const plugin: SubsystemPlugin = {
    id: 'desktop-computer-use',
    name: '桌面级 GUI 自动化（Computer Use）',
    description: '受控非浏览器桌面截屏、窗口列举与键鼠操作（显式授权开启 + 高危审批保护 + 敏感输入与危险快捷键拦截）。',
    version: '1.0.0',
    category: 'integration',
    source: 'builtin',
    routesPrefix: '/desktop',

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/desktop')) return false
      const { req, res, method, route, sendJson, parseJsonBody } = ctx

      if (route === '/desktop/status' && method === 'GET') {
        sendJson(res, 200, service.status(), { 'cache-control': 'no-store' })
        return true
      }
      if (route === '/desktop/toggle' && method === 'POST') {
        const body = (await parseJsonBody(req)) as { enabled?: boolean; killSwitch?: boolean }
        if (body?.killSwitch === true) {
          service.setKillSwitch(true)
        } else if (body?.killSwitch === false && body?.enabled === undefined) {
          service.setKillSwitch(false)
        }
        if (typeof body?.enabled === 'boolean') {
          service.setEnabled(body.enabled)
        }
        deps.events?.add({
          kind: body?.killSwitch === true ? 'desktop.kill_switch' : 'desktop.toggled',
          level: body?.killSwitch === true ? 'warn' : 'info',
          text: body?.killSwitch === true
            ? '已触发桌面级 GUI 自动化一键急停（Kill-Switch）'
            : service.status().enabled
              ? '已启用桌面级 GUI 自动化（Computer Use）'
              : '已关闭桌面级 GUI 自动化',
        })
        sendJson(res, 200, { ok: true, ...service.status() })
        return true
      }
      if (route === '/desktop/windows' && method === 'GET') {
        try {
          sendJson(res, 200, { items: await service.listWindows() })
        } catch (err) {
          sendJson(res, 400, { error: 'desktop_error', message: err instanceof Error ? err.message : String(err) })
        }
        return true
      }
      if (route === '/desktop/screenshot' && method === 'POST') {
        try {
          const shot = await service.screenshot()
          sendJson(res, 200, { ok: true, ...shot })
        } catch (err) {
          sendJson(res, 400, { error: 'desktop_error', message: err instanceof Error ? err.message : String(err) })
        }
        return true
      }
      if (route === '/desktop/action' && method === 'POST') {
        try {
          const body = (await parseJsonBody(req)) as DesktopActionInput
          const out = await service.perform(body)
          deps.events.add({ kind: 'desktop.action', level: 'info', text: `桌面 GUI 操作：${out.detail}` })
          sendJson(res, 200, out)
        } catch (err) {
          sendJson(res, 400, { error: 'desktop_error', message: err instanceof Error ? err.message : String(err) })
        }
        return true
      }
      return false
    },

    directorQueries: {
      desktop_status: () => service.status(),
      desktop_windows: async () => ({ items: await service.listWindows() }),
      desktop_screenshot: async () => {
        const shot = await service.screenshot()
        return {
          width: shot.width,
          height: shot.height,
          platform: shot.platform,
          __images: [{ mimeType: shot.mimeType, dataUrl: `data:${shot.mimeType};base64,${shot.base64}` }],
        }
      },
    },

    directorHighRiskActions: {
      desktop_action: {
        summary: args => `在宿主机桌面执行 GUI 操作：${String(args.action ?? 'unknown')}`,
        execute: async args => {
          const out = await service.perform(args as unknown as DesktopActionInput)
          deps.events.add({ kind: 'desktop.action', level: 'info', text: `桌面 GUI 确认执行：${out.detail}` })
          return out
        },
      },
    },
  }

  return { plugin, service }
}
