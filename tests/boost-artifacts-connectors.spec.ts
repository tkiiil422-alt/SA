import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Vault } from '../src/admin/vault.ts'
import {
  generateChartSvg,
  generateCsvBuffer,
  generatePdfBuffer,
  generatePptxBuffer,
  generateXlsxBuffer,
} from '../src/artifacts/generators.ts'
import { createArtifactsPlugin, generateStructuredArtifact } from '../src/artifacts/plugin.ts'
import { runCodeSandbox } from '../src/artifacts/sandbox.ts'
import { ArtifactStore } from '../src/artifacts/store.ts'
import { createConnectorsPlugin } from '../src/connectors/plugin.ts'
import { ConnectorService } from '../src/connectors/store.ts'
import { extractPdfText, extractXlsxText } from '../src/knowledge/parser.ts'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('Boost Wave 2 — Code Interpreter 沙箱、富交互交付物与一键 OAuth SaaS 连接器中心', () => {
  it('5A. 原生零依赖生成合法 CSV / XLSX / PPTX / PDF / SVG Chart 交付物并可被标准解析器还原', async () => {
    const csv = generateCsvBuffer(['部门', '营收'], [['研发部', 1200], ['产品部,核心', 980]])
    expect(csv.toString('utf8')).toContain('\uFEFF部门,营收')
    expect(csv.toString('utf8')).toContain('"产品部,核心",980')

    const xlsx = generateXlsxBuffer([{ name: '季度汇总', headers: ['季度', '收入'], rows: [['Q1', 350], ['Q2', 490]] }])
    // 验证 PK ZIP 魔数并能被真正的 yauzl Excel 解析器还原内容
    expect(xlsx.subarray(0, 2).toString('ascii')).toBe('PK')
    const parsedXlsx = await extractXlsxText(xlsx)
    expect(parsedXlsx.text).toContain('季度\t收入')
    expect(parsedXlsx.text).toContain('Q2\t490')

    const pptx = generatePptxBuffer('Q3 汇报', [
      { title: '核心进展', subtitle: 'Ghosyn 平台', bullets: ['交付 11 项能力', '全链路通过测试'] },
    ])
    expect(pptx.subarray(0, 2).toString('ascii')).toBe('PK')
    expect(pptx.byteLength).toBeGreaterThan(500)

    const pdf = generatePdfBuffer({
      title: 'Weekly Status Report',
      sections: [{ heading: 'Highlights', lines: ['All 11 boost capabilities shipped.', 'Zero secret leakage verified.'] }],
    })
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    const parsedPdf = extractPdfText(pdf)
    expect(parsedPdf.text).toContain('Weekly Status Report')
    expect(parsedPdf.text).toContain('All 11 boost capabilities shipped.')

    const barSvg = generateChartSvg({
      chartType: 'bar',
      title: '月度工单量',
      labels: ['1月', '2月', '3月'],
      series: [{ name: '已完成', values: [12, 24, 38] }],
    })
    expect(barSvg).toContain('<svg')
    expect(barSvg).toContain('月度工单量')
  })

  it('5B. Code Interpreter 轻量沙箱彻底隔离宿主机密钥环境变量并自动收集生成的 CSV/Chart/HTML 交付物', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-sandbox-test-'))
    temps.push(dir)
    const db = new DatabaseSync(':memory:')
    const store = new ArtifactStore(db, dir)

    // 注入模拟宿主机敏感环境变量，验证沙箱内不可见
    process.env.SA_ADMIN_PASSWORD = 'TOP_SECRET_HOST_PW'
    process.env.OPENAI_API_KEY = 'sk-host-secret-should-not-leak'
    try {
      const res = await runCodeSandbox({
        sessionId: 'sess_art',
        language: 'javascript',
        code: `
          console.log('LEAK_CHECK=' + (process.env.SA_ADMIN_PASSWORD || 'NONE') + ':' + (process.env.OPENAI_API_KEY || 'NONE'));
          saveCsv('sales.csv', ['month', 'amount'], [['Jan', 100], ['Feb', 180]]);
          saveChart('trend', { chartType: 'line', title: '增长趋势', labels: ['Jan', 'Feb'], series: [{ name: '销售额', values: [100, 180] }] });
          saveArtifact('dashboard.html', '<h1>Interactive KPI</h1>');
        `,
        timeoutMs: 10_000,
      }, store)

      expect(res.ok).toBe(true)
      expect(res.stdout).toContain('LEAK_CHECK=NONE:NONE')
      expect(res.artifacts).toHaveLength(3)
      expect(res.artifacts.some(a => a.kind === 'csv' && a.filename === 'sales.csv')).toBe(true)
      expect(res.artifacts.some(a => a.kind === 'chart' && a.title === '增长趋势')).toBe(true)
      expect(res.artifacts.some(a => a.kind === 'html' && a.filename === 'dashboard.html')).toBe(true)

      const generated = generateStructuredArtifact(store, {
        sessionId: 'sess_art',
        kind: 'xlsx',
        title: '财务对账表',
        headers: ['科目', '金额'],
        rows: [['云主机', 520]],
      })
      expect(store.readBytes(generated.id)?.bytes.subarray(0, 2).toString('ascii')).toBe('PK')

      const { plugin } = createArtifactsPlugin({ db, stateDir: dir, redact: s => s })
      expect(plugin.directorActions?.code_interpreter_run).toBeDefined()
      expect(plugin.directorActions?.artifact_create).toBeDefined()
    } finally {
      delete process.env.SA_ADMIN_PASSWORD
      delete process.env.OPENAI_API_KEY
    }
  })

  it('6. 一键 OAuth SaaS 连接器中心：PKCE S256 向导、CSRF state 校验、Vault 加密托管、自动续签、实时体检与域名白名单代调', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghosyn-conn-'))
    temps.push(dir)
    const db = new DatabaseSync(':memory:')
    const vault = new Vault(join(dir, 'vault.json'))

    let tokenCalls = 0
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('oauth2.googleapis.com/token')) {
        tokenCalls += 1
        const bodyStr = String(init?.body ?? '')
        if (bodyStr.includes('grant_type=refresh_token')) {
          return new Response(JSON.stringify({ access_token: 'refreshed_tok_456', expires_in: 3600 }), { status: 200 })
        }
        expect(bodyStr).toContain('code_verifier=')
        return new Response(JSON.stringify({
          access_token: 'initial_tok_123',
          refresh_token: 'refresh_tok_abc',
          expires_in: 60, // 即将过期，验证自动续签
        }), { status: 200 })
      }
      if (u.includes('gmail.googleapis.com/gmail/v1/users/me/profile')) {
        const authHdr = (init?.headers as Record<string, string>)?.Authorization ?? ''
        expect(authHdr).toBe('Bearer refreshed_tok_456')
        return new Response(JSON.stringify({ emailAddress: 'boss@company.example' }), { status: 200 })
      }
      if (u.includes('api.notion.com/v1/users/me')) {
        return new Response(JSON.stringify({ name: 'Notion Workspace Bot' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const svc = new ConnectorService({ db, vault, fetchImpl: mockFetch })
    expect(svc.list().length).toBeGreaterThanOrEqual(8)

    // 1. OAuth 2.0 + PKCE 启动与回调
    const oauth = svc.startOAuth('gmail', {
      clientId: 'google-client-id',
      clientSecret: 'google-client-secret',
      redirectUri: 'https://console.example.com/api/connectors/oauth/callback',
    })
    expect(oauth.authorizeUrl).toContain('code_challenge_method=S256')
    expect(oauth.authorizeUrl).toContain('state=' + encodeURIComponent(oauth.state))

    // 错误 state 必须拒绝（防 CSRF）
    await expect(svc.completeOAuthCallback({ state: 'tampered-state', code: 'abc' })).rejects.toThrow(/state 无效/)

    const connected = await svc.completeOAuthCallback({ state: oauth.state, code: 'auth-code-1' })
    expect(connected.connection.status).toBe('connected')
    expect(connected.hasAccessToken).toBe(true)
    expect(connected.hasRefreshToken).toBe(true)
    // 确认明文 token 仅在 Vault，不在 SQLite
    const rawRow = JSON.stringify(db.prepare('SELECT * FROM saas_connectors WHERE id = ?').get('gmail'))
    expect(rawRow).not.toContain('initial_tok_123')
    expect(rawRow).not.toContain('google-client-secret')

    // 2. 实时体检自动触发临期续签并回填邮箱账号
    const health = await svc.healthCheck('gmail')
    expect(health.ok).toBe(true)
    expect(health.accountLabel).toBe('boss@company.example')
    expect(tokenCalls).toBe(2)

    // 3. API Token 极速直连 Notion + 体检 + 断开撤销
    const notionView = svc.connectWithToken('notion', { token: 'ntn_test_token_9999' })
    expect(notionView.connection.status).toBe('connected')
    const notionHealth = await svc.healthCheck('notion')
    expect(notionHealth.ok).toBe(true)
    expect(notionHealth.accountLabel).toBe('Notion Workspace Bot')

    const disconnected = svc.disconnect('notion')
    expect(disconnected.connection.status).toBe('disconnected')
    expect(disconnected.hasAccessToken).toBe(false)

    const { plugin } = createConnectorsPlugin({ db, vault, fetchImpl: mockFetch })
    expect(plugin.directorQueries?.connectors_list).toBeDefined()
    expect(plugin.directorActions?.connector_call).toBeDefined()
  })
})
