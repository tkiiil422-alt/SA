/**
 * Director 的只读候选层。仅处理本地目录元数据，不连接 MCP、不读文件、不派单。
 * 动作存在、模型可见、当前调用有权执行是三个不同条件；执行仍经 precheck。
 */
import type { ExternalMcpServer } from '../admin/options.ts'
import type { RunnerRegistry } from '../executor/runner.ts'
import type { ExternalMcpTool } from '../mcp/external.ts'

type Domain = 'research' | 'files' | 'development'
export interface CapabilityAvailability {
  web: boolean
  projects: boolean
  ticketFiles: boolean
  servers: readonly Pick<ExternalMcpServer, 'id' | 'name'>[]
}

export function offlineOnly(text: string): boolean {
  return /(?:不要|禁止|不许|无需|别|不|不可|不能)(?:再|去|使用)?(?:联网|上网|外调|外传|搜索网页|调用外部)|仅用本地|只用本地|离线处理|\boffline only\b/i.test(text)
}

export function capabilityDomain(text: string): Domain | undefined {
  if (/(?:附件|报价表|本地文件|文件夹|电子表格|合并文件|整理文件|读取文件|整理文档|网盘|云盘|\b(?:files?|attachments?|pdf|xlsx?|docx|csv|excel)\b)/i.test(text)) return 'files'
  if (/(?:官网|官方(?:资料|文档|公告|来源|报价)|公开资料|查(?:一下|找|询)?资料|核实来源|调研|研究报告|联网搜索|搜一下|搜索网页|查(?:下|一下)?最新|列出处|附(?:上)?(?:来源|出处)|\b(?:research|web_search|web search)\b)/i.test(text)) return 'research'
  if (/(?:源码|源代码|代码库|项目文件|代码结构|项目结构|查看代码|代码审查|审查代码|开发查询|仓库文件|\b(?:development|repository|codebase)\b)/i.test(text)) return 'development'
  return undefined
}

/** 只识别紧邻执行器名的明确指令；否定是排除项，绝不能反过来成为默认选择。 */
export function runnerIntent(text: string): { required?: string; excluded: ReadonlySet<string> } {
  const excluded = new Set<string>()
  let required: string | undefined
  let lastExclusion = -1
  // 先定位完整名字，再看动作前的限定词，避免「不要使用」从尾部的「用」重新命中。
  const names = /(?<![\w.-])(?:codex|claude(?:[ \t]+|-)?code|pi(?:-cli)?|opencode|agy|script)(?![\w-]|\.\w)/gi
  for (const match of text.matchAll(names)) {
    const id = match[0].toLowerCase().replace(/^claude[ \t-]*code$/, 'claude-code').replace(/^pi-cli$/, 'pi')
    const left = text.slice(Math.max(0, match.index - 64), match.index)
    const verb = left.match(/(?:使用|指定|改交给|改派给|交给|派给|交由|派发给|切换到|切到|改用|改成|改为|换用|换成|调用|选用|用|让|由)\s*$/)
    const before = verb ? left.slice(0, verb.index) : left
    const negated = /(?:不要|不许|不允许|不准|不是|禁止|不能|不可|无需|不必|不想|避免|停止|请勿|勿|禁|(?<![分特区识])别|(?<!要)不)(?:\s*(?:再|继续|直接|默认|优先|给我|去)){0,2}\s*(?:(?:把|将)(?:这个|当前|本次)?(?:任务|工单))?\s*$/.test(before)
    const moreExcluded = lastExclusion >= 0 && /^\s*(?:、|或|或者|和|以及|\/)\s*$/.test(text.slice(lastExclusion, match.index))
    if (negated || moreExcluded) {
      excluded.add(id)
      lastExclusion = match.index + match[0].length
      if (required === id) required = undefined
      continue
    }
    lastExclusion = -1
    if (!verb) continue
    // 普通「用 A 开发，让 B 复查」保持首选 A；只有明确改口才替换或撤销排除。
    const correction = /^(?:改|换|切)/.test(verb[0]) || /(?:还是|最终|改为|更正|不对)[，,:：\s]*$/.test(before)
    if (correction) excluded.delete(id)
    if ((!required || correction) && !excluded.has(id)) required = id
  }
  return { required, excluded }
}

export function requestedRunner(text: string): string | undefined {
  return runnerIntent(text).required
}

/** resolve() 会回退到 Pi，故显式约束必须精确查 get。未挂注册表的旧宿主仍由原宿主校验。 */
export function runnerRestriction(registry: RunnerRegistry | undefined, id: string): string | undefined {
  if (!registry) return undefined
  const runner = registry.get(id)
  if (!runner || runner.available?.() === false) return '指定执行器 ' + id + ' 不可用，未派单或切换；请勿自行换用其他执行器。'
  return undefined
}

export function sourcePreference(text: string, servers: CapabilityAvailability['servers']): string | undefined {
  const id = text.match(/\bmcp\s*(?:服务)?\s*[:：/]\s*([a-z0-9_-]+)/i)?.[1]
  if (id) return id
  const alias = text.match(/(?:只用|使用|通过|在|从|用)\s*([a-z0-9_-]+)\s*(?:的\s*)?mcp\b/i)?.[1]
  if (alias) return alias
  const matches = servers.filter(s => [s.id, s.name].some(label =>
    label.length > 1 && ['从', '在', '用', '通过'].some(p => text.toLowerCase().includes(p + label.toLowerCase()))))
  return matches.length === 1 ? matches[0]?.id : undefined
}

const readVerb = /(?:^|[_-])(?:get|list|search|lookup|query|fetch|read|find|extract|inspect|describe)(?:[_-]|$)/i
const writeVerb = /(?:^|[_-])(?:create|post|send|save|upload|download|write|delete|update|edit|move|copy|merge|remove|run|exec|install|submit|publish|share|export|sync|push)(?:[_-]|$)/i
const topics = {
  research: /(?:web|search|docs?|academic|papers?|scholar|literature|research|sources?|news)/i,
  files: /(?:pdf|files?|attachments?|docs?|documents?|csv|sheets?|excel|xlsx|drive|folder)/i,
  development: /(?:repo|git|code|project|source|commit|diff|test|build)/i,
}

function relevantReadName(name: string, domain: Domain): boolean {
  const key = name.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/\./g, '_')
  return /^[\w-]{1,96}$/.test(key) && readVerb.test(key) && !writeVerb.test(key) && topics[domain].test(key)
}

/** 外部服务的工具名仅用于检索，不能证明其只读；不把远端描述拼进系统指令。 */
export function filterMcpMetadata(tools: readonly ExternalMcpTool[], text: string, serverIds: ReadonlySet<string>) {
  const domain = capabilityDomain(text)
  return tools.filter(t => serverIds.has(t.serverId) && (domain
    ? relevantReadName(t.name, domain)
    : t.name.toLowerCase().includes(text.toLowerCase()) && readVerb.test(t.name) && !writeVerb.test(t.name)))
    .slice(0, 6)
    .map(t => ({ serverId: t.serverId, toolName: t.name, requiresAuthorization: true }))
}

interface SelectionInput {
  domain: Domain
  text: string
  available: CapabilityAvailability
  pluginQueries: readonly string[]
  projectId?: string
  ticketId?: string
  serverId?: string
  offline?: boolean
}

export function selectReadCapabilities(input: SelectionInput) {
  const { domain, text, available, projectId, ticketId, serverId } = input
  const offline = input.offline || offlineOnly(text)
  const servers = offline ? [] : available.servers.filter(s => !serverId || s.id === serverId)
  const candidates: { action: string; requires: string[]; output: string }[] = []
  const add = (action: string, requires: string[], output: string) => candidates.push({ action, requires, output })
  const externalOnly = !!serverId || /\bmcp\b|网盘|云盘/i.test(text)
  let clarification: string | undefined
  if (!externalOnly) {
    if (domain === 'research' && !offline && available.web) add('web_search', ['query'], '搜索线索与网址；核对原文后再引用')
    if (domain !== 'research') {
      const ticket = ticketId && available.ticketFiles && !/项目库|项目源码/.test(text)
      if (ticket) {
        add('ticket_files', ['ticketId'], '当前工单的交付物与文件路径')
        add('ticket_read_file', ['ticketId', 'path'], '只读文本及行号')
      } else if (available.projects && (projectId || domain === 'development' || /项目库/.test(text))) {
        if (!projectId) add('projects_list', [], '定位项目 ID，同名项目需区分')
        add('project_files', ['projectId'], '源码路径')
        add('project_read_file', ['projectId', 'path'], '只读文本及行号')
      }
    }
    if (!offline && !candidates.length) {
      const plugins = input.pluginQueries.filter(name => relevantReadName(name, domain))
      if (plugins.length > 1) clarification = '有多个匹配的只读来源，需要使用哪一个？'
      for (const name of plugins.slice(0, 3)) add(name, [], '已启用的插件查询，须核对所需参数和返回来源')
    }
  }
  if (!candidates.length && servers.length) {
    if (servers.length > 1) clarification = '需要从哪个已连接的来源读取？'
    add('mcp_list_tools', ['keyword', 'serverId'], '仅查工具目录，不代表已获调用许可')
  }
  const recommended = clarification ? null : candidates[0]?.action ?? null
  const hint = !candidates.length
    ? (serverId ? '指定来源不可用，不得改用其他来源。' : '缺少可用来源或必要输入，请提供原件或连接来源；不得声称已完成。')
    : '只读候选，不是授权或执行回执。只使用当前任务的输入，保留原件，禁止将私有内容转交其他来源。'
  return {
    domain, recommended, candidates, hint,
    ...(clarification ? { clarification } : {}),
    ...(candidates[0]?.action === 'mcp_list_tools' ? { serverIds: servers.map(s => s.id) } : {}),
  }
}
