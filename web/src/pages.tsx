import { useEffect, useState } from 'react'
import { API, get, post, put, del, uploadProject } from './api'
import { usePoll, ago, money } from './hooks'
import { toast, useAction, Empty, Tabs, bytes, Sheet, Markdown, QrSvg, confirmAction, safeDecode, Loading, useMediaQuery } from './ui'
import { Icon } from './icons'
import { GoalFields, emptyGoal, goalPayload } from './goal'
import { NAV_GROUPS_ORDER, NAV_ITEMS, isNavVisible } from './nav'
import { useDisabledPlugins } from './components/AppShell'
import { SystemIssues } from './components/SystemIssues'
import { EventFeed } from './components/EventsPanel'
import { ConnectorsHub } from './components/ConnectorsHub'
import { RunnerModelSelect } from './components/RunnerModelSelect'
import { SecuritySentinelPanel } from './components/SecuritySentinelPanel'

/** Path segments after the page key, e.g. #/councils/c_1 → ['c_1']. */
const segs = () => location.hash.replace(/^#\//, '').split('?')[0]!.split('/').slice(1).map(safeDecode)
const query = () => new URLSearchParams(location.hash.split('?')[1] || '')

/* ---------- 发任务 ---------- */
export function NewTask() {
  const [text, setText] = useState(() => {
    try { return localStorage.getItem('sa-next-draft') || '' } catch { return '' }
  })
  const [model, setModel] = useState('')
  const [projectId, setProjectId] = useState(() => query().get('project') || '')
  const [projectMode, setProjectMode] = useState<'worktree' | 'copy' | 'direct'>(() => {
    const m = query().get('mode')
    return m === 'direct' ? 'direct' : m === 'copy' ? 'copy' : 'worktree'
  })
  const [runnerId, setRunnerId] = useState('pi')
  const [permissionMode, setPermissionMode] = useState('')
  const [scriptId, setScriptId] = useState('')
  const [scriptParamsText, setScriptParamsText] = useState('')
  const [secrets, setSecrets] = useState<Set<string>>(new Set())
  const [council, setCouncil] = useState(false)
  const [helpers, setHelpers] = useState(true)
  const [goal, setGoal] = useState(emptyGoal)
  const goalBody = goalPayload(goal)
  const models = usePoll<any>('api/models', 60000)
  const projects = usePoll<any>('api/projects', 60000)
  const runners = usePoll<any>('api/runners', 60000)
  const allSecrets = usePoll<any>('api/secrets', 60000)
  const cset = usePoll<any>('api/settings/council', 600000)
  const collabSet = usePoll<any>('api/settings/collab', 600000)
  const { busy, run } = useAction()
  useEffect(() => {
    try { localStorage.setItem('sa-next-draft', text) } catch { /* ignore */ }
  }, [text])
  useEffect(() => { if (cset.d?.defaultOn) setCouncil(true) }, [cset.d])
  useEffect(() => {
    if (runnerId === 'script' && !scriptId && runners.d?.scripts?.length) {
      setScriptId(runners.d.scripts[0].id)
    }
  }, [runnerId, scriptId, runners.d])
  const send = () => run(async () => {
    if (council) {
      const r = await post('api/councils', { mode: 'brief', text, autoStart: true, ...(projectId ? { projectId } : {}) })
      try { localStorage.removeItem('sa-next-draft') } catch { /* ignore */ }
      location.hash = r?.id ? `#/councils/${encodeURIComponent(r.id)}` : '#/councils'
      return
    }
    let parsedScriptParams: Record<string, unknown> | undefined
    if (runnerId === 'script' && scriptParamsText.trim()) {
      try {
        const obj = JSON.parse(scriptParamsText)
        if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
          toast('脚本参数必须是 JSON 对象，例如 {"mode":"paid"}', true)
          return
        }
        parsedScriptParams = obj as Record<string, unknown>
      } catch {
        toast('脚本参数 JSON 格式有误，请检查括号与引号', true)
        return
      }
    }
    const r = await post('api/tickets', {
      text,
      ...(model ? { model } : {}),
      ...(projectId ? { projectId, projectMode } : {}),
      ...(runnerId && runnerId !== 'pi' ? { runnerId } : {}),
      ...(permissionMode && runnerId !== 'script' ? { permissionMode } : {}),
      ...(runnerId === 'script' && scriptId ? { scriptId } : {}),
      ...(runnerId === 'script' && parsedScriptParams ? { scriptParams: parsedScriptParams } : {}),
      ...(secrets.size ? { secrets: [...secrets] } : {}),
      ...(collabSet.d?.enabled && !helpers ? { collab: false } : {}),
      ...(goalBody ? { goal: goalBody } : {}),
    })
    try { localStorage.removeItem('sa-next-draft') } catch { /* ignore */ }
    const id = r?.ticketId ?? r?.id
    location.hash = id ? `#/tickets/${encodeURIComponent(id)}` : '#/tickets'
  }, council ? '会商已开始' : '已发出')
  const ready = (projects.d?.items || []).filter((p: any) => p.status === 'ready')
  const gatewayModels = models.d?.items || []
  const runnerList: any[] = runners.d?.items || [{ id: 'pi', name: 'Pi 默认容器执行器', kind: 'agent', available: true }]
  const scriptList: any[] = runners.d?.scripts || []
  return <><h1>发任务</h1>
    <textarea className="big" rows={7} value={text} onChange={e => setText(e.target.value)} placeholder="想让它做什么？写清楚要什么结果。" autoFocus />
    <div className="grid2">
      <div className="field"><span>执行模型</span>
        <RunnerModelSelect
          runnerId={runnerId}
          runners={runnerList}
          gatewayModels={gatewayModels}
          defaultGatewayModel={models.d?.default}
          value={model}
          onChange={setModel}
          disabled={council || runnerId === 'script'}
          ariaLabel="执行模型"
          defaultLabel={models.d?.autoSelect === false ? `默认（${models.d?.default || ''}）` : '让它挑'}
        />
      </div>
      <label className="field">项目
        <select value={projectId} onChange={e => setProjectId(e.target.value)}>
          <option value="">不带项目</option>
          {ready.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
    </div>
    {!council && <div className="grid2">
      <label className="field">执行器（本机）
        <select
          value={runnerId}
          onChange={e => {
            const nextRunner = e.target.value
            setRunnerId(nextRunner)
            if (nextRunner === 'script') {
              setModel('')
            } else if (nextRunner === 'pi' && model && !gatewayModels.some((m: any) => m.ref === model)) {
              setModel('')
            }
          }}
        >
          {runnerList.map((rn: any) => <option key={rn.id} value={rn.id} disabled={rn.available === false}>{rn.name}{rn.kind === 'script' ? '（0 Token）' : ''}{rn.available === false ? '（未安装）' : ''}</option>)}
        </select></label>
      {runnerId !== 'script'
        ? <label className="field">AI 执行权限
          <select value={permissionMode} onChange={e => setPermissionMode(e.target.value)}>
            <option value="">默认（跟随全局执行设置）</option>
            <option value="bypassPermissions">完全权限（最高权限：跳过审批与沙箱，完全执行所有操作）</option>
            <option value="auto">智能全自动（自动放行常规修改与命令）</option>
            <option value="acceptEdits">自动编辑（自动修改工作区文件）</option>
            <option value="dontAsk">非交互免确认</option>
            <option value="manual">谨慎受限（沙箱保护）</option>
            <option value="plan">仅规划只读（禁止修改文件）</option>
          </select></label>
        : <div />}
    </div>}
    {!council && projectId && <div className="grid2">
      <label className="field">项目工作模式
        <select value={projectMode} onChange={e => setProjectMode(e.target.value as 'worktree' | 'copy' | 'direct')}>
          <option value="worktree">Git 隔离分支（推荐：支持并行审查、返工与安全合并）</option>
          <option value="copy">独立副本（不改动项目原件）</option>
          <option value="direct">直接修改项目原件（自动快照，可回滚）</option>
        </select></label>
      <div />
    </div>}
    {!council && runnerId === 'script' && <div className="card" style={{ marginBottom: 12 }}>
      <label className="field">已登记的确定性脚本（0 Token，仅允许白名单脚本 ID）
        <select value={scriptId} onChange={e => setScriptId(e.target.value)}>
          {scriptList.map((sc: any) => <option key={sc.id} value={sc.id}>{sc.id} — {sc.description}</option>)}
        </select></label>
      <label className="field">结构化 JSON 参数（可选）
        <textarea rows={3} className="mono" value={scriptParamsText} onChange={e => setScriptParamsText(e.target.value)} placeholder='例如：{"inputFile":"project/sales.csv","dateField":"paid_at","decimals":2} 或 {"subDir":"."}' /></label>
    </div>}
    {!!allSecrets.d?.items?.length && !council && <details className="field"><summary>可用密钥（{secrets.size}）</summary>
      {allSecrets.d.items.map((s: any) => <label key={s.name} className="check"><input type="checkbox" checked={secrets.has(s.name)} onChange={() => setSecrets(p => { const n = new Set(p); n.has(s.name) ? n.delete(s.name) : n.add(s.name); return n })} /><span className="mono">{s.name}</span><span className="meta">{s.description}</span></label>)}
    </details>}
    {collabSet.d?.enabled && !council && runnerId === 'pi' && <label className="check"><input type="checkbox" checked={helpers} onChange={e => setHelpers(e.target.checked)} /> 允许它在执行中叫别的模型帮忙（侦察、审查、顾问等，见「设置 → 协作」）</label>}
    {!council && <details className="field goalbox"><summary>设定目标：没达成就不停{goalBody ? '（已填写）' : ''}</summary>
      <GoalFields g={goal} set={patch => setGoal(x => ({ ...x, ...patch }))} /></details>}
    {cset.d?.enabled && <label className="check"><input type="checkbox" checked={council} onChange={e => setCouncil(e.target.checked)} /> 先让几个 AI 角色会商，出任务书后自动开工</label>}
    <p><button className="primary wide" disabled={busy || !text.trim()} onClick={send}>{busy ? '发送中…' : council ? '开始会商' : '发送'}</button></p>
    <RecentSent onPick={setText} /></>
}
function RecentSent({ onPick }: { onPick: (t: string) => void }) {
  const { d } = usePoll<any>('api/tickets?status=all&limit=5', 60000)
  if (!d?.items?.length) return null
  return <><h2>最近发过的</h2>{d.items.map((t: any) => <button key={t.id} className="row" onClick={() => onPick(t.title)}><b>{t.title}</b><span className="meta">{ago(t.createdAt)} · 点一下填入</span></button>)}</>
}

/* ---------- 项目 ---------- */
const PSTATUS: Record<string, string> = { uploading: '上传中', extracting: '解压中', ready: '可用', failed: '失败' }
const PSOURCE: Record<string, string> = { github: 'GitHub 同步', local: '本地同步', upload: '压缩包上传' }

export function Projects() {
  const { d, err, reload } = usePoll<any>('api/projects', 5000)
  const wide = useMediaQuery('(min-width: 1080px)')
  const ghSources = usePoll<any>('api/projects/github-sources', 30000)
  const [sourceMode, setSourceMode] = useState<'upload' | 'github'>('upload')
  const [file, setFile] = useState<File | null>(null)
  const [name, setName] = useState('')
  const [prog, setProg] = useState<[number, number] | null>(null)
  const [ghRepo, setGhRepo] = useState('')
  const [ghBranch, setGhBranch] = useState('')
  const [ghName, setGhName] = useState('')
  const [branchSeeded, setBranchSeeded] = useState(false)
  const [syncingId, setSyncingId] = useState('')
  const [bindTarget, setBindTarget] = useState<{ id: string; name: string; repo: string; branch: string } | null>(null)
  const { busy, run } = useAction()
  const items: any[] = d?.items || []
  const presetRepos: string[] = ghSources.d?.repos || []
  const tokenSet = Boolean(ghSources.d?.tokenSet)

  useEffect(() => {
    if (!branchSeeded && ghSources.d?.defaultBase) {
      setGhBranch(ghSources.d.defaultBase)
      setBranchSeeded(true)
    }
  }, [ghSources.d?.defaultBase, branchSeeded])

  const upload = () => file && run(async () => {
    setProg([0, file.size])
    await uploadProject(file, name, (a, b) => setProg([a, b]))
    setFile(null); setName('')
  }, '上传完成，正在解压', () => { setProg(null); reload() }).then(ok => { if (!ok) setProg(null) })

  const syncNewFromGithub = () => {
    const repo = ghRepo.trim()
    if (!repo) return
    void run(async () => {
      setSyncingId('__new__')
      try {
        const res = await post('api/projects/github-sync', {
          repo,
          ...(ghBranch.trim() ? { branch: ghBranch.trim() } : {}),
          ...(ghName.trim() ? { name: ghName.trim() } : {}),
        })
        setGhRepo('')
        setGhName('')
        toast(`已从 GitHub 同步 ${res.repo}@${res.branch}（${String(res.commit || '').slice(0, 8)}，${res.files} 个文件）`)
      } finally {
        setSyncingId('')
      }
    }, undefined, reload)
  }

  const syncExisting = (p: any) => {
    void run(async () => {
      setSyncingId(p.id)
      try {
        const res = await post(`api/projects/${encodeURIComponent(p.id)}/sync`, {})
        toast(`已拉取更新「${p.name}」：${res.repo}@${res.branch}（${String(res.commit || '').slice(0, 8)}）`)
      } finally {
        setSyncingId('')
      }
    }, undefined, reload)
  }

  const submitBindSync = () => {
    if (!bindTarget || !bindTarget.repo.trim()) return
    const target = bindTarget
    void run(async () => {
      setSyncingId(target.id)
      try {
        const res = await post(`api/projects/${encodeURIComponent(target.id)}/sync`, {
          repo: target.repo.trim(),
          ...(target.branch.trim() ? { branch: target.branch.trim() } : {}),
        })
        setBindTarget(null)
        toast(`已绑定并同步「${target.name}」：${res.repo}@${res.branch}（${String(res.commit || '').slice(0, 8)}）`)
      } finally {
        setSyncingId('')
      }
    }, undefined, reload)
  }

  const removeProject = async (p: any) => {
    const ok = await confirmAction(`删除项目「${p.name || p.id}」？已有任务工作区副本不受影响，但项目库中的代码和快照历史将被永久清除。`, {
      title: '删除项目',
      danger: true,
      okLabel: '确认删除',
    })
    if (!ok) return
    void run(() => del(`api/projects/${encodeURIComponent(p.id)}`), '已删除', reload)
  }

  return <div className="project-library">
    <header className="phead">
      <h1>项目{d && <small className="portal-count" aria-label={`项目数 ${items.length}`}>{items.length}</small>}</h1>
    </header>
    <div className="project-library__grid">
    <details className="card project-library__import" open={wide || (Boolean(d) && !items.length)}>
      <summary><Icon name="new" size={17} />添加项目代码<Icon name="chev" size={15} /></summary>
      <Tabs
        value={sourceMode}
        onChange={v => setSourceMode(v === 'github' ? 'github' : 'upload')}
        items={[['upload', '上传压缩包'], ['github', '从 GitHub 同步']]}
      />

      {sourceMode === 'upload' ? (
        <div style={{ marginTop: 12 }}>
          <input type="file" aria-label="上传项目压缩包" accept=".zip" onChange={e => setFile(e.target.files?.[0] || null)} />
          <p className="meta">仅支持 `.zip` 压缩包（含 GitHub 下载的 zip）</p>
          <label className="field">项目名（可选）<input value={name} onChange={e => setName(e.target.value)} placeholder={file?.name.replace(/\.zip$/i, '') || ''} /></label>
          {prog && <div className="bar"><span style={{ width: `${Math.round(prog[0] / Math.max(1, prog[1]) * 100)}%` }} /></div>}
          {prog && <p className="meta">{bytes(prog[0])} / {bytes(prog[1])}</p>}
          <button className="primary" disabled={busy || !file} onClick={upload}>{busy ? '上传中…' : '上传'}</button>
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          {presetRepos.length > 0 && (
            <div className="field">
              <span>已配置的 GitHub 仓库（点一下快速填入）</span>
              <div className="actions" style={{ marginTop: 6 }}>
                {presetRepos.map(r => (
                  <button
                    key={r}
                    type="button"
                    className={ghRepo.trim().toLowerCase() === r.toLowerCase() ? 'primary small' : 'small'}
                    disabled={busy}
                    onClick={() => setGhRepo(r)}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>
          )}
          <label className="field">
            <span>GitHub 仓库（owner/repo 或完整 GitHub 链接）</span>
            <input
              className="mono"
              value={ghRepo}
              onChange={e => setGhRepo(e.target.value)}
              placeholder="例如：owner/repo 或 https://github.com/owner/repo"
            />
          </label>
          <div className="grid2">
            <label className="field">
              <span>分支（留空拉取默认分支）</span>
              <input
                className="mono"
                value={ghBranch}
                onChange={e => setGhBranch(e.target.value)}
                placeholder={ghSources.d?.defaultBase || 'main'}
              />
            </label>
            <label className="field">
              <span>项目显示名（可选）</span>
              <input
                value={ghName}
                onChange={e => setGhName(e.target.value)}
                placeholder={ghRepo.trim().split('/').pop()?.replace(/\.git$/i, '') || '默认取仓库名'}
              />
            </label>
          </div>
          <p className="meta" style={{ marginBottom: 10 }}>
            {tokenSet
              ? '✅ 已配置 GitHub 访问令牌（支持拉取私有与公开仓库）'
              : 'ℹ️ 当前未配置 GitHub 令牌（支持公开仓库；如需私有仓库可前往 '}
            {!tokenSet && <a href="#/settings/github">设置 → GitHub</a>}
            {!tokenSet && ' 填写 PAT 令牌）'}
          </p>
          <button
            className="primary"
            disabled={busy || syncingId === '__new__' || !ghRepo.trim()}
            onClick={syncNewFromGithub}
          >
            {syncingId === '__new__' ? '正在同步仓库…' : '从 GitHub 同步到项目库'}
          </button>
        </div>
      )}
    </details>
    <section className="project-library__list" aria-label="项目列表">
    <Loading d={d} err={err} />
    {items.map(p => <article className="row" key={p.id}>
      <div className="headrow">
        <h2><Icon name="projects" size={19} />{p.name || p.id}</h2>
        <span className="tag" data-tone={p.status === 'ready' ? 'run' : p.status === 'failed' ? 'bad' : 'human'}>{PSTATUS[p.status] || p.status}</span>
      </div>
        <span className="project-library__source">
          {p.sourceType === 'github' && p.githubRepo
            ? `GitHub · ${p.githubRepo}${p.githubBranch ? `@${p.githubBranch}` : ''}`
            : (PSOURCE[p.sourceType] || '压缩包上传')}
        </span>
      <span className="meta">
        {p.files ?? 0} 个文件 · {bytes(p.bytes)}
        {p.lastCommit ? ` · 提交 ${String(p.lastCommit).slice(0, 8)}` : ''}
        {p.lastSyncedAt ? ` · 同步于 ${ago(p.lastSyncedAt)}` : ` · 创建于 ${ago(p.createdAt)}`}
      </span>
      {p.error && <span className="warn">{p.error}</span>}
      <span className="actions">
        {p.status === 'ready' && p.sourceType === 'github' && (
          <button
            className="primary"
            disabled={busy || syncingId === p.id}
            onClick={() => syncExisting(p)}
          >
            {syncingId === p.id ? '同步中…' : '拉取更新'}
          </button>
        )}
        {p.status === 'ready' && p.sourceType !== 'github' && (
          <button
            disabled={busy}
            onClick={() => setBindTarget({
              id: p.id,
              name: p.name || p.id,
              repo: presetRepos[0] || '',
              branch: ghSources.d?.defaultBase || 'main',
            })}
          >
            绑定 GitHub 同步
          </button>
        )}
        {p.status === 'ready' && <a className="btn" href={`#/new?project=${encodeURIComponent(p.id)}&mode=worktree`}>隔离分支发任务</a>}
        {p.status === 'ready' && <a className="btn" href={`#/new?project=${encodeURIComponent(p.id)}&mode=direct`}>直接改原件</a>}
        <button className="ghost danger" disabled={busy} onClick={() => void removeProject(p)}>删除</button>
      </span>
      {p.status === 'ready' && <ProjectSnapshots id={p.id} name={p.name} />}
    </article>)}
    {d && !items.length && <Empty><Icon name="projects" size={26} />还没有项目。上传压缩包或同步 GitHub 仓库后，就能在发任务时选择项目。</Empty>}
    </section>
    </div>

    {bindTarget && (
      <Sheet title={`为项目「${bindTarget.name}」绑定 GitHub 同步`} onClose={() => setBindTarget(null)}>
        <p className="meta" style={{ marginBottom: 10 }}>绑定后可一键从 GitHub 拉取最新代码覆盖原件，系统会在更新前自动拍摄快照支持随时回滚。</p>
        {presetRepos.length > 0 && (
          <div className="actions" style={{ marginBottom: 10 }}>
            {presetRepos.map(r => (
              <button
                key={r}
                type="button"
                className={bindTarget.repo.trim().toLowerCase() === r.toLowerCase() ? 'primary small' : 'small'}
                onClick={() => setBindTarget({ ...bindTarget, repo: r })}
              >
                {r}
              </button>
            ))}
          </div>
        )}
        <label className="field">
          <span>GitHub 仓库（owner/repo 或链接）</span>
          <input
            className="mono"
            value={bindTarget.repo}
            onChange={e => setBindTarget({ ...bindTarget, repo: e.target.value })}
            placeholder="owner/repo"
          />
        </label>
        <label className="field">
          <span>分支（留空使用默认分支）</span>
          <input
            className="mono"
            value={bindTarget.branch}
            onChange={e => setBindTarget({ ...bindTarget, branch: e.target.value })}
            placeholder="main"
          />
        </label>
        <div className="actions dialog__actions">
          <button type="button" onClick={() => setBindTarget(null)}>取消</button>
          <button
            type="button"
            className="primary"
            disabled={busy || !bindTarget.repo.trim()}
            onClick={submitBindSync}
          >
            {syncingId === bindTarget.id ? '同步中…' : '绑定并拉取最新代码'}
          </button>
        </div>
      </Sheet>
    )}
  </div>
}
/** 项目原件的快照历史：「直接修改原件」的任务前后、每次同步都会拍一张，可查看差异、回滚或删除旧快照。 */
function ProjectSnapshots({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<any[] | null>(null)
  const [diff, setDiff] = useState<{ sha: string; d: any } | null>(null)
  const { busy, run } = useAction()
  const fetchList = async () => setItems((await get(`api/projects/${encodeURIComponent(id)}/snapshots?limit=30`))?.items || [])
  const load = () => run(fetchList)
  const restore = async (s: any) => {
    const ok = await confirmAction(
      `把项目「${name}」的原件恢复到快照 ${s.sha.slice(0, 8)}？\n恢复前会自动再拍一张快照，可再撤回。`,
      { title: '恢复项目快照', okLabel: '恢复到此' },
    )
    if (!ok) return
    await run(async () => {
      await post(`api/projects/${encodeURIComponent(id)}/restore`, { snapshot: s.sha })
      setDiff(null)
      await fetchList()
    }, '已恢复')
  }
  const remove = async (s: any) => {
    const ok = await confirmAction(
      `永久删除项目「${name}」的历史快照 ${s.sha.slice(0, 8)}（${s.message}）？\n不会修改当前项目文件，但删除后无法再恢复到此版本。`,
      { title: '删除历史快照', danger: true, okLabel: '永久删除' },
    )
    if (!ok) return
    await run(async () => {
      const res = await del(`api/projects/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(s.sha)}`)
      setDiff(null)
      await fetchList()
      toast(res?.freedBytes > 0 ? `已删除快照（释放 ${bytes(res.freedBytes)}）` : '已删除快照')
    })
  }
  return <details className="field" open={open} onToggle={e => { const o = (e.target as HTMLDetailsElement).open; setOpen(o); if (o && items === null) void load() }}>
    <summary>快照历史 / 回滚</summary>
    {items === null ? <p className="meta">加载中…</p> : !items.length ? <p className="meta">还没有快照。用「直接改原件」发任务或同步代码后会自动生成。</p> : items.map((s: any, i: number) => <div key={s.sha} className="row">
      <span><b className="mono">{s.sha.slice(0, 8)}</b> {s.message}</span>
      <span className="meta">{ago(s.at)}</span>
      <span className="actions">
        <button className="ghost small" disabled={busy} onClick={() => run(async () => setDiff({ sha: s.sha, d: await get(`api/projects/${encodeURIComponent(id)}/snapshots/diff?from=${s.sha}`) }))}>与当前对比</button>
        {i > 0 && <button className="ghost small" disabled={busy} onClick={() => void restore(s)}>恢复到此</button>}
        <button className="ghost small danger" disabled={busy} onClick={() => void remove(s)}>删除</button>
      </span>
      {diff && diff.sha === s.sha && <pre className="meta">{diff.d?.stat}{'\n'}{(diff.d?.files || []).join('\n')}{diff.d?.total > (diff.d?.files || []).length ? `\n…共 ${diff.d.total} 个文件` : ''}</pre>}
    </div>)}
  </details>
}

/* ---------- 花费 ---------- */
const RANGES: [string, string][] = [['today', '今天'], ['7d', '7 天'], ['30d', '30 天']]
const SOURCE_LABEL: Record<string, string> = {
  worker: '工单执行',
  director: 'GY 智能体',
  subagent: '协作子角色',
  council: '智囊团会商',
  assessor: '模型评估',
  goal: '目标推进',
  web: '联网搜索',
}
const BILLING_MODE_LABEL: Record<string, string> = {
  gateway: '网关硬计量',
  official_reported: '官方 CLI 直报',
  official_estimated: '官方 CLI 估算',
}
export function Usage() {
  const [range, setRange] = useState('today')
  const { d, err } = usePoll<any>(`api/usage?range=${range}`, 30000)
  const calls = usePoll<any>('api/usage/calls?limit=30', 30000)
  const t = d?.totals || {}
  const budget = d?.budget
  const days: any[] = d?.byDay || []
  const max = Math.max(0.0001, ...days.map(x => x.usd || 0))
  return <><div className="phead">
      <h1>花费</h1>
      <div className="actions" style={{ margin: 0 }}>
        <a className="btn small" href="#/settings/budget">预算护栏设置</a>
        <a className="btn small" href={API(`api/usage/export?range=${encodeURIComponent(range)}`)} download={`superagent-usage-${range}.csv`}>
          <Icon name="download" size={14} />导出 CSV
        </a>
      </div>
    </div>
    <Tabs value={range} onChange={setRange} items={RANGES} />
    <Loading d={d} err={err} />
    {d && <div className="stats"><div><b>{money(t.usd)}</b><span>合计</span></div><div><b>{t.calls ?? 0}</b><span>调用</span></div><div><b>{Math.round((t.hitRate || 0) * 100)}%</b><span>缓存命中</span></div></div>}
    {budget && (
      <div className="card" style={{ marginBottom: 12 }}>
        <div className="headrow" style={{ flexWrap: 'wrap', gap: 8 }}>
          <b>三级预算护栏：{budget.enabled ? '已启用' : '仅记账（未拦截）'}</b>
          <span className="meta">
            单票上限 {budget.perTicketUsd > 0 ? `$${budget.perTicketUsd}` : '不限'}
            {' · '}单计划上限 {(budget.perMissionUsd ?? 0) > 0 ? `$${budget.perMissionUsd}` : '不限'}
            {' · '}每日上限 {budget.dailyUsd > 0 ? `$${budget.dailyUsd}` : '不限'}
            {' · '}软预警 {Math.round((budget.softWarnRatio ?? 0.8) * 100)}%
          </span>
        </div>
        {range === 'today' && budget.enabled && budget.dailyUsd > 0 && (
          <div style={{ marginTop: 8 }}>
            <div style={{ height: 6, borderRadius: 99, background: 'var(--bg-soft, rgba(148,163,184,0.18))', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.min(100, Math.round(((t.usd || 0) / budget.dailyUsd) * 100))}%`,
                  height: '100%',
                  background: (t.usd || 0) >= budget.dailyUsd
                    ? 'var(--bad, #dc2626)'
                    : (t.usd || 0) >= budget.dailyUsd * (budget.softWarnRatio ?? 0.8)
                      ? '#d97706'
                      : 'var(--run, #16a34a)',
                }}
              />
            </div>
          </div>
        )}
      </div>
    )}
    {days.length > 1 && <div className="chart">{days.map((x: any) => <div key={x.day || x.date} title={`${x.day || x.date} ${money(x.usd)}`}><span style={{ height: `${Math.max(2, (x.usd || 0) / max * 100)}%` }} /><small>{String(x.day || x.date || '').slice(5)}</small></div>)}</div>}
    {!!d?.byBillingMode?.length && <h2>按计费通道归因</h2>}
    {(d?.byBillingMode || []).map((bm: any) => <div className="row" key={bm.billingMode}><b>{BILLING_MODE_LABEL[bm.billingMode] || bm.billingMode}</b><span className="meta">{money(bm.usd)} · {bm.calls} 次</span></div>)}
    {!!d?.bySource?.length && <h2>按来源归因</h2>}
    {(d?.bySource || []).map((s: any) => <div className="row" key={s.source}><b>{SOURCE_LABEL[s.source] || s.source}</b><span className="meta">{money(s.usd)} · {s.calls} 次 · {Math.round((s.tokens || 0) / 1000)}k tokens</span></div>)}
    {!!d?.byProvider?.length && <h2>按服务商</h2>}
    {(d?.byProvider || []).map((p: any) => <div className="row" key={p.provider}><b>{p.provider}</b><span className="meta">{money(p.usd)} · {p.calls} 次 · 命中 {Math.round((p.hitRate || 0) * 100)}%</span></div>)}
    {!!d?.byModel?.length && <h2>按模型</h2>}
    {(d?.byModel || []).map((m: any) => <div className="row" key={m.provider + m.model}><b>{m.model}</b><span className="meta">{m.provider} · {money(m.usd)} · {m.calls} 次 · 命中 {Math.round((m.hitRate || 0) * 100)}%</span></div>)}
    {!!d?.topTickets?.length && <h2>花得最多的任务</h2>}
    {(d?.topTickets || []).map((x: any, idx: number) => x.ticketId
      ? <a className="row" key={x.ticketId} href={`#/tickets/${encodeURIComponent(x.ticketId)}`}><b>{x.title || x.ticketId}</b><span className="meta">{money(x.usd)}</span></a>
      : <div className="row" key={`sys-${idx}`}><b>系统分析 / GY 智能体 / 会商调用</b><span className="meta">{money(x.usd)}</span></div>)}
    <h2>最近调用</h2>
    {(calls.d?.items || []).map((c: any, i: number) => <div className="row" key={c.id ?? i} data-lv={c.status === 200 ? '' : 'warn'}><b>{c.model}</b><span className="meta">{c.billingMode && c.billingMode !== 'gateway' ? `${BILLING_MODE_LABEL[c.billingMode] || c.billingMode} · ` : ''}{c.status} · {money(c.costUsd ?? c.usd)} · {c.latencyMs ? `${(c.latencyMs / 1000).toFixed(1)}s · ` : ''}{ago(c.at)}</span></div>)}
    {calls.d && !(calls.d.items || []).length && <Empty>没有调用记录。</Empty>}</>
}

/* ---------- 事件 / 判断记录 ---------- */
export function Events() {
  return segs()[0] === 'issues' ? <SystemIssues /> : <EventFeed />
}

export function Decisions() {
  const { d, err } = usePoll<any>('api/decisions?limit=50', 15000)
  return <><h1>判断记录</h1><Loading d={d} err={err} />
    {(d?.items || []).map((x: any) => <details className="row" key={x.id}><summary><b>{x.kindLabel || (x.kind === 'accept' ? '受理' : x.kind === 'ignore' ? '忽略' : x.kind)}</b> {x.triggerText}<span className="meta"> · {ago(x.at)}</span></summary>
      <p className="meta">{x.threadKey} · {x.strength}{x.ticketId ? <> · <a href={`#/tickets/${encodeURIComponent(x.ticketId)}`}>打开任务</a></> : null}</p>
      <ul>{(x.reasonText || x.reasons || []).map((r: any, i: number) => <li key={i} className="meta">{typeof r === 'string' ? r : (r.label || r.code)}</li>)}</ul>
    </details>)}
    {d && !(d.items || []).length && <Empty>还没有判断记录。</Empty>}</>
}

/* ---------- 系统 ---------- */
export function System() {
  const ov = usePoll<any>('api/overview', 10000)
  const sys = usePoll<any>('api/system', 30000)
  const backups = usePoll<any>('api/system/backups', 60000)
  const orphans = usePoll<any>('api/system/orphans', 60000)
  const { busy, run } = useAction()
  const [days, setDays] = useState(30)
  const [plan, setPlan] = useState<any>(null)
  const o = ov.d
  return <><h1>系统</h1><Loading d={o} err={ov.err} />
    {o && <div className="card">
      <p>版本 {o.version} · 已运行 {Math.round((o.uptimeSec || 0) / 60)} 分钟 · {o.paused ? <b className="warn">已暂停接单</b> : '正常接单'}</p>
      <p>槽位 {o.slots?.used}/{o.slots?.max}（给人留 {o.slots?.reservedForPerson}）· 进行中 {o.tickets?.open} · 等你 {o.tickets?.needsPerson}</p>
      <p>负载 {o.host?.load1?.toFixed?.(2)}（{o.host?.cpuCount} 核）· 内存 {Math.round(o.host?.memUsedPct || 0)}% · 磁盘剩余 {Math.round(o.host?.diskFreeGb || 0)} GB</p>
      <p>上游 {o.upstream?.provider}/{o.upstream?.model} · {o.upstream?.ok ? '正常' : <span className="warn">最近失败</span>}</p>
    </div>}
    <p className="actions">
      <button type="button" disabled={busy} onClick={async () => {
        if (await confirmAction(o?.paused ? '恢复接单？新任务将恢复自动受理。' : '暂停接单？新任务将不会被受理，进行中任务不受影响。', { title: o?.paused ? '恢复接单' : '暂停接单' })) {
          run(() => post('api/pause', { paused: !o?.paused }), '已更新', ov.reload)
        }
      }}>{o?.paused ? '恢复接单' : '暂停接单'}</button>
      <button type="button" disabled={busy} onClick={() => run(() => post('api/system/backups', {}), '已创建备份', backups.reload)}>立即备份</button>
    </p>
    <div className="card"><h2>清理旧工作区</h2>
      <label className="field">结束超过多少天<input type="number" min={0} max={3650} value={days} onChange={e => setDays(Number(e.target.value))} /></label>
      <p className="actions"><button type="button" disabled={busy} onClick={() => run(async () => setPlan(await post('api/system/cleanup', { olderThanDays: days, dryRun: true })))}>先预览</button>
        {plan && !plan.deleted?.length && plan.entries?.length > 0 && <button type="button" className="danger" disabled={busy} onClick={async () => {
          if (await confirmAction(`确认永久删除 ${plan.entries.length} 个历史工作区目录？`, { title: '清理旧工作区', danger: true, okLabel: '确认清理' })) {
            run(async () => setPlan(await post('api/system/cleanup', { olderThanDays: days, dryRun: false })), '已清理', ov.reload)
          }
        }}>确认清理</button>}</p>
      {plan && <p className="meta">{plan.dryRun ? `将清理 ${plan.entries?.length || 0} 个，约 ${bytes(plan.entries?.reduce((s: number, e: any) => s + (e.bytes || 0), 0))}` : `已清理 ${plan.deleted?.length || 0} 个，释放 ${bytes(plan.freedBytes)}`}</p>}
      {plan?.dryRun && (plan.entries || []).slice(0, 20).map((e: any) => <p key={e.ticketId} className="meta">{e.title} · {e.ageDays} 天 · {bytes(e.bytes)}</p>)}
    </div>
    <div className="card"><h2>孤儿目录 <small>{orphans.d?.items?.length ?? 0} 个 · {bytes(orphans.d?.totalBytes)}</small></h2>
      <p className="meta">任务已删除但目录还在。</p>
      {!!orphans.d?.items?.length && <button type="button" className="danger" disabled={busy} onClick={async () => {
        if (await confirmAction(`确认清理 ${orphans.d.items.length} 个孤儿目录？`, { title: '清理孤儿目录', danger: true, okLabel: '全部清理' })) {
          run(async () => { const r = await post('api/system/orphans/cleanup', { ids: [...new Set(orphans.d.items.map((x: any) => x.id))] }); toast(`已释放 ${bytes(r?.freedBytes)}`) }, undefined, orphans.reload)
        }
      }}>全部清理</button>}
    </div>
    <div className="card"><h2>备份与恢复</h2><p className="meta mono">{backups.d?.dir}</p>
      {!(backups.d?.items || []).length && <p className="meta">暂无备份文件，点击上方「立即备份」生成首个快照。</p>}
      {(backups.d?.items || []).slice(0, 20).map((b: any) => (
        <div key={b.name} className="row row--split">
          <div>
            <b className="mono">{b.name}</b>
            <span className="meta">{bytes(b.bytes)} · {ago(b.at)}</span>
          </div>
          <span className="actions" style={{ margin: 0 }}>
            <a className="btn small" href={API(`api/system/backups/${encodeURIComponent(b.name)}/download`)} download={b.name}>下载</a>
            <button
              type="button"
              className="small"
              disabled={busy}
              onClick={() => run(async () => {
                const ok = await confirmAction(
                  `确定要从备份「${b.name}」恢复平台状态吗？恢复前会自动创建一份保护性备份，恢复完成后需要重启服务生效。`,
                  { title: '确认从备份恢复', danger: true, okLabel: '确认恢复' },
                )
                if (!ok) return
                const res = await post(`api/system/backups/${encodeURIComponent(b.name)}/restore`, { confirm: true })
                toast(`已恢复 ${res.restoredFiles?.length || 0} 项文件${res.preRestoreBackup ? `（已自动备份为 ${res.preRestoreBackup}）` : ''}，请重启服务生效`)
                await backups.reload()
              })}
            >恢复</button>
            <button
              type="button"
              className="small danger"
              disabled={busy}
              onClick={() => run(async () => {
                const ok = await confirmAction(`确定删除备份文件「${b.name}」吗？`, { title: '删除备份', danger: true, okLabel: '删除' })
                if (!ok) return
                await del(`api/system/backups/${encodeURIComponent(b.name)}`)
                toast('已删除备份')
                await backups.reload()
              })}
            >删除</button>
          </span>
        </div>
      ))}
    </div>
    {sys.d && <details><summary>详细信息</summary><pre>{JSON.stringify(sys.d, null, 2)}</pre></details>}</>
}

/* ---------- 连接 ---------- */
const STATE_WORD: Record<string, string> = { connected: '已连接', ready: '已就绪', disconnected: '未连接', disabled: '未启用', off: '未启用', error: '出错', connecting: '待扫码/连接中', idle: '空闲', running: '运行中', ok: '正常' }
const WC_MODE: Record<string, string> = { ilink: '个人微信扫码直连', wecom: '企业微信插件', mp: '公众号', webhook: 'Webhook/桥接' }

function WechatQrModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [localQr, setLocalQr] = useState<any>(null)
  const [verifyCode, setVerifyCode] = useState('')
  const qrPoll = usePoll<any>('api/settings/wechat/qr/status', 1500)
  const { busy, run } = useAction()
  const qr = qrPoll.d?.qr || localQr

  useEffect(() => {
    run(async () => {
      const r = await post('api/settings/wechat/qr/start', { force: false })
      if (r?.qr) setLocalQr(r.qr)
    })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (qr?.status === 'confirmed') {
      toast('个人微信连接成功！')
      onDone()
    }
  }, [qr?.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => run(async () => {
    const r = await post('api/settings/wechat/qr/start', { force: true })
    if (r?.qr) setLocalQr(r.qr)
    qrPoll.reload()
  }, '二维码已刷新')

  const submitCode = () => run(async () => {
    const r = await post('api/settings/wechat/qr/verify', { code: verifyCode.trim() })
    if (r?.qr) setLocalQr(r.qr)
    setVerifyCode('')
    qrPoll.reload()
  }, '已提交配对码')

  return <Sheet title="扫码连接个人微信（微信插件）" onClose={onClose}>
    <div style={{ textAlign: 'center', padding: '8px 0' }}>
      {qr?.qrSvgDataUrl ? <>
        <QrSvg dataUrl={qr.qrSvgDataUrl} size={230} alt="个人微信扫码二维码" />
        <p style={{ marginTop: 10, fontWeight: 600 }}>{qr.message || '请用手机微信扫一扫'}</p>
        {qr.qrcodeUrl && <p className="meta" style={{ wordBreak: 'break-all' }}>备用链接：<a href={qr.qrcodeUrl} target="_blank" rel="noopener">{qr.qrcodeUrl}</a></p>}
      </> : <p className="meta">{busy ? '正在生成官方微信二维码…' : (qr?.message || '准备二维码中…')}</p>}
      {qr?.status === 'need_verifycode' && <div className="quick" style={{ marginTop: 10 }}>
        <input className="mono" value={verifyCode} onChange={e => setVerifyCode(e.target.value)} placeholder="输入手机微信显示的数字" onKeyDown={e => { if (e.key === 'Enter' && verifyCode.trim()) submitCode() }} />
        <button type="button" className="primary" disabled={busy || !verifyCode.trim()} onClick={submitCode}>确认</button>
      </div>}
      <div className="actions" style={{ justifyContent: 'center', marginTop: 12 }}>
        <button type="button" disabled={busy} onClick={refresh}>{busy ? '获取中…' : '刷新二维码'}</button>
      </div>
    </div>
  </Sheet>
}

export function Connections() {
  const feishu = usePoll<any>('api/settings/feishu/status', 20000)
  const qq = usePoll<any>('api/settings/qq/status', 20000)
  const email = usePoll<any>('api/settings/email/status', 20000)
  const wechat = usePoll<any>('api/settings/wechat/status', 20000)
  const gh = usePoll<any>('api/settings/github', 60000)
  const pv = usePoll<any>('api/settings/preview', 60000)
  const [sendBox, setSendBox] = useState<'' | 'email' | 'wechat'>('')
  const [qrOpen, setQrOpen] = useState(false)
  const [to, setTo] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const { busy, run } = useAction()
  const line = (v: any) => v.err ? '读取失败' : v.d ? (STATE_WORD[v.d.state] || v.d.state || '—') : '加载中…'
  const test = (k: string) => run(async () => { const r = await post(`api/settings/${k}/test`, {}); toast(r?.message || (r?.ok ? '连接正常' : '测试失败'), !r?.ok) })
  const sendNow = () => run(async () => {
    if (sendBox === 'email') {
      const list = to.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
      await post('api/email/send', { to: list, subject: title.trim() || 'SuperAgent 消息', text: body.trim() })
    } else {
      await post('api/wechat/send', { ...(to.trim() ? { to: to.trim() } : {}), ...(title.trim() ? { title: title.trim() } : {}), text: body.trim() })
    }
    setSendBox(''); setTitle(''); setBody('')
  }, sendBox === 'email' ? '邮件已发出' : '微信消息已发出')
  return <><h1>连接</h1>
    <div className="row" data-lv={wechat.d?.state === 'error' ? 'error' : ''}>
      <b>微信</b>
      <span className="meta">{line(wechat)}{wechat.d?.mode ? ` · ${WC_MODE[wechat.d.mode] || wechat.d.mode}` : ''}{typeof wechat.d?.received === 'number' ? ` · 收 ${wechat.d.received} / 发 ${wechat.d.sent}` : ''}</span>
      {wechat.d?.lastError && <span className="warn">{wechat.d.lastError}</span>}
      <span className="actions">
        <button className="primary" disabled={busy} onClick={() => setQrOpen(true)}>扫码连接</button>
        <button disabled={busy} onClick={() => test('wechat')}>测试</button>
        <button disabled={busy} onClick={() => setSendBox('wechat')}>发测试消息</button>
        <a className="btn" href="#/settings/wechat">设置</a>
      </span>
    </div>
    <div className="row" data-lv={email.d?.state === 'error' ? 'error' : ''}>
      <b>邮箱</b>
      <span className="meta">{line(email)}{typeof email.d?.processed === 'number' ? ` · 已处理 ${email.d.processed} 封` : ''}{email.d?.lastPollAt ? ` · 检查于 ${ago(email.d.lastPollAt)}` : ''}</span>
      {email.d?.lastError && <span className="warn">{email.d.lastError}</span>}
      <span className="actions">
        <button disabled={busy} onClick={() => test('email')}>测试</button>
        <button disabled={busy} onClick={() => setSendBox('email')}>发测试邮件</button>
        <a className="btn" href="#/settings/email">设置</a>
      </span>
    </div>
    <div className="row" data-lv={feishu.d?.state === 'error' ? 'error' : ''}>
      <b>飞书</b>
      <span className="meta">{line(feishu)}{feishu.d?.mode ? ` · ${feishu.d.mode}` : ''}</span>
      {feishu.d?.lastError && <span className="warn">{feishu.d.lastError}</span>}
      <span className="actions"><button disabled={busy} onClick={() => test('feishu')}>测试</button><button disabled={busy} onClick={() => run(() => post('api/settings/feishu/reconnect', {}), '已重连', feishu.reload)}>重连</button><a className="btn" href="#/settings/feishu">设置</a></span>
    </div>
    <div className="row" data-lv={qq.d?.state === 'error' ? 'error' : ''}>
      <b>QQ 机器人</b>
      <span className="meta">{line(qq)}{qq.d?.mode ? ` · ${qq.d.mode === 'webhook' ? 'HTTP Webhook' : 'WebSocket 长连接'}` : ''}{typeof qq.d?.received === 'number' ? ` · 收 ${qq.d.received} / 发 ${qq.d.sent}` : ''}</span>
      {qq.d?.lastError && <span className="warn">{qq.d.lastError}</span>}
      <span className="actions"><button disabled={busy} onClick={() => test('qq')}>测试</button><button disabled={busy} onClick={() => run(() => post('api/settings/qq/reconnect', {}), '已重连', qq.reload)}>重连</button><a className="btn" href="#/settings/qq">设置</a></span>
    </div>
    <div className="row"><b>GitHub</b><span className="meta">{gh.d ? (gh.d.enabled ? `已启用 · ${gh.d.repos?.length || 0} 个仓库 · ${gh.d.tokenSet ? '已配令牌' : '未配令牌'}` : '未启用') : '加载中…'}</span>
      <span className="actions"><button disabled={busy} onClick={() => test('github')}>测试</button><a className="btn" href="#/settings/github">设置</a></span></div>
    <div className="row"><b>网页预览</b><span className="meta">{pv.d ? (pv.d.enabled ? `端口 ${pv.d.portStart}–${pv.d.portEnd} · ${pv.d.publicBase || '无公网地址'}` : '未启用') : '加载中…'}</span>
      <span className="actions"><a className="btn" href="#/settings/preview">设置</a></span></div>
    <SshConnections />
    <ConnectorsHub showGlobalIm />
    {qrOpen && <WechatQrModal onClose={() => setQrOpen(false)} onDone={() => { setQrOpen(false); wechat.reload() }} />}
    {sendBox && <Sheet title={sendBox === 'email' ? '发送测试邮件' : '发送微信消息'} onClose={() => setSendBox('')}>
      <label className="field"><span>{sendBox === 'email' ? '收件人邮箱' : '目标用户 ID / OpenID（留空则用默认接收人/群）'}</span>
        <input className="mono" value={to} onChange={e => setTo(e.target.value)} placeholder={sendBox === 'email' ? 'you@example.com' : '@all 或 UserID'} /></label>
      <label className="field"><span>{sendBox === 'email' ? '邮件主题' : '标题（可选）'}</span>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="SuperAgent 连通测试" /></label>
      <label className="field"><span>正文内容</span>
        <textarea className="big" rows={4} value={body} onChange={e => setBody(e.target.value)} placeholder="输入要发送的内容…" /></label>
      <button className="primary wide" disabled={busy || !body.trim() || (sendBox === 'email' && !to.trim())} onClick={sendNow}>{busy ? '发送中…' : '立即发送'}</button>
    </Sheet>}</>
}

/* ---------- SSH 连接：私钥进密钥库，由单票隔离代理安全加载 ---------- */
const emptySsh = { name: '', host: '', port: '22', user: '', privateKey: '' }
function SshConnections() {
  const s = usePoll<any>('api/ssh', 60000)
  const { busy, run } = useAction()
  const [edit, setEdit] = useState<null | typeof emptySsh & { isNew: boolean }>(null)
  const save = () => edit && run(async () => {
    await post('api/ssh/connections', { name: edit.name.trim(), host: edit.host.trim(), port: Number(edit.port) || 22, user: edit.user.trim(), privateKey: edit.privateKey })
  }, '已保存，主机指纹已记下', () => { setEdit(null); s.reload() })
  const remove = async (name: string) => {
    if (await confirmAction(`删除 SSH 连接「${name}」？它的私钥也会从密钥库删掉。`, { title: '删除 SSH 连接', danger: true, okLabel: '确认删除' })) {
      run(() => del(`api/ssh/connections/${encodeURIComponent(name)}`), '已删除', s.reload)
    }
  }
  const setAll = (v: boolean) => run(() => post('api/ssh/settings', { allTickets: v }), '已保存', s.reload)
  const d = s.d
  return <>
    <div className="headrow"><h2>SSH</h2><button className="primary" disabled={busy} onClick={() => setEdit({ ...emptySsh, isNew: true })}>新增</button></div>
    <p className="meta">登记后，任务里可以直接 <span className="mono">ssh 名字</span>，scp、rsync、git 也能用。私钥存进密钥库，启动时按工单隔离加载与校验指纹（对不上就拒绝连接），AI 读不到私钥本身。</p>
    {d && <label className="check"><input type="checkbox" checked={!!d.allTickets} disabled={busy} onChange={e => setAll(e.target.checked)} />
      <span><b>所有任务都能用</b><small className="hint">关掉后，只有在密钥页授权了 SSH_KEY_名字 的任务能用</small></span></label>}
    {(d?.connections || []).map((c: any) => <div className="row" key={c.name}>
      <b className="mono">{c.name}</b>
      <span className="meta">{c.user}@{c.host}{c.port !== 22 ? `:${c.port}` : ''} · {c.keySet ? '已存私钥' : <span className="warn">缺私钥</span>}</span>
      <span className="actions">
        <button disabled={busy} onClick={() => setEdit({ name: c.name, host: c.host, port: String(c.port), user: c.user, privateKey: '', isNew: false })}>修改</button>
        <button className="ghost danger" disabled={busy} onClick={() => remove(c.name)}>删除</button>
      </span></div>)}
    {d && !(d.connections || []).length && <Empty>还没有登记 SSH 连接。</Empty>}
    {edit && <Sheet title={edit.isNew ? '新增 SSH 连接' : `修改 ${edit.name}`} onClose={() => setEdit(null)}>
      <label className="field"><span>名字</span><small className="hint">小写字母、数字和横线，任务里用 ssh 名字 连接</small>
        <input className="mono" value={edit.name} disabled={!edit.isNew} onChange={e => setEdit({ ...edit, name: e.target.value })} /></label>
      <label className="field"><span>地址</span><input className="mono" value={edit.host} onChange={e => setEdit({ ...edit, host: e.target.value })} /></label>
      <label className="field"><span>端口</span><input type="number" value={edit.port} onChange={e => setEdit({ ...edit, port: e.target.value })} /></label>
      <label className="field"><span>用户</span><input className="mono" value={edit.user} onChange={e => setEdit({ ...edit, user: e.target.value })} /></label>
      <label className="field"><span>私钥</span><small className="hint">{edit.isNew ? '粘贴整段私钥（BEGIN … PRIVATE KEY）；不能带口令' : '留空表示不改'}</small>
        <textarea className="big mono" rows={6} value={edit.privateKey} onChange={e => setEdit({ ...edit, privateKey: e.target.value })} /></label>
      <div className="actions"><button className="primary" disabled={busy || !edit.name || !edit.host || !edit.user} onClick={save}>保存（会连一次读主机指纹）</button></div>
    </Sheet>}
  </>
}

/* ---------- 密钥 ---------- */
export function Secrets() {
  const { d, err, reload } = usePoll<any>('api/secrets', 20000)
  const reqs = usePoll<any>('api/secrets/requests', 15000)
  const [edit, setEdit] = useState<null | { name: string; value: string; description: string; isNew: boolean }>(null)
  const { busy, run } = useAction()
  const pending = (reqs.d?.items || []).filter((r: any) => r.status === 'pending')
  const save = () => edit && run(() => edit.isNew
    ? post('api/secrets', { name: edit.name.trim(), value: edit.value, ...(edit.description.trim() ? { description: edit.description.trim() } : {}) })
    : put(`api/secrets/${encodeURIComponent(edit.name)}`, { ...(edit.value ? { value: edit.value } : {}), description: edit.description.trim() }), '已保存', () => { setEdit(null); reload() })
  return <><div className="headrow"><h1>密钥</h1><button className="primary" onClick={() => setEdit({ name: '', value: '', description: '', isNew: true })}>新增</button></div>
    {!!pending.length && <div className="card"><h2>AI 申请使用 <small>{pending.length}</small></h2>
      {pending.map((r: any) => <div key={r.id} className="row"><b className="mono">{r.name}</b><span>{r.why}</span><span className="meta"><a href={`#/tickets/${encodeURIComponent(r.ticketId)}`}>{r.ticketTitle}</a> · {ago(r.at)}</span>
        <span className="actions"><button className="primary" disabled={busy} onClick={() => run(() => post(`api/secrets/requests/${encodeURIComponent(r.id)}`, { decision: 'grant' }), '已授权', reqs.reload)}>授权</button><button disabled={busy} onClick={() => run(() => post(`api/secrets/requests/${encodeURIComponent(r.id)}`, { decision: 'deny' }), '已拒绝', reqs.reload)}>拒绝</button></span></div>)}
    </div>}
    <Loading d={d} err={err} />
    {(d?.items || []).map((x: any) => <div className="row" key={x.name}><b className="mono">{x.name}</b><span className="meta">{x.description || '（无描述）'} · {x.origin === 'ai' ? 'AI 存的' : '手动'}{x.lastUsedAt ? ` · 最近使用 ${ago(x.lastUsedAt)}` : ''}</span>
      <span className="actions"><button onClick={() => setEdit({ name: x.name, value: '', description: x.description || '', isNew: false })}>修改</button>
        <button type="button" className="ghost danger" disabled={busy} onClick={async () => {
          if (await confirmAction(`确定删除密钥「${x.name}」吗？授权该密钥的任务将无法读取它。`, { title: '删除密钥', danger: true, okLabel: '删除' })) {
            run(() => del(`api/secrets/${encodeURIComponent(x.name)}`), '已删除', reload)
          }
        }}>删除</button></span></div>)}
    {d && !(d.items || []).length && <Empty>还没有密钥。值加密保存，只有被授权的任务能拿到。</Empty>}
    <SecuritySentinelPanel />
    {edit && <Sheet title={edit.isNew ? '新增密钥' : `修改 ${edit.name}`} onClose={() => setEdit(null)}>
      {edit.isNew && <label className="field">名称（大写字母、数字、下划线）<input className="mono" value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value.toUpperCase() })} placeholder="API_TOKEN" /></label>}
      <label className="field">值{edit.isNew ? '' : '（留空=不改）'}<input type="password" autoComplete="new-password" value={edit.value} onChange={e => setEdit({ ...edit, value: e.target.value })} /></label>
      <label className="field">描述<input value={edit.description} onChange={e => setEdit({ ...edit, description: e.target.value })} /></label>
      <button className="primary wide" disabled={busy || (edit.isNew && (!edit.name || !edit.value))} onClick={save}>保存</button>
    </Sheet>}</>
}

/* ---------- 会商 ---------- */
const CSTATUS: Record<string, string> = { running: '进行中', done: '已完成', failed: '失败', cancelled: '已取消' }
export function Councils() {
  const [id] = segs()
  if (id) return <><a className="back" href="#/councils">← 会商</a><CouncilDetail id={id} full /></>
  return <CouncilList />
}
function CouncilList() {
  const { d, err, reload } = usePoll<any>('api/councils?limit=30', 10000)
  const [text, setText] = useState('')
  const { busy, run } = useAction()
  return <><h1>会商</h1>
    <div className="card"><textarea className="big" rows={3} value={text} onChange={e => setText(e.target.value)} placeholder="想让几个 AI 角色一起讨论什么？会商结束会出一份任务书。" />
      <div className="actions" style={{ marginTop: 10 }}><button className="primary" disabled={busy || !text.trim()} onClick={() => run(async () => { const r = await post('api/councils', { mode: 'brief', text }); setText(''); if (r?.id) location.hash = `#/councils/${encodeURIComponent(r.id)}` }, '会商已开始', reload)}>开始会商</button></div></div>
    <Loading d={d} err={err} />
    {(d?.items || []).map((c: any) => <a className="row" key={c.id} href={`#/councils/${encodeURIComponent(c.id)}`}><b>{c.topic.slice(0, 80)}</b><span className="meta">{c.mode === 'brief' ? '出任务书' : '出主意'} · {CSTATUS[c.status] || c.status} · {money(c.costUsd)} · {ago(c.createdAt)}</span></a>)}
    {d && !(d.items || []).length && <Empty>还没有会商。</Empty>}</>
}
export function CouncilDetail({ id, full = false }: { id: string; full?: boolean }) {
  const { d, err, reload } = usePoll<any>(`api/councils/${encodeURIComponent(id)}`, 3000)
  const [brief, setBrief] = useState<string | null>(null)
  const { busy, run } = useAction()
  const base = `api/councils/${encodeURIComponent(id)}`
  return <div className="card">
    {full && <h1>{d?.topic?.slice(0, 60) || '会商'}</h1>}
    <Loading d={d} err={err} />
    {d && <p className="meta">{CSTATUS[d.status] || d.status} · {d.phase} · {money(d.costUsd)}{d.ticketId ? <> · <a href={`#/tickets/${encodeURIComponent(d.ticketId)}`}>已开任务</a></> : null}</p>}
    {d?.error && <p className="warn">{d.error}</p>}
    {(d?.rounds || []).map((r: any) => <details key={r.n} open={r.n === (d.rounds.length)}><summary>第 {r.n} 轮</summary>
      {r.turns.map((t: any) => <div key={t.roleId} className="turn" data-st={t.status}><b>{t.name}</b>{t.status === 'running' ? <em> 发言中…</em> : t.status === 'failed' ? <em className="warn"> 失败</em> : null}<p>{t.text}</p></div>)}
    </details>)}
    {d?.brief && <><h2>任务书</h2>{brief === null ? <Markdown text={d.brief} /> : <textarea className="big" rows={10} value={brief} onChange={e => setBrief(e.target.value)} />}</>}
    <p className="actions">
      {d?.status === 'running' && <button className="danger" disabled={busy} onClick={() => run(() => post(`${base}/cancel`, {}), '已取消', reload)}>取消会商</button>}
      {d?.mode === 'brief' && d?.status === 'done' && !d.ticketId && <>
        {brief === null && <button onClick={() => setBrief(d.brief || '')}>改任务书</button>}
        <button className="primary" disabled={busy} onClick={() => run(async () => { const r = await post(`${base}/commit`, brief !== null ? { brief } : {}); if (r?.ticketId) location.hash = `#/tickets/${encodeURIComponent(r.ticketId)}` }, '已按任务书开工', reload)}>按任务书开工</button></>}
    </p>
  </div>
}

/* ---------- 全部功能索引（复用 nav.ts 单一真相源，兼容 #/more 旧书签） ---------- */
export function More({ onLogout }: { onLogout: () => void }) {
  const disabledPlugins = useDisabledPlugins()
  return (
    <div className="page">
      <header className="phead">
        <div>
          <h1>全部功能</h1>
          <p className="phead__sub">按业务域整理的 SuperAgent 全部工作台与运维入口</p>
        </div>
      </header>
      {NAV_GROUPS_ORDER.map(groupName => {
        const items = NAV_ITEMS.filter(item => item.group === groupName && isNavVisible(item, disabledPlugins))
        if (items.length === 0) return null
        return (
          <section className="menu" key={groupName}>
            <h2>{groupName}</h2>
            {items.map(item => (
              <a className="menu__item" key={item.key} href={`#/${item.key}`}>
                <Icon name={item.icon} size={19} />
                <span><b>{item.label}</b><span className="meta">{item.desc}</span></span>
                <Icon name="chev" size={16} />
              </a>
            ))}
          </section>
        )
      })}
      <section className="menu">
        <h2>会话与安全</h2>
        <button type="button" className="menu__item danger" onClick={onLogout}>
          <Icon name="logout" size={19} />
          <span><b>退出登录</b></span>
        </button>
      </section>
    </div>
  )
}
