/**
 * Ghosyn 增强矢量小宠物角色 SVG（零外部图片依赖 + React.memo + GPU CSS 变量 120Hz 零重渲染眼动）：
 * - 支持 6 主状态 + 10 动作表情 + 工具分类专属姿态（终端/代码/检索/联网/子代理分身/SA思考云）；
 * - 多任务并行时双能量轨道按真实引擎品牌色着色（Claude/Codex/AGY/Pi/OpenCode）；
 * - 支持高危审批牌、密钥小钥匙、模型熔断闪电火花、主机降温蒸汽、预算吃紧徽饰；
 * - 瞳孔组使用 CSS 变量 `--pet-gx / --pet-gy` 直接在硬件合成层平移，彻底消除 pointermove 触发的 React 重渲染；
 * - Lv.3+ 进阶宠物自动显现克制的量子护盾微光环。
 */
import { memo } from 'react'
import { engineMeta } from '../../engine-meta'
import type { GhosynPetAction, GhosynPetState, GhosynPetSubstate } from './types'

export const PetCharacterSvg = memo(function PetCharacterSvg({
  state,
  substate = 'none',
  action,
  engineIds = [],
  blinking,
  collapsed,
  gazeX = 0,
  gazeY = 0,
  level = 1,
}: {
  state: GhosynPetState
  substate?: GhosynPetSubstate
  action: GhosynPetAction
  engineIds?: readonly string[]
  blinking: boolean
  collapsed: boolean
  gazeX?: number
  gazeY?: number
  level?: number
}) {
  const isSleep = action === 'sleep'
  const isPanic = action === 'panic'
  const isWave = action === 'wave'
  const isWork = action === 'work'
  const isDash = action === 'dash'
  const isCelebrate = action === 'celebrate'
  const isHappy = action === 'happy'
  const isCurious = action === 'curious'

  // 多引擎轨道真实品牌色
  const orbitColor1 = engineIds[0] ? engineMeta(engineIds[0]).color : undefined
  const orbitColor2 = engineIds[1] ? engineMeta(engineIds[1]).color : orbitColor1
  const showMiniGhosts = substate === 'tool_agent' && !collapsed
  const allowGaze = !(isSleep || isPanic || isCelebrate || isHappy)
  const gx = allowGaze ? gazeX : 0
  const gy = allowGaze ? gazeY : 0

  const renderEyes = () => {
    if (isSleep) {
      return (
        <g className="ghosyn-pet__eyes is-sleep" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" fill="none">
          <path d="M18.5 28.5 Q21.5 31.2 24.5 28.5" />
          <path d="M31.5 28.5 Q34.5 31.2 37.5 28.5" />
        </g>
      )
    }
    if (isCelebrate || isHappy) {
      return (
        <g className="ghosyn-pet__eyes is-happy" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" fill="none">
          <path d="M18.5 29 Q21.5 24.5 24.5 29" />
          <path d="M31.5 29 Q34.5 24.5 37.5 29" />
        </g>
      )
    }
    if (isPanic) {
      return (
        <g className="ghosyn-pet__eyes is-panic" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" fill="none">
          <path d="M19 25.5 L24 30.5 M24 25.5 L19 30.5" />
          <path d="M32 25.5 L37 30.5 M37 25.5 L32 30.5" />
        </g>
      )
    }
    if (blinking) {
      return (
        <g className="ghosyn-pet__eyes is-blink" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" fill="none">
          <path d="M18.8 28 H24.2" />
          <path d="M31.8 28 H37.2" />
        </g>
      )
    }
    if (isWork || isDash) {
      return (
        <g className="ghosyn-pet__eyes is-focus ghosyn-pet__gaze-group">
          <rect x={18.5 + gx} y={26 + gy} width="6" height="4.4" rx="2.1" fill="currentColor" />
          <rect x={31.5 + gx} y={26 + gy} width="6" height="4.4" rx="2.1" fill="currentColor" />
          <path d="M18.2 24.2 L24.6 25.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M37.8 24.2 L31.4 25.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx={20.6 + gx} cy={27.4 + gy} r="0.95" fill="var(--surface, #fff)" opacity="0.92" />
          <circle cx={33.6 + gx} cy={27.4 + gy} r="0.95" fill="var(--surface, #fff)" opacity="0.92" />
        </g>
      )
    }
    if (isCurious) {
      return (
        <g className="ghosyn-pet__eyes is-curious ghosyn-pet__gaze-group">
          <ellipse cx={21.5 + gx} cy={27.5 + gy} rx="2.8" ry="3.4" fill="currentColor" />
          <ellipse cx={34.5 + gx} cy={27.5 + gy} rx="3.3" ry="3.9" fill="currentColor" />
          <circle cx={22.4 + gx} cy={26.2 + gy} r="1.1" fill="var(--surface, #fff)" />
          <circle cx={35.5 + gx} cy={26 + gy} r="1.25" fill="var(--surface, #fff)" />
        </g>
      )
    }
    return (
      <g className="ghosyn-pet__eyes ghosyn-pet__gaze-group">
        <ellipse cx={21.5 + gx} cy={27.6 + gy} rx="2.75" ry="3.3" fill="currentColor" />
        <ellipse cx={34.5 + gx} cy={27.6 + gy} rx="2.75" ry="3.3" fill="currentColor" />
        <circle cx={22.4 + gx} cy={26.4 + gy} r="1.05" fill="var(--surface, #fff)" />
        <circle cx={35.4 + gx} cy={26.4 + gy} r="1.05" fill="var(--surface, #fff)" />
      </g>
    )
  }

  const renderMouth = () => {
    if (isPanic) return <ellipse cx="28" cy="35" rx="2.7" ry="3.1" fill="currentColor" opacity="0.88" />
    if (isCelebrate) return <path d="M23.5 33.4 Q28 38.6 32.5 33.4 Z" fill="currentColor" opacity="0.9" />
    if (isHappy || isWave) return <path d="M24 33.8 Q28 37.6 32 33.8" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" fill="none" />
    if (isSleep) return <circle cx="28" cy="34.8" r="1.4" fill="currentColor" opacity="0.65" />
    if (isWork || isDash) return <path d="M25.5 34.4 H30.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    if (isCurious) return <ellipse cx="28" cy="34.6" rx="1.6" ry="2" fill="currentColor" opacity="0.82" />
    return <path d="M25.2 34.2 Q28 36.2 30.8 34.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" fill="none" />
  }

  return (
    <svg
      className="ghosyn-pet__svg"
      viewBox="0 0 56 56"
      width={collapsed ? 34 : 48}
      height={collapsed ? 34 : 48}
      fill="none"
      aria-hidden="true"
    >
      {/* 底部漂浮阴影 */}
      <ellipse className="ghosyn-pet__shadow" cx="28" cy="51.5" rx="13" ry="2.6" fill="currentColor" opacity="0.16" />

      {/* Lv.3+ 高阶伴侣微光晕 */}
      {level >= 3 && !collapsed && (
        <circle cx="28" cy="28" r="24.5" stroke="var(--accent, #4C8DFF)" strokeWidth="0.9" strokeDasharray="3 5" opacity="0.34" />
      )}

      {/* 多任务并行或运行能量环（按真实引擎品牌色着色） */}
      {(state === 'running' || state === 'multi_running') && (
        <g className="ghosyn-pet__orbit">
          <ellipse
            cx="28"
            cy="31"
            rx="23.5"
            ry="8.5"
            stroke={orbitColor1 || 'currentColor'}
            strokeWidth="1.5"
            strokeDasharray="6 6"
            opacity="0.72"
            transform="rotate(-14 28 31)"
          />
          <circle cx="49" cy="26" r="2.6" fill={orbitColor1 || 'currentColor'} />
          {state === 'multi_running' && (
            <circle cx="7.5" cy="36" r="2.3" fill={orbitColor2 || 'currentColor'} opacity="0.92" />
          )}
        </g>
      )}

      {/* 子代理协作分身迷你小幽灵 */}
      {showMiniGhosts && (
        <g className="ghosyn-pet__minighosts" fill="currentColor" opacity="0.72">
          <path d="M4.5 23 C4.5 19.5 9.5 19.5 9.5 23 V27.5 L8 26.2 L7 27.5 L6 26.2 L4.5 27.5 Z" />
          <path d="M46.5 21 C46.5 17.5 51.5 17.5 51.5 21 V25.5 L50 24.2 L49 25.5 L48 24.2 L46.5 25.5 Z" />
        </g>
      )}

      {/* 主体：俏皮小幽灵躯干 + 左右小手 + 脸部 */}
      <g className="ghosyn-pet__body">
        <line x1="28" y1="12" x2="28" y2="7.2" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" opacity="0.82" />
        <circle className="ghosyn-pet__antenna-tip" cx="28" cy="5.8" r="2.6" fill={level >= 4 ? 'var(--accent, currentColor)' : 'currentColor'} />

        {/* 联网检索天线信号波 */}
        {substate === 'tool_web' && !collapsed && (
          <g className="ghosyn-pet__signal" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" fill="none" opacity="0.75">
            <path d="M22.5 5.2 Q28 1 33.5 5.2" />
            <path d="M24.8 7.4 Q28 4.6 31.2 7.4" />
          </g>
        )}

        {/* 左手 */}
        <path
          className="ghosyn-pet__arm is-left"
          d="M14 31 C9.5 31.5 7.5 28.5 9.2 25.8 C10.6 23.6 13.5 25.6 14.5 27.8"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="var(--surface, #fff)"
        />
        {/* 右手 */}
        <path
          className="ghosyn-pet__arm is-right"
          d="M42 31 C46.5 31.5 48.5 28.5 46.8 25.8 C45.4 23.6 42.5 25.6 41.5 27.8"
          stroke="currentColor"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="var(--surface, #fff)"
        />

        {/* 小幽灵外轮廓与波浪裙摆 */}
        <path
          className="ghosyn-pet__torso"
          d="M14 27 C14 16.8 20.2 11.5 28 11.5 C35.8 11.5 42 16.8 42 27 V43.2 C42 44.6 40.4 45.2 39.4 44.2 L36.6 41.6 C35.8 40.8 34.4 40.8 33.6 41.6 L30.8 44.4 C30 45.2 28.7 45.2 28 44.4 C27.3 45.2 26 45.2 25.2 44.4 L22.4 41.6 C21.6 40.8 20.2 40.8 19.4 41.6 L16.6 44.2 C15.6 45.2 14 44.6 14 43.2 Z"
          fill="var(--surface, #fff)"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinejoin="round"
        />

        {/* 顶部光泽高光 */}
        <path d="M20 17.4 Q24 14.5 29.5 15.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.22" />

        {/* 腮红 */}
        <ellipse cx="17.8" cy="32.2" rx="2.4" ry="1.4" fill="#F472B6" opacity={isHappy || isCelebrate || isWave ? '0.68' : '0.35'} />
        <ellipse cx="38.2" cy="32.2" rx="2.4" ry="1.4" fill="#F472B6" opacity={isHappy || isCelebrate || isWave ? '0.68' : '0.35'} />

        {/* 工具/子态专属胸前道具 */}
        {substate === 'tool_term' && !collapsed && (
          <g className="ghosyn-pet__prop" opacity="0.92">
            <rect x="21" y="36.2" width="14" height="6.8" rx="2" fill="currentColor" opacity="0.16" stroke="currentColor" strokeWidth="1.2" />
            <path d="M23.5 38.4 L25.6 39.7 L23.5 41" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            <line x1="27.2" y1="41" x2="31.5" y2="41" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </g>
        )}
        {substate === 'tool_edit' && !collapsed && (
          <g className="ghosyn-pet__prop" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M41.5 22 L49 14.5 L51.5 17 L44 24.5 L41 25 Z" fill="var(--surface, #fff)" />
          </g>
        )}
        {(substate === 'tool_read' || substate === 'tool_search') && !collapsed && (
          <g className="ghosyn-pet__prop" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
            <circle cx="44.5" cy="20.5" r="4" fill="var(--surface, #fff)" />
            <line x1="47.4" y1="23.4" x2="50.8" y2="26.8" />
          </g>
        )}

        {/* 眼睛 & 嘴巴 */}
        {renderEyes()}
        {renderMouth()}
      </g>

      {/* GY 智能体后台思考云 */}
      {substate === 'director_thinking' && !collapsed && (
        <g className="ghosyn-pet__thinkcloud" fill="var(--surface, #fff)" stroke="currentColor" strokeWidth="1.4">
          <circle cx="38" cy="11.5" r="1.4" />
          <circle cx="42" cy="8.5" r="2.1" />
          <path d="M43 6.2 C43 4.3 45.4 3.4 47.1 4.4 C48.4 3.6 50.8 4.4 51 6.2 C52.4 6.6 52.4 9.2 50.6 9.4 H44.2 C42.4 9.4 41.8 7 43 6.2 Z" />
        </g>
      )}

      {/* 审批/密钥/熔断/高压专属徽饰 */}
      {substate === 'approval_secret' && !collapsed && (
        <g className="ghosyn-pet__prop" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" fill="none">
          <circle cx="46" cy="15" r="3" fill="var(--surface, #fff)" />
          <path d="M46 18 V24 M46 21 H49 M46 23.5 H48.5" />
        </g>
      )}
      {substate === 'circuit_open' && !collapsed && (
        <path className="ghosyn-pet__spark" d="M47 8 L42.5 16 H46.5 L43.5 23 L51 14 H47 Z" fill="#F59E0B" stroke="currentColor" strokeWidth="0.8" />
      )}
      {substate === 'host_hot' && !collapsed && (
        <g className="ghosyn-pet__steam" stroke="#EF4444" strokeWidth="1.5" strokeLinecap="round" fill="none" opacity="0.85">
          <path d="M42 13 Q44 10 42 7" />
          <path d="M46.5 14 Q48.5 11 46.5 8" />
        </g>
      )}

      {/* 睡眠 Zzz */}
      {isSleep && (
        <g className="ghosyn-pet__zzz" fill="currentColor" fontSize="8" fontWeight="700">
          <text x="41" y="15">z</text>
          <text x="46" y="10" fontSize="9.5">Z</text>
        </g>
      )}

      {/* 庆祝彩星 */}
      {isCelebrate && (
        <g className="ghosyn-pet__stars" fill="currentColor">
          <path d="M10 12 L11.4 15 L14.5 15.6 L11.9 17.5 L12.6 20.6 L10 18.8 L7.4 20.6 L8.1 17.5 L5.5 15.6 L8.6 15 Z" />
          <path d="M46 10 L47.2 12.6 L50 13.1 L47.8 14.8 L48.4 17.5 L46 16 L43.6 17.5 L44.2 14.8 L42 13.1 L44.8 12.6 Z" />
        </g>
      )}

      {/* 告警 / 待处理感叹号或汗滴 */}
      {isPanic && substate !== 'circuit_open' && (
        <g className="ghosyn-pet__sweat">
          <path d="M45 14 C47 17 47.6 19.4 45 20.4 C42.4 19.4 43 17 45 14 Z" fill="#38BDF8" opacity="0.92" />
        </g>
      )}
      {isWave && substate !== 'approval_secret' && (
        <g className="ghosyn-pet__spark" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
          <line x1="46" y1="11" x2="49" y2="8" />
          <line x1="48" y1="15" x2="52" y2="14" />
        </g>
      )}
    </svg>
  )
})
