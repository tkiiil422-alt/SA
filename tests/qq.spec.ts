import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { NovelStore } from '../src/novel/store.ts'
import { NovelService } from '../src/novel/service.ts'
import { BookFiles } from '../src/novel/files.ts'
import { normalizeDraft } from '../src/novel/pipeline.ts'
import {
  buildQqChoicePayload,
  buildQqNovelEditPayload,
  buildQqPendingActionPayload,
  decodeQqAction,
  encodeQqAction,
  extractQqChoiceButtons,
  formatTextForQq,
} from '../src/sources/qq-cards.ts'
import {
  QqSource,
  deriveQqEd25519Keys,
  signQqValidation,
  verifyQqWebhookSignature,
  type QqConfig,
  type QqInboundMessage,
  type QqInteractionEvent,
  type QqWsLike,
} from '../src/sources/qq.ts'
import { sign as edSign, verify as edVerify } from 'node:crypto'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function baseQqConfig(patch: Partial<QqConfig> = {}): QqConfig {
  return {
    enabled: true,
    mode: 'ws',
    appId: '102000111',
    appSecret: 'qq_secret_XYZ_9876543210',
    sandbox: false,
    apiBase: 'https://api.sgroup.qq.com',
    groupMode: 'mention',
    allowedUsers: [],
    routingMode: 'director',
    interactiveButtons: true,
    markdownTemplateId: '',
    keyboardTemplateId: '',
    ...patch,
  }
}

describe('QQ formatter, choice extraction and action codec', () => {
  it('cleans headings, bold, links, tables and splits cleanly for QQ', () => {
    const md = [
      '## 平台状态汇总',
      '',
      '**运行中**：共 `2` 个工单',
      '- 查看 [控制台](https://example.com/admin)',
      '| 项目 | 状态 |',
      '| --- | --- |',
      '| gateway | 正常 |',
    ].join('\n')

    const formatted = formatTextForQq(md)
    expect(formatted).toContain('【平台状态汇总】')
    expect(formatted).toContain('运行中：共 2 个工单')
    expect(formatted).toContain('• 查看 控制台（https://example.com/admin）')
    expect(formatted).toContain('• gateway（状态：正常）')
    expect(formatted).not.toContain('**')
    expect(formatted).not.toContain('| --- |')
  })

  it('extracts 2-4 clickable choice buttons from natural language replies and round-trips action codec', () => {
    const replyA = [
      '发现第 3 步失败了，有两个处理方向：',
      '1. 继续重试（保留原参数）',
      '2. 切换备用模型并继续',
      '请选择你希望我怎么处理？',
    ].join('\n')
    const choicesA = extractQqChoiceButtons(replyA)
    expect(choicesA).toHaveLength(2)
    expect(choicesA[0]?.label).toContain('选项1')
    expect(choicesA[1]?.label).toContain('选项2')

    const replyB = '当前等待你拍板：请回复「批准继续」或「先暂停」。'
    const choicesB = extractQqChoiceButtons(replyB)
    expect(choicesB).toEqual([
      { label: '批准继续', text: '批准继续' },
      { label: '先暂停', text: '先暂停' },
    ])

    const payload = buildQqChoicePayload(replyB, choicesB)
    expect(payload.keyboard?.content?.rows[0]?.buttons).toHaveLength(2)

    const longChoice = '继续按方案 A 深度重构第 3 章开篇并自动触发一次连贯性校验和小说改稿通知推送测试'
    const encoded = encodeQqAction({ kind: 'choice', text: longChoice })
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(96)
    expect(decodeQqAction(encoded)).toEqual({ kind: 'choice', text: longChoice })

    const da = encodeQqAction({ kind: 'director_action', actionId: 'act_1', decision: 'approve' })
    expect(decodeQqAction(da)).toEqual({ kind: 'director_action', actionId: 'act_1', decision: 'approve' })

    const nu = encodeQqAction({ kind: 'novel_undo', bookId: 'b_1', n: 5 })
    expect(decodeQqAction(nu)).toEqual({ kind: 'novel_undo', bookId: 'b_1', n: 5 })

    // 定时巡检报告与显式声明无需回复的报告不应误抽出选项按钮
    const patrolReport = '[定时巡检：每小时小说检查]\n1. 进度正常\n2. 无需确认下一步\n无需您回复「继续」或「暂停」。'
    expect(extractQqChoiceButtons(patrolReport)).toEqual([])

    const completedList = '本轮排查汇报：\n1. 已完成数据库检查\n2. 已修复重连限流\n如需「查看日志」或「重启服务」可告知。'
    expect(extractQqChoiceButtons(completedList)).toEqual([])

    // 换行排列引号选项 + 引导词“确认下/走哪/选定后”必须正确抽出按钮
    const multilineChoices = [
      '确认下您想走哪条路径，选定后我直接排工单推进：',
      '「按方案A做平台原生功能」「按方案B先统一同步全部仓库」「只先同步PX（确认#DYE8）」',
    ].join('\n')
    const extractedMulti = extractQqChoiceButtons(multilineChoices)
    expect(extractedMulti).toHaveLength(3)
    expect(extractedMulti.map(c => c.text)).toEqual([
      '按方案A做平台原生功能',
      '按方案B先统一同步全部仓库',
      '只先同步PX（确认#DYE8）',
    ])

    const inlineColonChoices = '请选择「方案A：平台原生同步」、「方案B：全仓脚本同步」还是「只先同步PX」？'
    expect(extractQqChoiceButtons(inlineColonChoices)).toEqual([
      { label: '方案A：平台原生同步', text: '方案A：平台原生同步' },
      { label: '方案B：全仓脚本同步', text: '方案B：全仓脚本同步' },
      { label: '只先同步PX', text: '只先同步PX' },
    ])

    // 实测总控回复形态 1：独立换行列表项（• 「...」）+ 超 28 字选项 + 「你可以选一个：」
    const bulletChoices = [
      '【建议操作】',
      '需要我直接补齐吗？你可以选一个：',
      '• 「写入 AGENTS.md + 项目记忆并推送 GitHub」',
      '• 「只写入 AGENTS.md（暂不推远端）」',
      '• 「只存进项目长期记忆，仓库看 DEPLOY-GUIDE.md 就够了」',
    ].join('\n')
    expect(extractQqChoiceButtons(bulletChoices).map(c => c.text)).toEqual([
      '写入 AGENTS.md + 项目记忆并推送 GitHub',
      '只写入 AGENTS.md（暂不推远端）',
      '只存进项目长期记忆，仓库看 DEPLOY-GUIDE.md 就够了',
    ])

    // 实测总控回复形态 2：「需要我...吗？」且选项里含「不用改」不得被误过滤
    const needMeChoices = [
      '需要我直接帮你把现有节点改掉吗？',
      '「把 oracle-arm-1 设为基准机」「保持主服做基准，不用改」',
    ].join('\n')
    expect(extractQqChoiceButtons(needMeChoices).map(c => c.text)).toEqual([
      '把 oracle-arm-1 设为基准机',
      '保持主服做基准，不用改',
    ])

    // 实测总控回复形态 3：正文带叙述性引号 + 末尾独立选项行（不得把正文引号混入选项）
    const narrativePlusChoices = [
      '【后续衔接】',
      '目前自动续接只配了「验收通过 → 合并 main → 平滑上线生产」，未包含自动推 GitHub。需要我在上线验通后顺手把这版修复也推上去吗？',
      '',
      '「上线验通后自动推 GitHub」「先不推，等我确认」',
    ].join('\n')
    expect(extractQqChoiceButtons(narrativePlusChoices).map(c => c.text)).toEqual([
      '上线验通后自动推 GitHub',
      '先不推，等我确认',
    ])

    // 实测总控回复形态 4：明确是非确认问句自动生成「执行/暂不」按钮
    const yesNoAsk = '已核查完毕，配置路径正确。需要我直接帮你应用并重启服务吗？'
    expect(extractQqChoiceButtons(yesNoAsk)).toEqual([
      { label: '✅ 好的，执行', text: '好的，请执行' },
      { label: '⏸️ 暂不需要', text: '暂不需要' },
    ])

    // 开放式提问不应误生成是非按钮
    expect(extractQqChoiceButtons('请告诉我你需要我先排查哪一个节点？')).toEqual([])
  })

  it('builds pending action & novel edit payloads with clickable keyboard buttons', () => {
    const p1 = buildQqPendingActionPayload({
      actionId: 'a_9',
      toolName: 'host_shell',
      summary: '重启控制台容器',
      replyBody: '准备执行变更。',
    })
    expect(p1.text).toContain('#a_9')
    expect(p1.keyboard?.content?.rows[0]?.buttons.map(b => b.action.data)).toEqual([
      'da:a_9:1',
      'da:a_9:0',
    ])

    const p2 = buildQqNovelEditPayload({
      bookId: 'b_9',
      bookTitle: '问道长生',
      n: 12,
      chapterTitle: '初入宗门',
      status: 'done',
      note: '加强打斗描写',
      charsBefore: 2400,
      charsAfter: 2950,
      costUsd: 0.0123,
    })
    expect(p2.text).toContain('改稿完成')
    expect(p2.text).toContain('2400 字 → 2950 字')
    expect(p2.keyboard?.content?.rows[0]?.buttons[0]?.action.data).toBe('nu:b_9:12')

    // 确认卡片含多行 heredoc 与超长 summary 时，markdown 应压缩单行并去除尖括号
    const pLong = buildQqPendingActionPayload({
      actionId: 'DYE8',
      toolName: 'host_exec',
      summary: `在宿主机执行命令：set -euo pipefail\ncat <<'EOF' > /home/ghost/px.ts\n${'a'.repeat(300)}\nEOF`,
      replyBody: '准备部署，详情见 <tag> 与 <<EOF 片段。',
    })
    expect(pLong.markdown?.content).toBeDefined()
    expect(pLong.markdown!.content).not.toContain('<')
    expect(pLong.markdown!.content).not.toContain('>')
    expect(pLong.markdown!.content!.length).toBeLessThan(600)
  })
})

describe('QqSource webhook, websocket, rich fallback and credential redaction', () => {
  it('handles HTTP Webhook op=13 Ed25519 validation and verifies signed C2C message events', async () => {
    const cfg = baseQqConfig({ mode: 'webhook' })
    const inbound: QqInboundMessage[] = []
    const qq = new QqSource({
      config: () => cfg,
      onMessage: m => inbound.push(m),
    })

    const server = createServer((req, res) => {
      void qq.handleHttp(req, res)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address() as { port: number }
      const url = `http://127.0.0.1:${addr.port}/qq/events`

      // 1. op=13 回调地址验证
      const vRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 13,
          d: { plain_token: 'pt_verify_123', event_ts: '1700000100' },
        }),
      })
      expect(vRes.status).toBe(200)
      const vJson = await vRes.json() as { plain_token: string; signature: string }
      expect(vJson.plain_token).toBe('pt_verify_123')
      const { publicKey } = deriveQqEd25519Keys(cfg.appSecret)
      expect(
        edVerify(
          null,
          Buffer.from('1700000100pt_verify_123', 'utf8'),
          publicKey,
          Buffer.from(vJson.signature, 'hex'),
        ),
      ).toBe(true)

      // 2. 伪造签名应返回 401
      const badRes = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature-timestamp': '1700000101',
          'x-signature-ed25519': '00'.repeat(64),
        },
        body: JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: {} }),
      })
      expect(badRes.status).toBe(401)

      // 3. 合法签名事件正确投递到 onMessage
      const bodyStr = JSON.stringify({
        op: 0,
        t: 'C2C_MESSAGE_CREATE',
        d: {
          id: 'msg_wh_1',
          content: '查一下现在有多少上下文',
          timestamp: '2026-11-25T12:00:00Z',
          author: { user_openid: 'qq_user_42' },
        },
      })
      const ts = '1700000102'
      const { privateKey } = deriveQqEd25519Keys(cfg.appSecret)
      const sigHex = edSign(null, Buffer.from(`${ts}${bodyStr}`, 'utf8'), privateKey).toString('hex')
      expect(verifyQqWebhookSignature(cfg.appSecret, ts, bodyStr, sigHex)).toBe(true)

      const okRes = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature-timestamp': ts,
          'x-signature-ed25519': sigHex,
        },
        body: bodyStr,
      })
      expect(okRes.status).toBe(200)
      expect(inbound).toHaveLength(1)
      expect(inbound[0]).toMatchObject({
        chatType: 'c2c',
        from: 'qq_user_42',
        messageId: 'msg_wh_1',
        text: '查一下现在有多少上下文',
      })

      // 4. signQqValidation 输出与 verify 一致
      const signed = signQqValidation(cfg.appSecret, '1700000109', 'tok')
      expect(signed.plain_token).toBe('tok')
      expect(signed.signature).toHaveLength(128)
    } finally {
      qq.stop()
      server.close()
    }
  })

  it('connects via WebSocket gateway, handles INTERACTION_CREATE buttons, and falls back to plain text on 304057 without leaking secrets', async () => {
    const cfg = baseQqConfig({ mode: 'ws' })
    const sentHttp: { url: string; method: string; body?: any }[] = []
    const inbound: QqInboundMessage[] = []
    const interactions: QqInteractionEvent[] = []
    const events: string[] = []
    const fakeWsListeners = new Map<string, ((ev: any) => void)[]>()
    const fakeWsSent: string[] = []

    const fakeSocket: QqWsLike = {
      readyState: 1,
      send: data => fakeWsSent.push(data),
      close: () => {},
      addEventListener: (type, listener) => {
        const list = fakeWsListeners.get(type) ?? []
        list.push(listener)
        fakeWsListeners.set(type, list)
      },
    }

    const fakeFetch: typeof fetch = (async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      sentHttp.push({ url, method, body: parsedBody })

      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'SECRET_QQ_ACCESS_TOKEN_888', expires_in: 7200 }), { status: 200 })
      }
      if (url.endsWith('/gateway')) {
        return new Response(JSON.stringify({ url: 'wss://api.sgroup.qq.com/websocket' }), { status: 200 })
      }
      if (url.includes('/interactions/')) {
        return new Response(JSON.stringify({}), { status: 200 })
      }
      if (url.includes('/v2/users/') && parsedBody?.msg_type === 2) {
        // 模拟 QQ 开放平台未授权自定义按钮/Markdown：返回 400 + 304057，验证自动纯文本降级且错误日志不泄密
        return new Response(JSON.stringify({ code: 304057, message: `keyboard not allowed secret=${cfg.appSecret}` }), { status: 400 })
      }
      return new Response(JSON.stringify({ id: 'qq_msg_sent_1' }), { status: 200 })
    }) as typeof fetch

    const qq = new QqSource({
      config: () => cfg,
      onMessage: m => inbound.push(m),
      onInteraction: async ev => {
        interactions.push(ev)
        return { code: 0, replyText: '✅ **已执行完毕**' }
      },
      onEvent: ev => events.push(ev.text),
      fetch: fakeFetch,
      wsFactory: () => fakeSocket,
    })

    await qq.start()
    const emitWs = (pkt: unknown) => {
      for (const fn of fakeWsListeners.get('message') ?? []) fn({ data: JSON.stringify(pkt) })
    }
    emitWs({ op: 10, d: { heartbeat_interval: 30000 } })
    expect(JSON.parse(fakeWsSent[0]!).op).toBe(2)

    emitWs({ op: 0, s: 1, t: 'READY', d: { session_id: 'ws_sess_1', user: { id: 'bot_1', username: 'SuperBot' } } })
    expect(qq.status().state).toBe('connected')

    emitWs({
      op: 0,
      s: 2,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'gmsg_1',
        group_openid: 'grp_99',
        content: '<@!bot_1> 你好',
        author: { member_openid: 'mem_77' },
      },
    })
    expect(inbound[0]).toMatchObject({ chatType: 'group', chatId: 'grp_99', from: 'mem_77', text: '你好' })

    // 发送带 Keyboard 按钮的消息 -> 收到 304057 后自动降级为 msg_type=0 纯文本重发
    const rich = buildQqPendingActionPayload({
      actionId: 'a_rich',
      toolName: 'host_shell',
      summary: '验证降级',
    })
    await qq.send({ to: 'mem_77', chatType: 'c2c', replyTo: 'cmsg_1', ...rich })
    const userPosts = sentHttp.filter(x => x.url.includes('/v2/users/mem_77/messages'))
    expect(userPosts).toHaveLength(2)
    expect(userPosts[0]?.body.msg_type).toBe(2)
    expect(userPosts[1]?.body.msg_type).toBe(0)
    expect(userPosts[1]?.body.msg_id).toBe('cmsg_1')
    expect(userPosts[1]?.body.msg_seq).toBe(2)
    expect(qq.status().richDisabled).toBe(true)

    // 触发 C2C 单聊 INTERACTION_CREATE 按钮回调（chat_type=2 为单聊，必须走 /v2/users/... 并使用 event_id）
    emitWs({
      op: 0,
      id: 'evt_c2c_1',
      s: 3,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'inter_1',
        chat_type: 2,
        data: { resolved: { button_data: 'da:a_rich:1' } },
        user_openid: 'mem_77',
      },
    })
    await new Promise(r => setTimeout(r, 30))
    expect(interactions[0]).toMatchObject({
      chatType: 'c2c',
      chatId: 'mem_77',
      operatorId: 'mem_77',
      action: { kind: 'director_action', actionId: 'a_rich', decision: 'approve' },
    })
    expect(sentHttp.some(x => x.url.includes('/interactions/inter_1') && x.body?.code === 0)).toBe(true)
    const c2cReply = sentHttp.filter(x => x.url.includes('/v2/users/mem_77/messages')).at(-1)
    expect(c2cReply?.body?.event_id).toBe('evt_c2c_1')
    expect(c2cReply?.body?.msg_id).toBeUndefined()
    expect(sentHttp.some(x => x.url.includes('/v2/groups/mem_77/messages'))).toBe(false)

    // 触发群聊 INTERACTION_CREATE 按钮回调（chat_type=1 + group_openid 走 /v2/groups/grp_99/messages）
    emitWs({
      op: 0,
      s: 4,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'inter_2',
        chat_type: 1,
        group_openid: 'grp_99',
        group_member_openid: 'mem_77',
        data: { tag: 'ch:继续' },
      },
    })
    await new Promise(r => setTimeout(r, 30))
    expect(interactions[1]).toMatchObject({
      chatType: 'group',
      chatId: 'grp_99',
      operatorId: 'mem_77',
      action: { kind: 'choice', text: '继续' },
    })
    const grpReply = sentHttp.filter(x => x.url.includes('/v2/groups/grp_99/messages')).at(-1)
    expect(grpReply?.body?.event_id).toBe('inter_2')

    expect(JSON.stringify(events) + JSON.stringify(qq.status())).not.toContain(cfg.appSecret)
    expect(JSON.stringify(events) + JSON.stringify(qq.status())).not.toContain('SECRET_QQ_ACCESS_TOKEN_888')

    // test() 错误时也严格脱敏
    const testOk = await qq.test()
    expect(testOk.ok).toBe(true)
    qq.stop()
  })

  it('retries 40054005 duplicate msg_seq without banning buttons, preserves buttons on markdown payload error, and forwards attachment-only messages', async () => {
    const cfg: QqConfig = {
      enabled: true,
      mode: 'ws',
      appId: '102000099',
      appSecret: 'SECRET_QQ_999',
      sandbox: false,
      apiBase: '',
      allowedUsers: ['u_test'],
      groupMode: 'mention',
      routingMode: 'director',
      interactiveButtons: true,
      markdownTemplateId: '',
      keyboardTemplateId: '',
    }
    const inbound: QqInboundMessage[] = []
    const posts: { url: string; body: any }[] = []
    let dupRemaining = 1

    const fakeFetch: typeof fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'TOK_TEST', expires_in: 7200 }), { status: 200 })
      }
      if (url.endsWith('/gateway')) {
        return new Response(JSON.stringify({ url: 'wss://mock.qq.test/ws' }), { status: 200 })
      }
      if (url.includes('/v2/users/')) {
        posts.push({ url, body })
        if (dupRemaining > 0 && body?.msg_type === 2) {
          dupRemaining -= 1
          return new Response(JSON.stringify({ code: 40054005, err_code: 40054005, message: '消息被去重，请检查请求msgseq' }), { status: 400 })
        }
        if (body?.msg_type === 2 && typeof body?.markdown?.content === 'string' && body.markdown.content.includes('https://')) {
          return new Response(JSON.stringify({ code: 40010001, message: 'markdown url invalid domain' }), { status: 400 })
        }
        return new Response(JSON.stringify({ id: 'ok_msg' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    const wsHandlers = new Map<string, ((ev: any) => void)[]>()
    const fakeWs: QqWsLike = {
      readyState: 1,
      send() {},
      close() {},
      addEventListener(type, fn) {
        const list = wsHandlers.get(type) ?? []
        list.push(fn)
        wsHandlers.set(type, list)
      },
    }
    const emitWs = (pkt: unknown) => {
      for (const fn of wsHandlers.get('message') ?? []) fn({ data: JSON.stringify(pkt) })
    }

    const qq = new QqSource({
      config: () => cfg,
      fetch: fakeFetch,
      wsFactory: () => fakeWs,
      onMessage: m => inbound.push(m),
    })

    await qq.start()
    emitWs({ op: 0, s: 1, t: 'READY', d: { session_id: 's_dup' } })

    // 1. 仅附件无正文消息不再静默丢弃
    emitWs({
      op: 0,
      s: 2,
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'm_att_1',
        content: '',
        attachments: [{ filename: 'error.log', content_type: 'text/plain', size: 4096 }],
        author: { user_openid: 'u_test' },
      },
    })
    expect(inbound).toHaveLength(1)
    expect(inbound[0]?.text).toContain('error.log')

    // 2. 40054005 去重报错自动递增 msg_seq 重试成功，绝不触发 10 分钟按钮禁用
    const choicePayload = buildQqChoicePayload('请回复「继续」或「暂停」', [
      { label: '继续', text: '继续' },
      { label: '暂停', text: '暂停' },
    ])
    await qq.send({ to: 'u_test', chatType: 'c2c', replyTo: 'm_att_1', ...choicePayload })
    expect(posts).toHaveLength(2)
    expect(posts[0]?.body.msg_seq).toBe(1)
    expect(posts[1]?.body.msg_seq).toBe(2)
    expect(posts[1]?.body.msg_type).toBe(2)
    expect(posts[1]?.body.keyboard).toBeDefined()
    expect(qq.status().richDisabled).toBeUndefined()

    // 3. 正文含未加白 URL 导致 Markdown 400 时，重试自动中和 URL 并保留按钮下发成功
    const beforeMd = posts.length
    await qq.send({
      to: 'u_test',
      chatType: 'c2c',
      text: '详情见 https://example.test/x ，请点击按钮确认',
      keyboard: choicePayload.keyboard,
    })
    const mdPosts = posts.slice(beforeMd)
    expect(mdPosts).toHaveLength(2)
    expect(mdPosts[1]?.body.msg_type).toBe(2)
    expect(mdPosts[1]?.body.keyboard).toBeDefined()
    expect(String(mdPosts[1]?.body.markdown?.content)).not.toContain('https://')
    expect(qq.status().richDisabled).toBeUndefined()

    // 4. 分段富文本最后一段只发最后一段内容，不重复拼接首段
    const beforeSplit = posts.length
    const longText = `${'首段唯一标记AAAA '.repeat(120)}\n\n${'尾段唯一标记ZZZZ '.repeat(30)}`
    await qq.send({
      to: 'u_test',
      chatType: 'c2c',
      text: longText,
      keyboard: choicePayload.keyboard,
    })
    const splitPosts = posts.slice(beforeSplit)
    expect(splitPosts.length).toBeGreaterThanOrEqual(2)
    const lastRichContent = String(splitPosts.at(-1)?.body?.markdown?.content ?? '')
    expect(lastRichContent).toContain('尾段唯一标记ZZZZ')
    expect(lastRichContent).not.toContain('首段唯一标记AAAA')

    qq.stop()
  })
})

describe('NovelService chapter edit live progress & onEditSettled', () => {
  it('tracks live edit stages via listRecentEdits and invokes onEditSettled with stats', async () => {
    const dir = tempDir('sa-novel-edit-')
    const db = new DatabaseSync(join(dir, 'novel.db'))
    const store = new NovelStore(db)
    const root = join(dir, 'books')
    const nowIso = '2026-11-25T12:00:00.000Z'
    const settled: any[] = []
    let releaseCall!: () => void
    const callGate = new Promise<void>(r => { releaseCall = r })

    const svc = new NovelService({
      db,
      store,
      root,
      enabled: () => true,
      resolve: () => ({
        provider: 'mock',
        model: 'mock-writer',
        target: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'mock-writer' },
      }),
      record: () => 0.012,
      startArc: async () => ({}),
      onEditSettled: edit => settled.push(edit),
    })

    const { id: bookId } = svc.importBook({
      title: '太初剑录',
      genre: 'xianxia',
      chapterChars: [500, 3000],
      setup: {
        bible: {
          premise: '修仙界试炼，少年凭木剑证道。',
          sellingPoints: ['剑道逆袭'],
          protagonistId: 'lin-chen',
          goldenFinger: { name: '剑意共鸣', rules: ['挥剑悟道'], limits: ['消耗神识'], growth: '渐强' },
          style: { pov: '第三人称', rules: ['短段落'], banned: [] },
          taboos: [],
          compass: { endgame: '剑道飞升', longLines: [] },
        },
        power: {
          realms: [
            { id: 'qi', name: '炼气', order: 1, stages: ['初期', '中期', '后期'], abilities: [], breakthrough: { requires: [], risk: '' } },
            { id: 'ji', name: '筑基', order: 2, stages: ['初期', '中期', '后期'], abilities: [], breakthrough: { requires: [], risk: '' } },
          ],
          crossRealmMaxGap: 1,
        },
        characters: [{
          id: 'lin-chen',
          name: '林尘',
          aliases: [],
          role: 'protagonist',
          realm: { id: 'qi', stage: 0 },
          status: 'alive',
          anchors: ['坚韧'],
          relations: [],
          knows: [],
          firstCh: 0,
          lastSeenCh: 0,
        }],
        world: { factions: [], locations: [{ id: 'shilian', name: '试炼台', region: '东域', note: '' }], routes: [] },
        plan: {
          volumes: [{ n: 1, title: '入门', goal: '试炼' }],
          arcs: [{ n: 1, volume: 1, title: '初出茅庐', template: '成长突破', goal: '通过试炼', chapters: 5, status: 'done' }],
        },
      },
    })

    const files = new BookFiles(root, bookId)
    const ch1Text = `# 初试锋芒\n\n${'山风猎猎，林尘握紧手中木剑站在试炼台前。'.repeat(28)}`
    files.writeChapter(1, ch1Text)
    store.recordChapter({
      bookId,
      n: 1,
      arc: 1,
      title: '初试锋芒',
      status: 'committed',
      chars: ch1Text.length,
      sha256: 'abc',
      costUsd: 0.01,
      score: 8,
      committedAt: nowIso,
    })

    // 通过 stub 替换 globalThis.fetch 模拟 OpenAI 兼容返回（仅覆盖此 test）
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      await callGate
      return new Response(JSON.stringify({
        choices: [{ message: { content: `# 初试锋芒\n\n${'狂风骤起，林尘一剑破开云雾，试炼台石柱震颤不止。'.repeat(30)}` } }],
        usage: { prompt_tokens: 120, completion_tokens: 200 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    try {
      const started = svc.editChapter(bookId, 1, '把出剑场面写得更有张力')
      expect(started.status).toBe('running')
      expect(started.bookTitle).toBe('太初剑录')
      expect(['queued', 'calling_model']).toContain(started.stage)
      expect(started.progressPct).toBeGreaterThanOrEqual(10)

      await new Promise(r => setTimeout(r, 40))
      const inProgress = svc.listRecentEdits(10)
      expect(inProgress).toHaveLength(1)
      expect(inProgress[0]?.stage).toBe('calling_model')
      expect(inProgress[0]?.progressPct).toBe(35)
      expect(inProgress[0]?.stageLabel).toContain('mock/mock-writer')

      releaseCall()
      await new Promise(r => setTimeout(r, 80))

      const afterDone = svc.lastEdit(bookId, 1)!
      expect(afterDone.status).toBe('done')
      expect(afterDone.stage).toBe('done')
      expect(afterDone.progressPct).toBe(100)
      expect(afterDone.charsAfter).toBeGreaterThan(afterDone.charsBefore!)
      expect(settled).toHaveLength(1)
      expect(settled[0]).toMatchObject({
        id: started.id,
        bookId,
        bookTitle: '太初剑录',
        n: 1,
        status: 'done',
      })

      // 撤销恢复后状态切回 undone
      const undone = svc.undoEdit(bookId, 1)
      expect(undone.status).toBe('undone')
      expect(svc.chapter(bookId, 1).text).toContain('握紧手中木剑')

      // 验证 patchCanon 可结构化更新境界、禁用词与视图且经 Schema 校验
      const patched = svc.patchCanon(bookId, {
        characters: [{ id: 'lin-chen', realm: { id: '筑基', stage: 1 }, location: '内门峰' }],
        style: { addBanned: ['时辰', '刻钟'] },
      })
      expect(patched.ok).toBe(true)
      const canonAfter = svc.canon(bookId)
      expect(canonAfter.characters[0]?.realm).toEqual({ id: 'ji', stage: 1 })
      expect(canonAfter.characters[0]?.location).toBe('内门峰')
      expect(canonAfter.bible.style.banned).toEqual(['时辰', '刻钟'])
      expect(readFileSync(join(files.dir, 'views', '人物.md'), 'utf8')).toContain('筑基·中期')
    } finally {
      globalThis.fetch = origFetch
      db.close()
    }
  })

  it('normalizeDraft strips thought tags, English WAIT lines, bold markdown and duplicate stitched drafts', () => {
    const p = '山风拂过青石阶，林尘收剑入鞘望向远处云海翻涌的山门。'.repeat(25)
    const raw = [
      '# 第1章 初试锋芒',
      '',
      '<thought>Let me check word count first</thought>',
      'WAIT: revise tone',
      `**林尘**踏步向前。\n\n${p}`,
      '',
      '# 第1章 初试锋芒',
      '',
      `林尘踏步向前。\n\n${p}结尾他转身走入大殿。`,
      '',
      '（注：已按要求字数生成完毕）',
      '</turn>',
    ].join('\n')
    const out = normalizeDraft(raw, '初试锋芒')
    expect(out.title).toBe('初试锋芒')
    expect(out.text).not.toContain('thought')
    expect(out.text).not.toContain('WAIT:')
    expect(out.text).not.toContain('**')
    expect(out.text).not.toContain('（注：')
    expect(out.text).not.toContain('</turn>')
    // 双份重复草稿已被剥离，只剩单遍正文的篇幅
    expect(out.text.match(/林尘踏步向前/g)).toHaveLength(1)
  })

  it('reuses cached QQ /gateway URL on rapid reconnects and enforces rate-limit cooldown on 100017', async () => {
    const cfg = baseQqConfig({ mode: 'ws' })
    let gatewayCalls = 0
    let sockets: { triggerOpen(): void; triggerClose(): void; sent: string[] }[] = []
    const events: string[] = []
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tok_test', expires_in: 7200 }), { status: 200 })
      }
      if (url.endsWith('/gateway')) {
        gatewayCalls += 1
        return new Response(JSON.stringify({ url: 'wss://sandbox.example/ws' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const qq = new QqSource({
      config: () => cfg,
      fetch: fakeFetch,
      onEvent: ev => events.push(`${ev.kind}:${ev.text}`),
      onMessage: () => undefined,
      wsFactory: () => {
        const listeners = new Map<string, Array<(ev: any) => void>>()
        const sent: string[] = []
        const sock: QqWsLike = {
          readyState: 1,
          send: data => sent.push(data),
          close: () => undefined,
          addEventListener: (type, handler) => {
            const list = listeners.get(type) ?? []
            list.push(handler)
            listeners.set(type, list)
          },
        }
        const ctrl = {
          sent,
          triggerOpen: () => {
            for (const fn of listeners.get('message') ?? []) {
              fn({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }) })
            }
          },
          triggerClose: () => {
            for (const fn of listeners.get('close') ?? []) fn({})
          },
        }
        sockets.push(ctrl)
        return sock
      },
    })

    qq.start()
    await new Promise(r => setTimeout(r, 30))
    expect(gatewayCalls).toBe(1)
    sockets[0]?.triggerOpen()
    // 模拟重连时复用 /gateway 缓存，不再次请求 HTTP /gateway
    await (qq as unknown as { connectWs: (resume: boolean) => Promise<void> }).connectWs(true)
    expect(gatewayCalls).toBe(1)
    expect(sockets.length).toBe(2)

    // 验证 /gateway 返回 HTTP 400 code:100017 时进入冷静退避期并拒绝立刻再次请求
    ;(qq as unknown as { wsUrlCache?: unknown }).wsUrlCache = undefined
    const rlFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tok_test', expires_in: 7200 }), { status: 200 })
      }
      gatewayCalls += 1
      return new Response(JSON.stringify({ code: 100017, message: '接口调用超过频率限制' }), { status: 400 })
    }) as typeof fetch
    const qqRl = new QqSource({ config: () => cfg, fetch: rlFetch, onMessage: () => undefined })
    await expect((qqRl as unknown as { fetchGatewayUrl: (t: string, c: QqConfig) => Promise<string> }).fetchGatewayUrl('t', cfg)).rejects.toThrow(/100017/)
    const beforeBlockedCalls = gatewayCalls
    await expect((qqRl as unknown as { fetchGatewayUrl: (t: string, c: QqConfig) => Promise<string> }).fetchGatewayUrl('t', cfg)).rejects.toThrow(/冷却期/)
    expect(gatewayCalls).toBe(beforeBlockedCalls)
    qq.stop()
    qqRl.stop()
  })

  it('retries with safe markdown on non-permission 400 payload error and does not trigger global richDisabled cooldown', async () => {
    const cfg = baseQqConfig({ mode: 'webhook' })
    const posted: Array<Record<string, unknown>> = []
    const events: Array<{ kind: string; level: string; text: string }> = []
    let richCall = 0
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tok_md_err', expires_in: 7200 }), { status: 200 })
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      posted.push(body)
      if (body.msg_type === 2) {
        richCall += 1
        // 首次富文本故意返回普通 markdown 格式/参数错误（无 304057 / 未授权字样），第 2 次简化 markdown 重试应成功保留按钮
        if (richCall === 1) {
          return new Response(JSON.stringify({ code: 50000, message: 'invalid markdown content format' }), { status: 400 })
        }
        return new Response(JSON.stringify({ id: `ok_rich_${richCall}` }), { status: 200 })
      }
      return new Response(JSON.stringify({ id: 'ok_plain' }), { status: 200 })
    }) as typeof fetch

    const qq = new QqSource({
      config: () => cfg,
      fetch: fakeFetch,
      onEvent: ev => events.push({ kind: ev.kind, level: ev.level, text: ev.text }),
      onMessage: () => undefined,
    })

    // 1. 首次因格式报 400 时，自动用精简安全 markdown + 原 keyboard 重试并成功，绝不触发 richDisabled 熔断
    const payload1 = buildQqChoicePayload('请选择方案：\n「方案A」「方案B」', [
      { label: '方案A', text: '方案A' },
      { label: '方案B', text: '方案B' },
    ])
    await qq.send({ to: 'user_1', chatType: 'c2c', replyTo: 'msg_1', ...payload1 })
    expect(posted).toHaveLength(2)
    expect(posted[0]?.msg_type).toBe(2)
    expect(posted[1]?.msg_type).toBe(2)
    expect(posted[1]?.keyboard).toBeDefined()
    expect(qq.status().richDisabled).toBeFalsy()

    // 2. 紧接着第二条消息仍正常发送 msg_type=2 + keyboard
    const payload2 = buildQqChoicePayload('请选择：\n「继续」「取消」', [
      { label: '继续', text: '继续' },
      { label: '取消', text: '取消' },
    ])
    await qq.send({ to: 'user_1', chatType: 'c2c', replyTo: 'msg_2', ...payload2 })
    expect(posted).toHaveLength(3)
    expect(posted[2]?.msg_type).toBe(2)
    expect(posted[2]?.keyboard).toBeDefined()

    // 3. 若精简重试仍报 400 格式错误，仅本条降级纯文本，依然不能全局禁用下一条的按钮
    const alwaysBadFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('getAppAccessToken')) {
        return new Response(JSON.stringify({ access_token: 'tok_bad', expires_in: 7200 }), { status: 200 })
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      posted.push(body)
      if (body.msg_type === 2) {
        return new Response(JSON.stringify({ code: 40001, message: 'markdown param length invalid' }), { status: 400 })
      }
      return new Response(JSON.stringify({ id: 'ok_plain_fallback' }), { status: 200 })
    }) as typeof fetch
    const qqBad = new QqSource({
      config: () => cfg,
      fetch: alwaysBadFetch,
      onEvent: ev => events.push({ kind: ev.kind, level: ev.level, text: ev.text }),
      onMessage: () => undefined,
    })
    await qqBad.send({ to: 'user_1', chatType: 'c2c', replyTo: 'msg_3', ...payload2 })
    expect(posted.slice(-3).map(p => p.msg_type)).toEqual([2, 2, 0])
    expect(qqBad.status().richDisabled).toBeFalsy()
    expect(events.some(e => e.kind === 'qq.fallback' && e.text.includes('格式校验失败'))).toBe(true)
  })
})
