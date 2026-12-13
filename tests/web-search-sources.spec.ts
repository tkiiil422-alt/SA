import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { WebSearchService, formatHits, type WebSettings } from '../src/web/search.ts'

type Mode = 'claude' | 'gemini-gateway' | 'gemini-native'

// Local fixtures only: neither the provider nor a source URL is contacted.
function fixture(mode: Mode, summary: string) {
  const db = new DatabaseSync(':memory:')
  const provider = { baseUrl: 'https://gateway.test', apiKey: 'dummy', model: 'test', provider: 'stub' }
  const backend = mode === 'claude' ? 'claude' : 'gemini'
  const settings: WebSettings = {
    enabled: true, backends: [backend], exaKey: '', claudeModel: null, maxSearches: 1, maxFetches: 1,
  }
  const response = mode === 'gemini-native'
    ? { candidates: [{ content: { parts: [{ text: summary }] }, groundingMetadata: { webSearchQueries: ['version'] } }] }
    : { content: [{ type: 'text', text: summary }], usage: { server_tool_use: { web_search_requests: 1 } } }
  const service = new WebSearchService({
    db, settings: () => settings, claude: () => provider,
    gemini: () => ({ ...provider, api: mode === 'gemini-native' ? 'openai-completions' : 'anthropic-messages' }),
    book: () => {},
    fetch: async () => Response.json(response),
  })
  return { db, service }
}

describe.each(['claude', 'gemini-gateway', 'gemini-native'] as const)('%s citation handling', mode => {
  it('keeps a summary without a source out of both hits and numbered citations, even on cache hits', async () => {
    const summary = 'The release might be available.'
    const { db, service } = fixture(mode, summary)
    try {
      for (const cached of [false, true]) {
        const result = await service.search('ticket', 'director', 'version')
        expect(Boolean(result.cached)).toBe(cached)
        expect(result.backend).toBe(mode === 'claude' ? 'claude' : 'gemini')
        expect(result).toMatchObject({ ok: true, hits: [], unverifiedSummary: summary })
        const text = formatHits('version', result)
        expect(text).toContain('未核实线索')
        expect(text).toContain('不可引用')
        expect(text).toContain(summary)
        expect(text).not.toMatch(/google\.com\/search|\[1\]|来源：/)
      }
      expect(service.used('ticket', 'search')).toBe(1)
    } finally {
      db.close()
    }
  })

  it('retains a direct document link as a numbered search result', async () => {
    const url = 'https://docs.example.org/release'
    const { db, service } = fixture(mode, '[Release notes](' + url + ')')
    try {
      const result = await service.search('ticket', 'director', 'version')
      expect(result.hits.map(hit => hit.url)).toEqual([url])
      const text = formatHits('version', result)
      expect(text).toContain('[1] Release notes\n' + url)
      expect(text).not.toContain('未核实线索')
    } finally {
      db.close()
    }
  })
})
