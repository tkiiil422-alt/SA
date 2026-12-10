/**
 * 多引擎工作台真实文件与图片附件落盘/暂存共享模块：
 * - 已有工单直接上传写入 `<ticketWorkspace>/uploads/<savedName>`（Pi 容器挂载为 `/workspace/uploads/<savedName>`，宿主机 CLI 直接访问绝对路径）；
 * - 新建对话尚未生成 `ticketId` 时先写入 `<stateDir>/workbench-staging/<stageId>/<savedName>`，并在工单首次启动前零竞态物化进 `<ticketWorkspace>/uploads/`；
 * - 支持最大 25 MB 任意二进制文件与图片（PNG/JPG/WebP/GIF/PDF/ZIP/DOCX/APK/代码/日志等），全程路径安全校验与自动清理 24h 过期暂存。
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, extname, join, resolve } from 'node:path'
import { IMAGE_MIME, isInside } from './http.ts'
import type { WorkbenchAttachmentUploadResponse } from '../shared/api-types.ts'

export const MAX_WORKBENCH_ATTACHMENT_BYTES = 25 * 1024 * 1024
export const STAGED_ATTACHMENT_ID_RE = /^wbatt_[a-f0-9]{16}$/
const STAGED_TTL_MS = 24 * 60 * 60 * 1000
const INVALID_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/g

export interface BinaryBodyResult {
  ok: boolean
  buffer?: Buffer
  reason?: 'too_large' | 'read_error'
}

/** 流式读取原始二进制请求体并强制校验上限（避免 JSON Base64 膨胀与 1 MB 限制）。 */
export function readRawBinaryBody(
  req: IncomingMessage,
  maxBytes = MAX_WORKBENCH_ATTACHMENT_BYTES,
): Promise<BinaryBodyResult> {
  return new Promise(resolveBody => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false
    const finish = (res: BinaryBodyResult) => {
      if (settled) return
      settled = true
      resolveBody(res)
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(tooLarge ? { ok: false, reason: 'too_large' } : { ok: true, buffer: Buffer.concat(chunks) }))
    req.on('error', () => finish({ ok: false, reason: 'read_error' }))
    req.on('aborted', () => finish({ ok: false, reason: 'read_error' }))
  })
}

/** 清洗上传文件名：保留中文与后缀，去除路径分隔符、控制字符、前导点并限制长度。 */
export function sanitizeAttachmentName(rawName: string): string {
  const base = basename((rawName || '').trim().replace(/\\/g, '/'))
  const cleaned = base
    .replace(INVALID_FILENAME_RE, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment.bin'
  if (cleaned.length <= 120) return cleaned
  const ext = extname(cleaned).slice(0, 16)
  const stem = cleaned.slice(0, Math.max(1, 120 - ext.length))
  return `${stem}${ext}`
}

/** 在指定目录中挑选不冲突的文件名（如已存在 `image.png`，自动生成 `image_2.png`）。 */
export function pickUniqueFilename(dir: string, desiredName: string): string {
  if (!existsSync(join(dir, desiredName))) return desiredName
  const ext = extname(desiredName)
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}_${i}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
  return `${stem}_${Date.now()}${ext}`
}

/** 判断附件是否为安全可内联预览的位图图片（排除 SVG 防脚本执行）。 */
export function isImageAttachment(filename: string, mimeType?: string): boolean {
  const ext = extname(filename).toLowerCase()
  if (IMAGE_MIME[ext]) return true
  const m = (mimeType || '').toLowerCase()
  return m.startsWith('image/') && !m.includes('svg')
}

export function resolveAttachmentMime(filename: string, rawMime?: string): string {
  const ext = extname(filename).toLowerCase()
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext]!
  const clean = (rawMime || '').split(';')[0]?.trim()
  if (clean && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(clean)) return clean
  return 'application/octet-stream'
}

export function stagingRootOf(stateDir: string): string {
  return join(resolve(stateDir), 'workbench-staging')
}

/** 清理超过 24 小时的孤立暂存附件目录（忽略单目录异常，不影响主流程）。 */
export function pruneStaleStaging(stateDir: string, nowMs = Date.now()): void {
  const root = stagingRootOf(stateDir)
  if (!existsSync(root)) return
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !STAGED_ATTACHMENT_ID_RE.test(entry.name)) continue
      const full = join(root, entry.name)
      try {
        const st = statSync(full)
        if (nowMs - st.mtimeMs > STAGED_TTL_MS) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** 直接保存上传文件至已有工单工作区 `<workspaceDir>/uploads/<savedName>`。 */
export function saveTicketWorkbenchAttachment(opts: {
  workspaceDir: string
  ticketId: string
  name: string
  mimeType?: string
  buffer: Buffer
}): WorkbenchAttachmentUploadResponse {
  const uploadsDir = join(resolve(opts.workspaceDir), 'uploads')
  mkdirSync(uploadsDir, { recursive: true })
  const safeName = sanitizeAttachmentName(opts.name)
  const savedName = pickUniqueFilename(uploadsDir, safeName)
  const hostPath = join(uploadsDir, savedName)
  writeFileSync(hostPath, opts.buffer)
  const mimeType = resolveAttachmentMime(savedName, opts.mimeType)
  const isImage = isImageAttachment(savedName, mimeType)
  const workspaceRelPath = `uploads/${savedName}`
  return {
    ok: true,
    staged: false,
    ticketId: opts.ticketId,
    name: safeName,
    savedName,
    mimeType,
    size: opts.buffer.length,
    isImage,
    hostPath,
    workspaceRelPath,
    containerPath: `/workspace/${workspaceRelPath}`,
    previewUrl: `api/tickets/${encodeURIComponent(opts.ticketId)}/files/content?scope=workspace&path=${encodeURIComponent(workspaceRelPath)}&raw=1`,
  }
}

/** 新建对话尚未生成 `ticketId` 时，将文件暂存至 `<stateDir>/workbench-staging/<stageId>/<savedName>`。 */
export function saveStagedWorkbenchAttachment(opts: {
  stateDir: string
  name: string
  mimeType?: string
  buffer: Buffer
}): WorkbenchAttachmentUploadResponse {
  pruneStaleStaging(opts.stateDir)
  const stageId = `wbatt_${randomBytes(8).toString('hex')}`
  const dir = join(stagingRootOf(opts.stateDir), stageId)
  mkdirSync(dir, { recursive: true })
  const safeName = sanitizeAttachmentName(opts.name)
  const hostPath = join(dir, safeName)
  writeFileSync(hostPath, opts.buffer)
  const mimeType = resolveAttachmentMime(safeName, opts.mimeType)
  const isImage = isImageAttachment(safeName, mimeType)
  writeFileSync(
    join(dir, '.meta.json'),
    JSON.stringify({ name: safeName, savedName: safeName, mimeType, size: opts.buffer.length, isImage, createdAt: new Date().toISOString() }),
  )
  return {
    ok: true,
    staged: true,
    stageId,
    name: safeName,
    savedName: safeName,
    mimeType,
    size: opts.buffer.length,
    isImage,
    hostPath,
    workspaceRelPath: `uploads/${safeName}`,
    containerPath: `/workspace/uploads/${safeName}`,
    previewUrl: `api/workbench/attachments/staged/${encodeURIComponent(stageId)}/${encodeURIComponent(safeName)}`,
  }
}

/** 解析单个暂存附件的安全物理路径（用于预览图或下载校验）。 */
export function resolveStagedAttachmentFile(
  stateDir: string,
  stageId: string,
  filename: string,
): { filePath: string; mimeType: string; isImage: boolean; size: number } | undefined {
  if (!STAGED_ATTACHMENT_ID_RE.test(stageId)) return undefined
  const cleanFile = basename(filename)
  if (!cleanFile || cleanFile === '.meta.json' || cleanFile !== filename || cleanFile.includes('..')) return undefined
  const root = stagingRootOf(stateDir)
  const full = resolve(root, stageId, cleanFile)
  if (!isInside(root, full) || !existsSync(full)) return undefined
  try {
    const st = statSync(full)
    if (!st.isFile()) return undefined
    let mimeType = resolveAttachmentMime(cleanFile)
    try {
      const metaRaw = readFileSync(join(root, stageId, '.meta.json'), 'utf8')
      const meta = JSON.parse(metaRaw) as { mimeType?: string }
      if (meta.mimeType) mimeType = resolveAttachmentMime(cleanFile, meta.mimeType)
    } catch { /* fallback to ext */ }
    const isImage = isImageAttachment(cleanFile, mimeType)
    return {
      filePath: full,
      mimeType: isImage ? mimeType : 'application/octet-stream',
      isImage,
      size: st.size,
    }
  } catch {
    return undefined
  }
}

export interface MaterializedAttachment {
  savedName: string
  hostPath: string
  workspaceRelPath: string
  containerPath: string
  size: number
  isImage: boolean
}

/**
 * 将暂存区（`workbench-staging/<stageId>`）中的附件物化复制到目标工单工作区 `<targetWorkspaceDir>/uploads/`。
 * 支持幂等重复调用（若目标文件已存在且大小一致则跳过复制）。
 */
export function materializeStagedAttachments(
  stateDir: string,
  stageIds: readonly string[],
  targetWorkspaceDir: string,
): MaterializedAttachment[] {
  const out: MaterializedAttachment[] = []
  if (!stageIds || stageIds.length === 0) return out
  const root = stagingRootOf(stateDir)
  const uploadsDir = join(resolve(targetWorkspaceDir), 'uploads')

  for (const stageId of new Set(stageIds)) {
    if (!STAGED_ATTACHMENT_ID_RE.test(stageId)) continue
    const dir = resolve(root, stageId)
    if (!isInside(root, dir) || !existsSync(dir)) continue
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    mkdirSync(uploadsDir, { recursive: true })
    for (const entry of entries) {
      if (!entry.isFile() || entry.name === '.meta.json') continue
      const src = join(dir, entry.name)
      let srcStat
      try {
        srcStat = statSync(src)
      } catch {
        continue
      }
      const safeName = sanitizeAttachmentName(entry.name)
      const directTarget = join(uploadsDir, safeName)
      let finalName = safeName
      let needCopy = true
      if (existsSync(directTarget)) {
        try {
          if (statSync(directTarget).size === srcStat.size) {
            needCopy = false
          } else {
            finalName = pickUniqueFilename(uploadsDir, safeName)
          }
        } catch {
          finalName = pickUniqueFilename(uploadsDir, safeName)
        }
      }
      const finalPath = join(uploadsDir, finalName)
      if (needCopy) {
        try {
          copyFileSync(src, finalPath)
        } catch {
          continue
        }
      }
      const workspaceRelPath = `uploads/${finalName}`
      out.push({
        savedName: finalName,
        hostPath: finalPath,
        workspaceRelPath,
        containerPath: `/workspace/${workspaceRelPath}`,
        size: srcStat.size,
        isImage: isImageAttachment(finalName),
      })
    }
  }
  return out
}

/** 列出指定工单工作区 `<workspaceDir>/uploads/` 下所有已上传附件（供宿主 CLI 提示词自动注入绝对路径）。 */
export function listTicketUploadedAttachments(workspaceDir: string, limit = 20): MaterializedAttachment[] {
  const uploadsDir = join(resolve(workspaceDir), 'uploads')
  if (!existsSync(uploadsDir)) return []
  const items: MaterializedAttachment[] = []
  try {
    for (const entry of readdirSync(uploadsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      const full = join(uploadsDir, entry.name)
      try {
        const st = statSync(full)
        const rel = `uploads/${entry.name}`
        items.push({
          savedName: entry.name,
          hostPath: full,
          workspaceRelPath: rel,
          containerPath: `/workspace/${rel}`,
          size: st.size,
          isImage: isImageAttachment(entry.name),
        })
      } catch { /* ignore */ }
      if (items.length >= limit) break
    }
  } catch { /* ignore */ }
  return items
}
