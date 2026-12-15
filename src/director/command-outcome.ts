/**
 * 宿主机命令与运维工具执行结果识别器：
 *
 * 解决批量脚本/复合命令返回退出码 0 但 stdout/stderr 中实际包含部分失败
 * （例如 `FAIL clone ...`、`Host key verification failed`、`command not found`、`致命错误：无法读取远程仓库`）
 * 时被误判为「✅ 已执行」且不触发 SA助手自愈的问题（向后兼容历史日志输出模式匹配）。
 */

export interface CommandInspectResult {
  ok: boolean
  partialFailure: boolean
  reasons: string[]
}

export interface ToolFailureResult {
  failed: boolean
  partialFailure: boolean
  reasons: string[]
}

const BENIGN_LINE_RE = /(?:"ok"\s*:\s*true|\b0\s+(?:failed|errors?|warnings?)\b|\b(?:failed|errors?)\s*[:=]\s*0\b)/i

const LINE_FAIL_PREFIX_RE = /^(?:\[?(?:FAIL|ERROR|FATAL)\]?(?:[:\s]|$)|fatal:|致命错误[：:]|Traceback \(most recent call last\):|npm ERR!|ERR_PNPM_[A-Z0-9_]+|UnhandledPromiseRejection)/i

const HIGH_CONFIDENCE_ERR_RE = /(?:Host key verification failed|Permission denied \(publickey|Could not read from remote repository|无法读取远程仓库|command not found|未找到命令|No space left on device|Cannot find module|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|Segmentation fault)/i

const SHELL_TOOL_NAMES = new Set([
  'host_exec',
  'ssh_exec',
  'service_control',
  'podman_action',
  'host_kill_process',
])

export function unwrapUntrustedOutput(raw: string): string {
  const trimmed = (raw ?? '').trim()
  const m = /^\[UNTRUSTED_DATA:[^\]]+\]\r?\n([\s\S]*?)\r?\n\[\/UNTRUSTED_DATA\]$/i.exec(trimmed)
  return (m ? m[1]! : trimmed).trim()
}

/**
 * 检查宿主机或 SSH 命令的真实输出与退出码。
 * - 非零退出码或超时直接判为失败；
 * - 退出码为 0 时扫描逐行输出，识别高置信度软失败/部分失败并收集原因。
 */
export function inspectCommandOutput(output: string, exitCode: number, timedOut = false): CommandInspectResult {
  const clean = unwrapUntrustedOutput(output)
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean)

  if (timedOut) {
    return {
      ok: false,
      partialFailure: false,
      reasons: ['命令执行超时被中止'],
    }
  }

  if (exitCode !== 0) {
    const matched = lines.filter(l => !BENIGN_LINE_RE.test(l) && (LINE_FAIL_PREFIX_RE.test(l) || HIGH_CONFIDENCE_ERR_RE.test(l)))
    const picked = (matched.length > 0 ? matched : lines.slice(-3)).slice(0, 4).map(l => l.slice(0, 180))
    return {
      ok: false,
      partialFailure: false,
      reasons: picked.length > 0 ? picked : [`命令以非零退出码 ${exitCode} 结束`],
    }
  }

  const reasons: string[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    if (BENIGN_LINE_RE.test(line)) continue
    if (LINE_FAIL_PREFIX_RE.test(line) || HIGH_CONFIDENCE_ERR_RE.test(line)) {
      const snippet = line.slice(0, 180)
      if (!seen.has(snippet)) {
        seen.add(snippet)
        reasons.push(snippet)
        if (reasons.length >= 4) break
      }
    }
  }

  if (reasons.length > 0) {
    return {
      ok: false,
      partialFailure: true,
      reasons,
    }
  }

  return { ok: true, partialFailure: false, reasons: [] }
}

/** 统一检查任意工具执行结果（或 PendingAction 结果）是否失败或部分失败。 */
export function detectToolResultFailure(toolName: string, ok: boolean, output: string): ToolFailureResult {
  const clean = unwrapUntrustedOutput(output)

  if (!ok) {
    const inspected = inspectCommandOutput(clean, 1)
    return {
      failed: true,
      partialFailure: false,
      reasons: inspected.reasons.length > 0 ? inspected.reasons : ['工具执行返回失败'],
    }
  }

  // 检查 JSON 结构化返回中的 `ok: false` 或显式 `error` 字段
  if (clean.startsWith('{') && clean.endsWith('}')) {
    try {
      const parsed = JSON.parse(clean) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        const hasErrStr = typeof obj.error === 'string' && obj.error.trim() !== ''
        if (obj.ok === false || hasErrStr) {
          return {
            failed: true,
            partialFailure: false,
            reasons: [hasErrStr ? String(obj.error).trim().slice(0, 180) : '工具返回 ok=false'],
          }
        }
      }
    } catch { /* 非标准 JSON 则按文本检测 */ }
  }

  if (SHELL_TOOL_NAMES.has(toolName)) {
    const codeMatch = /(?:^|\n)退出码：(\d+)/.exec(clean)
    const exitCode = codeMatch ? Number(codeMatch[1]) : 0
    const timedOut = clean.includes('（已超时中止）')
    const inspected = inspectCommandOutput(clean, Number.isFinite(exitCode) ? exitCode : 0, timedOut)
    if (!inspected.ok) {
      return {
        failed: true,
        partialFailure: inspected.partialFailure,
        reasons: inspected.reasons,
      }
    }
  }

  return { failed: false, partialFailure: false, reasons: [] }
}
