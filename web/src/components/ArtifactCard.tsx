/**
 * 对话内富交互交付物卡片与 Code Interpreter 沙箱面板：
 * - 原地预览 HTML 交互看板（sandboxed iframe）、SVG/PNG 统计图与视觉图、CSV 表格预览、代码/Markdown 大纲
 * - 支持一键下载 Excel(.xlsx) / PDF / PPTX / CSV / HTML / SVG 交付物与删除
 * - 提供轻量级 Python / JavaScript Code Interpreter 沙箱弹窗，零密钥环境变量隔离执行并自动采集产物
 */
import { useEffect, useMemo, useState } from 'react'
import { API, del, get, post } from '../api'
import { Sheet, bytes, confirmAction, toast, useAction } from '../ui'
import '../styles/boost-features.css'

export interface ChatArtifactRecord {
  id: string
  sessionId?: string | null
  title: string
  kind: 'html' | 'chart' | 'csv' | 'xlsx' | 'pdf' | 'pptx' | 'svg' | 'image' | 'markdown' | 'code' | 'json' | 'file'
  filename: string
  mimeType: string
  byteSize?: number
  sizeBytes?: number
  summary?: string | null
  previewText?: string | null
  previewData?: Record<string, unknown> | null
  metadata?: Record<string, unknown>
  createdAt: string
}

const DEFAULT_JS_SNIPPET = `// 沙箱支持 ESM 与内置助手 saveCsv / saveFile（自动输出到 $ARTIFACT_OUT_DIR）
saveCsv("summary.csv", ["指标", "数值"], [
  ["完成率", "98.6%"],
  ["吞吐量", "1420/s"],
]);
console.log("已生成 summary.csv 交付物");`

const DEFAULT_PY_SNIPPET = `import os, csv
out_dir = os.environ["ARTIFACT_OUT_DIR"]
with open(os.path.join(out_dir, "summary.csv"), "w", encoding="utf-8", newline="") as f:
    w = csv.writer(f)
    w.writerow(["指标", "数值"])
    w.writerow(["完成率", "98.6%"])
    w.writerow(["吞吐量", "1420/s"])
print("已生成 summary.csv 交付物")`

const KIND_BADGE: Record<ChatArtifactRecord['kind'], string> = {
  html: '交互看板 HTML',
  chart: '统计图表 SVG',
  csv: 'CSV 表格',
  xlsx: 'Excel 工作簿',
  pdf: 'PDF 文档',
  pptx: 'PPT 演示文稿',
  svg: '矢量图解 SVG',
  image: '图像',
  markdown: 'Markdown',
  code: '代码片段',
  json: 'JSON 数据',
  file: '文件交付物',
}

function parseCsvRows(text: string): string[][] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim().length > 0).slice(0, 40)
  return lines.map(line => {
    const out: string[] = []
    let cur = ''
    let inQuotes = false
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i += 1 }
        else inQuotes = !inQuotes
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim())
        cur = ''
      } else {
        cur += ch
      }
    }
    out.push(cur.trim())
    return out
  })
}

export function ArtifactCard({
  artifact,
  onDeleted,
}: {
  artifact: ChatArtifactRecord
  onDeleted?: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(artifact.kind === 'html' || artifact.kind === 'chart' || artifact.kind === 'svg' || artifact.kind === 'image')
  const [showSource, setShowSource] = useState(false)
  const initialPreview = artifact.previewText
    || (typeof artifact.previewData?.text === 'string' ? artifact.previewData.text : '')
    || artifact.summary
    || ''
  const [rawText, setRawText] = useState<string>(initialPreview)
  const { busy, run } = useAction()
  const displayBytes = artifact.byteSize ?? artifact.sizeBytes ?? 0

  const rawUrl = API(`api/artifacts/${encodeURIComponent(artifact.id)}/raw`)
  const downloadUrl = API(`api/artifacts/${encodeURIComponent(artifact.id)}/download`)

  useEffect(() => {
    if (!expanded) return
    if (artifact.kind === 'csv' || artifact.kind === 'markdown' || artifact.kind === 'code' || artifact.kind === 'json' || showSource) {
      if (rawText) return
      fetch(rawUrl, { credentials: 'same-origin' })
        .then(r => (r.ok ? r.text() : ''))
        .then(t => { if (t) setRawText(t.slice(0, 30_000)) })
        .catch(() => { /* ignore */ })
    }
  }, [expanded, showSource, artifact.kind, rawUrl, rawText])

  const csvRows = useMemo(() => (artifact.kind === 'csv' && rawText ? parseCsvRows(rawText) : []), [artifact.kind, rawText])

  const remove = async () => {
    if (!(await confirmAction(`确认删除交付物「${artifact.title}」吗？`, { title: '删除交付物', danger: true, okLabel: '删除' }))) return
    run(async () => {
      await del(`api/artifacts/${encodeURIComponent(artifact.id)}`)
      onDeleted?.(artifact.id)
    }, '已删除交付物')
  }

  return (
    <article className="art-card" aria-label={`交付物 ${artifact.title}`}>
      <div className="art-card__head">
        <div className="art-card__meta">
          <span className="boost-badge" data-tone="ok">{KIND_BADGE[artifact.kind] || artifact.kind}</span>
          <b>{artifact.title}</b>
          <span className="meta mono">{artifact.filename} · {bytes(displayBytes)}</span>
        </div>
        <div className="actions" style={{ margin: 0 }}>
          <button type="button" className="ghost small" onClick={() => setExpanded(v => !v)}>
            {expanded ? '收起预览' : '原地预览'}
          </button>
          {artifact.kind === 'html' && expanded && (
            <button type="button" className="ghost small" onClick={() => setShowSource(v => !v)}>
              {showSource ? '渲染视图' : '查看源码'}
            </button>
          )}
          <a className="btn small primary" href={downloadUrl} download={artifact.filename}>下载</a>
          {onDeleted && (
            <button type="button" className="ghost small danger" disabled={busy} onClick={() => void remove()}>删除</button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="art-card__body">
          {artifact.kind === 'html' && !showSource && (
            <iframe
              className="art-iframe"
              title={artifact.title}
              sandbox="allow-scripts"
              src={rawUrl}
            />
          )}
          {(artifact.kind === 'chart' || artifact.kind === 'svg' || artifact.kind === 'image') && (
            <img className="art-img" src={rawUrl} alt={artifact.title} />
          )}
          {artifact.kind === 'csv' && csvRows.length > 0 && (
            <div className="art-table-wrap">
              <table className="art-table">
                <thead>
                  <tr>{csvRows[0]!.map((cell, i) => <th key={i}>{cell}</th>)}</tr>
                </thead>
                <tbody>
                  {csvRows.slice(1).map((row, ri) => (
                    <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{cell}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(artifact.kind === 'xlsx' || artifact.kind === 'pdf' || artifact.kind === 'pptx' || artifact.kind === 'file') && (
            <div className="meta">
              {Array.isArray((artifact.previewData as { slides?: Array<{ title?: string; bullets?: string[] }> } | null)?.slides) ? (
                <div className="boost-list">
                  {((artifact.previewData as { slides: Array<{ title?: string; bullets?: string[] }> }).slides).map((sl, i) => (
                    <div key={i} className="boost-row">
                      <div>
                        <b>幻灯片 #{i + 1}：{sl.title || '未命名'}</b>
                        {Array.isArray(sl.bullets) && sl.bullets.length > 0 && (
                          <div className="meta">{sl.bullets.join(' · ')}</div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : Array.isArray((artifact.previewData as { rows?: unknown[][] } | null)?.rows) ? (
                <div className="art-table-wrap">
                  <table className="art-table">
                    {Array.isArray((artifact.previewData as { headers?: unknown[] }).headers) && (
                      <thead>
                        <tr>{((artifact.previewData as { headers: unknown[] }).headers).map((h, i) => <th key={i}>{String(h ?? '')}</th>)}</tr>
                      </thead>
                    )}
                    <tbody>
                      {((artifact.previewData as { rows: unknown[][] }).rows).slice(0, 20).map((row, ri) => (
                        <tr key={ri}>{(Array.isArray(row) ? row : [row]).map((c, ci) => <td key={ci}>{String(c ?? '')}</td>)}</tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (artifact.previewText || artifact.summary) ? (
                <pre className="art-code">{artifact.previewText || artifact.summary}</pre>
              ) : (
                <p style={{ margin: 0 }}>已生成标准 {KIND_BADGE[artifact.kind]} 文件，请点击右上角「下载」打开查看。</p>
              )}
            </div>
          )}
          {(showSource || artifact.kind === 'code' || artifact.kind === 'markdown' || artifact.kind === 'json' || (artifact.kind === 'csv' && csvRows.length === 0)) && (
            <pre className="art-code mono">{rawText || artifact.previewText || '加载预览内容中…'}</pre>
          )}
        </div>
      )}
    </article>
  )
}

export function CodeSandboxSheet({
  sessionId,
  onClose,
  onCreated,
}: {
  sessionId?: string
  onClose: () => void
  onCreated?: (artifacts: ChatArtifactRecord[]) => void
}) {
  const [language, setLanguage] = useState<'javascript' | 'python'>('javascript')
  const [code, setCode] = useState(DEFAULT_JS_SNIPPET)
  const [result, setResult] = useState<{ ok: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number; artifacts: ChatArtifactRecord[] } | null>(null)
  const { busy, run } = useAction()

  const handleLanguageChange = (next: 'javascript' | 'python') => {
    setLanguage(next)
    if (next === 'python' && code.trim() === DEFAULT_JS_SNIPPET.trim()) {
      setCode(DEFAULT_PY_SNIPPET)
    } else if (next === 'javascript' && code.trim() === DEFAULT_PY_SNIPPET.trim()) {
      setCode(DEFAULT_JS_SNIPPET)
    }
  }

  const execute = () => {
    if (!code.trim()) { toast('请输入待执行脚本代码', true); return }
    run(async () => {
      const res = await post<{ ok: boolean; exitCode: number; stdout: string; stderr: string; durationMs: number; artifacts: ChatArtifactRecord[] }>('api/artifacts/run', {
        language,
        code,
        ...(sessionId ? { sessionId } : {}),
        timeoutMs: 25_000,
      })
      setResult(res)
      if (res.artifacts?.length) {
        onCreated?.(res.artifacts)
        toast(`执行完成，已产出 ${res.artifacts.length} 个交付物`)
      } else {
        toast(res.ok ? '沙箱脚本执行成功' : `脚本退出码 ${res.exitCode}`, !res.ok)
      }
    })
  }

  return (
    <Sheet title="Code Interpreter 轻量沙箱" onClose={onClose} wide>
      <p className="meta" style={{ marginTop: 0 }}>
        脚本运行在独立临时目录且完全隔离宿主机 API 密钥环境变量；写入 <code>$ARTIFACT_OUT_DIR</code> 的图表、CSV、HTML 或文档会自动转为可预览交付物卡片。
      </p>
      <div className="actions" style={{ marginBottom: 8 }}>
        <select value={language} onChange={e => handleLanguageChange(e.target.value as 'javascript' | 'python')} aria-label="脚本语言">
          <option value="javascript">JavaScript (Node.js)</option>
          <option value="python">Python 3</option>
        </select>
        <button type="button" className="primary" disabled={busy} onClick={execute}>
          {busy ? '沙箱执行中…' : '▶ 运行脚本'}
        </button>
      </div>
      <textarea
        className="big mono"
        rows={9}
        aria-label="沙箱代码"
        value={code}
        onChange={e => setCode(e.target.value)}
      />
      {result && (
        <div className="card" style={{ marginTop: 10 }}>
          <div className="boost-card__head">
            <b>执行结果</b>
            <span className="boost-badge" data-tone={result.ok ? 'ok' : 'bad'}>
              退出码 {result.exitCode} · {result.durationMs}ms
            </span>
          </div>
          {result.stdout && <pre className="boost-pre mono">{result.stdout}</pre>}
          {result.stderr && <pre className="boost-pre mono" style={{ color: '#dc2626' }}>{result.stderr}</pre>}
          {result.artifacts?.length > 0 && (
            <div className="art-strip">
              {result.artifacts.map(a => <ArtifactCard key={a.id} artifact={a} />)}
            </div>
          )}
        </div>
      )}
    </Sheet>
  )
}

export function SessionArtifactsPanel({
  sessionId,
  refreshNonce,
}: {
  sessionId: string
  refreshNonce: number
}) {
  const [items, setItems] = useState<ChatArtifactRecord[]>([])

  useEffect(() => {
    if (!sessionId) { setItems([]); return }
    let alive = true
    get<{ items?: ChatArtifactRecord[] }>(`api/artifacts?sessionId=${encodeURIComponent(sessionId)}&limit=12`)
      .then(res => { if (alive && Array.isArray(res?.items)) setItems(res.items) })
      .catch(() => { /* 静默降级，不打断主对话流 */ })
    return () => { alive = false }
  }, [sessionId, refreshNonce])

  if (items.length === 0) return null
  return (
    <section className="art-strip" aria-label="本会话生成的交互交付物">
      {items.map(art => (
        <ArtifactCard
          key={art.id}
          artifact={art}
          onDeleted={id => setItems(list => list.filter(x => x.id !== id))}
        />
      ))}
    </section>
  )
}
