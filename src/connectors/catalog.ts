/**
 * 内置个人/办公 SaaS OAuth 连接器目录（Connectors Hub Catalog）：
 * 覆盖 Gmail、Google 日历、Google 网盘、Microsoft Outlook、Notion、Linear、Slack、GitHub。
 */

export type ConnectorCategory = 'mail' | 'calendar' | 'docs' | 'dev' | 'chat'

export interface ConnectorCatalogItem {
  id: string
  name: string
  icon: string
  category: ConnectorCategory
  description: string
  authModes: ReadonlyArray<'oauth2' | 'api_token'>
  authorizeUrl: string
  tokenUrl: string
  healthUrl: string
  healthMethod?: 'GET' | 'POST'
  defaultScopes: readonly string[]
  allowedDomains: readonly string[]
  apiBaseUrl: string
  tokenHeader: string
  tokenPrefix: string
  extraHeaders?: Record<string, string>
  setupGuide: readonly string[]
}

export const SAAS_CONNECTOR_CATALOG: readonly ConnectorCatalogItem[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    icon: '📧',
    category: 'mail',
    description: '一键接入 Google Gmail：检索邮件、读取线程摘要、草拟与发送回复。',
    authModes: ['oauth2'],
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    healthUrl: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    defaultScopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
    allowedDomains: ['gmail.googleapis.com', 'oauth2.googleapis.com'],
    apiBaseUrl: 'https://gmail.googleapis.com/gmail/v1',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    setupGuide: [
      '在 Google Cloud Console 创建 OAuth 2.0 Web 应用客户端并启用 Gmail API。',
      '将下方回调地址（Redirect URI）添加到已授权的重定向 URI 列表。',
      '填入 Client ID 与 Client Secret 后点击「一键发起 OAuth 授权」完成登录。',
    ],
  },
  {
    id: 'google-calendar',
    name: 'Google 日历',
    icon: '📅',
    category: 'calendar',
    description: '读取今日/本周日程冲突、自动创建会议提醒并与幕僚长晨报联动。',
    authModes: ['oauth2'],
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    healthUrl: 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1',
    defaultScopes: ['https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/calendar.events'],
    allowedDomains: ['www.googleapis.com', 'oauth2.googleapis.com'],
    apiBaseUrl: 'https://www.googleapis.com/calendar/v3',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    setupGuide: [
      '在 Google Cloud Console 启用 Google Calendar API。',
      '复用或新建 OAuth 2.0 Web 客户端，配置下方 Redirect URI。',
      '完成一键 OAuth 授权后，即可通过体检按钮验证日程读取权限。',
    ],
  },
  {
    id: 'google-drive',
    name: 'Google 网盘',
    icon: '📁',
    category: 'docs',
    description: '检索 Google Drive 云端文档、导出表格数据并同步至个人知识库。',
    authModes: ['oauth2'],
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    healthUrl: 'https://www.googleapis.com/drive/v3/about?fields=user',
    defaultScopes: ['https://www.googleapis.com/auth/drive.readonly'],
    allowedDomains: ['www.googleapis.com', 'oauth2.googleapis.com'],
    apiBaseUrl: 'https://www.googleapis.com/drive/v3',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    setupGuide: [
      '在 Google Cloud Console 启用 Google Drive API。',
      '配置下方回调地址，填入 Client ID 与 Client Secret 完成 OAuth PKCE 授权。',
    ],
  },
  {
    id: 'outlook',
    name: 'Microsoft Outlook / 365',
    icon: '📬',
    category: 'mail',
    description: '通过 Microsoft Graph 接入 Outlook 邮件、企业日历与待办事项。',
    authModes: ['oauth2'],
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    healthUrl: 'https://graph.microsoft.com/v1.0/me',
    defaultScopes: ['offline_access', 'User.Read', 'Mail.Read', 'Calendars.ReadWrite'],
    allowedDomains: ['graph.microsoft.com', 'login.microsoftonline.com'],
    apiBaseUrl: 'https://graph.microsoft.com/v1.0',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    setupGuide: [
      '在 Azure Entra ID 注册应用（支持个人与组织账号），添加 Web 重定向 URI。',
      '在 API 权限中勾选 User.Read、Mail.Read、Calendars.ReadWrite。',
      '填入应用 ID 与客户端密码后一键授权接入。',
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    icon: '📝',
    category: 'docs',
    description: '检索与写入 Notion 页面及数据库，自动沉淀会议纪要与项目周报。',
    authModes: ['oauth2', 'api_token'],
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    healthUrl: 'https://api.notion.com/v1/users/me',
    defaultScopes: [],
    allowedDomains: ['api.notion.com'],
    apiBaseUrl: 'https://api.notion.com/v1',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    extraHeaders: { 'Notion-Version': '2022-06-28' },
    setupGuide: [
      '方式一（极速）：在 notion.so/my-integrations 创建内部集成，直接粘贴 Internal Integration Secret（ntn_...）即可连接。',
      '方式二（OAuth）：创建 Public Integration 并配置下方 Redirect URI 完成 OAuth 授权。',
    ],
  },
  {
    id: 'linear',
    name: 'Linear',
    icon: '📐',
    category: 'dev',
    description: '查询与创建 Linear Issue、同步迭代状态并与研发工单自动关联。',
    authModes: ['oauth2', 'api_token'],
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    healthUrl: 'https://api.linear.app/graphql',
    healthMethod: 'POST',
    defaultScopes: ['read', 'write', 'issues:create'],
    allowedDomains: ['api.linear.app'],
    apiBaseUrl: 'https://api.linear.app',
    tokenHeader: 'Authorization',
    tokenPrefix: '',
    setupGuide: [
      '方式一（极速）：在 Linear Settings -> Security & access -> Personal API keys 生成密钥直接接入。',
      '方式二（OAuth）：在 Linear Settings -> API 创建 OAuth2 Application 并填入下方回调地址。',
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    icon: '💬',
    category: 'chat',
    description: '读取频道关键消息、检索历史讨论与定时推送团队晨报。',
    authModes: ['oauth2', 'api_token'],
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    healthUrl: 'https://slack.com/api/auth.test',
    healthMethod: 'POST',
    defaultScopes: ['channels:read', 'chat:write', 'users:read'],
    allowedDomains: ['slack.com', 'api.slack.com'],
    apiBaseUrl: 'https://slack.com/api',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    setupGuide: [
      '方式一（极速）：在 api.slack.com/apps 安装 Bot 到工作区后，直接填入 Bot User OAuth Token（xoxb-...）。',
      '方式二（OAuth）：填入 Client ID 与 Client Secret 并配置下方 Redirect URI 发起一键 OAuth。',
    ],
  },
  {
    id: 'github',
    name: 'GitHub',
    icon: '🐙',
    category: 'dev',
    description: '接入 GitHub OAuth / PAT：查看 PR 评审、Issue 待办、仓库动态与自动化同步。',
    authModes: ['oauth2', 'api_token'],
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    healthUrl: 'https://api.github.com/user',
    defaultScopes: ['repo', 'read:user', 'notifications'],
    allowedDomains: ['api.github.com', 'github.com'],
    apiBaseUrl: 'https://api.github.com',
    tokenHeader: 'Authorization',
    tokenPrefix: 'Bearer ',
    extraHeaders: { Accept: 'application/vnd.github+json', 'User-Agent': 'Ghosyn-Connectors/1.0' },
    setupGuide: [
      '方式一（极速）：填入 Fine-grained 或 Classic Personal Access Token（ghp_ / github_pat_）。',
      '方式二（OAuth）：在 GitHub Developer Settings 创建 OAuth App 并填入下方回调地址。',
    ],
  },
]

export function getConnectorCatalogItem(id: string): ConnectorCatalogItem | undefined {
  return SAAS_CONNECTOR_CATALOG.find(item => item.id === id)
}
