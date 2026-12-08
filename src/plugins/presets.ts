/**
 * 全能 Agent 角色预设库（`AgentPresetStore` · SuperAgent 3.0）。
 *
 * 面向普通用户的「场景化开箱即用」预设：
 * - 内置 5 个核心预设覆盖办公、编程、快速修复、架构规划与页面设计四象限；
 * - 支持用户自定义创建、编辑与删除角色预设，持久化于 SQLite `agent_presets` 表。
 */
import type { DatabaseSync } from 'node:sqlite'
import type { AgentPresetRecord } from '../shared/api-types.ts'

export interface UpsertPresetInput {
  id?: string
  name: string
  description: string
  rolePrompt: string
  defaultRunnerId: string
  defaultModel?: string
  pluginIds?: string[]
  skillSlugs?: string[]
}

const BUILTIN_PRESETS: readonly AgentPresetRecord[] = [
  {
    id: 'preset-office',
    name: '办公与文档全能助手',
    description: '周报、纪要、表格核对、汇报提案一键成稿并产出可下载文件。',
    rolePrompt: '请结合工作区资料以中文产出结构清晰、数据严谨的办公文档（优先放入 output/ 目录），结尾附上关键结论与待办清单。',
    defaultRunnerId: 'pi',
    pluginIds: ['office-suite', 'memory-skills'],
    skillSlugs: [],
    builtin: true,
  },
  {
    id: 'preset-coding',
    name: '全栈编程工程师',
    description: '复杂代码开发、跨模块重构、自动跑全套测试并在隔离分支交付 Diff。',
    rolePrompt: '请先摸清仓库代码与现有测试，保持最小稳健改动完成功能开发或重构，最后必须运行类型检查与自动化测试验证 0 报错。',
    defaultRunnerId: 'claude-code',
    pluginIds: ['coding-suite', 'engineering-factory'],
    skillSlugs: [],
    builtin: true,
  },
  {
    id: 'preset-codex-fix',
    name: '极速修复与代码审查',
    description: '用 Codex 快速定位 Bug、补全单元测试或做安全与边界审查。',
    rolePrompt: '快速聚焦问题点完成精准修复或逐文件安全审查，补齐回归验证用例并简明汇报改动行与验证输出。',
    defaultRunnerId: 'codex',
    pluginIds: ['coding-suite'],
    skillSlugs: [],
    builtin: true,
  },
  {
    id: 'preset-planning',
    name: '架构与方案规划师',
    description: '复杂需求拆解、PRD 编写、架构评审、竞品分析与阶段路线图设计。',
    rolePrompt: '请以资深架构师视角输出可执行方案：包含现状分析、模块/接口契约、分阶段计划、风险与回滚预案及可验证验收标准。',
    defaultRunnerId: 'claude-code',
    pluginIds: ['planning-suite', 'memory-skills'],
    skillSlugs: [],
    builtin: true,
  },
  {
    id: 'preset-design',
    name: '全端界面与交互设计师',
    description: '打造高质感、同时兼容桌面宽屏与手机竖屏的现代 Web/H5 界面。',
    rolePrompt: '请设计并实现兼具美感与易用性的界面，确保 PC 宽屏与手机竖屏（390px）均零横向溢出、按钮触控热区 >= 44px、配色对比清晰克制。',
    defaultRunnerId: 'claude-code',
    pluginIds: ['design-suite'],
    skillSlugs: [],
    builtin: true,
  },
]

interface PresetRow {
  id: string
  name: string
  description: string
  role_prompt: string
  default_runner_id: string
  default_model: string | null
  plugin_ids_json: string
  skill_slugs_json: string
  builtin: number
  created_at: string
}

const SAFE_ID = /^[a-z0-9][a-z0-9-]{1,48}$/

export class AgentPresetStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        role_prompt TEXT NOT NULL,
        default_runner_id TEXT NOT NULL,
        default_model TEXT,
        plugin_ids_json TEXT NOT NULL DEFAULT '[]',
        skill_slugs_json TEXT NOT NULL DEFAULT '[]',
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `)
    this.seedDefaults()
  }

  private seedDefaults(): void {
    const now = new Date().toISOString()
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO agent_presets (
        id, name, description, role_prompt, default_runner_id, default_model,
        plugin_ids_json, skill_slugs_json, builtin, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?)
    `)
    for (const p of BUILTIN_PRESETS) {
      stmt.run(
        p.id,
        p.name,
        p.description,
        p.rolePrompt,
        p.defaultRunnerId,
        JSON.stringify(p.pluginIds),
        JSON.stringify(p.skillSlugs),
        now,
      )
    }
  }

  private mapRow(r: PresetRow): AgentPresetRecord {
    let pluginIds: string[] = []
    let skillSlugs: string[] = []
    try { pluginIds = JSON.parse(r.plugin_ids_json) } catch { /* ignore */ }
    try { skillSlugs = JSON.parse(r.skill_slugs_json) } catch { /* ignore */ }
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      rolePrompt: r.role_prompt,
      defaultRunnerId: r.default_runner_id,
      ...(r.default_model ? { defaultModel: r.default_model } : {}),
      pluginIds: Array.isArray(pluginIds) ? pluginIds : [],
      skillSlugs: Array.isArray(skillSlugs) ? skillSlugs : [],
      builtin: r.builtin === 1,
      createdAt: r.created_at,
    }
  }

  list(): AgentPresetRecord[] {
    const rows = this.db.prepare('SELECT * FROM agent_presets ORDER BY builtin DESC, created_at ASC')
      .all() as unknown as PresetRow[]
    return rows.map(r => this.mapRow(r))
  }

  get(id: string): AgentPresetRecord | undefined {
    const row = this.db.prepare('SELECT * FROM agent_presets WHERE id = ?').get(id) as PresetRow | undefined
    return row ? this.mapRow(row) : undefined
  }

  upsert(input: UpsertPresetInput): AgentPresetRecord {
    const rawId = input.id?.trim() || `custom-${Date.now().toString(36)}`
    if (!SAFE_ID.test(rawId)) {
      throw new Error('角色预设 ID 只能包含小写字母、数字和连字符（2~49位）')
    }
    const existing = this.get(rawId)
    if (existing?.builtin) {
      throw new Error('系统内置预设不可覆写，请新建自定义角色预设')
    }
    const now = existing?.createdAt ?? new Date().toISOString()
    this.db.prepare(`
      INSERT OR REPLACE INTO agent_presets (
        id, name, description, role_prompt, default_runner_id, default_model,
        plugin_ids_json, skill_slugs_json, builtin, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      rawId,
      input.name.trim(),
      input.description.trim(),
      input.rolePrompt.trim(),
      input.defaultRunnerId.trim() || 'pi',
      input.defaultModel?.trim() || null,
      JSON.stringify(input.pluginIds ?? []),
      JSON.stringify(input.skillSlugs ?? []),
      now,
    )
    return this.get(rawId)!
  }

  delete(id: string): { ok: boolean; reason?: string } {
    const existing = this.get(id)
    if (!existing) return { ok: false, reason: '找不到该角色预设' }
    if (existing.builtin) return { ok: false, reason: '系统内置角色预设不可删除' }
    this.db.prepare('DELETE FROM agent_presets WHERE id = ? AND builtin = 0').run(id)
    return { ok: true }
  }
}
