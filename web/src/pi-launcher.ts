import type { PiLauncherMode } from '../../src/shared/api-types.ts'

// A missing mode (old daemon) or a future value does not imply host execution.
export function piLauncherLabel(mode?: PiLauncherMode, sharingEnabled?: boolean): string {
  switch (mode) {
    case 'host': return sharingEnabled === false ? '宿主机 · 共享已关闭' : '宿主机 · 共用开发环境'
    case 'container': return '容器 · 独立 Pi 镜像'
    case 'custom': return '自定义 · 未确认'
    default: return '运行模式未确认'
  }
}
