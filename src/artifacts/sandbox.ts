/**
 * 对话内轻量级 Code Interpreter 沙箱（Python / JavaScript）：
 * - 独立临时工作目录隔离，彻底剥离宿主机密钥/环境变量（零 SA_* / API_KEY 透传）
 * - 强制执行超时与 stdout/stderr 大小上限
 * - 自动采集 `$ARTIFACT_OUT_DIR` 内生成的图表、CSV、Excel、HTML、SVG、PDF、PNG 等交付物并注册到 ArtifactStore
 */
import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import type { ArtifactKind, ArtifactRecord, ArtifactStore } from './store.ts'

export interface CodeSandboxInput {
  sessionId: string
  language: 'python' | 'javascript'
  code: string
  timeoutMs?: number
  inputFiles?: ReadonlyArray<{ name: string; content: string | Buffer }>
}

export interface CodeSandboxResult {
  ok: boolean
  language: 'python' | 'javascript'
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
  artifacts: ArtifactRecord[]
}

const MAX_OUTPUT_BYTES = 256 * 1024
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 45_000

const EXT_META: Record<string, { kind: ArtifactKind; mime: string }> = {
  '.html': { kind: 'html', mime: 'text/html; charset=utf-8' },
  '.htm': { kind: 'html', mime: 'text/html; charset=utf-8' },
  '.csv': { kind: 'csv', mime: 'text/csv; charset=utf-8' },
  '.xlsx': { kind: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.pptx': { kind: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  '.svg': { kind: 'svg', mime: 'image/svg+xml' },
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.md': { kind: 'markdown', mime: 'text/markdown; charset=utf-8' },
  '.json': { kind: 'code', mime: 'application/json; charset=utf-8' },
  '.txt': { kind: 'code', mime: 'text/plain; charset=utf-8' },
}

function buildMinimalSafeEnv(outDir: string, workDir: string): NodeJS.ProcessEnv {
  // 严格白名单环境变量，绝不透传宿主机密钥、Token、SA_* 或云凭据
  const safe: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: workDir,
    TMPDIR: workDir,
    TEMP: workDir,
    TMP: workDir,
    ARTIFACT_OUT_DIR: outDir,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    NODE_NO_WARNINGS: '1',
  }
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) safe.SystemRoot = process.env.SystemRoot
    if (process.env.COMSPEC) safe.COMSPEC = process.env.COMSPEC
    if (process.env.USERPROFILE) safe.USERPROFILE = workDir
  }
  return safe
}

const JS_PRELUDE = `
import { writeFileSync as __saWriteFileSync } from 'node:fs';
import { join as __saJoin } from 'node:path';
const ARTIFACT_OUT_DIR = process.env.ARTIFACT_OUT_DIR || '.';
function saveArtifact(filename, content) {
  const safe = String(filename).replace(/^.*[\\\\/]/, '').replace(/[\\x00-\\x1f]/g, '_');
  if (!safe || safe === '.' || safe === '..') throw new Error('无效的交付物文件名');
  __saWriteFileSync(__saJoin(ARTIFACT_OUT_DIR, safe), content);
  return safe;
}
function saveCsv(filename, headers, rows) {
  const esc = v => { const s = v == null ? '' : String(v); return /["\\r\\n,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const body = '\\uFEFF' + [headers.map(esc).join(','), ...rows.map(r => r.map(esc).join(','))].join('\\r\\n') + '\\r\\n';
  return saveArtifact(filename.endsWith('.csv') ? filename : filename + '.csv', body);
}
function saveChart(filename, spec) {
  return saveArtifact(filename.endsWith('.chart.json') ? filename : filename + '.chart.json', JSON.stringify(spec, null, 2));
}
`

const PY_PRELUDE = `
import os, json, csv
ARTIFACT_OUT_DIR = os.environ.get("ARTIFACT_OUT_DIR", ".")
def save_artifact(filename, content):
    safe = os.path.basename(str(filename))
    if not safe or safe in (".", ".."):
        raise ValueError("invalid artifact filename")
    path = os.path.join(ARTIFACT_OUT_DIR, safe)
    mode = "wb" if isinstance(content, (bytes, bytearray)) else "w"
    kwargs = {} if "b" in mode else {"encoding": "utf-8"}
    with open(path, mode, **kwargs) as f:
        f.write(content)
    return safe
def save_csv(filename, headers, rows):
    safe = os.path.basename(str(filename if str(filename).endswith(".csv") else str(filename) + ".csv"))
    path = os.path.join(ARTIFACT_OUT_DIR, safe)
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        if headers: w.writerow(headers)
        w.writerows(rows)
    return safe
def save_chart(filename, spec):
    safe = str(filename) if str(filename).endswith(".chart.json") else str(filename) + ".chart.json"
    return save_artifact(safe, json.dumps(spec, ensure_ascii=False, indent=2))
`

function parseCsvPreview(text: string): { headers: string[]; rows: string[][] } | undefined {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim().length > 0).slice(0, 51)
  if (lines.length === 0) return undefined
  const parseLine = (line: string): string[] => {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1 }
        else inQuotes = !inQuotes
      } else if (ch === ',' && !inQuotes) {
        out.push(cur)
        cur = ''
      } else {
        cur += ch
      }
    }
    out.push(cur)
    return out
  }
  const headers = parseLine(lines[0]!)
  const rows = lines.slice(1).map(parseLine)
  return { headers, rows }
}

export async function runCodeSandbox(
  input: CodeSandboxInput,
  store: ArtifactStore,
  opts?: { redact?: (s: string) => string; pythonBin?: string; nodeBin?: string },
): Promise<CodeSandboxResult> {
  const workDir = mkdtempSync(join(tmpdir(), 'ghosyn-sandbox-'))
  const outDir = join(workDir, 'out')
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const redact = opts?.redact ?? (s => s)
  const timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_TIMEOUT_MS))
  const startedAt = Date.now()

  try {
    for (const file of input.inputFiles ?? []) {
      const safeName = file.name.replace(/^.*[\\/]/, '').replace(/[\x00-\x1f]/g, '_')
      if (safeName && safeName !== '.' && safeName !== '..' && safeName !== 'main.py' && safeName !== 'main.mjs') {
        writeFileSync(join(workDir, safeName), file.content)
      }
    }

    const isPy = input.language === 'python'
    const entryFile = join(workDir, isPy ? 'main.py' : 'main.mjs')
    writeFileSync(entryFile, isPy ? `${PY_PRELUDE}\n${input.code}\n` : `${JS_PRELUDE}\n${input.code}\n`, 'utf8')

    const bin = isPy
      ? (opts?.pythonBin ?? process.env.SA_SANDBOX_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'))
      : (opts?.nodeBin ?? process.execPath)
    // Python 启用 -I -B -X utf8（防止 Windows 下 -I 忽略 PYTHONUTF8 导致中文输出报错）；
    // Node.js >=22.13 启用原生 --permission 隔离，仅允许读写临时 workDir 且禁止派生子进程。
    const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0)
    const nodeMinor = Number(process.versions.node.split('.')[1] ?? 0)
    const canUseNodePermission = !opts?.nodeBin && (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13))
    const args = isPy
      ? ['-I', '-B', '-X', 'utf8', entryFile]
      : canUseNodePermission
        ? ['--permission', `--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`, entryFile]
        : [entryFile]

    const execOutcome = await new Promise<{ exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }>(resolvePromise => {
      execFile(bin, args, {
        cwd: workDir,
        env: buildMinimalSafeEnv(outDir, workDir),
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ exitCode: 0, timedOut: false, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          return
        }
        const errObj = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string }
        const timedOut = Boolean(errObj.killed || errObj.signal === 'SIGTERM')
        const exitCode = typeof errObj.code === 'number' ? errObj.code : 1
        resolvePromise({
          exitCode,
          timedOut,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (errObj.message ?? String(error)),
        })
      })
    })

    // 收集沙箱输出目录中产生的所有交付物（严格使用 lstatSync 拒绝软链接外泄宿主机文件）
    const artifacts: ArtifactRecord[] = []
    const files = readdirSync(outDir).slice(0, 12)
    for (const name of files) {
      const full = join(outDir, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 20 * 1024 * 1024) continue
      const bytes = readFileSync(full)
      if (name.endsWith('.chart.json')) {
        try {
          const spec = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>
          artifacts.push(store.create({
            sessionId: input.sessionId,
            kind: 'chart',
            title: typeof spec.title === 'string' && spec.title.trim() ? spec.title.trim() : name.replace(/\.chart\.json$/, ''),
            filename: name,
            mimeType: 'application/json; charset=utf-8',
            content: bytes,
            previewData: { chart: spec },
            summary: '代码沙箱生成的交互式统计图表',
          }))
          continue
        } catch { /* 退回普通 JSON 处理 */ }
      }
      const ext = extname(name).toLowerCase()
      const meta = EXT_META[ext] ?? { kind: 'file' as ArtifactKind, mime: 'application/octet-stream' }
      let previewData: Record<string, unknown> | undefined
      if (meta.kind === 'csv') {
        const parsed = parseCsvPreview(bytes.toString('utf8'))
        if (parsed) previewData = { table: parsed }
      } else if (meta.kind === 'html' || meta.kind === 'svg' || meta.kind === 'markdown' || meta.kind === 'code') {
        previewData = { textPreview: bytes.toString('utf8').slice(0, 12_000) }
      }
      artifacts.push(store.create({
        sessionId: input.sessionId,
        kind: meta.kind,
        title: name,
        filename: name,
        mimeType: meta.mime,
        content: bytes,
        ...(previewData ? { previewData } : {}),
        summary: `代码沙箱产出（${input.language}）`,
      }))
    }

    return {
      ok: execOutcome.exitCode === 0 && !execOutcome.timedOut,
      language: input.language,
      exitCode: execOutcome.exitCode,
      timedOut: execOutcome.timedOut,
      durationMs: Date.now() - startedAt,
      stdout: redact(execOutcome.stdout).slice(0, 24_000),
      stderr: redact(execOutcome.stderr).slice(0, 12_000),
      artifacts,
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
