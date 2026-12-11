/**
 * 全站快捷键、命令前缀与宠物高能手势速查面板（Shift+? 随时呼出）。
 */
import { Sheet } from '../ui'

const SHORTCUTS: ReadonlyArray<{ key: string; title: string; desc: string }> = [
  { key: '⌘K / Ctrl+K', title: '全局超级命令面板', desc: '全站检索；支持 > 动作、? 快问、! 极速派单' },
  { key: 'Ctrl+Shift+G', title: '展开 Ghosyn 问 SA', desc: '携带当前页面与工单上下文直连随身副驾' },
  { key: 'Alt + 1..5', title: '瞬切五大高频区', desc: '1 SA助手 · 2 工作台 · 3 全部任务 · 4 能力 · 5 设置' },
  { key: 'Alt + N', title: '新开 SA 助手对话', desc: '任意页面一键发起独立新对话' },
  { key: 'Alt + F', title: '切换宠物专注免打扰', desc: '屏蔽非紧急气泡与巡游，保持极简专注' },
  { key: 'Shift + ?', title: '快捷键与手势速查', desc: '随时呼出本速查面板' },
  { key: '右键 / 长按宠物', title: '呼出 6 格快捷指挥环', desc: '一步直达审批、派单、体检、专注与摸头互动' },
  { key: '划选任意日志', title: '浮现「问 Ghosyn」快问条', desc: '免复制粘贴，直接把报错喂给 SA 或秒建工单' },
  { key: '拖拽文字到宠物', title: '拖放喂食分析', desc: '拖入报错栈或代码段立刻弹出分析框' },
  { key: 'Chrome 扩展 Alt+Shift+G', title: '全网侧边栏伴侣', desc: '在任意网页读取上下文、审批与地址栏输入 ghosyn 派单' },
]

export function ShortcutSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null
  return (
    <Sheet title="快捷键、命令前缀与宠物高能交互" onClose={onClose} wide>
      <div className="kbd-grid">
        {SHORTCUTS.map(item => (
          <div key={item.key} className="kbd-card">
            <div>
              <strong>{item.title}</strong>
              <small>{item.desc}</small>
            </div>
            <kbd className="kbd-key">{item.key}</kbd>
          </div>
        ))}
      </div>
    </Sheet>
  )
}
