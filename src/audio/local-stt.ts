/**
 * 纯本地离线微信语音识别服务与微信 CDN AES-128-ECB 解密器。
 * 零云端依赖：直接调用宿主机独立 venv 中的 `scripts/local-stt.py`（SenseVoiceSmall int8 + pilk + ffmpeg）。
 */
import { execFile } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SttResult =
  | { ok: true; text: string; durationMs?: number }
  | { ok: false; error: string }

export type SttCheckResult = {
  ok: boolean
  modelDir?: string
  modelPath?: string | null
  ffmpeg?: string | null
  missing?: string[]
  error?: string
}

export type SttExecRunner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>

const SILK_MAGIC = Buffer.from('#!SILK_V3', 'ascii')
const SILK_V2_MAGIC = Buffer.from('\x02#!SILK_V3', 'binary')
const AMR_MAGIC = Buffer.from('#!AMR', 'ascii')
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii')
const OGG_MAGIC = Buffer.from('OggS', 'ascii')
const ID3_MAGIC = Buffer.from('ID3', 'ascii')

function startsWithMagic(buf: Buffer, magic: Buffer): boolean {
  return buf.length >= magic.length && buf.subarray(0, magic.length).equals(magic)
}

/**
 * 若缓冲区已是常见明文音频头则直接透传；否则按微信 CDN 规范解析 AES-128-ECB 密钥并解密。
 * 支持 32 位 Hex 密钥、16 字节原始 Base64 密钥、以及 iLink Base64 包裹 32 位 Hex 字符串三种编码。
 */
export function decryptWechatAesEcb(buf: Buffer, aesKey: string): Buffer {
  if (
    startsWithMagic(buf, SILK_MAGIC)
    || startsWithMagic(buf, SILK_V2_MAGIC)
    || startsWithMagic(buf, AMR_MAGIC)
    || startsWithMagic(buf, RIFF_MAGIC)
    || startsWithMagic(buf, OGG_MAGIC)
    || startsWithMagic(buf, ID3_MAGIC)
    || (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3))
  ) {
    return buf
  }

  const trimmed = aesKey.trim()
  if (!trimmed) throw new Error('缺少微信语音解密密钥 aes_key')

  let key16: Buffer | undefined
  if (/^[0-9a-f]{32}$/i.test(trimmed)) {
    key16 = Buffer.from(trimmed, 'hex')
  } else {
    const raw = Buffer.from(trimmed, 'base64')
    if (raw.length === 16) {
      key16 = raw
    } else if (raw.length === 32 && /^[0-9a-f]{32}$/i.test(raw.toString('ascii'))) {
      key16 = Buffer.from(raw.toString('ascii'), 'hex')
    }
  }
  if (!key16 || key16.length !== 16) {
    throw new Error('微信语音 AES-128-ECB 密钥长度无效')
  }

  const decipher = createDecipheriv('aes-128-ecb', key16, null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(buf), decipher.final()])
}

function defaultPythonBin(): string {
  const fromEnv = process.env.SA_STT_PYTHON?.trim()
  if (fromEnv) return fromEnv
  const home = homedir()
  const candidates = process.platform === 'win32'
    ? [
        join(home, 'superagent-tools', 'venvs', 'stt', 'Scripts', 'python.exe'),
        'python',
      ]
    : [
        join(home, 'superagent-tools', 'venvs', 'stt', 'bin', 'python3'),
        join(home, 'superagent-tools', 'venvs', 'stt', 'bin', 'python'),
        'python3',
      ]
  for (const p of candidates) {
    if (p.includes('/') || p.includes('\\')) {
      if (existsSync(p)) return p
    } else {
      return p
    }
  }
  return 'python3'
}

function defaultModelDir(): string {
  return process.env.SA_STT_MODEL_DIR?.trim()
    || join(homedir(), 'superagent-tools', 'models', 'sensevoice-small-int8')
}

function defaultScriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'local-stt.py')
}

async function defaultExecRunner(cmd: string, args: string[], opts: { timeoutMs: number }): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    timeout: opts.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

function parseJsonTail(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch { /* ignore non-JSON debug line */ }
  }
  return undefined
}

function sanitizeFormatExt(format?: string): string {
  const clean = (format ?? 'silk').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  return clean ? `.${clean}` : '.silk'
}

export class LocalSttService {
  private readonly pythonBin: string
  private readonly modelDir: string
  private readonly scriptPath: string
  private readonly execRunner: SttExecRunner

  constructor(opts: {
    pythonBin?: string
    modelDir?: string
    scriptPath?: string
    execRunner?: SttExecRunner
  } = {}) {
    this.pythonBin = opts.pythonBin ?? defaultPythonBin()
    this.modelDir = opts.modelDir ?? defaultModelDir()
    this.scriptPath = opts.scriptPath ?? defaultScriptPath()
    this.execRunner = opts.execRunner ?? defaultExecRunner
  }

  async check(timeoutMs = 15_000): Promise<SttCheckResult> {
    try {
      const { stdout, stderr } = await this.execRunner(
        this.pythonBin,
        [this.scriptPath, '--check', '--model-dir', this.modelDir],
        { timeoutMs },
      )
      const parsed = parseJsonTail(stdout)
      if (!parsed) {
        return { ok: false, error: stderr.trim() || '本地语音环境检测输出格式异常' }
      }
      return parsed as unknown as SttCheckResult
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async transcribeBuffer(audio: Buffer, opts?: { format?: string; timeoutMs?: number }): Promise<SttResult> {
    if (!audio || audio.length === 0) {
      return { ok: false, error: '收到空的语音音频内容' }
    }
    const dir = mkdtempSync(join(tmpdir(), 'sa-stt-'))
    const filePath = join(dir, `voice${sanitizeFormatExt(opts?.format)}`)
    try {
      writeFileSync(filePath, audio)
      const timeoutMs = opts?.timeoutMs ?? 45_000
      const { stdout, stderr } = await this.execRunner(
        this.pythonBin,
        [this.scriptPath, '--input', filePath, '--model-dir', this.modelDir],
        { timeoutMs },
      )
      const parsed = parseJsonTail(stdout)
      if (!parsed) {
        return { ok: false, error: stderr.trim() || '本地语音识别未返回有效结果' }
      }
      if (parsed.ok !== true) {
        return { ok: false, error: typeof parsed.error === 'string' ? parsed.error : '本地语音识别失败' }
      }
      const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      const durationMs = typeof parsed.durationMs === 'number' ? parsed.durationMs : undefined
      return { ok: true, text, ...(durationMs !== undefined ? { durationMs } : {}) }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
