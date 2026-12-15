import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyStagedWeb } from '../web/scripts/stage-web.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ghosyn-web-fixture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const folder of ['.vite','assets']) mkdirSync(join(dir,folder))
  const manifest = {
    'index.html': { isEntry:true, file: 'assets/main.js', dynamicImports: ['page.tsx'] },
    'page.tsx': { file: 'assets/page.js', css:['assets/page.css'] },
  }
  for (const [name, text] of Object.entries({
    'index.html': '<script type="module" src="./assets/main.js"></script><link rel="icon" href="./favicon.svg">',
    'assets/main.js': 'import("./page.js")', 'assets/page.js': 'export default 42', 'assets/page.css': '',
    'favicon.svg': '<svg/>', '.vite/manifest.json': JSON.stringify(manifest),
  })) writeFileSync(join(dir,name), text)
  return { dir, manifest }
}

test('reports stable content hashes for entrypoint, dynamic chunks and public links', t => {
  const { dir } = fixture(t)
  const first = verifyStagedWeb(dir)
  assert.equal(first.length, 6)
  assert.ok(first.every(x => /^[0-9a-f]{64}$/.test(x.sha256)))
  assert.deepEqual(verifyStagedWeb(dir), first)
  writeFileSync(join(dir,'assets/page.js'), 'export default 43')
  assert.notDeepEqual(verifyStagedWeb(dir), first)
})

test('fails on missing chunks or imported snowball keys before deployment', t => {
  const { dir, manifest } = fixture(t)
  manifest['page.tsx'].file = 'assets/not-copied.js'
  writeFileSync(join(dir,'.vite/manifest.json'), JSON.stringify(manifest))
  assert.throws(() => verifyStagedWeb(dir))
  manifest['page.tsx'].file = 'assets/page.js'
  manifest['index.html'].dynamicImports = ['missing-key']
  writeFileSync(join(dir,'.vite/manifest.json'), JSON.stringify(manifest))
  assert.throws(() => verifyStagedWeb(dir), /缺失的代码分块/)
})

test('rejects external or escaping file references and pages missing the runtime entry', t => {
  const { dir } = fixture(t)
  for (const src of ['https://example.invalid/asset.js','../sibling.js','/external.js']) {
    writeFileSync(join(dir,'index.html'), '<script src="' + src + '"></script>')
    assert.throws(() => verifyStagedWeb(dir))
  }
  writeFileSync(join(dir,'index.html'), '<main>bad entry</main>')
  assert.throws(() => verifyStagedWeb(dir), /未找到控制台入口/)
})
