export interface SystemIssue {
  id: number
  source: 'user' | 'system'
  kind: string
  description: string
  count: number
  firstAt: string
  lastAt: string
  resolved: boolean
}

export interface SystemIssuePage {
  items: SystemIssue[]
  open: number
  resolved: number
}
