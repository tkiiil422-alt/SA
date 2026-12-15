/**
 * 代码沙箱与富交互交付物插件（Code Interpreter & Rich Artifacts Plugin）：
 * - HTTP API：`/api/artifacts*`（执行沙箱、生成 CSV/XLSX/PDF/PPTX/Chart/HTML/SVG 交付物、下载与沙箱预览）
 * - Director 工具：`artifacts_list`、`code_interpreter_run`、`artifact_create`
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { SubsystemPlugin } from '../plugins/types.ts'
import {
  generateChartSvg,
  generateCsvBuffer,
  generatePdfBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
  type ChartSpec,
} from './generators.ts'
import { runCodeSandbox } from './sandbox.ts'
import { ArtifactStore, type ArtifactKind, type ArtifactRecord } from './store.ts'

const RunSandboxSchema = z.object({
  sessionId: z.string().trim().max(200).default('console'),
  language: z.enum(['python', 'javascript']).default('javascript'),
  code: z.string().min(1, '代码不能为空').max(60_000),
  timeoutMs: z.number().int().min(1000).max(45_000).optional(),
}).strict()

const GenerateArtifactSchema = z.object({
  sessionId: z.string().trim().max(200).default('console'),
  kind: z.enum(['html', 'chart', 'csv', 'xlsx', 'pdf', 'pptx', 'svg', 'markdown', 'code']),
  title: z.string().trim().min(1, '请填写交付物标题').max(120),
  filename: z.string().trim().max(100).optional(),
  // 针对不同交付物的载荷字段
  html: z.string().max(400_000).optional(),
  content: z.string().max(400_000).optional(),
  headers: z.array(z.string()).max(100).optional(),
  rows: z.array(z.array(z.unknown())).max(5000).optional(),
  sheets: z.array(z.object({
    name: z.string().max(40),
    headers: z.array(z.string()).max(100),
    rows: z.array(z.array(z.unknown())).max(5000),
  })).max(12).optional(),
  slides: z.array(z.object({
    title: z.string().max(120),
    subtitle: z.string().max(200).optional(),
    bullets: z.array(z.string().max(300)).max(20),
  })).max(40).optional(),
  sections: z.array(z.object({
    heading: z.string().max(120).optional(),
    lines: z.array(z.string().max(1000)).max(200),
  })).max(40).optional(),
  chart: z.object({
    chartType: z.enum(['bar', 'line', 'pie', 'area']),
    title: z.string().max(120).optional(),
    labels: z.array(z.string().max(60)).max(60),
    series: z.array(z.object({
      name: z.string().max(60),
      values: z.array(z.number()),
      color: z.string().max(24).optional(),
    })).max(12),
  }).optional(),
}).strict()

export function generateStructuredArtifact(store: ArtifactStore, input: z.infer<typeof GenerateArtifactSchema>): ArtifactRecord {
  const baseSlug = input.title.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 48) || 'artifact'
  if (input.kind === 'csv') {
    const headers = input.headers ?? []
    const rows = input.rows ?? []
    const buf = generateCsvBuffer(headers, rows)
    return store.create({
      sessionId: input.sessionId,
      kind: 'csv',
      title: input.title,
      filename: input.filename || `${baseSlug}.csv`,
      mimeType: 'text/csv; charset=utf-8',
      content: buf,
      previewData: { table: { headers, rows: rows.slice(0, 50).map(r => r.map(v => String(v ?? ''))) } },
      summary: `CSV 表格（${rows.length} 行 × ${headers.length} 列）`,
    })
  }
  if (input.kind === 'xlsx') {
    const sheets = input.sheets && input.sheets.length > 0
      ? input.sheets
      : [{ name: '数据表', headers: input.headers ?? [], rows: input.rows ?? [] }]
    const buf = generateXlsxBuffer(sheets)
    const first = sheets[0]!
    return store.create({
      sessionId: input.sessionId,
      kind: 'xlsx',
      title: input.title,
      filename: input.filename || `${baseSlug}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: buf,
      previewData: {
        sheetNames: sheets.map(s => s.name),
        table: { headers: first.headers, rows: first.rows.slice(0, 50).map(r => r.map(v => String(v ?? ''))) },
      },
      summary: `Excel 工作簿（${sheets.length} 个工作表）`,
    })
  }
  if (input.kind === 'pptx') {
    const slides = input.slides ?? [{ title: input.title, bullets: (input.content ?? '').split(/\r?\n/).filter(Boolean).slice(0, 10) }]
    const buf = generatePptxBuffer(input.title, slides)
    return store.create({
      sessionId: input.sessionId,
      kind: 'pptx',
      title: input.title,
      filename: input.filename || `${baseSlug}.pptx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      content: buf,
      previewData: { slides },
      summary: `PPT 演示文稿（${slides.length} 页）`,
    })
  }
  if (input.kind === 'pdf') {
    const sections = input.sections ?? [{
      heading: input.title,
      lines: (input.content ?? '').split(/\r?\n/),
    }]
    const buf = generatePdfBuffer({ title: input.title, sections })
    return store.create({
      sessionId: input.sessionId,
      kind: 'pdf',
      title: input.title,
      filename: input.filename || `${baseSlug}.pdf`,
      mimeType: 'application/pdf',
      content: buf,
      previewData: { sections },
      summary: `PDF 文档（${sections.length} 个章节）`,
    })
  }
  if (input.kind === 'chart') {
    const chartSpec: ChartSpec = {
      chartType: input.chart?.chartType ?? 'bar',
      title: input.chart?.title || input.title,
      labels: input.chart?.labels ?? [],
      series: input.chart?.series ?? [],
    }
    const svg = generateChartSvg(chartSpec)
    return store.create({
      sessionId: input.sessionId,
      kind: 'chart',
      title: input.title,
      filename: input.filename || `${baseSlug}.svg`,
      mimeType: 'image/svg+xml',
      content: svg,
      previewData: { chart: chartSpec, svg },
      summary: `统计图表（${chartSpec.chartType} · ${chartSpec.labels.length} 项）`,
    })
  }
  if (input.kind === 'html') {
    const html = input.html || input.content || `<!doctype html><html lang="zh-CN"><body><h1>${input.title}</h1></body></html>`
    return store.create({
      sessionId: input.sessionId,
      kind: 'html',
      title: input.title,
      filename: input.filename || `${baseSlug}.html`,
      mimeType: 'text/html; charset=utf-8',
      content: html,
      previewData: { textPreview: html.slice(0, 12_000) },
      summary: '可交互 HTML 看板（安全沙箱内预览）',
    })
  }
  if (input.kind === 'svg') {
    const svg = input.content || '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80"></svg>'
    return store.create({
      sessionId: input.sessionId,
      kind: 'svg',
      title: input.title,
      filename: input.filename || `${baseSlug}.svg`,
      mimeType: 'image/svg+xml',
      content: svg,
      previewData: { svg },
      summary: '矢量 SVG 图形交付物',
    })
  }
  const text = input.content ?? ''
  const isMd = input.kind === 'markdown'
  return store.create({
    sessionId: input.sessionId,
    kind: input.kind,
    title: input.title,
    filename: input.filename || `${baseSlug}.${isMd ? 'md' : 'txt'}`,
    mimeType: isMd ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
    content: text,
    previewData: { textPreview: text.slice(0, 12_000) },
    summary: isMd ? 'Markdown 报告交付物' : '代码/文本交付物',
  })
}

export interface ArtifactsPluginDeps {
  db: DatabaseSync
  stateDir: string
  redact: (s: string) => string
}

export function createArtifactsPlugin(deps: ArtifactsPluginDeps): { plugin: SubsystemPlugin; store: ArtifactStore } {
  const store = new ArtifactStore(deps.db, deps.stateDir)

  const plugin: SubsystemPlugin = {
    id: 'code-artifacts',
    name: '代码沙箱与富交互交付物',
    description: '对话内轻量级 Python/JS Code Interpreter 沙箱，原地生成并预览/下载 Excel、CSV、PDF、PPT、统计图表与可交互 HTML 看板。',
    version: '1.0.0',
    category: 'office',
    source: 'builtin',
    routesPrefix: '/artifacts',

    handleRoute: async ctx => {
      if (!ctx.route.startsWith('/artifacts')) return false
      const { req, res, url, method, route, sendJson, parseJsonBody, decodeSegment, clampInt } = ctx

      if (route === '/artifacts' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || undefined
        const kind = (url.searchParams.get('kind') || undefined) as ArtifactKind | undefined
        const limit = clampInt(url.searchParams.get('limit'), 40, 1, 100)
        const items = store.list({ ...(sessionId ? { sessionId } : {}), ...(kind ? { kind } : {}), limit })
        sendJson(res, 200, { items, total: items.length })
        return true
      }

      if (route === '/artifacts/run' && method === 'POST') {
        const parsed = RunSandboxSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) {
          sendJson(res, 400, { error: 'invalid', message: parsed.error.issues[0]?.message || '沙箱执行参数无效' })
          return true
        }
        const result = await runCodeSandbox(parsed.data, store, { redact: deps.redact })
        sendJson(res, 200, result)
        return true
      }

      if (route === '/artifacts/generate' && method === 'POST') {
        const parsed = GenerateArtifactSchema.safeParse(await parseJsonBody(req))
        if (!parsed.success) {
          sendJson(res, 400, { error: 'invalid', message: parsed.error.issues[0]?.message || '交付物生成参数无效' })
          return true
        }
        const artifact = generateStructuredArtifact(store, parsed.data)
        sendJson(res, 200, { ok: true, artifact })
        return true
      }

      const rawMatch = /^\/artifacts\/([^/]+)\/(download|raw)$/.exec(route)
      if (rawMatch && method === 'GET') {
        const id = decodeSegment(rawMatch[1] ?? '')
        const mode = rawMatch[2]
        const loaded = id ? store.readBytes(id) : undefined
        if (!loaded) {
          sendJson(res, 404, { error: 'not_found', message: '找不到该交付物。' })
          return true
        }
        const safeAscii = loaded.record.filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
        const encoded = encodeURIComponent(loaded.record.filename)
        const isHtml = loaded.record.kind === 'html' || loaded.record.mimeType.includes('text/html')
        const isSvg = loaded.record.kind === 'svg' || loaded.record.kind === 'chart' || loaded.record.mimeType.includes('image/svg')
        const headers: Record<string, string> = {
          'content-type': loaded.record.mimeType,
          'content-length': String(loaded.bytes.byteLength),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        }
        if (mode === 'download') {
          headers['content-disposition'] = `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`
        } else {
          headers['content-disposition'] = `inline; filename="${safeAscii}"; filename*=UTF-8''${encoded}`
          if (isHtml) {
            headers['content-security-policy'] = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;"
          } else if (isSvg) {
            // SVG 严禁执行脚本（防止同源存储型 XSS），仅允许静态矢量样式渲染
            headers['content-security-policy'] = "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:;"
          } else {
            headers['content-security-policy'] = "default-src 'none'; sandbox;"
          }
        }
        res.writeHead(200, headers)
        res.end(loaded.bytes)
        return true
      }

      const idMatch = /^\/artifacts\/([^/]+)$/.exec(route)
      if (idMatch) {
        const id = decodeSegment(idMatch[1] ?? '')
        if (!id) { sendJson(res, 400, { error: 'invalid_path' }); return true }
        if (method === 'GET') {
          const item = store.get(id)
          if (!item) { sendJson(res, 404, { error: 'not_found', message: '找不到该交付物。' }); return true }
          sendJson(res, 200, { item })
          return true
        }
        if (method === 'DELETE') {
          const ok = store.delete(id)
          sendJson(res, ok ? 200 : 404, ok ? { ok: true, id } : { error: 'not_found', message: '找不到该交付物。' })
          return true
        }
      }
      return false
    },

    directorQueries: {
      artifacts_list: (args, ctx) => {
        const sid = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : ctx.sessionId
        const limit = typeof args.limit === 'number' ? args.limit : 20
        const items = store.list({ sessionId: sid, limit })
        return { items, total: items.length }
      },
    },

    directorActions: {
      code_interpreter_run: async (args, ctx) => {
        const language = args.language === 'python' ? 'python' : 'javascript'
        const code = typeof args.code === 'string' ? args.code : ''
        if (!code.trim()) throw new Error('code_interpreter_run 缺少 code 参数')
        const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined
        const result = await runCodeSandbox({
          sessionId: ctx.sessionId,
          language,
          code,
          timeoutMs,
        }, store, { redact: deps.redact })
        return {
          ...result,
          artifactLinks: result.artifacts.map(a => ({
            id: a.id,
            title: a.title,
            kind: a.kind,
            downloadUrl: `/api/artifacts/${a.id}/download`,
            previewUrl: `/api/artifacts/${a.id}/raw`,
          })),
        }
      },
      artifact_create: (args, ctx) => {
        const parsed = GenerateArtifactSchema.parse({
          ...args,
          sessionId: ctx.sessionId,
        })
        const artifact = generateStructuredArtifact(store, parsed)
        return {
          ok: true,
          artifact,
          downloadUrl: `/api/artifacts/${artifact.id}/download`,
          previewUrl: `/api/artifacts/${artifact.id}/raw`,
        }
      },
    },

    directorPromptSection: ctx => {
      if (!/(?:excel|xlsx|csv|pdf|ppt|图表|看板|html|分析|计算|统计|沙箱|python|脚本|可视化|报表|交付物|artifact)/i.test(ctx.userMessage ?? '')) {
        return undefined
      }
      return [
        '## 代码沙箱与富交互交付物（已启用）',
        '- `subsystem_action(code_interpreter_run, {"language":"python"|"javascript","code":"..."})`：在零密钥隔离沙箱中直接运行数据分析/计算代码；脚本可调用 `save_csv` / `save_chart` / `save_artifact` 直接产出可预览下载卡片。',
        '- `subsystem_action(artifact_create, {"kind":"xlsx"|"csv"|"pdf"|"pptx"|"chart"|"html"|"svg"|"markdown","title":"...","headers"?:[],"rows"?:[],"slides"?:[],"chart"?:{...},"html"?:...})`：原地生成 Excel/CSV/PDF/PPT/统计图表/交互 HTML 看板交付物卡片。',
        '- `platform_query(artifacts_list, {})`：查看当前会话已生成的交付物清单。',
      ].join('\n')
    },
  }

  return { plugin, store }
}
