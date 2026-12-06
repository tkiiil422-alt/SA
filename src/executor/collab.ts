/**
 * Multi-model collaboration inside one ticket.
 *
 * The ticket's main worker (Pi) can hand a piece of work to another model through the `subagent` tool of
 * `deploy/pi-ext/collab.ts`. Each launch, the runtime copies that extension into the ticket's Pi config directory
 * (where Pi discovers it) and writes the role table as `collab.json`; a ticket created with collaboration switched off
 * gets neither. This module holds the default roles, builds `collab.json`, and remembers per-ticket opt-outs.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { ModelRef } from '../admin/options.ts'
import { piProviderId } from './pi-models.ts'

/** What a sub-agent may do: answer only, read files, read and run commands, or change files. */
export type CollabAccess = 'ask' | 'read' | 'shell' | 'write'

export interface CollabRoleDefaults {
  id: string
  name: string
  description: string
  access: CollabAccess
  enabled: boolean
  /** Null means the ticket's own model. */
  model: ModelRef | null
  prompt: string
}

/** The five default seats. Models are left to the ticket's model; the console points them at cheaper or stronger ones. */
export function defaultCollabRoles(): CollabRoleDefaults[] {
  return [
    {
      id: 'scout', name: '侦察', access: 'read', enabled: true, model: null,
      description: '大范围找代码、配置和资料，交回压缩后的结论（路径、行号、要点）。适合先摸清情况。',
      prompt: '你负责侦察：在工作区里找到和任务相关的文件、函数、配置和文档，交回压缩后的结论。列出具体路径和行号，只摘关键几行，不要整段贴代码。',
    },
    {
      id: 'planner', name: '规划', access: 'read', enabled: true, model: null,
      description: '读代码后给出实现方案：改哪些文件、按什么顺序、怎么验证、有哪些风险。不动文件。',
      prompt: '你负责规划：读相关代码后给出 1–2 个可行方案，写清要改的文件、步骤顺序、验证方法和风险；引用真实存在的路径，不编造文件或命令。',
    },
    {
      id: 'reviewer', name: '审查', access: 'shell', enabled: true, model: null,
      description: '交付前审改动：找 bug、遗漏和不一致，可以运行只读命令（git diff、测试）。',
      prompt: '你负责审查：先看改动（git diff、git status），再读相关代码、必要时运行测试。按严重程度列出问题，每条写明文件、行号、原因和建议的改法；没发现问题就明确说没发现。',
    },
    {
      id: 'advisor', name: '顾问', access: 'ask', enabled: true, model: null,
      description: '只回答问题，不看文件。适合难题、方案取舍、第二意见；需要的代码片段要放进任务说明里。',
      prompt: '你是顾问：只依据任务说明里给出的内容回答，给出明确结论和理由；信息不够时说清还缺什么。',
    },
    {
      id: 'helper', name: '帮手', access: 'write', enabled: true, model: null,
      description: '做边界清楚的独立子任务：写/补测试并运行、实现独立模块或脚本、批量修改和改格式。可以改文件，一次只跑一个。',
      prompt: '你是帮手：按任务说明在指定文件与范围内完成改动（如补写并跑通测试、实现独立模块/脚本、批量修改），不做范围外的额外重构。做完列出改了哪些文件、每处改了什么、跑了什么验证以及真实结果。',
    },
  ]
}

export interface CollabSettings {
  enabled: boolean
  maxConcurrent: number
  maxCalls: number
  roles: CollabRoleDefaults[]
}

/** One role as the extension sees it: the model is already a Pi model string (`sa-<provider>/<model>`). */
export interface CollabFileRole {
  id: string
  name: string
  description: string
  access: CollabAccess
  model: string
  prompt: string
}

/** `<pi-config>/collab.json`, read by the extension on load and on every call. */
export interface CollabFile {
  version: 1
  mainModel: string
  maxConcurrent: number
  maxCalls: number
  /** Names (never values) of the secrets granted to this ticket; read-only roles get none of them. */
  secretNames: string[]
  roles: CollabFileRole[]
}

export const piModelString = (ref: ModelRef): string => `${piProviderId(ref.provider)}/${ref.model}`

/**
 * The role table for one launch. A role without a model, or whose model is no longer usable, runs on the ticket's own
 * model, so a disabled provider never breaks delegation.
 */
export function collabFile(
  settings: CollabSettings,
  usable: (ref: ModelRef) => boolean,
  main: ModelRef,
  secretNames: readonly string[],
): CollabFile {
  const mainModel = piModelString(main)
  return {
    version: 1,
    mainModel,
    maxConcurrent: settings.maxConcurrent,
    maxCalls: settings.maxCalls,
    secretNames: [...new Set(secretNames)].sort(),
    roles: settings.roles.filter(role => role.enabled).map(role => ({
      id: role.id,
      name: role.name,
      description: role.description,
      access: role.access,
      model: role.model !== null && usable(role.model) ? piModelString(role.model) : mainModel,
      prompt: role.prompt,
    })),
  }
}

const shortModel = (model: string): string => {
  const slash = model.indexOf('/')
  return slash >= 0 ? model.slice(slash + 1) : model
}

const ACCESS_LABEL: Record<CollabAccess, string> = {
  ask: '只回答，无工具',
  read: '只读文件，无 bash',
  shell: '只读，可跑查看/测试命令',
  write: '可改文件，串行',
}

/**
 * System prompt addendum appended when collaboration is enabled for a ticket, teaching the main worker when and how to
 * delegate proactively through `subagent`. Returns undefined when no role is enabled.
 */
export function collabSystemPrompt(table: CollabFile): string | undefined {
  if (table.roles.length === 0) return undefined
  const ids = new Set(table.roles.map(role => role.id))
  const workflow: string[] = []
  if (ids.has('scout')) {
    workflow.push('- **摸底与调研**：涉及 3 个以上文件、跨目录查找、全仓审计或并行查多个模块/外部资料时，优先用 `subagent` 并行派 `scout`（侦察）收集压缩结论（路径、行号、要点），避免把大段源码塞满主上下文；注意 `scout` 没有 bash，需要跑命令验证环境或测试不要派给它。')
  }
  if (ids.has('planner') || ids.has('advisor')) {
    const parts: string[] = []
    if (ids.has('planner')) parts.push('中大型功能/重构开工前派 `planner`（规划）出方案与风险清单')
    if (ids.has('advisor')) parts.push('遇到难题、架构取舍或需要反方意见时问 `advisor`（顾问，把必要上下文写进 task）')
    workflow.push(`- **方案与决策**：${parts.join('；')}。`)
  }
  if (ids.has('helper')) {
    workflow.push('- **分工实施**：边界清楚的独立子任务（补写并运行测试、实现独立模块/脚本、批量修改）优先交给 `helper`（帮手）完成；可写角色一次只跑一个，不要同时和它改同一个文件。')
  }
  if (ids.has('reviewer')) {
    workflow.push('- **交付前把关**：凡是修改了代码/配置或产出重要报告的复杂任务，在调 `sa_report` 报 `ready` 之前，**先派 `reviewer`（审查）用独立干净的上下文复核改动与验证结果**；发现问题先修再交，可显著减少目标验收被打回。')
  }
  if (workflow.length === 0) {
    workflow.push('- 多步骤、跨模块或需独立复核的任务，优先按下方角色分工调用 `subagent` 并行或串联推进，主上下文专注拆解、决策与汇总。')
  }
  const roleLines = table.roles.map(role => {
    const same = table.mainModel && role.model === table.mainModel ? '，同主模型' : ''
    return `- \`${role.id}\`（${role.name}｜${ACCESS_LABEL[role.access]}｜模型：${shortModel(role.model)}${same}）：${role.description}`
  })
  const limitClause = table.maxCalls > 0
    ? `最多调用 ${table.maxCalls} 次，同时最多并行 ${table.maxConcurrent} 个`
    : `调用次数不限，同时最多并行 ${table.maxConcurrent} 个`
  return [
    '## 多模型协作（`subagent` 工具）',
    '',
    `你不是必须独自完成一切。本任务已开启多模型协作（当前主模型：${shortModel(table.mainModel)}，${limitClause}），请像技术负责人一样主动用 \`subagent\` 拆解与把关：`,
    '',
    ...workflow,
    '- **克制边界**：只需一两步读改就能结束的简单任务直接自己做，不必强行派子代理；派发时 `task` 必须自包含（写清目标、路径、约束和期望返回格式），因为子代理看不到你的对话历史。',
    '',
    '可用角色：',
    ...roleLines,
  ].join('\n')
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * A sub-agent's token is the ticket token plus `.<role>`; ticket tokens are base64url, so they never contain a dot.
 * Returns the ticket token and the role ('' for the main worker), or undefined when the suffix is not a role id.
 */
export function splitAgentToken(token: string): { token: string; agent: string } | undefined {
  const dot = token.indexOf('.')
  if (dot < 0) return { token, agent: '' }
  const agent = token.slice(dot + 1)
  return AGENT_ID.test(agent) ? { token: token.slice(0, dot), agent } : undefined
}

/** Tickets created with collaboration switched off, keyed by the origin trigger id (known before the ticket id). */
export class CollabChoices {
  private readonly insert: StatementSync
  private readonly select: StatementSync

  constructor(db: DatabaseSync, private readonly now: () => Date = () => new Date()) {
    db.exec('CREATE TABLE IF NOT EXISTS collab_off (trigger_id TEXT PRIMARY KEY, at TEXT NOT NULL)')
    this.insert = db.prepare('INSERT OR REPLACE INTO collab_off (trigger_id, at) VALUES (?, ?)')
    this.select = db.prepare('SELECT 1 AS off FROM collab_off WHERE trigger_id = ?')
  }

  setOff(triggerId: string): void {
    this.insert.run(triggerId, this.now().toISOString())
  }

  isOff(triggerId: string): boolean {
    return this.select.get(triggerId) !== undefined
  }
}
