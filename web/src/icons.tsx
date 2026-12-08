import type { ReactNode } from 'react'

/* 统一 24px 精工线性图标集，所有导航与交互按钮保持一致的线宽、端点与视觉重量。 */
const dot = (cx: number, cy: number, r = 2) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />

const P: Record<string, ReactNode> = {
  today: <><path d="M4 7h16M4 12h16M4 17h16" opacity=".4" />{dot(14.5, 7)}{dot(8.5, 12)}{dot(16.5, 17)}</>,
  director: <><rect x="4" y="4.5" width="16" height="12.5" rx="3" /><path d="M9 20.5h6M12 17v3.5" />{dot(9.2, 10.5, 1.3)}{dot(14.8, 10.5, 1.3)}</>,
  workbench: <><rect x="3.5" y="4" width="17" height="16" rx="2.2" /><path d="M9 4v16M15.5 4v16" /></>,
  hub: <><path d="M12 3.5 19.5 7.8v8.4L12 20.5l-7.5-4.3V7.8z" /><path d="M12 12 19.5 7.8M12 12v8.5M12 12 4.5 7.8" /></>,
  tickets: <><path d="M4 7.5A1.5 1.5 0 0 1 5.5 6h13A1.5 1.5 0 0 1 20 7.5V10a2 2 0 0 0 0 4v2.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 16.5V14a2 2 0 0 0 0-4z" /><path d="M14.5 6.5v11" strokeDasharray="1.6 2.2" /></>,
  new: <path d="M12 5v14M5 12h14" />,
  projects: <path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2.2h7.2a2 2 0 0 1 2 2v6.8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
  councils: <><path d="M4 5h10a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H8.5L5.5 16v-2.5H4A1.5 1.5 0 0 1 2.5 12V6.5A1.5 1.5 0 0 1 4 5z" /><path d="M18.5 8.5h1A1.5 1.5 0 0 1 21 10v5.5a1.5 1.5 0 0 1-1.5 1.5H19v2.5L16 17h-3.5" /></>,
  usage: <path d="M4 20h16M6.5 20v-6M11.5 20V8M16.5 20v-9" />,
  secrets: <><circle cx="8" cy="15.5" r="3.8" /><path d="m10.8 12.8 8.2-8.3M15.5 8l2.2 2.2M13.3 10.2l1.7 1.7" /></>,
  connections: <path d="m9.5 14.5 5-5M10.6 6.6l1.6-1.6a4 4 0 0 1 5.7 5.7l-1.6 1.6M13.4 17.4l-1.6 1.6a4 4 0 0 1-5.7-5.7l1.6-1.6" />,
  settings: <><path d="M4 7.5h8.5M16.5 7.5H20M4 16.5h3.5M11.5 16.5H20" /><circle cx="14.5" cy="7.5" r="2" /><circle cx="9.5" cy="16.5" r="2" /></>,
  pi: <><rect x="4" y="5" width="16" height="14" rx="2.5" /><path d="m8 10 2.5 2L8 14M12.5 14.5H16" /></>,
  tools: <><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.1-.4-.4-2.1z" /></>,
  devenv: <><path d="m7 8-3.5 4L7 16M17 8l3.5 4L17 16M14 5.5 10 18.5" /></>,
  pentest: <><path d="M12 3.5 5 6.5v5.5c0 4.5 3 7.6 7 8.8 4-1.2 7-4.3 7-8.8V6.5z" /><circle cx="12" cy="11.5" r="2.2" /><path d="M12 7.5v1.5M12 14v1.5M8 11.5h1.5M14.5 11.5H16" /></>,
  defense: <><path d="M12 3.5 5 6.5v5.5c0 4.5 3 7.6 7 8.8 4-1.2 7-4.3 7-8.8V6.5z" /><path d="m9 12.2 2.1 2.1 4.1-4.3" /></>,
  wechat: <><path d="M9.5 6C5.9 6 3 8.4 3 11.3c0 1.6.9 3 2.3 4l-.6 2.1 2.2-1.1c.8.2 1.7.4 2.6.4 3.6 0 6.5-2.4 6.5-5.4S13.1 6 9.5 6z" /><path d="M16 10.6c2.8.4 5 2.3 5 4.7 0 1.3-.7 2.5-1.8 3.3l.5 1.8-1.9-.9c-.7.2-1.4.3-2.2.3-2.4 0-4.4-1.2-5.1-2.9" />{dot(7.5, 10.7, 1.1)}{dot(11.5, 10.7, 1.1)}</>,
  mail: <><rect x="3.5" y="5.5" width="17" height="13" rx="2" /><path d="m4.5 7 7.5 5.5L19.5 7" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" />,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></>,
  sidebar: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9 4.5v15" /></>,
  collapse: <><path d="m11 7-5 5 5 5M17.5 7l-5 5 5 5" /></>,
  expand: <><path d="m13 7 5 5-5 5M6.5 7l5 5-5 5" /></>,
  copy: <><rect x="9" y="9" width="10.5" height="10.5" rx="2" /><path d="M5.5 15H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5h8.5A1.5 1.5 0 0 1 15 5v.5" /></>,
  download: <><path d="M12 4.5v10.5m0 0-3.5-3.5M12 15l3.5-3.5M5 19h14" /></>,
  play: <path d="M7.5 5.5 18.5 12l-11 6.5z" />,
  system: <><rect x="4" y="4.5" width="16" height="6.5" rx="1.6" /><rect x="4" y="13" width="16" height="6.5" rx="1.6" />{dot(8, 7.75, 1.1)}{dot(8, 16.25, 1.1)}</>,
  events: <path d="M3 12h4l2.5-6.5 4 13 2.5-6.5H21" />,
  decisions: <path d="M12 4.5V19M8 19h8M5 8h14M5 8l-2.5 5.5a2.5 2.5 0 0 0 5 0zM19 8l-2.5 5.5a2.5 2.5 0 0 0 5 0z" />,
  more: <>{dot(5.5, 12, 1.6)}{dot(12, 12, 1.6)}{dot(18.5, 12, 1.6)}</>,
  logout: <path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3M10 8l-4 4 4 4M6 12h9.5" />,
  back: <path d="M14.5 5.5 8 12l6.5 6.5" />,
  chev: <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>,
  coin: <><circle cx="12" cy="12" r="8.5" /><path d="M14.6 9.3c-.5-.8-1.4-1.3-2.6-1.3-1.5 0-2.6.8-2.6 1.9 0 1.3 1.1 1.7 2.6 2.1 1.6.4 2.7.9 2.7 2.2 0 1.2-1.1 2-2.7 2-1.2 0-2.2-.5-2.7-1.3M12 6.3V8M12 16.2V18" /></>,
  model: <><rect x="7" y="7" width="10" height="10" rx="2" /><path d="M10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5" /></>,
  send: <path d="M5 12h13M12.5 6l6 6-6 6" />,
  check: <path d="m5.5 12.5 4 4L18.5 7.5" />,
  x: <path d="M7 7l10 10M17 7 7 17" />,
  alert: <><path d="M12 4.5 20.5 19h-17z" /><path d="M12 10v4" />{dot(12, 16.6, 1.1)}</>,
  pulse: <><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="7.5" opacity=".35" /></>,
  pause: <path d="M9 6v12M15 6v12" />,
  memory: <><path d="M9.5 4.5a3.5 3.5 0 0 0-3.5 3.5v.5A3 3 0 0 0 4 11.3a3 3 0 0 0 1.8 2.7v.5a3.5 3.5 0 0 0 3.7 3.5h.5V4.5zM14.5 4.5a3.5 3.5 0 0 1 3.5 3.5v.5A3 3 0 0 1 20 11.3a3 3 0 0 1-1.8 2.7v.5a3.5 3.5 0 0 1-3.7 3.5H14V4.5z" /></>,
  schedules: <><circle cx="12" cy="13" r="7.5" /><path d="M12 9v4l2.8 1.8M9 3.5h6M12 3.5V5.5" /></>,
  server: <><rect x="4" y="4.5" width="16" height="15" rx="2" /><path d="M8 9h8M8 13h5" /></>,
  arrowUp: <path d="M12 19V5.5M6.5 11 12 5.5 17.5 11" />,
  menu: <path d="M4.5 7.5h15M4.5 12h15M4.5 16.5h15" />,
  globe: <><circle cx="12" cy="12" r="8.5" /><path d="M3.8 12h16.4M12 3.5c2.4 2.5 3.6 5.3 3.6 8.5s-1.2 6-3.6 8.5c-2.4-2.5-3.6-5.3-3.6-8.5s1.2-6 3.6-8.5z" /></>,
  feishu: <path d="M5 6.5 13 4l6 4.5-6.5 4.5L5 6.5zm0 0 4.5 11.5 9.5-5.5-5-1.5" />,
  qq: <><path d="M12 4.2c-3.3 0-5.4 2.5-5.4 5.7 0 .8.1 1.4.2 1.9-.9 1-1.6 2.3-1.6 3.5 0 .8.4 1.3.9 1.3.5 0 .9-.4 1.3-.9.7 1.3 1.9 2.2 3.3 2.5-.9.4-1.5 1-1.5 1.7 0 .7.8 1.1 2.8 1.1s2.8-.4 2.8-1.1c0-.7-.6-1.3-1.5-1.7 1.4-.3 2.6-1.2 3.3-2.5.4.5.8.9 1.3.9.5 0 .9-.5.9-1.3 0-1.2-.7-2.5-1.6-3.5.1-.5.2-1.1.2-1.9 0-3.2-2.1-5.7-5.4-5.7z" /></>,
  grid: <><rect x="4.5" y="4.5" width="6" height="6" rx="1.5" /><rect x="13.5" y="4.5" width="6" height="6" rx="1.5" /><rect x="4.5" y="13.5" width="6" height="6" rx="1.5" /><rect x="13.5" y="13.5" width="6" height="6" rx="1.5" /></>,
  chevronDown: <path d="m6.5 9.5 5.5 5.5 5.5-5.5" />,
  panelRight: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M15 4.5v15" /></>,
  missions: <><circle cx="5.5" cy="12" r="2.2" /><circle cx="12.5" cy="6.5" r="2.2" /><circle cx="12.5" cy="17.5" r="2.2" /><circle cx="19" cy="12" r="2.2" /><path d="m7.3 10.6 3.4-2.8M7.3 13.4l3.4 2.8M14.3 7.9l2.9 2.7M14.3 16.1l2.9-2.7" /></>,
  remote: <><rect x="3.5" y="4.5" width="7.5" height="6" rx="1.4" /><rect x="13" y="4.5" width="7.5" height="6" rx="1.4" /><rect x="8.25" y="13.5" width="7.5" height="6" rx="1.4" /><path d="M7.25 10.5v2l4.75 1M16.75 10.5v2l-4.75 1" /></>,
  terminal: <><rect x="3.5" y="4.5" width="17" height="15" rx="2.2" /><path d="m7.5 9.5 3 2.5-3 2.5M12.5 14.5h4" /></>,
  bell: <><path d="M18 15.5V11a6 6 0 1 0-12 0v4.5l-1.5 2h15z" /><path d="M10 19.5a2 2 0 0 0 4 0" /></>,
  paperclip: <path d="m17.5 11.5-6.6 6.6a4 4 0 1 1-5.6-5.7l7.3-7.3a2.6 2.6 0 0 1 3.7 3.7l-7.2 7.2a1.3 1.3 0 0 1-1.9-1.9l6.3-6.3" />,
  image: <><rect x="3.5" y="5" width="17" height="14" rx="2.2" /><circle cx="8.8" cy="9.8" r="1.4" /><path d="m20 15.5-4.5-4.5-6.5 6.5M13.5 14l-2-2-4.5 4.5" /></>,
  plug: <path d="M9 4v4M15 4v4M6.5 8h11v3a5.5 5.5 0 0 1-11 0zm5.5 8.5V20" />,
  webhook: <><circle cx="6.5" cy="17" r="2.2" /><circle cx="17.5" cy="17" r="2.2" /><circle cx="12" cy="7" r="2.2" /><path d="M10.9 8.9 7.6 15M13.1 8.9l3.3 6.1M8.7 17h6.6" /></>,
  trash: <path d="M4.5 7h15M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6.5 7l1 12.5A1.5 1.5 0 0 0 9 21h6a1.5 1.5 0 0 0 1.5-1.5L17.5 7" />,
  eye: <><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" /><circle cx="12" cy="12" r="2.6" /></>,
  eyeOff: <><path d="M3 3l18 18M10.6 10.6a2.5 2.5 0 0 0 3.3 3.3M9.5 5.3A9.8 9.8 0 0 1 12 5c6 0 9.5 7 9.5 7a16.4 16.4 0 0 1-3.2 4.1M6.3 6.5A16.5 16.5 0 0 0 2.5 12s3.5 7 9.5 7a9.7 9.7 0 0 0 4.2-.9" /></>,
}

export function Icon({ name, size = 18, stroke = 1.75 }: { name: string; size?: number; stroke?: number }) {
  return (
    <svg
      className="ic"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {P[name] ?? null}
    </svg>
  )
}

/**
 * Ghosyn 品牌核心徽标（Ghost 幽灵轮廓 + Syn 多节点协同核心）：
 * 使用 currentColor、var(--surface)、var(--line2)、var(--accent) 与 var(--accent-hi)，
 * 零外部依赖且自动适配 carbon / obsidian / light 三套主题。
 */
export function GhosynMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className ? `logo ghosyn-mark ${className}` : 'logo ghosyn-mark'}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      {/* 精密圆角底框 */}
      <rect
        className="logo__bg"
        x="1"
        y="1"
        width="30"
        height="30"
        rx="8.5"
        fill="var(--surface, #1C2028)"
        stroke="var(--line2, rgba(237, 240, 245, .14))"
        strokeWidth="1.15"
      />
      {/* 顶部协同节点连线 */}
      <path
        d="M16 5.8v4.8"
        stroke="var(--accent, #4C8DFF)"
        strokeWidth="1.4"
        strokeLinecap="round"
        fill="none"
      />
      {/* 灵巧幽灵（Ghost）主轮廓 */}
      <path
        d="M9 15.6a7 7 0 0 1 14 0v7.2c0 .85-.95 1.35-1.65.85l-1.8-1.3a1.2 1.2 0 0 0-1.45 0l-1.38 1.05a1.2 1.2 0 0 1-1.44 0l-1.38-1.05a1.2 1.2 0 0 0-1.45 0l-1.8 1.3c-.7.5-1.65 0-1.65-.85z"
        fill="currentColor"
        fillOpacity="0.11"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinejoin="round"
      />
      {/* 幽灵内部节点连线（Synapses） */}
      <path
        d="M12.8 14.3 16 17.5l3.2-3.2"
        stroke="var(--accent, #4C8DFF)"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      {/* 顶部同步节点、双眸节点与协同核心 */}
      <circle cx="16" cy="5.6" r="1.45" fill="var(--accent, #4C8DFF)" />
      <circle cx="12.8" cy="14.3" r="1.4" fill="var(--accent-hi, #6BA2FF)" />
      <circle cx="19.2" cy="14.3" r="1.4" fill="var(--accent-hi, #6BA2FF)" />
      <circle cx="16" cy="17.6" r="1.8" fill="var(--accent, #4C8DFF)" />
    </svg>
  )
}

/**
 * Ghosyn 完整品牌标识（图形徽标 + 品牌名 + 可选副标题）。
 */
export function GhosynLogo({
  size = 32,
  subtitle,
  heading = false,
  className,
}: {
  size?: number
  subtitle?: string
  heading?: boolean
  className?: string
}) {
  return (
    <span className={className ? `ghosyn-logo ${className}` : 'ghosyn-logo'}>
      <GhosynMark size={size} />
      <span className="ghosyn-logo__text">
        {heading ? <h1 className="ghosyn-logo__title">Ghosyn</h1> : <b className="ghosyn-logo__title">Ghosyn</b>}
        {subtitle && <p className="ghosyn-logo__sub">{subtitle}</p>}
      </span>
    </span>
  )
}

/** 兼容既有引用的品牌标识别名（已升级为 Ghosyn 视觉）。 */
export function Logo({ size = 28 }: { size?: number }) {
  return <GhosynMark size={size} />
}
