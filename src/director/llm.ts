/**
 * 支持原生 Tool Calling（Function Calling）与实时推理思考流的多协议模型调用封装。
 *
 * 兼容 OpenAI Chat Completions (`openai-completions`)、OpenAI Responses (`openai-responses`)
 * 与 Anthropic Messages (`anthropic-messages`)，
 * 复用平台统一的用量解析（`gateway/usage.ts`）、前缀缓存策略（`sessionId` / `cache_control`）与密钥脱敏。
 */
import { createSseUsageParser, usageFrom, type Usage } from '../gateway/usage.ts'
import { makeAbortError, nodeHttpFetch } from '../net/long-fetch.ts'
import type { ThinkingLevel } from '../shared/api-types.ts'
import {
  appendSafetyFilterHint,
  describeFetchError,
  detectDisguisedUpstreamError,
  isRetryableNetworkError,
  RETRYABLE_HTTP_STATUSES,
  retryBackoffMs,
  sleepMs,
  type ModelTarget,
} from '../assessor/model-call.ts'

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface DirectorAttachment {
  name: string
  mimeType: string
  /** Base64 data URL (e.g. `data:image/png;base64,...`) for vision images. */
  dataUrl?: string
  /** Plain-text content for attached logs, code files, JSON, Markdown, etc. */
  textContent?: string
  size?: number
}

export type ToolImage = { mimeType: string; dataUrl: string }

export type AgentMessage =
  | { role: 'user'; content: string; attachments?: DirectorAttachment[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean; images?: ToolImage[] }

export interface ToolModelRequest {
  model: string
  system: string
  messages: readonly AgentMessage[]
  tools: readonly ToolDefinition[]
  maxTokens: number
}

export interface ToolModelOptions {
  timeoutMs: number
  fetch?: typeof fetch
  sessionId?: string
  stream?: boolean
  cacheTtl?: '5m' | '1h'
  /** 遇到临时断连（ECONNRESET / ETIMEDOUT / 502 / 503 / 504 等）时的最大自动重试次数，默认 3。 */
  maxRetries?: number
  /** 首次重试基准退避毫秒数，默认 600。 */
  retryDelayMs?: number
  /** 流式请求在该毫秒数内未收到上游任何响应头或首个分片即视为连接挂起，中止本次尝试并换新连接重试（默认 45000，传 0 关闭；仅 stream 生效）。 */
  firstByteTimeoutMs?: number
  /** 流式响应收到首个分片后，连续多少毫秒无任何新分片即视为中途卡死，中止本次尝试并换新连接重试（默认 90000，若 firstByteTimeoutMs 更小则取较小值；传 0 关闭；仅 stream 生效）。 */
  streamIdleTimeoutMs?: number
  /** 外部主动中止信号（如客户端断开、点击停止或发送 /停止）；触发后立即中止本次调用且不再重试。 */
  signal?: AbortSignal
  /** 流式响应收到文本增量分片时的实时回调。 */
  onTextDelta?: (delta: string) => void
  /** 流式响应收到推理思考增量分片时的实时回调（如 `reasoning_content` / `thinking_delta` / `reasoning_summary_text.delta`）。 */
  onReasoningDelta?: (delta: string) => void
  /** 思考深度等级（非 `off` 时按协议透传给上游模型）。 */
  reasoningEffort?: ThinkingLevel
  /** 模型级思考深度映射表（若当前等级映射为 `null` 则不向该模型发送思考参数）。 */
  thinkingLevelMap?: Record<string, string | null>
  /** 当单次调用内部因 5xx/网关伪装错误发生上游重试时，每次真实收到上游响应的中间尝试回调（供请求级精确计费）。 */
  onAttemptUsage?: (attempt: {
    attempt: number
    status: number
    ok: boolean
    usage?: Usage
    latencyMs: number
    estimatedInputTokens: number
    utf8Bytes: number
  }) => void
}

export interface MeasuredToolModelPayload {
  url: string
  payload: string
  utf8Bytes: number
  estimatedInputTokens: number
}

export interface ToolModelResult {
  ok: boolean
  status?: number
  text: string
  /** 本次调用产出的推理思考全文（若有）。 */
  reasoning?: string
  toolCalls: ToolCall[]
  usage?: Usage
  latencyMs: number
  error?: string
  truncated?: boolean
  /** 当上游明确报错不支持 tools/function calling 时置为 true，便于上层给出明确引导。 */
  toolsUnsupported?: boolean
}

const ERROR_TAIL_CHARS = 300

function parseJsonArgs(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    return { _raw: trimmed }
  }
}

function looksLikeToolsUnsupported(status: number | undefined, raw: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /(tool|function).*(not\s+support|unsupported|invalid|not\s+allowed)|does\s+not\s+support\s+tools/i.test(raw)
}

function looksLikeThinkingParamUnsupported(status: number | undefined, raw: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /(reasoning_effort|reasoning\.summary|reasoning|thinking|budget_tokens).*(not\s+support|unsupported|unknown|unrecognized|invalid|not\s+allowed|extra\s+inputs)|unknown\s+(?:parameter|field).*(reasoning|thinking)/i.test(raw)
}

function resolveMappedThinkingValue(
  effort: ThinkingLevel | undefined,
  map?: Record<string, string | null>,
): string | undefined {
  if (!effort || effort === 'off') return undefined
  if (map && Object.prototype.hasOwnProperty.call(map, effort)) {
    const mapped = map[effort]
    if (mapped === null || mapped === undefined) return undefined
    const clean = String(mapped).trim()
    if (!clean || clean.toLowerCase() === 'off' || clean.toLowerCase() === 'none') return undefined
    return clean
  }
  return effort
}

function toOpenAiReasoningEffort(mapped: string | undefined): string | undefined {
  if (!mapped) return undefined
  const lower = mapped.toLowerCase()
  if (lower === 'max') return 'high'
  if (lower === 'minimal' || lower === 'low' || lower === 'medium' || lower === 'high' || lower === 'xhigh') {
    return lower
  }
  return mapped
}

function toAnthropicThinkingBudget(mapped: string | undefined, maxTokens: number): number | undefined {
  if (!mapped) return undefined
  const numeric = Number(mapped)
  let rawBudget: number
  if (Number.isFinite(numeric) && numeric >= 512) {
    rawBudget = Math.floor(numeric)
  } else {
    switch (mapped.toLowerCase()) {
      case 'minimal': rawBudget = 1024; break
      case 'low': rawBudget = 2048; break
      case 'medium': rawBudget = 8192; break
      case 'high': rawBudget = 16384; break
      case 'xhigh': rawBudget = 24576; break
      case 'max': rawBudget = 32768; break
      default: rawBudget = 8192; break
    }
  }
  const ceiling = maxTokens > 1536 ? maxTokens - 512 : rawBudget
  return Math.max(1024, Math.min(rawBudget, ceiling))
}

const MAX_TEXT_ATTACHMENT_CHARS = 16_000
const ANTHROPIC_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

function parseImageDataUrl(dataUrl: string | undefined, fallbackMime: string): { mimeType: string; base64: string; url: string } | undefined {
  if (!dataUrl || typeof dataUrl !== 'string') return undefined
  const trimmed = dataUrl.trim()
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(trimmed)
  if (!match) return undefined
  const mime = match[1]!.toLowerCase() || fallbackMime.toLowerCase() || 'image/png'
  const base64 = match[2]!.replace(/\s+/g, '')
  if (!base64) return undefined
  return { mimeType: mime, base64, url: `data:${mime};base64,${base64}` }
}

function formatTextAttachments(attachments: readonly DirectorAttachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return ''
  const chunks: string[] = []
  for (const att of attachments) {
    if (typeof att.textContent === 'string' && att.textContent.length > 0) {
      const clipped = att.textContent.length > MAX_TEXT_ATTACHMENT_CHARS
        ? `${att.textContent.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n...(已截断，原文共 ${att.textContent.length} 字符)`
        : att.textContent
      chunks.push(`[附件文件: ${att.name} (${att.mimeType})]\n\`\`\`\n${clipped}\n\`\`\``)
    }
  }
  return chunks.join('\n\n')
}

function retainRecentToolImages(messages: readonly AgentMessage[], maxImages = 2): WeakSet<AgentMessage> {
  const retained = new WeakSet<AgentMessage>()
  let count = 0
  for (let i = messages.length - 1; i >= 0 && count < maxImages; i -= 1) {
    const m = messages[i]!
    if (m.role === 'tool' && m.images && m.images.length > 0) {
      retained.add(m)
      count += m.images.length
    }
  }
  return retained
}

function flattenToolHistory(messages: readonly AgentMessage[], maxToolChars = 12_000): AgentMessage[] {
  const out: AgentMessage[] = []
  const cap = Math.max(500, Math.floor(maxToolChars))
  const keepImages = retainRecentToolImages(messages)
  for (const msg of messages) {
    if (msg.role === 'user') {
      out.push(msg.attachments && msg.attachments.length > 0
        ? { role: 'user', content: msg.content, attachments: msg.attachments }
        : { role: 'user', content: msg.content })
    } else if (msg.role === 'assistant') {
      const parts: string[] = []
      if (msg.content.trim()) parts.push(msg.content.trim())
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const callsText = msg.toolCalls.map(tc => {
          const argsStr = JSON.stringify(tc.arguments ?? {})
          return `- ${tc.name}(${argsStr.length > 300 ? `${argsStr.slice(0, 297)}…` : argsStr})`
        }).join('\n')
        parts.push(`[已调用工具]\n${callsText}`)
      }
      out.push({ role: 'assistant', content: parts.join('\n\n') || ' ' })
    } else {
      const prefix = `[工具返回 ${msg.name}${msg.isError ? '（失败）' : '（成功）'}]`
      const body = msg.content.length > cap ? `${msg.content.slice(0, cap - 3)}…` : msg.content
      const atts: DirectorAttachment[] | undefined = keepImages.has(msg) && msg.images?.length
        ? msg.images.map((img, idx) => ({ name: `browser-shot-${idx + 1}.jpg`, mimeType: img.mimeType, dataUrl: img.dataUrl }))
        : undefined
      out.push(atts ? { role: 'user', content: `${prefix}\n${body}`, attachments: atts } : { role: 'user', content: `${prefix}\n${body}` })
    }
  }
  return out
}

export { flattenToolHistory }

function toOpenAiMessages(system: string, messages: readonly AgentMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }]
  const keepImages = retainRecentToolImages(messages)
  let pendingToolImages: Array<{ mimeType: string; base64: string; url: string }> = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    const parts: unknown[] = [{ type: 'text', text: '[系统补充：上方浏览器工具返回的可视化页面截图，请结合 DOM 元素坐标综合理解界面]' }]
    for (const img of pendingToolImages) {
      parts.push({ type: 'image_url', image_url: { url: img.url } })
    }
    out.push({ role: 'user', content: parts })
    pendingToolImages = []
  }
  for (const msg of messages) {
    if (msg.role !== 'tool') flushToolImages()
    if (msg.role === 'user') {
      const attText = formatTextAttachments(msg.attachments)
      const combinedText = attText ? `${msg.content}${msg.content ? '\n\n' : ''}${attText}` : msg.content
      const images = (msg.attachments ?? [])
        .map(att => parseImageDataUrl(att.dataUrl, att.mimeType))
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
      if (images.length > 0) {
        const parts: unknown[] = [{ type: 'text', text: combinedText || '请查看我附带的图片并结合上下文回答。' }]
        for (const img of images) {
          parts.push({ type: 'image_url', image_url: { url: img.url } })
        }
        out.push({ role: 'user', content: parts })
      } else {
        out.push({ role: 'user', content: combinedText })
      }
    } else if (msg.role === 'assistant') {
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content || (msg.toolCalls && msg.toolCalls.length > 0 ? null : ''),
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        entry.tool_calls = msg.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
        }))
      }
      out.push(entry)
    } else {
      out.push({
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      })
      if (keepImages.has(msg) && msg.images) {
        for (const raw of msg.images) {
          const parsed = parseImageDataUrl(raw.dataUrl, raw.mimeType)
          if (parsed) pendingToolImages.push(parsed)
        }
      }
    }
  }
  flushToolImages()
  return out
}

type AnthropicToolResultContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
    >

type AnthropicBlock =
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl?: '1h' } }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: AnthropicToolResultContent; is_error?: boolean; cache_control?: { type: 'ephemeral'; ttl?: '1h' } }

function toAnthropicMessages(
  messages: readonly AgentMessage[],
  mark: { type: 'ephemeral'; ttl?: '1h' },
): { role: 'user' | 'assistant'; content: AnthropicBlock[] }[] {
  const out: { role: 'user' | 'assistant'; content: AnthropicBlock[] }[] = []
  const keepImages = retainRecentToolImages(messages)

  const pushBlocks = (role: 'user' | 'assistant', blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) return
    const prev = out[out.length - 1]
    if (prev && prev.role === role) {
      prev.content.push(...blocks)
    } else {
      out.push({ role, content: [...blocks] })
    }
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      const attText = formatTextAttachments(msg.attachments)
      const combinedText = attText ? `${msg.content}${msg.content ? '\n\n' : ''}${attText}` : msg.content
      const blocks: AnthropicBlock[] = []
      for (const att of msg.attachments ?? []) {
        const img = parseImageDataUrl(att.dataUrl, att.mimeType)
        if (img) {
          const mediaType = ANTHROPIC_IMAGE_MIMES.has(img.mimeType) ? img.mimeType : 'image/png'
          blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: img.base64 } })
        }
      }
      blocks.push({ type: 'text', text: combinedText || (blocks.length > 0 ? '请查看我附带的图片并结合上下文回答。' : ' ') })
      pushBlocks('user', blocks)
    } else if (msg.role === 'assistant') {
      const blocks: AnthropicBlock[] = []
      if (msg.content) blocks.push({ type: 'text', text: msg.content })
      for (const tc of msg.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments ?? {} })
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text: ' ' })
      pushBlocks('assistant', blocks)
    } else {
      let resultContent: AnthropicToolResultContent = msg.content
      if (keepImages.has(msg) && msg.images?.length) {
        const parsedImgs = msg.images
          .map(img => parseImageDataUrl(img.dataUrl, img.mimeType))
          .filter((item): item is NonNullable<typeof item> => item !== undefined)
        if (parsedImgs.length > 0) {
          resultContent = [
            { type: 'text', text: msg.content || ' ' },
            ...parsedImgs.map(img => ({
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: ANTHROPIC_IMAGE_MIMES.has(img.mimeType) ? img.mimeType : 'image/jpeg',
                data: img.base64,
              },
            })),
          ]
        }
      }
      pushBlocks('user', [{
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: resultContent,
        ...(msg.isError ? { is_error: true } : {}),
      }])
    }
  }

  // 在倒数第二条消息的最后一个文本/tool_result 块打缓存标记，最大化前缀缓存命中
  if (out.length >= 2) {
    const target = out[out.length - 2]!
    for (let i = target.content.length - 1; i >= 0; i -= 1) {
      const block = target.content[i]!
      if (block.type === 'text' || block.type === 'tool_result') {
        block.cache_control = mark
        break
      }
    }
  }
  return out
}

function toOpenAiResponsesInput(messages: readonly AgentMessage[]): unknown[] {
  const out: unknown[] = []
  const keepImages = retainRecentToolImages(messages)
  let pendingToolImages: Array<{ mimeType: string; base64: string; url: string }> = []
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return
    const parts: unknown[] = [{ type: 'input_text', text: '[系统补充：上方浏览器工具返回的可视化页面截图]' }]
    for (const img of pendingToolImages) {
      parts.push({ type: 'input_image', image_url: img.url })
    }
    out.push({ role: 'user', content: parts })
    pendingToolImages = []
  }
  for (const msg of messages) {
    if (msg.role !== 'tool') flushToolImages()
    if (msg.role === 'user') {
      const attText = formatTextAttachments(msg.attachments)
      const combinedText = attText ? `${msg.content}${msg.content ? '\n\n' : ''}${attText}` : msg.content
      const images = (msg.attachments ?? [])
        .map(att => parseImageDataUrl(att.dataUrl, att.mimeType))
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
      if (images.length > 0) {
        const parts: unknown[] = [{ type: 'input_text', text: combinedText || '请查看我附带的图片并结合上下文回答。' }]
        for (const img of images) {
          parts.push({ type: 'input_image', image_url: img.url })
        }
        out.push({ role: 'user', content: parts })
      } else {
        out.push({ role: 'user', content: combinedText })
      }
    } else if (msg.role === 'assistant') {
      if (msg.content || !msg.toolCalls || msg.toolCalls.length === 0) {
        out.push({ role: 'assistant', content: msg.content || '' })
      }
      for (const tc of msg.toolCalls ?? []) {
        out.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments ?? {}),
        })
      }
    } else {
      out.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output: msg.content,
      })
      if (keepImages.has(msg) && msg.images) {
        for (const raw of msg.images) {
          const parsed = parseImageDataUrl(raw.dataUrl, raw.mimeType)
          if (parsed) pendingToolImages.push(parsed)
        }
      }
    }
  }
  flushToolImages()
  return out
}

function extractOpenAiResponse(json: unknown): { text: string; reasoning: string; toolCalls: ToolCall[]; truncated: boolean } {
  if (typeof json !== 'object' || json === null) return { text: '', reasoning: '', toolCalls: [], truncated: false }
  const obj = json as Record<string, unknown>
  const choices = Array.isArray(obj.choices) ? obj.choices : []
  const first = choices[0] as {
    message?: {
      content?: unknown
      reasoning_content?: unknown
      reasoning?: unknown
      tool_calls?: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]
    }
    finish_reason?: unknown
  } | undefined
  let text = ''
  if (typeof first?.message?.content === 'string') {
    text = first.message.content
  } else if (Array.isArray(first?.message?.content)) {
    text = first.message.content
      .map(part => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .join('')
  }
  const reasoning = typeof first?.message?.reasoning_content === 'string'
    ? first.message.reasoning_content
    : typeof first?.message?.reasoning === 'string'
      ? first.message.reasoning
      : ''
  const toolCalls: ToolCall[] = []
  if (Array.isArray(first?.message?.tool_calls)) {
    first.message.tool_calls.forEach((tc, idx) => {
      const name = typeof tc?.function?.name === 'string' ? tc.function.name.trim() : ''
      if (!name) return
      const id = typeof tc?.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${idx + 1}`
      const rawArgs = typeof tc?.function?.arguments === 'string'
        ? tc.function.arguments
        : tc?.function?.arguments && typeof tc.function.arguments === 'object'
          ? JSON.stringify(tc.function.arguments)
          : '{}'
      toolCalls.push({ id, name, arguments: parseJsonArgs(rawArgs) })
    })
  }
  return { text, reasoning, toolCalls, truncated: first?.finish_reason === 'length' }
}

function extractOpenAiResponsesResult(json: unknown): { text: string; reasoning: string; toolCalls: ToolCall[]; truncated: boolean } {
  if (typeof json !== 'object' || json === null) return { text: '', reasoning: '', toolCalls: [], truncated: false }
  const obj = json as Record<string, unknown>
  const output = Array.isArray(obj.output) ? obj.output : []
  let text = ''
  let reasoning = ''
  const toolCalls: ToolCall[] = []
  output.forEach((raw, idx) => {
    const item = raw as {
      type?: unknown
      id?: unknown
      call_id?: unknown
      name?: unknown
      arguments?: unknown
      content?: unknown
      summary?: unknown
    } | null
    if (!item || typeof item !== 'object') return
    if (item.type === 'message' && Array.isArray(item.content)) {
      for (const rawPart of item.content) {
        const part = rawPart as { type?: unknown; text?: unknown } | null
        if (part && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
          text += part.text
        }
      }
    } else if (item.type === 'reasoning') {
      const parts = Array.isArray(item.summary) ? item.summary : Array.isArray(item.content) ? item.content : []
      for (const rawPart of parts) {
        const part = rawPart as { text?: unknown } | null
        if (part && typeof part.text === 'string') reasoning += part.text
      }
    } else if (item.type === 'function_call' && typeof item.name === 'string' && item.name.trim()) {
      const id = typeof item.call_id === 'string' && item.call_id.trim()
        ? item.call_id.trim()
        : typeof item.id === 'string' && item.id.trim()
          ? item.id.trim()
          : `call_${idx + 1}`
      const rawArgs = typeof item.arguments === 'string'
        ? item.arguments
        : item.arguments && typeof item.arguments === 'object'
          ? JSON.stringify(item.arguments)
          : '{}'
      toolCalls.push({ id, name: item.name.trim(), arguments: parseJsonArgs(rawArgs) })
    }
  })
  if (!text && typeof obj.output_text === 'string') {
    text = obj.output_text
  }
  return { text, reasoning, toolCalls, truncated: obj.status === 'incomplete' }
}

function extractAnthropicResponse(json: unknown): { text: string; reasoning: string; toolCalls: ToolCall[]; truncated: boolean } {
  if (typeof json !== 'object' || json === null) return { text: '', reasoning: '', toolCalls: [], truncated: false }
  const obj = json as Record<string, unknown>
  const blocks = Array.isArray(obj.content) ? obj.content : []
  let text = ''
  let reasoning = ''
  const toolCalls: ToolCall[] = []
  blocks.forEach((raw, idx) => {
    const block = raw as { type?: unknown; text?: unknown; thinking?: unknown; id?: unknown; name?: unknown; input?: unknown } | null
    if (!block || typeof block !== 'object') return
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      reasoning += block.thinking
    } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.trim()) {
      const id = typeof block.id === 'string' && block.id.trim() ? block.id.trim() : `toolu_${idx + 1}`
      const input = typeof block.input === 'object' && block.input !== null && !Array.isArray(block.input)
        ? block.input as Record<string, unknown>
        : {}
      toolCalls.push({ id, name: block.name.trim(), arguments: input })
    }
  })
  return { text, reasoning, toolCalls, truncated: obj.stop_reason === 'max_tokens' }
}

async function readToolStream(
  api: ModelTarget['api'],
  response: Response,
  onTextDelta?: (delta: string) => void,
  onReasoningDelta?: (delta: string) => void,
  onChunk?: () => void,
  signal?: AbortSignal,
): Promise<{ text: string; reasoning: string; toolCalls: ToolCall[]; truncated: boolean; usage?: Usage; streamError?: string }> {
  const usage = createSseUsageParser()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let reasoning = ''
  let truncated = false
  let streamError: string | undefined

  // OpenAI Chat Completions 流式 tool_calls 按 index 累积
  const openAiCalls = new Map<number, { id: string; name: string; argsRaw: string }>()
  // OpenAI Responses 流式 function_call 按 itemKey 累积
  const responsesCalls = new Map<string, { order: number; callId: string; name: string; argsRaw: string }>()
  let responsesCallSeq = 0
  // Anthropic 流式 content_block 按 index 累积
  const anthropicBlocks = new Map<number, { id: string; name: string; argsRaw: string }>()

  const getOrCreateResponseCall = (key: string): { order: number; callId: string; name: string; argsRaw: string } => {
    let slot = responsesCalls.get(key)
    if (!slot) {
      slot = { order: responsesCallSeq++, callId: '', name: '', argsRaw: '' }
      responsesCalls.set(key, slot)
    }
    return slot
  }

  const onLine = (rawLine: string): void => {
    const trimmed = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let event: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(payload)
      if (typeof parsed !== 'object' || parsed === null) return
      event = parsed as Record<string, unknown>
    } catch {
      return
    }
    if (api === 'openai-completions') {
      const choices = Array.isArray(event.choices) ? event.choices : []
      const first = choices[0] as {
        delta?: {
          content?: unknown
          reasoning_content?: unknown
          reasoning?: unknown
          tool_calls?: { index?: unknown; id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]
        }
        finish_reason?: unknown
      } | undefined
      const reasoningDelta = typeof first?.delta?.reasoning_content === 'string'
        ? first.delta.reasoning_content
        : typeof first?.delta?.reasoning === 'string'
          ? first.delta.reasoning
          : ''
      if (reasoningDelta.length > 0) {
        reasoning += reasoningDelta
        onReasoningDelta?.(reasoningDelta)
      }
      if (typeof first?.delta?.content === 'string' && first.delta.content.length > 0) {
        text += first.delta.content
        onTextDelta?.(first.delta.content)
      }
      if (Array.isArray(first?.delta?.tool_calls)) {
        for (const delta of first.delta.tool_calls) {
          const index = typeof delta.index === 'number' ? delta.index : 0
          let slot = openAiCalls.get(index)
          if (!slot) {
            slot = { id: '', name: '', argsRaw: '' }
            openAiCalls.set(index, slot)
          }
          if (typeof delta.id === 'string' && delta.id) slot.id = delta.id
          if (typeof delta.function?.name === 'string' && delta.function.name) slot.name += delta.function.name
          if (typeof delta.function?.arguments === 'string') slot.argsRaw += delta.function.arguments
        }
      }
      if (first?.finish_reason === 'length') truncated = true
    } else if (api === 'openai-responses') {
      const type = event.type
      if (type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta.length > 0) {
        text += event.delta
        onTextDelta?.(event.delta)
      } else if (
        (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta' || type === 'response.reasoning.delta')
        && typeof event.delta === 'string'
        && event.delta.length > 0
      ) {
        reasoning += event.delta
        onReasoningDelta?.(event.delta)
      } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
        const item = event.item as { type?: unknown; id?: unknown; call_id?: unknown; name?: unknown; arguments?: unknown } | undefined
        if (item?.type === 'function_call') {
          const key = (typeof item.id === 'string' && item.id) ? item.id : `idx_${typeof event.output_index === 'number' ? event.output_index : responsesCallSeq}`
          const slot = getOrCreateResponseCall(key)
          if (typeof item.call_id === 'string' && item.call_id) slot.callId = item.call_id
          else if (!slot.callId && typeof item.id === 'string' && item.id) slot.callId = item.id
          if (typeof item.name === 'string' && item.name) slot.name = item.name
          if (typeof item.arguments === 'string' && (!slot.argsRaw || item.arguments.length >= slot.argsRaw.length)) {
            slot.argsRaw = item.arguments
          }
        }
      } else if (type === 'response.function_call_arguments.delta') {
        const key = (typeof event.item_id === 'string' && event.item_id)
          ? event.item_id
          : `idx_${typeof event.output_index === 'number' ? event.output_index : 0}`
        const slot = getOrCreateResponseCall(key)
        if (typeof event.delta === 'string') slot.argsRaw += event.delta
      } else if (type === 'response.function_call_arguments.done') {
        const key = (typeof event.item_id === 'string' && event.item_id)
          ? event.item_id
          : `idx_${typeof event.output_index === 'number' ? event.output_index : 0}`
        const slot = getOrCreateResponseCall(key)
        if (typeof event.name === 'string' && event.name) slot.name = event.name
        if (typeof event.arguments === 'string' && (!slot.argsRaw || event.arguments.length >= slot.argsRaw.length)) {
          slot.argsRaw = event.arguments
        }
      } else if (type === 'response.incomplete') {
        truncated = true
      } else if (type === 'response.completed') {
        const resp = event.response as { status?: unknown; output?: unknown } | undefined
        if (resp?.status === 'incomplete') truncated = true
        if (resp && (text === '' || responsesCalls.size === 0)) {
          const fallback = extractOpenAiResponsesResult(resp)
          if (!text && fallback.text) {
            text = fallback.text
            onTextDelta?.(fallback.text)
          }
          if (!reasoning && fallback.reasoning) {
            reasoning = fallback.reasoning
            onReasoningDelta?.(fallback.reasoning)
          }
          if (responsesCalls.size === 0 && fallback.toolCalls.length > 0) {
            fallback.toolCalls.forEach((tc, idx) => {
              responsesCalls.set(`completed_${idx}`, {
                order: responsesCallSeq++,
                callId: tc.id,
                name: tc.name,
                argsRaw: JSON.stringify(tc.arguments ?? {}),
              })
            })
          }
        }
      } else if (type === 'response.failed') {
        const resp = event.response as { error?: { message?: unknown } } | undefined
        const msg = typeof resp?.error?.message === 'string' ? resp.error.message : 'Responses 流式调用失败'
        streamError = msg
      } else if (type === 'error') {
        const errObj = event.error as { message?: unknown } | undefined
        const msg = typeof errObj?.message === 'string'
          ? errObj.message
          : typeof event.message === 'string'
            ? event.message
            : '上游流式返回错误事件'
        streamError = msg
      }
    } else {
      const type = event.type
      if (type === 'content_block_start') {
        const index = typeof event.index === 'number' ? event.index : 0
        const block = event.content_block as { type?: unknown; id?: unknown; name?: unknown; thinking?: unknown } | undefined
        if (block?.type === 'tool_use' && typeof block.name === 'string') {
          anthropicBlocks.set(index, {
            id: typeof block.id === 'string' ? block.id : `toolu_${index + 1}`,
            name: block.name,
            argsRaw: '',
          })
        } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
          reasoning += block.thinking
          onReasoningDelta?.(block.thinking)
        }
      } else if (type === 'content_block_delta') {
        const index = typeof event.index === 'number' ? event.index : 0
        const delta = event.delta as { type?: unknown; text?: unknown; thinking?: unknown; partial_json?: unknown } | undefined
        if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          text += delta.text
          onTextDelta?.(delta.text)
        } else if (delta?.type === 'thinking_delta') {
          const chunk = typeof delta.thinking === 'string'
            ? delta.thinking
            : typeof delta.text === 'string'
              ? delta.text
              : ''
          if (chunk.length > 0) {
            reasoning += chunk
            onReasoningDelta?.(chunk)
          }
        } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const slot = anthropicBlocks.get(index)
          if (slot) slot.argsRaw += delta.partial_json
        }
      } else if (type === 'message_delta') {
        const delta = event.delta as { stop_reason?: unknown } | undefined
        if (delta?.stop_reason === 'max_tokens') truncated = true
      }
    }
  }

  const reader = response.body?.getReader()
  if (reader) {
    let onAbortReject: (() => void) | undefined
    const abortPromise = signal
      ? new Promise<never>((_resolve, reject) => {
          const fire = (): void => reject(makeAbortError(signal.reason))
          if (signal.aborted) { fire(); return }
          onAbortReject = fire
          signal.addEventListener('abort', fire, { once: true })
        })
      : undefined
    abortPromise?.catch(() => undefined)
    try {
      for (;;) {
        const { done, value } = abortPromise
          ? await Promise.race([reader.read(), abortPromise])
          : await reader.read()
        if (done) break
        onChunk?.()
        const chunk = decoder.decode(value, { stream: true })
        usage.push(chunk)
        buffer += chunk
        let nl = buffer.indexOf('\n')
        while (nl !== -1) {
          onLine(buffer.slice(0, nl))
          buffer = buffer.slice(nl + 1)
          nl = buffer.indexOf('\n')
        }
      }
    } catch (err) {
      void reader.cancel(err).catch(() => undefined)
      throw err
    } finally {
      if (signal && onAbortReject) signal.removeEventListener('abort', onAbortReject)
    }
  } else {
    const all = await response.text()
    onChunk?.()
    usage.push(all)
    buffer = all
  }
  const rest = buffer + decoder.decode()
  for (const rawLine of rest.split('\n')) onLine(rawLine)
  usage.flush()

  const toolCalls: ToolCall[] = []
  if (api === 'openai-completions') {
    for (const [idx, slot] of [...openAiCalls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!slot.name.trim()) continue
      toolCalls.push({
        id: slot.id || `call_${idx + 1}`,
        name: slot.name.trim(),
        arguments: parseJsonArgs(slot.argsRaw),
      })
    }
  } else if (api === 'openai-responses') {
    for (const [key, slot] of [...responsesCalls.entries()].sort((a, b) => a[1].order - b[1].order)) {
      if (!slot.name.trim()) continue
      toolCalls.push({
        id: slot.callId || key || `call_${slot.order + 1}`,
        name: slot.name.trim(),
        arguments: parseJsonArgs(slot.argsRaw),
      })
    }
  } else {
    for (const [, slot] of [...anthropicBlocks.entries()].sort((a, b) => a[0] - b[0])) {
      if (!slot.name.trim()) continue
      toolCalls.push({
        id: slot.id,
        name: slot.name.trim(),
        arguments: parseJsonArgs(slot.argsRaw),
      })
    }
  }

  const seen = usage.usage()
  return { text, reasoning, toolCalls, truncated, ...(seen ? { usage: seen } : {}), ...(streamError ? { streamError } : {}) }
}

export { nodeHttpFetch }

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  if (!signal) return sleepMs(ms)
  return new Promise(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function estimatePayloadTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x30ff)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk * 1.0 + other * 0.35)
}

function serializeToolModelRequest(
  target: ModelTarget,
  request: ToolModelRequest,
  opts: Partial<Pick<ToolModelOptions, 'cacheTtl' | 'stream' | 'reasoningEffort' | 'thinkingLevelMap' | 'sessionId'>> = {},
): {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  payload: string
  utf8Bytes: number
  estimatedInputTokens: number
  thinkingParamAttached: boolean
  hasToolImages: boolean
} {
  const base = target.baseUrl.replace(/\/+$/, '')
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const mark: { type: 'ephemeral'; ttl?: '1h' } = opts.cacheTtl === '1h'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' }

  let url: string
  let body: Record<string, unknown>
  // 当 tools 为空（如收口总结步）而历史消息包含 toolCalls/tool 时，折叠为纯文本上下文，避免无 tools 时暴露裸 tool_use/tool_result 导致上游网关错乱
  const hasToolHistory = request.messages.some(m => m.role === 'tool' || (m.role === 'assistant' && Boolean(m.toolCalls?.length)))
  const effectiveMessages = request.tools.length === 0 && hasToolHistory
    ? flattenToolHistory(request.messages)
    : request.messages

  const mappedThinking = resolveMappedThinkingValue(opts.reasoningEffort, opts.thinkingLevelMap)
  let thinkingParamAttached = false

  if (target.api === 'openai-responses') {
    url = `${base}/responses`
    headers.authorization = `Bearer ${target.apiKey}`
    const effort = toOpenAiReasoningEffort(mappedThinking)
    body = {
      model: request.model,
      instructions: request.system,
      input: toOpenAiResponsesInput(effectiveMessages),
      max_output_tokens: request.maxTokens,
      stream: opts.stream === true,
      ...(effort ? { reasoning: { effort, summary: 'auto' } } : {}),
    }
    if (effort) thinkingParamAttached = true
    if (request.tools.length > 0) {
      body.tools = request.tools.map(t => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }))
      body.tool_choice = 'auto'
    }
  } else if (target.api === 'openai-completions') {
    url = `${base}/chat/completions`
    headers.authorization = `Bearer ${target.apiKey}`
    const effort = toOpenAiReasoningEffort(mappedThinking)
    body = {
      model: request.model,
      messages: toOpenAiMessages(request.system, effectiveMessages),
      max_tokens: request.maxTokens,
      stream: opts.stream === true,
      ...(opts.stream === true ? { stream_options: { include_usage: true } } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
    }
    if (effort) thinkingParamAttached = true
    if (request.tools.length > 0) {
      body.tools = request.tools.map(t => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }))
      body.tool_choice = 'auto'
    }
  } else {
    url = `${base}/v1/messages`
    headers['x-api-key'] = target.apiKey
    headers['anthropic-version'] = '2023-06-01'
    const budgetTokens = toAnthropicThinkingBudget(mappedThinking, request.maxTokens)
    const effectiveMaxTokens = budgetTokens !== undefined && request.maxTokens <= budgetTokens
      ? budgetTokens + 1024
      : request.maxTokens
    const anthropicTools = request.tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(idx === request.tools.length - 1 ? { cache_control: mark } : {}),
    }))
    body = {
      model: request.model,
      system: [{ type: 'text', text: request.system, cache_control: mark }],
      messages: toAnthropicMessages(effectiveMessages, mark),
      max_tokens: effectiveMaxTokens,
      ...(budgetTokens !== undefined ? { thinking: { type: 'enabled', budget_tokens: budgetTokens } } : {}),
      ...(anthropicTools.length > 0 ? { tools: anthropicTools } : {}),
      ...(opts.stream === true ? { stream: true } : {}),
    }
    if (budgetTokens !== undefined) thinkingParamAttached = true
  }
  if (target.sessionHeader && opts.sessionId) headers[target.sessionHeader] = opts.sessionId

  const payload = JSON.stringify(body)
  const utf8Bytes = Buffer.byteLength(payload, 'utf8')
  const toolsText = request.tools.length > 0 ? JSON.stringify(request.tools) : ''
  const msgsText = effectiveMessages
    .map(m => `${m.content}${m.role === 'assistant' && m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`)
    .join('\n')
  const estimatedInputTokens = estimatePayloadTextTokens(request.system)
    + estimatePayloadTextTokens(toolsText)
    + estimatePayloadTextTokens(msgsText)
    + effectiveMessages.length * 4

  return {
    url,
    headers,
    body,
    payload,
    utf8Bytes,
    estimatedInputTokens,
    thinkingParamAttached,
    hasToolImages: effectiveMessages.some(m => m.role === 'tool' && Boolean(m.images?.length)),
  }
}

function looksLikeVisionUnsupported(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false
  return /image|vision|multimodal|unsupported.*(?:content|type|media)|does not support.*image|不支持.*图片|图片.*不支持/i.test(bodyText)
}

function stripToolImages(request: ToolModelRequest): ToolModelRequest {
  return {
    ...request,
    messages: request.messages.map(m => (m.role === 'tool' && m.images ? { ...m, images: undefined } : m)),
  }
}

/** 按实际发往上游网关的协议序列化请求测量字节数与估算输入 Token（供请求级校准与诊断）。 */
export function measureToolModelPayload(
  target: ModelTarget,
  request: ToolModelRequest,
  opts: Partial<Pick<ToolModelOptions, 'cacheTtl' | 'stream' | 'reasoningEffort' | 'thinkingLevelMap' | 'sessionId'>> = {},
): MeasuredToolModelPayload {
  const serialized = serializeToolModelRequest(target, request, opts)
  return {
    url: serialized.url,
    payload: serialized.payload,
    utf8Bytes: serialized.utf8Bytes,
    estimatedInputTokens: serialized.estimatedInputTokens,
  }
}

/** 发起一次带工具定义的模型调用，绝不抛异常，密钥永不出现在错误文案中。 */
export async function callToolModel(
  target: ModelTarget,
  request: ToolModelRequest,
  opts: ToolModelOptions,
): Promise<ToolModelResult> {
  const started = Date.now()
  const redact = (text: string): string => (target.apiKey ? text.split(target.apiKey).join('***') : text)
  const serialized = serializeToolModelRequest(target, request, opts)
  let { url, headers, body } = serialized
  let { payload, thinkingParamAttached, hasToolImages } = serialized
  let currentBytes = serialized.utf8Bytes
  const currentEstimatedInputTokens = serialized.estimatedInputTokens

  const deadline = started + opts.timeoutMs
  // 超过 4 分钟的长超时请求默认切换至 nodeHttpFetch，规避 Node 内置 undici 5 分钟隐性 headers/body 超时限制
  const doFetch = opts.fetch ?? (opts.timeoutMs > 240_000 ? nodeHttpFetch : fetch)
  const maxRetries = Math.max(0, opts.maxRetries ?? 3)
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 600)
  const minRetryBudgetMs = 2_000

  if (opts.signal?.aborted) {
    return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
  }

  let attempt = 0
  let strippedThinkingRetried = false
  let strippedVisionRetried = false
  while (attempt <= maxRetries) {
    if (opts.signal?.aborted) {
      return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: `模型调用超时（${Math.round(opts.timeoutMs / 1000)} 秒）` }
    }
    const controller = new AbortController()
    let externallyAborted = false
    const onExternalAbort = (): void => {
      externallyAborted = true
      controller.abort(opts.signal?.reason)
    }
    if (opts.signal) {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), remaining)
    // 上游「接了连接却长时间不吐字」或「SSE 发了几包后半开静默」是中转网关最常见的挂起形态：
    // 1) 首字节看门狗保持至收到首个 SSE 分片（传 0 可关闭以等待超长静默思考）；
    // 2) 收到首个分片后自动切换为分片空闲看门狗（默认 90 秒无新分片即换新连接重试）。
    let stalled = false
    let stallKind: 'first_byte' | 'stream_idle' | undefined
    const rawFirstByte = opts.firstByteTimeoutMs
    const firstByteMs = rawFirstByte === 0 ? 0 : Math.max(5_000, rawFirstByte ?? 45_000)
    const rawStreamIdle = opts.streamIdleTimeoutMs
    const streamIdleMs = rawStreamIdle === 0
      ? 0
      : rawStreamIdle !== undefined
        ? Math.max(50, rawStreamIdle)
        : (firstByteMs > 0 ? Math.min(90_000, firstByteMs) : 90_000)
    let stallTimer: ReturnType<typeof setTimeout> | undefined = opts.stream === true && firstByteMs > 0 && firstByteMs < remaining
      ? setTimeout(() => { stalled = true; stallKind = 'first_byte'; controller.abort() }, firstByteMs)
      : undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    const clearStallTimer = (): void => {
      if (stallTimer) {
        clearTimeout(stallTimer)
        stallTimer = undefined
      }
    }
    const clearIdleTimer = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }
    const resetIdleTimer = (): void => {
      clearStallTimer()
      clearIdleTimer()
      if (opts.stream !== true || streamIdleMs <= 0) return
      const budget = deadline - Date.now()
      if (streamIdleMs < budget) {
        idleTimer = setTimeout(() => {
          stalled = true
          stallKind = 'stream_idle'
          controller.abort()
        }, streamIdleMs)
      }
    }
    // 重试时禁用 keep-alive 连接复用，强制建立全新 TCP+TLS 连接，避免撞到代理/TUN 半开旧套接字。
    const attemptHeaders = attempt > 0 ? { ...headers, connection: 'close' } : headers
    const handleDisguised = async (disguised: string, statusCode: number, usage?: Usage): Promise<ToolModelResult | null> => {
      if (!opts.signal?.aborted && attempt < maxRetries && (deadline - Date.now()) > minRetryBudgetMs) {
        const wait = Math.min(
          retryBackoffMs(attempt, retryDelayMs),
          Math.max(0, deadline - Date.now() - minRetryBudgetMs),
        )
        await sleepWithSignal(wait, opts.signal)
        if (opts.signal?.aborted) {
          return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
        }
        return null
      }
      const suffix = attempt > 0 ? `（已自动重试 ${attempt} 次）` : ''
      return {
        ok: false,
        status: 502,
        text: '',
        toolCalls: [],
        latencyMs: Date.now() - started,
        ...(usage ? { usage } : {}),
        error: `上游网关 HTTP ${statusCode} 伪装报错：${redact(disguised).slice(0, ERROR_TAIL_CHARS)}${suffix}`,
      }
    }
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: attemptHeaders,
        body: payload,
        signal: controller.signal,
      })
      if (opts.stream === true && response.ok && (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
        const streamed = await readToolStream(target.api, response, opts.onTextDelta, opts.onReasoningDelta, resetIdleTimer, controller.signal)
        clearStallTimer()
        clearIdleTimer()
        if (streamed.streamError && !streamed.text && streamed.toolCalls.length === 0) {
          return {
            ok: false,
            status: response.status,
            text: '',
            ...(streamed.reasoning ? { reasoning: streamed.reasoning } : {}),
            toolCalls: [],
            latencyMs: Date.now() - started,
            ...(streamed.usage ? { usage: streamed.usage } : {}),
            error: `上游流式返回异常：${redact(streamed.streamError).slice(0, ERROR_TAIL_CHARS)}`,
          }
        }
        if (streamed.toolCalls.length === 0) {
          const disguised = detectDisguisedUpstreamError(streamed.text)
          if (disguised) {
            const failure = await handleDisguised(disguised, response.status, streamed.usage)
            if (!failure) {
              opts.onAttemptUsage?.({
                attempt,
                status: 502,
                ok: false,
                ...(streamed.usage ? { usage: streamed.usage } : {}),
                latencyMs: Date.now() - started,
                estimatedInputTokens: currentEstimatedInputTokens,
                utf8Bytes: currentBytes,
              })
              attempt += 1
              continue
            }
            return failure
          }
        }
        return {
          ok: true,
          status: response.status,
          text: streamed.text,
          ...(streamed.reasoning ? { reasoning: streamed.reasoning } : {}),
          toolCalls: streamed.toolCalls,
          latencyMs: Date.now() - started,
          ...(streamed.usage ? { usage: streamed.usage } : {}),
          ...(streamed.truncated ? { truncated: true } : {}),
        }
      }
      const raw = await response.text()
      clearStallTimer()
      clearIdleTimer()
      const latencyMs = Date.now() - started
      if (!response.ok) {
        const safeRaw = redact(raw)
        let errUsage: Usage | undefined
        try { errUsage = usageFrom(JSON.parse(raw)) } catch { /* non-json error body */ }
        // 若上游不支持思考参数，自动剥离后立即降级重发一次（不消耗原有重试额度，确保 maxRetries=0 时也能真正重发）
        if (thinkingParamAttached && !strippedThinkingRetried && looksLikeThinkingParamUnsupported(response.status, safeRaw)) {
          opts.onAttemptUsage?.({
            attempt,
            status: response.status,
            ok: false,
            ...(errUsage ? { usage: errUsage } : {}),
            latencyMs,
            estimatedInputTokens: currentEstimatedInputTokens,
            utf8Bytes: currentBytes,
          })
          thinkingParamAttached = false
          strippedThinkingRetried = true
          delete body.reasoning_effort
          delete body.reasoning
          delete body.thinking
          payload = JSON.stringify(body)
          currentBytes = Buffer.byteLength(payload, 'utf8')
          continue
        }
        // 若当前模型不支持多模态工具截图，自动剥离截图保留纯 DOM 文本重试一次
        if (hasToolImages && !strippedVisionRetried && looksLikeVisionUnsupported(response.status, safeRaw)) {
          opts.onAttemptUsage?.({
            attempt,
            status: response.status,
            ok: false,
            ...(errUsage ? { usage: errUsage } : {}),
            latencyMs,
            estimatedInputTokens: currentEstimatedInputTokens,
            utf8Bytes: currentBytes,
          })
          hasToolImages = false
          strippedVisionRetried = true
          const stripped = serializeToolModelRequest(target, stripToolImages(request), {
            ...opts,
            ...(!thinkingParamAttached ? { reasoningEffort: 'off' } : {}),
          })
          url = stripped.url
          headers = stripped.headers
          body = stripped.body
          payload = stripped.payload
          currentBytes = stripped.utf8Bytes
          continue
        }
        const canRetry = !opts.signal?.aborted
          && attempt < maxRetries
          && RETRYABLE_HTTP_STATUSES.has(response.status)
          && (deadline - Date.now()) > minRetryBudgetMs
        if (canRetry) {
          opts.onAttemptUsage?.({
            attempt,
            status: response.status,
            ok: false,
            ...(errUsage ? { usage: errUsage } : {}),
            latencyMs,
            estimatedInputTokens: currentEstimatedInputTokens,
            utf8Bytes: currentBytes,
          })
          const wait = Math.min(
            retryBackoffMs(attempt, retryDelayMs, response.headers.get('retry-after')),
            Math.max(0, deadline - Date.now() - minRetryBudgetMs),
          )
          await sleepWithSignal(wait, opts.signal)
          if (opts.signal?.aborted) {
            return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
          }
          attempt += 1
          continue
        }
        const suffix = attempt > 0 ? `（已自动重试 ${attempt} 次）` : ''
        return {
          ok: false,
          status: response.status,
          text: '',
          toolCalls: [],
          latencyMs,
          error: appendSafetyFilterHint(`HTTP ${response.status}: ${safeRaw.slice(0, ERROR_TAIL_CHARS)}${suffix}`, safeRaw),
          ...(looksLikeToolsUnsupported(response.status, safeRaw) ? { toolsUnsupported: true } : {}),
        }
      }
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        return { ok: false, status: response.status, text: '', toolCalls: [], latencyMs, error: '上游响应不是合法 JSON' }
      }
      const usage = usageFrom(json)
      const extracted = target.api === 'openai-completions'
        ? extractOpenAiResponse(json)
        : target.api === 'openai-responses'
          ? extractOpenAiResponsesResult(json)
          : extractAnthropicResponse(json)
      if (extracted.reasoning) {
        opts.onReasoningDelta?.(extracted.reasoning)
      }
      if (extracted.toolCalls.length === 0) {
        const disguised = detectDisguisedUpstreamError(extracted.text)
        if (disguised) {
          const failure = await handleDisguised(disguised, response.status, usage)
          if (!failure) {
            opts.onAttemptUsage?.({
              attempt,
              status: 502,
              ok: false,
              ...(usage ? { usage } : {}),
              latencyMs,
              estimatedInputTokens: currentEstimatedInputTokens,
              utf8Bytes: currentBytes,
            })
            attempt += 1
            continue
          }
          return failure
        }
      }
      return {
        ok: true,
        status: response.status,
        text: extracted.text,
        ...(extracted.reasoning ? { reasoning: extracted.reasoning } : {}),
        toolCalls: extracted.toolCalls,
        latencyMs,
        ...(usage ? { usage } : {}),
        ...(extracted.truncated ? { truncated: true } : {}),
      }
    } catch (error) {
      if (externallyAborted || opts.signal?.aborted) {
        return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
      }
      const timedOut = controller.signal.aborted && !stalled
      const canRetry = (stalled || (!timedOut && isRetryableNetworkError(error)))
        && attempt < maxRetries
        && (deadline - Date.now()) > minRetryBudgetMs
      if (canRetry) {
        const wait = Math.min(
          retryBackoffMs(attempt, retryDelayMs),
          Math.max(0, deadline - Date.now() - minRetryBudgetMs),
        )
        await sleepWithSignal(wait, opts.signal)
        if (opts.signal?.aborted) {
          return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: '模型调用已中止' }
        }
        attempt += 1
        continue
      }
      const latencyMs = Date.now() - started
      const suffix = attempt > 0 ? `（已自动重试 ${attempt} 次）` : ''
      const message = timedOut
        ? `模型调用超时（${Math.round(opts.timeoutMs / 1000)} 秒）`
        : stalled
          ? (stallKind === 'stream_idle'
            ? `上游流式响应中断：连续 ${Math.round(streamIdleMs / 1000)} 秒无新分片${suffix}`
            : `上游连接挂起：${Math.round(firstByteMs / 1000)} 秒内无任何响应${suffix}`)
          : `${describeFetchError(error)}${suffix}`
      return { ok: false, text: '', toolCalls: [], latencyMs, error: redact(message) }
    } finally {
      clearTimeout(timer)
      clearStallTimer()
      clearIdleTimer()
      if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort)
    }
  }
  return { ok: false, text: '', toolCalls: [], latencyMs: Date.now() - started, error: `模型调用超时（${Math.round(opts.timeoutMs / 1000)} 秒）` }
}
