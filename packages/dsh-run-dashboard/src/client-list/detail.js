// 详情区的内容:选中那一行正下方展开的一块(r24 §2 / §6 十项封闭清单)。
//
// 只产出「要显示哪几项、每项写什么」,不碰 DOM、不发请求;渲染在 client.js,
// 测试直接对这里做纯函数断言。十项编号与需求一致,条件不成立时不占位。

import { badgeTextOfRun } from './format.js'
import { exitCodeOf, FAILURE_CAUSE, hasFailureMark, isTerminal, UNKNOWN_EXIT_CODE } from '../lib/state.mjs'

// 第 5 项固定的一句:VS Code 直接运行与看板运行的差异说明(只读)
export const VSCODE_RUN_DIFF_TEXT =
  '在 VS Code 里直接运行这条任务只执行 command、args、options，在宿主本地运行，不经过执行目标，也不执行看板的启动前步骤；VS Code 会替换 ${workspaceFolder} 这类任务变量，看板不替换、命令原样交给目标内的外壳。'

// 第 6 项:配置因此不可运行的原因 → 一句人话
const RUNNABLE_REASON_TEXT = Object.freeze({
  'settings-corrupted': '全局设置文件损坏',
  'command-missing': '启动命令为空',
  'target-deleted': '目标已删除',
  'sdk-unavailable': 'SDK 不可用',
  'target-unreachable': '目标不可访问',
  'task-field-conflict': '任务里被加了 DSH 用的字段(dependsOn)',
  'run-active': '这条配置有一条活动态记录',
})

// 第 5 项:对账提示 → 一句人话
export const RECONCILE_NOTE_TEXT = Object.freeze({
  renamed: (note) => `任务 ${note.from ?? ''} 已改名为 ${note.to ?? ''}`,
  rebuilt: (note) => `任务 ${note.label ?? ''} 缺失，保存该配置可重建`,
  'type-fixed': (note) => `任务 ${note.label ?? ''} 的类型被改，DSH 需要它为 process，已改回`,
  'command-changed': (note) => note.templateOverride ? 'VS Code 中的命令或参数已变化，看板仍按模板生成命令和参数'
    : note.cleared === true ? '命令已在 VS Code 中被清空' : '命令已在 VS Code 中被修改',
  'template-override': () => '当前模板生成的命令或参数与 VS Code 任务不同，看板按模板运行',
})

// 准备中的记录只区分启动前步骤与主命令拉起。
const PREPARE_STEP_TEXT = Object.freeze({
  building: '正在执行准备步骤',
  starting: '正在准备运行环境或启动主命令',
})

// 名额持有者正在执行的步骤。
const HOLDER_PHASE_TEXT = Object.freeze({
  build: 'build',
  beforeRun: '启动前步骤',
  starting: '主命令拉起',
})
const phaseTextOf = (phase) => HOLDER_PHASE_TEXT[phase] ?? phase

const PREPARE_FAILURE_TEXT = Object.freeze({
  [FAILURE_CAUSE.BUILD]: '前置构建',
  [FAILURE_CAUSE.BEFORE_RUN]: '启动前步骤',
})

export function exitCodeTextOf(record) {
  const code = exitCodeOf(record.exitCode)
  if (code !== UNKNOWN_EXIT_CODE) return `退出码 ${code}`
  const unknown = `退出码未知（${code}）`
  return PREPARE_FAILURE_TEXT[record.state] ? `主命令未启动，运行${unknown}` : unknown
}

// 已用时长(单调时钟,不计宿主休眠):秒 / 分秒 / 时分
export function elapsedTextOf(ms) {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  if (total < 60) return `已用 ${total} 秒`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `已用 ${minutes} 分 ${seconds} 秒`
  const hours = Math.floor(minutes / 60)
  return `已用 ${hours} 小时 ${minutes % 60} 分`
}

const WORKSPACE_PREFIX = '工作区：'

// 一条记录的「已清空显示」:只在日志区显示已清空时带上这句
export const clearedShownText = '已清空显示'

/**
 * 详情区十项。输入都取自页面会话里已有的值:
 *   record     :选中记录(配置行没有记录时为 null)
 *   config     :选中的配置(已删除的孤儿记录为 null)
 *   label      :显示名(孤儿行是冻结的显示名加后缀)
 *   workspace  :这个对象所属的工作区路径
 *   notes      :对账提示(snapshotOf 的 notes)
 *   rejected   :行操作被拒的原因 { configId, text } | null
 *   logOpen    :原始日志入口状态 { armed, pending, failure } | null
 *   clearedView:这条记录此刻是不是「已清空显示」
 *   preparing  :名额此刻被谁占着 { runId, label, phase, elapsedMs } | null(面板 /runs 带出)
 * 返回 { lines:[{ key, text }] },顺序就是显示顺序,不成立的项不出现。
 */
export function detailLinesOf({
  record = null,
  config = null,
  label = null,
  workspace = null,
  notes = [],
  rejected = null,
  logOpen = null,
  clearedView = false,
  readFailed = false,
  configDeleted = false,
  preparing = null,
  settingsPath = null,
} = {}) {
  const lines = []
  const push = (key, text) => {
    if (typeof text !== 'string' || text === '') return
    lines.push({ key, text })
  }
  const state = record?.state ?? null
  const configId = config?.configId ?? record?.configId ?? null

  // 1 配置显示名与所属工作区(配置已删除时显示「配置已删除」与原 configId)
  const name = label ?? config?.label ?? record?.configLabel ?? configId ?? ''
  const workspacePath = workspace ?? record?.workspace ?? null
  push('name', workspacePath === null ? name : `${name} · ${WORKSPACE_PREFIX}${workspacePath}`)
  if (configDeleted === true) push('deleted-config', `配置已删除（${configId}）`)

  // 2 当前徽章名;未确认态、停止处理中带那句辅助标记(badgeTextOfRun 已带)
  if (record !== null) push('badge', badgeTextOfRun(state))

  // 3 失败类终态:失败阶段 + 原因文本
  if (record !== null && hasFailureMark(state) === true) {
    const stage = record.failureStage ?? null
    const detail = record.failureDetail ?? null
    const step = PREPARE_FAILURE_TEXT[state]
    const reason = step && typeof detail === 'string' && detail.startsWith('退出码 ') ? `${step}${detail}` : detail
    const parts = [stage === null ? null : `失败阶段：${stage}`, reason].filter((part) => part !== null)
    push('failure', parts.join('；'))
  }
  // 3 退出码:所有已确认终态统一追加一行,未知值归一为 UNKNOWN_EXIT_CODE
  if (record !== null && isTerminal(state) === true) {
    push('exit-code', exitCodeTextOf(record))
  }

  // 4 历史提示:有值就显示,不论记录此刻是什么状态
  if (record !== null && typeof record.history === 'string' && record.history !== '') {
    push('history', record.history)
  }

  // 5 命令相关:对账提示逐条 + VS Code 直接运行的差异说明(固定一句)
  for (const note of notes ?? []) {
    if (note?.configId !== configId && (note?.configIds ?? []).includes(configId) === false) continue
    const text = RECONCILE_NOTE_TEXT[note?.type ?? '']?.(note) ?? null
    push(`note-${note?.type ?? 'unknown'}`, text)
  }
  push('vscode-diff', VSCODE_RUN_DIFF_TEXT)

  // 6 目标相关:配置因此不可运行的原因
  if (config !== null && config.runnable === false && typeof config.reason === 'string') {
    const text = RUNNABLE_REASON_TEXT[config.reason] ?? config.reason
    push('runnable-reason', config.reason === 'settings-corrupted' && typeof settingsPath === 'string' && settingsPath !== ''
      ? `${text}；${settingsPath}`
      : text)
  }

  // 7 准备阶段的占位原因:排队位置、名额此刻被谁占着、正在执行哪一步
  if (record !== null) {
    if (record.queued === true && Number.isInteger(record.queuePosition)) {
      push('queue', `排队中，排第 ${record.queuePosition} 位`)
    }
    const step = PREPARE_STEP_TEXT[state ?? '']
    const holder = preparing !== null && preparing !== undefined ? preparing : null
    if (holder !== null && holder.runId !== record.runId && (state === 'queued' || step !== undefined)) {
      // 前面的 build 跑了几分钟时,用户要能看出自己为什么在等
      push('slot-holder', `名额被「${holder.label}」的 ${phaseTextOf(holder.phase)} 占着（${elapsedTextOf(holder.elapsedMs)}）`)
    }
    if (step !== undefined) {
      const own = holder !== null && holder.runId === record.runId
        ? `（${elapsedTextOf(holder.elapsedMs)}）`
        : ''
      push('prepare', `${step}${own}`)
    }
  }

  // 8 日志相关:写失败与原因;「已清空显示」标记
  if (record !== null && record.logWriteFailed === true) {
    const reason = record.logWriteFailedReason ?? null
    push('log-write-failed', reason === null ? '日志写入失败' : `日志写入失败：${reason}`)
  }

  // 9 运行、重启与重试清理被拒或失败的原因:只显示当前选中对象自己的
  if (rejected !== null && rejected !== undefined && rejected.configId === configId && typeof rejected.text === 'string') {
    push('rejected', rejected.text)
  }

  // 10 日志文件的完整路径与原始日志入口的状态
  if (record !== null && typeof record.logPath === 'string' && record.logPath !== '') {
    const parts = [`日志文件：${record.logPath}`]
    if (logOpen?.pending === true) parts.push('正在打开')
    else if (logOpen?.armed === true) parts.push('再点一次打开')
    if (typeof logOpen?.failure?.reason === 'string' && logOpen.failure.reason !== '') {
      parts.push(`上一次打开失败：${logOpen.failure.reason}`)
    }
    push('log-path', parts.join('；'))
  }

  return { lines }
}
