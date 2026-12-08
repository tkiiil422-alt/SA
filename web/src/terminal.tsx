import { useEffect, useRef, useState } from 'react'
import { post } from './api'
import { usePoll } from './hooks'
import { Icon } from './icons'
import { copyText, toast } from './ui'

interface TerminalEntry {
  id: number
  at: string
  target: 'host' | 'container'
  container?: string
  cwd: string
  command: string
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  requestError?: boolean
}

const PRESETS: Array<{ label: string; cmd: string }> = [
  { label: '系统与磁盘', cmd: 'uname -a && df -h && free -h' },
  { label: 'SuperAgent 服务状态', cmd: 'systemctl --user status superagent.service --no-pager -l | head -n 30' },
  { label: '最近服务日志', cmd: 'journalctl --user -u superagent.service -n 40 --no-pager' },
  { label: 'Podman 容器', cmd: 'podman ps -a' },
  { label: '监听端口', cmd: 'ss -tlnp 2>/dev/null || netstat -tlnp 2>/dev/null' },
]

function formatEntryText(entry: TerminalEntry): string {
  const prefix = entry.target === 'container' ? `[podman:${entry.container || '?'}]` : `[host:${entry.cwd || '.'}]`
  const parts = [`${prefix} $ ${entry.command}`]
  if (entry.stdout) parts.push(entry.stdout)
  if (entry.stderr) parts.push(entry.stderr)
  return parts.join('\n')
}

export function TerminalPage() {
  const sys = usePoll<{ containers?: Array<{ name: string; status?: string; ticketId?: string }>; stateDir?: string }>('api/system', 10000)
  const containers = (sys.d?.containers ?? []).filter(c => c?.name)

  const [target, setTarget] = useState<'host' | 'container'>('host')
  const [container, setContainer] = useState('')
  const [cwd, setCwd] = useState('')
  const [command, setCommand] = useState('')
  const [timeoutMs, setTimeoutMs] = useState(15000)
  const [running, setRunning] = useState(false)
  const [entries, setEntries] = useState<TerminalEntry[]>([])
  const [history, setHistory] = useState<string[]>([])
  const [histIdx, setHistIdx] = useState(-1)
  const endRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (target === 'container' && containers.length > 0 && (!container || !containers.some(c => c.name === container))) {
      setContainer(containers[0]!.name)
    } else if (target === 'container' && containers.length === 0 && container) {
      setContainer('')
    }
  }, [target, container, containers])

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth' })
  }, [entries.length])

  const execCmd = async (overrideCmd?: string) => {
    const cmd = (overrideCmd ?? command).trim()
    if (!cmd || running) return
    if (target === 'container' && !container) {
      const msg = '当前没有可选择的容器，请先切回宿主机或等待任务启动'
      toast(msg, true)
      setEntries(list => [...list, {
        id: Date.now() + Math.random(),
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        target,
        cwd: '',
        command: cmd,
        ok: false,
        code: null,
        stdout: '',
        stderr: `[前置拦截] ${msg}`,
        durationMs: 0,
        timedOut: false,
        requestError: true,
      }])
      return
    }
    setRunning(true)
    if (!overrideCmd) setCommand('')
    setHistory(h => [cmd, ...h.filter(x => x !== cmd)].slice(0, 50))
    setHistIdx(-1)
    try {
      const res = await post('api/system/terminal/exec', {
        target,
        ...(target === 'container' ? { container } : {}),
        ...(target === 'host' && cwd.trim() ? { cwd: cwd.trim() } : {}),
        command: cmd,
        timeoutMs,
      })
      if (target === 'host' && !cwd && res.cwd) setCwd(res.cwd)
      setEntries(list => [...list, {
        id: Date.now() + Math.random(),
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        target,
        ...(target === 'container' ? { container } : {}),
        cwd: res.cwd || cwd || '',
        command: cmd,
        ok: Boolean(res.ok),
        code: res.code ?? null,
        stdout: String(res.stdout ?? ''),
        stderr: String(res.stderr ?? ''),
        durationMs: Number(res.durationMs ?? 0),
        timedOut: Boolean(res.timedOut),
      }])
    } catch (e: any) {
      const errMsg = String(e?.message || '命令执行失败')
      toast(errMsg, true)
      // 在输出流内联记录请求级异常，方便连续排查与复制上下文
      setEntries(list => [...list, {
        id: Date.now() + Math.random(),
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        target,
        ...(target === 'container' ? { container } : {}),
        cwd: cwd || '',
        command: cmd,
        ok: false,
        code: null,
        stdout: '',
        stderr: `[请求错误] ${errMsg}`,
        durationMs: 0,
        timedOut: false,
        requestError: true,
      }])
    } finally {
      setRunning(false)
      setTimeout(() => inputRef.current?.focus(), 20)
    }
  }

  const copyAllOutput = () => {
    if (entries.length === 0) return
    const text = entries.map(formatEntryText).join('\n\n')
    copyText(text, `已复制 ${entries.length} 条终端记录`)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void execCmd()
    } else if (e.key === 'ArrowUp' && history.length > 0) {
      e.preventDefault()
      const next = Math.min(history.length - 1, histIdx + 1)
      setHistIdx(next)
      setCommand(history[next] ?? '')
    } else if (e.key === 'ArrowDown' && histIdx >= 0) {
      e.preventDefault()
      const next = histIdx - 1
      setHistIdx(next)
      setCommand(next >= 0 ? (history[next] ?? '') : '')
    }
  }

  return (
    <div className="page page--wide">
      <header className="page-head">
        <div>
          <h1><Icon name="terminal" size={20} /> 受控调试终端</h1>
          <p className="muted">在线执行宿主机或运行中 Podman 容器的诊断命令；输出自动脱敏，所有命令全程写入审计日志</p>
        </div>
        <div className="fx fx-wrap" style={{ gap: 8 }}>
          <button className="btn btn--sm" type="button" onClick={copyAllOutput} disabled={entries.length === 0}>
            <Icon name="copy" size={14} /> 复制结果
          </button>
          <button className="btn btn--sm" type="button" onClick={() => setEntries([])} disabled={entries.length === 0}>
            清空输出
          </button>
          <button className="btn btn--sm" type="button" onClick={() => sys.reload()}>刷新容器列表</button>
        </div>
      </header>

      <div className="card" style={{ padding: 14, marginBottom: 12 }}>
        <div className="fx fx-wrap" style={{ gap: 10 }}>
          <label className="fx" style={{ gap: 6, fontSize: 13 }}>
            <span className="muted" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>执行目标</span>
            <select value={target} onChange={e => setTarget(e.target.value as 'host' | 'container')}>
              <option value="host">宿主机 Shell</option>
              <option value="container">运行中容器（Podman · {containers.length} 个）</option>
            </select>
          </label>
          <span className="wb-chip mono" data-tone={containers.length > 0 ? 'run' : undefined}>
            运行中容器 {containers.length} 个
          </span>
          {target === 'container' ? (
            <label className="fx" style={{ gap: 6, fontSize: 13, flex: '1 1 200px' }}>
              <span className="muted" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>容器</span>
              <select style={{ flex: 1, minWidth: 0 }} value={container} onChange={e => setContainer(e.target.value)}>
                {containers.length === 0
                  ? <option value="">当前无运行中容器</option>
                  : containers.map(c => <option key={c.name} value={c.name}>{c.name}{c.ticketId ? ` (${c.ticketId})` : ''}</option>)}
              </select>
            </label>
          ) : (
            <label className="fx" style={{ gap: 6, fontSize: 13, flex: '1 1 220px' }}>
              <span className="muted" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>工作目录</span>
              <input value={cwd} onChange={e => setCwd(e.target.value)} placeholder="留空使用服务默认目录" style={{ flex: 1, minWidth: 0 }} />
            </label>
          )}
          <label className="fx" style={{ gap: 6, fontSize: 13 }}>
            <span className="muted" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>超时</span>
            <select value={timeoutMs} onChange={e => setTimeoutMs(Number(e.target.value))}>
              <option value={15000}>15 秒</option>
              <option value={30000}>30 秒</option>
              <option value={60000}>60 秒</option>
            </select>
          </label>
        </div>

        {target === 'container' && containers.length === 0 && (
          <div className="term-alert" role="status">
            <span>当前没有正在运行的 Podman 任务容器（共 0 个），无法直接进入容器 Shell。</span>
            <div className="fx" style={{ gap: 6 }}>
              <button type="button" className="btn small" onClick={() => sys.reload()}>刷新检测</button>
              <button type="button" className="primary small" onClick={() => setTarget('host')}>一键切回宿主机 Shell</button>
            </div>
          </div>
        )}

        <div className="fx fx-wrap" style={{ gap: 6, marginTop: 10 }}>
          <span className="muted" style={{ fontSize: 12 }}>快捷诊断：</span>
          {PRESETS.map(p => (
            <button key={p.label} type="button" className="btn btn--sm btn--ghost" disabled={running} onClick={() => execCmd(p.cmd)}>
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="term-screen">
        {entries.length === 0 ? (
          <div className="term-empty">
            <div>SuperAgent 受控诊断终端 · 输出已自动过滤密钥库敏感值</div>
            <div style={{ opacity: 0.65, marginTop: 6 }}>在下方输入命令按 Enter 执行，支持 ↑ / ↓ 翻查历史命令。</div>
          </div>
        ) : entries.map(entry => (
          <div key={entry.id} className={`term-entry${entry.requestError ? ' is-reqerr' : ''}`}>
            <div className="term-entry__head">
              <span className="term-prompt">
                {entry.target === 'container' ? `[podman:${entry.container || '未选择'}]` : `[host:${entry.cwd || '.'}]`} $ {entry.command}
              </span>
              <span className="term-meta">
                {entry.at} · {entry.durationMs}ms ·{' '}
                <span className={entry.ok ? 'term-ok' : 'term-bad'}>
                  {entry.requestError ? '请求失败' : entry.timedOut ? 'TIMEOUT' : `exit ${entry.code ?? '?'}`}
                </span>
                {' · '}
                <button
                  type="button"
                  className="term-copybtn"
                  onClick={() => copyText(formatEntryText(entry), '已复制该条输出')}
                >
                  复制
                </button>
              </span>
            </div>
            {entry.stdout && <pre className="term-out">{entry.stdout}</pre>}
            {entry.stderr && <pre className="term-err">{entry.stderr}</pre>}
            {!entry.stdout && !entry.stderr && <div className="term-muted">（无输出）</div>}
          </div>
        ))}
        <div ref={endRef} />
      </div>

      <div className="term-bar">
        <span className="term-bar__ps1">{target === 'container' ? `${container || 'podman'} #` : '$'}</span>
        <input
          ref={inputRef}
          className="term-bar__in mono"
          value={command}
          disabled={running}
          onChange={e => setCommand(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="输入要执行的只读诊断或运维命令，按 Enter 执行…"
        />
        <button className="btn btn--primary" type="button" disabled={running || !command.trim()} onClick={() => execCmd()}>
          {running ? '执行中…' : '执行'}
        </button>
      </div>
    </div>
  )
}
