/**
 * SuperAgent 3.0 四象限全能内置套件插件（办公 / 编程 / 规划 / 设计）。
 *
 * 设计目标：
 * - 让平台开箱即具备办公文档、软件工程、架构规划与 UI/UX 设计四类专业结构化方法论与模版；
 * - 每个套件作为独立 `SubsystemPlugin` 注册到 `PluginRegistry`，支持在「能力与插件中心 (#/hub)」一键热启停。
 */
import type { SubsystemPlugin } from './types.ts'

const OFFICE_TEMPLATES: Record<string, { title: string; sections: string[] }> = {
  weekly_report: {
    title: '项目周报与里程碑同步模版',
    sections: ['一、本周核心成果（量化产出 + 可验证链接）', '二、关键问题与卡点归因', '三、下周推进计划与负责人', '四、需主人拍板或协调的资源事项'],
  },
  meeting_notes: {
    title: '会议纪要与行动项追踪模版',
    sections: ['一、会议主题与核心结论摘要', '二、已达成共识与决策依据', '三、行动项清单（责任人 / 截止时间 / 验收口径）', '四、待后续澄清问题'],
  },
  data_audit: {
    title: '业务数据对账与口径核验模版',
    sections: ['一、数据来源与统计时间口径', '二、关键指标汇总表（环比/异常波动标记）', '三、异常明细与抽样验证方法', '四、结论与修正建议'],
  },
  proposal: {
    title: '对外汇报 / 商务立项提案模版',
    sections: ['一、背景痛点与目标收益', '二、核心方案对比（推荐方案 vs 备选）', '三、投入产出与风险控制', '四、落地排期与里程碑'],
  },
}

const CODING_CHECKLISTS: Record<string, { title: string; items: string[] }> = {
  refactor: {
    title: '安全重构工程清单',
    items: ['优先先跑通过现有基线测试再改代码', '抽取公共辅助函数消除重复，不顺手破坏无关调用方契约', '保持边界防御与错误提示清晰，不引入未要求的新增依赖', '完成后运行类型检查 (tsc --noEmit) 与全套相关单测'],
  },
  pr_review: {
    title: '代码 Diff 与 PR 审查清单一览',
    items: ['优先检查认证鉴权、路径穿越、Shell/SQL 注入与敏感凭据防泄露', '核查状态机并发竞态、失败回滚、资源句柄/定时器释放', '检查是否存在吞异常静默失败或重复逻辑', '核实测试是否覆盖真实边界路径而非只 mock 快乐路径'],
  },
  bugfix: {
    title: '缺陷排查与防回归清单',
    items: ['先通过日志/复现实验定位真实根因，再动代码，不做表面兜底', '同步排查同文件与关联模块是否存在同类隐患', '为修复后的根因补充定向回归测试用例并验证 0 失败'],
  },
  perf: {
    title: '性能排查与优化清单一览',
    items: ['识别 N+1 查询、高频轮询、全量读入大文件与主线程阻塞点', '优先改为事件驱动、增量缓冲或流式分块读写', '保持外部契约不变并用实测耗时对比优化前后收益'],
  },
}

const PLANNING_FRAMEWORKS: Record<string, { title: string; structure: string[] }> = {
  prd: {
    title: '需求规格与功能规划框架 (PRD)',
    structure: ['1. 目标用户与核心痛点', '2. 使用场景与关键交互流程', '3. 功能清单（P0 必选 / P1 增强 / 暂不考虑）', '4. 异常边界与量化验收标准'],
  },
  architecture: {
    title: '技术架构设计评审框架',
    structure: ['1. 核心目标与非功能约束（性能/安全/兼容性）', '2. 模块分层与数据流向', '3. 关键接口契约与数据库/状态迁移策略', '4. 降级/容灾方案与验证方法'],
  },
  roadmap: {
    title: '分阶段实施路线图 (Roadmap)',
    structure: ['Phase 0 止血与基线底座', 'Phase 1 核心引擎与关键链路闭环', 'Phase 2 上层体验与编排升级', 'Phase 3 生态拓展、全量回归与上线验收'],
  },
  competitor: {
    title: '行业竞品与方案对比评估框架',
    structure: ['1. 评估维度矩阵（体验/架构/扩展性/成本）', '2. 代表方案优缺点实证分析', '3. 可借鉴模式与本地化取舍建议', '4. 最终推荐路径'],
  },
}

const DESIGN_SPECS: Record<string, { title: string; rules: string[] }> = {
  responsive_ui: {
    title: 'PC + 手机全适配 UI 设计规范',
    rules: ['避免固定死宽导致手机竖屏出现横向滚动条（使用 minmax(0, 1fr) / clamp）', '手机端交互按钮与表单热区高度不少于 44px，适配底部安全区 safe-area-inset-bottom', '保持信息层级清晰：桌面可分栏总览，移动端收敛为单列渐进披露'],
  },
  mobile_h5: {
    title: '移动端单手优先交互规范',
    rules: ['高频操作置底或置于拇指自然可达区域', '文字字号正文 >= 14px，对比度清晰，不堆砌窄列宽表格', '弹窗使用底部/居中 Sheet 并支持 ESC 与点击遮罩一键收起'],
  },
  dashboard: {
    title: '工作台 / 仪表盘设计规范',
    rules: ['数字与时长统一使用等宽数字 (tabular-nums) 防止跳动', '克制使用状态色标，不堆积高饱和度霓虹背景', '主视图保持高信噪比，次要细节收入折叠面板或右栏检查器'],
  },
  a11y_audit: {
    title: '无障碍与键盘交互审查清单',
    rules: ['所有图标按钮必须配备 aria-label 与清晰 hover/focus-visible 状态', '选项卡与切换组使用 role="tablist" / aria-pressed 明确当前态', '表单输入关联清晰标签，报错信息就近可读'],
  },
}

export function createAllInOneSuitePlugins(): SubsystemPlugin[] {
  return [
    {
      id: 'office-suite',
      name: '办公与文档套件',
      description: '提供周报、会议纪要、数据对账、立项提案等结构化办公模版与文档写作规范。',
      version: '1.0.0',
      category: 'office',
      source: 'builtin',
      directorQueries: {
        office_template_get: args => {
          const kind = typeof args.kind === 'string' && args.kind in OFFICE_TEMPLATES ? args.kind : 'weekly_report'
          return { ok: true, kind, ...OFFICE_TEMPLATES[kind], availableKinds: Object.keys(OFFICE_TEMPLATES) }
        },
      },
      directorPromptSection: ctx => (
        /(?:周报|纪要|文档|汇报|表格|csv|对账|提案|office|ppt|报告)/i.test(ctx.userMessage ?? '')
          ? '- [办公套件已就绪] 可调用 `platform_query(office_template_get, {"kind":"weekly_report|meeting_notes|data_audit|proposal"})` 获取标准结构模版，或调用 `workspace-manifest` / `sales-report-check` 0 Token 脚本快速核对数据。'
          : undefined
      ),
    },
    {
      id: 'coding-suite',
      name: '编程与工程套件',
      description: '提供重构、PR Diff 审查、缺陷排查与性能优化检查清单，规范隔离分支开发与测试验收。',
      version: '1.0.0',
      category: 'coding',
      source: 'builtin',
      directorQueries: {
        coding_checklist_get: args => {
          const kind = typeof args.kind === 'string' && args.kind in CODING_CHECKLISTS ? args.kind : 'pr_review'
          return { ok: true, kind, ...CODING_CHECKLISTS[kind], availableKinds: Object.keys(CODING_CHECKLISTS) }
        },
      },
      workerPromptSection: ctx => (
        ctx.projectName
          ? '【工程规范】修改源码优先运行现有类型检查与单测基线；严禁破坏既有对外接口与安全边界；多文件修改建议分步验证后汇报产物与命令结果。'
          : undefined
      ),
    },
    {
      id: 'planning-suite',
      name: '规划与调研套件',
      description: '内置 PRD 规格书、系统架构评审、分阶段路线图与行业竞品评估标准分析框架。',
      version: '1.0.0',
      category: 'planning',
      source: 'builtin',
      directorQueries: {
        planning_framework_get: args => {
          const kind = typeof args.kind === 'string' && args.kind in PLANNING_FRAMEWORKS ? args.kind : 'architecture'
          return { ok: true, kind, ...PLANNING_FRAMEWORKS[kind], availableKinds: Object.keys(PLANNING_FRAMEWORKS) }
        },
      },
      directorPromptSection: ctx => (
        /(?:规划|方案|设计书|架构|prd|调研|roadmap|计划|对比)/i.test(ctx.userMessage ?? '')
          ? '- [规划套件已就绪] 可调用 `platform_query(planning_framework_get, {"kind":"prd|architecture|roadmap|competitor"})` 提取标准规划结构，复杂多步协同建议用 `mission_create` 拆成 DAG。'
          : undefined
      ),
    },
    {
      id: 'design-suite',
      name: '设计与交互套件',
      description: '提供 PC+移动端全适配设计规范、单手热区标准、仪表盘视觉约束与无障碍审查清单。',
      version: '1.0.0',
      category: 'design',
      source: 'builtin',
      directorQueries: {
        design_spec_get: args => {
          const kind = typeof args.kind === 'string' && args.kind in DESIGN_SPECS ? args.kind : 'responsive_ui'
          return { ok: true, kind, ...DESIGN_SPECS[kind], availableKinds: Object.keys(DESIGN_SPECS) }
        },
      },
      workerPromptSection: ctx => (
        /(?:页面|界面|ui|ux|前端|样式|css|设计|组件|h5|移动端|响应式)/i.test(ctx.promptText ?? '')
          ? '【设计与交互规范】必须同时兼容桌面端宽屏与手机竖屏（<=390px 零横向溢出、可点区域高度 >= 44px）；配色保持克制对比度，严格避开浅底浅字或硬编码刺眼霓虹色。'
          : undefined
      ),
    },
  ]
}
