/**
 * Magpie 模式跨工具统一同步引擎与服务商策略持久化中心（`ToolSyncService`）。
 *
 * 职责：
 * 1. 统一维护 5 个目标 AI 工具（`pi` / `claude-code` / `codex` / `opencode` / `agy`）的原生 MCP 配置路径与 SKILL 目录；
 * 2. 提供无损 JSONC 节点编辑与节级 TOML 编辑（100% 保留原有 `#` / `//` 注释、缩进与用户手工配置）；
 * 3. 通过 `<stateDir>/tool-sync-manifest.json` 追踪受管条目：取消勾选仅清理 Ghosyn 写入的条目，绝不误删用户手写配置，且保护 `pi` 内置 `superagent`；
 * 4. 写入前强制校验原文件语法并在同目录生成 `.ghosyn.bak` 备份，提供 `previewSync()` Diff 预览与 `applySync()` 原子同步；
 * 5. 将服务商双模式配置（`official` vs `third_party`）与本地代理实测能力结论持久化至 `<stateDir>/tool-provider-policy.json`（零侵入 `OptionsSchema`）。
 */
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ExternalMcpServer, OptionsStore, Provider } from '../admin/options.ts'
import type { SkillRecord, SkillStore } from '../skills/store.ts'
import type {
  SyncToolId,
  ToolAssignmentUpdateRequest,
  ToolMcpAssignmentItem,
  ToolProviderBinding,
  ToolProviderPolicyConfig,
  ToolProxyCapability,
  ToolSkillAssignmentItem,
  ToolSyncExecuteResponse,
  ToolSyncExecuteResult,
  ToolSyncPreviewItem,
  ToolSyncPreviewResponse,
  ToolSyncStateResponse,
  ToolSyncTargetSummary,
} from '../shared/api-types.ts'

export const ALL_SYNC_TOOLS: readonly SyncToolId[] = ['pi', 'claude-code', 'codex', 'opencode', 'agy'] as const

const TOOL_LABELS: Record<SyncToolId, string> = {
  pi: 'Pi Agent',
  'claude-code': 'Claude Code CLI',
  codex: 'OpenAI Codex CLI',
  opencode: 'OpenCode CLI',
  agy: 'Antigravity CLI (AGY)',
}

/** 各工具兼容的模型接口协议白名单（用于三方服务商绑定校验）。 */
export const TOOL_COMPATIBLE_APIS: Record<SyncToolId, ReadonlyArray<Provider['api']>> = {
  'claude-code': ['anthropic-messages'],
  codex: ['openai-responses', 'openai-completions'],
  pi: ['openai-completions', 'anthropic-messages', 'openai-responses'],
  opencode: ['openai-completions', 'anthropic-messages', 'openai-responses'],
  agy: ['openai-completions', 'anthropic-messages', 'openai-responses'],
}

/** 将工具标识（兼容 `pi-cli`）归一化为标准 `SyncToolId`。 */
export function normalizeSyncToolId(raw: string): SyncToolId | undefined {
  const trimmed = raw.trim()
  if (trimmed === 'pi-cli' || trimmed === 'pi') return 'pi'
  if (trimmed === 'claude-code' || trimmed === 'codex' || trimmed === 'opencode' || trimmed === 'agy') {
    return trimmed
  }
  return undefined
}

/** 判断指定服务商协议是否兼容目标工具。 */
export function isProviderApiCompatibleWithTool(toolId: SyncToolId, api: Provider['api']): boolean {
  return TOOL_COMPATIBLE_APIS[toolId].includes(api)
}

export class ToolSyncError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'ToolSyncError'
  }
}

interface SyncManifest {
  version: number
  lastSyncedAt?: string
  tools: Partial<Record<SyncToolId, { mcpIds: string[]; skillSlugs: string[] }>>
}

interface PersistedPolicyFile {
  version: number
  policy: ToolProviderPolicyConfig
  proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>>
}

export interface ToolNativePaths {
  toolId: SyncToolId
  label: string
  mcpPath: string
  mcpKey: string
  mcpFormat: 'json' | 'jsonc' | 'toml'
  skillsDir: string
  pathDetected: boolean
  warning?: string
}

export interface ToolSyncServiceDeps {
  stateDir: string
  optionsStore: Pick<OptionsStore, 'get' | 'updateMcp'>
  skillsStore: Pick<SkillStore, 'list' | 'get' | 'update'>
  homeDir?: string
  env?: Record<string, string | undefined>
  now?: () => Date
}

function writeAtomic(file: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode })
    renameSync(tmp, file)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

function createBackup(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  const bak = `${filePath}.ghosyn.bak`
  copyFileSync(filePath, bak)
  return bak
}

/** 剥离 JSONC 注释与尾逗号后校验合法性（仅用于解析校验，不破坏原文本）。 */
export function stripJsoncCommentsAndTrailingCommas(text: string): string {
  let out = ''
  let i = 0
  const n = text.length
  let inString = false
  let escaped = false

  // 第一步：去除 // 单行注释与 /* */ 块注释（保留字符串字面量与换行符对齐行号）
  while (i < n) {
    const ch = text[i]!
    const next = i + 1 < n ? text[i + 1]! : ''
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n'
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }

  // 第二步：剥离对象或数组闭合前的尾逗号
  let cleaned = ''
  inString = false
  escaped = false
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }
    if (ch === ',') {
      let j = idx + 1
      while (j < out.length && /\s/.test(out[j]!)) j += 1
      if (j < out.length && (out[j] === '}' || out[j] === ']')) {
        continue
      }
    }
    cleaned += ch
  }
  return cleaned
}

export function parseJsoncObject(text: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: true, data: {} }
  try {
    const cleaned = stripJsoncCommentsAndTrailingCommas(text)
    const parsed = JSON.parse(cleaned) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: '根节点必须是 JSON 对象（{ ... }）' }
    }
    return { ok: true, data: parsed as Record<string, unknown> }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function skipWsAndComments(text: string, pos: number): number {
  let i = pos
  const n = text.length
  while (i < n) {
    const ch = text[i]!
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2
      while (i < n && text[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    break
  }
  return i
}

function readJsonStringEnd(text: string, startQuote: number): number {
  let i = startQuote + 1
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '"') return i + 1
    i += 1
  }
  return text.length
}

function readJsonValueEnd(text: string, start: number): number {
  const i = skipWsAndComments(text, start)
  const ch = text[i]
  if (ch === '"') return readJsonStringEnd(text, i)
  if (ch === '{' || ch === '[') {
    const closeCh = ch === '{' ? '}' : ']'
    let depth = 0
    let cur = i
    while (cur < text.length) {
      const c = text[cur]!
      if (c === '"') {
        cur = readJsonStringEnd(text, cur)
        continue
      }
      if (c === '/' && text[cur + 1] === '/') {
        cur += 2
        while (cur < text.length && text[cur] !== '\n') cur += 1
        continue
      }
      if (c === '/' && text[cur + 1] === '*') {
        cur += 2
        while (cur < text.length && !(text[cur] === '*' && text[cur + 1] === '/')) cur += 1
        cur += 2
        continue
      }
      if (c === '{' || c === '[') depth += 1
      else if (c === '}' || c === ']') {
        depth -= 1
        if (depth === 0) return cur + 1
        if (c === closeCh && depth < 0) return cur + 1
      }
      cur += 1
    }
    return text.length
  }
  // 原始值（数字 / true / false / null）
  let cur = i
  while (cur < text.length && !/[\s,}\]/]/.test(text[cur]!)) cur += 1
  return cur
}

interface JsoncPropSpan {
  key: string
  keyStart: number
  valStart: number
  valEnd: number
}

function scanObjectProps(text: string, objOpenBrace: number): { props: JsoncPropSpan[]; closeBrace: number } {
  const props: JsoncPropSpan[] = []
  let i = skipWsAndComments(text, objOpenBrace + 1)
  while (i < text.length) {
    if (text[i] === '}') {
      return { props, closeBrace: i }
    }
    if (text[i] !== '"') {
      i += 1
      continue
    }
    const keyStart = i
    const keyEnd = readJsonStringEnd(text, i)
    let key = text.slice(keyStart + 1, keyEnd - 1)
    try { key = JSON.parse(text.slice(keyStart, keyEnd)) as string } catch { /* keep raw */ }
    i = skipWsAndComments(text, keyEnd)
    if (text[i] !== ':') {
      i += 1
      continue
    }
    const valStart = skipWsAndComments(text, i + 1)
    const valEnd = readJsonValueEnd(text, valStart)
    props.push({ key, keyStart, valStart, valEnd })
    i = skipWsAndComments(text, valEnd)
    if (text[i] === ',') {
      i = skipWsAndComments(text, i + 1)
    }
  }
  return { props, closeBrace: text.length }
}

function formatIndentedJson(value: unknown, baseIndent: string): string {
  const lines = JSON.stringify(value, null, 2).split('\n')
  if (lines.length <= 1) return lines[0] ?? 'null'
  return [lines[0]!, ...lines.slice(1).map(l => `${baseIndent}${l}`)].join('\n')
}

/**
 * 无损修改 JSONC 文档内顶层对象的某个子对象键（例如 `mcpServers` 或 `mcp`）：
 * 仅增删改指定受管条目，完整保留原文件的注释、空白与用户手写条目。
 */
export function editJsoncSectionEntries(
  originalText: string,
  sectionKey: string,
  desiredEntries: Record<string, unknown>,
  removeKeys: ReadonlySet<string>,
): { ok: true; text: string } | { ok: false; error: string } {
  const baseText = originalText.trim() ? originalText : '{\n}\n'
  const parsedCheck = parseJsoncObject(baseText)
  if (!parsedCheck.ok) {
    return { ok: false, error: `配置文件语法损坏，已中止修改以保护原文件：${parsedCheck.error}` }
  }

  const rootOpen = skipWsAndComments(baseText, 0)
  if (baseText[rootOpen] !== '{') {
    return { ok: false, error: '配置文件根节点不是有效对象' }
  }
  const rootScan = scanObjectProps(baseText, rootOpen)
  const sectionProp = rootScan.props.find(p => p.key === sectionKey)

  let nextText = baseText

  if (!sectionProp) {
    // 若没有任何要新增的条目，且目标节原本不存在，则保持原文本不变
    if (Object.keys(desiredEntries).length === 0) {
      return { ok: true, text: originalText }
    }
    const sectionBlock = formatIndentedJson(desiredEntries, '  ')
    const insertProp = `  ${JSON.stringify(sectionKey)}: ${sectionBlock}`
    if (rootScan.props.length === 0) {
      const hasNewline = baseText.slice(rootOpen, rootScan.closeBrace).includes('\n')
      nextText = hasNewline
        ? `${baseText.slice(0, rootScan.closeBrace)}${insertProp}\n${baseText.slice(rootScan.closeBrace)}`
        : `{\n${insertProp}\n}\n`
    } else {
      const last = rootScan.props[rootScan.props.length - 1]!
      const afterLast = skipWsAndComments(baseText, last.valEnd)
      const needsComma = baseText[afterLast] !== ','
      const insertAt = needsComma ? last.valEnd : afterLast + 1
      nextText = `${baseText.slice(0, insertAt)}${needsComma ? ',' : ''}\n${insertProp}${baseText.slice(insertAt)}`
    }
  } else {
    const secStart = sectionProp.valStart
    if (nextText[secStart] !== '{') {
      return { ok: false, error: `字段 "${sectionKey}" 不是对象，无法安全写入` }
    }
    const secScan = scanObjectProps(nextText, secStart)
    const existingKeys = new Set(secScan.props.map(p => p.key))

    // 决定最终要保留与写入的条目集合：
    // 1) 更新已存在且在 desiredEntries 中的键（原地替换 valStart..valEnd）
    // 2) 删除在 removeKeys 中且不在 desiredEntries 中的键
    // 3) 追加 desiredEntries 中尚不存在的键
    const toUpdate = secScan.props.filter(p => Object.prototype.hasOwnProperty.call(desiredEntries, p.key))
    const toDelete = secScan.props.filter(p => removeKeys.has(p.key) && !Object.prototype.hasOwnProperty.call(desiredEntries, p.key))
    const toAdd = Object.entries(desiredEntries).filter(([k]) => !existingKeys.has(k))

    // 先处理删除与更新（从后往前按字符偏移替换，保证前序偏移不漂移）
    const remainingProps = secScan.props.filter(p => !toDelete.includes(p))
    const ops: Array<{ start: number; end: number; replacement: string }> = []

    for (const p of toUpdate) {
      // 计算该行缩进以对齐输出格式
      const lineStart = nextText.lastIndexOf('\n', p.keyStart) + 1
      const indentMatch = /^[ \t]*/.exec(nextText.slice(lineStart, p.keyStart))
      const indent = indentMatch?.[0] ?? '    '
      ops.push({
        start: p.valStart,
        end: p.valEnd,
        replacement: formatIndentedJson(desiredEntries[p.key], indent),
      })
    }

    for (const p of toDelete) {
      // 确定删除范围：优先连同整行和尾随逗号一起删除，保留前后注释
      const afterVal = skipWsAndComments(nextText, p.valEnd)
      const hasTrailingComma = nextText[afterVal] === ','
      const lineStart = nextText.lastIndexOf('\n', p.keyStart)
      const onlyWsBeforeKey = lineStart >= 0 && /^[ \t]*$/.test(nextText.slice(lineStart + 1, p.keyStart))

      let delStart = onlyWsBeforeKey ? lineStart : p.keyStart
      let delEnd = hasTrailingComma ? afterVal + 1 : p.valEnd

      // 如果没有尾逗号且前面仍有保留属性，同时清理前一个属性后的逗号
      if (!hasTrailingComma) {
        const idxInSec = secScan.props.indexOf(p)
        // 找到前一个未被删除的属性，若它是新的最后一个属性，去掉它后面的逗号
        const prevKept = secScan.props.slice(0, idxInSec).reverse().find(prev => !toDelete.includes(prev))
        if (prevKept) {
          const commaPos = skipWsAndComments(nextText, prevKept.valEnd)
          if (nextText[commaPos] === ',') {
            ops.push({ start: commaPos, end: commaPos + 1, replacement: '' })
          }
        }
      }

      // 若是行首且整行结束后直接换行，把换行后到 delEnd 的尾部空格一并清理
      if (onlyWsBeforeKey) {
        const afterEnd = nextText.slice(delEnd)
        const trailWs = /^[ \t]*(?=\r?\n)/.exec(afterEnd)
        if (trailWs) delEnd += trailWs[0].length
      }

      // 防止删除后紧邻上一个属性时出现多余尾部逗号（当删除的是最后一个属性且前面还有其他被删属性时上面已处理，这里兜底检查）
      if (delStart < secStart + 1) delStart = secStart + 1
      ops.push({ start: delStart, end: delEnd, replacement: '' })
    }

    // 校验如果全部属性都被删光了且没有新增属性，清理残留逗号
    ops.sort((a, b) => b.start - a.start)
    for (const op of ops) {
      nextText = `${nextText.slice(0, op.start)}${op.replacement}${nextText.slice(op.end)}`
    }

    // 重新扫描 section 以便追加新属性
    if (toAdd.length > 0) {
      const reScanRoot = scanObjectProps(nextText, skipWsAndComments(nextText, 0))
      const reSec = reScanRoot.props.find(p => p.key === sectionKey)!
      const reInner = scanObjectProps(nextText, reSec.valStart)
      const secLineStart = nextText.lastIndexOf('\n', reSec.keyStart) + 1
      const secIndent = (/^[ \t]*/.exec(nextText.slice(secLineStart, reSec.keyStart))?.[0]) ?? '  '
      const childIndent = `${secIndent}  `
      const renderedAdds = toAdd
        .map(([k, v]) => `${childIndent}${JSON.stringify(k)}: ${formatIndentedJson(v, childIndent)}`)
        .join(',\n')

      if (reInner.props.length === 0) {
        const inside = nextText.slice(reSec.valStart + 1, reInner.closeBrace)
        const hasComment = inside.includes('//') || inside.includes('/*')
        if (hasComment) {
          nextText = `${nextText.slice(0, reInner.closeBrace)}${renderedAdds}\n${secIndent}${nextText.slice(reInner.closeBrace)}`
        } else {
          nextText = `${nextText.slice(0, reSec.valStart + 1)}\n${renderedAdds}\n${secIndent}${nextText.slice(reInner.closeBrace)}`
        }
      } else {
        const lastKept = reInner.props[reInner.props.length - 1]!
        const afterLast = skipWsAndComments(nextText, lastKept.valEnd)
        const hasComma = nextText[afterLast] === ','
        const insertAt = hasComma ? afterLast + 1 : lastKept.valEnd
        nextText = `${nextText.slice(0, insertAt)}${hasComma ? '' : ','}\n${renderedAdds}${nextText.slice(insertAt)}`
      }
    } else if (remainingProps.length === 0) {
      // 如果删除后一个属性都不剩，检查是否有残留孤立逗号
      const reScanRoot = scanObjectProps(nextText, skipWsAndComments(nextText, 0))
      const reSec = reScanRoot.props.find(p => p.key === sectionKey)
      if (reSec && nextText[reSec.valStart] === '{') {
        const reInner = scanObjectProps(nextText, reSec.valStart)
        if (reInner.props.length === 0) {
          const innerSlice = nextText.slice(reSec.valStart + 1, reInner.closeBrace)
          if (innerSlice.trim() === ',') {
            nextText = `${nextText.slice(0, reSec.valStart + 1)}${nextText.slice(reInner.closeBrace)}`
          }
        }
      }
    }
  }

  // 写回前二次校验确保编辑产物语法完全合法
  const finalCheck = parseJsoncObject(nextText)
  if (!finalCheck.ok) {
    return { ok: false, error: `生成的新配置文件未通过语法校验：${finalCheck.error}` }
  }
  return { ok: true, text: nextText.endsWith('\n') ? nextText : `${nextText}\n` }
}

/** 从 JSONC 对象中提取目标节的键列表（如 `mcpServers` 或 `mcp`）。 */
export function extractJsoncSectionKeys(text: string, sectionKey: string): string[] {
  const parsed = parseJsoncObject(text)
  if (!parsed.ok) return []
  const section = parsed.data[sectionKey]
  if (typeof section !== 'object' || section === null || Array.isArray(section)) return []
  return Object.keys(section as Record<string, unknown>)
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value)
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

interface TomlLineScanState {
  headers: Array<{ lineIdx: number; line: string; mcpId?: string }>
}

/** 扫描 TOML 行状态（复用在语法校验与节头边界提取，跳过多行字符串与多行数组内部）。 */
function scanTomlDocument(text: string): { ok: true; headers: TomlLineScanState['headers'] } | { ok: false; error: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let inMultilineBasic = false
  let inMultilineLiteral = false
  let arrayBracketDepth = 0
  const headers: TomlLineScanState['headers'] = []

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!
    const startedInMultiline = inMultilineBasic || inMultilineLiteral
    const startedArrayDepth = arrayBracketDepth
    let i = 0

    while (i < rawLine.length) {
      if (inMultilineBasic) {
        if (rawLine[i] === '\\') {
          i += 2
          continue
        }
        if (rawLine.slice(i, i + 3) === '"""') {
          inMultilineBasic = false
          i += 3
          continue
        }
        i += 1
        continue
      }
      if (inMultilineLiteral) {
        if (rawLine.slice(i, i + 3) === "'''") {
          inMultilineLiteral = false
          i += 3
          continue
        }
        i += 1
        continue
      }
      const ch = rawLine[i]!
      if (ch === '#') break
      if (rawLine.slice(i, i + 3) === '"""') {
        inMultilineBasic = true
        i += 3
        continue
      }
      if (rawLine.slice(i, i + 3) === "'''") {
        inMultilineLiteral = true
        i += 3
        continue
      }
      if (ch === '"') {
        let j = i + 1
        let closed = false
        while (j < rawLine.length) {
          if (rawLine[j] === '\\') { j += 2; continue }
          if (rawLine[j] === '"') { closed = true; break }
          j += 1
        }
        if (!closed) return { ok: false, error: `第 ${idx + 1} 行存在未闭合的双引号字符串` }
        i = j + 1
        continue
      }
      if (ch === "'") {
        const closePos = rawLine.indexOf("'", i + 1)
        if (closePos < 0) return { ok: false, error: `第 ${idx + 1} 行存在未闭合的单引号字符串` }
        i = closePos + 1
        continue
      }
      if (ch === '[') arrayBracketDepth += 1
      else if (ch === ']') arrayBracketDepth -= 1
      i += 1
    }

    if (arrayBracketDepth < 0) {
      return { ok: false, error: `第 ${idx + 1} 行存在多余的 "]" 括号` }
    }

    // 多行字符串或多行数组的延续行/闭合行不做单行键值语法要求
    if (!startedInMultiline && startedArrayDepth === 0 && !inMultilineBasic && !inMultilineLiteral && arrayBracketDepth === 0) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      if (trimmed.startsWith('[')) {
        if (!/^\[{1,2}[^\[\]]+\]{1,2}\s*(?:#.*)?$/.test(trimmed)) {
          return { ok: false, error: `第 ${idx + 1} 行 TOML 节头格式不合法：${trimmed.slice(0, 60)}` }
        }
        const mcpId = trimmed.startsWith('[[') ? undefined : parseTomlHeaderMcpId(trimmed)
        headers.push({ lineIdx: idx, line: rawLine, ...(mcpId ? { mcpId } : {}) })
      } else if (!trimmed.includes('=')) {
        return { ok: false, error: `第 ${idx + 1} 行缺少 "=" 赋值符：${trimmed.slice(0, 60)}` }
      }
    }
  }

  if (inMultilineBasic || inMultilineLiteral) {
    return { ok: false, error: '存在未闭合的多行字符串' }
  }
  if (arrayBracketDepth !== 0) {
    return { ok: false, error: '存在未闭合的数组括号 "["' }
  }
  return { ok: true, headers }
}

/** 校验 TOML 基础语法完整性，防止对损坏的 config.toml 执行写入。 */
export function validateBasicTomlSyntax(text: string): { ok: true } | { ok: false; error: string } {
  const scanned = scanTomlDocument(text)
  return scanned.ok ? { ok: true } : scanned
}

function parseTomlHeaderMcpId(line: string): string | undefined {
  const m = /^\s*\[mcp_servers\.([A-Za-z0-9_-]+|"[^"]+"|'[^']+')(?:\.[^\[\]]+)?\]\s*(?:#.*)?$/.exec(line)
  if (!m?.[1]) return undefined
  const raw = m[1]
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1)
  }
  return raw
}

function renderCodexMcpTomlSection(server: ExternalMcpServer): string[] {
  const secId = /^[A-Za-z0-9_-]+$/.test(server.id) ? server.id : JSON.stringify(server.id)
  const lines: string[] = [`[mcp_servers.${secId}]`]
  if (server.transport === 'stdio') {
    lines.push(`command = ${escapeTomlString(server.command)}`)
    if (server.args.length > 0) {
      lines.push(`args = [${server.args.map(escapeTomlString).join(', ')}]`)
    }
    const envEntries = Object.entries(server.env ?? {})
    if (envEntries.length > 0) {
      lines.push('')
      lines.push(`[mcp_servers.${secId}.env]`)
      for (const [k, v] of envEntries) {
        lines.push(`${formatTomlKey(k)} = ${escapeTomlString(v)}`)
      }
    }
  } else {
    lines.push(`url = ${escapeTomlString(server.url)}`)
    const headerEntries = Object.entries(server.headers ?? {})
    if (headerEntries.length > 0) {
      lines.push('')
      lines.push(`[mcp_servers.${secId}.http_headers]`)
      for (const [k, v] of headerEntries) {
        lines.push(`${formatTomlKey(k)} = ${escapeTomlString(v)}`)
      }
    }
  }
  return lines
}

/**
 * 节级无损编辑 Codex `config.toml`：
 * 仅增删改 `[mcp_servers.<id>]`（及其子表）且精确保留文件中全部 `#` 注释与其余配置节。
 */
export function editCodexTomlMcpSections(
  originalText: string,
  desiredServers: readonly ExternalMcpServer[],
  removeIds: ReadonlySet<string>,
): { ok: true; text: string } | { ok: false; error: string } {
  let headers: TomlLineScanState['headers'] = []
  if (originalText.trim()) {
    const check = scanTomlDocument(originalText)
    if (!check.ok) {
      return { ok: false, error: `Codex config.toml 语法校验未通过，已中止写入：${check.error}` }
    }
    headers = check.headers
  }

  const eol = originalText.includes('\r\n') ? '\r\n' : '\n'
  const rawLines = originalText ? originalText.replace(/\r\n/g, '\n').split('\n') : []
  // 去掉末尾仅用于收尾换行产生的空串
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()

  const desiredMap = new Map(desiredServers.map(s => [s.id, s]))

  interface TomlSectionBlock {
    startLine: number
    endLine: number // exclusive（包含所属键值与中间注释，不包含下一节头之前紧挨的注释/空行）
    headerLine: string
    mcpId?: string
  }

  const blocks: TomlSectionBlock[] = headers.map((h, idx) => {
    const nextHeaderLine = idx + 1 < headers.length ? headers[idx + 1]!.lineIdx : rawLines.length
    // 向前回退：下一节头前紧邻的 `#` 注释和空行属于下一节，不属于当前受管 MCP 节
    let endLine = nextHeaderLine
    while (endLine > h.lineIdx + 1) {
      const prev = rawLines[endLine - 1]!.trim()
      if (prev === '' || prev.startsWith('#')) {
        endLine -= 1
      } else {
        break
      }
    }
    return {
      startLine: h.lineIdx,
      endLine,
      headerLine: h.line,
      ...(h.mcpId ? { mcpId: h.mcpId } : {}),
    }
  })

  // 将同一 mcpId 的主表与子表（如 `.env` / `.http_headers`）合并处理：
  // 首次出现的位置用于原地替换为新渲染的完整节；后续同 ID 子表或待删除 ID 直接删除。
  const seenDesired = new Set<string>()
  const skipLineRanges: Array<{ start: number; end: number; replacement?: string[] }> = []

  for (const blk of blocks) {
    if (!blk.mcpId) continue
    const isDesired = desiredMap.has(blk.mcpId)
    const isRemoved = removeIds.has(blk.mcpId) && !isDesired
    if (!isDesired && !isRemoved) continue

    if (isDesired && !seenDesired.has(blk.mcpId)) {
      seenDesired.add(blk.mcpId)
      skipLineRanges.push({
        start: blk.startLine,
        end: blk.endLine,
        replacement: renderCodexMcpTomlSection(desiredMap.get(blk.mcpId)!),
      })
    } else {
      // 删除该子表或待移除受管节（同时吸收紧随其后的一条冗余空行，避免产生连续空行）
      let end = blk.endLine
      if (end < rawLines.length && rawLines[end]!.trim() === '') {
        end += 1
      }
      skipLineRanges.push({ start: blk.startLine, end })
    }
  }

  const nextLines: string[] = []
  let cursor = 0
  for (const range of skipLineRanges) {
    while (cursor < range.start) {
      nextLines.push(rawLines[cursor]!)
      cursor += 1
    }
    if (range.replacement) {
      nextLines.push(...range.replacement)
    }
    cursor = range.end
  }
  while (cursor < rawLines.length) {
    nextLines.push(rawLines[cursor]!)
    cursor += 1
  }

  // 追加尚未存在于文件中的新受管 MCP 节
  const toAppend = desiredServers.filter(s => !seenDesired.has(s.id))
  for (const srv of toAppend) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() !== '') {
      nextLines.push('')
    }
    nextLines.push(...renderCodexMcpTomlSection(srv))
  }

  // 折叠首尾多余空行
  while (nextLines.length > 0 && nextLines[0]!.trim() === '') nextLines.shift()
  while (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() === '') nextLines.pop()

  const text = nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : ''
  if (text.trim()) {
    const finalCheck = validateBasicTomlSyntax(text)
    if (!finalCheck.ok) {
      return { ok: false, error: `生成的新 Codex config.toml 未通过语法校验：${finalCheck.error}` }
    }
  }
  return { ok: true, text }
}

/** 构造统一线级 Unified Diff 文本供同步预览使用。 */
function buildSimpleDiff(pathLabel: string, before: string, after: string): string {
  if (before === after) return ''
  const oldLines = before ? before.replace(/\r\n/g, '\n').split('\n') : []
  const newLines = after ? after.replace(/\r\n/g, '\n').split('\n') : []
  const out: string[] = [`--- a/${pathLabel}`, `+++ b/${pathLabel}`]
  const max = Math.max(oldLines.length, newLines.length)
  for (let i = 0; i < max; i += 1) {
    const o = oldLines[i]
    const n = newLines[i]
    if (o === n) {
      if (o !== undefined) out.push(` ${o}`)
    } else {
      if (o !== undefined) out.push(`-${o}`)
      if (n !== undefined) out.push(`+${n}`)
    }
  }
  return out.join('\n')
}

function formatNativeSkillMarkdown(skill: SkillRecord): string {
  const quote = (s: string): string => JSON.stringify(s)
  return [
    '---',
    `name: ${quote(skill.name)}`,
    `slug: ${quote(skill.slug)}`,
    `description: ${quote(skill.description)}`,
    `triggers: ${JSON.stringify(skill.triggers)}`,
    `tags: ${JSON.stringify(skill.tags)}`,
    `ghosynManaged: true`,
    `skillId: ${quote(skill.id)}`,
    `updatedAt: ${quote(skill.updatedAt)}`,
    '---',
    '',
    skill.content.trim(),
    '',
  ].join('\n')
}

function toStandardMcpEntry(srv: ExternalMcpServer): Record<string, unknown> {
  if (srv.transport === 'stdio') {
    return {
      command: srv.command,
      args: [...srv.args],
      ...(Object.keys(srv.env ?? {}).length > 0 ? { env: { ...srv.env } } : {}),
    }
  }
  return {
    type: srv.transport,
    url: srv.url,
    ...(Object.keys(srv.headers ?? {}).length > 0 ? { headers: { ...srv.headers } } : {}),
  }
}

function toOpenCodeMcpEntry(srv: ExternalMcpServer): Record<string, unknown> {
  if (srv.transport === 'stdio') {
    return {
      type: 'local',
      command: [srv.command, ...srv.args].filter(Boolean),
      ...(Object.keys(srv.env ?? {}).length > 0 ? { environment: { ...srv.env } } : {}),
      enabled: true,
    }
  }
  return {
    type: 'remote',
    url: srv.url,
    ...(Object.keys(srv.headers ?? {}).length > 0 ? { headers: { ...srv.headers } } : {}),
    enabled: true,
  }
}

export class ToolSyncService {
  private readonly stateDir: string
  private readonly homeDir: string
  private readonly env: Record<string, string | undefined>
  private readonly now: () => Date
  private readonly manifestFile: string
  private readonly policyFile: string

  constructor(private readonly deps: ToolSyncServiceDeps) {
    this.stateDir = deps.stateDir
    this.homeDir = deps.homeDir ?? homedir()
    this.env = deps.env ?? process.env
    this.now = deps.now ?? (() => new Date())
    this.manifestFile = join(this.stateDir, 'tool-sync-manifest.json')
    this.policyFile = join(this.stateDir, 'tool-provider-policy.json')
  }

  /** 解析 5 个目标工具在本机/测试环境中的原生 MCP 与 SKILL 路径。 */
  resolveToolPaths(toolId: SyncToolId): ToolNativePaths {
    switch (toolId) {
      case 'claude-code': {
        const cfgDir = this.env.CLAUDE_CONFIG_DIR?.trim()
        const mcpPath = cfgDir ? join(cfgDir, '.claude.json') : join(this.homeDir, '.claude.json')
        const skillsDir = cfgDir ? join(cfgDir, 'skills') : join(this.homeDir, '.claude', 'skills')
        return {
          toolId,
          label: TOOL_LABELS[toolId],
          mcpPath,
          mcpKey: 'mcpServers',
          mcpFormat: 'json',
          skillsDir,
          pathDetected: existsSync(mcpPath) || existsSync(dirname(mcpPath)),
        }
      }
      case 'codex': {
        const codexHome = this.env.CODEX_HOME?.trim() || join(this.homeDir, '.codex')
        const mcpPath = join(codexHome, 'config.toml')
        const skillsDir = join(codexHome, 'skills')
        return {
          toolId,
          label: TOOL_LABELS[toolId],
          mcpPath,
          mcpKey: 'mcp_servers',
          mcpFormat: 'toml',
          skillsDir,
          pathDetected: existsSync(mcpPath) || existsSync(codexHome),
        }
      }
      case 'pi': {
        const piDir = this.env.PI_CODING_AGENT_DIR?.trim() || join(this.homeDir, '.pi', 'agent')
        const mcpPath = join(piDir, 'mcp.json')
        const skillsDir = join(piDir, 'skills')
        return {
          toolId,
          label: TOOL_LABELS[toolId],
          mcpPath,
          mcpKey: 'mcpServers',
          mcpFormat: 'json',
          skillsDir,
          pathDetected: existsSync(mcpPath) || existsSync(piDir),
        }
      }
      case 'opencode': {
        const ocDir = this.env.OPENCODE_CONFIG_DIR?.trim()
          || join(this.env.XDG_CONFIG_HOME?.trim() || join(this.homeDir, '.config'), 'opencode')
        const jsoncPath = join(ocDir, 'opencode.jsonc')
        const jsonPath = join(ocDir, 'opencode.json')
        const mcpPath = existsSync(jsoncPath) ? jsoncPath : existsSync(jsonPath) ? jsonPath : jsoncPath
        const skillsDir = join(ocDir, 'skills')
        return {
          toolId,
          label: TOOL_LABELS[toolId],
          mcpPath,
          mcpKey: 'mcp',
          mcpFormat: mcpPath.endsWith('.jsonc') ? 'jsonc' : 'json',
          skillsDir,
          pathDetected: existsSync(mcpPath) || existsSync(ocDir),
        }
      }
      case 'agy': {
        const agyHome = this.env.AGY_HOME?.trim()
        if (agyHome) {
          const mcpConfig = join(agyHome, 'mcp_config.json')
          const mcpPlain = join(agyHome, 'mcp.json')
          const mcpPath = existsSync(mcpConfig) ? mcpConfig : mcpPlain
          return {
            toolId,
            label: TOOL_LABELS[toolId],
            mcpPath,
            mcpKey: 'mcpServers',
            mcpFormat: 'json',
            skillsDir: join(agyHome, 'skills'),
            pathDetected: existsSync(mcpPath) || existsSync(agyHome),
          }
        }
        const candidates = [
          join(this.homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
          join(this.homeDir, '.gemini', 'antigravity-cli', 'mcp_config.json'),
          join(this.homeDir, '.antigravity', 'mcp_config.json'),
        ]
        const hit = candidates.find(p => existsSync(p))
          ?? candidates.find(p => existsSync(dirname(p)))
          ?? candidates[0]!
        const baseDir = dirname(hit)
        return {
          toolId,
          label: TOOL_LABELS[toolId],
          mcpPath: hit,
          mcpKey: 'mcpServers',
          mcpFormat: 'json',
          skillsDir: join(baseDir, 'skills'),
          pathDetected: existsSync(hit) || existsSync(baseDir),
        }
      }
    }
  }

  private readManifest(): SyncManifest {
    try {
      if (!existsSync(this.manifestFile)) return { version: 1, tools: {} }
      const raw = JSON.parse(readFileSync(this.manifestFile, 'utf8')) as Partial<SyncManifest>
      return {
        version: 1,
        ...(typeof raw.lastSyncedAt === 'string' ? { lastSyncedAt: raw.lastSyncedAt } : {}),
        tools: raw.tools && typeof raw.tools === 'object' ? raw.tools : {},
      }
    } catch {
      return { version: 1, tools: {} }
    }
  }

  private writeManifest(manifest: SyncManifest): void {
    writeAtomic(this.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 0o600)
  }

  private readPolicyFile(): PersistedPolicyFile {
    const fallback: PersistedPolicyFile = {
      version: 1,
      policy: { defaultMode: 'official', tools: {} },
      proxyCapabilities: {},
    }
    try {
      if (!existsSync(this.policyFile)) return fallback
      const parsed = JSON.parse(readFileSync(this.policyFile, 'utf8')) as Partial<PersistedPolicyFile>
      const rawPolicy = parsed.policy
      const defaultMode = rawPolicy?.defaultMode === 'third_party' ? 'third_party' : 'official'
      const tools: Partial<Record<SyncToolId, ToolProviderBinding>> = {}
      if (rawPolicy?.tools && typeof rawPolicy.tools === 'object') {
        for (const [k, v] of Object.entries(rawPolicy.tools)) {
          const normId = normalizeSyncToolId(k)
          if (!normId || !v || typeof v !== 'object') continue
          tools[normId] = {
            mode: v.mode === 'third_party' ? 'third_party' : 'official',
            ...(typeof v.providerId === 'string' && v.providerId.trim() ? { providerId: v.providerId.trim() } : {}),
            ...(typeof v.model === 'string' && v.model.trim() ? { model: v.model.trim() } : {}),
            ...(v.modelOverride && typeof v.modelOverride === 'object' ? { modelOverride: { ...v.modelOverride } } : {}),
          }
        }
      }
      const proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>> = {}
      if (parsed.proxyCapabilities && typeof parsed.proxyCapabilities === 'object') {
        for (const [k, v] of Object.entries(parsed.proxyCapabilities)) {
          const normId = normalizeSyncToolId(k)
          if (!normId || !v || typeof v !== 'object') continue
          proxyCapabilities[normId] = { ...v, toolId: normId }
        }
      }
      return {
        version: 1,
        policy: {
          defaultMode,
          ...(typeof rawPolicy?.defaultProviderId === 'string' && rawPolicy.defaultProviderId.trim()
            ? { defaultProviderId: rawPolicy.defaultProviderId.trim() }
            : {}),
          ...(typeof rawPolicy?.defaultModel === 'string' && rawPolicy.defaultModel.trim()
            ? { defaultModel: rawPolicy.defaultModel.trim() }
            : {}),
          tools,
          ...(typeof rawPolicy?.updatedAt === 'string' ? { updatedAt: rawPolicy.updatedAt } : {}),
        },
        proxyCapabilities,
      }
    } catch {
      return fallback
    }
  }

  private writePolicyFile(data: PersistedPolicyFile): void {
    writeAtomic(this.policyFile, `${JSON.stringify(data, null, 2)}\n`, 0o600)
  }

  /** 读取当前模型服务商双模式策略配置。 */
  getProviderPolicy(): { policy: ToolProviderPolicyConfig; proxyCapabilities: Partial<Record<SyncToolId, ToolProxyCapability>> } {
    const f = this.readPolicyFile()
    return { policy: f.policy, proxyCapabilities: f.proxyCapabilities }
  }

  /** 校验并更新模型服务商双模式策略（强制检查服务商存在性、启用状态与协议兼容性）。 */
  updateProviderPolicy(input: ToolProviderPolicyConfig): ToolProviderPolicyConfig {
    const models = this.deps.optionsStore.get().models
    const providerById = new Map(models.providers.map(p => [p.id, p]))
    const defaultMode = input.defaultMode === 'third_party' ? 'third_party' : 'official'
    const defaultProviderId = input.defaultProviderId?.trim() || undefined
    const defaultModel = input.defaultModel?.trim() || undefined

    if (defaultMode === 'third_party' && defaultProviderId) {
      const p = providerById.get(defaultProviderId)
      if (!p) throw new ToolSyncError(`默认三方服务商「${defaultProviderId}」不存在。`)
      if (!p.enabled) throw new ToolSyncError(`默认三方服务商「${p.name}」未启用，请先在模型设置中启用。`)
    }

    const nextTools: Partial<Record<SyncToolId, ToolProviderBinding>> = {}
    for (const [rawKey, binding] of Object.entries(input.tools ?? {})) {
      const toolId = normalizeSyncToolId(rawKey)
      if (!toolId) throw new ToolSyncError(`不支持的工具标识：${rawKey}`)
      if (!binding) continue
      const mode = binding.mode === 'third_party' ? 'third_party' : 'official'
      const pid = binding.providerId?.trim() || (mode === 'third_party' ? defaultProviderId : undefined)
      const model = binding.model?.trim() || (mode === 'third_party' && pid === defaultProviderId ? defaultModel : undefined)
      const modelOverride: Record<string, string> = {}
      if (binding.modelOverride && typeof binding.modelOverride === 'object') {
        for (const [from, to] of Object.entries(binding.modelOverride)) {
          const fk = from.trim()
          const tv = typeof to === 'string' ? to.trim() : ''
          if (!fk || !tv) {
            throw new ToolSyncError(`工具「${toolId}」的 modelOverride 存在空的模型映射项。`)
          }
          modelOverride[fk] = tv
        }
      }

      if (mode === 'third_party') {
        if (!pid) {
          throw new ToolSyncError(`工具「${toolId}」选择三方服务商模式时必须指定 providerId。`)
        }
        const provider = providerById.get(pid)
        if (!provider) {
          throw new ToolSyncError(`工具「${toolId}」绑定的服务商「${pid}」不存在。`)
        }
        if (!provider.enabled) {
          throw new ToolSyncError(`工具「${toolId}」绑定的服务商「${provider.name}」未启用。`)
        }
        if (!isProviderApiCompatibleWithTool(toolId, provider.api)) {
          throw new ToolSyncError(
            `工具「${toolId}」不兼容服务商「${provider.name}」的协议（${provider.api}），允许协议：${TOOL_COMPATIBLE_APIS[toolId].join(' / ')}。`,
          )
        }
        if (model && !provider.models.some(m => m.id === model) && Object.keys(modelOverride).length === 0) {
          throw new ToolSyncError(`工具「${toolId}」选择的模型「${model}」不在服务商「${provider.name}」的模型列表中。`)
        }
      }

      nextTools[toolId] = {
        mode,
        ...(pid ? { providerId: pid } : {}),
        ...(model ? { model } : {}),
        ...(Object.keys(modelOverride).length > 0 ? { modelOverride } : {}),
      }
    }

    const updated: ToolProviderPolicyConfig = {
      defaultMode,
      ...(defaultProviderId ? { defaultProviderId } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      tools: nextTools,
      updatedAt: this.now().toISOString(),
    }
    const current = this.readPolicyFile()
    this.writePolicyFile({
      version: 1,
      policy: updated,
      proxyCapabilities: current.proxyCapabilities,
    })
    return updated
  }

  /** 更新持久化保存的代理实测能力画像。 */
  saveProxyCapabilities(caps: Partial<Record<SyncToolId, ToolProxyCapability>>): Partial<Record<SyncToolId, ToolProxyCapability>> {
    const current = this.readPolicyFile()
    const merged: Partial<Record<SyncToolId, ToolProxyCapability>> = { ...current.proxyCapabilities }
    for (const [rawId, cap] of Object.entries(caps)) {
      const toolId = normalizeSyncToolId(rawId)
      if (toolId && cap) {
        merged[toolId] = { ...cap, toolId }
      }
    }
    this.writePolicyFile({
      version: 1,
      policy: current.policy,
      proxyCapabilities: merged,
    })
    return merged
  }

  /** 解析指定工具当前生效的服务商模式、绑定服务商与实测能力。 */
  resolveToolProviderBinding(toolIdRaw: string): {
    toolId: SyncToolId
    mode: 'official' | 'third_party'
    provider?: Provider
    model?: string
    modelOverride?: Record<string, string>
    capability?: ToolProxyCapability
  } | undefined {
    const toolId = normalizeSyncToolId(toolIdRaw)
    if (!toolId) return undefined
    const { policy, proxyCapabilities } = this.readPolicyFile()
    const explicit = policy.tools[toolId]
    const mode = explicit?.mode ?? policy.defaultMode
    const capability = proxyCapabilities[toolId]
    if (mode === 'official') {
      return { toolId, mode: 'official', ...(capability ? { capability } : {}) }
    }
    const pid = explicit?.providerId ?? policy.defaultProviderId
    const providers = this.deps.optionsStore.get().models.providers
    const provider = pid ? providers.find(p => p.id === pid && p.enabled) : undefined
    return {
      toolId,
      mode: 'third_party',
      ...(provider ? { provider } : {}),
      ...(explicit?.model ?? policy.defaultModel ? { model: explicit?.model ?? policy.defaultModel } : {}),
      ...(explicit?.modelOverride ? { modelOverride: explicit.modelOverride } : {}),
      ...(capability ? { capability } : {}),
    }
  }

  /** 获取完整跨工具同步状态与面板视图。 */
  getState(): ToolSyncStateResponse {
    const manifest = this.readManifest()
    const { policy, proxyCapabilities } = this.readPolicyFile()
    const opts = this.deps.optionsStore.get()
    const skillsList = this.deps.skillsStore.list({ limit: 200 }).items

    const tools: ToolSyncTargetSummary[] = ALL_SYNC_TOOLS.map(toolId => {
      const p = this.resolveToolPaths(toolId)
      const m = manifest.tools[toolId]
      return {
        toolId,
        label: p.label,
        mcpPath: p.mcpPath,
        mcpExists: existsSync(p.mcpPath),
        mcpFormat: p.mcpFormat,
        skillsDir: p.skillsDir,
        skillsDirExists: existsSync(p.skillsDir),
        managedMcpIds: m?.mcpIds ? [...m.mcpIds] : [],
        managedSkillSlugs: m?.skillSlugs ? [...m.skillSlugs] : [],
        pathDetected: p.pathDetected,
        ...(p.warning ? { warning: p.warning } : {}),
      }
    })

    const mcps: ToolMcpAssignmentItem[] = opts.mcp.servers.map(s => ({
      id: s.id,
      name: s.name,
      transport: s.transport,
      enabled: s.enabled,
      tools: [...(s.tools ?? [])],
    }))

    const skills: ToolSkillAssignmentItem[] = skillsList.map(sk => ({
      id: sk.id,
      slug: sk.slug,
      name: sk.name,
      description: sk.description,
      scope: sk.scope,
      enabled: sk.enabled,
      enabledTools: [...(sk.enabledTools ?? [])],
    }))

    return {
      tools,
      mcps,
      skills,
      policy,
      proxyCapabilities,
      ...(manifest.lastSyncedAt ? { lastSyncedAt: manifest.lastSyncedAt } : {}),
    }
  }

  /** 批量更新 MCP 与 SKILL 的跨工具勾选状态。 */
  updateAssignments(req: ToolAssignmentUpdateRequest): ToolSyncStateResponse {
    if (req.mcps && req.mcps.length > 0) {
      const curMcp = this.deps.optionsStore.get().mcp
      const patchById = new Map<string, SyncToolId[]>()
      for (const item of req.mcps) {
        const normalized: SyncToolId[] = []
        for (const t of item.tools) {
          const nt = normalizeSyncToolId(t)
          if (!nt) throw new ToolSyncError(`无效的工具标识：${t}`)
          if (!normalized.includes(nt)) normalized.push(nt)
        }
        patchById.set(item.id, normalized)
      }
      const nextServers = curMcp.servers.map(s => {
        const nextTools = patchById.get(s.id)
        return nextTools ? { ...s, tools: nextTools } : s
      })
      this.deps.optionsStore.updateMcp({ enabled: curMcp.enabled, servers: nextServers })
    }

    if (req.skills && req.skills.length > 0) {
      for (const item of req.skills) {
        const existing = this.deps.skillsStore.get(item.id)
        if (!existing) throw new ToolSyncError(`找不到技能：${item.id}`, 404)
        const normalized: SyncToolId[] = []
        for (const t of item.enabledTools) {
          const nt = normalizeSyncToolId(t)
          if (!nt) throw new ToolSyncError(`无效的工具标识：${t}`)
          if (!normalized.includes(nt)) normalized.push(nt)
        }
        this.deps.skillsStore.update(item.id, { enabledTools: normalized })
      }
    }

    return this.getState()
  }

  private computeToolPlan(toolId: SyncToolId, manifest: SyncManifest): {
    paths: ToolNativePaths
    desiredServers: ExternalMcpServer[]
    removeMcpIds: Set<string>
    desiredSkills: SkillRecord[]
    removeSkillSlugs: Set<string>
    mcpBefore: string
    mcpAfter?: string
    mcpError?: string
  } {
    const paths = this.resolveToolPaths(toolId)
    const opts = this.deps.optionsStore.get()
    const allSkills = this.deps.skillsStore.list({ limit: 200 }).items
    const prevManaged = manifest.tools[toolId] ?? { mcpIds: [], skillSlugs: [] }

    // 仅当全局 mcp.enabled=true 时同步 enabled=true 且勾选了当前工具的 MCP（在 pi 上额外保护内置 superagent 不被删改）
    const desiredServers = opts.mcp.enabled
      ? opts.mcp.servers.filter(s => {
          if (!s.enabled) return false
          if (toolId === 'pi' && s.id === 'superagent') return false
          return (s.tools ?? []).includes(toolId)
        })
      : []
    const desiredMcpSet = new Set(desiredServers.map(s => s.id))
    const removeMcpIds = new Set(
      prevManaged.mcpIds.filter(id => !desiredMcpSet.has(id) && !(toolId === 'pi' && id === 'superagent')),
    )

    const desiredSkills = allSkills.filter(sk => sk.enabled && (sk.enabledTools ?? []).includes(toolId))
    const desiredSkillSlugs = new Set(desiredSkills.map(sk => sk.slug))
    const removeSkillSlugs = new Set(prevManaged.skillSlugs.filter(slug => !desiredSkillSlugs.has(slug)))

    const mcpBefore = existsSync(paths.mcpPath) ? readFileSync(paths.mcpPath, 'utf8') : ''
    let mcpAfter: string | undefined
    let mcpError: string | undefined

    if (paths.mcpFormat === 'toml') {
      if (mcpBefore || desiredServers.length > 0 || removeMcpIds.size > 0) {
        const res = editCodexTomlMcpSections(mcpBefore, desiredServers, removeMcpIds)
        if (!res.ok) mcpError = res.error
        else mcpAfter = res.text
      } else {
        mcpAfter = mcpBefore
      }
    } else {
      if (mcpBefore || desiredServers.length > 0 || removeMcpIds.size > 0) {
        const entries: Record<string, unknown> = {}
        for (const srv of desiredServers) {
          entries[srv.id] = toolId === 'opencode' ? toOpenCodeMcpEntry(srv) : toStandardMcpEntry(srv)
        }
        const res = editJsoncSectionEntries(mcpBefore, paths.mcpKey, entries, removeMcpIds)
        if (!res.ok) mcpError = res.error
        else mcpAfter = res.text
      } else {
        mcpAfter = mcpBefore
      }
    }

    return {
      paths,
      desiredServers,
      removeMcpIds,
      desiredSkills,
      removeSkillSlugs,
      mcpBefore,
      ...(mcpAfter !== undefined ? { mcpAfter } : {}),
      ...(mcpError ? { mcpError } : {}),
    }
  }

  /** 预览向指定或全部 5 个工具同步的精确 Diff（不落盘修改目标工具配置）。 */
  previewSync(targetTools?: readonly string[]): ToolSyncPreviewResponse {
    const manifest = this.readManifest()
    const toolIds = this.resolveTargetToolList(targetTools)
    const items: ToolSyncPreviewItem[] = []
    const warnings: string[] = []
    let allOk = true

    for (const toolId of toolIds) {
      const plan = this.computeToolPlan(toolId, manifest)
      if (plan.mcpError) {
        allOk = false
        warnings.push(`${toolId}: ${plan.mcpError}`)
        items.push({
          toolId,
          kind: 'mcp',
          targetPath: plan.paths.mcpPath,
          action: 'error',
          diff: '',
          added: [],
          removed: [],
          error: plan.mcpError,
        })
      } else {
        const after = plan.mcpAfter ?? plan.mcpBefore
        const changed = after !== plan.mcpBefore
        const action = !existsSync(plan.paths.mcpPath) && changed
          ? 'create'
          : changed
            ? 'update'
            : 'unchanged'
        items.push({
          toolId,
          kind: 'mcp',
          targetPath: plan.paths.mcpPath,
          action,
          diff: changed ? buildSimpleDiff(plan.paths.mcpPath, plan.mcpBefore, after) : '',
          added: plan.desiredServers.map(s => s.id),
          removed: [...plan.removeMcpIds],
        })
      }

      for (const sk of plan.desiredSkills) {
        const skillFile = join(plan.paths.skillsDir, sk.slug, 'SKILL.md')
        const before = existsSync(skillFile) ? readFileSync(skillFile, 'utf8') : ''
        const after = formatNativeSkillMarkdown(sk)
        const action = !before ? 'create' : before !== after ? 'update' : 'unchanged'
        items.push({
          toolId,
          kind: 'skill',
          targetPath: skillFile,
          action,
          diff: before !== after ? buildSimpleDiff(skillFile, before, after) : '',
          added: action === 'create' ? [sk.slug] : [],
          removed: [],
        })
      }

      for (const slug of plan.removeSkillSlugs) {
        const skillFile = join(plan.paths.skillsDir, slug, 'SKILL.md')
        const before = existsSync(skillFile) ? readFileSync(skillFile, 'utf8') : ''
        items.push({
          toolId,
          kind: 'skill',
          targetPath: skillFile,
          action: before ? 'delete' : 'unchanged',
          diff: before ? buildSimpleDiff(skillFile, before, '') : '',
          added: [],
          removed: before ? [slug] : [],
        })
      }
    }

    return { ok: allOk, items, warnings }
  }

  /** 执行跨工具 MCP 与 SKILL 原生配置同步，并更新受管清单。 */
  applySync(targetTools?: readonly string[]): ToolSyncExecuteResponse {
    const manifest = this.readManifest()
    const toolIds = this.resolveTargetToolList(targetTools)
    const results: ToolSyncExecuteResult[] = []
    let allOk = true

    for (const toolId of toolIds) {
      const plan = this.computeToolPlan(toolId, manifest)
      const backupPaths: string[] = []
      const warnings: string[] = []
      const skillsWritten: string[] = []
      const skillsRemoved: string[] = []
      let mcpUpdated = false

      if (plan.mcpError) {
        allOk = false
        results.push({
          toolId,
          ok: false,
          mcpUpdated: false,
          skillsWritten: [],
          skillsRemoved: [],
          backupPaths: [],
          error: plan.mcpError,
          warnings: [plan.mcpError],
        })
        continue
      }

      try {
        // 1. 写入原生 MCP 配置（写前备份 .ghosyn.bak）
        if (plan.mcpAfter !== undefined && plan.mcpAfter !== plan.mcpBefore) {
          const bak = createBackup(plan.paths.mcpPath)
          if (bak) backupPaths.push(bak)
          writeAtomic(plan.paths.mcpPath, plan.mcpAfter, 0o600)
          mcpUpdated = true
        }

        // 2. 写入勾选的 SKILL
        for (const sk of plan.desiredSkills) {
          const skillDir = join(plan.paths.skillsDir, sk.slug)
          const skillFile = join(skillDir, 'SKILL.md')
          const nextContent = formatNativeSkillMarkdown(sk)
          const curContent = existsSync(skillFile) ? readFileSync(skillFile, 'utf8') : undefined
          if (curContent !== nextContent) {
            if (curContent !== undefined) {
              const bak = createBackup(skillFile)
              if (bak) backupPaths.push(bak)
            }
            writeAtomic(skillFile, nextContent, 0o644)
            skillsWritten.push(sk.slug)
          }
        }

        // 3. 清理取消勾选的受管 SKILL（仅删除受管 SKILL.md，空目录一并清理，保留其他未知用户文件）
        for (const slug of plan.removeSkillSlugs) {
          const skillDir = join(plan.paths.skillsDir, slug)
          const skillFile = join(skillDir, 'SKILL.md')
          if (existsSync(skillFile)) {
            rmSync(skillFile, { force: true })
            skillsRemoved.push(slug)
          }
          if (existsSync(skillDir)) {
            try {
              const rest = readdirSync(skillDir)
              if (rest.length === 0) rmdirSync(skillDir)
            } catch { /* ignore */ }
          }
        }

        // 4. 更新受管清单
        manifest.tools[toolId] = {
          mcpIds: plan.desiredServers.map(s => s.id),
          skillSlugs: plan.desiredSkills.map(sk => sk.slug),
        }

        results.push({
          toolId,
          ok: true,
          mcpUpdated,
          skillsWritten,
          skillsRemoved,
          backupPaths,
          warnings,
        })
      } catch (err) {
        allOk = false
        const msg = err instanceof Error ? err.message : String(err)
        results.push({
          toolId,
          ok: false,
          mcpUpdated,
          skillsWritten,
          skillsRemoved,
          backupPaths,
          error: msg,
          warnings: [msg],
        })
      }
    }

    const syncedAt = this.now().toISOString()
    manifest.lastSyncedAt = syncedAt
    this.writeManifest(manifest)

    return {
      ok: allOk,
      syncedAt,
      results,
      state: this.getState(),
    }
  }

  private resolveTargetToolList(raw?: readonly string[]): SyncToolId[] {
    if (!raw || raw.length === 0) return [...ALL_SYNC_TOOLS]
    const out: SyncToolId[] = []
    for (const item of raw) {
      const norm = normalizeSyncToolId(item)
      if (!norm) throw new ToolSyncError(`不支持的工具标识：${item}`)
      if (!out.includes(norm)) out.push(norm)
    }
    return out
  }
}
