/** 只认当前用户单独提出的登记请求；不从聊天历史、待办、工具参数补写描述。 */
const REGISTER_ISSUE = /^(?:请|麻烦|请你|帮我|请帮我|麻烦你|麻烦帮我|给我)?\s*(?:登记|记录|记下|收录|添加)(?:下|一下)?(?:一条|一个|一项|这个|这条|以下)?\s*(?:Ghosyn\s*)?系统(?:问题|故障|异常|缺陷|bug)(?:\s*[:：，,]\s*|\s+)(.+)$/iu
const AMBIGUOUS = /[“”‘’「」『』"'<>《》\x60？?\r\n\u2028\u2029]|(?:如果|假设|假如|要是|例如|比如|举例|翻译|引用|转述|假装|不用|暂不|先不|不要|不必|无需|别再|取消|撤销|算了|别记|别登|别保存|不记录|不登记|不保存|不记了|不要记|勿记|勿登|勿保存|不允许|并发送|然后发|并上传|请发送|转发给)/u

export function explicitIssueDescription(message: string): string | undefined {
  const text = message.trim()
  if (text.length > 560 || AMBIGUOUS.test(text)) return undefined
  const description = REGISTER_ISSUE.exec(text)?.[1]?.trim()
  return description && description.length <= 240 ? description : undefined
}

export function asksForIssueSummary(message: string): boolean {
  if (/[“”‘’「」『』"'\x60\r\n]|不要|不必|别查|无需|翻译|改写|润色|假如|如果|假设|比如|例如|开发|重构|设计|加个|新增功能|写代码/u.test(message)) return false
  return /(?:系统问题(?:汇总|总结|清单|列表|统计|记录|台账)|(?:查看|查询|列出|还有|总结|统计|汇总|整理|查一下|看看|有哪些|多少|最近|待修复|未解决).{0,16}系统(?:问题|异常|故障|缺陷|bug)|系统(?:问题|异常|故障|缺陷|bug).{0,12}(?:多少|哪些|几条|几种|未解决|待修复))/iu.test(message)
}
