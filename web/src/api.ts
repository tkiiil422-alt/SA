import { getFetchCredentials, resolveApiUrl, withPlatformAuthHeaders } from './platform'

/** 接口路径默认保持相对地址（"api/..."），同时预留 Capacitor / 独立端 baseUrl 抽象层。 */
export const API = (path: string) => resolveApiUrl(path)

export interface ApiRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

function isAbortSignal(v: unknown): v is AbortSignal {
  return Boolean(v && typeof v === 'object' && 'aborted' in v && typeof (v as AbortSignal).addEventListener === 'function')
}

interface ResolvedSignal {
  signal?: AbortSignal
  didTimeout: () => boolean
  cleanup: () => void
}

function resolveRequestSignal(opts: AbortSignal | ApiRequestOptions | undefined, defaultTimeoutMs: number): ResolvedSignal {
  const external = isAbortSignal(opts) ? opts : opts?.signal
  const timeoutMs = isAbortSignal(opts) ? defaultTimeoutMs : (opts?.timeoutMs ?? defaultTimeoutMs)
  if (!external && !(timeoutMs > 0)) {
    return { didTimeout: () => false, cleanup: () => {} }
  }
  const ctl = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const onExternalAbort = () => {
    ctl.abort((external as AbortSignal | undefined)?.reason)
  }
  if (external) {
    if (external.aborted) {
      ctl.abort(external.reason)
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  if (timeoutMs > 0 && !ctl.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      ctl.abort(new Error(`请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`))
    }, timeoutMs)
  }
  return {
    signal: ctl.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    },
  }
}

async function fail(r: Response): Promise<never> {
  let msg = String(r.status)
  try {
    const j = await r.json()
    if (j?.message) msg = j.message
    if (Array.isArray(j?.issues) && j.issues.length) msg += '：' + j.issues.map((i: any) => (i.path ? `${i.path} ` : '') + i.message).join('；')
  } catch { /* 非 JSON 响应体 */ }
  if (r.status === 401) window.dispatchEvent(new Event('sa-401'))
  throw new HttpError(r.status, msg)
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
  opts: AbortSignal | ApiRequestOptions | undefined,
  defaultTimeoutMs: number,
  parseFallbackEmpty = false,
): Promise<T> {
  const { signal, didTimeout, cleanup } = resolveRequestSignal(opts, defaultTimeoutMs)
  const timeoutSec = isAbortSignal(opts)
    ? Math.max(1, Math.round(defaultTimeoutMs / 1000))
    : Math.max(1, Math.round((opts?.timeoutMs ?? defaultTimeoutMs) / 1000))
  try {
    const r = await fetch(API(path), {
      ...init,
      headers: withPlatformAuthHeaders(init.headers),
      credentials: getFetchCredentials(),
      ...(signal ? { signal } : {}),
    })
    if (!r.ok) return fail(r)
    if (parseFallbackEmpty) return (await r.json().catch(() => ({}))) as T
    return (await r.json()) as T
  } catch (err) {
    if (didTimeout()) {
      throw new Error(`请求超时（${timeoutSec} 秒），请检查网络或后台执行状态`)
    }
    throw err
  } finally {
    cleanup()
  }
}

export async function get<T = any>(path: string, signalOrOpts?: AbortSignal | ApiRequestOptions): Promise<T> {
  return requestJson<T>(
    path,
    { headers: { Accept: 'application/json' } },
    signalOrOpts,
    30_000,
    false,
  )
}

export async function post<T = any>(path: string, body: unknown = {}, opts?: ApiRequestOptions): Promise<T> {
  return requestJson<T>(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify(body),
    },
    opts,
    0,
    true,
  )
}

export async function put<T = any>(path: string, body: unknown, opts?: ApiRequestOptions): Promise<T> {
  return requestJson<T>(
    path,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify(body),
    },
    opts,
    0,
    true,
  )
}

export async function patch<T = any>(path: string, body: unknown = {}, opts?: ApiRequestOptions): Promise<T> {
  return requestJson<T>(
    path,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify(body),
    },
    opts,
    0,
    true,
  )
}

export async function del<T = any>(path: string, body: unknown = {}, opts?: ApiRequestOptions): Promise<T> {
  return requestJson<T>(
    path,
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-sa-request': '1' },
      body: JSON.stringify(body),
    },
    opts,
    0,
    true,
  )
}
/** Chunked project upload: create → PUT chunks (resumes from the server's offset on 409) → finish. */
export async function uploadProject(file: File, name: string, onProgress: (done: number, total: number) => void): Promise<string> {
  const created = await post('api/uploads', { name: file.name, size: file.size, kind: 'project' })
  const id = created.uploadId as string
  const size = Math.max(256 * 1024, Number(created.chunkSize) || 4 * 1024 * 1024)
  let offset = 0
  while (offset < file.size) {
    const chunk = file.slice(offset, Math.min(file.size, offset + size))
    const r = await fetch(API(`api/uploads/${encodeURIComponent(id)}?offset=${offset}`), { method: 'PUT', credentials: getFetchCredentials(), headers: withPlatformAuthHeaders({ 'content-type': 'application/octet-stream', 'x-sa-request': '1' }), body: chunk })
    if (r.status === 409) { const j = await r.json().catch(() => ({})); offset = Number(j.received) || 0; continue }
    if (!r.ok) return fail(r)
    const j = await r.json(); offset = Number(j.received) || offset + chunk.size
    onProgress(offset, file.size)
  }
  const done = await post(`api/uploads/${encodeURIComponent(id)}/finish`, name.trim() ? { projectName: name.trim() } : {})
  return done.projectId as string
}

/**
 * 工作台单文件/图片原始二进制直传（最大 25 MB）：
 * - 传入 `ticketId` 时直接落盘至 `<ticketWorkspace>/uploads/`；
 * - 未传 `ticketId`（新建对话草稿）时落盘至服务端暂存区，随 `POST api/tickets` 的 `attachmentStageIds` 自动物化进工作区。
 */
export async function uploadWorkbenchAttachment(
  file: File,
  ticketId?: string,
): Promise<import('../../src/shared/api-types.ts').WorkbenchAttachmentUploadResponse> {
  const params = new URLSearchParams()
  params.set('name', file.name || (file.type.startsWith('image/') ? 'screenshot.png' : 'attachment.bin'))
  if (file.type) params.set('mime', file.type)
  if (ticketId) params.set('ticketId', ticketId)
  const r = await fetch(API(`api/workbench/attachments?${params.toString()}`), {
    method: 'POST',
    credentials: getFetchCredentials(),
    headers: withPlatformAuthHeaders({
      'content-type': 'application/octet-stream',
      'x-sa-request': '1',
    }),
    body: file,
  })
  if (!r.ok) return fail(r)
  return (await r.json()) as import('../../src/shared/api-types.ts').WorkbenchAttachmentUploadResponse
}
