// 页面会话级状态:目标工作区、已加载工作区与「一次读取」。
//
// 页面会话 = 宿主页面不被刷新或重载的连续期间;前端断线重连不算结束。
// 浏览器刷新、宿主重载、插件禁用后重新启用都结束会话,状态从 createSessionState() 重新开始。
//
// 归属与可见性一律按**已加载工作区**判定;目标工作区只是「下次读取去哪」,
// 读取成功才替换已加载工作区(需求第 2 节「一次读取」)。

import { recordsInWorkspace } from './readout.js'

export const READ_PHASE = Object.freeze({
  IDLE: 'idle',
  READING: 'reading',
})

// 「一次读取」三步:1 重取宿主当前会话的工作区;2 读并对账;3 校正选择并丢弃不成立的提示。
// 三步在调用方按序执行,第 1 步拿到的身份决定第 2 步读哪个工作区
export const READ_STEPS = Object.freeze(['workspace', 'load', 'correct'])

export function createSessionState() {
  return {
    // 页面会话标识:只用于区分「同一页面会话内重新展开」与刷新
    pageSession: null,
    // 宿主当前会话给出的工作区(每次展开、每次重新加载都重取)
    target: null,
    // 最近一次读取成功的那个工作区;读取失败时保持不动
    loaded: null,
    // 已加载工作区的配置与分组;读取失败时保持上一次成功的结果
    configs: [],
    groups: [],
    // 对账提示与未归属任务(面板 /scan 带出):详情区第 5 项要显示那几句
    notes: [],
    unownedTasks: [],
    // 名额此刻被哪个配置的哪一步占着(详情区第 7 项);没人准备时为 null
    preparing: null,
    // 已加载工作区的账本修订号:分组折叠写回时带它做乐观并发
    revision: null,
    // 已加载工作区此刻的异常态:'ok' | 'config-corrupted' | 'target-unreachable' | 'not-writable'
    loadState: 'ok',
    loadFailure: null,
    // 读取失败的原因详情(出错位置与原因,由读取失败提示上的「列出出错的位置和原因」用)
    loadDetail: null,
    // 读取失败时恢复入口要打开的文件路径 { workspace, tasks, supplement } | null
    loadPaths: null,
    // 读取失败、已加载工作区仍是旧的那个:列表原样保留
    staleError: null,
    // 全局运行记录
    runs: [],
    runsLoaded: false,
    runsFailed: false,
    storeCorrupted: false,
    storePath: null,
    settingsCorrupted: false,
    settingsPath: null,
    // 目标不可访问标记:由读取失败与「宿主切换只提示」共同维护
    targetUnreachable: false,
    // `.vscode` 可读不可写(置灰态,不是损坏):由成功读取的 writable 维护,修好后重新加载即清除
    notWritable: false,
    // 面板提示区:目前只有「宿主当前会话没有工作区」这一句(r24 L33),重新读取时按结果重算
    notice: null,
    busy: false,
  }
}

const sameWorkspace = (a, b) => a !== null && b !== null && a.id === b.id && a.path === b.path

// 第 1 步报 no-workspace 时列表区顶部的那一句(r24 L33):首次展开与已有目标后切走都是它
export const NO_WORKSPACE_NOTICE = '宿主当前会话没有工作区'

/**
 * 第 1 步:重取目标工作区。返回值决定要不要继续读。
 *   { action: 'read', target }         目标有效,继续第 2 步
 *   { action: 'skip' }                 宿主没有有效工作区:只提示,不读、不对账、不重置
 *   { action: 'keep' }                 目标不可访问:保留已加载列表并进入不可访问态
 */
export function planTargetRead({ target, loaded }) {
  if (target === null) {
    // 没有有效工作区:已有目标时什么都不变,只在列表区顶部提示
    return { action: loaded === null ? 'skip' : 'keep', reason: 'no-workspace' }
  }
  return { action: 'read', target }
}

// 首读、断线重放、动作回读共享快照可信度；单条实时帧不能恢复全局计数。
export function applyRunsResult(state, runs) {
  if (!runs) return state
  if (runs.corrupted) return { ...state, storeCorrupted: true, storePath: runs.storePath ?? null, runsFailed: false }
  if (!runs.ok) return { ...state, runsFailed: true }
  return { ...state, storeCorrupted: false, storePath: null, runs: runs.runs, preparing: runs.preparing ?? null,
    runsLoaded: true, runsFailed: false, droppedCount: runs.droppedCount ?? 0 }
}

/**
 * 第 2 步:把一次读取的结果并入会话状态。
 *   scan  :readScanResponse 的返回值;第 1 步没读(没有工作区)时传 null
 *   runs  :readRunsResponse 的返回值(全局运行记录,读取失败也照常并入);同上
 * 读取失败时:已加载工作区与列表原样保留,只挂一条读取失败提示。
 * 第 1 步没读(scan 为 null)时:三步全部跳过,列表不清、不动,只把「没有工作区」写进提示区,
 * 并清掉读取失败态——宿主没有工作区不是读取失败,两条提示不能叠在同一屏上。
 * 目标不可访问标记除外(需求 L77):宿主给出的仍是原目标(或没有有效工作区)时标记保持、
 * 列表照旧;已加载工作区为空时标记无处着落,不保留。
 */
export function applyReadResult(state, { target, scan, runs }) {
  const next = runs == null ? { ...state } : applyRunsResult(state, runs)
  if (scan?.settingsCorrupted !== undefined) next.settingsCorrupted = scan.settingsCorrupted === true
  if (scan?.settingsCorrupted !== undefined) {
    next.settingsPath = scan.settingsCorrupted === true && typeof scan.settingsPath === 'string' && scan.settingsPath !== ''
      ? scan.settingsPath
      : null
  }
  if (scan === undefined || scan === null) {
    // 需求 L77:宿主没有有效工作区不是一次成功的读取,目标不可访问标记保持;
    // 已加载工作区为空(从未成功)时标记无处着落,回到默认
    if (next.loaded === null) next.targetUnreachable = false
    next.notice = planTargetRead({ target: target ?? null, loaded: next.loaded }).reason === 'no-workspace' ? NO_WORKSPACE_NOTICE : null
    next.staleError = null
    return next
  }
  if (scan.ok === true && scan.workspace !== null) {
    // 读取成功:目标与已加载工作区一起换成这一次读到的那个
    next.target = scan.workspace
    next.loaded = scan.workspace
    next.configs = scan.configs
    next.groups = scan.groups
    next.revision = scan.revision ?? null
    // 对账提示与未归属任务:详情区第 5 项与列表区提示用(面板 /scan 带出)
    next.notes = scan.notes ?? []
    next.unownedTasks = scan.unownedTasks ?? []
    next.loadState = scan.corrupted === true ? 'config-corrupted' : 'ok'
    next.loadFailure = scan.corrupted === true ? (scan.configFailure ?? 'config/corrupted') : null
    next.notWritable = scan.writable === false
    next.loadDetail = null
    next.loadPaths = null
    next.staleError = null
    next.targetUnreachable = false
    next.notice = null
    return next
  }
  // 读取失败:列表继续属于已加载工作区，修复动作只属于本次实际读取的目标。
  next.target = target ?? null
  next.staleError = scan.reason ?? 'config/corrupted'
  if (scan.corrupted === true) {
    // 文件级损坏:配置不可信,原因与详情留着给读取失败提示与恢复入口
    next.loadState = 'config-corrupted'
    next.loadFailure = scan.reason ?? 'config/corrupted'
    next.loadDetail = scan.detail ?? null
    next.loadPaths = scan.paths ?? null
    next.targetUnreachable = false
  } else if (scan.ok === false && scan.workspace === null) {
    // 服务端说这个目录读不出来(不可访问):进入目标不可访问态,但列表保留
    next.targetUnreachable = true
    // loadFailure 按「哪一档异常态」取值,不照抄具体原因(原因在 staleError 里):
    // anomalyOf 按 workspace/ 前缀把工作区级失败与文件级损坏分开,照抄 directory-unreadable
    // 会被误判成文件级损坏(ACC-WS-38/L74)
    next.loadFailure = 'workspace/unavailable'
    next.loadDetail = null
    next.loadPaths = null
  }
  if (next.loaded === null) {
    // 从未读取成功:没有当前工作区,列表为空
    next.configs = []
    next.groups = []
  }
  return next
}

/** 已加载工作区里的配置与记录:行归属一律按已加载工作区的路径判定 */
export function loadedRows(state) {
  if (state.loaded === null) return { configs: [], runs: [] }
  return {
    configs: state.configs.filter((config) => (config.workspace ?? state.loaded.path) === state.loaded.path),
    runs: recordsInWorkspace(state.runs, state.loaded.path),
  }
}

/**
 * 宿主当前会话切到了别的工作区:面板不自动切换,只在列表区顶部提示。
 * 没有工作区时不走这一条:那句提示由 applyReadResult 写进 state.notice(r24 L33)。
 */
export function hostSwitchNotice({ state, hostWorkspace }) {
  if (hostWorkspace === null) return null
  if (state.loaded === null) return null
  if (sameWorkspace(hostWorkspace, state.loaded)) return null
  return '宿主当前会话已切换，重新加载工作区后生效'
}

/** 重新加载工作区:只清读取态,不动选择、日志与几何 */
export function beginReload(state, target) {
  return { ...state, target, busy: true, notice: null }
}
