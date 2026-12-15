/**
 * 跨端推送与桌面自动化设置面板：
 * 1. PWA Web Push 原生系统通知订阅（读取 VAPID 公钥、注册 PushManager、提交订阅并发送测试通知）
 * 2. 桌面级 GUI 自动化（Computer Use）安全开关、急停 Kill-Switch 与实时可见窗口枚举
 * 3. Tauri 2 轻量桌面托盘壳快速说明（全局快捷键与本地目录授权）
 */
import { useState } from 'react'
import { get, post } from '../api'
import { usePoll } from '../hooks'
import { toast, useAction } from '../ui'
import '../styles/boost-features.css'

interface DesktopStatusView {
  enabled: boolean
  killSwitchActive: boolean
  platform: string
  displayAvailable: boolean
  actionCount: number
  lastActionAt?: string | null
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i)
  return out
}

export function PushAndDesktopPanel() {
  const desktopPoll = usePoll<DesktopStatusView>('api/desktop/status', 15_000)
  const subsPoll = usePoll<{ items: Array<{ id: string; endpoint: string; label?: string; createdAt: string }> }>('api/push/subscriptions', 30_000)
  const [windows, setWindows] = useState<Array<{ title: string; processName?: string; process?: string }> | null>(null)
  const [pushSupported] = useState(() => typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator)
  const { busy, run } = useAction()

  const subscribePush = () => {
    run(async () => {
      if (typeof Notification === 'undefined') throw new Error('当前浏览器不支持原生通知 API')
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') throw new Error('通知权限被拒绝，请在浏览器地址栏允许通知')
      const { publicKey } = await get<{ publicKey: string }>('api/push/vapid-public-key')
      if (!publicKey) throw new Error('后端未返回 VAPID 公钥')
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
      })
      const json = sub.toJSON()
      await post('api/push/subscribe', {
        endpoint: sub.endpoint,
        keys: json.keys,
        label: navigator.userAgent.slice(0, 60),
      })
      subsPoll.reload()
    }, '已开启 PWA 后台系统推送提醒')
  }

  const testPush = () => {
    run(async () => {
      const res = await post<{ sent?: number; failed?: number }>('api/push/test', {
        title: 'GY 智能体通知测试',
        body: '后台定时巡检、高危审批与工单完成将第一时间原生推送到此设备。',
      })
      toast(`已推送至 ${res?.sent ?? 0} 台订阅设备${res?.failed ? `（失败 ${res.failed}）` : ''}`)
    })
  }

  const toggleDesktop = (patch: { enabled?: boolean; killSwitch?: boolean }) => {
    run(async () => {
      await post('api/desktop/toggle', patch)
      desktopPoll.reload()
    }, patch.killSwitch ? '已触发桌面自动化急停' : patch.enabled ? '已开启桌面级 GUI 自动化' : '已关闭桌面级 GUI 自动化')
  }

  const listWindows = () => {
    run(async () => {
      const res = await get<{ items?: Array<{ title: string; processName?: string; process?: string }> }>('api/desktop/windows')
      setWindows(res?.items ?? [])
    })
  }

  const ds = desktopPoll.d
  const subs = subsPoll.d?.items ?? []

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <section className="boost-card" aria-label="PWA 原生推送与后台提醒">
        <div className="boost-card__head">
          <b>🔔 PWA Web Push 原生系统通知与后台提醒</b>
          <span className="boost-badge" data-tone={subs.length > 0 ? 'ok' : undefined}>已订阅设备：{subs.length}</span>
        </div>
        <p className="boost-card__desc">
          即使关闭控制台标签页或锁屏，也能通过标准 VAPID Web Push 接收定时浏览器巡检变更、高危审批请求与任务交付提醒。
        </p>
        <div className="actions">
          <button type="button" className="primary small" disabled={busy || !pushSupported} onClick={subscribePush}>
            {pushSupported ? '开启本设备系统推送' : '当前环境不支持 Service Worker 推送'}
          </button>
          <button type="button" className="ghost small" disabled={busy || subs.length === 0} onClick={testPush}>
            发送测试推送
          </button>
        </div>
      </section>

      <section className="boost-card" aria-label="桌面级 GUI 自动化 Computer Use">
        <div className="boost-card__head">
          <b>🖥️ 桌面级 GUI 自动化（Computer Use）</b>
          <span className="boost-badge" data-tone={ds?.killSwitchActive ? 'bad' : ds?.enabled ? 'ok' : undefined}>
            {ds?.killSwitchActive ? '急停已锁' : ds?.enabled ? '已启用' : '默认关闭'}
          </span>
        </div>
        <p className="boost-card__desc">
          允许 GY 智能体在受控护栏下操作非浏览器桌面应用（截屏、枚举窗口、受限键鼠交互）；系统默认关闭，并内置密码窗口自动拦截、高危快捷键禁区与一键急停 Kill-Switch。
        </p>
        {ds && (
          <div className="meta">
            运行平台：{ds.platform} · 图形会话：{ds.displayAvailable ? '可用' : '无图形界面'} · 累计动作：{ds.actionCount} 次
          </div>
        )}
        <div className="actions">
          <button
            type="button"
            className={ds?.enabled ? 'small' : 'primary small'}
            disabled={busy}
            onClick={() => toggleDesktop({ enabled: !ds?.enabled, killSwitch: false })}
          >
            {ds?.enabled ? '关闭桌面自动化' : '启用桌面自动化'}
          </button>
          <button
            type="button"
            className="danger small"
            disabled={busy}
            onClick={() => toggleDesktop({ enabled: false, killSwitch: true })}
          >
            一键急停 Kill-Switch
          </button>
          <button type="button" className="ghost small" disabled={busy} onClick={listWindows}>
            查看当前可见窗口
          </button>
        </div>
        {windows && (
          <div className="list" style={{ marginTop: 8 }}>
            {windows.length === 0
              ? <span className="meta">未检测到可见应用窗口或当前无图形界面。</span>
              : windows.slice(0, 12).map((w, idx) => (
                <div key={idx} className="row">
                  <b>{w.title}</b>
                  {(w.processName || w.process) && <span className="meta mono">{w.processName || w.process}</span>}
                </div>
              ))}
          </div>
        )}
      </section>

      <section className="boost-card" aria-label="轻量桌面托盘壳 Tauri">
        <div className="boost-card__head">
          <b>📦 Ghosyn 轻量桌面托盘壳（Tauri 2）</b>
          <span className="boost-badge">desktop/</span>
        </div>
        <p className="boost-card__desc">
          项目根目录 <code>desktop/</code> 已内置完整 Tauri 2 桌面托盘壳工程，支持系统托盘常驻、<code>Alt+Shift+Space</code> 全局快捷呼出、本地工作目录授权与快速直连当前后端服务。
        </p>
      </section>
    </div>
  )
}
