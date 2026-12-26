// 配置编辑器的纯逻辑与视图层。不碰 DOM,node 里可直接测;client-editor.js 只做接线。
//
// 第 3 节的落地点:
//   1. 入口可用性(封闭:正常与全局设置损坏可用、.vscode 不可写可用、其余四种异常态置灰)
//   2. 左栏顺序、分组、隐藏、取消隐藏;右栏详情按类型分区
//   3. 保存的最终动作决定选择(新建/另存为切到新 configId;修改已有不变)
//   4. 覆盖横幅与连续冲突计数
//   5. 字段级错误的标红位置
//   6. 关闭编辑器之后的「一次读取」只做第 2、3 步,且以磁盘为基准

import {
  CONFLICT_LIMIT,
  COPY_NAME_LIMIT,
  emptyConflictState,
  overwriteNotice,
  registerConflict,
  reloadOnly,
  resetConflicts,
} from './editor-util.js'

export { CONFLICT_LIMIT, COPY_NAME_LIMIT }

// 入口可用性用的态名与第 6 节的异常态一一对应
export const PHASE = Object.freeze({
  READY: 'ready',
  SETTINGS_CORRUPTED: 'settings-corrupted',
  STORAGE_READONLY: 'storage-path-readonly',
  RUN_STORE_CORRUPTED: 'run-store-corrupted',
  MIGRATION_FAILED: 'migration-failed',
  MIGRATION_COLLISION: 'migration-collision',
  CONFIG_CORRUPTED: 'config-corrupted',
  WORKSPACE_UNREADABLE: 'workspace-unreadable',
  NO_WORKSPACE: 'no-workspace',
})

// 第 6 节「配置编辑器入口」的悬停文案,封闭
export const ENTRY_HOVER = Object.freeze({
  'config-corrupted': '配置读不出来，打开会再次读取并再次失败',
  'migration-failed': '配置尚未迁移完成',
  'migration-collision': '配置尚未迁移完成',
  'run-store-corrupted': '运行记录文件损坏，修复后重新加载再新建',
  'workspace-unreadable': '工作区不可访问',
})

// 入口按工作区状态取值,封闭清单。返回 { visible, enabled, hover }
export function entryStateOf(phase) {
  switch (phase) {
    // 正常:可用
    case 'ready':
      return { visible: true, enabled: true, hover: null }
    // 全局设置损坏:只影响目标与 SDK,编辑器照常打开
    case 'settings-corrupted':
      return { visible: true, enabled: true, hover: null }
    // .vscode 不可写:打得开、能改草稿,保存与「另存为新配置」置灰
    case 'storage-path-readonly':
      return { visible: true, enabled: true, hover: null, saveDisabled: true, saveHover: '.vscode 目录不可写' }
    case 'run-store-corrupted':
      return { visible: true, enabled: false, hover: ENTRY_HOVER['run-store-corrupted'], keepVisible: true }
    case 'migration-failed':
    case 'migration-collision':
      return { visible: false, enabled: false, hover: ENTRY_HOVER[phase] }
    case 'config-corrupted':
      return { visible: false, enabled: false, hover: ENTRY_HOVER['config-corrupted'] }
    case 'workspace-unreadable':
      return { visible: false, enabled: false, hover: ENTRY_HOVER['workspace-unreadable'] }
    // 没有工作区:两种入口都不出现,不是置灰
    case 'no-workspace':
    default:
      return { visible: false, enabled: false, hover: null }
  }
}

// 零配置空态、「列表区工具栏」「行右键」三个入口共用一个取值
export const entryAvailable = (phase) => entryStateOf(phase).enabled === true

// ---------- 左栏 ----------

// 分组在左栏里显式列出(配方要求「左侧列出全部配置」)
export const UNGROUPED_LABEL = '未分组'

// 左栏的顺序:按分组成员的最小 order 排分组,无成员分组按 lastOrder,平铺区按 order
export function groupSections({ configs, groups }) {
  const byName = new Map(groups.map((group) => [group.name, { ...group, members: [] }]))
  const loose = []
  for (const config of configs) {
    const name = typeof config.group === 'string' && config.group !== '' ? config.group : null
    const bucket = name !== null ? byName.get(name) : undefined
    if (bucket === undefined) loose.push(config)
    else bucket.members.push(config)
  }
  const sections = []
  for (const section of byName.values()) {
    section.members.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    const key = section.members.length > 0 ? Math.min(...section.members.map((item) => item.order ?? 0)) : (section.lastOrder ?? Number.MAX_SAFE_INTEGER)
    sections.push({ kind: 'group', name: section.name, key, members: section.members })
  }
  loose.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  for (const config of loose) sections.push({ kind: 'config', key: config.order ?? 0, config })
  sections.sort((a, b) => a.key - b.key)
  return { sections, ungrouped: loose }
}

// 左栏的一行:隐藏的以弱化样式标识,可在此取消隐藏
export function rowOf(config) {
  return {
    configId: config.configId,
    label: config.label,
    hidden: config.hidden === true,
    dimmed: config.hidden === true,
    title: config.hidden === true ? `${config.label}（已隐藏）` : config.label,
  }
}

// 取消隐藏之后草稿里的那条配置(只在草稿上改,写盘靠保存)
export function unhideDraft(config) {
  return { ...config, hidden: false }
}

// ---------- 右栏 ----------

// 配置字段按类型分区:任务字段、运行目标、列表与生命周期。
export const SECTION_OF_FIELD = Object.freeze({
  label: 'task',
  command: 'task',
  args: 'task',
  'options.cwd': 'task',
  'options.env': 'task',
  targetId: 'target',
  group: 'list',
  order: 'list',
  hidden: 'list',
  build: 'lifecycle',
  beforeRun: 'lifecycle',
})

export const FIELDS_OF_SECTION = Object.freeze({
  task: ['label', 'command', 'args', 'options.cwd', 'options.env'],
  target: ['targetId'],
  list: ['group', 'order', 'hidden'],
  lifecycle: ['build', 'beforeRun', 'build.command', 'build.args', 'build.cwd', 'build.timeoutMs'],
})

// build / beforeRun 的说明:标准输入与伪终端两句话是产品要求写死的
export const BUILD_HELP = '构建:启动前先跑一次这条命令,失败则不启动。命令必填,参数一行一个,目录与超时可不填。准备命令不能是交互式的（标准输入接空）。未分配伪终端，输出可能被缓冲。'
export const BEFORE_RUN_HELP = '前置命令:逐条在启动前执行,任一失败则不启动。准备命令不能是交互式的（标准输入接空）。未分配伪终端，输出可能被缓冲。'

export const ENV_EDITOR_LABEL = '环境变量'
export const ENV_EDITOR_HELP = '只覆盖本配置的变量，其他变量继承自运行环境。'

// 环境变量:独立键值编辑器。草稿里存对象,编辑器里按行首尾空白裁剪
export const envToLines = (env) =>
  (env === null || env === undefined
    ? []
    : Object.keys(env).sort().map((key) => ({ key, value: String(env[key]) })))

export const linesToEnv = (lines) => {
  const out = {}
  for (const line of lines ?? []) {
    const key = typeof line?.key === 'string' ? line.key.trim() : ''
    if (key === '') continue
    out[key] = typeof line?.value === 'string' ? line.value : ''
  }
  return out
}

// 草稿 → 提交给服务端的 configuration(第 12 节的对象形态)
// 新建草稿的内部键:只在页面里标识「这条还没写到磁盘」,payload 里不含它
export const NEW_DRAFT_KEY = '__new__'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// SDK 字段值:只收文本/路径(字符串)、参数数组(字符串数组)、开关(布尔);其余类型丢弃
const sdkValueOf = (value) => {
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return [...value]
  return undefined
}

const sdkValuesOf = (values) => {
  if (isPlainObject(values) === false) return {}
  const out = {}
  for (const [key, value] of Object.entries(values)) {
    const kept = sdkValueOf(value)
    if (kept !== undefined) out[key] = kept
  }
  return out
}

const sdkProfileIdOf = (value) => (typeof value === 'string' && value !== '' ? value : null)

const sdkIdOf = (value) => (typeof value === 'string' && value !== '' ? value : null)

// 新建用的空白草稿:除 order 外全空,configId 为 null(落盘前没有身份)
export function newDraft(order = null) {
  const draft = draftOf({})
  return { ...draft, order }
}

// 已绑定 SDK 实例或模板的配置才带这两个键;通用的普通命令保持原形状,不凭空长出键
const sdkFieldsOf = (draft) => {
  const fields = {}
  const sdkId = sdkIdOf(draft.sdkId)
  if (sdkId !== null) fields.sdkId = sdkId
  if (draft.sdkProfileId) {
    fields.sdkProfileId = draft.sdkProfileId
    fields.sdkValues = sdkValuesOf(draft.sdkValues)
  }
  return fields
}

export function payloadOfDraft(draft) {
  const sdkFields = sdkFieldsOf(draft)
  const payload = {
    configId: draft.configId ?? undefined,
    label: draft.label ?? '',
    command: draft.command ?? '',
    args: Array.isArray(draft.args) ? [...draft.args] : [],
    options: {
      cwd: draft.cwd === '' || draft.cwd === undefined || draft.cwd === null ? null : draft.cwd,
      env: linesToEnv(draft.envLines ?? []),
    },
    group: draft.group === '' || draft.group === undefined ? null : draft.group,
    hidden: draft.hidden === true,
    build: Array.isArray(draft.build?.args) ? { ...draft.build, args: [...draft.build.args] } : draft.build ?? null,
    beforeRun: Array.isArray(draft.beforeRun) ? draft.beforeRun : [],
    ...sdkFields,
  }
  // SDK 实例自带执行环境，配置只保存实例引用，不再提交环境引用。
  if (sdkFields.sdkId === undefined) {
    payload.targetId = draft.targetId === '' || draft.targetId === undefined ? null : draft.targetId
  }
  if (Array.isArray(draft.hooks)) payload.hooks = draft.hooks.map((item) => ({ ...item }))
  return payload
}

// 服务端给的配置 → 编辑器草稿(空命令的迁移降级配置保留为空,不替用户编一个字)
export function draftOf(config) {
  const sdkProfileId = sdkProfileIdOf(config?.sdkProfileId)
  const sdkId = sdkIdOf(config?.sdkId)
  return {
    configId: config?.configId ?? null,
    label: config?.label ?? '',
    command: config?.command ?? '',
    args: Array.isArray(config?.args) ? [...config.args] : [],
    cwd: config?.options?.cwd ?? '',
    envLines: envToLines(config?.options?.env),
    targetId: config?.targetId ?? '',
    group: config?.group ?? '',
    order: config?.order ?? null,
    hidden: config?.hidden === true,
    build: config?.build ?? null,
    beforeRun: Array.isArray(config?.beforeRun) ? [...config.beforeRun] : [],
    ...(Array.isArray(config?.hooks) ? { hooks: config.hooks.map((item) => ({ ...item })) } : {}),
    ...(sdkId === null ? {} : { sdkId }),
    ...(sdkProfileId === null ? {} : { sdkProfileId, sdkValues: sdkValuesOf(config?.sdkValues) }),
  }
}

// 参数编辑器:一参数一行(空行丢弃)。命令末尾带引号时不自动补引号,免得猜错
export const argsToLines = (args) => (Array.isArray(args) ? args.map((value) => String(value)) : [])
export const linesToArgs = (lines) => (lines ?? []).map((line) => (typeof line === 'string' ? line : '')).filter((line) => line !== '')

// 草稿上的局部修改:文本形态的补丁转成草稿字段
export function applyEdit(draft, patch) {
  const next = { ...draft, ...patch }
  if (patch.hooks !== undefined) {
    next.hooks = Array.isArray(patch.hooks) ? patch.hooks.map((item) => ({ ...item })) : []
  }
  // 显式 null 表示解除实例引用:更新时省略 sdkId 会沿用旧值,所以解除时写显式 null。
  // 空串同样视为解除,但只清掉草稿里的值,不落显式 null(与旧语义一致)。
  if (patch.sdkId === null) next.sdkId = null
  else if (patch.sdkId === '' || next.sdkId === '') delete next.sdkId
  // 空字符串/显式 null 表示解除 SDK 绑定:键一并移除,草稿回到旧形状
  if (next.sdkProfileId === '' || next.sdkProfileId === null) {
    delete next.sdkProfileId
    delete next.sdkValues
  } else if (patch.sdkValues !== undefined) {
    next.sdkValues = sdkValuesOf(patch.sdkValues)
  }
  if (patch.envText !== undefined) {
    next.envLines = patch.envText
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line) => {
        const at = line.indexOf('=')
        return at < 0 ? { key: line, value: '' } : { key: line.slice(0, at).trim(), value: line.slice(at + 1) }
      })
    delete next.envText
  }
  if (patch.argsText !== undefined) {
    next.args = linesToArgs(patch.argsText.split('\n').map((line) => line.trim()))
    delete next.argsText
  }
  return next
}

// ---------- 保存的最终动作决定选择 ----------

export const SAVE_ACTION = Object.freeze({
  CREATE: '新建',
  UPDATE: '修改已有',
  SAVE_AS: '另存为新配置',
  DUPLICATE: '复制',
})

// 保存成功后选择怎么变:只看最终动作,不看中间过程
export function selectionAfterSave({ action, configId, plan }) {
  if (action === SAVE_ACTION.CREATE || action === SAVE_ACTION.SAVE_AS) {
    return { configId, logMode: 'no-runs', text: '配置尚无记录' }
  }
  if (action === SAVE_ACTION.DUPLICATE) {
    // 复制是立即写盘的独立操作,不改变选择
    return plan ?? null
  }
  return plan ?? null
}

// ---------- 状态桶 ----------

export const emptyEditorState = () => ({
  open: false,
  phase: null,
  workspace: null,
  base: null,
  revision: null,
  configs: [],
  groups: [],
  targets: [],
  sdks: [],
  sdkProfiles: [],
  drafts: new Map(),
  selectedId: null,
  mode: null,
  dirty: false,
  conflict: emptyConflictState(),
  banner: null,
  saveError: null,
  readOnly: false,
  tasksFileMissing: false,
  notes: [],
})

// 打开:基准 = 这次读到的东西
export function openedState(payload, options = {}) {
  const drafts = new Map()
  for (const config of payload.configs ?? []) drafts.set(config.configId, draftOf(config))
  // 新建入口:补一条空白草稿并选中它,否则保存时取不到草稿(空态与工具栏新建都走这里)
  const creating = options.mode === 'create'
  // 编辑入口是「已经在浏览中并选中一条」,与新建分开:前者不补空白草稿
  const editing = options.mode === 'edit'
  // 新草稿的 order 留空:落盘顺序由服务适配器按当时的账本算,面板不猜
  if (creating) drafts.set(NEW_DRAFT_KEY, newDraft(null))
  return {
    ...emptyEditorState(),
    open: true,
    phase: 'open',
    workspace: payload.workspace ?? null,
    base: payload.base ?? null,
    revision: payload.revision ?? null,
    configs: payload.configs ?? [],
    groups: payload.groups ?? [],
    targets: payload.targets ?? [],
    sdks: payload.sdks ?? [],
    // SDK 定义目录:打开响应顶层给什么就原样暴露给视图,缺省为空目录
    sdkProfiles: Array.isArray(payload.sdkProfiles) ? [...payload.sdkProfiles] : [],
    drafts,
    selectedId: creating ? NEW_DRAFT_KEY : null,
    mode: creating ? 'create' : editing ? 'edit' : 'browse',
    dirty: false,
    readOnly: payload.writable === false,
    tasksFileMissing: payload.tasksFileMissing === true,
    notes: payload.notes ?? [],
  }
}

// 取消:直接丢弃,一次都不写盘
export const cancelledState = () => emptyEditorState()
export const cancelEditor = cancelledState

/**
 * 关闭之后只做「一次读取」的第 2、3 步,并且**只读编辑器打开时绑定的那个工作区**。
 * 宿主此刻指向哪儿与这次关闭无关:拿宿主当前会话去重读等于替用户切了工作区。
 *   workspace       编辑器打开时绑定的工作区身份(关闭时以它为准)
 *   reachable       绑定的目录此刻是否可访问;不可访问就不发任何工作区文件读取
 * 不可访问时保留列表与日志,只把切换提示留给面板
 */
export function closedEditorPlan({ workspace, reachable = true, hostWorkspace = null, loadedWorkspace = null }) {
  const switched = hostWorkspace !== null && loadedWorkspace !== null && hostWorkspace !== loadedWorkspace
  const notice = switched ? '宿主当前会话已切换，重新加载工作区后生效' : null
  if (workspace === null) return { steps: [], read: false, workspace: null, notice, unreachable: false }
  if (reachable === false) return { steps: [], read: false, workspace, notice, unreachable: true }
  return { steps: [2, 3], read: true, workspace, notice, unreachable: false }
}

// 「配置尚无记录」与「未选中」是两种文案,不能合并
export const NO_RUNS_TEXT = '配置尚无记录'
export const NO_SELECTION_TEXT = '未选中'

// ---------- 冲突与覆盖 ----------

// 打开期间磁盘变了:给横幅与两个动作
export function conflictBannerOf({ selectedId, selectedChanged }) {
  return {
    kind: 'conflict',
    text: '配置文件已被外部修改',
    files: ['tasks.json', 'dsh-tasks.json'],
    actions: ['reload', 'overwrite'],
    highlightSelected: selectedChanged.includes(selectedId),
  }
}

// 用户每选一次覆盖算一轮;第二轮之后只允许重新加载
export function afterOverwriteChoice(state) {
  const conflict = registerConflict(state.conflict)
  return { conflict, banner: { kind: 'conflict', actions: reloadOnly(conflict) ? ['reload'] : ['reload', 'overwrite'] } }
}

export const overwriteAllowed = (state) => state.banner?.actions?.includes('overwrite') === true

// 覆盖的两次确认文案:丢弃的外部改动、被删除任务的数量与可能被占用的任务名
export function confirmOverwriteText({ diff, restoredCount, protectedLabels, syntaxError }) {
  const parts = [overwriteNotice({ restoredCount, syntaxError })]
  const files = diff?.files ?? []
  if (files.length > 0) parts.push(`涉及的文件：${files.join('、')}`)
  if ((protectedLabels ?? []).length > 0) {
    parts.push(`以下任务名已被用户任务占用，不会被替换：${protectedLabels.join('、')}`)
  }
  return parts.join('\n')
}

// 保存成功后:基准换成「刚写进去的那一份」,冲突计数清零
export function afterSave(state, payload) {
  const configs = state.configs.filter((item) => item.configId !== payload.configId)
  configs.push(payload.config)
  const drafts = new Map(state.drafts)
  drafts.set(payload.configId, draftOf(payload.config))
  return {
    ...state,
    configs,
    drafts,
    base: payload.base ?? state.base,
    revision: payload.revision ?? state.revision,
    dirty: false,
    conflict: resetConflicts(),
    banner: null,
    saveError: null,
  }
}

// 保存失败:字段级错误标红且不锁死编辑器;not-found 给出「另存为新配置」
export function saveFailureOf(result) {
  if (result?.code === 'config/invalid') {
    return { kind: 'field', parameter: result.parameter ?? null, reason: result.reason ?? null, locked: false }
  }
  if (result?.code === 'config/conflict' || result?.code === 'config/externally-modified') {
    return { kind: 'conflict', locked: false }
  }
  if (result?.code === 'config/not-found') {
    // 打开期间配置被别处删除:编辑器保持打开,给出「另存为新配置」
    return { kind: 'not-found', locked: false, actions: ['save-as'], text: '保存失败：配置已被删除' }
  }
  if (result?.code === 'config/corrupted') {
    return { kind: 'corrupted', reason: result.reason ?? null, locked: false, text: '保存失败：补充文件里的 taskLabel 与任务文件对不上，请重新加载工作区后重试' }
  }
  return { kind: 'internal', locked: false, text: '保存失败' }
}

// 字段级错误怎么落到界面上:parameter 是点号路径,落到同一个字段
export const ERROR_TEXT = Object.freeze({
  'label-taken': '这个名字已被 tasks.json 里的任务占用',
  empty: '不能为空',
  'not-string': '必须是字符串',
  'not-integer': '必须是整数',
  'not-boolean': '只能是布尔值',
  'not-string-array': '必须是字符串数组',
  'not-string-map': '每个键与值都必须是字符串',
  invalid: '内容不合法',
  'shape': 'configId 只能是小写字母、数字与连字符',
  'duplicate-config-id': '这个 configId 已被占用，请换一个',
  'retired-id': '这个 configId 已退役，不能再次使用',
  'orphan-record-exists': '还有未清理的运行记录在用这个 configId',
  'target-not-found': '全局设置里没有这个目标',
  'confirm-required': '需要确认之后才执行',
})

export function fieldErrorOf(saveError) {
  if (saveError === null || saveError === undefined) return null
  if (saveError.kind === 'field') {
    return { parameter: saveError.parameter, text: ERROR_TEXT[saveError.reason] ?? '字段不合法', locked: false }
  }
  return null
}

// 「另存为新配置」只在保存失败(not-found)之后出现
export const saveAsVisible = (state) => state.saveError?.actions?.includes('save-as') === true

// ---------- 重建任务文件 ----------

export const REBUILD_CONFIRM_TEXT =
  '任务文件 tasks.json 不存在。重建会按补充文件里的配置重新生成这个文件：' +
  '只有 DSH 自己写的任务会被重建，你在 tasks.json 里手写的用户任务无法恢复，' +
  '被删掉的用户任务也不会回来。确认重建吗？'

export function rebuildPromptOf(state) {
  if (state.tasksFileMissing !== true) return null
  return { kind: 'tasks-file-missing', text: REBUILD_CONFIRM_TEXT, actions: ['rebuild', 'cancel'] }
}

// ---------- 复制 ----------

// 复制是立即写盘的独立操作:成功后刷新编辑器自己的外部修改基准,选择不变
export function afterDuplicate(state, { config, base, revision }) {
  return {
    ...state,
    configs: [...state.configs, config],
    drafts: new Map(state.drafts).set(config.configId, draftOf(config)),
    base,
    revision,
    saveError: null,
  }
}

// 编辑器里没有任何运行入口,也没有查看日志入口:这份清单是封闭的
export const FORBIDDEN_ACTIONS = Object.freeze(['run', 'restart', 'open-log', 'delete'])

export function editorActionsOf() {
  return { run: false, restart: false, openLog: false, deleteInList: true }
}
