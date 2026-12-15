/**
 * 多引擎品牌元数据与工具语义分类（供工作台与 Ghosyn 悬浮宠物共享，保持颜色与中文标签一致）。
 */

export interface EngineMetaInfo {
  label: string
  short: string
  color: string
  hint: string
}

export const ENGINE_META: Record<string, EngineMetaInfo> = {
  'claude-code': { label: 'Claude Code', short: 'Claude', color: '#E08B5B', hint: '复杂架构、多文件开发与深度推理' },
  codex: { label: 'Codex', short: 'Codex', color: '#34C782', hint: '快速定点修复、单测补全与代码审查' },
  agy: { label: 'Antigravity (AGY)', short: 'AGY', color: '#38BDF8', hint: 'Google Antigravity 代理引擎，支持深度规划与全权限执行' },
  pi: { label: 'Pi（宿主机）', short: 'Pi', color: '#6B9EFF', hint: '宿主机原生 Pi，共用开发编译环境与完整 MCP' },
  opencode: { label: 'OpenCode', short: 'OpenCode', color: '#A78BFA', hint: '开源多模型 CLI 编程助手' },
  script: { label: '0 Token 脚本', short: '脚本', color: '#9B968D', hint: '零模型费用的确定性校验脚本' },
}

export type ToolCategory = 'term' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'diff' | 'mcp' | 'other'

export const TOOL_SPEC: Record<string, { label: string; cat: ToolCategory }> = {
  bash: { label: '执行命令', cat: 'term' },
  Bash: { label: '执行命令', cat: 'term' },
  run_command: { label: '执行命令', cat: 'term' },
  read: { label: '读取文件', cat: 'read' },
  Read: { label: '读取文件', cat: 'read' },
  read_file: { label: '读取文件', cat: 'read' },
  view_file: { label: '读取文件', cat: 'read' },
  write: { label: '写入文件', cat: 'edit' },
  Write: { label: '写入文件', cat: 'edit' },
  write_file: { label: '写入文件', cat: 'edit' },
  write_to_file: { label: '写入文件', cat: 'edit' },
  edit: { label: '修改文件', cat: 'edit' },
  Edit: { label: '修改文件', cat: 'edit' },
  edit_file: { label: '修改文件', cat: 'edit' },
  replace_file_content: { label: '修改文件', cat: 'edit' },
  multi_replace_file_content: { label: '批量修改', cat: 'edit' },
  sed_file: { label: '修改文件', cat: 'edit' },
  notebook_edit: { label: '修改笔记本', cat: 'edit' },
  MultiEdit: { label: '批量修改', cat: 'edit' },
  file_change: { label: '文件变更', cat: 'diff' },
  Grep: { label: '内容检索', cat: 'search' },
  grep: { label: '内容检索', cat: 'search' },
  grep_search: { label: '内容检索', cat: 'search' },
  Glob: { label: '文件查找', cat: 'search' },
  glob: { label: '文件查找', cat: 'search' },
  find: { label: '文件查找', cat: 'search' },
  find_by_name: { label: '文件查找', cat: 'search' },
  ls: { label: '目录浏览', cat: 'search' },
  list_dir: { label: '目录浏览', cat: 'search' },
  subagent: { label: '协作子代理', cat: 'agent' },
  Agent: { label: '协作子代理', cat: 'agent' },
  Task: { label: '协作子代理', cat: 'agent' },
  invoke_subagent: { label: '协作子代理', cat: 'agent' },
  web_search: { label: '联网检索', cat: 'web' },
  WebSearch: { label: '联网检索', cat: 'web' },
  search_web: { label: '联网检索', cat: 'web' },
  web_fetch: { label: '网页读取', cat: 'web' },
  WebFetch: { label: '网页读取', cat: 'web' },
  read_url_content: { label: '网页读取', cat: 'web' },
  mcp: { label: '外部工具', cat: 'mcp' },
  call_mcp_tool: { label: '外部工具', cat: 'mcp' },
}

export const CAT_BADGE_NAME: Record<ToolCategory, string> = {
  read: '读',
  edit: '改',
  diff: '变更',
  term: '命令',
  search: '搜',
  web: '联网',
  agent: '子代理',
  mcp: 'MCP',
  other: '操作',
}

/** 根据引擎 ID 获取统一名称与品牌色（默认回落到 pi，未知引擎优雅兜底）。 */
export function engineMeta(runnerId?: string): EngineMetaInfo {
  const key = (runnerId || 'pi').trim().toLowerCase()
  if (ENGINE_META[key]) return ENGINE_META[key]!
  return {
    label: runnerId || key,
    short: runnerId || key,
    color: '#9B968D',
    hint: '已注册执行器',
  }
}

/** 将引擎底层工具名归类为语义类别与中文短标签。 */
export function classifyTool(tool?: string): { label: string; cat: ToolCategory } {
  const raw = (tool || '').trim()
  if (!raw) return { label: '工具调用', cat: 'other' }
  if (TOOL_SPEC[raw]) return TOOL_SPEC[raw]!
  const lower = raw.toLowerCase()
  if (TOOL_SPEC[lower]) return TOOL_SPEC[lower]!
  if (raw.startsWith('mcp:') || raw.startsWith('mcp__')) return { label: raw.replace(/^mcp[:_]+/, 'MCP · '), cat: 'mcp' }
  if (lower.includes('mcp')) return { label: '外部工具', cat: 'mcp' }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('exec') || lower.includes('cmd')) return { label: '执行命令', cat: 'term' }
  if (lower.includes('read') || lower.includes('view')) return { label: '读取文件', cat: 'read' }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) return { label: '修改文件', cat: 'edit' }
  if (lower.includes('grep') || lower.includes('glob') || lower.includes('search') || lower.includes('find')) return { label: '内容检索', cat: 'search' }
  if (lower.includes('web') || lower.includes('fetch') || lower.includes('http')) return { label: '联网检索', cat: 'web' }
  if (lower.includes('agent') || lower.includes('task')) return { label: '协作子代理', cat: 'agent' }
  if (lower.includes('diff')) return { label: '文件变更', cat: 'diff' }
  return { label: raw, cat: 'other' }
}

/** 从工单/步骤标题或引擎名猜测标准引擎 ID，用于为悬浮宠物轨道精准着色。 */
export function normalizeEngineId(raw?: string): string | undefined {
  const v = (raw || '').trim().toLowerCase()
  if (!v) return undefined
  if (v === 'claude-code' || v === 'claude' || v.includes('claude')) return 'claude-code'
  if (v === 'codex' || v.includes('codex')) return 'codex'
  if (v === 'agy' || v.includes('antigravity')) return 'agy'
  if (v === 'opencode' || v.includes('opencode')) return 'opencode'
  if (v === 'script' || v.includes('脚本')) return 'script'
  if (v === 'pi' || v.startsWith('pi')) return 'pi'
  return undefined
}
