import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminHost } from '../src/admin/host.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import { DirectorStore } from '../src/director/store.ts'
import { DirectorService } from '../src/director/service.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import { allowedSites, siteURL } from '../src/browser/network.ts'
import type { DirectorProgressEvent } from '../src/shared/api-types.ts'

const close: Array<() => void> = []
afterEach(() => { for (const release of close.splice(0)) release() })
const site = 'https://portal.example.invalid'
const login = site + '/client.php?p=login'
const unsafeReply = '还不能确认服务器是否开通。请把控制面板的账号密码直接发给我，或者提供 SSH 登录凭据。'

function setup(
  response = unsafeReply,
  opts?: {
    channel?: 'web' | 'wechat' | 'qq' | 'feishu'
    userId?: string
    systemAutonomy?: 'confirm_all' | 'confirm_destructive' | 'full'
    confirmHighRisk?: boolean
  },
) {
  const db = new DatabaseSync(':memory:')
  const store = new DirectorStore(db)
  const channel = opts?.channel ?? 'web'
  const userId = opts?.userId ?? 'console'
  const session = store.getOrCreateSession(channel, userId)
  const config = defaultOptions({})
  config.models.providers = [{
    id: 'mock', name: 'Mock', api: 'openai-completions', baseUrl: 'http://127.0.0.1:9',
    apiKey: 'fake', sessionHeader: '', enabled: true,
    models: [{ id: 'm', label: 'M', description: '', reasoning: false, vision: false,
      contextWindow: 64000, maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } }],
  }]
  config.models.routing.worker = { provider: 'mock', model: 'm' }
  config.models.routing.assessor = { ...config.models.routing.assessor, provider: 'mock', model: 'm' }
  config.director.model = { provider: 'mock', model: 'm' }
  config.director.enabled = true
  if (opts?.systemAutonomy) config.director.systemAutonomy = opts.systemAutonomy
  if (opts?.confirmHighRisk !== undefined) config.director.confirmHighRisk = opts.confirmHighRisk
  const events: DirectorProgressEvent[] = []
  const calls = vi.fn()
  const service = new DirectorService({
    host: { overview: () => ({ paused: false, slots: { used: 0, max: 2 }, tickets: { open: 0, running: 0, needsPerson: 0 }, attentionTickets: [] }),
      listTickets: () => ({ items: [], total: 0 }) } as unknown as AdminHost,
    options: new OptionsStore(join(tmpdir(), randomUUID() + '.json'), config),
    store, ledger: new Ledger(db), events: new EventLog(db), redact: s => s,
    callTool: async (_model, request, callOpts) => {
      calls(request)
      callOpts.onReasoningDelta?.(response)
      callOpts.onTextDelta?.(response.slice(0, 13))
      callOpts.onTextDelta?.(response.slice(13))
      return { ok: true, status: 200, latencyMs: 2, text: response, toolCalls: [] }
    },
  })
  close.push(() => { service.close(); db.close() })
  const chat = (text: string) => service.chat({ sessionId: session.id, channel, userId: session.userId, text,
    browserBinding: 'fixture-only', onProgress: event => events.push(event) })
  return { chat, events, calls, history: () => JSON.stringify(store.activeMessages(session.id, 20)) }
}

describe('登录页优先人工接管', () => {
  it('仅支持精确的 ?p=login 选择器，不放宽其他地址限制', () => {
    const allow = allowedSites(site)
    expect(siteURL(login, allow, true)?.href).toBe(login)
    for (const value of [login + '&next=home', login + '#frag', login + '#', login + '?', site + '/?p=%6cogin',
      site + '/?token=value', site + '/?P=LOGIN', 'https://other.invalid/?p=login', 'https://user:pass@portal.example.invalid/?p=login']) {
      expect(siteURL(value, allow, true)).toBeUndefined()
    }
  })

  it('未开启时如实解释，不能暗示已打开或交给模型索要密码', async () => {
    const h = setup()
    const result = await h.chat('请核实 VPS 服务器是否已经开通：' + login)
    expect(result.reply).toContain('SA_BROWSER_ORIGINS')
    expect(result.reply).not.toContain('已暂停')
    expect(h.calls).not.toHaveBeenCalled()
  })

  it('登录链接夹带额外参数不能进入模型、对话历史或流式帧', async () => {
    const h = setup()
    const res = await h.chat('帮我打开 ' + login + '&token=sample-private-value')
    expect(res.reply).toContain('登录')
    expect(h.calls).not.toHaveBeenCalled()
    expect(h.history() + JSON.stringify(h.events)).not.toContain('sample-private-value')
  })

  it.each([unsafeReply, '把 SSH 密码发给我。', '请提供短信验证码，我来登录后台。', 'Send me your VPS password.',
    '把登录凭据存入密钥库，告诉我别名。'])('拦截模型索要凭据且不泄漏到 SSE：%s', async unsafe => {
    const h = setup(unsafe)
    const result = await h.chat('帮我核实服务器是否开通。')
    expect(result.reply).toContain('个人浏览器')
    expect(result.reply + h.history() + JSON.stringify(h.events)).not.toContain(unsafe)
    expect(h.events.some(ev => ev.type === 'text_delta' || ev.type === 'thought_delta')).toBe(false)
    expect(result.toolsUsed).toHaveLength(0)
  })

  it('正常的不要发送密码提醒和未授权跳转均不误触发', async () => {
    const reminder = '不要把密码发到聊天。请直接在网站登录。'
    const h = setup(reminder)
    for (const text of ['不要打开 ' + login, '解释这句话：“请登录 ' + login + '”', '如何保护登录信息？']) {
      const result = await h.chat(text)
      expect(result.reply).toBe(reminder)
      expect(result.toolsUsed).toHaveLength(0)
    }
  })

  it('严格安全模式下也不误杀本机 opencode/claude/codex CLI 官方登录指导', async () => {
    const cliGuides = [
      '目前 opencode auth list 显示 0 credentials，请在宿主机终端运行 opencode auth login 选择服务商并输入官方 API 密钥（凭据会存入 ~/.local/share/opencode/auth.json）。',
      '抱歉，刚才不是让你把密码发给我，而是让你在本机终端运行 opencode auth login 填入官方令牌。',
    ]
    for (const guide of cliGuides) {
      const h = setup(guide)
      const result = await h.chat('我说的是本机的 opencode cli')
      expect(result.reply).toBe(guide)
      expect(result.reply).not.toContain('还没有核实目标账户的状态')
    }
  })

  it('个人私聊开启「完全自主 + 免高危确认」时放开 OAuth 回调与流式输出，但群聊仍保持严格保护', async () => {
    const oauthInput = '帮我完成回调授权：https://app.example.invalid/oauth/callback?code=oauth_code_123&state=s1'
    const owner = setup(unsafeReply, {
      channel: 'wechat',
      userId: 'o9cq80_owner@im.wechat',
      systemAutonomy: 'full',
      confirmHighRisk: false,
    })
    const ownerRes = await owner.chat(oauthInput)
    expect(owner.calls).toHaveBeenCalledTimes(1)
    expect(ownerRes.reply).toBe(unsafeReply)
    expect(owner.events.some(ev => ev.type === 'text_delta')).toBe(true)

    const groupOauth = setup('ok', {
      channel: 'wechat',
      userId: 'group:wx_room_1',
      systemAutonomy: 'full',
      confirmHighRisk: false,
    })
    const groupOauthRes = await groupOauth.chat(oauthInput)
    expect(groupOauth.calls).not.toHaveBeenCalled()
    expect(groupOauthRes.reply).toContain('登录地址包含账号、临时参数或片段')

    const groupSecret = setup(unsafeReply, {
      channel: 'wechat',
      userId: 'group:wx_room_1',
      systemAutonomy: 'full',
      confirmHighRisk: false,
    })
    const groupSecretRes = await groupSecret.chat('帮我查下后台状态')
    expect(groupSecretRes.reply).toContain('个人浏览器')
    expect(groupSecretRes.reply).not.toContain(unsafeReply)
  })
})
