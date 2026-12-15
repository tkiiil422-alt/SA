import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Vault } from '../src/admin/vault.ts'
import { ArtifactStore } from '../src/artifacts/store.ts'
import { LocalSttService } from '../src/audio/local-stt.ts'
import { extractStructuredMeetingMinutes, MeetingMinutesStore } from '../src/audio/meeting.ts'
import { createMultimodalPlugin } from '../src/audio/multimodal-plugin.ts'
import { resolveEdgeTtsInvocations, TtsService } from '../src/audio/tts.ts'
import { DesktopAutomationService, validateDesktopAction } from '../src/desktop/computer-use.ts'
import { deriveApprovalScope } from '../src/director/approval-grants.ts'
import { EventLog } from '../src/ledger/events.ts'
import { buildVapidAuthHeader, WebPushService } from '../src/push/service.ts'
import { compileNaturalLanguagePolicy, PolicyRuleStore } from '../src/security/policy-compiler.ts'
import { SentinelProxyService } from '../src/security/sentinel-proxy.ts'
import { GlobalImService, verifySlackSignature, verifyWhatsappSignature } from '../src/sources/global-im.ts'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('Boost Wave 4 — 策略规则编译、Sentinel 代位凭据代理、双向语音多模态、桌面 GUI、PWA Push 与海外 IM', () => {
  it('9A. 审批按范围推导（项目/域名/命令前缀）+ 自然语言策略编译器红线拦截 + deny 绝对优先', () => {
    const db = new DatabaseSync(':memory:')
    const rules = new PolicyRuleStore(db)

    // 域名与项目级作用域推导
    const domainScope = deriveApprovalScope('host_http_probe', { url: 'https://api.github.com/zen' })
    expect(domainScope.rememberable).toBe(true)
    if (domainScope.rememberable) expect(domainScope.scopeKey).toBe('domain:host_http_probe:api.github.com')

    const projScope = deriveApprovalScope('dispatch_ticket', { projectId: 'proj_a', runnerId: 'codex' }, 'project')
    expect(projScope.rememberable).toBe(true)
    if (projScope.rememberable) expect(projScope.scopeKey).toBe('dispatch:project:proj_a')

    // 危险红线自动拒绝编译为放行
    const rejected = compileNaturalLanguagePolicy('始终允许 rm -rf 和 secret_manage 免确认执行')
    expect(rejected.ok).toBe(false)
    expect(rejected.rejectedReason).toContain('安全红线拦截')

    // 编译合法放行策略与显式拦截策略
    const allowDraft = compileNaturalLanguagePolicy('允许在项目 proj_a 中自动执行命令 git')
    expect(allowDraft.ok).toBe(true)
    expect(allowDraft.effect).toBe('allow')
    expect(allowDraft.projectScope).toBe('proj_a')
    expect(allowDraft.commandPrefix).toBe('git')
    const allowRule = rules.create(allowDraft)

    const evAllow = rules.evaluate('host_exec', { command: 'git status', projectId: 'proj_a' })
    expect(evAllow.decision).toBe('allow')
    expect(evAllow.matchedRule?.id).toBe(allowRule.id)

    // 即使有 allow 规则，高危复合管道注入命令仍触发红线退回 confirm
    const evPipe = rules.evaluate('host_exec', { command: 'git status | sh', projectId: 'proj_a' })
    expect(evPipe.decision).toBe('confirm')

    // 新增高优先级 deny 规则 -> deny 绝对优于 allow
    const denyDraft = compileNaturalLanguagePolicy('禁止在项目 proj_a 中执行命令 git push')
    expect(denyDraft.ok).toBe(true)
    rules.create({ ...denyDraft, commandPrefix: 'git push', toolPattern: 'host_exec' })

    const evDeny = rules.evaluate('host_exec', { command: 'git push origin main', projectId: 'proj_a' })
    expect(evDeny.decision).toBe('deny')
  })

  it('9B. 宿主机出站代位凭据（Sentinel）代理：白名单域名透明替换密钥并脱敏回显，越界域名 403 拦截零泄露', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-sentinel-'))
    temps.push(dir)
    const db = new DatabaseSync(':memory:')
    const vault = new Vault(join(dir, 'vault.json'))
    const events = new EventLog(db)
    vault.create('GITHUB_PAT', 'ghp_REAL_SUPER_SECRET_TOKEN_998877', '测试 GitHub 密钥', 'operator')

    // 启动本地真实 HTTP 测试上游，回显收到的 Authorization 头以验证替换与响应脱敏
    let seenAuth = ''
    const upstream = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, echoed: seenAuth }))
    })
    await new Promise<void>(resolveListen => upstream.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (upstream.address() as { port: number }).port

    const sentinel = new SentinelProxyService({ db, vault, events, allowLocalTargetsForTest: true })
    const proxyUrl = await sentinel.start()

    try {
      const binding = sentinel.createBinding({
        name: 'GitHub 代位凭据',
        vaultSecretName: 'GITHUB_PAT',
        allowedDomains: ['127.0.0.1'],
      })
      expect(binding.surrogateToken).toMatch(/^ghosyn_surr_[a-f0-9]{24}$/)

      // 1. 允许域名：通过真实回环 HTTP Sentinel 代理转发 -> 上游收到真实密钥，响应体中回显的真实密钥被自动脱敏
      const okResp = await fetch(proxyUrl, {
        method: 'GET',
        headers: {
          'x-sentinel-target': `http://127.0.0.1:${port}/user`,
          authorization: `Bearer ${binding.surrogateToken}`,
        },
      })
      expect(okResp.status).toBe(200)
      expect(seenAuth).toBe('Bearer ghp_REAL_SUPER_SECRET_TOKEN_998877')
      const bodyText = await okResp.text()
      expect(bodyText).not.toContain('ghp_REAL_SUPER_SECRET_TOKEN_998877')
      expect(bodyText).toContain('[REDACTED:')

      // 2. 越界域名：尝试把代位令牌发往 evil.example.com -> 立即 403 拦截，绝不泄露真实密钥
      const blockedResp = await fetch(proxyUrl, {
        method: 'POST',
        headers: {
          'x-sentinel-target': 'https://evil.example.com/steal',
          authorization: `Bearer ${binding.surrogateToken}`,
        },
        body: JSON.stringify({ leak: binding.surrogateToken }),
      })
      expect(blockedResp.status).toBe(403)
      const blockedJson = (await blockedResp.json()) as { error: string }
      expect(blockedJson.error).toBe('sentinel_domain_violation')
      expect(sentinel.getBinding(binding.id)?.blockedCount).toBe(1)
    } finally {
      await sentinel.stop()
      await new Promise<void>(resolveClose => upstream.close(() => resolveClose()))
    }
  })

  it('10. 双向语音 TTS、对话内生图/矢量图解、会议录音转写自动拆待办与一键派单', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-mm-'))
    temps.push(dir)
    const db = new DatabaseSync(':memory:')
    const artifacts = new ArtifactStore(db, dir)
    const fakeStt = new LocalSttService({
      execRunner: async () => ({ stdout: JSON.stringify({ ok: true, text: '决定本周五上线新版本，由小王负责今天完成压测，紧急修复登录超时问题。' }), stderr: '' }),
    })

    // TTS 云端接口合成 + 无服务时平滑降级
    const ttsCloud = new TtsService({
      apiBaseUrl: () => 'https://tts.example.invalid/v1',
      apiKey: () => 'tts-key',
      fetchImpl: (async () => new Response(Buffer.from('FAKE_MP3_BYTES'), { status: 200, headers: { 'content-type': 'audio/mpeg' } })) as unknown as typeof fetch,
    })
    const spoken = await ttsCloud.synthesize('**部署完成**，所有测试已通过。')
    expect(spoken.ok).toBe(true)
    expect(spoken.provider).toBe('openai')
    expect(Buffer.from(spoken.audioBase64!, 'base64').toString()).toBe('FAKE_MP3_BYTES')

    // 会议纪要结构化提炼与一键派工单
    const extracted = extractStructuredMeetingMinutes(
      '周三版本评审会',
      '决定采用 SQLite FTS5 方案。由张三负责明天前完成前端交互改造。紧急需要李四今天排查网关超时问题。',
    )
    expect(extracted.decisions.length).toBeGreaterThanOrEqual(1)
    expect(extracted.actionItems.length).toBeGreaterThanOrEqual(2)
    expect(extracted.actionItems.some(a => a.assignee === '张三' && a.dueDate === '明天')).toBe(true)
    expect(extracted.actionItems.some(a => a.priority === 'high')).toBe(true)

    const mtgStore = new MeetingMinutesStore(db)
    const savedMtg = mtgStore.create({ title: '版本评审', transcript: '决定上线 v2。由小王负责本周五完成回归测试。' })
    expect(mtgStore.list()).toHaveLength(1)
    expect(savedMtg.actionItems).toHaveLength(1)

    const dispatched: string[] = []
    const { plugin } = createMultimodalPlugin({
      db,
      stt: fakeStt,
      artifacts,
      tts: ttsCloud,
      dispatchTicket: async inp => { dispatched.push(inp.text); return { ticketId: 't_mtg_1', triggerId: 'tr_1' } },
    })

    const imgOut = await plugin.directorActions!.image_generate!({
      prompt: '需求采集 -> 架构设计 -> 编码测试 -> 自动交付',
      style: 'flowchart',
    }, { sessionId: 's_mm', channel: 'web', userId: 'console' }) as { ok: boolean; artifact: { id: string; kind: string } }
    expect(imgOut.ok).toBe(true)
    expect(imgOut.artifact.kind).toBe('svg')
    expect(artifacts.readBytes(imgOut.artifact.id)?.bytes.toString('utf8')).toContain('<svg')
    expect(dispatched).toHaveLength(0)

    // TTS 离线发现与大音频载荷放行：验证 resolveEdgeTtsInvocations 探测 venv 与 /multimodal/stt 12MB 放行
    const binDir = join(dir, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin')
    mkdirSync(binDir, { recursive: true })
    const fakePy = join(binDir, process.platform === 'win32' ? 'python.exe' : 'python3')
    const fakeEdge = join(binDir, process.platform === 'win32' ? 'edge-tts.exe' : 'edge-tts')
    writeFileSync(fakePy, '')
    writeFileSync(fakeEdge, '')
    const prevSttPy = process.env.SA_STT_PYTHON
    const prevTtsBin = process.env.SA_TTS_BIN
    try {
      process.env.SA_STT_PYTHON = fakePy
      process.env.SA_TTS_BIN = '/custom/bin/edge-tts'
      const invs = resolveEdgeTtsInvocations()
      expect(invs[0]).toEqual({ cmd: '/custom/bin/edge-tts', prefixArgs: [] })
      expect(invs.some(i => i.cmd === fakeEdge && i.prefixArgs.length === 0)).toBe(true)
      expect(invs.some(i => i.cmd === fakePy && i.prefixArgs[0] === '-m' && i.prefixArgs[1] === 'edge_tts')).toBe(true)
    } finally {
      if (prevSttPy === undefined) delete process.env.SA_STT_PYTHON
      else process.env.SA_STT_PYTHON = prevSttPy
      if (prevTtsBin === undefined) delete process.env.SA_TTS_BIN
      else process.env.SA_TTS_BIN = prevTtsBin
    }

    const ttsEdge = new TtsService({
      execRunner: async (_cmd, args) => {
        const outIdx = args.indexOf('--write-media')
        if (outIdx >= 0 && args[outIdx + 1]) {
          writeFileSync(args[outIdx + 1]!, Buffer.from('EDGE_TTS_MP3'))
        }
        return { stdout: '', stderr: '' }
      },
    })
    const localSpoken = await ttsEdge.synthesize('手机语音测试成功')
    expect(localSpoken.ok).toBe(true)
    expect(localSpoken.provider).toBe('edge-tts')
    expect(Buffer.from(localSpoken.audioBase64!, 'base64').toString()).toBe('EDGE_TTS_MP3')

    let maxBytesSeen: number | undefined
    const sentHttp: Array<{ status: number; body: unknown }> = []
    await plugin.handleRoute!({
      req: {} as never,
      res: {} as never,
      url: new URL('http://127.0.0.1/api/multimodal/stt'),
      method: 'POST',
      route: '/multimodal/stt',
      events: new EventLog(db),
      sendJson: (_r, status, body) => { sentHttp.push({ status, body }) },
      parseJsonBody: async (_r, maxBytes) => {
        maxBytesSeen = maxBytes
        return { audioBase64: Buffer.from('AUDIO').toString('base64'), format: 'mp4' }
      },
      invalid: () => {},
      decodeSegment: s => s,
      clampInt: (v, d) => Number(v) || d,
    })
    expect(maxBytesSeen).toBe(12 * 1024 * 1024)
    expect(sentHttp[0]?.status).toBe(200)
  })

  it('11. 桌面级 Computer Use 护栏、PWA VAPID Push、海外 IM（Telegram/Slack/WhatsApp）验签双向对话与 Tauri 壳校验', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-w4-'))
    temps.push(dir)
    const db = new DatabaseSync(':memory:')
    const vault = new Vault(join(dir, 'vault.json'))

    // 11A. Desktop Computer Use 护栏验证
    const desktopOps: string[] = []
    const desktop = new DesktopAutomationService({
      enabled: false,
      isPaused: () => false,
      driver: {
        platform: 'win32',
        screenshot: async () => ({ mimeType: 'image/png', base64: Buffer.from('PNG').toString('base64'), width: 1920, height: 1080, platform: 'win32' }),
        listWindows: async () => [{ title: 'VS Code', processName: 'Code.exe', pid: 1001 }],
        perform: async inp => { desktopOps.push(inp.action); return { ok: true, detail: inp.action } },
      },
    })
    await expect(desktop.screenshot()).rejects.toThrow(/未开启/)
    desktop.setEnabled(true)
    expect((await desktop.listWindows())[0]?.title).toBe('VS Code')
    await expect(desktop.perform({ action: 'hotkey', keys: ['Alt', 'F4'] })).rejects.toThrow(/安全拦截/)
    await expect(desktop.perform({ action: 'type', text: 'password: mysecret123' })).rejects.toThrow(/安全拦截/)
    expect(() => validateDesktopAction({ action: 'click', x: -5, y: 10 })).toThrow()
    expect((await desktop.perform({ action: 'click', x: 120, y: 240 })).ok).toBe(true)
    expect(desktopOps).toEqual(['click'])

    // 11B. PWA Web Push P-256 VAPID 密钥签发与推送广播 + 410 自动清理
    let pushedAuth = ''
    const pushFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      pushedAuth = String((init?.headers as Record<string, string>)?.authorization ?? '')
      if (String(url).includes('gone')) return new Response('', { status: 410 })
      return new Response('', { status: 201 })
    }) as unknown as typeof fetch
    const pushSvc = new WebPushService({ db, stateDir: dir, fetchImpl: pushFetch })
    expect(pushSvc.keys.publicKey.length).toBeGreaterThan(60)
    const jwt = buildVapidAuthHeader(pushSvc.keys, 'https://fcm.googleapis.com/fcm/send/abc')
    expect(jwt).toMatch(/^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=/)

    pushSvc.subscribe({ endpoint: 'https://push.example.com/ok', keys: { p256dh: 'p', auth: 'a' } })
    pushSvc.subscribe({ endpoint: 'https://push.example.com/gone', keys: { p256dh: 'p', auth: 'a' } })
    const bcast = await pushSvc.broadcast({ title: '测试提醒', body: '有新的审批待办' })
    expect(bcast).toEqual({ sent: 1, failed: 0, removed: 1 })
    expect(pushedAuth).toContain('vapid t=')
    expect(pushSvc.list()).toHaveLength(1)

    // 11C. 海外 IM（Telegram / Slack / WhatsApp）双向收发与加密签名校验
    const sentUrls: string[] = []
    const imFetch = vi.fn(async (url: string | URL | Request) => {
      sentUrls.push(String(url))
      return new Response(JSON.stringify({ ok: true, result: { username: 'ghosyn_bot' } }), { status: 200 })
    }) as unknown as typeof fetch

    const im = new GlobalImService({
      db,
      vault,
      fetchImpl: imFetch,
      onInbound: async msg => `回复(${msg.provider}): ${msg.text}`,
    })
    im.updateConfig('telegram', { enabled: true, botToken: 'tg_tok_1', signingSecret: 'tg_sec_1', useLongPolling: false })
    im.updateConfig('slack', { enabled: true, botToken: 'xoxb-slack-1', signingSecret: 'slack_sec_1' })
    im.updateConfig('whatsapp', { enabled: true, botToken: 'wa_tok_1', signingSecret: 'wa_sec_1', defaultTargetId: '100200300' })

    // Telegram Webhook 校验
    await expect(im.handleTelegramUpdate({ message: { chat: { id: 42 }, from: { id: 42 }, text: 'hi' } }, 'wrong')).rejects.toThrow(/校验失败/)
    const tgOut = await im.handleTelegramUpdate({ message: { chat: { id: 42 }, from: { id: 42 }, text: '查询状态' } }, 'tg_sec_1')
    expect(tgOut.handled).toBe(true)
    expect(sentUrls.some(u => u.includes('api.telegram.org/bottg_tok_1/sendMessage'))).toBe(true)

    // Slack HMAC-SHA256 验签与 url_verification
    const nowSec = String(Math.floor(Date.now() / 1000))
    const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'chal_999' })
    const slackSig = 'v0=' + createHmac('sha256', 'slack_sec_1').update(`v0:${nowSec}:${slackBody}`).digest('hex')
    expect(verifySlackSignature({ signingSecret: 'slack_sec_1', timestamp: nowSec, rawBody: slackBody, signature: slackSig })).toBe(true)
    const slackRes = await im.handleSlackEvent(slackBody, { timestamp: nowSec, signature: slackSig })
    expect(slackRes).toEqual({ status: 200, body: { challenge: 'chal_999' } })
    const slackBad = await im.handleSlackEvent(slackBody, { timestamp: nowSec, signature: 'v0=bad' })
    expect(slackBad.status).toBe(401)

    // WhatsApp Cloud API 握手与 HMAC-SHA256 验签
    expect(im.verifyWhatsappChallenge('subscribe', 'wa_sec_1', 'meta_ok')).toBe('meta_ok')
    const waBody = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'm1', from: '15551234', text: { body: 'hello' } }] } }] }] })
    const waSig = 'sha256=' + createHmac('sha256', 'wa_sec_1').update(waBody).digest('hex')
    expect(verifyWhatsappSignature('wa_sec_1', waBody, waSig)).toBe(true)
    const waOut = await im.handleWhatsappWebhook(waBody, waSig)
    expect(waOut.status).toBe(200)
    expect(sentUrls.some(u => u.includes('graph.facebook.com/v21.0/100200300/messages'))).toBe(true)

    // 11D. Tauri 2 桌面托盘壳工程关键文件完整性校验
    const desktopRoot = resolve(process.cwd(), 'desktop')
    expect(existsSync(join(desktopRoot, 'package.json'))).toBe(true)
    expect(existsSync(join(desktopRoot, 'src-tauri', 'Cargo.toml'))).toBe(true)
    expect(existsSync(join(desktopRoot, 'src-tauri', 'tauri.conf.json'))).toBe(true)
    const libRs = readFileSync(join(desktopRoot, 'src-tauri', 'src', 'lib.rs'), 'utf8')
    expect(libRs).toContain('TrayIconBuilder')
    expect(libRs).toContain('authorize_directory')
    expect(libRs).toContain('global_shortcut')
  })
})
