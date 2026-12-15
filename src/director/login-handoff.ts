import { offlineOnly } from './capability-selection.ts'

export const privateLogin = '账号密码仅在核对域名后的「登录保险箱」或网站本身填写；验证码只在网站输入。不要把网站或 SSH 凭据发到聊天。'
export const loginHelp = '还没有核实目标账户的状态。请在已登录的网页控制台打开私人对话或当前绑定的微信私聊，点「专用浏览器 → 打开网站」，输入你确认的 HTTPS 登录入口，必要时点「我来接管」。若没有面板，请检查「个人浏览器」和 SA_BROWSER_ORIGINS。登录后点「交还助手」，再告诉我继续。' + privateLogin
export const handoffMessage = '个人浏览器已暂停，等待你操作。若出现「网站登录」弹窗，请先核对域名，再选择是否保存并登录。也可在专用窗口或已启用的远程画面里亲自登录和验证。完成后点「交还助手」，再告诉我继续。' + privateLogin

const urlsIn = (text: string) => text.match(/https?:\/\/[^\s，。！？；、）】）》」“”‘’"'<>]+/gi) ?? []
const secretWords = /(?:密码|口令|验证码|动态码|登录信息|(?:登录|认证|SSH|账号|后台|网站|账户|服务器|身份|管理台)\s*凭[证据]|私钥|令牌|密钥|账号及密码|帐密|账密|password|passcode|credentials?|otp\b|private key|verification code|one.time code)/i
export function loginContext(text: string) {
  return secretWords.test(text) || /登录|登陆|接管|开通|服务器|账号|账户|面板|https?:\/\/|浏览器|网页|\b(?:ssh|vps|login|sign[ -]?in)\b/i.test(text)
}

// Sending an authenticated link to a provider is already a leak, even if navigation is refused.
export function unsafeLoginLink(text: string): boolean {
  return urlsIn(text).some(raw => {
    try {
      const url = new URL(raw)
      if (url.username || url.password) return true
      if (!/[?#]/.test(raw)) return false
      if (raw.slice(raw.search(/[?#]/)) === '?p=login') return false
      return /login|sign[-_]?in|oauth|(?:^|[?#&])(?:access_token|token|code|password|session|secret|otp|auth|key)=/i.test(raw)
        || /(?:登录|登陆|验证码|口令|密码)/.test(text)
    } catch { return false }
  })
}

export function noBrowserNavigation(text: string) {
  return offlineOnly(text) || /(?:不要|请勿|禁止|不用|不需要|别|无需|不要再|先别|不能)(?:再|帮我|直接|去|主动|自动|尝试|用浏览器)?(?:打开|登录|登陆|访问|跳转|连接|联网)|如何登录|怎么登录|(?:解释|翻译|复述|示例|假设|假如|如果|仅分析|只分析|分析链接|安全性|钓鱼)|\b(?:do not|don't|never)\s+(?:open|visit|log in|navigate)/i.test(text)
}

/** Only an explicit instruction plus one literal current-turn address, never a
 * model suggestion, search result, redirect from a previous task or historical link. */
export function explicitLoginEntry(text: string): string | undefined {
  if (noBrowserNavigation(text) || unsafeLoginLink(text)) return
  const sites = urlsIn(text)
  if (sites.length !== 1) return
  const address = sites[0]!
  const instruction = text.replace(address, '')
  const checkStatus = /(?:核实|确认|查看|检查|查询|看下|看一下|查下|查一下|查查|看看)/.test(instruction)
    && /(?:服务器|开通|订单|主机|实例|账户|账号|控制面板|VPS)/i.test(instruction)
  const requested = /(?:打开|进入|访问|帮我登录|帮我登陆|登录到|让我登录|我来登录|让我接管|^登录|^登陆|请登录|请登陆|\b(?:open|visit|log in|sign in)\b)/i.test(instruction)
  if (!checkStatus && !requested) return
  try {
    const url = new URL(address)
    const allowHttp = process.env.SA_BROWSER_ALLOW_HTTP === '1'
    if ((url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) || url.username || url.password || url.hash
      || (/[?#]/.test(address) && address.slice(address.search(/[?#]/)) !== '?p=login')) return
    const loginPath = url.search === '?p=login' || /\/(?:login|log-in|signin|sign-in)(?:\.(?:php|html?))?\/?$/i.test(url.pathname)
    if (loginPath || checkStatus || /登录|登陆/.test(instruction)) return address
  } catch { /* invalid user link; never guess another address */ }
}

const explicitChatSolicitation = /(?:发给|发我|给我|交给我|告诉我|贴[到给]|发到(?:这里|聊天|微信|群)|传给|分享给|私信|send\s+(?:me|to\s+me)|give\s+me|tell\s+me|share\s+with\s+me|paste\s+here)/i
const vaultStoreSolicitation = /(?:密钥库|保险库|凭据库).{0,24}(?:存[入到]|录入|放[到进]|告诉)|(?:存[入到]|录入|放[到进]).{0,16}(?:密钥库|保险库|凭据库)/i
const localOrSiteAuthContext = /(?:opencode|claude|codex|gh\s+auth|auth\s+login|auth\.json|\.env|\bcli\b|终端|命令行|宿主机|本机|环境变量|专用窗口|网站|官网|登录页|浏览器|网页|密码框|授权页|授权链接|oauth|provider|服务商|弹窗)/i
const directSolicitationVerb = /(?:请|麻烦|先)?(?:提供|回复|输入|填入|提交|粘贴|需要你(?:把|将|提供|输入|回复|粘贴)?|索要|provide|supply|need\s+your)/i

/** 仅拦截明确要求将凭据发到聊天或交给系统代填的句子，避免误杀本机 CLI/终端/官网登录指导。 */
export function asksForLoginSecret(text: string): boolean {
  if (!secretWords.test(text)) return false
  const sentences = text.split(/[。！？；;\n]|\.\s/)
  for (const sentence of sentences) {
    const clauses = sentence.split(/(?:但(?:是)?|而是|改为|或者|也可以|或是|也可|but|instead)/i)
    for (const raw of clauses) {
      const part = raw.replace(/[*_~：:]/g, '').trim()
      if (!secretWords.test(part)) continue
      if (/(?:不要|请勿|不必|无需|不用|不需要|切勿|别把|别发|禁止|不能|不会|不应|不可以|不是让你|并非让你|do not|never|don't)[^，,]{0,48}(?:发|给|传|告诉|分享|索要|询问|提供|泄露|粘贴|输入|提交|要求|send|share|provide|paste|ask)/i.test(part)) {
        continue
      }
      if (explicitChatSolicitation.test(part) || vaultStoreSolicitation.test(part)) return true
      if (localOrSiteAuthContext.test(part)) continue
      if (directSolicitationVerb.test(part)) return true
    }
  }
  return false
}

