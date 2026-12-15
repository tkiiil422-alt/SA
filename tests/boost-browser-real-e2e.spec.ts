/**
 * 真实无头 Chrome / Edge Playwright 端到端集成测试套件：
 * - 起本地双端口回环 HTTP 服务（serverA + serverB，构成真实跨域 iframe）及回环测试转发代理；
 * - 零伪造上下文，直接驱动真实 Chromium 核验证：
 *   1. 开放 Shadow DOM 穿透、同源 iframe 与双端口跨域 iframe 穿透及交互；
 *   2. browser_hover、browser_drag、browser_upload（含越权敏感文件拒绝）、右键/双击；
 *   3. noVNC 接管态直接画布 DOM 示教录制（点击、下拉选择、去抖输入、Tab/Enter/Escape 按键、顶层导航、标签切换）；
 *   4. 密码/OTP/银行卡字段客户端零明文读取脱敏（pauseForHuman）、与 vncAction 防重去重、停止/清空彻底卸载；
 *   5. replayRecordedSteps / browser.replayRecording 确定性重放与遇敏感步骤自动交还人工。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium, type BrowserContext } from 'playwright-core'
import { afterEach, describe, expect, it } from 'vitest'
import { observePage, resolveRefTarget } from '../src/browser/dom.ts'
import { allowedSites } from '../src/browser/network.ts'
import { replayRecordedSteps } from '../src/browser/recorder.ts'
import { PersonalBrowser } from '../src/browser/session.ts'

function findRealBrowserExecutable(): string | undefined {
  const candidates = process.platform === 'win32'
    ? [
        join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ]
  return candidates.find(p => existsSync(p))
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* ignore */ }
  }
})

async function listenServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as { port: number }
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  return { server, port: addr.port }
}

/** 构造本地双端口站点 + 回环正向路由代理，把合法公网形式测试域名透明映射至本地两台独立端口服务（零放松生产 SSRF 防护）。 */
async function startDualPortFixture() {
  const serverB = await listenServer((req, res) => {
    if (req.url === '/cross-frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><body>
        <h3>跨域嵌入框架</h3>
        <input id="cross-input" type="text" aria-label="跨域输入框" placeholder="跨域输入" />
        <button id="cross-btn" type="button" onclick="document.getElementById('cross-status').textContent='cross-clicked:' + document.getElementById('cross-input').value">跨域框按钮</button>
        <div id="cross-status">cross-idle</div>
      </body></html>`)
      return
    }
    res.writeHead(404).end('not found')
  })

  const serverA = await listenServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>真实浏览器交互实验室</title><style>
        body { font-family: sans-serif; padding: 12px; }
        #hover-box { display:inline-block; padding:8px 14px; border:1px solid #333; margin:4px; }
        #drag-card { display:inline-block; padding:10px 16px; background:#e0f2fe; border:1px solid #0284c7; margin:4px; cursor:grab; }
        #drop-zone { display:inline-block; padding:18px 28px; border:2px dashed #64748b; margin:4px; }
        iframe { width: 320px; height: 130px; border: 1px solid #999; display: block; margin: 6px 0; }
      </style></head><body>
        <h1>真实无头浏览器集成测试页</h1>
        <div id="shadow-host"></div>
        <div id="shadow-status">shadow-idle</div>

        <iframe name="same-origin-frame" src="/same-frame"></iframe>
        <iframe name="cross-origin-frame" src="http://embed.example.test/cross-frame"></iframe>

        <div id="hover-box" role="button" tabindex="0">悬停菜单触发器</div>
        <span id="hover-status">hover-idle</span>

        <div>
          <div id="drag-card" draggable="true" role="button" tabindex="0">可拖拽卡片</div>
          <div id="drop-zone" role="button" tabindex="0">拖拽目标区</div>
          <span id="drop-status">drop-idle</span>
        </div>

        <div>
          <label for="doc-upload">上传业务附件</label>
          <input id="doc-upload" type="file" aria-label="上传业务附件" />
          <span id="upload-status">upload-idle</span>
        </div>

        <div>
          <button id="adv-click-btn" type="button">右键或双击目标</button>
          <span id="ctx-status">ctx-idle</span>
          <span id="dbl-status">dbl-idle</span>
        </div>

        <script>
          // 1. Open Shadow DOM
          const host = document.getElementById('shadow-host');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<button id="shadow-btn" type="button">Shadow 内部按钮</button><p>Shadow 可见说明</p>';
          sr.getElementById('shadow-btn').addEventListener('click', () => {
            document.getElementById('shadow-status').textContent = 'shadow-clicked';
          });

          // 2. Hover
          document.getElementById('hover-box').addEventListener('mouseenter', () => {
            document.getElementById('hover-status').textContent = 'hovered-ok';
          });

          // 3. Drag & Drop
          const card = document.getElementById('drag-card');
          const zone = document.getElementById('drop-zone');
          card.addEventListener('dragstart', e => {
            e.dataTransfer?.setData('text/plain', 'card-42');
          });
          zone.addEventListener('dragover', e => { e.preventDefault(); });
          zone.addEventListener('drop', e => {
            e.preventDefault();
            const val = e.dataTransfer?.getData('text/plain') || 'card-42';
            document.getElementById('drop-status').textContent = 'dropped:' + val;
          });

          // 4. Upload
          document.getElementById('doc-upload').addEventListener('change', e => {
            const f = e.target.files && e.target.files[0];
            document.getElementById('upload-status').textContent = f ? ('uploaded:' + f.name + ':' + f.size) : 'empty';
          });

          // 5. Right-click & Double-click
          const adv = document.getElementById('adv-click-btn');
          adv.addEventListener('contextmenu', e => {
            e.preventDefault();
            document.getElementById('ctx-status').textContent = 'right-clicked';
          });
          adv.addEventListener('dblclick', () => {
            document.getElementById('dbl-status').textContent = 'double-clicked';
          });
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/same-frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><body>
        <button id="same-btn" type="button" onclick="document.getElementById('same-status').textContent='same-clicked'">同源框按钮</button>
        <div id="same-status">same-idle</div>
      </body></html>`)
      return
    }
    if (pathname === '/dual-port') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><body>
        <h1>双端口跨域测试主页面</h1>
        <iframe name="dual-port-cross" src="http://127.0.0.1:${serverB.port}/cross-frame" style="width:360px;height:150px"></iframe>
      </body></html>`)
      return
    }
    if (pathname === '/teach') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>示教录制工作台</title></head><body>
        <h1>示教工作台</h1>
        <label for="query-input">查询关键词</label>
        <input id="query-input" name="keyword" type="text" placeholder="请输入查询关键词" />
        <label for="dept-select">所属部门</label>
        <select id="dept-select" name="dept" aria-label="所属部门">
          <option value="all">全部部门</option>
          <option value="finance">财务部</option>
          <option value="eng">研发部</option>
        </select>
        <button id="apply-btn" type="button" onclick="document.getElementById('result-box').textContent='筛选结果:' + document.getElementById('query-input').value + '|' + document.getElementById('dept-select').value">提交筛选</button>
        <div id="result-box">initial</div>
        <a id="next-page-link" href="/teach-step2?code=oauth_secret_999&ok=1">前往第二步</a>
        <div id="key-log"></div>
        <iframe name="teach-cross-frame" src="http://embed.example.test/cross-frame" style="width:360px;height:140px;display:block;margin-top:8px;"></iframe>
        <script>
          window.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab') {
              document.getElementById('key-log').textContent += e.key + ',';
            }
          });
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/teach-step2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>示教第二步</title></head><body>
        <h2>已到达第二步页面</h2>
        <button id="step2-btn" type="button" onclick="document.getElementById('step2-state').textContent='step2-done'">确认完成</button>
        <div id="step2-state">waiting</div>
      </body></html>`)
      return
    }
    if (pathname === '/teach-tab2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>第二个标签页</title></head><body>
        <button id="tab2-btn" type="button" onclick="document.getElementById('tab2-out').textContent='tab2-ok'">标签二操作</button>
        <div id="tab2-out">tab2-init</div>
      </body></html>`)
      return
    }
    if (pathname === '/teach-sensitive') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>安全脱敏验证页</title></head><body>
        <h2>凭据与敏感输入表单</h2>
        <input id="note-input" name="remark" type="text" aria-label="公开备注" placeholder="输入公开备注" />
        <input id="pwd-input" name="password" type="password" aria-label="账户密码" />
        <input id="otp-input" name="otp_code" type="text" autocomplete="one-time-code" aria-label="短信验证码" />
        <input id="card-input" name="card_no" type="text" autocomplete="cc-number" placeholder="请输入银行卡号" />
        <div id="shadow-secret-host"></div>
        <script>
          const sh = document.getElementById('shadow-secret-host').attachShadow({ mode: 'open' });
          sh.innerHTML = '<input id="shadow-pwd" type="password" aria-label="Shadow 支付密码" />';
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/teach-otp-only') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html lang="zh-CN"><head><title>两步核验流程页</title></head><body>
        <input id="order-input" name="order_ref" type="text" aria-label="订单编号" placeholder="输入订单编号" />
        <button id="next-step-btn" type="button">下一步</button>
        <div id="otp-wrap"></div>
        <div id="order-echo">none</div>
        <script>
          document.getElementById('order-input').addEventListener('input', e => {
            document.getElementById('order-echo').textContent = e.target.value;
          });
          document.getElementById('next-step-btn').addEventListener('click', () => {
            document.getElementById('otp-wrap').innerHTML = '<input id="sms-otp" name="otp_code" type="text" autocomplete="one-time-code" aria-label="短信验证码" />';
          });
        </script>
      </body></html>`)
      return
    }
    res.writeHead(404).end('not found')
  })

  // 轻量级本地 HTTP 代理：将 app.example.test 路由至 serverA，embed.example.test 路由至 serverB
  const routerProxy = await listenServer((req, res) => {
    let parsed: URL
    try {
      parsed = new URL(req.url || '/', `http://${req.headers.host || 'app.example.test'}`)
    } catch {
      res.writeHead(400).end()
      return
    }
    const targetPort = parsed.hostname === 'embed.example.test' ? serverB.port : serverA.port
    const upReq = httpRequest({
      host: '127.0.0.1',
      port: targetPort,
      method: req.method,
      path: `${parsed.pathname}${parsed.search}`,
      headers: { ...req.headers, host: `127.0.0.1:${targetPort}` },
    }, upRes => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end()
    })
    req.pipe(upReq)
  })

  return { serverA, serverB, routerProxy }
}

type ObsView = {
  frameCount?: number
  elements: Array<{ ref: string; tag: string; text?: string; label?: string; inShadow?: boolean; frameIndex?: number; frameName?: string; type?: string }>
  visibleText?: string
  text?: string
  __images?: Array<{ mimeType: string; dataUrl: string }>
}

describe('真实无头 Chrome / Edge Playwright 端到端集成测试', () => {
  it('1. 真实 Chromium 完整验证 Shadow DOM、同源与双端口跨域 iframe 穿透、hover/drag/upload/右键/双击', async () => {
    const execPath = findRealBrowserExecutable()
    expect(execPath).toBeTruthy()

    const { serverA, serverB, routerProxy } = await startDualPortFixture()
    const stateDir = mkdtempSync(join(tmpdir(), 'ghosyn-real-e2e-'))
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
    const wsDir = join(stateDir, 'workspace')
    mkdirSync(wsDir, { recursive: true })
    const uploadDoc = join(wsDir, 'report.txt')
    writeFileSync(uploadDoc, 'hello real chromium upload\n', 'utf8')
    const vaultSecret = join(stateDir, 'vault.json')
    writeFileSync(vaultSecret, '{"secret":"must-block"}', 'utf8')

    let liveCtx: BrowserContext | undefined
    const browser = new PersonalBrowser({
      stateDir,
      workspaceRoot: wsDir,
      db: new DatabaseSync(':memory:'),
      sites: allowedSites('http://app.example.test,http://embed.example.test', { allowHttp: true }),
      allowHttp: true,
      headless: true,
      remoteEnabled: true,
      upstreamProxy: `http://127.0.0.1:${routerProxy.port}`,
      redact: s => s,
      paused: () => false,
      launch: async (folder, options) => {
        const ctx = await chromium.launchPersistentContext(folder, {
          ...options,
          executablePath: execPath,
          headless: true,
        })
        liveCtx = ctx
        return ctx
      },
    })
    cleanups.push(() => browser.shutdown())

    const opened = await browser.open('s_real_1', 'http://app.example.test/', 'bind-real-1')
    expect(opened.state).toBe('active')
    expect(liveCtx).toBeDefined()
    const page = liveCtx!.pages()[0]!

    // 等待同源和跨域子 iframe 加载就绪
    await page.waitForFunction('document.querySelectorAll("iframe").length === 2')
    await new Promise(resolve => setTimeout(resolve, 400))

    const obs = await browser.observe('s_real_1', { includeScreenshot: true }) as unknown as ObsView
    expect(obs.frameCount).toBeGreaterThanOrEqual(3)
    expect(obs.__images?.[0]?.dataUrl).toMatch(/^data:image\/jpeg;base64,/)

    // 1) 开放 Shadow DOM 穿透与点击
    const shadowBtn = obs.elements.find(e => e.inShadow && (e.text?.includes('Shadow 内部按钮')))
    expect(shadowBtn).toBeDefined()
    await browser.click('s_real_1', { ref: shadowBtn!.ref })
    expect(await page.locator('#shadow-status').textContent()).toBe('shadow-clicked')

    // 2) 同源子 iframe 穿透与点击
    const sameBtn = obs.elements.find(e => (e.frameIndex ?? 0) > 0 && e.text?.includes('同源框按钮'))
    expect(sameBtn).toBeDefined()
    await browser.click('s_real_1', { ref: sameBtn!.ref })
    const sameFrame = page.frames().find(f => f.name() === 'same-origin-frame')!
    expect(await sameFrame.locator('#same-status').textContent()).toBe('same-clicked')

    // 3) 跨域子 iframe（serverB 独立端口 -> embed.example.test）穿透、填表与点击
    const obs2 = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const crossInput = obs2.elements.find(e => (e.frameIndex ?? 0) > 0 && (e.label?.includes('跨域输入框') || e.text?.includes('跨域输入')))
    const crossBtn = obs2.elements.find(e => (e.frameIndex ?? 0) > 0 && e.text?.includes('跨域框按钮'))
    expect(crossInput).toBeDefined()
    expect(crossBtn).toBeDefined()
    await browser.type('s_real_1', { ref: crossInput!.ref, text: '跨域交互成功' })
    const obs3 = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const crossBtnAfter = obs3.elements.find(e => (e.frameIndex ?? 0) > 0 && e.text?.includes('跨域框按钮'))!
    await browser.click('s_real_1', { ref: crossBtnAfter.ref })
    const crossFrame = page.frames().find(f => f.name() === 'cross-origin-frame')!
    expect(await crossFrame.locator('#cross-status').textContent()).toBe('cross-clicked:跨域交互成功')

    // 4) browser_hover
    const obsHover = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const hoverEl = obsHover.elements.find(e => e.text?.includes('悬停菜单触发器'))!
    expect(hoverEl).toBeDefined()
    await browser.hover('s_real_1', { ref: hoverEl.ref })
    expect(await page.locator('#hover-status').textContent()).toBe('hovered-ok')

    // 5) browser_drag（HTML5 拖拽）
    const obsDrag = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const dragSrc = obsDrag.elements.find(e => e.text?.includes('可拖拽卡片'))!
    const dragDst = obsDrag.elements.find(e => e.text?.includes('拖拽目标区'))!
    expect(dragSrc).toBeDefined()
    expect(dragDst).toBeDefined()
    await browser.drag('s_real_1', { fromRef: dragSrc.ref, toRef: dragDst.ref })
    expect(await page.locator('#drop-status').textContent()).toBe('dropped:card-42')

    // 6) browser_upload（合法工作区文件成功 + vault.json 越权拒绝）
    const obsUp = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const fileInput = obsUp.elements.find(e => e.tag === 'input' && e.type === 'file')!
    expect(fileInput).toBeDefined()
    const upRes = await browser.upload('s_real_1', { ref: fileInput.ref, files: [uploadDoc] }) as { uploadedCount?: number }
    expect(upRes.uploadedCount).toBe(1)
    expect(await page.locator('#upload-status').textContent()).toContain('uploaded:report.txt:')
    await expect(browser.upload('s_real_1', { ref: fileInput.ref, files: [vaultSecret] })).rejects.toThrow(/禁止上传|仅允许上传/)

    // 7) 右键点击与双击
    const obsAdv = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const advBtn = obsAdv.elements.find(e => e.text?.includes('右键或双击目标'))!
    expect(advBtn).toBeDefined()
    await browser.click('s_real_1', { ref: advBtn.ref, button: 'right' })
    expect(await page.locator('#ctx-status').textContent()).toBe('right-clicked')
    const obsAdv2 = await browser.observe('s_real_1', { includeScreenshot: false }) as unknown as ObsView
    const advBtn2 = obsAdv2.elements.find(e => e.text?.includes('右键或双击目标'))!
    await browser.click('s_real_1', { ref: advBtn2.ref, clickCount: 2 })
    expect(await page.locator('#dbl-status').textContent()).toBe('double-clicked')

    // 8) 额外直接以双端口 127.0.0.1:portA + 127.0.0.1:portB 实测 observePage / resolveRefTarget 真实双端口跨域 iframe
    const directBrowser = await chromium.launch({ executablePath: execPath, headless: true })
    cleanups.push(() => directBrowser.close())
    const directPage = await directBrowser.newPage()
    await directPage.goto(`http://127.0.0.1:${serverA.port}/dual-port`, { waitUntil: 'networkidle' })
    const directObs = await observePage(directPage, { includeScreenshot: false })
    expect(directObs.frameCount).toBe(2)
    const directCrossBtn = directObs.elements.find(e => (e.frameIndex ?? 0) > 0 && e.text?.includes('跨域框按钮'))
    expect(directCrossBtn).toBeDefined()
    const directCrossTarget = await resolveRefTarget(directPage, directCrossBtn!.ref)
    expect(directCrossTarget).toBeDefined()
    expect(directCrossTarget!.frame?.url()).toContain(`127.0.0.1:${serverB.port}/cross-frame`)
    await directCrossTarget!.locator.click()
    expect(await directCrossTarget!.frame!.locator('#cross-status').textContent()).toContain('cross-clicked')
  }, 45_000)

  it('2. 真实 noVNC 接管态直接 DOM 示教录制（点击/下拉/去抖输入/按键/导航/切页/防重/密码脱敏/彻底卸载）与确定性重放', async () => {
    const execPath = findRealBrowserExecutable()
    expect(execPath).toBeTruthy()

    const { routerProxy } = await startDualPortFixture()
    const stateDir = mkdtempSync(join(tmpdir(), 'ghosyn-real-teach-'))
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))

    let liveCtx: BrowserContext | undefined
    const browser = new PersonalBrowser({
      stateDir,
      db: new DatabaseSync(':memory:'),
      sites: allowedSites('http://app.example.test,http://embed.example.test', { allowHttp: true }),
      allowHttp: true,
      headless: true,
      remoteEnabled: true,
      upstreamProxy: `http://127.0.0.1:${routerProxy.port}`,
      redact: s => s.replace('LEAK_ME_TOKEN_999', '***'),
      paused: () => false,
      launch: async (folder, options) => {
        const ctx = await chromium.launchPersistentContext(folder, {
          ...options,
          executablePath: execPath,
          headless: true,
        })
        liveCtx = ctx
        return ctx
      },
    })
    cleanups.push(() => browser.shutdown())

    const opened = await browser.open('s_teach', 'http://app.example.test/teach', 'bind-teach')
    const runId = opened.runId!
    await browser.control('s_teach', runId, 'takeover')
    const page = liveCtx!.pages()[0]!
    // 等待跨域子 iframe 加载完毕后再开启录制，验证主文档与跨域子 iframe 同时挂载安全 DOM 捕获桥
    await page.waitForFunction('document.querySelectorAll("iframe").length === 1')
    await new Promise(resolve => setTimeout(resolve, 300))
    await browser.recordControlAsync('s_teach', 'start')

    // 模拟用户在 noVNC 画布上直接操作页面（完全不走 remote() / vncAction()！）
    await page.locator('#query-input').click()
    await page.keyboard.type('季度财报', { delay: 20 })
    // 切换下拉框自动先冲刷去抖输入，再记录 select
    await page.locator('#dept-select').selectOption('finance')
    // 特殊按键 Tab / Escape
    await page.keyboard.press('Tab')
    await page.keyboard.press('Escape')
    // 点击提交筛选按钮
    await page.locator('#apply-btn').click()
    expect(await page.locator('#result-box').textContent()).toBe('筛选结果:季度财报|finance')

    // 直接在跨域子 iframe 内操作输入框与按钮，验证子 iframe DOM 录制捕获
    const teachCrossFrame = page.frames().find(f => f.name() === 'teach-cross-frame')!
    expect(teachCrossFrame).toBeDefined()
    await teachCrossFrame.locator('#cross-input').click()
    await page.keyboard.type('子框直录', { delay: 15 })
    await teachCrossFrame.locator('#cross-btn').click()
    expect(await teachCrossFrame.locator('#cross-status').textContent()).toBe('cross-clicked:子框直录')

    // 混用 vncAction 发送一次 Enter 按键，验证与 DOM 捕获桥防重去重（不会记录双份 Enter）
    await browser.vncAction('s_teach', runId, { action: 'key', key: 'Enter' })
    await new Promise(resolve => setTimeout(resolve, 120))

    // 点击顶层导航链接跳转至 /teach-step2?code=oauth_secret_999&ok=1（验证 URL 敏感查询参数自动脱敏）
    await Promise.all([
      page.waitForURL('**/teach-step2*'),
      page.locator('#next-page-link').click(),
    ])
    await page.waitForLoadState('domcontentloaded')
    await new Promise(resolve => setTimeout(resolve, 150))
    await page.locator('#step2-btn').click()
    expect(await page.locator('#step2-state').textContent()).toBe('step2-done')

    // 打开第二个标签页并操作，验证标签切换录制
    const tab2 = await liveCtx!.newPage()
    await tab2.goto('http://app.example.test/teach-tab2', { waitUntil: 'domcontentloaded' })
    await new Promise(resolve => setTimeout(resolve, 150))
    await tab2.locator('#tab2-btn').click()
    expect(await tab2.locator('#tab2-out').textContent()).toBe('tab2-ok')

    const stopped = await browser.recordControlAsync('s_teach', 'stop')
    expect(stopped.recording).toBe(false)

    // 校验录制的全部核心语义步骤（含跨域 iframe 与 URL 查询参数脱敏）
    const kinds = stopped.steps.map(s => s.kind)
    expect(kinds).toContain('open')
    expect(kinds).toContain('click')
    expect(kinds).toContain('type')
    expect(kinds).toContain('select')
    expect(kinds).toContain('press')
    expect(kinds).toContain('navigate')
    expect(kinds).toContain('switch_tab')

    expect(stopped.steps.some(s => s.kind === 'type' && s.text === '季度财报')).toBe(true)
    expect(stopped.steps.some(s => s.kind === 'select' && s.option === '财务部')).toBe(true)
    expect(stopped.steps.some(s => s.kind === 'type' && s.text === '子框直录' && s.target?.frameName === 'teach-cross-frame')).toBe(true)
    expect(stopped.steps.some(s => s.kind === 'click' && s.target?.css === '#cross-btn' && s.target?.frameName === 'teach-cross-frame')).toBe(true)
    expect(stopped.steps.some(s => s.kind === 'press' && s.key === 'Tab')).toBe(true)
    expect(stopped.steps.some(s => s.kind === 'press' && s.key === 'Escape')).toBe(true)
    // vncAction('Enter') 与 DOM keydown 去重：只保留 1 条 Enter
    expect(stopped.steps.filter(s => s.kind === 'press' && s.key === 'Enter')).toHaveLength(1)
    const navStep = stopped.steps.find(s => s.kind === 'navigate' && s.url?.includes('/teach-step2'))
    expect(navStep).toBeDefined()
    expect(navStep!.url).not.toContain('oauth_secret_999')
    expect(navStep!.url).toContain('ok=1')

    // 校验停止后主文档与子标签页 DOM 监听器均已彻底卸载，无残留钩子
    const stillArmedTab1 = await page.evaluate<boolean>('Boolean(window.__ghosynRecActive || window.__ghosynRecTeardown)')
    const stillArmedTab2 = await tab2.evaluate<boolean>('Boolean(window.__ghosynRecActive || window.__ghosynRecTeardown)')
    expect(stillArmedTab1).toBe(false)
    expect(stillArmedTab2).toBe(false)
    await tab2.close()

    // 校验客户端密码 / OTP / 银行卡 / Shadow DOM 密码（含 vncAction 键入）严格零读取脱敏
    await page.goto('http://app.example.test/teach-sensitive', { waitUntil: 'domcontentloaded' })
    await browser.recordControlAsync('s_teach', 'start')
    await page.locator('#note-input').click()
    await page.keyboard.type('普通说明', { delay: 15 })
    await page.locator('#pwd-input').click()
    await page.keyboard.type('TopSecretPass!9876', { delay: 10 })
    await page.locator('#otp-input').click()
    await page.keyboard.type('839201', { delay: 10 })
    await page.locator('#card-input').click()
    await page.keyboard.type('4111222233334444', { delay: 10 })
    // 先点普通字段清空 lastClickSensitive，再以脚本聚焦开放 Shadow DOM 内的密码框并用 vncAction('type') 键入，验证穿透检测防明文泄露
    await page.locator('#note-input').click()
    await page.evaluate('document.getElementById("shadow-secret-host").shadowRoot.getElementById("shadow-pwd").focus()')
    await browser.vncAction('s_teach', runId, { action: 'type', text: 'ShadowPass_MustNeverLeak!' })

    const sensitiveRec = await browser.recordControlAsync('s_teach', 'stop')
    const serialized = JSON.stringify(sensitiveRec.steps)
    expect(serialized).not.toContain('TopSecretPass!9876')
    expect(serialized).not.toContain('839201')
    expect(serialized).not.toContain('4111222233334444')
    expect(serialized).not.toContain('ShadowPass_MustNeverLeak!')
    expect(sensitiveRec.steps.some(s => s.kind === 'type' && s.text === '普通说明')).toBe(true)
    const redactedSteps = sensitiveRec.steps.filter(s => s.redacted === true && s.pauseForHuman === true)
    expect(redactedSteps.length).toBeGreaterThanOrEqual(4)

    // 校验 clear 也会彻底卸载主文档与子 iframe 页面监听器，以及 IME 组合输入期间不录制半成品拼音
    await page.goto('http://app.example.test/teach', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction('document.querySelectorAll("iframe").length === 1')
    await new Promise(resolve => setTimeout(resolve, 250))
    await browser.recordControlAsync('s_teach', 'start')
    const crossFrameForClear = page.frames().find(f => f.name() === 'teach-cross-frame')!
    expect(await page.evaluate<boolean>('Boolean(window.__ghosynRecActive)')).toBe(true)
    expect(await crossFrameForClear.evaluate<boolean>('Boolean(window.__ghosynRecActive)')).toBe(true)
    // 模拟 IME 组合输入：compositionstart 期间的拼音不落盘，compositionend 后仅保留最终汉字
    await page.evaluate(`(() => {
      const el = document.getElementById('query-input');
      el.focus();
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.value = 'zhongwen_pinyin_tmp';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'zhongwen_pinyin_tmp' }));
      el.value = '中文组合完成';
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文组合完成' }));
    })()`)
    const imeStopped = await browser.recordControlAsync('s_teach', 'stop')
    expect(JSON.stringify(imeStopped.steps)).not.toContain('zhongwen_pinyin_tmp')
    expect(imeStopped.steps.some(s => s.kind === 'type' && s.text === '中文组合完成')).toBe(true)

    await browser.recordControlAsync('s_teach', 'start')
    const cleared = await browser.recordControlAsync('s_teach', 'clear')
    expect(cleared.recording).toBe(false)
    expect(cleared.steps).toHaveLength(0)
    expect(await page.evaluate<boolean>('Boolean(window.__ghosynRecActive)')).toBe(false)
    expect(await crossFrameForClear.evaluate<boolean>('Boolean(window.__ghosynRecActive)')).toBe(false)

    // 确定性重放验证：1) 在干净的 /teach 页面重放主标签 + 跨域子 iframe 流程 -> 跳转第二步 -> 点击确认
    const switchIdx = stopped.steps.findIndex(s => s.kind === 'switch_tab')
    const mainTabSteps = switchIdx > 0 ? stopped.steps.slice(0, switchIdx) : stopped.steps
    const beforeNavIdx = mainTabSteps.findIndex(s => s.target?.css === '#next-page-link')
    expect(beforeNavIdx).toBeGreaterThan(0)

    await page.goto('http://app.example.test/teach', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction('document.querySelectorAll("iframe").length === 1')
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(await page.locator('#result-box').textContent()).toBe('initial')

    const formAndCrossFrameRes = await replayRecordedSteps(page, mainTabSteps.slice(0, beforeNavIdx), {
      isAllowedUrl: u => u.startsWith('http://app.example.test'),
    })
    expect(formAndCrossFrameRes.pausedForHuman).toBe(false)
    expect(formAndCrossFrameRes.outcomes.every(o => o.ok)).toBe(true)
    expect(await page.locator('#result-box').textContent()).toBe('筛选结果:季度财报|finance')
    const replayedCrossFrame = page.frames().find(f => f.name() === 'teach-cross-frame')!
    expect(await replayedCrossFrame.locator('#cross-status').textContent()).toBe('cross-clicked:子框直录')

    const fullReplayRes = await replayRecordedSteps(page, mainTabSteps.slice(beforeNavIdx), {
      isAllowedUrl: u => u.startsWith('http://app.example.test'),
    })
    expect(fullReplayRes.pausedForHuman).toBe(false)
    expect(fullReplayRes.outcomes.every(o => o.ok)).toBe(true)
    expect(page.url()).toContain('/teach-step2')
    expect(await page.locator('#step2-state').textContent()).toBe('step2-done')

    // 2) 两步核验页真实录制（先填订单号 -> 点下一步动态展示 OTP 框 -> 输入脱敏 OTP），并通过 browser.replayRecording 验证先完成公开步再精准在 OTP 步骤暂停交还
    await page.goto('http://app.example.test/teach-otp-only', { waitUntil: 'domcontentloaded' })
    await browser.recordControlAsync('s_teach', 'start')
    await page.locator('#order-input').click()
    await page.keyboard.type('ORD-2026-88', { delay: 15 })
    await page.locator('#next-step-btn').click()
    await page.locator('#sms-otp').click()
    await page.keyboard.type('994411', { delay: 10 })
    const otpRec = await browser.recordControlAsync('s_teach', 'stop')
    expect(JSON.stringify(otpRec.steps)).not.toContain('994411')

    const savedOtp = browser.recorder.saveRecording({
      sessionId: 's_teach',
      title: '订单核验含短信口令',
      startUrl: 'http://app.example.test/teach-otp-only',
      steps: otpRec.steps,
    })
    await page.goto('http://app.example.test/teach-otp-only', { waitUntil: 'domcontentloaded' })
    expect(await page.locator('#order-echo').textContent()).toBe('none')
    await browser.control('s_teach', runId, 'resume')
    const pausedReplay = await browser.replayRecording('s_teach', savedOtp, { binding: 'bind-teach' }) as {
      state?: string
      replay?: { completed: number; pausedForHuman: boolean }
    }
    expect(pausedReplay.state).toBe('human')
    expect(pausedReplay.replay?.pausedForHuman).toBe(true)
    expect(pausedReplay.replay!.completed).toBeGreaterThanOrEqual(3)
    expect(await page.locator('#order-echo').textContent()).toBe('ORD-2026-88')

    // 3) 位于已含密码框的页面直接调用 replayRecording，也应返回结构一致的 pausedForHuman 结果对象
    await page.goto('http://app.example.test/teach-sensitive', { waitUntil: 'domcontentloaded' })
    const directSensitiveReplay = await browser.replayRecording('s_teach', {
      startUrl: 'http://app.example.test/teach-sensitive',
      steps: sensitiveRec.steps,
    }, { binding: 'bind-teach' }) as {
      state?: string
      replay?: { completed: number; pausedForHuman: boolean }
    }
    expect(directSensitiveReplay.state).toBe('human')
    expect(directSensitiveReplay.replay?.pausedForHuman).toBe(true)
  }, 45_000)
})
