/**
 * 零外部依赖交付物生成器：
 * - 原生标准 ZIP 封装（CRC32 + Deflate）
 * - CSV（UTF-8 BOM + RFC 4180）
 * - Excel `.xlsx`（标准 OOXML 多工作表、样式表、数值/字符串自动识别）
 * - PowerPoint `.pptx`（标准 PresentationML 可编辑幻灯片）
 * - PDF 1.4 文档生成器（含多页支持与结构化排版）
 * - 矢量 SVG 统计图表生成器（bar / line / pie / area）
 */
import { deflateRawSync } from 'node:zlib'

// ---- CRC32 与标准 ZIP 打包器 ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export function buildZipArchive(entries: ReadonlyArray<{ name: string; content: Buffer | string }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/^\/+/, ''), 'utf8')
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8')
    const compressed = deflateRawSync(data)
    const crc = crc32(data)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0) // Local file header signature
    localHeader.writeUInt16LE(20, 4)         // Version needed
    localHeader.writeUInt16LE(0x0800, 6)     // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8)          // Deflate compression
    localHeader.writeUInt16LE(0, 10)         // Mod time
    localHeader.writeUInt16LE(0x5821, 12)    // Mod date
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(compressed.length, 18)
    localHeader.writeUInt32LE(data.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0) // Central file header signature
    centralHeader.writeUInt16LE(20, 4)         // Version made by
    centralHeader.writeUInt16LE(20, 6)         // Version needed
    centralHeader.writeUInt16LE(0x0800, 8)     // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10)         // Deflate
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0x5821, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(data.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + compressed.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralDir, eocd])
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function colLetters(colIndexZero: number): string {
  let n = colIndexZero + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

// ---- 1. CSV 生成器 ----

export function generateCsvBuffer(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<unknown>>): Buffer {
  const esc = (v: unknown): string => {
    const s = v === null || v === undefined ? '' : String(v)
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const lines: string[] = []
  if (headers.length > 0) lines.push(headers.map(esc).join(','))
  for (const row of rows) lines.push(row.map(esc).join(','))
  // UTF-8 BOM 确保中文在 Excel 中零乱码打开
  return Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8')
}

// ---- 2. Excel (.xlsx) OOXML 生成器 ----

export interface XlsxSheetInput {
  name: string
  headers: readonly string[]
  rows: ReadonlyArray<ReadonlyArray<unknown>>
}

export function generateXlsxBuffer(sheets: readonly XlsxSheetInput[]): Buffer {
  const usedNames = new Set<string>()
  const cleanSheets = (sheets.length > 0 ? sheets : [{ name: 'Sheet1', headers: [], rows: [] }]).map((s, idx) => {
    let base = (s.name || `Sheet${idx + 1}`).replace(/[\\/?*\[\]:]/g, '_').slice(0, 28) || `Sheet${idx + 1}`
    let candidate = base
    let n = 2
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base.slice(0, 27)}_${n}`
      n += 1
    }
    usedNames.add(candidate.toLowerCase())
    return { ...s, name: candidate }
  })

  const entries: Array<{ name: string; content: string }> = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${cleanSheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${cleanSheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${cleanSheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${cleanSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
  </cellXfs>
</styleSheet>`,
    },
  ]

  cleanSheets.forEach((sheet, idx) => {
    const allRows: Array<{ cells: readonly unknown[]; isHeader: boolean }> = []
    if (sheet.headers.length > 0) allRows.push({ cells: sheet.headers, isHeader: true })
    for (const r of sheet.rows) allRows.push({ cells: r, isHeader: false })
    const rowsXml = allRows.map((row, rIdx) => {
      const rowNum = rIdx + 1
      const cellsXml = row.cells.map((val, cIdx) => {
        const ref = `${colLetters(cIdx)}${rowNum}`
        const styleAttr = row.isHeader ? ' s="1"' : ''
        if (!row.isHeader && typeof val === 'number' && Number.isFinite(val)) {
          return `<c r="${ref}"${styleAttr}><v>${val}</v></c>`
        }
        const text = val === null || val === undefined ? '' : String(val)
        const spaceAttr = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t${spaceAttr}>${escapeXml(text)}</t></is></c>`
      }).join('')
      return `<row r="${rowNum}">${cellsXml}</row>`
    }).join('\n    ')
    entries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    ${rowsXml}
  </sheetData>
</worksheet>`,
    })
  })

  return buildZipArchive(entries)
}

// ---- 3. PowerPoint (.pptx) OOXML 生成器 ----

export interface PptxSlideInput {
  title: string
  subtitle?: string
  bullets: readonly string[]
}

export function generatePptxBuffer(deckTitle: string, slides: readonly PptxSlideInput[]): Buffer {
  const safeSlides = slides.length > 0
    ? slides
    : [{ title: deckTitle || '演示文稿', bullets: ['由 Ghosyn 智能体生成'] }]

  const entries: Array<{ name: string; content: string }> = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  ${safeSlides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('\n  ')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/presentation.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>
    ${safeSlides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('\n    ')}
  </p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${safeSlides.map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('\n  ')}
</Relationships>`,
    },
    {
      name: 'ppt/slideMasters/slideMaster1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
    },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/slideLayouts/slideLayout1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`,
    },
    {
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    },
  ]

  safeSlides.forEach((slide, idx) => {
    const bulletParagraphs = (slide.bullets.length > 0 ? slide.bullets : [''])
      .map(b => `<a:p><a:r><a:rPr lang="zh-CN" sz="1800"/><a:t>• ${escapeXml(b)}</a:t></a:r></a:p>`)
      .join('')
    entries.push({
      name: `ppt/slides/slide${idx + 1}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t>${escapeXml(slide.title)}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1524000"/><a:ext cx="10820400" cy="4572000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${slide.subtitle ? `<a:p><a:r><a:rPr lang="zh-CN" sz="2000" i="1"/><a:t>${escapeXml(slide.subtitle)}</a:t></a:r></a:p>` : ''}${bulletParagraphs}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    })
    entries.push({
      name: `ppt/slides/_rels/slide${idx + 1}.xml.rels`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    })
  })

  return buildZipArchive(entries)
}

// ---- 4. 标准 PDF 1.4 生成器 ----

function pdfEscapeText(text: string): { font: '/F1' | '/F2'; encoded: string } {
  // 纯 ASCII 使用 Helvetica (/F1) 字面量；含中文/非 ASCII 使用 Type0 CIDFont UniGB-UCS2-H (/F2) 纯 UTF-16BE Hex（无 BOM，符合 PDF CIDFont 规范）
  if (/^[\x20-\x7e]*$/.test(text)) {
    return {
      font: '/F1',
      encoded: '(' + text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)') + ')',
    }
  }
  const bytes: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    bytes.push((code >> 8) & 0xff, code & 0xff)
  }
  return {
    font: '/F2',
    encoded: '<' + Buffer.from(bytes).toString('hex').toUpperCase() + '>',
  }
}

export function generatePdfBuffer(doc: { title: string; sections: ReadonlyArray<{ heading?: string; lines: readonly string[] }> }): Buffer {
  const allLines: Array<{ text: string; size: number }> = []
  allLines.push({ text: doc.title || 'Ghosyn Report', size: 18 })
  allLines.push({ text: `Generated: ${new Date().toISOString()}`, size: 10 })
  allLines.push({ text: '', size: 10 })
  for (const sec of doc.sections) {
    if (sec.heading) allLines.push({ text: sec.heading, size: 14 })
    for (const line of sec.lines) {
      // 自动按每行 72 字符软折行
      const raw = String(line || '')
      if (raw.length <= 72) {
        allLines.push({ text: raw, size: 11 })
      } else {
        for (let i = 0; i < raw.length; i += 72) {
          allLines.push({ text: raw.slice(i, i + 72), size: 11 })
        }
      }
    }
    allLines.push({ text: '', size: 10 })
  }

  const linesPerPage = 38
  const pages: Array<Array<{ text: string; size: number }>> = []
  for (let i = 0; i < allLines.length; i += linesPerPage) {
    pages.push(allLines.slice(i, i + linesPerPage))
  }
  if (pages.length === 0) pages.push([{ text: doc.title || 'Report', size: 16 }])

  const objects: string[] = []
  const addObj = (body: string): number => {
    objects.push(body)
    return objects.length
  }

  const catalogId = addObj('') // 1
  const pagesId = addObj('')   // 2
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>') // 3
  const cjkCidFontId = addObj('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /DW 1000 >>') // 4
  const cjkFontId = addObj(`<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [${cjkCidFontId} 0 R] >>`) // 5
  const pageIds: number[] = []

  for (const pageLines of pages) {
    const ops: string[] = ['BT']
    let y = 780
    for (const item of pageLines) {
      if (item.text) {
        const rendered = pdfEscapeText(item.text)
        ops.push(`${rendered.font} ${item.size} Tf`)
        ops.push(`1 0 0 1 54 ${y} Tm`)
        ops.push(`${rendered.encoded} Tj`)
      }
      y -= item.size + 7
    }
    ops.push('ET')
    const stream = ops.join('\n')
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`)
    const pageId = addObj(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${cjkFontId} 0 R >> >> /Contents ${contentId} 0 R >>`)
    pageIds.push(pageId)
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`
  objects[pagesId - 1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`

  const chunks: string[] = ['%PDF-1.4\n']
  const offsets: number[] = [0]
  let bytePos = Buffer.byteLength(chunks[0]!, 'latin1')
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(bytePos)
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
    chunks.push(entry)
    bytePos += Buffer.byteLength(entry, 'latin1')
  }
  const xrefOffset = bytePos
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n']
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`)
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(chunks.join('') + xrefLines.join('') + trailer, 'latin1')
}

// ---- 5. 矢量 SVG 统计图表生成器 ----

export interface ChartSpec {
  chartType: 'bar' | 'line' | 'pie' | 'area'
  title: string
  labels: string[]
  series: Array<{ name: string; values: number[]; color?: string }>
}

const CHART_PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4']

export function generateChartSvg(spec: ChartSpec): string {
  const w = 720
  const h = 400
  const padL = 62
  const padR = 28
  const padT = 56
  const padB = 64
  const plotW = w - padL - padR
  const plotH = h - padT - padB
  const labels = spec.labels.length > 0 ? spec.labels : ['A', 'B', 'C']
  const series = spec.series.length > 0 ? spec.series : [{ name: '数据', values: labels.map(() => 0) }]

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" style="background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif">`,
    `<text x="${padL}" y="32" fill="#f8fafc" font-size="16" font-weight="700">${escapeXml(spec.title || '统计图表')}</text>`,
  ]

  if (spec.chartType === 'pie') {
    const vals = series[0]!.values.map(v => Math.max(0, Number(v) || 0))
    const total = vals.reduce((a, b) => a + b, 0) || 1
    const cx = 240
    const cy = 215
    const r = 128
    let angle = -Math.PI / 2
    vals.forEach((v, idx) => {
      const slice = (v / total) * Math.PI * 2
      const x1 = cx + r * Math.cos(angle)
      const y1 = cy + r * Math.sin(angle)
      angle += slice
      const x2 = cx + r * Math.cos(angle)
      const y2 = cy + r * Math.sin(angle)
      const large = slice > Math.PI ? 1 : 0
      const color = CHART_PALETTE[idx % CHART_PALETTE.length]!
      parts.push(`<path d="M${cx},${cy} L${x1.toFixed(1)},${y1.toFixed(1)} A${r},${r} 0 ${large},1 ${x2.toFixed(1)},${y2.toFixed(1)} Z" fill="${color}" stroke="#0f172a" stroke-width="2"/>`)
      const ly = 96 + idx * 26
      const pct = ((v / total) * 100).toFixed(1)
      parts.push(`<rect x="420" y="${ly - 11}" width="12" height="12" rx="3" fill="${color}"/>`)
      parts.push(`<text x="440" y="${ly}" fill="#e2e8f0" font-size="12.5">${escapeXml(labels[idx] ?? `#${idx + 1}`)}: ${v} (${pct}%)</text>`)
    })
  } else {
    const allVals = series.flatMap(s => s.values.map(v => Number(v) || 0))
    const maxVal = Math.max(1, ...allVals)
    // 水平参考网格线
    for (let g = 0; g <= 4; g += 1) {
      const y = padT + (plotH * g) / 4
      const v = ((maxVal * (4 - g)) / 4).toFixed(maxVal >= 10 ? 0 : 1)
      parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>`)
      parts.push(`<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#94a3b8" font-size="11" text-anchor="end">${v}</text>`)
    }

    const groupW = plotW / labels.length
    if (spec.chartType === 'bar') {
      const barW = Math.max(8, Math.min(36, (groupW * 0.72) / series.length))
      series.forEach((s, sIdx) => {
        const color = s.color || CHART_PALETTE[sIdx % CHART_PALETTE.length]!
        labels.forEach((_, i) => {
          const val = Math.max(0, Number(s.values[i]) || 0)
          const bh = (val / maxVal) * plotH
          const x = padL + i * groupW + (groupW - barW * series.length) / 2 + sIdx * barW
          const y = padT + plotH - bh
          parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(barW - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${color}"/>`)
        })
      })
    } else {
      series.forEach((s, sIdx) => {
        const color = s.color || CHART_PALETTE[sIdx % CHART_PALETTE.length]!
        const pts = labels.map((_, i) => {
          const val = Math.max(0, Number(s.values[i]) || 0)
          const x = padL + i * groupW + groupW / 2
          const y = padT + plotH - (val / maxVal) * plotH
          return { x, y }
        })
        if (spec.chartType === 'area' && pts.length > 0) {
          const areaPath = `M${pts[0]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} ` + pts.map(p => `L${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') + ` L${pts[pts.length - 1]!.x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`
          parts.push(`<path d="${areaPath}" fill="${color}" fill-opacity="0.22"/>`)
        }
        parts.push(`<polyline fill="none" stroke="${color}" stroke-width="2.5" points="${pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}"/>`)
        for (const p of pts) {
          parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="${color}"/>`)
        }
      })
    }

    labels.forEach((lbl, i) => {
      const x = padL + i * groupW + groupW / 2
      parts.push(`<text x="${x.toFixed(1)}" y="${h - 34}" fill="#cbd5e1" font-size="11.5" text-anchor="middle">${escapeXml(lbl.slice(0, 12))}</text>`)
    })

    // 图例
    let lx = padL
    series.forEach((s, sIdx) => {
      const color = s.color || CHART_PALETTE[sIdx % CHART_PALETTE.length]!
      parts.push(`<rect x="${lx}" y="${h - 18}" width="10" height="10" rx="2" fill="${color}"/>`)
      parts.push(`<text x="${lx + 15}" y="${h - 9}" fill="#cbd5e1" font-size="11.5">${escapeXml(s.name)}</text>`)
      lx += 110
    })
  }

  parts.push('</svg>')
  return parts.join('\n')
}
