import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultOptions, type WechatOptions } from '../src/admin/options.ts'
import { decryptWechatAesEcb, LocalSttService } from '../src/audio/local-stt.ts'
import type { Trigger } from '../src/core/model.ts'
import { WechatSource, wechatSignature } from '../src/sources/wechat.ts'
import { InMemoryIlinkStore, WechatIlinkBridge } from '../src/sources/wechat-ilink.ts'

function encryptAes128Ecb(plain: Buffer, key16: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

describe('纯本地微信语音离线转文字 (Stage 7)', () => {
  const servers: Server[] = []
  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>(resolve => s.close(() => resolve()))
    }
  })

  it('decryptWechatAesEcb 支持 32 位 Hex、16 字节 Base64 与 iLink Base64-Hex 密钥，且明文音轨直接透传', () => {
    const rawSilk = Buffer.from('#!SILK_V3\x01\x02\x03\x04test-audio', 'binary')
    const key16 = randomBytes(16)
    const hexKey = key16.toString('hex')
    const b64Key = key16.toString('base64')
    const b64HexKey = Buffer.from(hexKey, 'ascii').toString('base64')
    const encrypted = encryptAes128Ecb(rawSilk, key16)

    expect(decryptWechatAesEcb(encrypted, hexKey)).toEqual(rawSilk)
    expect(decryptWechatAesEcb(encrypted, b64Key)).toEqual(rawSilk)
    expect(decryptWechatAesEcb(encrypted, b64HexKey)).toEqual(rawSilk)
    expect(decryptWechatAesEcb(rawSilk, 'ignored')).toEqual(rawSilk)
  })

  it('LocalSttService 写出临时音频、调用本地脚本、清理临时目录并解析 JSON 结果', async () => {
    let seenInputPath = ''
    const execRunner = vi.fn(async (_cmd: string, args: string[]) => {
      const idx = args.indexOf('--input')
      seenInputPath = args[idx + 1] ?? ''
      expect(existsSync(seenInputPath)).toBe(true)
      return {
        stdout: 'debug noise\n{"ok":true,"text":"帮我看看今天的服务日志","durationMs":42}\n',
        stderr: '',
      }
    })
    const stt = new LocalSttService({
      pythonBin: '/venv/bin/python3',
      modelDir: '/models/sv',
      scriptPath: '/app/scripts/local-stt.py',
      execRunner,
    })

    const res = await stt.transcribeBuffer(Buffer.from('#!SILK_V3abc'), { format: 'silk' })
    expect(res).toEqual({ ok: true, text: '帮我看看今天的服务日志', durationMs: 42 })
    expect(execRunner).toHaveBeenCalledTimes(1)
    expect(seenInputPath.endsWith('.silk')).toBe(true)
    expect(existsSync(seenInputPath)).toBe(false)

    const emptyRes = await stt.transcribeBuffer(Buffer.alloc(0))
    expect(emptyRes.ok).toBe(false)

    const chkRunner = vi.fn(async () => ({ stdout: '{"ok":true,"missing":[]}', stderr: '' }))
    const stt2 = new LocalSttService({ execRunner: chkRunner })
    const chk = await stt2.check()
    expect(chk.ok).toBe(true)
  })

  it('WechatIlinkBridge 优先采用 voice_item.text；否则从 CDN 下载 AES-128-ECB 加密语音并调用本地 STT', async () => {
    const store = new InMemoryIlinkStore()
    store.save({
      botToken: 'bot-tok-1',
      accountId: 'acc-1',
      userId: 'u_wx_1',
      baseUrl: 'https://ilink.invalid',
      syncBuf: '',
      contextTokens: {},
      boundAt: '2026-12-10T00:00:00.000Z',
    })

    const key16 = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    const rawSilk = Buffer.from('#!SILK_V3_VOICE_PAYLOAD', 'ascii')
    const encPayload = encryptAes128Ecb(rawSilk, key16)

    const inbound: { from: string; text: string }[] = []
    let pollRound = 0
    let sttCalls = 0

    let bridge!: WechatIlinkBridge
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/ilink/bot/getupdates')) {
        pollRound += 1
        if (pollRound === 1) {
          return new Response(JSON.stringify({
            ret: 0,
            get_updates_buf: 'buf1',
            msgs: [
              // 第 1 条自带 voice_item.text -> 不走 CDN/STT
              {
                message_id: 'm1',
                from_user_id: 'u_wx_1',
                message_type: 1,
                context_token: 'ctx1',
                item_list: [{ type: 3, voice_item: { text: '系统内置转写文本', media: { encrypt_query_param: 'skip' } } }],
              },
              // 第 2 条无 text -> CDN 下载 -> AES 解密 -> 本地 STT
              {
                message_id: 'm2',
                from_user_id: 'u_wx_1',
                message_type: 1,
                context_token: 'ctx2',
                item_list: [{
                  type: 3,
                  voice_item: {
                    media: {
                      encrypt_query_param: 'q_voice_2',
                      aes_key: Buffer.from(key16.toString('hex'), 'ascii').toString('base64'),
                    },
                  },
                }],
              },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        bridge.stop()
        return new Response(JSON.stringify({ ret: 0, msgs: [] }), { status: 200 })
      }
      if (url.includes('/download?encrypted_query_param=q_voice_2')) {
        return new Response(new Uint8Array(encPayload), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    bridge = new WechatIlinkBridge({
      store,
      enabled: () => true,
      cdnBaseUrl: 'https://cdn.invalid',
      fetch: fetchMock as unknown as typeof fetch,
      transcribeVoice: async (buf, opts) => {
        sttCalls += 1
        expect(opts?.format).toBe('silk')
        expect(buf).toEqual(rawSilk)
        return { ok: true, text: '部署一下最新的后端代码' }
      },
      onInbound: msg => {
        inbound.push({ from: msg.from, text: msg.text })
      },
    })

    bridge.start()
    await new Promise(resolve => setTimeout(resolve, 150))
    bridge.stop()

    expect(sttCalls).toBe(1)
    expect(inbound).toEqual([
      { from: 'u_wx_1', text: '系统内置转写文本' },
      { from: 'u_wx_1', text: '[语音转文字] 部署一下最新的后端代码' },
    ])
  })

  it('WechatSource XML 回调优先采用 <Recognition>；缺失时自动下载媒体并在本地离线识别', async () => {
    const triggers: Trigger[] = []
    const token = 'cb-tok'
    const ts = '1700000001'
    const nonce = 'nonce1'
    const sig = wechatSignature([token, ts, nonce])
    const fakeAmr = Buffer.from('#!AMR\nfake-amr-voice', 'ascii')

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/cgi-bin/token')) {
        return new Response(JSON.stringify({ access_token: 'mp_tok_1', expires_in: 7200 }), { status: 200 })
      }
      if (url.includes('/cgi-bin/media/get') && url.includes('media_id=med_local_2')) {
        return new Response(new Uint8Array(fakeAmr), { status: 200, headers: { 'content-type': 'audio/amr' } })
      }
      return new Response('{}', { status: 404 })
    })

    const cfg: WechatOptions = {
      ...defaultOptions({}).wechat,
      enabled: true,
      mode: 'mp',
      appId: 'wx123',
      appSecret: 'sec123',
      callbackToken: token,
      allowedUsers: ['u_mp_1'],
    }
    const source = new WechatSource({
      config: () => cfg,
      onTrigger: t => triggers.push(t),
      fetch: fetchMock as unknown as typeof fetch,
      transcribeVoice: async (buf, opts) => {
        expect(opts?.format).toBe('amr')
        expect(buf).toEqual(fakeAmr)
        return { ok: true, text: '打开项目工作台' }
      },
    })

    const server = createServer((req, res) => { void source.handleHttp(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

    // 1. 有 <Recognition> 直接触发
    const xmlRec = '<xml><FromUserName><![CDATA[u_mp_1]]></FromUserName><MsgType><![CDATA[voice]]></MsgType><MediaId><![CDATA[med1]]></MediaId><Format><![CDATA[amr]]></Format><Recognition><![CDATA[直接识别结果]]></Recognition><MsgId>v1</MsgId></xml>'
    const r1 = await fetch(`${base}/wechat/events?signature=${sig}&timestamp=${ts}&nonce=${nonce}`, {
      method: 'POST', headers: { 'content-type': 'application/xml' }, body: xmlRec,
    })
    expect(r1.status).toBe(200)

    // 2. 无 <Recognition> -> 异步拉取媒体 + 本地 STT
    const xmlMedia = '<xml><FromUserName><![CDATA[u_mp_1]]></FromUserName><MsgType><![CDATA[voice]]></MsgType><MediaId><![CDATA[med_local_2]]></MediaId><Format><![CDATA[amr]]></Format><MsgId>v2</MsgId></xml>'
    const r2 = await fetch(`${base}/wechat/events?signature=${sig}&timestamp=${ts}&nonce=${nonce}`, {
      method: 'POST', headers: { 'content-type': 'application/xml' }, body: xmlMedia,
    })
    expect(r2.status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 100))

    expect(triggers.map(t => t.text)).toEqual([
      '[语音转文字] 直接识别结果',
      '[语音转文字] 打开项目工作台',
    ])
  })
})
