/**
 * 「示教成技能（Teach-a-Task）」浏览器操作录制与重放引擎：
 * - 在人工接管远程浏览器期间捕获脱敏语义操作流（绝不记录密码、验证码、银行卡或敏感令牌明文）
 * - 支持将操作流参数化（如 `{{keyword}}`）、一键编译为可复用 SOP 技能（写入 SkillStore）或定时浏览器巡检（写入 SchedulerService）
 * - 支持在个人浏览器中按语义定位器（aria-label / text / role / CSS / 坐标兜底）确定性重放，遇到登录/验证码自动交由人工接管
 */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Page } from 'playwright-core'

export type RecordedActionKind =
  | 'open'
  | 'click'
  | 'type'
  | 'press'
  | 'scroll'
  | 'navigate'
  | 'select'
  | 'switch_tab'
  | 'hover'
  | 'wait'

export interface SemanticTarget {
  tag?: string
  role?: string
  ariaLabel?: string
  text?: string
  placeholder?: string
  name?: string
  css?: string
  /** 所在子 iframe 索引（顶层文档省略，子 iframe 从 1 开始）。 */
  frameIndex?: number
  /** 所在子 iframe 名称或来源主机名。 */
  frameName?: string
  x?: number
  y?: number
}

export interface RecordedBrowserStep {
  index: number
  kind: RecordedActionKind
  at: string
  url?: string
  target?: SemanticTarget
  /** 非敏感输入文本（支持 `{{paramName}}` 模板占位符）。 */
  text?: string
  /** DOM 录制捕获的完整字段值：重放时优先覆盖填写（fill），避免重复拼接。 */
  replace?: boolean
  key?: string
  deltaY?: number
  command?: 'back' | 'forward' | 'reload' | 'goto'
  tabIndex?: number
  option?: string
  ms?: number
  /** 敏感字段自动脱敏标记：重放时自动暂停并交还人工输入。 */
  redacted?: boolean
  pauseForHuman?: boolean
  paramName?: string
  note?: string
}

export interface BrowserRecordingRecord {
  id: string
  sessionId: string
  title: string
  description: string
  startUrl: string
  profileId: string
  steps: RecordedBrowserStep[]
  params: string[]
  skillId?: string | null
  scheduleId?: string | null
  createdAt: string
  updatedAt: string
}

interface ActiveRecording {
  sessionId: string
  profileId: string
  startUrl: string
  startedAt: string
  steps: RecordedBrowserStep[]
}

const SENSITIVE_HINT_RE = /pass|pwd|secret|token|otp|totp|captcha|pin|cvv|cvc|card|bank|id.?card|密码|验证码|口令|银行卡|身份证/i
const SENSITIVE_VALUE_RE = /^(?:\d{4,8}|sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|eyJ[a-zA-Z0-9_-]{16,})$/

export function extractTemplateParams(steps: readonly RecordedBrowserStep[]): string[] {
  const found = new Set<string>()
  const re = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g
  for (const s of steps) {
    if (s.paramName) found.add(s.paramName)
    for (const field of [s.text, s.url, s.option]) {
      if (!field) continue
      let m: RegExpExecArray | null
      while ((m = re.exec(field)) !== null) {
        if (m[1]) found.add(m[1])
      }
    }
  }
  return [...found]
}

export function substituteTemplate(raw: string | undefined, vars: Record<string, string>): string {
  if (!raw) return ''
  return raw.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_all, key: string) => (
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : ''
  ))
}

/** 对录制入库的 URL 执行脱敏：剥离 userinfo 与敏感查询参数（token/code/secret 等），避免 OAuth 凭据落盘。 */
export function sanitizeRecordedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    u.username = ''
    u.password = ''
    for (const k of [...u.searchParams.keys()]) {
      if (/token|secret|key|code|auth|pass|sig|ticket|session/i.test(k)) {
        u.searchParams.set(k, '***')
      }
    }
    return u.toString()
  } catch {
    return trimmed
  }
}

/**
 * 构造注入至真实 Playwright 页面及子 iframe 的安全 DOM 示教捕获脚本（适配 noVNC 直接画布交互）：
 * - 捕获点击、下拉选择、去抖输入（兼容中文 IME 组合输入）、回车/Esc/Tab 按键与顶层标签页聚焦（兼容开放 Shadow DOM 与子 iframe）；
 * - 客户端严格拦截密码/OTP/验证码/银行卡/文本掩码等敏感字段：严禁读取 `.value`/`.innerText`/`event.data`，直接产出脱敏 `sensitive: true` 事件；
 * - 幂等安装，并暴露 `__ghosynRecFlush`、`__ghosynRecCancelPending` 与 `__ghosynRecTeardown` 供防重与停止/清空时彻底卸载全部监听器。
 */
export function buildDomCaptureInstallScript(): string {
  return `(() => {
    if (window.__ghosynRecActive) return true;
    window.__ghosynRecActive = true;

    const SENSITIVE_AUTO_RE = /(?:current-password|new-password|one-time-code|cc-|card|cvv|cvc|csc|password)/i;
    const SENSITIVE_HINT_RE = /pass(?:word|code|phrase)?|pwd|secret|token|otp|totp|2fa|mfa|captcha|pin\\b|cvv|cvc|csc|card(?:[-_\\s]?num(?:ber)?|no)?|credit|debit|iban|bank|account.?num|ssn|id.?card|密码|口令|验证码|校验码|动态码|银行卡|卡号|安全码|身份证|支付密码/i;
    const INTERACTIVE_SEL = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="combobox"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[contenteditable="true"],[contenteditable=""],label';
    const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'range', 'color', 'image', 'hidden']);
    const SPECIAL_KEYS = new Set(['Enter', 'Escape', 'Tab']);
    const IS_TOP = (() => { try { return window === window.top; } catch { return false; } })();

    function emit(payload) {
      try {
        if (typeof window.__ghosynRecEmit === 'function') {
          window.__ghosynRecEmit(payload);
        }
      } catch {}
    }

    function readLabelText(el) {
      let labelText = '';
      if (el.id) {
        try {
          const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
          const lbl = root && root.querySelector ? root.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
          if (lbl) labelText = String(lbl.textContent || '');
        } catch {}
      }
      if (!labelText && typeof el.closest === 'function') {
        try {
          const pl = el.closest('label');
          if (pl) labelText = String(pl.textContent || '');
        } catch {}
      }
      return labelText.replace(/\\s+/g, ' ').trim().slice(0, 80);
    }

    function isSensitiveElement(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toLowerCase();
      const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      if (inputType === 'password') return true;
      try {
        const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
        const mask = cs && (cs.webkitTextSecurity || (typeof cs.getPropertyValue === 'function' ? cs.getPropertyValue('-webkit-text-security') : ''));
        if (mask && String(mask).toLowerCase() !== 'none') return true;
      } catch {}
      const auto = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
      if (SENSITIVE_AUTO_RE.test(auto)) return true;
      const ariaLabel = String((el.getAttribute && el.getAttribute('aria-label')) || '');
      const placeholder = String((el.getAttribute && el.getAttribute('placeholder')) || '');
      const name = String((el.getAttribute && el.getAttribute('name')) || '');
      const testId = String((el.getAttribute && el.getAttribute('data-testid')) || '');
      const title = String((el.getAttribute && el.getAttribute('title')) || '');
      const id = String(el.id || '');
      const labelText = readLabelText(el);
      const hint = ariaLabel + ' ' + placeholder + ' ' + name + ' ' + id + ' ' + testId + ' ' + title + ' ' + labelText;
      if (SENSITIVE_HINT_RE.test(hint)) return true;
      const inputMode = String((el.getAttribute && el.getAttribute('inputmode')) || '').toLowerCase();
      if (inputMode === 'numeric' && /(?:code|otp|pin|card|cvv|验证|安全码)/i.test(hint)) return true;
      return false;
    }

    function resolveInteractive(ev) {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      let raw = path.length > 0 ? path[0] : ev.target;
      while (raw && raw.nodeType !== 1) raw = raw.parentNode;
      if (!raw || raw.nodeType !== 1) return null;
      let target = (typeof raw.closest === 'function' ? raw.closest(INTERACTIVE_SEL) : null) || raw;
      if (String(target.tagName || '').toLowerCase() === 'label' && target.control) {
        target = target.control;
      }
      return target;
    }

    function describeElement(el, ev) {
      const tag = String(el.tagName || '').toLowerCase();
      const role = String((el.getAttribute && el.getAttribute('role')) || '').trim();
      const ariaLabel = String((el.getAttribute && el.getAttribute('aria-label')) || '').trim().slice(0, 80);
      const placeholder = String((el.getAttribute && el.getAttribute('placeholder')) || '').trim().slice(0, 80);
      const name = String((el.getAttribute && el.getAttribute('name')) || '').trim().slice(0, 60);
      const sensitive = isSensitiveElement(el);
      const isFormValueEl = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
      const assocLabel = readLabelText(el);
      const text = (!sensitive && !isFormValueEl)
        ? String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60)
        : '';
      let css = tag || '*';
      if (el.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/.test(el.id)) {
        css = '#' + el.id;
      } else if (name && /^[a-zA-Z0-9_.-]{1,48}$/.test(name)) {
        css = tag + '[name="' + name + '"]';
      } else if (el.getAttribute && el.getAttribute('data-testid')) {
        css = '[data-testid="' + String(el.getAttribute('data-testid')).slice(0, 48).replace(/"/g, '') + '"]';
      }
      let x;
      let y;
      try {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          x = Math.round(rect.left + rect.width / 2);
          y = Math.round(rect.top + rect.height / 2);
        }
      } catch {}
      if (x === undefined && ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        x = Math.round(ev.clientX);
        y = Math.round(ev.clientY);
      }
      const target = { tag, css };
      if (role) target.role = role;
      if (ariaLabel || assocLabel) target.ariaLabel = ariaLabel || assocLabel;
      if (placeholder) target.placeholder = placeholder;
      if (name) target.name = name;
      if (text) target.text = text;
      if (typeof x === 'number' && typeof y === 'number') {
        target.x = x;
        target.y = y;
      }
      return { target, sensitive };
    }

    let pendingInput = null;
    let isComposing = false;
    let lastSensitiveKey = '';
    let lastSensitiveAt = 0;
    let lastClickKey = '';
    let lastClickAt = 0;
    let lastFocusAt = 0;

    function cancelPendingInput() {
      if (!pendingInput) return;
      if (pendingInput.timer) clearTimeout(pendingInput.timer);
      pendingInput = null;
    }

    function flushPendingInput() {
      if (!pendingInput) return;
      const cur = pendingInput;
      pendingInput = null;
      if (cur.timer) clearTimeout(cur.timer);
      emit({ kind: 'type', target: cur.target, text: cur.text, replace: true });
    }

    function scheduleTextInput(el, ev) {
      const tag = String(el.tagName || '').toLowerCase();
      const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const isTextControl = tag === 'textarea' || el.isContentEditable || (tag === 'input' && !NON_TEXT_INPUT_TYPES.has(inputType));
      if (!isTextControl) return;
      if (isSensitiveElement(el)) {
        if (pendingInput && pendingInput.el !== el) flushPendingInput();
        const meta = describeElement(el, ev);
        const now = Date.now();
        const skey = (meta.target.css || '') + '|' + (meta.target.name || '') + '|' + (meta.target.ariaLabel || '');
        if (skey !== lastSensitiveKey || now - lastSensitiveAt > 4000) {
          lastSensitiveKey = skey;
          lastSensitiveAt = now;
          emit({ kind: 'type', target: meta.target, sensitive: true });
        }
        return;
      }
      if (pendingInput && pendingInput.el !== el) {
        flushPendingInput();
      }
      const meta = describeElement(el, ev);
      const rawVal = el.isContentEditable ? String(el.innerText || '') : String(el.value ?? '');
      const text = rawVal.slice(0, 500);
      if (pendingInput && pendingInput.timer) clearTimeout(pendingInput.timer);
      const timer = setTimeout(() => {
        flushPendingInput();
      }, 420);
      pendingInput = { el, target: meta.target, text, timer };
    }

    function onClick(ev) {
      const el = resolveInteractive(ev);
      if (!el) return;
      const tag = String(el.tagName || '').toLowerCase();
      if (tag === 'select' || tag === 'option') return;
      if (pendingInput && pendingInput.el !== el) {
        flushPendingInput();
      }
      const meta = describeElement(el, ev);
      const now = Date.now();
      const clickKey = (meta.target.css || '') + '|' + (meta.target.x || 0) + ',' + (meta.target.y || 0);
      if (clickKey === lastClickKey && now - lastClickAt < 100) return;
      lastClickKey = clickKey;
      lastClickAt = now;
      emit({ kind: 'click', target: meta.target, ...(meta.sensitive ? { sensitive: true } : {}) });
    }

    function onCompositionStart() {
      isComposing = true;
    }

    function onCompositionEnd(ev) {
      isComposing = false;
      const el = resolveInteractive(ev);
      if (el) scheduleTextInput(el, ev);
    }

    function onInput(ev) {
      if (isComposing || ev.isComposing) return;
      const el = resolveInteractive(ev);
      if (!el) return;
      scheduleTextInput(el, ev);
    }

    function onChange(ev) {
      const el = resolveInteractive(ev);
      if (!el) return;
      const tag = String(el.tagName || '').toLowerCase();
      if (tag !== 'select') return;
      flushPendingInput();
      const meta = describeElement(el, ev);
      if (meta.sensitive) {
        emit({ kind: 'select', target: meta.target, sensitive: true });
        return;
      }
      const opt = el.options && el.options[el.selectedIndex];
      const option = String((opt && opt.text ? opt.text.trim() : '') || el.value || '').slice(0, 120);
      if (option) {
        emit({ kind: 'select', target: meta.target, option });
      }
    }

    function onKeyDown(ev) {
      if (!SPECIAL_KEYS.has(ev.key) || isComposing || ev.isComposing || ev.repeat) return;
      flushPendingInput();
      emit({ kind: 'press', key: ev.key });
    }

    function onBlur(ev) {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      const raw = path.length > 0 ? path[0] : ev.target;
      if (pendingInput && (raw === pendingInput.el || ev.target === pendingInput.el)) {
        flushPendingInput();
      }
      if (raw && isSensitiveElement(raw)) {
        lastSensitiveKey = '';
      }
    }

    function onWindowFocus() {
      if (!IS_TOP) return;
      const now = Date.now();
      if (now - lastFocusAt < 150) return;
      lastFocusAt = now;
      emit({ kind: 'tab_focus' });
    }

    function onVisibilityChange() {
      if (IS_TOP && document.visibilityState === 'visible') onWindowFocus();
    }

    document.addEventListener('click', onClick, true);
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    document.addEventListener('input', onInput, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('blur', onBlur, true);
    if (IS_TOP) {
      window.addEventListener('focus', onWindowFocus, true);
      document.addEventListener('visibilitychange', onVisibilityChange, true);
    }

    window.__ghosynRecFlush = () => {
      flushPendingInput();
    };
    window.__ghosynRecCancelPending = () => {
      cancelPendingInput();
    };
    window.__ghosynRecTeardown = () => {
      cancelPendingInput();
      isComposing = false;
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('compositionstart', onCompositionStart, true);
      document.removeEventListener('compositionend', onCompositionEnd, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('change', onChange, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('blur', onBlur, true);
      if (IS_TOP) {
        window.removeEventListener('focus', onWindowFocus, true);
        document.removeEventListener('visibilitychange', onVisibilityChange, true);
      }
      delete window.__ghosynRecActive;
      delete window.__ghosynRecFlush;
      delete window.__ghosynRecCancelPending;
      delete window.__ghosynRecTeardown;
      return true;
    };
    return true;
  })()`
}

export const DOM_CAPTURE_FLUSH_EXPR = '(() => { if (typeof window.__ghosynRecFlush === "function") { window.__ghosynRecFlush(); return true; } return false; })()'
export const DOM_CAPTURE_CANCEL_PENDING_EXPR = '(() => { if (typeof window.__ghosynRecCancelPending === "function") { window.__ghosynRecCancelPending(); return true; } return false; })()'
export const DOM_CAPTURE_TEARDOWN_EXPR = '(() => { if (typeof window.__ghosynRecTeardown === "function") { return window.__ghosynRecTeardown(); } return false; })()'

/** 构造安全的语义元素探针脚本（仅读取只读元数据，绝不读取任何输入框的值）。 */
export function buildSemanticProbeScript(x: number, y: number): string {
  return `((x, y) => {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const target = el.closest('a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="tab"],[role="menuitem"]') || el;
    const tag = (target.tagName || '').toLowerCase();
    const role = target.getAttribute('role') || '';
    const ariaLabel = (target.getAttribute('aria-label') || '').trim().slice(0, 80);
    const placeholder = (target.getAttribute('placeholder') || '').trim().slice(0, 80);
    const name = (target.getAttribute('name') || '').trim().slice(0, 60);
    const inputType = tag === 'input' ? (target.type || 'text').toLowerCase() : '';
    const auto = (target.getAttribute('autocomplete') || '').toLowerCase();
    const text = (target.innerText || target.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    const sensitive = inputType === 'password'
      || /one-time-code|cc-|password|username/.test(auto)
      || /pass|pwd|secret|token|otp|captcha|cvv|card|密码|验证码/i.test(ariaLabel + ' ' + placeholder + ' ' + name + ' ' + (target.id || ''));
    let css = tag;
    if (target.id && /^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(target.id)) {
      css = '#' + target.id;
    } else if (name && /^[a-zA-Z0-9_.-]{1,40}$/.test(name)) {
      css = tag + '[name="' + name + '"]';
    } else if (target.getAttribute('data-testid')) {
      css = '[data-testid="' + String(target.getAttribute('data-testid')).slice(0, 40).replace(/"/g, '') + '"]';
    }
    return {
      tag,
      ...(role ? { role } : {}),
      ...(ariaLabel ? { ariaLabel } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(name ? { name } : {}),
      ...(text && !sensitive ? { text } : {}),
      css,
      sensitive,
    };
  })(${Math.round(x)}, ${Math.round(y)})`
}

/** 脱敏检测：判断一次文本输入是否涉及敏感凭据或隐藏字段。 */
export function sanitizeRecordedTypeStep(
  text: string,
  target: SemanticTarget | undefined,
  redact: (s: string) => string,
  isSensitiveEl = false,
): { text?: string; redacted: boolean; pauseForHuman: boolean; note?: string } {
  const hint = `${target?.ariaLabel ?? ''} ${target?.placeholder ?? ''} ${target?.name ?? ''} ${target?.text ?? ''}`
  const looksSensitive = isSensitiveEl || SENSITIVE_HINT_RE.test(hint) || SENSITIVE_VALUE_RE.test(text.trim())
  if (looksSensitive) {
    return {
      redacted: true,
      pauseForHuman: true,
      note: '敏感输入已自动脱敏（未保存原文），重放至此步时将暂停等待人工接管输入',
    }
  }
  const redactedText = redact(text)
  if (redactedText !== text || redactedText.includes('***')) {
    return {
      redacted: true,
      pauseForHuman: true,
      note: '检测到凭据特征已自动脱敏，重放时将暂停等待人工接管',
    }
  }
  return { text: redactedText.slice(0, 240), redacted: false, pauseForHuman: false }
}

/** 将录制的操作流编译为结构化可复用技能 Markdown（兼容 SkillStore 与 Director SOP 规范）。 */
export function compileRecordingToSkillMarkdown(rec: BrowserRecordingRecord): string {
  const stepLines = rec.steps.map((s, idx) => {
    const n = idx + 1
    if (s.kind === 'open') return `${n}. 打开网址 \`${s.url || rec.startUrl}\``
    if (s.kind === 'click') {
      const desc = s.target?.ariaLabel || s.target?.text || s.target?.css || (s.target?.x !== undefined ? `坐标(${s.target.x},${s.target.y})` : '目标元素')
      return `${n}. 点击「${desc}」`
    }
    if (s.kind === 'type') {
      if (s.redacted || s.pauseForHuman) return `${n}. [人工接管] 在敏感输入框暂停等待主人输入（已脱敏，绝不自动代填）`
      return `${n}. 输入文本 \`${s.text ?? ''}\``
    }
    if (s.kind === 'press') return `${n}. 按下按键 \`${s.key}\``
    if (s.kind === 'scroll') return `${n}. 页面滚动 \`deltaY=${s.deltaY ?? 0}\``
    if (s.kind === 'navigate') return `${n}. 页面导航 \`${s.command}${s.url ? ' ' + s.url : ''}\``
    if (s.kind === 'select') return `${n}. 下拉选择 \`${s.option ?? ''}\``
    if (s.kind === 'switch_tab') return `${n}. 切换至标签页 #${s.tabIndex ?? 0}`
    if (s.kind === 'hover') return `${n}. 悬停于「${s.target?.ariaLabel || s.target?.text || s.target?.css || '目标'}」`
    return `${n}. 等待 ${s.ms ?? 1000}ms`
  })

  const routineBlock = JSON.stringify({
    recordingId: rec.id,
    profileId: rec.profileId,
    startUrl: rec.startUrl,
    params: rec.params,
    steps: rec.steps,
  }, null, 2)

  return [
    `# ${rec.title}`,
    '',
    rec.description || `通过「示教成技能」自动录制生成的浏览器操作 SOP（共 ${rec.steps.length} 步）。`,
    '',
    '## 触发条件与参数',
    `- 起始站点：\`${rec.startUrl}\``,
    `- 浏览器档案：\`${rec.profileId}\``,
    ...(rec.params.length > 0 ? [`- 可替换模板变量：${rec.params.map(p => `\`{{${p}}}\``).join('、')}`] : ['- 无动态参数（直接重放）']),
    '',
    '## 语义操作步骤',
    ...(stepLines.length > 0 ? stepLines : ['1. 打开起始页面并观测结果']),
    '',
    '## 执行方法',
    `优先调用 \`platform_query(action="browser_replay_recording", params_json='{"recordingId":"${rec.id}","variables":{}}')\` 确定性重放；如遇登录、验证码或标记 \`[人工接管]\` 的步骤，立刻调用 \`browser_pause\` 等待主人完成操作后再继续。`,
    '',
    '```ghosyn-browser-routine',
    routineBlock,
    '```',
  ].join('\n')
}

export interface ReplayStepOutcome {
  index: number
  kind: RecordedActionKind
  ok: boolean
  pausedForHuman?: boolean
  detail: string
}

/** 在 Playwright Page 上确定性重放录制的语义步骤（遇敏感/人工步骤立刻暂停，不自动填密）。 */
export async function replayRecordedSteps(
  page: Page,
  steps: readonly RecordedBrowserStep[],
  opts: {
    variables?: Record<string, string>
    isAllowedUrl: (url: string) => boolean
    checkNeedsOwner?: (activePage: Page) => Promise<boolean>
    onActivePageChange?: (activePage: Page) => void
  },
): Promise<{ completed: number; total: number; pausedForHuman: boolean; outcomes: ReplayStepOutcome[] }> {
  const vars = opts.variables ?? {}
  const outcomes: ReplayStepOutcome[] = []
  let completed = 0
  let activePage: Page = page

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!
    const prevStep = i > 0 ? steps[i - 1] : undefined
    if (step.pauseForHuman || step.redacted) {
      outcomes.push({
        index: step.index,
        kind: step.kind,
        ok: true,
        pausedForHuman: true,
        detail: step.note || '命中人工接管/脱敏敏感步骤，已暂停等待主人操作',
      })
      return { completed, total: steps.length, pausedForHuman: true, outcomes }
    }

    if (opts.checkNeedsOwner && await opts.checkNeedsOwner(activePage)) {
      outcomes.push({
        index: step.index,
        kind: step.kind,
        ok: true,
        pausedForHuman: true,
        detail: '页面出现登录/验证码保护，已暂停等待主人接管',
      })
      return { completed, total: steps.length, pausedForHuman: true, outcomes }
    }

    try {
      if (step.kind === 'open' || (step.kind === 'navigate' && step.command === 'goto')) {
        const dest = substituteTemplate(step.url, vars).trim()
        if (!dest || !opts.isAllowedUrl(dest)) {
          throw new Error(`目标地址不在允许站点范围内：${dest || '(空)'}`)
        }
        let alreadyThere = step.kind === 'navigate'
          && (prevStep?.kind === 'click' || prevStep?.kind === 'press')
          && activePage.url() === dest
        if (!alreadyThere && step.kind === 'navigate' && (prevStep?.kind === 'click' || prevStep?.kind === 'press')
          && typeof activePage.waitForURL === 'function') {
          try {
            await activePage.waitForURL(dest, { waitUntil: 'domcontentloaded', timeout: 1200 })
            alreadyThere = activePage.url() === dest
          } catch { /* 上一步点击未自动触发导航，回退显式 goto */ }
        }
        if (!alreadyThere) {
          await activePage.goto(dest, { waitUntil: 'domcontentloaded', timeout: 12_000 })
        }
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: alreadyThere ? `已位于 ${dest}` : `已打开 ${dest}` })
      } else if (step.kind === 'navigate') {
        if (step.command === 'back') await activePage.goBack({ timeout: 10_000 }).catch(() => {})
        else if (step.command === 'forward') await activePage.goForward({ timeout: 10_000 }).catch(() => {})
        else if (step.command === 'reload') await activePage.reload({ waitUntil: 'domcontentloaded', timeout: 12_000 }).catch(() => {})
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已执行导航 ${step.command}` })
      } else if (step.kind === 'click' || step.kind === 'hover') {
        const clicked = await performTargetAction(activePage, step.target, step.kind)
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: clicked })
      } else if (step.kind === 'type') {
        const value = substituteTemplate(step.text, vars)
        let filledDirectly = false
        if (step.target && step.replace) {
          const found = await findTargetLocator(activePage, step.target)
          if (found && typeof (found.locator as { fill?: unknown }).fill === 'function') {
            try {
              await found.locator.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {})
              await found.locator.fill(value, { timeout: 4000 })
              filledDirectly = true
            } catch { /* 回退至点击后键入 */ }
          }
        }
        if (!filledDirectly) {
          if (step.target) {
            await performTargetAction(activePage, step.target, 'click').catch(() => {})
          }
          await activePage.keyboard.insertText(value)
        }
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已输入 ${value.length} 字符` })
      } else if (step.kind === 'press' && step.key) {
        await activePage.keyboard.press(step.key)
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已按键 ${step.key}` })
      } else if (step.kind === 'scroll') {
        await activePage.mouse.wheel(0, step.deltaY ?? 400)
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已滚动 ${step.deltaY ?? 400}px` })
      } else if (step.kind === 'select' && step.option) {
        const optVal = substituteTemplate(step.option, vars)
        const found = await findTargetLocator(activePage, step.target)
        const loc = found?.locator ?? (step.target?.css && typeof activePage.locator === 'function' ? activePage.locator(step.target.css).first() : undefined)
        if (!loc) throw new Error('未能定位录制的下拉框元素')
        await loc.selectOption({ label: optVal }).catch(async () => {
          await loc.selectOption({ value: optVal }).catch(async () => {
            await loc.selectOption(optVal)
          })
        })
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已选择 ${optVal}` })
      } else if (step.kind === 'switch_tab' && typeof step.tabIndex === 'number') {
        const ctx = typeof activePage.context === 'function' ? activePage.context() : undefined
        const pages = ctx && typeof ctx.pages === 'function' ? ctx.pages().filter(p => !p.isClosed()) : []
        const targetTab = pages[step.tabIndex]
        if (!targetTab) throw new Error(`重放切页失败：不存在标签页 #${step.tabIndex}`)
        if (typeof targetTab.bringToFront === 'function') await targetTab.bringToFront().catch(() => {})
        activePage = targetTab
        opts.onActivePageChange?.(activePage)
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `已切换至标签页 #${step.tabIndex}` })
      } else if (step.kind === 'wait') {
        const ms = Math.max(100, Math.min(10_000, step.ms ?? 1000))
        await new Promise(resolve => setTimeout(resolve, ms))
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: `等待 ${ms}ms` })
      } else {
        outcomes.push({ index: step.index, kind: step.kind, ok: true, detail: '跳过辅助步骤' })
      }
      completed += 1
    } catch (error) {
      outcomes.push({
        index: step.index,
        kind: step.kind,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      })
      return { completed, total: steps.length, pausedForHuman: false, outcomes }
    }
  }

  return { completed, total: steps.length, pausedForHuman: false, outcomes }
}

type FrameLike = Pick<Page, 'locator' | 'getByLabel' | 'getByPlaceholder' | 'getByText'>

function candidateScopesForTarget(page: Page, target: SemanticTarget | undefined): FrameLike[] {
  const scopes: FrameLike[] = []
  const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : undefined
  const childFrames = typeof page.frames === 'function'
    ? page.frames().filter(f => f !== mainFrame && !f.isDetached())
    : []

  if (target && (target.frameName || (typeof target.frameIndex === 'number' && target.frameIndex > 0))) {
    if (target.frameName) {
      const byName = childFrames.find(f => {
        try {
          const n = typeof f.name === 'function' ? f.name() : ''
          if (n && n === target.frameName) return true
          const fu = typeof f.url === 'function' ? f.url() : ''
          if (fu && fu !== 'about:blank') {
            try { return new URL(fu).host === target.frameName } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        return false
      })
      if (byName) scopes.push(byName)
    }
    if (typeof target.frameIndex === 'number' && target.frameIndex > 0) {
      const byIdx = childFrames[target.frameIndex - 1]
      if (byIdx && !scopes.includes(byIdx)) scopes.push(byIdx)
    }
    for (const f of childFrames) {
      if (!scopes.includes(f)) scopes.push(f)
    }
    scopes.push(page)
    return scopes
  }

  scopes.push(page)
  for (const f of childFrames) scopes.push(f)
  return scopes
}

async function findTargetLocatorInScope(scope: FrameLike, target: SemanticTarget): Promise<{ locator: ReturnType<Page['locator']>; label: string } | undefined> {
  const check = async (loc: ReturnType<Page['locator']> | undefined, label: string) => {
    if (!loc) return undefined
    try {
      if (await loc.count() > 0) return { locator: loc, label }
    } catch { /* 尝试下一语义策略 */ }
    return undefined
  }
  if (target.ariaLabel && typeof scope.getByLabel === 'function') {
    const res = await check(scope.getByLabel(target.ariaLabel, { exact: false }).first(), `label:${target.ariaLabel}`)
    if (res) return res
  }
  if (target.placeholder && typeof scope.getByPlaceholder === 'function') {
    const res = await check(scope.getByPlaceholder(target.placeholder, { exact: false }).first(), `placeholder:${target.placeholder}`)
    if (res) return res
  }
  if (target.css && typeof scope.locator === 'function' && target.css !== '*' && target.css !== target.tag) {
    const res = await check(scope.locator(target.css).first(), `css:${target.css}`)
    if (res) return res
  }
  if (target.text && typeof scope.getByText === 'function') {
    const res = await check(scope.getByText(target.text, { exact: false }).first(), `text:${target.text}`)
    if (res) return res
  }
  if (target.css && typeof scope.locator === 'function') {
    const res = await check(scope.locator(target.css).first(), `css:${target.css}`)
    if (res) return res
  }
  return undefined
}

async function findTargetLocator(page: Page, target: SemanticTarget | undefined): Promise<{ locator: ReturnType<Page['locator']>; label: string } | undefined> {
  if (!target) return undefined
  for (const scope of candidateScopesForTarget(page, target)) {
    const res = await findTargetLocatorInScope(scope, target)
    if (res) return res
  }
  return undefined
}

async function performTargetAction(page: Page, target: SemanticTarget | undefined, action: 'click' | 'hover'): Promise<string> {
  if (!target) throw new Error('步骤缺少目标元素信息')
  const tryLocator = async (loc: ReturnType<Page['locator']> | undefined, label: string): Promise<string | undefined> => {
    if (!loc) return undefined
    try {
      if (await loc.count() > 0) {
        await loc.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {})
        if (action === 'hover') await loc.hover({ timeout: 4000 })
        else await loc.click({ timeout: 4000 })
        return `${action === 'hover' ? '悬停' : '点击'} ${label}`
      }
    } catch { /* 尝试下一语义策略 */ }
    return undefined
  }
  for (const scope of candidateScopesForTarget(page, target)) {
    if (target.ariaLabel && typeof scope.getByLabel === 'function') {
      const res = await tryLocator(scope.getByLabel(target.ariaLabel, { exact: false }).first(), `label:${target.ariaLabel}`)
      if (res) return res
    }
    if (target.placeholder && typeof scope.getByPlaceholder === 'function') {
      const res = await tryLocator(scope.getByPlaceholder(target.placeholder, { exact: false }).first(), `placeholder:${target.placeholder}`)
      if (res) return res
    }
    if (target.css && typeof scope.locator === 'function' && target.css !== '*' && target.css !== target.tag) {
      const res = await tryLocator(scope.locator(target.css).first(), `css:${target.css}`)
      if (res) return res
    }
    if (target.text && typeof scope.getByText === 'function') {
      const res = await tryLocator(scope.getByText(target.text, { exact: false }).first(), `text:${target.text}`)
      if (res) return res
    }
    if (target.css && typeof scope.locator === 'function') {
      const res = await tryLocator(scope.locator(target.css).first(), `css:${target.css}`)
      if (res) return res
    }
  }
  if (typeof target.x === 'number' && typeof target.y === 'number') {
    if (action === 'hover') await page.mouse.move(target.x, target.y)
    else await page.mouse.click(target.x, target.y)
    return `${action === 'hover' ? '悬停' : '点击'} 坐标(${target.x},${target.y})`
  }
  throw new Error('未能定位录制的页面元素')
}

export class BrowserRecorder {
  private readonly active = new Map<string, ActiveRecording>()
  private readonly memStore = new Map<string, BrowserRecordingRecord>()

  constructor(private readonly db?: DatabaseSync) {
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS browser_recordings (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          start_url TEXT NOT NULL DEFAULT '',
          profile_id TEXT NOT NULL DEFAULT 'default',
          steps_json TEXT NOT NULL,
          params_json TEXT NOT NULL DEFAULT '[]',
          skill_id TEXT,
          schedule_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
    }
  }

  start(sessionId: string, startUrl: string, profileId = 'default'): ActiveRecording {
    const rec: ActiveRecording = {
      sessionId,
      profileId,
      startUrl,
      startedAt: new Date().toISOString(),
      steps: startUrl ? [{ index: 1, kind: 'open', url: startUrl, at: new Date().toISOString() }] : [],
    }
    this.active.set(sessionId, rec)
    return rec
  }

  isRecording(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  getActive(sessionId: string): ActiveRecording | undefined {
    return this.active.get(sessionId)
  }

  appendStep(sessionId: string, step: Omit<RecordedBrowserStep, 'index' | 'at'>): RecordedBrowserStep | undefined {
    const rec = this.active.get(sessionId)
    if (!rec) return undefined
    if (rec.steps.length >= 120) return undefined
    const entry: RecordedBrowserStep = {
      ...step,
      index: rec.steps.length + 1,
      at: new Date().toISOString(),
    }
    rec.steps.push(entry)
    return entry
  }

  /** 原地更新最后一条活跃录制步骤（用于合并同一输入框的连续去抖输入）。 */
  updateLastStep(sessionId: string, patch: Partial<Omit<RecordedBrowserStep, 'index'>>): RecordedBrowserStep | undefined {
    const rec = this.active.get(sessionId)
    if (!rec || rec.steps.length === 0) return undefined
    const last = rec.steps[rec.steps.length - 1]!
    const updated: RecordedBrowserStep = {
      ...last,
      ...patch,
      index: last.index,
      at: new Date().toISOString(),
    }
    rec.steps[rec.steps.length - 1] = updated
    return updated
  }

  stop(sessionId: string): ActiveRecording | undefined {
    const rec = this.active.get(sessionId)
    this.active.delete(sessionId)
    return rec
  }

  clear(sessionId: string): void {
    this.active.delete(sessionId)
  }

  saveRecording(input: {
    id?: string
    sessionId: string
    title: string
    description?: string
    startUrl: string
    profileId?: string
    steps: RecordedBrowserStep[]
    skillId?: string | null
    scheduleId?: string | null
  }): BrowserRecordingRecord {
    const now = new Date().toISOString()
    const id = input.id?.trim() || `rec_${randomBytes(5).toString('hex')}`
    const cleanSteps = input.steps.slice(0, 120).map((s, idx) => ({ ...s, index: idx + 1 }))
    const params = extractTemplateParams(cleanSteps)
    const record: BrowserRecordingRecord = {
      id,
      sessionId: input.sessionId,
      title: input.title.trim().slice(0, 120) || '未命名浏览器示教流程',
      description: (input.description ?? '').trim().slice(0, 400),
      startUrl: input.startUrl.trim(),
      profileId: input.profileId?.trim() || 'default',
      steps: cleanSteps,
      params,
      skillId: input.skillId ?? null,
      scheduleId: input.scheduleId ?? null,
      createdAt: now,
      updatedAt: now,
    }
    if (this.db) {
      this.db.prepare(`
        INSERT INTO browser_recordings (
          id, session_id, title, description, start_url, profile_id, steps_json, params_json, skill_id, schedule_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          start_url = excluded.start_url,
          profile_id = excluded.profile_id,
          steps_json = excluded.steps_json,
          params_json = excluded.params_json,
          skill_id = COALESCE(excluded.skill_id, browser_recordings.skill_id),
          schedule_id = COALESCE(excluded.schedule_id, browser_recordings.schedule_id),
          updated_at = excluded.updated_at
      `).run(
        record.id, record.sessionId, record.title, record.description, record.startUrl, record.profileId,
        JSON.stringify(record.steps), JSON.stringify(record.params), record.skillId ?? null, record.scheduleId ?? null,
        record.createdAt, record.updatedAt,
      )
    } else {
      this.memStore.set(record.id, record)
    }
    return record
  }

  linkArtifacts(id: string, patch: { skillId?: string; scheduleId?: string }): BrowserRecordingRecord | undefined {
    const existing = this.get(id)
    if (!existing) return undefined
    const updated: BrowserRecordingRecord = {
      ...existing,
      ...(patch.skillId !== undefined ? { skillId: patch.skillId } : {}),
      ...(patch.scheduleId !== undefined ? { scheduleId: patch.scheduleId } : {}),
      updatedAt: new Date().toISOString(),
    }
    if (this.db) {
      this.db.prepare('UPDATE browser_recordings SET skill_id = ?, schedule_id = ?, updated_at = ? WHERE id = ?')
        .run(updated.skillId ?? null, updated.scheduleId ?? null, updated.updatedAt, id)
    } else {
      this.memStore.set(id, updated)
    }
    return updated
  }

  get(id: string): BrowserRecordingRecord | undefined {
    if (this.db) {
      const row = this.db.prepare('SELECT * FROM browser_recordings WHERE id = ?').get(id) as Record<string, unknown> | undefined
      return row ? this.rowToRecord(row) : undefined
    }
    return this.memStore.get(id)
  }

  list(limit = 50): BrowserRecordingRecord[] {
    if (this.db) {
      const rows = this.db.prepare('SELECT * FROM browser_recordings ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]
      return rows.map(r => this.rowToRecord(r))
    }
    return [...this.memStore.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit)
  }

  delete(id: string): boolean {
    if (this.db) {
      const info = this.db.prepare('DELETE FROM browser_recordings WHERE id = ?').run(id)
      return (info.changes ?? 0) > 0
    }
    return this.memStore.delete(id)
  }

  private rowToRecord(row: Record<string, unknown>): BrowserRecordingRecord {
    let steps: RecordedBrowserStep[] = []
    let params: string[] = []
    try { steps = JSON.parse(String(row.steps_json ?? '[]')) as RecordedBrowserStep[] } catch { steps = [] }
    try { params = JSON.parse(String(row.params_json ?? '[]')) as string[] } catch { params = [] }
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      title: String(row.title),
      description: String(row.description ?? ''),
      startUrl: String(row.start_url ?? ''),
      profileId: String(row.profile_id ?? 'default'),
      steps,
      params,
      skillId: row.skill_id ? String(row.skill_id) : null,
      scheduleId: row.schedule_id ? String(row.schedule_id) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }
  }
}
