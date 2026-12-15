/**
 * 目标验收命令在本地工单工作区执行。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { CommandResult, CommandRunner, GoalFile } from './service.ts'

const OUT_CHARS = 20_000
const TAIL_CHARS = 2_000

interface Ran { code: number; out: string; ms: number; timedOut: boolean }

/** Kills a process and everything it started: the process group on POSIX, `taskkill /T` on Windows. */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill('SIGKILL'))
    } catch {
      child.kill('SIGKILL')
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

/** Runs to completion and never rejects. Without `args` the file is a shell command line. */
function runProcess(file: string, args: string[] | undefined, opts: { cwd?: string; env?: Record<string, string>; timeoutMs: number }): Promise<Ran> {
  const started = Date.now()
  return new Promise(resolve => {
    let out = ''
    let timedOut = false
    let done = false
    let timer: NodeJS.Timeout | undefined
    const finish = (code: number): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve({ code, out, ms: Date.now() - started, timedOut })
    }
    let child: ChildProcess
    // Its own process group on POSIX, so a timeout can kill what the shell started, not only the shell.
    const detached = process.platform !== 'win32'
    try {
      child = args === undefined
        ? spawn(file, { cwd: opts.cwd, env: opts.env, shell: true, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn(file, args, { cwd: opts.cwd, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      out = error instanceof Error ? error.message : String(error)
      finish(127)
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      // A grandchild can hold the pipes open for a moment after the kill; answer now instead of waiting for it.
      finish(124)
    }, opts.timeoutMs)
    const feed = (chunk: Buffer): void => {
      out += chunk.toString('utf8')
      if (out.length > OUT_CHARS) out = out.slice(-OUT_CHARS)
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', error => {
      out += error.message
      finish(127)
    })
    child.on('close', code => finish(timedOut ? 124 : code ?? 1))
  })
}

const tailOf = (text: string): string => {
  const trimmed = text.replace(/\s+$/, '')
  return trimmed.length <= TAIL_CHARS ? trimmed : `…${trimmed.slice(-TAIL_CHARS)}`
}

/** Runs the command through the shell in the ticket's workspace directory on this machine. */
export function localRunner(workspace: (ticketId: string) => string | { cwd: string; env: Record<string, string> }): CommandRunner {
  return async (ticketId, command, timeoutSec): Promise<CommandResult> => {
    let target: ReturnType<typeof workspace>
    try {
      target = workspace(ticketId)
      // Explicit scoped launchers already validated the directory: never recreate a vanished project.
      if (typeof target === 'string') mkdirSync(target, { recursive: true })
    } catch {
      return { command, code: 127, ms: 0, tail: '任务工作目录或验收环境不可用，未执行命令' }
    }
    const launch = typeof target === 'string' ? { cwd: target } : target
    const ran = await runProcess(command, undefined, { ...launch, timeoutMs: timeoutSec * 1000 })
    const note = ran.timedOut ? `\n（超过 ${timeoutSec} 秒，已停止）` : ''
    return { command, code: ran.code, ms: ran.ms, tail: tailOf(`${ran.out}${note}`) }
  }
}

/** Files and git state of the ticket's workspace on this host machine, for AI acceptance judge. */
export function localContext(
  workspace: (ticketId: string) => string | { cwd: string; outputDir?: string },
): (ticketId: string) => Promise<string> {
  return async ticketId => {
    let cwd: string
    let outputDir: string | undefined
    try {
      const target = workspace(ticketId)
      cwd = realpathSync(typeof target === 'string' ? target : target.cwd)
      if (typeof target !== 'string' && target.outputDir) outputDir = realpathSync(target.outputDir)
    } catch {
      return ''
    }
    const files: string[] = []
    const walk = (dir: string, depth: number, prefix: string): void => {
      if (files.length >= 80 || depth > 3) return
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (files.length >= 80) return
        const full = join(dir, entry.name)
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isFile()) files.push(rel)
        else if (entry.isDirectory() && depth < 3 && !SKIP_DIRS.has(entry.name)) walk(full, depth + 1, rel)
      }
    }
    walk(cwd, 1, '')
    if (outputDir && outputDir !== cwd) walk(outputDir, 1, 'output')
    const sections: string[] = []
    if (files.length > 0) sections.push(`文件（最多 80 个）：\n${files.join('\n')}`)
    if (existsSync(join(cwd, '.git'))) {
      const st = await runProcess('git', ['-C', cwd, 'status', '--short'], { timeoutMs: 8000 })
      if (st.code === 0 && st.out.trim()) sections.push(`git status：\n${st.out.trim().split('\n').slice(0, 40).join('\n')}`)
      const diff = await runProcess('git', ['-C', cwd, 'diff', '--stat'], { timeoutMs: 8000 })
      if (diff.code === 0 && diff.out.trim()) sections.push(`git diff --stat：\n${diff.out.trim().split('\n').slice(-20).join('\n')}`)
    }
    return sections.join('\n\n').slice(0, 6000)
  }
}

/** Bytes of one named file the judge sees, and of all of them together. */
export const FILE_BYTES = 12_000
export const FILES_BYTES = 40_000
/** A bare name (`README.md`) matches files this deep, at most this many per name. */
const NAME_DEPTH = 4
const PER_NAME = 3
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv'])

/** Turns what was read into the judge's files, within the per-file and total byte limits. */
export function goalFiles(read: { path: string; size: number; head: Buffer }[]): GoalFile[] {
  const files: GoalFile[] = []
  let total = 0
  for (const item of read) {
    if (files.some(file => file.path === item.path)) continue
    const room = Math.min(FILE_BYTES, FILES_BYTES - total)
    if (room <= 0) break
    const head = item.head.subarray(0, room)
    total += head.length
    if (head.includes(0)) {
      files.push({ path: item.path, size: item.size, text: '', truncated: false, binary: true })
      continue
    }
    files.push({ path: item.path, size: item.size, text: head.toString('utf8'), truncated: item.size > head.length })
  }
  return files
}

/** Reads the named files from the ticket's workspace on this machine; links are skipped and nothing outside it is read. */
export function localFiles(
  workspace: (ticketId: string) => string | { cwd: string; outputDir: string; mode?: string },
): (ticketId: string, names: string[]) => Promise<GoalFile[]> {
  return async (ticketId, names) => {
    let root: string
    let output: string | undefined
    let projectAlias = false
    try {
      const target = workspace(ticketId)
      root = realpathSync(typeof target === 'string' ? target : target.cwd)
      if (typeof target !== 'string') {
        output = realpathSync(target.outputDir)
        projectAlias = target.mode === 'copy' || target.mode === 'worktree' || target.mode === 'direct'
      }
    } catch {
      return []
    }
    const inside = (base: string, path: string): boolean => path === base || path.startsWith(base + sep)
    const found: Array<{ full: string; label: string }> = []
    const regular = (base: string, full: string): boolean => {
      try {
        return lstatSync(full).isFile() && inside(base, realpathSync(full))
      } catch {
        return false
      }
    }
    const search = (dir: string, name: string, depth: number, hits: string[]): void => {
      if (hits.length >= PER_NAME) return
      let entries: Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (hits.length >= PER_NAME) return
        const full = join(dir, entry.name)
        if (entry.isFile() && entry.name === name) hits.push(full)
        else if (entry.isDirectory() && depth < NAME_DEPTH && !SKIP_DIRS.has(entry.name)) search(full, name, depth + 1, hits)
      }
    }
    for (const name of names) {
      // On host Pi the output area belongs to this ticket, not to the direct/custom project.
      const explicitOutput = output !== undefined && name.startsWith('output/')
      const base = explicitOutput ? output! : root
      const path = explicitOutput ? name.slice(7) : projectAlias ? name.replace(/^project\//, '') : name
      const add = (dir: string, full: string, prefix: string): void => {
        if (inside(dir, full) && regular(dir, full)) found.push({ full, label: prefix + relative(dir, full).split(sep).join('/') })
      }
      if (name.includes('/')) {
        add(base, resolve(base, path), explicitOutput ? 'output/' : '')
        continue
      }
      const hits: string[] = []
      search(root, name, 1, hits)
      for (const hit of hits) add(root, hit, '')
      if (output && hits.length === 0) {
        search(output, name, 1, hits)
        for (const hit of hits) add(output, hit, 'output/')
      }
    }
    const read: { path: string; size: number; head: Buffer }[] = []
    for (const { full, label } of found) {
      try {
        const size = statSync(full).size
        const fd = openSync(full, 'r')
        try {
          const head = Buffer.alloc(Math.min(size, FILE_BYTES))
          const n = readSync(fd, head, 0, head.length, 0)
          read.push({ path: label, size, head: head.subarray(0, n) })
        } finally {
          closeSync(fd)
        }
      } catch { /* gone meanwhile */ }
    }
    return goalFiles(read)
  }
}
