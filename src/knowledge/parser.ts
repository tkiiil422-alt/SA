/**
 * 个人文档知识库多格式文本提取器（零额外外部依赖）：
 * - Markdown / TXT / CSV / JSON / 代码笔记：UTF-8 原文解析
 * - Word (`.docx`)：基于已装 `yauzl` 解析 `word/document.xml` 段落与表格
 * - Excel (`.xlsx`)：基于 `yauzl` 解析 `xl/sharedStrings.xml` 与各 `xl/worksheets/sheet*.xml` 单元格矩阵
 * - PDF (`.pdf`)：纯 Node 流解析器（支持明文流与 FlateDecode `zlib.inflateSync` 文本流、括号字符串与 UTF-16BE Hex 文本提取）
 */
import { extname } from 'node:path'
import { inflateSync } from 'node:zlib'
import yauzl from 'yauzl'

export interface ParsedDocumentOutput {
  text: string
  format: 'pdf' | 'docx' | 'xlsx' | 'csv' | 'markdown' | 'text'
  pageOrSheetCount: number
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
}

async function readZipEntries(buffer: Buffer, filter: (name: string) => boolean): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err ?? new Error('无法解压 Office 文档'))
      const out = new Map<string, Buffer>()
      let totalBytes = 0
      const MAX_TOTAL = 20 * 1024 * 1024
      zipfile.readEntry()
      zipfile.on('entry', entry => {
        if (/\/$/.test(entry.fileName) || !filter(entry.fileName)) {
          zipfile.readEntry()
          return
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) {
            zipfile.readEntry()
            return
          }
          const chunks: Buffer[] = []
          stream.on('data', (c: Buffer) => {
            totalBytes += c.length
            if (totalBytes <= MAX_TOTAL) chunks.push(c)
          })
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks))
            zipfile.readEntry()
          })
          stream.on('error', () => zipfile.readEntry())
        })
      })
      zipfile.on('end', () => resolve(out))
      zipfile.on('error', reject)
    })
  })
}

export async function extractDocxText(buffer: Buffer): Promise<ParsedDocumentOutput> {
  const entries = await readZipEntries(buffer, name =>
    name === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/i.test(name),
  )
  const docXml = entries.get('word/document.xml')?.toString('utf8') ?? ''
  if (!docXml) throw new Error('无效的 Word (.docx) 文档：缺少 word/document.xml')
  const extractXmlParagraphs = (xml: string): string[] =>
    xml.split(/<\/w:p>/i).map(block => {
      const normalized = block.replace(/<w:tab\s*\/>/gi, '\t').replace(/<w:br\s*\/>/gi, '\n')
      const texts: string[] = []
      const re = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>/gi
      let m: RegExpExecArray | null
      while ((m = re.exec(normalized)) !== null) {
        texts.push(decodeXmlEntities(m[1] ?? ''))
      }
      return texts.join('').trim()
    }).filter(Boolean)

  const extraXmls = [...entries.entries()]
    .filter(([name]) => name !== 'word/document.xml')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, buf]) => buf.toString('utf8'))
  const paragraphs = [
    ...extractXmlParagraphs(docXml),
    ...extraXmls.flatMap(extractXmlParagraphs),
  ]
  return {
    text: paragraphs.join('\n'),
    format: 'docx',
    pageOrSheetCount: 1,
  }
}

export async function extractXlsxText(buffer: Buffer): Promise<ParsedDocumentOutput> {
  const entries = await readZipEntries(buffer, name =>
    name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  )
  const sharedStrings: string[] = []
  const ssXml = entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? ''
  if (ssXml) {
    const siBlocks = ssXml.split(/<\/si>/i)
    for (const block of siBlocks) {
      if (!block.includes('<si')) continue
      const parts: string[] = []
      const re = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi
      let m: RegExpExecArray | null
      while ((m = re.exec(block)) !== null) parts.push(decodeXmlEntities(m[1] ?? ''))
      sharedStrings.push(parts.join(''))
    }
  }

  const sheetNames = [...entries.keys()]
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(/sheet(\d+)\.xml$/i.exec(a)?.[1] ?? 0)
      const nb = Number(/sheet(\d+)\.xml$/i.exec(b)?.[1] ?? 0)
      return na - nb
    })
  if (sheetNames.length === 0) throw new Error('无效的 Excel (.xlsx) 文档：缺少工作表数据')

  const sections: string[] = []
  for (let i = 0; i < sheetNames.length; i += 1) {
    const xml = entries.get(sheetNames[i]!)?.toString('utf8') ?? ''
    const rows: string[] = []
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi
    let rm: RegExpExecArray | null
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells: string[] = []
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi
      let cm: RegExpExecArray | null
      while ((cm = cellRe.exec(rm[1] ?? '')) !== null) {
        const attrs = cm[1] ?? ''
        const inner = cm[2] ?? ''
        const typeMatch = /\bt="([^"]+)"/.exec(attrs)
        const cellType = typeMatch?.[1] ?? ''
        if (cellType === 'inlineStr') {
          const tParts: string[] = []
          const tre = /<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi
          let tm: RegExpExecArray | null
          while ((tm = tre.exec(inner)) !== null) tParts.push(decodeXmlEntities(tm[1] ?? ''))
          cells.push(tParts.join('').trim())
        } else {
          const vm = /<v>([\s\S]*?)<\/v>/i.exec(inner)
          const rawVal = vm?.[1]?.trim() ?? ''
          if (cellType === 's') {
            const idx = Number(rawVal)
            cells.push(Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : rawVal)
          } else {
            cells.push(decodeXmlEntities(rawVal))
          }
        }
      }
      if (cells.some(c => c.length > 0)) rows.push(cells.join('\t'))
    }
    sections.push(`# Sheet ${i + 1}\n${rows.join('\n')}`)
  }

  return {
    text: sections.join('\n\n'),
    format: 'xlsx',
    pageOrSheetCount: sheetNames.length,
  }
}

function decodePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
}

function decodePdfHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '')
  if (clean.length % 2 !== 0) return ''
  const bytes = Buffer.from(clean, 'hex')
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!)
    }
    return out
  }
  // 支持无 BOM 的 2 字节大端 UTF-16BE CIDFont CJK 字符串（如 UniGB-UCS2-H）
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    let highZerosOrCjk = 0
    const units = bytes.length / 2
    for (let i = 0; i < bytes.length; i += 2) {
      const code = (bytes[i]! << 8) | bytes[i + 1]!
      if (code === 0x20 || (code >= 0x20 && code <= 0x7e) || (code >= 0x3000 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef)) {
        highZerosOrCjk += 1
      }
    }
    if (highZerosOrCjk / units >= 0.7 && bytes.some((b, idx) => idx % 2 === 0 && (b === 0 || (b >= 0x30 && b <= 0x9f)))) {
      let out = ''
      for (let i = 0; i < bytes.length; i += 2) {
        out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!)
      }
      return out
    }
  }
  return bytes.toString('utf8')
}

function extractTextFromPdfStream(streamText: string): string[] {
  const lines: string[] = []
  const btRe = /BT([\s\S]*?)ET/g
  let bm: RegExpExecArray | null
  while ((bm = btRe.exec(streamText)) !== null) {
    const block = bm[1] ?? ''
    const tokens: string[] = []
    const litRe = /\(((?:\\.|[^\\)])*)\)\s*Tj/g
    let lm: RegExpExecArray | null
    while ((lm = litRe.exec(block)) !== null) {
      tokens.push(decodePdfLiteral(lm[1] ?? ''))
    }
    const hexRe = /<([0-9A-Fa-f\s]{4,})>\s*Tj/g
    let hm: RegExpExecArray | null
    while ((hm = hexRe.exec(block)) !== null) {
      tokens.push(decodePdfHex(hm[1] ?? ''))
    }
    const arrRe = /\[([\s\S]*?)\]\s*TJ/g
    let am: RegExpExecArray | null
    while ((am = arrRe.exec(block)) !== null) {
      const inner = am[1] ?? ''
      const subParts: string[] = []
      const itemRe = /\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]{4,})>/g
      let im: RegExpExecArray | null
      while ((im = itemRe.exec(inner)) !== null) {
        if (im[1] !== undefined) subParts.push(decodePdfLiteral(im[1]))
        else if (im[2] !== undefined) subParts.push(decodePdfHex(im[2]))
      }
      if (subParts.length > 0) tokens.push(subParts.join(''))
    }
    if (tokens.length > 0) lines.push(tokens.join('\n'))
  }
  return lines
}

export function extractPdfText(buffer: Buffer): ParsedDocumentOutput {
  const raw = buffer.toString('latin1')
  if (!raw.startsWith('%PDF-')) {
    throw new Error('无效的 PDF 文档头')
  }
  const collected: string[] = []
  let streamCount = 0
  const streamStartRe = /(?:^|[\r\n\s>])stream\r?\n/g
  let sm: RegExpExecArray | null
  while ((sm = streamStartRe.exec(raw)) !== null) {
    const streamIdx = sm.index
    const dataStart = sm.index + sm[0].length
    const endIdx = raw.indexOf('endstream', dataStart)
    if (endIdx === -1) break
    const dictSlice = raw.slice(Math.max(0, streamIdx - 300), streamIdx + 1)
    const sliceBuf = buffer.subarray(dataStart, endIdx)
    let decodedText = ''
    if (/\/FlateDecode/i.test(dictSlice)) {
      try {
        decodedText = inflateSync(sliceBuf).toString('latin1')
      } catch {
        decodedText = ''
      }
    } else {
      decodedText = sliceBuf.toString('latin1')
    }
    if (decodedText.includes('BT')) {
      streamCount += 1
      collected.push(...extractTextFromPdfStream(decodedText))
    }
    streamStartRe.lastIndex = endIdx + 9
  }
  const text = collected.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return {
    text,
    format: 'pdf',
    pageOrSheetCount: Math.max(1, streamCount),
  }
}

export async function parsePersonalDocument(filename: string, content: Buffer | string): Promise<ParsedDocumentOutput> {
  const ext = extname(filename).toLowerCase()
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  if (ext === '.docx') return extractDocxText(buf)
  if (ext === '.xlsx') return extractXlsxText(buf)
  if (ext === '.pdf') return extractPdfText(buf)
  const text = buf.toString('utf8').replace(/^\uFEFF/, '')
  const format = ext === '.csv' ? 'csv' : ext === '.md' || ext === '.markdown' ? 'markdown' : 'text'
  return { text, format, pageOrSheetCount: 1 }
}
