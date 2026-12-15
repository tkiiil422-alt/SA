/**
 * 双向语音合成服务（TTS）：
 * - 优先调用已配置的 OpenAI 兼容 `/audio/speech` 接口；
 * - 其次自动检测本机离线合成能力（`edge-tts` / Windows SAPI PowerShell / macOS `say` / Linux `espeak-ng`）；
 * - 若宿主机无可用离线语音引擎，返回 `clientSpeechFallback: true` 指示前端直接调用浏览器原生 `speechSynthesis` 播报，确保永不报错卡死。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface TtsSynthesizeResult {
  ok: boolean
  provider: 'openai' | 'edge-tts' | 'windows-sapi' | 'macos-say' | 'espeak' | 'client-speech'
  mimeType?: string
  audioBase64?: string
  byteLength?: number
  clientSpeechFallback?: boolean
  text: string
  voice: string
  error?: string
}

export interface TtsServiceOptions {
  apiBaseUrl?: () => string | undefined
  apiKey?: () => string | undefined
  model?: string
  defaultVoice?: string
  fetchImpl?: typeof fetch
  execRunner?: (cmd: string, args: string[], opts: { timeoutMs: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>
}

async function defaultExec(cmd: string, args: string[], opts: { timeoutMs: number; env?: NodeJS.ProcessEnv }) {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    timeout: opts.timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
    ...(opts.env ? { env: opts.env } : {}),
  })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

export interface EdgeTtsInvocation {
  cmd: string
  prefixArgs: string[]
}

/**
 * 按优先级探测可用的 `edge-tts` 可执行文件或虚拟环境 Python `-m edge_tts` 模块入口。
 */
export function resolveEdgeTtsInvocations(): EdgeTtsInvocation[] {
  const seen = new Set<string>()
  const list: EdgeTtsInvocation[] = []
  const pushInv = (cmd: string, prefixArgs: string[] = []) => {
    const clean = cmd.trim()
    const key = `${clean}\0${prefixArgs.join('\0')}`
    if (!clean || seen.has(key)) return
    seen.add(key)
    list.push({ cmd: clean, prefixArgs })
  }

  const envBin = process.env.SA_TTS_BIN?.trim()
  if (envBin) pushInv(envBin)

  const sttPy = process.env.SA_STT_PYTHON?.trim()
  const edgeExeName = process.platform === 'win32' ? 'edge-tts.exe' : 'edge-tts'
  const candidateEdgeBins = [
    ...(sttPy ? [join(dirname(sttPy), edgeExeName)] : []),
    ...(process.platform === 'win32'
      ? [join(homedir(), 'superagent-tools', 'venvs', 'stt', 'Scripts', 'edge-tts.exe')]
      : [
          join(homedir(), 'superagent-tools', 'venvs', 'stt', 'bin', 'edge-tts'),
          join(homedir(), '.local', 'bin', 'edge-tts'),
        ]),
  ]
  for (const bin of candidateEdgeBins) {
    if (existsSync(bin)) pushInv(bin)
  }

  const candidatePyBins = [
    ...(sttPy ? [sttPy] : []),
    ...(process.platform === 'win32'
      ? [join(homedir(), 'superagent-tools', 'venvs', 'stt', 'Scripts', 'python.exe')]
      : [
          join(homedir(), 'superagent-tools', 'venvs', 'stt', 'bin', 'python3'),
          join(homedir(), 'superagent-tools', 'venvs', 'stt', 'bin', 'python'),
        ]),
  ]
  for (const py of candidatePyBins) {
    if (existsSync(py)) pushInv(py, ['-m', 'edge_tts'])
  }

  pushInv('edge-tts')
  return list
}

/** 清洗 Markdown 符号用于更自然的语音播报。 */
export function sanitizeTextForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' 代码片段略。')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500)
}

export class TtsService {
  private readonly doFetch: typeof fetch
  private readonly doExec: NonNullable<TtsServiceOptions['execRunner']>

  constructor(private readonly opts: TtsServiceOptions = {}) {
    this.doFetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.doExec = opts.execRunner ?? defaultExec
  }

  async synthesize(rawText: string, input?: { voice?: string; speed?: number }): Promise<TtsSynthesizeResult> {
    const text = sanitizeTextForSpeech(rawText)
    const voice = (input?.voice?.trim() || this.opts.defaultVoice || 'zh-CN-XiaoxiaoNeural').slice(0, 64)
    if (!text) {
      return { ok: false, provider: 'client-speech', text: '', voice, error: '没有可播报的文本内容' }
    }

    // 1. 若配置了 OpenAI 兼容 TTS 端点，优先调用云端高质量语音
    const baseUrl = (this.opts.apiBaseUrl?.() ?? process.env.SA_TTS_BASE_URL ?? '').trim().replace(/\/+$/, '')
    const apiKey = (this.opts.apiKey?.() ?? process.env.SA_TTS_API_KEY ?? '').trim()
    if (baseUrl && apiKey) {
      try {
        const endpoint = baseUrl.endsWith('/audio/speech') ? baseUrl : `${baseUrl}/audio/speech`
        const resp = await this.doFetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: this.opts.model || process.env.SA_TTS_MODEL || 'tts-1',
            input: text,
            voice: voice.includes('Neural') ? 'alloy' : voice,
            response_format: 'mp3',
            ...(typeof input?.speed === 'number' ? { speed: Math.max(0.5, Math.min(2, input.speed)) } : {}),
          }),
        })
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer())
          if (buf.byteLength > 0) {
            return {
              ok: true,
              provider: 'openai',
              mimeType: resp.headers.get('content-type') || 'audio/mpeg',
              audioBase64: buf.toString('base64'),
              byteLength: buf.byteLength,
              text,
              voice,
            }
          }
        }
      } catch { /* 降级至本地引擎 */ }
    }

    // 2. 尝试本机离线引擎合成（仅当非测试显式关闭且平台支持时）
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-tts-'))
    try {
      const mp3File = join(dir, 'reply.mp3')
      const wavFile = join(dir, 'reply.wav')

      // 优先尝试 edge-tts（依次检测 SA_TTS_BIN / STT 虚拟环境 / ~/.local/bin / python -m edge_tts / PATH）
      if (process.env.SA_TTS_ENABLE_LOCAL !== '0') {
        for (const inv of resolveEdgeTtsInvocations()) {
          try {
            await this.doExec(
              inv.cmd,
              [...inv.prefixArgs, '--voice', voice, '--text', text, '--write-media', mp3File],
              { timeoutMs: 12_000 },
            )
            if (existsSync(mp3File)) {
              const buf = readFileSync(mp3File)
              if (buf.byteLength > 0) {
                return { ok: true, provider: 'edge-tts', mimeType: 'audio/mpeg', audioBase64: buf.toString('base64'), byteLength: buf.byteLength, text, voice }
              }
            }
          } catch { /* 继续尝试下一个候选或平台原生语音 */ }
        }

        if (process.platform === 'win32') {
          try {
            // 通过环境变量传入文本与输出路径，杜绝 PowerShell 命令字符串拼接注入风险
            const ps = 'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile($env:GHOSYN_TTS_PATH); $s.Speak($env:GHOSYN_TTS_TEXT); $s.Dispose()'
            await this.doExec('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
              timeoutMs: 12_000,
              env: { ...process.env, GHOSYN_TTS_PATH: wavFile, GHOSYN_TTS_TEXT: text },
            })
            if (existsSync(wavFile)) {
              const buf = readFileSync(wavFile)
              if (buf.byteLength > 44) {
                return { ok: true, provider: 'windows-sapi', mimeType: 'audio/wav', audioBase64: buf.toString('base64'), byteLength: buf.byteLength, text, voice }
              }
            }
          } catch { /* 退回浏览器原生语音 */ }
        } else if (process.platform === 'darwin') {
          try {
            await this.doExec('say', ['-o', wavFile, '--data-format=LEI16@22050', text], { timeoutMs: 12_000 })
            if (existsSync(wavFile)) {
              const buf = readFileSync(wavFile)
              if (buf.byteLength > 44) {
                return { ok: true, provider: 'macos-say', mimeType: 'audio/wav', audioBase64: buf.toString('base64'), byteLength: buf.byteLength, text, voice }
              }
            }
          } catch { /* 退回浏览器原生语音 */ }
        } else {
          try {
            await this.doExec('espeak-ng', ['-v', 'zh', '-w', wavFile, text], { timeoutMs: 10_000 })
            if (existsSync(wavFile)) {
              const buf = readFileSync(wavFile)
              if (buf.byteLength > 44) {
                return { ok: true, provider: 'espeak', mimeType: 'audio/wav', audioBase64: buf.toString('base64'), byteLength: buf.byteLength, text, voice }
              }
            }
          } catch { /* 退回浏览器原生语音 */ }
        }
      }
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }

    // 3. 安全降级至前端 Web Speech Synthesis 原生播报
    return {
      ok: true,
      provider: 'client-speech',
      clientSpeechFallback: true,
      text,
      voice,
    }
  }
}
