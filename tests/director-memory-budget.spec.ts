/**
 * SA助手三层记忆分层、Compaction、Skill 渐进式披露与插件总预算控制回归测试（R2 / M3）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AdminAuth } from '../src/admin/auth.ts'
import { createAdminApi } from '../src/admin/api.ts'
import { defaultOptions, OptionsStore } from '../src/admin/options.ts'
import type { AdminHost } from '../src/admin/host.ts'
import { detectIntentSignals } from '../src/director/intent-learner.ts'
import { DirectorService } from '../src/director/service.ts'
import { DirectorStore } from '../src/director/store.ts'
import { EventLog } from '../src/ledger/events.ts'
import { Ledger } from '../src/ledger/ledger.ts'
import {
  createMemoryAndSkillsPlugin,
  getMemoryPluginStats,
  MEMORY_SECTION_MAX_CHARS,
  SKILL_L1_MAX_CHARS,
  SKILL_L1_MAX_ITEMS,
  SKILL_L2_MAX_CHARS,
  SkillCreateSchema,
  SkillUpdateSchema,
} from '../src/memory/plugin.ts'
import {
  MAX_ACTIVE_PINNED,
  MemoryStore,
  MIN_RECALL_SCORE,
} from '../src/memory/store.ts'
import { PluginRegistry, TOTAL_PLUGIN_SECTIONS_MAX_CHARS } from '../src/plugins/registry.ts'
import { createAllInOneSuitePlugins } from '../src/plugins/suites.ts'
import { SkillStore } from '../src/skills/store.ts'

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const DISTINCT_TOPICS = [
  '数据库迁移脚本校验', 'Nginx 反向代理超时', 'Docker 多阶段缓存', 'Redis 分布式锁续期', 'PostgreSQL 索引调优',
  'TypeScript 严格空值检查', 'Vitest 并发隔离端口', 'Vite 分包体积预算', 'WebSocket 心跳重连', 'SSE 流式断线续传',
  'OAuth 回调域名白名单', 'JWT 密钥轮换窗口', 'Git Worktree 清理流程', 'CI 产物签名核验', 'S3 分片上传重试',
  'Playwright 无头截图超时', 'Node 原生 SQLite WAL 模式', 'Feishu 卡片交互幂等', 'QQ 机器人群聊路由', 'WeChat 防抖消息聚合',
  'Linux systemd 用户级服务', 'Podman 非 root 容器映射', 'Cron 表达式时区对齐', 'GraphQL 查询深度限制', 'REST API 幂等键规范',
  'Prometheus 指标标签基数', 'Sentry 错误堆栈脱敏', 'OpenTelemetry 采样策略', 'Tailwind 响应式断点', 'SVG 图标主题变量',
]

describe('R2 SA助手三层记忆分层、Compaction 与 Skill 渐进式披露', () => {
  it('相似条目原地合并去重（提升 confidence 与 evidence），全局置顶严格不超过 12 条并按热度淘汰最冷置顶', () => {
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const store = new MemoryStore(db)

    // 1. 同 scope + kind + projectId 相似语义条目自动合并，不产生重复记录
    const first = store.save({
      scope: 'user',
      kind: 'preference',
      title: 'Node 包管理器规范',
      content: '所有 Node.js 项目默认使用 pnpm 安装依赖，不要使用 npm install。',
      tags: ['node', 'pkg'],
      confidence: 0.72,
      pinned: false,
      source: 'auto_intent',
      evidence: ['turn:1'],
    })
    const second = store.save({
      scope: 'user',
      kind: 'preference',
      title: 'Node 包管理器偏好',
      content: '所有 Node.js 项目统一使用 pnpm 安装依赖，不要使用 npm install。',
      tags: ['pnpm'],
      confidence: 0.75,
      source: 'auto_intent',
      evidence: ['turn:2'],
    })
    expect(second.id).toBe(first.id)
    expect(second.confidence).toBeGreaterThan(0.75)
    expect(second.evidence).toEqual(expect.arrayContaining(['turn:1', 'turn:2']))
    expect(store.stats().total).toBe(1)

    // 2. 写入 18 条置顶记忆：为前 4 条记录更高的使用次数与近期使用时间，最冷条目应被降级为 pinned=false（但不删除）
    const hotIds: string[] = []
    const coldIds: string[] = []
    for (let i = 0; i < 18; i += 1) {
      const rec = store.save({
        scope: 'user',
        kind: 'decision',
        title: `置顶架构红线_${i}_${DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]}`,
        content: `关于 ${DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]} 的强制架构规则编号 ALPHA_PIN_${i}，禁止违反。`,
        pinned: true,
        confidence: 0.9,
      }, new Date(Date.now() - (18 - i) * 3_600_000))
      if (i < 4) {
        store.markUsed([rec.id, rec.id, rec.id])
        hotIds.push(rec.id)
      } else if (i < 10) {
        coldIds.push(rec.id)
      }
    }

    const st = store.stats()
    expect(st.pinned).toBeLessThanOrEqual(MAX_ACTIVE_PINNED)
    expect(st.pinned).toBe(MAX_ACTIVE_PINNED)
    // 被高频率使用的热置顶仍保持置顶
    for (const hid of hotIds) {
      expect(store.get(hid)?.pinned).toBe(true)
    }
    // 较冷的置顶已被降级为 pinned=false，但仍可通过关键字召回
    const demotedCold = coldIds.filter(cid => store.get(cid)?.pinned === false)
    expect(demotedCold.length).toBeGreaterThan(0)
    const recalledDemoted = store.recall({ query: `ALPHA_PIN_${coldIds.indexOf(demotedCold[0]!) + 4}`, limit: 5 })
    expect(recalledDemoted.some(m => m.id === demotedCold[0])).toBe(true)
  })

  it('intent-learner 常规 preference/pitfall 不默认置顶，仅 redline / explicit_pin 才置顶', () => {
    const routine = detectIntentSignals([
      '我习惯用双空格缩进写 TypeScript 代码。',
      '以后尽量在提交前跑一次单测。',
      '注意避坑：不要把临时调试日志提交到主分支。',
      '按这个口径：接口分页参数统一使用 page 和 pageSize。',
    ].join('\n'))
    expect(routine.length).toBeGreaterThanOrEqual(2)
    expect(routine.every(s => s.pinned === false)).toBe(true)

    const critical = detectIntentSignals([
      '不要再直接推送到 main 分支，必须先提 PR。',
      '以后都默认使用 pnpm 执行安装与测试。',
    ].join('\n'))
    expect(critical).toHaveLength(2)
    expect(critical[0]?.kind).toBe('pitfall')
    expect(critical[0]?.tags).toContain('redline')
    expect(critical[0]?.pinned).toBe(true)
    expect(critical[1]?.kind).toBe('preference')
    expect(critical[1]?.tags).toContain('explicit_pin')
    expect(critical[1]?.pinned).toBe(true)
  })

  it('150 条历史习惯 + 25 个启用技能下：Compact 去重归档、L1/L2 渐进式披露及全插件预算 <= 5500 chars 且 missions 不被截断', () => {
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const memories = new MemoryStore(db)
    const skillsDir = makeTempDir('sa-budget-skills-')
    const skills = new SkillStore(db, skillsDir)

    const oldDate = new Date(Date.now() - 45 * 86_400_000)
    const recentDate = new Date(Date.now() - 60_000)

    // 写入 150 条历史习惯/偏好（含 20 条高度相似的 auto_intent 冗余、40 条超过 30 天未用的低置信碎片、以及 90 条不同主题历史偏好）
    for (let i = 0; i < 20; i += 1) {
      memories.save({
        scope: 'user',
        kind: 'preference',
        title: `重复习惯记录_${i}`,
        content: `当执行部署脚本时请务必先检查工作区状态编号 DUP_${i}，确保分支干净再继续。`,
        source: 'auto_intent',
        confidence: 0.78,
        pinned: false,
      }, oldDate)
    }
    for (let i = 0; i < 40; i += 1) {
      const topic = DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]!
      memories.save({
        scope: 'user',
        kind: 'fact',
        title: `陈旧碎片_${i}_${topic}`,
        content: `陈旧上下文碎片 STALE_${i}：围绕「${topic}」的临时说明，长期未被复用。`,
        source: 'auto_intent',
        confidence: 0.65,
        pinned: false,
      }, oldDate)
    }
    for (let i = 0; i < 90; i += 1) {
      const topic = DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]!
      const extraTag = `domain_kw_${i}`
      const subDomain = ['前端构建', '网关鉴权', '缓存一致性', '日志审计', '容器编排', '数据备份'][i % 6]!
      memories.save({
        scope: 'user',
        kind: i % 5 === 0 ? 'pitfall' : 'preference',
        title: `长期习惯_${i}_${topic}_${subDomain}`,
        content: `规则 ${extraTag}（${subDomain} 分支#${i}）：处理「${topic}」与「${subDomain}」第 ${i} 项约定，口令 TOKEN_HIST_${i}。`,
        tags: [extraTag, `tag_${i}`],
        source: 'user',
        confidence: 0.88,
        pinned: i < 16,
      }, recentDate)
    }

    // 置顶已被自动控制在 <= 12 条
    expect(memories.stats().pinned).toBeLessThanOrEqual(MAX_ACTIVE_PINNED)

    // 手动触发 compact：合并重复 auto_intent + 归档 >30 天低置信碎片 + 控制活跃上限 <= 120
    const compactRes = memories.compact({ maxActiveMemories: 120, maxPinned: 12, staleDays: 30 })
    expect(compactRes.compactedCount).toBeGreaterThan(0)
    expect(compactRes.archivedCount).toBeGreaterThan(0)
    expect(memories.stats().total).toBeLessThanOrEqual(120)
    expect(memories.stats().pinned).toBeLessThanOrEqual(12)

    // 验证相关性阈值：完全无关查询宁缺毋滥，不强行塞满召回
    const unrelatedRecall = memories.recall({
      query: '完全不存在的火星天气温度湿度预报 XYZZY_99999',
      includePinned: false,
      minScore: MIN_RECALL_SCORE,
      limit: 4,
    })
    expect(unrelatedRecall).toEqual([])

    // 写入 25 个启用技能（每个正文约 1800 字，确保若全量注入必爆上下文）
    const sopBody = (slug: string) =>
      `## ${slug} 详细 SOP\n` + Array.from({ length: 24 }, (_, step) => `${step + 1}. 执行 ${slug} 标准校验步骤 #${step + 1}：检查依赖版本、验证环境变量、收集日志并确认健康检查返回 200。`).join('\n')

    for (let i = 0; i < 25; i += 1) {
      const slug = `playbook-${String(i + 1).padStart(2, '0')}`
      skills.save({
        slug,
        name: `运维与工程SOP_${i + 1}`,
        description: `用于处理第 ${i + 1} 类自动化流程的标准操作手册与排查指南`,
        scope: 'director',
        triggers: [`触发口令${i + 1}`, `sop_kw_${i + 1}`],
        tags: [`skilltag_${i + 1}`],
        content: sopBody(slug),
        enabled: true,
        enabledTools: ['pi-cli', 'claude-code'],
      })
    }

    const memPlugin = createMemoryAndSkillsPlugin({
      memories,
      skills,
      redact: s => s,
    })

    // 场景 A（V2 更新）：用户消息未命中任何技能触发词/标签/slug -> 无技能目录索引（skillsIndexed === 0），不出现 L2 完整 SOP；显式浏览时正常返回分页目录
    const promptNoHit = memPlugin.directorPromptSection!({
      channel: 'web',
      userId: 'owner',
      userMessage: '帮我查一下今天平台有几个待处理工单',
    }) ?? ''
    expect(promptNoHit).not.toContain('可用技能目录索引')
    expect(promptNoHit).not.toContain('相关技能候选索引')
    expect(promptNoHit).not.toContain('L2 完整指令')
    expect(promptNoHit).not.toContain('标准校验步骤 #1：检查依赖版本')
    const noHitStats = getMemoryPluginStats(memPlugin)!
    expect(noHitStats.recalledInjected).toBeLessThanOrEqual(4)
    expect(noHitStats.skillsIndexed).toBe(0)
    expect(noHitStats.skillsLoadedFull).toBe(0)
    expect(promptNoHit.length).toBeLessThanOrEqual(MEMORY_SECTION_MAX_CHARS + SKILL_L1_MAX_CHARS + 20)

    const promptBrowse = memPlugin.directorPromptSection!({
      channel: 'web',
      userId: 'owner',
      userMessage: '请列出当前有哪些技能可以使用',
    })!
    expect(promptBrowse).toContain('相关技能候选索引')
    expect(promptBrowse).toContain('skill_get')
    const browseStats = getMemoryPluginStats(memPlugin)!
    expect(browseStats.skillsIndexed).toBeGreaterThan(0)
    expect(browseStats.skillsIndexed).toBeLessThanOrEqual(SKILL_L1_MAX_ITEMS)

    // 场景 B：用户消息同时命中 3 个技能的触发词/标签/slash-slug -> 仅加载 Top-2 命中技能 L2 SOP
    const promptMultiHit = memPlugin.directorPromptSection!({
      channel: 'web',
      userId: 'owner',
      userMessage: '请按 /playbook-03 的流程执行，同时参考 触发口令7 和 skilltag_15 完成发布检查',
    })!
    expect(promptMultiHit).toContain('L2 完整指令')
    expect(promptMultiHit).toContain('playbook-03')
    expect(promptMultiHit).toContain('playbook-07')
    expect(promptMultiHit).not.toContain('## playbook-15 详细 SOP')
    const hitStats = getMemoryPluginStats(memPlugin)!
    expect(hitStats.skillsLoadedFull).toBe(2)

    // 场景 C：在 PluginRegistry 中注册全部控制面与辅助套件插件（包含超长自定义 Tier-2 插件与末尾注册的 missions）
    const registry = new PluginRegistry()
    registry.register(memPlugin)
    registry.register({
      id: 'contracts',
      name: '任务约定',
      description: 'contracts',
      version: '1.0.0',
      directorPromptSection: () => '## 统一任务约定与版本修订（已启用）\n- 查询：`contract_get` / `contract_list`\n- 修订：`contract_amend`',
    })
    registry.register({
      id: 'scheduler',
      name: '主动调度',
      description: 'scheduler',
      version: '1.0.0',
      directorPromptSection: () => '## 主动定时与巡检调度（已启用）\n- 动作：`schedule_create` / `schedules_list`',
    })
    for (const suite of createAllInOneSuitePlugins()) {
      registry.register(suite)
    }
    // 故意在 suites 之后再注册一个超长 Tier-2 自定义插件，然后再注册 missions 与 remote-nodes
    registry.register({
      id: 'custom-bloated-helper',
      name: '超长自定义辅助插件',
      description: '模拟超长二梯队插件',
      version: '1.0.0',
      directorPromptSection: () => `## 超长辅助说明\n${'A'.repeat(4_000)}`,
    })
    const missionsFullSection = [
      '## DAG 多步骤任务计划编排（已启用）',
      '- 复杂需求必须使用 `subsystem_action(mission_create)` 拆解为 DAG 计划，禁止硬塞单工单。',
      '- 节点支持 4 种类型：`ticket`、`council`、`director`、`approval`。',
    ].join('\n')
    registry.register({
      id: 'missions',
      name: 'DAG 任务计划',
      description: 'missions',
      version: '2.2.0',
      directorPromptSection: () => missionsFullSection,
    })
    registry.register({
      id: 'remote-nodes',
      name: '远程执行节点',
      description: 'remote-nodes',
      version: '1.0.0',
      directorPromptSection: () => '## 远程执行节点（已启用）\n- 当前注册节点 1 台（在线 1 台）。',
    })

    const { sections, stats } = registry.collectDirectorPromptSectionsWithStats({
      channel: 'web',
      userId: 'owner',
      userMessage: '请按 /playbook-03 与 触发口令7 规划架构方案并建周报和 DAG 计划',
    })
    const joined = sections.join('\n\n')
    expect(joined.length).toBeLessThanOrEqual(TOTAL_PLUGIN_SECTIONS_MAX_CHARS)
    expect(stats.totalPluginChars).toBeLessThanOrEqual(TOTAL_PLUGIN_SECTIONS_MAX_CHARS)
    // 第一梯队 missions 段落必须完整保留未被截断，且不会被排在前面的超长 Tier-2 插件挤出
    expect(joined).toContain(missionsFullSection)
    expect(joined).toContain('## 统一任务约定与版本修订（已启用）')
    expect(joined).toContain('## 主动定时与巡检调度（已启用）')
    expect(joined).toContain('## 远程执行节点（已启用）')
    expect(stats.truncatedPlugins.length + stats.omittedPlugins.length).toBeGreaterThan(0)
  })

  it('SkillCreateSchema / SkillUpdateSchema 与 HTTP API 放行 enabledTools 并归一化 pi-cli -> pi，DirectorService.status() 暴露 memoryContextStats', async () => {
    // 1. Zod Schema (.strict()) 校验
    const parsedCreate = SkillCreateSchema.safeParse({
      name: '跨工具同步技能',
      content: '步骤 1：运行检查',
      enabledTools: ['pi-cli', 'codex', 'agy'],
    })
    expect(parsedCreate.success).toBe(true)

    const parsedUpdate = SkillUpdateSchema.safeParse({
      enabledTools: ['pi-cli', 'claude-code', 'opencode'],
    })
    expect(parsedUpdate.success).toBe(true)

    // 2. 端到端 HTTP + DirectorService.status() 校验
    const root = makeTempDir('sa-mem-api-')
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const ledger = new Ledger(db)
    const events = new EventLog(db)
    const dirStore = new DirectorStore(db)
    const memories = new MemoryStore(db)
    const skills = new SkillStore(db, join(root, 'skills'))
    const registry = new PluginRegistry({ db })
    const memPlugin = createMemoryAndSkillsPlugin({ memories, skills, redact: s => s })
    registry.register(memPlugin)

    // 预写入 130 条独立记录，验证 DirectorService 启动自动触发轻量 compaction
    const actions = ['缓存失效策略', '超时熔断阈值', '权限校验中间件', '异步队列重试', '静态资源压缩']
    for (let i = 0; i < 130; i += 1) {
      const topic = DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]!
      const act = actions[Math.floor(i / DISTINCT_TOPICS.length) % actions.length]!
      memories.save({
        scope: 'user',
        kind: 'preference',
        title: `条目_${i}_${topic}_${act}`,
        content: `独立偏好 UNIQUE_ITEM_${i}（${act}）：针对 ${topic} 场景 #${i} 的专属规则 CFG_${i.toString(36).toUpperCase()}。`,
        source: 'auto_intent',
        confidence: 0.7,
      }, new Date(Date.now() - 40 * 86_400_000))
    }
    expect(memories.stats().total).toBe(130)

    const opts = defaultOptions({})
    opts.models.providers = [{
      id: 'p1',
      name: 'Mock',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-test',
      sessionHeader: '',
      enabled: true,
      models: [{ id: 'm1', label: 'M1', description: '', reasoning: false, vision: false, contextWindow: 128000, maxTokens: 4096, autoPick: true, price: { input: 0, cacheRead: 0, output: 0 } }],
    }]
    opts.models.routing.worker = { provider: 'p1', model: 'm1' }
    opts.models.routing.assessor = { ...opts.models.routing.assessor, provider: 'p1', model: 'm1' }
    opts.director.enabled = true
    opts.director.model = { provider: 'p1', model: 'm1' }
    const options = new OptionsStore(join(root, 'options.json'), opts)

    const host = {
      info: () => ({ version: '3.0.0', uptimeSec: 10, stateDir: root, workspaceRoot: root }),
      overview: () => ({ paused: false, acceptMode: 'auto', slots: { used: 0, max: 2, reservedForPerson: 1 }, tickets: { open: 0, running: 0, needsPerson: 0, endedToday: 0 }, attentionTickets: [], host: { load1: 0.1, cpuCount: 2, memUsedPct: 30, diskFreeGb: 50 }, upstream: { ok: true } }),
      listTickets: () => ({ total: 0, items: [] }),
      ticket: () => undefined,
      secretRequests: () => [],
      listSecrets: () => [],
      getPolicy: () => ({ paused: false, acceptMode: 'auto' }),
    } as unknown as AdminHost

    const director = new DirectorService({
      host,
      options,
      ledger,
      events,
      store: dirStore,
      plugins: registry,
      redact: s => s,
      callTool: async () => ({ ok: true, status: 200, text: 'ok', toolCalls: [], latencyMs: 5 }),
    })
    cleanups.push(() => director.close())

    const auth = new AdminAuth({ stateDir: root })
    auth.init()
    const api = createAdminApi({
      host,
      auth,
      options,
      ledger,
      events,
      cliToken: 'tok-mem-test',
      director,
      plugins: registry,
      skills,
    })

    const callApi = async (method: string, path: string, body?: unknown) => {
      let status = 200
      let raw = ''
      const req = {
        method,
        url: path,
        headers: { authorization: 'Bearer tok-mem-test', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        on(ev: string, fn: (chunk?: Buffer) => void) {
          if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body)))
          if (ev === 'end') fn()
        },
        off() {},
      } as any
      const res = {
        writableEnded: false,
        destroyed: false,
        writeHead(s: number) { status = s },
        setHeader() {},
        end(chunk?: string | Buffer) { if (chunk) raw += chunk.toString(); this.writableEnded = true },
      } as any
      await api(req, res)
      return { status, json: raw ? JSON.parse(raw) : undefined }
    }

    // 验证 POST /api/skills & PUT /api/skills/:id 接收 enabledTools 并归一化 pi-cli -> pi
    const createdSkill = await callApi('POST', '/api/skills', {
      name: '接口测试技能',
      content: '检查接口健康状态',
      triggers: ['健康检查'],
      enabledTools: ['pi-cli', 'codex'],
    })
    expect(createdSkill.status).toBe(200)
    expect(createdSkill.json.item.enabledTools).toEqual(['pi', 'codex'])

    const updatedSkill = await callApi('PUT', `/api/skills/${createdSkill.json.item.id}`, {
      enabledTools: ['pi-cli', 'agy', 'opencode'],
    })
    expect(updatedSkill.status).toBe(200)
    expect(updatedSkill.json.item.enabledTools).toEqual(['pi', 'agy', 'opencode'])

    // 验证 GET /api/director/status 返回 memoryContextStats（V2：无用户消息探针时未命中技能不默认灌入目录索引）
    const statusRes = await callApi('GET', '/api/director/status')
    expect(statusRes.status).toBe(200)
    expect(statusRes.json.memoryContextStats).toMatchObject({
      budgetChars: TOTAL_PLUGIN_SECTIONS_MAX_CHARS,
      skillsIndexed: 0,
      skillsLoadedFull: 0,
    })
    expect(statusRes.json.memoryContextStats.compactedCount).toBeGreaterThan(0)
    expect(statusRes.json.memoryContextStats.totalPluginChars).toBeGreaterThanOrEqual(0)
    expect(statusRes.json.memoryContextStats.totalPluginChars).toBeLessThanOrEqual(TOTAL_PLUGIN_SECTIONS_MAX_CHARS)

    // 验证 Skill L2 budget 常量一致性
    expect(SKILL_L2_MAX_CHARS).toBe(2_800)
  })

  it('enforceMaxPinned 与 compact 永久豁免保护 redline / explicit_pin，绝不因高频普通碎片挤出而归档红线', () => {
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const store = new MemoryStore(db)
    const oldAt = new Date(Date.now() - 60 * 86_400_000)

    // 1. 写入 60 天前由 auto_intent 提取的红线（useCount=0），与 1 条未置顶红线
    const pinnedRedline = store.save({
      scope: 'user',
      kind: 'pitfall',
      title: '红线约束：禁止删库或强推 main',
      content: '不要再直接强推 main 分支或执行生产 DROP TABLE 操作。',
      tags: ['auto_intent', 'redline'],
      source: 'auto_intent',
      pinned: true,
      confidence: 0.94,
    }, oldAt)

    const unpinnedRedline = store.save({
      scope: 'user',
      kind: 'pitfall',
      title: '红线约束：严禁提交真实密钥',
      content: '严禁将明文 API Key 提交到任何 Git 仓库。',
      tags: ['auto_intent', 'redline'],
      source: 'auto_intent',
      pinned: false,
      confidence: 0.94,
    }, oldAt)

    // 2. 再写入 15 条高频使用的普通置顶记忆（超过 12 上限）与 140 条普通碎片
    for (let i = 0; i < 15; i += 1) {
      const rec = store.save({
        scope: 'user',
        kind: 'preference',
        title: `普通高频置顶_${i}_${DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]}`,
        content: `普通高频规则 NORMAL_PIN_${i}：关于 ${DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]} 的常规习惯。`,
        tags: ['normal_pref'],
        source: 'user',
        pinned: true,
        confidence: 0.85,
      })
      store.markUsed([rec.id, rec.id, rec.id, rec.id])
    }

    const actions = ['日志级别', '重试间隔', '并发上限', '超时控制', '缓存策略']
    for (let i = 0; i < 140; i += 1) {
      const topic = DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]!
      const act = actions[Math.floor(i / DISTINCT_TOPICS.length) % actions.length]!
      store.save({
        scope: 'user',
        kind: 'fact',
        title: `普通碎片_${i}_${topic}_${act}`,
        content: `普通历史片段 FRAG_${i}：模块 ${topic} 的 ${act} 记录 #${i}。`,
        source: 'auto_intent',
        confidence: 0.72,
        pinned: false,
      }, oldAt)
    }

    // 3. 置顶总量受限 <= 12，且红线未被普通高频置顶挤掉
    expect(store.stats().pinned).toBe(MAX_ACTIVE_PINNED)
    expect(store.get(pinnedRedline.id)?.pinned).toBe(true)

    // 4. 模拟 60 天后且 >140 条记忆执行 compact()，两条 redline 均不可被降级归档
    const compacted = store.compact({ maxActiveMemories: 120, maxPinned: 12, staleDays: 30 })
    expect(compacted.archivedCount).toBeGreaterThan(0)
    const afterPinnedRedline = store.get(pinnedRedline.id)!
    const afterUnpinnedRedline = store.get(unpinnedRedline.id)!
    expect(afterPinnedRedline.pinned).toBe(true)
    expect(afterPinnedRedline.supersededBy).toBeUndefined()
    expect(afterUnpinnedRedline.supersededBy).toBeUndefined()
    expect(store.recall({ query: 'DROP TABLE main', limit: 5 }).some(m => m.id === pinnedRedline.id)).toBe(true)
  })

  it('MemoryStore.save() 拒绝正反极性冲突与关键数字/端口/实体不同误合，并支持超过 250 条后的重复内容去重', () => {
    const db = new DatabaseSync(':memory:')
    cleanups.push(() => db.close())
    const store = new MemoryStore(db)

    // 1. 相反极性冲突禁止合并
    const forbidRm = store.save({
      scope: 'user',
      kind: 'pitfall',
      title: '危险命令限制 A',
      content: '禁止使用 rm -rf 命令清理工作区目录。',
    })
    const allowRm = store.save({
      scope: 'user',
      kind: 'pitfall',
      title: '危险命令放行 B',
      content: '允许使用 rm -rf 命令清理工作区目录。',
    })
    expect(allowRm.id).not.toBe(forbidRm.id)

    const forbidAuthOff = store.save({
      scope: 'user',
      kind: 'decision',
      title: '认证开关策略 A',
      content: '严禁在生产环境关闭认证校验开关。',
    })
    const allowAuthOff = store.save({
      scope: 'user',
      kind: 'decision',
      title: '认证开关策略 B',
      content: '允许在生产环境关闭认证校验开关。',
    })
    expect(allowAuthOff.id).not.toBe(forbidAuthOff.id)

    // 2. 端口 / 数字 / 实体标识符不同禁止误合
    const port8081 = store.save({
      scope: 'user',
      kind: 'fact',
      title: '网关端口规则一',
      content: '内部调试服务固定监听端口 8081 提供健康检查。',
    })
    const port8082 = store.save({
      scope: 'user',
      kind: 'fact',
      title: '网关端口规则二',
      content: '内部调试服务固定监听端口 8082 提供健康检查。',
    })
    expect(port8082.id).not.toBe(port8081.id)

    const entityAlpha = store.save({
      scope: 'user',
      kind: 'decision',
      title: '集群配置规则 Alpha',
      content: '服务 Alpha 部署时必须开启双向 TLS 加密通道。',
    })
    const entityBeta = store.save({
      scope: 'user',
      kind: 'decision',
      title: '集群配置规则 Beta',
      content: '服务 Beta 部署时必须开启双向 TLS 加密通道。',
    })
    expect(entityBeta.id).not.toBe(entityAlpha.id)

    // 3. 超过 250 条同桶记录后，完全重复/规范化一致的正文仍可跨 250 条窗口精确合并
    const oldTarget = store.save({
      scope: 'user',
      kind: 'preference',
      title: '极早期的部署约定',
      content: '执行生产发布前必须核对构建产物哈希并备份状态目录。',
      evidence: ['early:1'],
    }, new Date(Date.now() - 10 * 86_400_000))

    const verbs = ['检查', '核验', '校验', '审计', '验证', '确认', '比对', '记录', '归档', '巡检']
    for (let i = 0; i < 265; i += 1) {
      const topic = DISTINCT_TOPICS[i % DISTINCT_TOPICS.length]!
      const verb = verbs[Math.floor(i / DISTINCT_TOPICS.length) % verbs.length]!
      store.save({
        scope: 'user',
        kind: 'preference',
        title: `海量独立偏好_${i}`,
        content: `编号_${i}_规则：针对「${topic}」执行第 ${i} 号${verb}策略（代号 CODE_${i.toString(36).toUpperCase()}）。`,
      })
    }

    const totalBeforeDup = store.stats().total
    const dupBeyond250 = store.save({
      scope: 'user',
      kind: 'preference',
      title: '后来换了个标题但正文完全一样的约定',
      content: '执行生产发布前必须核对构建产物哈希并备份状态目录。',
      evidence: ['late:266'],
    })
    expect(dupBeyond250.id).toBe(oldTarget.id)
    expect(dupBeyond250.evidence).toEqual(expect.arrayContaining(['early:1', 'late:266']))
    expect(store.stats().total).toBe(totalBeforeDup)
  })
})
