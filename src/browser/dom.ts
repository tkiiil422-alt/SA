/**
 * 类 MUSE 浏览器页面感知模块（增强版）：
 * - 递归穿透开放 Shadow DOM 与嵌套 iframe（含同源及 Playwright 可访问子 Frame）
 * - 提取视口可交互元素索引（@e1..@e120，包含文件上传 input[type=file]）
 * - 坐标自动折算至顶层视口坐标系，脱敏密码与敏感查询参数，附带多标签与截图
 */
import type { Frame, Locator, Page } from 'playwright-core'

export interface BrowserElement {
  ref: string
  tag: string
  role?: string
  type?: string
  label?: string
  text: string
  href?: string
  value?: string
  disabled?: boolean
  checked?: boolean
  sensitive?: boolean
  /** 所在 iframe 索引（顶层文档省略，子 iframe 从 1 开始）。 */
  frameIndex?: number
  /** 所在 iframe 名称或来源摘要。 */
  frameName?: string
  /** 是否位于开放 Shadow DOM 内部。 */
  inShadow?: boolean
  box: { x: number; y: number; width: number; height: number }
}

export interface BrowserTabInfo {
  index: number
  title: string
  origin: string
  active: boolean
}

export interface BrowserObserveResult {
  origin: string
  pathname: string
  title: string
  scroll: { x: number; y: number; width: number; height: number; viewportWidth: number; viewportHeight: number }
  elements: BrowserElement[]
  visibleText: string
  tabs: BrowserTabInfo[]
  frameCount?: number
  screenshotBase64?: string
}

const MAX_ELEMENTS = 120
const MAX_VISIBLE_TEXT = 4500
const MAX_SCREENSHOT_BASE64 = 1_200_000
const MAX_IFRAMES = 12

const SENSITIVE_FIELD_RE = /pass|pwd|secret|token|otp|totp|captcha|pin|cvv|cvc|card|bank|id.?card|密码|验证码|口令|银行卡|身份证/i

function cleanHref(raw: string | undefined, baseOrigin: string): string | undefined {
  if (!raw) return undefined
  try {
    const parsed = new URL(raw, baseOrigin)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    parsed.username = ''
    parsed.password = ''
    parsed.hash = ''
    // 不回传 query 中的 token/secret/code 参数原文
    for (const k of [...parsed.searchParams.keys()]) {
      if (/token|secret|key|code|auth|pass|sig/i.test(k)) {
        parsed.searchParams.set(k, '***')
      }
    }
    return parsed.toString()
  } catch {
    return undefined
  }
}

export async function listBrowserTabs(page: Page): Promise<BrowserTabInfo[]> {
  try {
    const pages = typeof page.context === 'function' ? page.context().pages() : [page]
    const tabs: BrowserTabInfo[] = []
    for (let i = 0; i < pages.length; i += 1) {
      const p = pages[i]!
      if (p.isClosed()) continue
      let origin = ''
      try { origin = new URL(p.url()).origin } catch { origin = '' }
      let title = ''
      try { title = (await p.title()).slice(0, 80) } catch { title = '' }
      tabs.push({ index: i, title: title || origin || '新标签页', origin, active: p === page })
    }
    return tabs
  } catch {
    return []
  }
}

/** 构造在单个 Frame 内运行的 DOM + Shadow DOM 递归采集脚本（纯字符串，确保跨 Playwright / 沙箱环境稳定）。 */
function buildFrameObserveScript(limit: number, startSeq: number, offsetX: number, offsetY: number, frameIndex: number, frameName: string): string {
  const safeFrameName = JSON.stringify(frameName)
  return `((limit, startSeq, offsetX, offsetY, frameIndex, frameName) => {
    const selector = [
      'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select', 'summary',
      '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="combobox"]',
      '[role="tab"]', '[role="menuitem"]', '[role="checkbox"]', '[role="radio"]',
      '[role="switch"]', '[contenteditable="true"]', '[contenteditable=""]', '[tabindex]:not([tabindex="-1"])',
      '[draggable="true"]'
    ].join(',');
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;

    // 递归清理旧 data-sa-ref 并穿透所有开放 ShadowRoot 收集候选交互元素与可见文本
    const seen = new Set();
    const candidates = [];
    const shadowTexts = [];

    function walkRoot(root, inShadow, depth) {
      if (!root || depth > 8) return;
      try {
        const old = root.querySelectorAll('[data-sa-ref]');
        for (let i = 0; i < old.length; i += 1) old[i].removeAttribute('data-sa-ref');
      } catch {}
      try {
        const matched = root.querySelectorAll(selector);
        for (let i = 0; i < matched.length; i += 1) {
          const el = matched[i];
          if (!seen.has(el)) {
            seen.add(el);
            candidates.push({ el, inShadow });
          }
        }
      } catch {}
      try {
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i += 1) {
          const node = all[i];
          if (node && node.shadowRoot) {
            if (shadowTexts.length < 30) {
              const t = (node.shadowRoot.textContent || '').replace(/\\s+/g, ' ').trim();
              if (t) shadowTexts.push(t.slice(0, 300));
            }
            walkRoot(node.shadowRoot, true, depth + 1);
          }
        }
      } catch {}
    }

    walkRoot(document, false, 0);

    const rawElements = [];
    let seq = startSeq;
    let added = 0;
    for (const entry of candidates) {
      if (added >= limit) break;
      const el = entry.el;
      const tag = (el.tagName || '').toLowerCase();
      const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : undefined;
      const isFileInput = tag === 'input' && inputType === 'file';
      const style = window.getComputedStyle(el);
      if (!isFileInput && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue;
      const rect = el.getBoundingClientRect();
      if (!isFileInput) {
        if (rect.width < 2 || rect.height < 2) continue;
        if (rect.bottom < -vh || rect.top > vh * 2 || rect.right < -200 || rect.left > vw + 200) continue;
      }
      seq += 1;
      added += 1;
      const refId = 'e' + seq;
      el.setAttribute('data-sa-ref', refId);
      const role = el.getAttribute('role') || undefined;
      const ariaLabel = (el.getAttribute('aria-label') || '').trim();
      const placeholder = (el.getAttribute('placeholder') || '').trim();
      const nameAttr = (el.getAttribute('name') || '').trim();
      const titleAttr = (el.getAttribute('title') || '').trim();
      let associatedLabel = '';
      if (el.id) {
        try {
          const rootNode = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
          const lbl = rootNode && rootNode.querySelector ? rootNode.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
          associatedLabel = (lbl && lbl.textContent ? lbl.textContent : '').trim();
        } catch {}
      }
      if (!associatedLabel) {
        const parentLabel = el.closest ? el.closest('label') : null;
        if (parentLabel) associatedLabel = (parentLabel.textContent || '').trim();
      }
      const label = (ariaLabel || associatedLabel || placeholder || titleAttr || nameAttr || (isFileInput ? '文件上传' : '')).replace(/\\s+/g, ' ').slice(0, 80);
      const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const sensitive = inputType === 'password'
        || /one-time-code|cc-/i.test(el.getAttribute('autocomplete') || '')
        || /pass|pwd|secret|token|otp|captcha|cvv|card|密码|验证码/i.test(label + ' ' + nameAttr + ' ' + el.id);
      let val = undefined;
      if (!sensitive) {
        if (tag === 'select') {
          const opt = el.options && el.options[el.selectedIndex];
          val = (opt && opt.text ? opt.text.trim() : el.value || '').slice(0, 60) || undefined;
        } else if ((tag === 'input' || tag === 'textarea') && inputType !== 'checkbox' && inputType !== 'radio' && !isFileInput) {
          if (el.value) val = String(el.value).slice(0, 80);
        } else if (el.isContentEditable) {
          const rawEditable = (el.innerText || '').trim();
          if (rawEditable) val = rawEditable.slice(0, 80);
        }
      }
      const checked = (inputType === 'checkbox' || inputType === 'radio')
        ? !!el.checked
        : el.getAttribute('aria-checked') === 'true' ? true
        : el.getAttribute('aria-checked') === 'false' ? false : undefined;
      const hrefAttr = tag === 'a' ? (el.getAttribute('href') || undefined) : undefined;
      const item = {
        ref: '@' + refId,
        tag,
        text: text || label || placeholder || '',
        box: {
          x: Math.round(offsetX + rect.left + rect.width / 2),
          y: Math.round(offsetY + rect.top + rect.height / 2),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
      if (role) item.role = role;
      if (inputType) item.type = inputType;
      if (label) item.label = label;
      if (hrefAttr) item.href = hrefAttr;
      if (val !== undefined) item.value = val;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
      if (checked !== undefined) item.checked = checked;
      if (sensitive) item.sensitive = true;
      if (entry.inShadow) item.inShadow = true;
      if (frameIndex > 0) {
        item.frameIndex = frameIndex;
        if (frameName) item.frameName = frameName;
      }
      rawElements.push(item);
    }
    const bodyText = ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').trim();
    const extraShadow = shadowTexts.filter(t => !bodyText.includes(t.slice(0, 40))).join('\\n');
    const combinedText = extraShadow ? (bodyText ? bodyText + '\\n' + extraShadow : extraShadow) : bodyText;
    return {
      scroll: {
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        width: Math.round(document.documentElement.scrollWidth || vw),
        height: Math.round(document.documentElement.scrollHeight || vh),
        viewportWidth: vw,
        viewportHeight: vh,
      },
      elements: rawElements,
      visibleText: combinedText,
      lastSeq: seq,
    };
  })(${limit}, ${startSeq}, ${offsetX}, ${offsetY}, ${frameIndex}, ${safeFrameName})`
}

interface RawFrameSnapshot {
  scroll?: BrowserObserveResult['scroll']
  elements: BrowserElement[]
  visibleText: string
  lastSeq?: number
}

export async function observePage(
  page: Page,
  opts?: { includeScreenshot?: boolean; maxElements?: number },
): Promise<BrowserObserveResult> {
  const maxElements = Math.max(10, Math.min(MAX_ELEMENTS, opts?.maxElements ?? MAX_ELEMENTS))
  let currentUrl = ''
  try { currentUrl = page.url() } catch { currentUrl = '' }
  let origin = ''
  let pathname = '/'
  try {
    const parsed = new URL(currentUrl)
    origin = parsed.origin
    pathname = parsed.pathname || '/'
  } catch { /* 空白或异常地址保持空 */ }

  let title = ''
  try { title = (await page.title()).slice(0, 120) } catch { title = '' }

  const domSnapshot = await (page as unknown as { evaluate: <T>(expr: string) => Promise<T> })
    .evaluate<RawFrameSnapshot>(buildFrameObserveScript(maxElements, 0, 0, 0, 0, ''))
    .catch(() => ({
      scroll: { x: 0, y: 0, width: 1280, height: 800, viewportWidth: 1280, viewportHeight: 800 },
      elements: [] as BrowserElement[],
      visibleText: '',
      lastSeq: 0,
    }))

  const collectedElements: BrowserElement[] = [...(domSnapshot?.elements ?? [])]
  const textParts: string[] = []
  if (domSnapshot?.visibleText) textParts.push(domSnapshot.visibleText)
  let seq = typeof domSnapshot?.lastSeq === 'number' ? domSnapshot.lastSeq : collectedElements.length
  let frameCount = 1

  // 穿透页面内的所有可访问 iframe（同源与 Playwright 子 Frame）
  if (typeof page.frames === 'function' && collectedElements.length < maxElements) {
    const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : undefined
    const childFrames = page.frames()
      .filter(f => f !== mainFrame && !f.isDetached())
      .slice(0, MAX_IFRAMES)

    for (let idx = 0; idx < childFrames.length; idx += 1) {
      const frame = childFrames[idx]!
      const remaining = maxElements - collectedElements.length
      if (remaining <= 0) break
      const frameIndex = idx + 1
      let frameOffset = { x: 0, y: 0 }
      try {
        const frameEl = typeof frame.frameElement === 'function' ? await frame.frameElement() : null
        const box = frameEl && typeof frameEl.boundingBox === 'function' ? await frameEl.boundingBox() : null
        if (box) frameOffset = { x: box.x, y: box.y }
      } catch { /* 跨域或已分离 frame 保持 0 偏移 */ }
      let frameName = ''
      try {
        frameName = (typeof frame.name === 'function' ? frame.name() : '') || ''
        if (!frameName && typeof frame.url === 'function') {
          const fu = frame.url()
          if (fu && fu !== 'about:blank') {
            try { frameName = new URL(fu).host } catch { frameName = fu.slice(0, 40) }
          }
        }
      } catch { frameName = '' }
      const childSnap = await (frame as unknown as { evaluate: <T>(expr: string) => Promise<T> })
        .evaluate<RawFrameSnapshot>(buildFrameObserveScript(remaining, seq, frameOffset.x, frameOffset.y, frameIndex, frameName))
        .catch(() => null)
      if (!childSnap) continue
      frameCount += 1
      if (Array.isArray(childSnap.elements) && childSnap.elements.length > 0) {
        collectedElements.push(...childSnap.elements)
      }
      seq = typeof childSnap.lastSeq === 'number' ? childSnap.lastSeq : seq + (childSnap.elements?.length ?? 0)
      if (childSnap.visibleText && childSnap.visibleText.trim()) {
        textParts.push(`[iframe:${frameName || `#${frameIndex}`}]\n${childSnap.visibleText.slice(0, 1000)}`)
      }
    }
  }

  const elements: BrowserElement[] = collectedElements.map(el => ({
    ...el,
    ...(el.href ? { href: cleanHref(el.href, origin || currentUrl) } : {}),
    ...(el.sensitive || SENSITIVE_FIELD_RE.test(`${el.label ?? ''} ${el.text ?? ''}`)
      ? { sensitive: true, value: undefined }
      : {}),
  }))

  let screenshotBase64: string | undefined
  if (opts?.includeScreenshot !== false && typeof page.screenshot === 'function') {
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality: 65, timeout: 6000 })
      const b64 = buf.toString('base64')
      if (b64.length <= MAX_SCREENSHOT_BASE64) {
        screenshotBase64 = b64
      }
    } catch { /* 截图失败不影响 DOM 观测返回 */ }
  }

  const tabs = await listBrowserTabs(page)
  const visibleText = textParts.join('\n\n').slice(0, MAX_VISIBLE_TEXT)

  return {
    origin,
    pathname,
    title,
    scroll: domSnapshot?.scroll ?? { x: 0, y: 0, width: 1280, height: 800, viewportWidth: 1280, viewportHeight: 800 },
    elements,
    visibleText,
    tabs,
    ...(frameCount > 1 ? { frameCount } : {}),
    ...(screenshotBase64 ? { screenshotBase64 } : {}),
  }
}

export function normalizeRefId(ref: string): string | undefined {
  const trimmed = ref.trim()
  if (!trimmed) return undefined
  const m = /^@?(e\d{1,3})$/i.exec(trimmed)
  return m ? m[1]!.toLowerCase() : undefined
}

export function resolveRefLocator(page: Page, ref: string): Locator | undefined {
  const id = normalizeRefId(ref)
  if (!id || typeof page.locator !== 'function') return undefined
  return page.locator(`[data-sa-ref="${id}"]`).first()
}

/**
 * 跨顶层文档、Shadow DOM 与所有子 iframe 解析 `@eN` 元素定位器。
 * Playwright CSS 选择器原生穿透开放 Shadow DOM；本函数额外遍历 `page.frames()` 实现完整 iframe 穿透。
 */
export async function resolveRefTarget(page: Page, ref: string): Promise<{ locator: Locator; frame?: Frame } | undefined> {
  const id = normalizeRefId(ref)
  if (!id) return undefined
  const selector = `[data-sa-ref="${id}"]`
  if (typeof page.locator === 'function') {
    const mainLoc = page.locator(selector).first()
    try {
      if (await mainLoc.count() > 0) {
        return { locator: mainLoc, frame: typeof page.mainFrame === 'function' ? page.mainFrame() : undefined }
      }
    } catch { /* 继续查找子 iframe */ }
  }
  if (typeof page.frames === 'function') {
    const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : undefined
    for (const frame of page.frames()) {
      if (frame === mainFrame || frame.isDetached() || typeof frame.locator !== 'function') continue
      const loc = frame.locator(selector).first()
      try {
        if (await loc.count() > 0) {
          return { locator: loc, frame }
        }
      } catch { /* 跳过不可访问 frame */ }
    }
  }
  return undefined
}
