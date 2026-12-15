// Build a fresh, isolated Web bundle for manual review. Never replace live assets.
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

function localFile(root, name) {
  if (typeof name !== 'string' || !name || name.length > 512
    || /^[a-z][a-z0-9+.-]*:/i.test(name) || isAbsolute(name)
    || /[\\?#%]/.test(name) || name.split('/').includes('..')) {
    throw new Error('构建引用不是 bundle 内的相对路径')
  }
  const path = realpathSync(resolve(root, name))
  const fromRoot = relative(root, path)
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith('..' + sep)
    || isAbsolute(fromRoot) || !statSync(path).isFile()) {
    throw new Error('构建引用超出 bundle 或不是文件')
  }
  return path
}

/** Check the actual entrypoint and all manifest chunks, without starting a service. */
export function verifyStagedWeb(dir) {
  const root = realpathSync(dir)
  const html = readFileSync(localFile(root, 'index.html'), 'utf8')
  const manifest = JSON.parse(readFileSync(localFile(root, '.vite/manifest.json'), 'utf8'))
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('缺少 Vite 构建清单')
  }
  const files = new Set(['index.html', '.vite/manifest.json'])
  let entryScript = false
  for (const tag of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const raw = tag[0]
    const match = /\b(?:src|href)=["']([^"']+)["']/i.exec(raw)
    if (!match) continue
    const file = match[1].replace(/^\.\//, '')
    files.add(file)
    if (tag[1].toLowerCase() === 'script' && file.endsWith('.js')) entryScript = true
  }
  if (!entryScript) throw new Error('未找到控制台入口脚本')
  for (const chunk of Object.values(manifest)) {
    if (!chunk || typeof chunk.file !== 'string') throw new Error('Vite 清单缺少输出文件')
    files.add(chunk.file)
    for (const file of [...(chunk.css ?? []), ...(chunk.assets ?? [])]) files.add(file)
    for (const dep of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
      if (!Object.hasOwn(manifest, dep)) throw new Error('Vite 清单引用了缺失的代码分块')
    }
  }
  return Array.from(files).sort().map(file => {
    const buff = readFileSync(localFile(root, file))
    return { file, bytes: buff.length, sha256: createHash('sha256').update(buff).digest('hex') }
  })
}

export async function stageWeb() {
  const web = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const base = mkdtempSync(join(tmpdir(), 'ghosyn-web-stage-'))
  const out = join(base, 'web')
  const envDir = join(base, 'empty-env')
  mkdirSync(envDir)
  const { build } = await import('vite')
  await build({
    root: web,
    configFile: join(web, 'vite.config.ts'),
    mode: 'production',
    envDir,
    // None of Ghosyn's Web code depends on VITE_* preload; don't bundle caller env.
    envPrefix: 'GHOSYN_STAGE_NO_PUBLIC_ENV_',
    build: { outDir: out, emptyOutDir: false, manifest: true, sourcemap: false },
  })
  const files = verifyStagedWeb(out)
  const fingerprint = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  writeFileSync(join(base, 'verified-web.json'), JSON.stringify({ fingerprint, files }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 })
  return { out, files: files.length, fingerprint }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) {
    console.error('本工具不接收目标目录，只写入本次新建的临时目录。')
    process.exitCode = 1
  } else {
    stageWeb().then(result => console.log(JSON.stringify(result)), error => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    })
  }
}
