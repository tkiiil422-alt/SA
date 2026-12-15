/** 历史事件，不代表当前仍可批准；不传递原始提示、执行参数或会话标识。 */
export interface ApprovalDetails {
  status: 'requested' | 'rejected' | 'blocked' | 'invalidated' | 'succeeded' | 'failed' | 'partial' | 'unknown'
  tool?: string
  rule?: string
  reference?: string
}
