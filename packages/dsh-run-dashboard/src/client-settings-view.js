// 设置区:SDK、执行目标、其他设置。
//
// 这里只做渲染与手势,数据面全部经注入的 request 走 /targets、/sdks、/settings、/environments。
// 与面板共用同一套 rd-* 样式,不自带样式表。

import { createSdkProfiles } from './client-sdk-profiles.js'
import { validImageInput } from './model/container-image.js'
import {
  DOCKER_TARGET_TYPE,
  WINDOWS_ENGINES,
  confirmEnvironmentRemoval,
  createDockerServers,
  environmentRow,
  dockerServerLabelOf,
  dockerServerFailureText,
  dockerServerOptions,
  dockerServersOf,
  dockerTargetPayloadOf,
} from './client-docker-servers.js'

// 日志内存上限:设置页与后端 /settings 只用这一个键,区间由服务端回给(settings.get 的 min/max/default)
export const LOG_MEMORY_KEY = 'logMemoryLimitMiB'
export const LOG_MEMORY_TITLE = '日志内存上限'
export const SETTINGS_CORRUPTED_TEXT = '全局设置文件损坏'
const OTHER_SETTINGS_TITLE = '其他设置'

// 容量输入的三档判定:空、非整数、越界;合法时给整数本身
export function logMemoryParse(text, bounds) {
  const raw = String(text ?? '').trim()
  if (raw === '') return { ok: false, reason: 'empty', text: '请输入日志内存上限' }
  if (/^-?\d+$/.test(raw) === false) return { ok: false, reason: 'not-integer', text: '必须是整数(MiB)' }
  const value = Number(raw)
  const min = bounds?.min
  const max = bounds?.max
  if (Number.isInteger(min) && value < min) return { ok: false, reason: 'out-of-range', text: `不能小于 ${min} MiB` }
  if (Number.isInteger(max) && value > max) return { ok: false, reason: 'out-of-range', text: `不能大于 ${max} MiB` }
  return { ok: true, value }
}

// 保存失败的文案:参数错的 reason 由服务端给,服务端可能用 settings/invalid 或 settings/invalid-argument,其余照码说
export function logMemoryFailureText(reply) {
  const code = reply?.code
  if (code === 'settings/invalid' || code === 'settings/invalid-argument') {
    const min = reply?.min
    const max = reply?.max
    if (reply?.reason === 'out-of-range' && Number.isInteger(min) && Number.isInteger(max)) {
      return `日志内存上限必须在 ${min} 到 ${max} MiB 之间`
    }
    return '日志内存上限不合法'
  }
  if (code === 'store/corrupted') return SETTINGS_CORRUPTED_TEXT
  return '保存失败'
}

// 新建目标只展示 WSL 与容器;本机是隐含默认,SSH 环境来自勾选作为运行目标的连接。
export const TARGET_TYPES = Object.freeze(['wsl-bare', DOCKER_TARGET_TYPE])
export const LEGACY_TARGET_TYPES = Object.freeze(['docker-local', 'docker-remote'])

export const TARGET_FIELDS = Object.freeze({
  local: [],
  'wsl-bare': ['distro'],
  wslc: ['image'],
  docker: ['serverId', 'image'],
  'docker-local': ['image'],
  'docker-wsl': ['distro', 'image'],
  'docker-remote': ['sshHost', 'image'],
})

export const TARGET_FIELD_LABELS = Object.freeze({
  distro: 'WSL 发行版',
  serverId: '容器引擎',
  image: '镜像',
  cwd: '工作目录',
  sshHost: 'SSH 主机',
})

// 每种类型的必填字段:与服务端 settings.mjs 的 TARGET_REQUIRED 同一清单。
// 建目标时就地校验,避免落一条缺参数的占位目标(target.save 不拒缺参,启动时按 placeholder 拒)
export const TARGET_REQUIRED = Object.freeze({
  local: [],
  'wsl-bare': ['distro'],
  wslc: ['image'],
  docker: ['serverId', 'image'],
  'docker-local': ['image'],
  'docker-wsl': ['distro', 'image'],
  'docker-remote': ['sshHost', 'image'],
})

const CONTAINER_TYPES = Object.freeze(['wslc', DOCKER_TARGET_TYPE, 'docker-local', 'docker-wsl', 'docker-remote'])
const isContainerType = (type) => CONTAINER_TYPES.includes(type)

// 类型与字段的提示:placeholder 只给示例,不代替用户选择;字段为空时给占位文案
const TARGET_TYPE_LABELS = Object.freeze({
  local: '本机',
  ssh: 'SSH 主机',
  'wsl-bare': 'WSL 直连',
  wslc: '运行容器 · WSLC',
  docker: '运行容器',
  'docker-local': '运行容器 · 本机 Docker',
  'docker-wsl': '运行容器 · WSL Docker',
  'docker-remote': '运行容器 · SSH',
})

// 目标字段的占位示例
const FIELD_PLACEHOLDERS = Object.freeze({
  distro: '选择 WSL 发行版',
  serverId: '选择容器引擎',
  image: '如 node:22-alpine',
  sshHost: '如 user@host',
})

// SDK 默认环境显示名:targetId 为空即绑定本机
const LOCAL_ENV_LABEL = '本机'
const GENERIC_SDK_TYPE = 'generic'
const GENERIC_SDK_TYPE_LABEL = '通用 SDK'
const MISSING_ENV_LABEL = '环境已删除'

// 目标类型的区分参数:SDK 表单本身不编辑容器参数,环境选项必须带发行版/SSH 主机/镜像/容器引擎别名
const TARGET_DETAIL_FIELDS = Object.freeze({
  'wsl-bare': ['distro'],
  ssh: ['sshHost'],
  wslc: ['image'],
  docker: ['serverId', 'image'],
  'docker-local': ['image'],
  'docker-wsl': ['distro', 'image'],
  'docker-remote': ['sshHost', 'image'],
})
// 运行环境常驻列表:远程服务器(SSH)、容器、WSL 发行版平级展示;本机是隐含的默认环境,不列入。
const ENVIRONMENT_GROUPS = Object.freeze([
  // 远程服务器组直接展示 SSH 连接管理,不按目标类型过滤
  { id: 'remote', title: '远程服务器', types: [] },
  { id: 'container', title: '容器', types: CONTAINER_TYPES },
  { id: 'wsl', title: 'WSL 发行版', types: ['wsl-bare'] },
])
// 容器引擎候选没有别名时给启动器代号,不把服务 ID 裸抛给用户
const TARGET_DOCKER_SERVER_LABEL = Object.freeze({ wslc: 'WSLC' })

const trimmedText = (value) => (typeof value === 'string' ? value.trim() : '')

// 恢复读取与挂载读取使用相同的平台过滤口径。
const windowsFilter = (data, windows) => (data?.targets ?? []).filter(item => windows || !['wslc', 'wsl-bare', 'docker-wsl'].includes(item.type))
// 类型目录里的友好名称:generic 无目录项时用固定文案;目录没有该条时回退到类型标识,不把未知类型写成无区分度的占位
export function sdkTypeLabelOf(id, profiles = []) {
  const type = trimmedText(id)
  if (type === '' || type === GENERIC_SDK_TYPE) return GENERIC_SDK_TYPE_LABEL
  const found = (Array.isArray(profiles) ? profiles : []).find((item) => typeof item?.id === 'string' && item.id === type)
  return trimmedText(found?.name) || type
}

// 目标环境的可读字段:类型友好名 + 承载参数摘要(发行版/SSH 主机/镜像/容器引擎别名)
function targetFactsOf(target, dockerServers, windowsHost) {
  const servers = Array.isArray(dockerServers) ? dockerServers : []
  const type = trimmedText(target?.type)
  const server = target?.serverId
    ? servers.find((item) => typeof item?.serverId === 'string' && item.serverId === target.serverId)
    : undefined
  const serverLabel = server !== undefined
    ? dockerServerLabelOf(server)
    : TARGET_DOCKER_SERVER_LABEL[trimmedText(target?.serverId)] ?? ''
  const details = (TARGET_DETAIL_FIELDS[type] ?? [])
    .map(field => {
      if (field === 'serverId') return serverLabel
      if (field === 'sshHost' && server?.username) return `${server.username}@${server.sshHost}:${server.port}`
      return trimmedText(target?.[field])
    })
    .filter((text) => text !== '')
  const kind = windowsHost && type === 'docker-local' ? '运行容器 · Docker Desktop' : TARGET_TYPE_LABELS[type] ?? ''
  return { kind, details }
}

// 单个目标的环境显示:名称 + 类型与区分参数;缺名称时退到类型/参数,不暴露内部 ID
function targetDetails(target, dockerServers, windowsHost) {
  const { kind, details } = targetFactsOf(target, dockerServers, windowsHost)
  const summary = [kind, ...details].filter(Boolean).join(' · ')
  const raw = trimmedText(target?.name)
  const name = raw === `${target?.type}-${target?.targetId?.slice(0, 6)}` || raw === target?.targetId ? '' : raw
  return name ? { name, detail: summary } : { name: summary, detail: '' }
}

function targetLabelOf(target, dockerServers, windowsHost) {
  const { name, detail } = targetDetails(target, dockerServers, windowsHost)
  return detail ? `${name} · ${detail}` : name
}

// SDK 所属运行环境的展示:null/空串为本机;环境存在给可读名称与参数;已删除明确提示并保留原 ID 供重新选择
export function sdkEnvironmentLabelOf(targetId, targets = [], dockerServers = [], windowsHost = false) {
  const id = trimmedText(typeof targetId === 'number' ? String(targetId) : targetId)
  if (id === '') return { label: LOCAL_ENV_LABEL, state: 'local' }
  const target = (Array.isArray(targets) ? targets : []).find((item) => item?.targetId === id)
  if (target === undefined) return { label: `${MISSING_ENV_LABEL}（原 ID：${id}）`, state: 'missing', id }
  return { label: targetLabelOf(target, dockerServers, windowsHost), state: 'target', id }
}

// 环境下拉的选项:{ value 恒为目标 ID/null 语义,label 只面向用户展示 }。
// 同名目标由类型与参数摘要区分;已删除的原值仍留在候选里但标明缺失,不静默切回本机
export function sdkEnvironmentOptions({ targets = [], dockerServers = [], targetId = '', windowsHost = false } = {}) {
  const list = Array.isArray(targets) ? targets : []
  const current = trimmedText(targetId)
  const known = list.some((item) => item?.targetId === current)
  const options = [{ value: '', label: LOCAL_ENV_LABEL }]
  for (const target of list) {
    if (typeof target?.targetId !== 'string' || target.targetId === '') continue
    const label = sdkEnvironmentLabelOf(target.targetId, list, dockerServers, windowsHost)
    options.push({ value: target.targetId, label: label.label })
  }
  if (current !== '' && known === false) {
    const missing = sdkEnvironmentLabelOf(current, list)
    options.push({ value: current, label: missing.label })
  }
  return options
}

// SDK 列表行「环境 · 类型 · bin」的展示名
export function sdkRowLabelOf({ envLabel = '', typeLabel = '', bin = '' } = {}) {
  return [envLabel, typeLabel, bin].filter((part) => part !== '').join(' · ')
}

// 新建目标的初始草稿:每种目标都留齐字段,切换类型时不清空已填内容
const EMPTY_DRAFT = Object.freeze({ type: DOCKER_TARGET_TYPE, name: '', serverId: '', image: '', distro: '', sshHost: '' })

function remoteServerIdOf(base, servers) {
  return servers.find(server => server.transport === 'ssh' && (base.serverId
    ? server.serverId === base.serverId
    : !server.auth && server.sshHost === base.sshHost))?.serverId ?? ''
}

// 原始目标只作并发校验基准，不把未展示的高级选项复制到新参数中。
function editTargetDraft(base, servers) {
  const draft = { ...EMPTY_DRAFT, base, name: base.name ?? '', distro: base.distro ?? '', image: base.image ?? '' }
  if (base.type === 'wsl-bare') return { ...draft, type: base.type }
  if (base.type === 'docker-remote') return { ...draft, serverId: remoteServerIdOf(base, servers) }
  const engine = WINDOWS_ENGINES.find(item => item.type === base.type)
  return { ...draft, serverId: engine?.serverId ?? base.serverId ?? '' }
}

// 必填缺失的提示:字段标签 + 动作出口
const requiredMissingText = (label) => `请先填写${label},或切换到不需要它的目标类型`

// WSL 引擎以独立类型提交；本机 Docker 和 SSH 仍提交连接标识。
const targetTypeOf = draft => draft.type === DOCKER_TARGET_TYPE && ['wslc', 'docker-wsl'].includes(draft.serverId)
  ? draft.serverId : draft.type

export function targetPayloadOf(draft) {
  const type = targetTypeOf(draft)
  if (type === DOCKER_TARGET_TYPE) return dockerTargetPayloadOf(draft)
  const target = { type }
  if (typeof draft.name === 'string' && draft.name.trim() !== '') target.name = draft.name.trim()
  for (const key of TARGET_FIELDS[type] ?? []) {
    const value = draft[key]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text !== '') target[key] = text
  }
  return target
}

// 建目标前的就地校验:必填缺失给「缺哪个字段」的一句,不落占位目标。
export function targetValidationOf(draft) {
  for (const key of TARGET_REQUIRED[targetTypeOf(draft)] ?? []) {
    const value = draft[key]
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, field: key, text: requiredMissingText(TARGET_FIELD_LABELS[key] ?? key) }
    }
    if (key === 'image' && !validImageInput(value)) {
      return { ok: false, field: key, text: '镜像名称不能以短横线开头，也不能包含空白或控制字符' }
    }
  }
  return { ok: true }
}

export function targetDuplicateOf(targets, draft) {
  const targetId = draft.targetId
  if (typeof targetId !== 'string' || targetId.trim() === '') return null
  return targets.find(item => item.targetId === targetId) ?? null
}

// 选择框的可选值:服务端给的候选 + 当前草稿值;当前值总在里面,手改过的值不会被选择框吞掉
export function selectionOptions(candidates, current) {
  const list = []
  for (const value of [...candidates, current]) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text !== '' && list.includes(text) === false) list.push(text)
  }
  return list
}

// 编辑某个 SDK 条目时,把条目原值带进 SDK 表单
export function sdkDraftOf(item) {
  return {
    id: item.id ?? '',
    type: item.type ?? 'generic',
    label: item.label ?? item.id ?? '',
    bin: item.bin ?? '',
    targetId: typeof item.targetId === 'string' && item.targetId.trim() !== '' ? item.targetId.trim() : '',
  }
}

// 基准只包含持久化字段；打开编辑器后重读列表不能替换草稿基准。
function sdkBaseOf(item) {
  return {
    sdkId: item.id, type: item.type, name: item.label, binDir: item.bin, targetId: item.targetId ?? null,
    env: item.env ?? {}, isDefault: item.isDefault === true, source: item.source ?? 'manual',
  }
}

export function sdkTypeOptions(sdks, current, profiles = []) {
  return selectionOptions([...profiles.map(item => item.id), ...sdks.map((item) => item.type).filter((type) => typeof type === 'string'), GENERIC_SDK_TYPE], current)
}

// 服务端动作失败的就地文案:内部标识不直接给用户,按码译成「是什么坏了 + 下一步做什么」。
// 键分两级:reason 级指明具体哪条记录出问题,先于笼统的 code 级命中。
// 保存类动作失败文案带重试出口;删除类失败带重新加载出口
const ACTION_FAILURE_TEXT = Object.freeze({
  'reason/sdk-conflict': '此 SDK 已变更或已删除，未保存。请核对列表后重新编辑',
  'reason/sdk-not-found': '此 SDK 已不存在，请重新加载列表',
  'reason/sdk-id-invalid': 'SDK 标识不合法，请重新加载列表后重试',
  'reason/sdk-bin-missing': '请先填写 SDK 的 bin 目录',
  'reason/sdk-bin-invalid': 'SDK 的 bin 目录不合法，请填写有效路径后重试',
  'reason/target-not-found': '所选运行环境不存在，请重新加载列表后重试',
  'reason/target-conflict': '目标已删除或已变更，请重新加载后再编辑',
  'reason/target-duplicate': '已存在相同的目标，请修改运行环境参数',
  'reason/target-options-incompatible': '原目标有卷挂载或端口映射，请保留原引擎和连接，或新建目标',
  'reason/platform-unsupported': '当前主机不支持所选运行环境，请重新选择后重试',
  'reason/target-required': '运行目标参数不完整，请补齐后重试',
  'reason/workspace-busy': '工作区正在写入，请稍后重试',
  'reason/callback-failed': '设置操作未完成，请稍后重试',
  'reason/settings-unreadable': '全局设置无法读取，请检查设置文件后重试',
  'reason/settings-corrupted': '全局设置文件损坏，请修复设置文件后重试',
  'code/settings/invalid': '参数不合法',
  'code/settings/invalid-argument': '参数不合法',
  'code/config/invalid': '参数不合法',
  'code/store/corrupted': '全局设置文件损坏,请修复设置文件后重试',
  'code/config/not-found': '这条目标已经不存在,点「重新加载」刷新列表',
  'reason/server-not-found': '所选 Docker 服务器不存在，请重新选择',
  'reason/server-in-use': 'Docker 服务器仍被目标引用，暂不能删除',
})

const actionFailureText = (reply) =>
  ACTION_FAILURE_TEXT[`reason/${reply?.reason}`]
  ?? ACTION_FAILURE_TEXT[`code/${reply?.code}`]
  ?? '保存失败,请重试'

const settingsFailureText = (reply) => actionFailureText(reply)
export { settingsFailureText }

function storedSettingsError(reply, h) {
  if (reply?.code !== 'store/corrupted' || reply.store !== 'settings') return null
  return h('div', { key: 'settings-error', className: 'rd-warn', role: 'alert', 'data-settings': 'corrupted-path' }, [
    h('div', { key: 'reason' }, SETTINGS_CORRUPTED_TEXT),
    h('div', { key: 'path' }, reply.path ?? ''),
  ])
}

function storedSettingsActions(path, { h, openInHost, copyText, busy, retry, copyStatus, setCopyStatus }) {
  const hasPath = typeof path === 'string' && path !== ''
  return h('div', { className: 'rd-read-failure__actions' }, [
    h('button', { key: 'retry', type: 'button', className: 'rd-button', disabled: busy, 'data-settings': 'settings-reload', onClick: retry }, '重新加载'),
    hasPath && typeof openInHost === 'function' && h('button', {
      key: 'settings-open-dir', type: 'button', className: 'rd-button', 'data-settings': 'settings-open-dir',
      onClick: () => {
        const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
        if (cut > 0) openInHost?.(path.slice(0, cut))
      },
    }, '打开所在目录'),
    hasPath && h('button', {
      key: 'settings-copy-path', type: 'button', className: 'rd-button', 'data-settings': 'settings-copy-path',
      onClick: async () => {
        const ok = await copyText(path)
        setCopyStatus({ path, ok })
      },
    }, '复制路径'),
    hasPath && copyStatus?.path === path && h('span', { key: 'copy-result', role: copyStatus.ok ? 'status' : 'alert' },
      copyStatus.ok ? '已复制设置文件路径' : '复制失败，请允许访问剪贴板后重试'),
  ])
}

// 设置区组件。参数:
//   h          createElement
//   hooks      宿主的 React hooks(useState/useEffect/useCallback/useRef)
//   request    (path, init) => Promise<数据面响应>
//   types      可选的目标类型清单,缺省用 TARGET_FIELDS 的键
export function createSettingsSection({ h, hooks, request, toolIcon, types = TARGET_TYPES, openInHost, copyText }) {
  const { useState, useEffect, useCallback, useRef } = hooks
  const supportedTypes = [...new Set([...types, ...TARGET_TYPES])].filter(type => !isContainerType(type) || type === DOCKER_TARGET_TYPE)
  const ProfilesSection = createSdkProfiles({ h, hooks, request, toolIcon })
  const DockerServers = createDockerServers({ h, hooks, request, toolIcon })

  // 组件按引擎与发行版重建，切换时清除结果并中止在途测试。
  function EngineTest({ engine, distro }) {
    const [result, setResult] = useState(null)
    const pending = useRef(null)
    useEffect(() => () => pending.current?.abort(), [])
    const test = async () => {
      const query = new URLSearchParams({ localOnly: 'true', engine: engine.type })
      if (engine.type === 'docker-wsl') query.set('distro', distro)
      const controller = new AbortController()
      pending.current = controller
      setResult({ pending: true })
      try {
        const reply = await request(`/environments?${query}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        const check = reply?.ok === true ? reply.engine : null
        setResult(check?.available
          ? { ok: true, text: ['连接成功', check.version].filter(Boolean).join(' · ') }
          : { text: check?.reason || '连接失败，请重试' })
      } catch {
        if (!controller.signal.aborted) setResult({ text: '连接测试失败，请重试' })
      }
    }
    return h('div', { className: 'rd-field-row' },
      h('button', { type: 'button', className: 'rd-button', 'data-settings': 'target-engine-test',
        disabled: result?.pending || (engine.type === 'docker-wsl' && !distro), onClick: test }, result?.pending ? '测试中…' : '测试连接'),
      result && !result.pending ? h('span', { className: 'rd-settings-hint', role: result.ok ? 'status' : 'alert' }, result.text) : null)
  }

  return function SettingsSection() {
    const [activeTab, setActiveTab] = useState('sdks')
    // 执行目标页的三个环境分组:二级 tab 一次只看一组,新建表单跟着当前组
    const [environmentTab, setEnvironmentTab] = useState('remote')
    const [targets, setTargets] = useState([])
    const [sdks, setSdks] = useState([])
    const [sdkTest, setSdkTest] = useState(null)
    // 本机 SDK 探测结果:按类型缓存,切换类型后自动重新探测
    const [sdkDetect, setSdkDetect] = useState(null)
    const [sdkProfiles, setSdkProfiles] = useState(null)
    const [environments, setEnvironments] = useState(null)
    const [windowsHost, setWindowsHost] = useState(false)
    const targetTypeOptions = supportedTypes.filter(type => windowsHost || type !== 'wsl-bare')
    // 日志内存上限:容量、服务端给的区间与默认值、输入框里的文本
    const [logMemory, setLogMemory] = useState(null)
    const [logMemoryText, setLogMemoryText] = useState('')
    const [logMemoryStatus, setLogMemoryStatus] = useState(null)
    // 全局设置损坏:目标、SDK、容量三块一起置灰,悬停写原因
    const [corrupted, setCorrupted] = useState(null)
    const [corruptedPath, setCorruptedPath] = useState(null)
    const [copyStatus, setCopyStatus] = useState(null)
    const [error, setError] = useState(null)
    const [loadFailed, setLoadFailed] = useState(false)
    const [busy, setBusy] = useState(false)
    const [targetDraft, setTargetDraft] = useState(EMPTY_DRAFT)
    const localEngine = windowsHost && targetDraft.type === DOCKER_TARGET_TYPE
      ? WINDOWS_ENGINES.find(item => item.serverId === targetDraft.serverId) : null
    const wslDocker = localEngine?.type === 'docker-wsl'
    const needsDistro = windowsHost && (targetDraft.type === 'wsl-bare' || wslDocker)
    const [targetEditorOpen, setTargetEditorOpen] = useState(false)
    const [pendingTargetDelete, setPendingTargetDelete] = useState(null)
    const [targetFocusTick, setTargetFocusTick] = useState(0)
    const [highlightedTargetId, setHighlightedTargetId] = useState(null)
    // SDK 草稿的所属运行环境:空串即本机,落盘为 null
    const [sdkDraft, setSdkDraft] = useState({ base: null, id: '', type: 'generic', label: '', bin: '', targetId: '' })
    const [sdkEditorOpen, setSdkEditorOpen] = useState(false)
    const [sdkFocusTick, setSdkFocusTick] = useState(0)
    const sdkEditorRef = useRef(null)
    const sdkOpenerRef = useRef(null)
    const targetEditorRef = useRef(null)
    const targetOpenerRef = useRef(null)
    const targetRead = useRef(0)
    const settingsRead = useRef(0)
    // 手填目录只在同一草稿、同一环境的同一类型中复用。
    const manualBins = useRef(new Map())
    // 每个表单自己的就地错误行:目标表单与 SDK 表单分开,失败信息不再挤进全局一条
    const [targetFormError, setTargetFormError] = useState(null)
    const [sdkFormError, setSdkFormError] = useState(null)
    const [dockerServers, setDockerServers] = useState([])
    const serverRead = useRef(0)
    const [dockerServersLoaded, setDockerServersLoaded] = useState(false)
    const [dockerServersBusy, setDockerServersBusy] = useState(false)
    const [dockerServersError, setDockerServersError] = useState(null)
    const [dockerManagerOpen, setDockerManagerOpen] = useState(false)
    const dockerManagerRef = useRef(null)
    const dockerManagerOpenerRef = useRef(null)
    // 等待用户二次确认的 SDK 删除:记录引用列表,确认后带 force 再删
    const [pendingSdkDelete, setPendingSdkDelete] = useState(null)
    // 就地错误在用户改草稿后不再成立:任何字段一改就清,残缺提示会误导
    useEffect(() => {
      setTargetFormError(null)
      setHighlightedTargetId(null)
      setPendingTargetDelete(null)
    }, [targetDraft])
    useEffect(() => {
      setSdkFormError(null)
    }, [sdkDraft])
    useEffect(() => {
      if (sdkEditorOpen) {
        const editor = sdkEditorRef.current
        if (editor === null) return
        const first = editor.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
        const title = editor.querySelector('.rd-settings-editor__title')
        ;(first ?? title ?? editor).focus()
        return
      }
      const opener = sdkOpenerRef.current
      sdkOpenerRef.current = null
      if (opener?.isConnected) opener.focus()
    }, [sdkEditorOpen, sdkFocusTick])
    useEffect(() => {
      if (targetEditorOpen) {
        const editor = targetEditorRef.current
        if (editor === null) return
        const first = editor.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])')
        const title = editor.querySelector('.rd-settings-editor__title')
        ;(first ?? title ?? editor).focus()
        return
      }
      const opener = targetOpenerRef.current
      targetOpenerRef.current = null
      if (opener?.isConnected) opener.focus()
    }, [targetEditorOpen, targetFocusTick])
    useEffect(() => {
      if (dockerManagerOpen) {
        dockerManagerRef.current?.querySelector('.rd-settings-title')?.focus()
        return
      }
      const opener = dockerManagerOpenerRef.current
      dockerManagerOpenerRef.current = null
      if (opener?.isConnected) opener.focus()
    }, [dockerManagerOpen])

    // 这里只发现本机目录；执行版本命令只允许由列表里的「检测版本」发起。
    useEffect(() => {
      const type = sdkDraft.type
      if (sdkDraft.targetId || !type || type === GENERIC_SDK_TYPE) {
        setSdkDetect(null)
        return
      }
      let alive = true
      setSdkDetect({ type, pending: true, items: [] })
      request('/sdks/detect', { method: 'POST', body: JSON.stringify({ type }) })
        .then((reply) => {
          if (!alive) return
          const items = reply?.ok && Array.isArray(reply.items) ? reply.items : []
          setSdkDetect({ type, pending: false, items })
          if (!items.length || manualBins.current.has(type)) return
          setSdkDraft(previous => !previous.targetId && previous.type === type && !previous.bin
            ? { ...previous, bin: items[0].binDir } : previous)
        })
        .catch(() => { if (alive) setSdkDetect({ type, pending: false, items: [] }) })
      return () => { alive = false }
    }, [sdkDraft.type, sdkDraft.targetId, sdkFocusTick, request])

    const takeServers = useCallback(reply => {
      const list = dockerServersOf(reply)
      setDockerServers(list)
      setTargetDraft(previous => {
        if (previous.type !== DOCKER_TARGET_TYPE || previous.serverId) return previous
        if (previous.base?.type === 'docker-remote') return { ...previous, serverId: remoteServerIdOf(previous.base, list) }
        return !previous.base && list.some(item => item.serverId === 'local') ? { ...previous, serverId: 'local' } : previous
      })
      setDockerServersLoaded(true)
      setDockerServersError(null)
    }, [])

    const loadDockerServers = useCallback(async () => {
      const ticket = ++serverRead.current
      setDockerServersBusy(true)
      try {
        const reply = await request('/docker-servers')
        if (ticket !== serverRead.current) return
        if (reply?.ok !== true) {
          setDockerServersError(dockerServerFailureText(reply))
          setDockerServersLoaded(true)
          return
        }
        takeServers(reply)
      } catch (caught) {
        if (ticket !== serverRead.current) return
        setDockerServersError(String(caught?.message ?? caught))
        setDockerServersLoaded(true)
      } finally {
        if (ticket === serverRead.current) setDockerServersBusy(false)
      }
    }, [request, takeServers])

    // 远程服务器组就是连接管理,进入设置即需要连接列表
    useEffect(() => {
      if (!dockerServersLoaded && !dockerServersBusy) void loadDockerServers()
    }, [dockerServersLoaded, dockerServersBusy, loadDockerServers])

    // 读失败与写失败分开处理，只有读取失败才提供重试。
    const takeSettings = (settingsData) => {
      setLoadFailed(settingsData?.ok !== true)
      if (settingsData?.ok === true) {
        const next = settingsData.settings ?? {}
        setLogMemory({ [LOG_MEMORY_KEY]: next[LOG_MEMORY_KEY], min: next.min ?? null, max: next.max ?? null, default: next.default ?? null })
        setLogMemoryText(String(next[LOG_MEMORY_KEY] ?? ''))
        setCorrupted(null)
        setCorruptedPath(null)
        return true
      }
      if (settingsData?.code === 'store/corrupted') {
        // 初次读取的连接目录可能最后返回，不能覆盖修复后的设置快照。
        ++serverRead.current
        ++targetRead.current
        setDockerServersBusy(false)
        setDockerServersLoaded(true)
        setDockerServers([])
        setTargets([])
        setSdks([])
        setSdkProfiles(null)
        setError(null)
        setCorrupted(storedSettingsError(settingsData, h))
        setCorruptedPath(settingsData.path ?? null)
        return false
      }
      setError(`读取全局设置失败: ${settingsData?.code ?? 'internal'}`)
      return false
    }

    const takeTargets = data => {
      const windows = data.hostPlatform === 'win32'
      setWindowsHost(windows)
      setTargets(windowsFilter(data, windows))
    }

    // 首载和连接变更均以同一次目标响应为准，不能用旧页签的平台状态过滤新列表。
    const readTargets = useCallback(async () => {
      const ticket = ++targetRead.current
      const data = await request('/targets')
      if (ticket === targetRead.current && Array.isArray(data?.targets)) takeTargets(data)
    }, [request])

    const reload = useCallback(async (message = null) => {
      const ticket = ++settingsRead.current
      try {
        const [, sdkData, settingsData] = await Promise.all([
          readTargets(),
          request('/sdks'),
          request('/settings'),
        ])
        if (ticket !== settingsRead.current) return
        const validSettings = takeSettings(settingsData)
        if (settingsData?.code === 'store/corrupted') return
        if (!sdkData?.ok || !Array.isArray(sdkData.items)) throw new Error('读取 SDK 列表失败，请重新加载')
        setSdks(sdkData.items)
        setSdkTest(null)
        if (validSettings) setError(message)
      } catch (caught) {
        if (ticket !== settingsRead.current) return
        setLoadFailed(true)
        setError(String(caught?.message ?? caught))
      }
    }, [readTargets])

    useEffect(() => {
      void reload()
    }, [reload])

    useEffect(() => {
      if (!needsDistro) { setEnvironments(null); return }
      if (environments) return
      let current = true
      request('/environments?localOnly=true&section=wsl').then(
        data => { if (current) setEnvironments(data) },
        () => { if (current) setEnvironments({ ok: false }) },
      )
      return () => { current = false }
    }, [needsDistro, environments])

    // 修复后只重读全局设置，模板随目录一并恢复，不触发各区块的独立请求。
    const reloadSettings = useCallback(async () => {
      try {
        const data = await request('/settings?recover=1')
        if (data?.ok === true && ![data.targets, data.items, data.servers, data.sdkProfiles].every(Array.isArray)) {
          setError('全局设置返回不完整，请重新加载')
          return
        }
        if (!takeSettings(data)) return
        ++targetRead.current
        takeTargets(data)
        setSdks(data.items)
        takeServers(data)
        setSdkTest(null)
        setSdkProfiles(data.sdkProfiles)
        setError(null)
      } catch (caught) {
        setError(String(caught?.message ?? caught))
      }
    }, [request, takeServers])

    // 所有写动作共用的外壳:置忙、失败落错误、结束清忙
    const submit = useCallback(async (run) => {
      setBusy(true)
      try {
        await run()
      } catch (caught) {
        setError(String(caught?.message ?? caught))
      } finally {
        setBusy(false)
      }
    }, [])

    const removeTarget = () => submit(async () => {
      const base = targetDraft.base
      if (!base || pendingTargetDelete !== base || corrupted !== null) return
      const opener = targetOpenerRef.current
      setPendingTargetDelete(null)
      const reply = await request(`/targets?targetId=${encodeURIComponent(base.targetId)}`, { method: 'DELETE', body: JSON.stringify({ base }) })
      if (reply?.ok) setTargets(rows => rows.filter(item => item.targetId !== base.targetId))
      if (opener === targetOpenerRef.current && (reply?.ok || reply?.reason === 'target-conflict')) closeTargetEditor()
      await reload()
      if (!reply?.ok) setError(reply?.reason === 'target-conflict' ? '目标已变更，未删除。请核对刷新后的列表。' : '删除运行环境失败，请重试')
    })

    const saveTarget = async () => {
      const valid = targetValidationOf(targetDraft)
      if (corrupted !== null) return
      if (valid.ok !== true) {
        setTargetFormError(valid.text)
        return
      }
      const duplicate = targetDuplicateOf(targets, targetDraft)
      if (duplicate !== null) {
        setHighlightedTargetId(duplicate.targetId)
        setTargetFormError('已存在相同的目标')
        return
      }
      const usesServer = targetDraft.type === DOCKER_TARGET_TYPE && !localEngine
      if (usesServer && dockerServersLoaded === false) {
        if (dockerServersBusy === false) void loadDockerServers()
        setTargetFormError('正在读取连接列表，请稍后重试')
        return
      }
      if (usesServer && !dockerServers.some(item => item.serverId === targetDraft.serverId)) {
        setTargetFormError(requiredMissingText(TARGET_FIELD_LABELS.serverId))
        return
      }
      const candidate = targetPayloadOf(targetDraft)
      const opener = targetOpenerRef.current
      return submit(async () => {
        const saved = await request('/targets', { method: 'POST', body: JSON.stringify({ target: candidate, base: targetDraft.base }) })
        if (saved?.ok !== true) {
          if (opener === targetOpenerRef.current) setTargetFormError(actionFailureText(saved))
          return
        }
        const savedId = saved.targetIds?.[0]
        const existing = !targetDraft.base && targets.find(item => item.targetId === savedId)
        if (existing) {
          if (opener !== targetOpenerRef.current) return
          setHighlightedTargetId(existing.targetId)
          setTargetFormError(`已存在相同的目标：${existing.name || existing.targetId}`)
          return
        }
        const updated = saved.targets?.find(item => item.targetId === savedId)
        if (updated) {
          // 写入回执不含派生的 SSH 环境，先只合并这一行，重读失败也不丢已保存的结果。
          setTargets(rows => rows.some(item => item.targetId === savedId)
            ? rows.map(item => item.targetId === savedId ? updated : item) : [...rows, updated])
          if (opener === targetOpenerRef.current) {
            // 内联管理器可能在保存期间改选连接：保留新选择，同时更新下一次编辑的基准。
            const draft = editTargetDraft(updated, dockerServers)
            setTargetDraft(previous => previous.serverId === targetDraft.serverId ? draft : { ...draft, serverId: previous.serverId })
          }
        }
        await reload()
      })
    }

    useEffect(() => {
      if (highlightedTargetId === null) return
      const row = globalThis.document?.querySelector?.('.rd-settings [data-target-id][aria-current="true"]')
      if (row === null || row === undefined) return
      row.scrollIntoView?.({ block: 'nearest' })
    }, [highlightedTargetId, targets])

    const testSdk = item => submit(async () => {
      setSdkTest({ item, text: '正在检测版本…' })
      try {
        const reply = await request('/sdks/test', { method: 'POST', body: JSON.stringify({ sdkId: item.id }) })
        const text = reply?.ok ? reply.version : ({
          'sdk-unavailable': '未检测到版本，请检查工具、bin 目录和模板',
          'target-deleted': '运行环境已删除，请重新选择',
          'probe-timeout': '检测超时，请检查运行环境',
          'credentials-unavailable': 'SSH 凭据不可用，请重新保存密码',
          'ssh-auth-failed': 'SSH 认证失败，请检查登录设置',
          'host-key-changed': '主机指纹已改变，请核实服务器身份',
        }[reply?.reason] ?? '无法检测版本，请检查运行环境和连接')
        setSdkTest({ item, text, failed: !reply?.ok })
      } catch {
        setSdkTest({ item, text: '版本检测请求失败，请重试', failed: true })
      }
    })

    const saveSdk = useCallback(() => submit(async () => {
      if (corrupted !== null) return
      if (sdkDraft.bin.trim() === '') {
        setSdkFormError('请先填写 bin 目录')
        return
      }
      const targetId = sdkDraft.targetId.trim()
      if (targetId !== '' && targets.some((item) => item.targetId === targetId) === false) {
        setSdkFormError('所选运行环境不存在，请重新选择')
        return
      }
      const id = sdkDraft.id.trim() || `sdk-${globalThis.crypto?.randomUUID?.() ?? globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-')}`
      const label = sdkDraft.label.trim() || sdkDraft.id.trim() || sdkTypeLabelOf(sdkDraft.type, sdkProfiles)
      const { base } = sdkDraft
      const sdk = {
        ...base,
        sdkId: id,
        type: sdkDraft.type.trim() === '' ? 'generic' : sdkDraft.type.trim(),
        name: label,
        binDir: sdkDraft.bin.trim(),
        targetId: targetId === '' ? null : targetId,
      }
      const saved = await request('/sdks', { method: 'POST', body: JSON.stringify({ sdk, base }) })
      if (saved?.ok !== true) {
        setSdkFormError(actionFailureText(saved))
        if (saved?.reason === 'sdk-conflict') await reload()
        return
      }
      setSdkFormError(null)
      // 环境选择保留:连续录入同一环境的下一条
      setSdkDraft({ ...sdkDraft, base: null, id: '', label: '', bin: '' })
      manualBins.current.clear()
      await reload()
    }), [submit, request, sdkDraft, sdkProfiles, targets, reload, corrupted])

    // 宿主只能列出已知引用；空列表也不能代替用户确认。
    const removeSdk = useCallback((item) => submit(async () => {
      if (corrupted !== null) return
      const first = await request(`/sdks?sdkId=${encodeURIComponent(item.id)}`, { method: 'DELETE' })
      if (first?.ok === false && first.reason === 'sdk-in-use') {
        setPendingSdkDelete({ item, references: first.references ?? [] })
        return
      }
      setError(actionFailureText(first))
    }), [submit, request, corrupted])

    const forceRemoveSdk = useCallback(() => {
      if (pendingSdkDelete === null || corrupted !== null || !sdks.includes(pendingSdkDelete.item)) return
      const sdkId = pendingSdkDelete.item.id
      return submit(async () => {
        const result = await request(`/sdks?sdkId=${encodeURIComponent(sdkId)}&force=true`, { method: 'DELETE' })
        if (result?.ok !== true) { setPendingSdkDelete({ ...pendingSdkDelete, error: actionFailureText(result) }); return }
        setSdks(rows => rows.filter(row => row.id !== sdkId))
        setPendingSdkDelete(null)
        setSdkFormError(null)
        if (sdkDraft.id === sdkId) {
          sdkOpenerRef.current = null
          setSdkEditorOpen(false)
        }
        await reload()
      })
    }, [pendingSdkDelete, submit, request, reload, sdkDraft.id, sdks, corrupted])

    // 容量保存:先按服务端给的区间本地校验,过了才打 POST /settings,载荷只有这一个键
    const saveLogMemory = useCallback(() => submit(async () => {
      if (corrupted !== null) return
      const parsed = logMemoryParse(logMemoryText, logMemory)
      if (parsed.ok !== true) {
        setLogMemoryStatus({ ok: false, text: parsed.text })
        return
      }
      const saved = await request('/settings', { method: 'POST', body: JSON.stringify({ [LOG_MEMORY_KEY]: parsed.value }) })
      if (saved?.ok !== true) {
        setLogMemoryStatus({ ok: false, text: logMemoryFailureText(saved) })
        return
      }
      const next = saved.settings ?? {}
      setLogMemory({ [LOG_MEMORY_KEY]: next[LOG_MEMORY_KEY], min: next.min ?? null, max: next.max ?? null, default: next.default ?? null })
      setLogMemoryText(String(next[LOG_MEMORY_KEY] ?? ''))
      setLogMemoryStatus({ ok: true, text: `已保存，之后每一次日志读取按 ${next[LOG_MEMORY_KEY]} MiB 计算保留窗口` })
    }), [submit, request, corrupted, logMemory, logMemoryText])

    const makeDefaultSdk = useCallback((item) => submit(async () => {
      if (corrupted !== null) return
      const base = sdkBaseOf(item)
      const sdk = { ...base, isDefault: true }
      const saved = await request('/sdks', { method: 'POST', body: JSON.stringify({ sdk, base }) })
      await reload(saved?.ok ? null : actionFailureText(saved))
    }), [submit, request, reload, corrupted])

    // 仅 WSL 直连沿用默认项；WSL Docker 必须明确指定引擎所在的发行版。
    useEffect(() => {
      const distros = environments?.wsl?.distros ?? []
      if (targetDraft.base || targetDraft.type !== 'wsl-bare' || distros.length === 0 || targetDraft.distro.trim() !== '') return
      const first = distros.find((item) => typeof item === 'string' && item.trim() !== '')
      if (first !== undefined) setTargetDraft((previous) => (previous.distro.trim() === '' ? { ...previous, distro: first } : previous))
    }, [environments, targetDraft.type, targetDraft.distro, targetDraft.base])

    // 字段:key 由调用方给,同一张表单里按字段名区分
    const textField = (value, onChange, label, key, options = {}) => h('label', { key, className: 'rd-field', title: options.title ?? '' }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('input', {
        key: 'input',
        className: 'rd-input',
        value,
        placeholder: options.placeholder ?? '',
        disabled: options.disabled ?? false,
        list: options.list ?? undefined,
        'data-role': options.role ?? undefined,
        'data-settings': options.dataSettings ?? undefined,
        onChange: (event) => onChange(event.target.value),
      }),
    ])

    // 下拉字段:候选来自真实接口,当前草稿值永远保留在选项里,手改过的值不会被吞掉。
    // 选项统一成 { value, label }:标签与值解耦,展示用友好名称,提交仍用真实值
    const selectField = ({ value, onChange, label, key, options, placeholder, dataSettings, title = '', optionName, optionEntries, required, disabled }) => h('label', { key, className: 'rd-field', title }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('select', {
        key: 'select',
        className: 'rd-input',
        value,
        required,
        disabled,
        'data-settings': dataSettings ?? undefined,
        onChange: (event) => onChange(event.target.value),
      }, [
        optionEntries || key === 'sdk-type' ? null : h('option', { key: '__empty', value: '' }, placeholder ?? '请选择'),
        ...(optionEntries ?? options.map((option) => ({ value: option, label: (typeof optionName === 'function' ? trimmedText(optionName(option)) : '') || option }))).map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      ]),
    ])
    // 单实例日志内存上限的区间取自服务端。
    const logMemoryRange = logMemory === null || logMemory.min === null || logMemory.max === null
      ? null
      : `取值 ${logMemory.min} 到 ${logMemory.max} MiB${logMemory.default === null ? '' : `，默认 ${logMemory.default} MiB`}`
    const logMemoryBlock = h('div', { key: 'log-memory', className: 'rd-settings-block rd-settings-card', 'data-settings': 'log-memory' }, [
      h('div', { key: 'description', className: 'rd-settings-column' },
        h('div', { className: 'rd-settings-title' }, LOG_MEMORY_TITLE),
        h('div', { className: 'rd-settings-hint' }, `每个实例在内存里保留多少日志供向上翻页与深度搜索；保存后对之后每一次日志读取生效，不改动落盘的日志文件。${logMemoryRange ?? ''}`)),
      h('div', { key: 'controls', className: 'rd-settings-column' },
      corrupted === null ? null : h('div', { key: 'corrupted', className: 'rd-warn', 'aria-disabled': 'true', 'data-settings': 'corrupted', title: SETTINGS_CORRUPTED_TEXT }, SETTINGS_CORRUPTED_TEXT),
      h('div', { key: 'row', className: 'rd-field-row' }, [
        h('label', { key: 'field', className: 'rd-field', title: corrupted === null ? '' : SETTINGS_CORRUPTED_TEXT }, [
          h('span', { key: 'label', className: 'rd-field-label' }, '容量(MiB)'),
          h('input', {
            key: 'input',
            className: 'rd-input',
            type: 'number',
            min: logMemory?.min ?? undefined,
            max: logMemory?.max ?? undefined,
            value: logMemoryText,
            disabled: busy === true || corrupted !== null || logMemory === null,
            inputMode: 'numeric',
            'data-settings': 'log-memory-input',
            onChange: (event) => {
              setLogMemoryText(event.target.value)
              setLogMemoryStatus(null)
            },
          }),
        ]),
        h('button', {
          key: 'save',
          type: 'button',
          className: 'rd-button rd-button-primary',
          disabled: busy === true || corrupted !== null || logMemory === null,
          title: corrupted === null ? '' : SETTINGS_CORRUPTED_TEXT,
          'data-settings': 'log-memory-save',
          onClick: () => void saveLogMemory(),
        }, toolIcon('save'), '保存容量'),
      ]),
      logMemoryStatus === null ? null : h('div', {
        key: 'status',
        className: logMemoryStatus.ok === true ? 'rd-settings-hint' : 'rd-warn',
        'data-settings': logMemoryStatus.ok === true ? 'log-memory-saved' : 'log-memory-error',
      }, logMemoryStatus.text),
      ),
    ])

    const targetRow = item => {
      const expanded = targetEditorOpen && targetDraft.base?.targetId === item.targetId
      return h('li', { key: item.targetId }, environmentRow(h, {
        ...targetDetails(item, dockerServers, windowsHost), icon: toolIcon(item.type === 'wsl-bare' ? 'console' : 'sdks'),
        'data-target-id': item.targetId, disabled: busy || corrupted !== null,
        expanded, current: expanded || highlightedTargetId === item.targetId, editorId: 'rd-target-editor',
        onClick: event => openTargetEditor(event.currentTarget, item),
      }))
    }
    // 远程服务器、容器、WSL 发行版三个分组:二级 tab 一次只看一组;远程服务器组就是 SSH 连接管理(连接即运行环境)
    const visibleGroups = ENVIRONMENT_GROUPS.filter((group) => windowsHost || group.id !== 'wsl')
    const activeGroup = visibleGroups.find((group) => group.id === environmentTab) ?? visibleGroups[0]
    const remoteMode = activeGroup.id === 'remote'
    const groupTypeOptions = (group) => targetTypeOptions.filter((type) => group.types.includes(type))
    const freshTargetDraft = (group = activeGroup) => {
      const types = groupTypeOptions(group)
      const type = types.includes(targetDraft.type) ? targetDraft.type : (types[0] ?? DOCKER_TARGET_TYPE)
      const serverId = type === DOCKER_TARGET_TYPE && dockerServers.some(item => item.serverId === 'local') ? 'local' : ''
      return { ...EMPTY_DRAFT, type, serverId }
    }
    const openTargetEditor = (opener, base) => {
      targetOpenerRef.current = opener
      setTargetDraft(base ? editTargetDraft(base, dockerServers) : freshTargetDraft())
      setTargetFormError(null)
      setHighlightedTargetId(null)
      setTargetFocusTick((previous) => previous + 1)
      setTargetEditorOpen(true)
    }
    const closeTargetEditor = () => {
      setTargetEditorOpen(false)
      setTargetFormError(null)
      setHighlightedTargetId(null)
      setTargetDraft(freshTargetDraft())
    }
    const switchGroup = (group) => {
      if (group.id === activeGroup.id) return
      setEnvironmentTab(group.id)
      const typesOfGroup = groupTypeOptions(group)
      if (targetDraft.base) {
        setTargetDraft(freshTargetDraft(group))
      } else if (typesOfGroup.length > 0 && typesOfGroup.includes(targetDraft.type) === false) {
        const nextType = typesOfGroup[0]
        const serverId = nextType === 'ssh'
          ? (['local', 'wslc'].includes(targetDraft.serverId) ? '' : targetDraft.serverId)
          : (targetDraft.serverId === '' && nextType === DOCKER_TARGET_TYPE && dockerServers.some(item => item.serverId === 'local') ? 'local' : targetDraft.serverId)
        setTargetDraft({ ...targetDraft, type: nextType, serverId, distro: '' })
      }
      setHighlightedTargetId(null)
      setTargetFormError(null)
      targetOpenerRef.current = null
      dockerManagerOpenerRef.current = null
      setTargetEditorOpen(false)
      setDockerManagerOpen(false)
    }
    const activeRows = targets.filter((item) => activeGroup.types.includes(item.type))
    // 远程服务器组(连接管理)与容器组内联服务器管理共用同一份连接管理组件
    const serverManager = (managerDirect) => h(DockerServers, {
      key: 'servers',
      direct: managerDirect,
      servers: dockerServers,
      selectedId: targetDraft.serverId,
      onClose: () => { if (managerDirect === false) setDockerManagerOpen(false) },
      onChanged: (servers, serverId) => {
        setDockerServers(servers)
        setDockerServersLoaded(true)
        if (managerDirect === false) setTargetDraft(previous => ({ ...previous, serverId: serverId ?? previous.serverId }))
        // 「作为运行目标」勾选会改变派生出的 SSH 环境:重新读目标列表
        void readTargets().catch(() => {})
      },
    })
    const groupTabs = h('div', { key: 'group-tabs', className: 'rd-settings-subtabs', role: 'tablist', 'aria-label': '运行环境分组' },
      visibleGroups.map((group, index) => h('button', {
        key: group.id, type: 'button', role: 'tab', className: 'rd-settings-subtab',
        id: `rd-target-tab-${group.id}`, 'aria-controls': 'rd-target-group',
        'aria-selected': group.id === activeGroup.id,
        tabIndex: group.id === activeGroup.id ? 0 : -1,
        'data-settings': `target-tab-${group.id}`,
        onClick: () => switchGroup(group),
        onKeyDown: event => navigate(event, index, visibleGroups, switchGroup),
      }, group.title)))
    const targetRows = activeRows.length === 0
      ? h('div', { key: 'targets-empty', className: 'rd-empty' }, `还没有${activeGroup.title}`)
      : h('ul', { key: 'targets', className: 'rd-settings-list rd-server-list' }, activeRows.map(targetRow))

    const targetFields = wslDocker ? ['serverId', ...TARGET_FIELDS['docker-wsl']] : TARGET_FIELDS[targetDraft.type] ?? []
    const newTargetForm = h('div', { key: 'new-target', className: 'rd-new-target' }, [
      h('div', { key: 'row-1', className: 'rd-field-row' }, [
        textField(targetDraft.name, (value) => { setTargetDraft({ ...targetDraft, name: value }); setHighlightedTargetId(null) }, '名称', 'name', { placeholder: '可选', dataSettings: 'target-name', disabled: busy }),
      ]),
      h('div', { key: 'row-2', className: 'rd-field-row' },
        targetFields.map((key) => {
          const label = TARGET_FIELD_LABELS[key] ?? key
          const placeholder = FIELD_PLACEHOLDERS[key] ?? ''
          const setValue = (value) => { setTargetDraft({ ...targetDraft, [key]: value }); setHighlightedTargetId(null) }
          if (key === 'distro') {
            const candidates = environments?.wsl?.distros ?? []
            const options = selectionOptions(candidates, targetDraft.distro)
            if (!wslDocker && candidates.length === 0) return textField(targetDraft.distro, setValue, label, key, { placeholder: '没有可用发行版', dataSettings: 'target-distro', disabled: busy })
            return selectField({
              value: targetDraft.distro,
              onChange: setValue,
              label: wslDocker ? `${label}（必选）` : label,
              required: wslDocker,
              disabled: busy,
              key,
              options,
              placeholder: options.length ? placeholder : environments === null ? '读取中…' : '没有可用发行版',
              dataSettings: 'target-distro',
            })
          }
          if (key === 'serverId') {
            const options = dockerServerOptions(dockerServers, targetDraft.serverId)
              .filter(id => !WINDOWS_ENGINES.some(engine => engine.serverId === id && (windowsHost || id !== 'local')))
            const labels = new Map(dockerServers.map(item => [item.serverId, dockerServerLabelOf(item)]))
            return h('div', { key, className: 'rd-field-row', 'data-settings': 'docker-server-row' }, [
              h('label', { key: 'field', className: 'rd-field' }, [
                h('span', { key: 'label', className: 'rd-field-label' }, label),
                h('select', {
                  key: 'select',
                  className: 'rd-input',
                  value: targetDraft.serverId,
                  disabled: busy || (!windowsHost && dockerServersBusy),
                  'data-settings': 'target-serverId',
                  onChange: (event) => setTargetDraft({ ...targetDraft, serverId: event.target.value, distro: '' }),
                }, [
                  h('option', { key: '__empty', value: '' }, targetDraft.base?.type === 'docker-remote' && !targetDraft.serverId && dockerServersLoaded && !dockerServersBusy && !dockerServersError
                    ? '原连接不可用，请重选容器引擎' : placeholder),
                  ...(windowsHost ? WINDOWS_ENGINES.map(({ serverId, label }) => h('option', { key: serverId, value: serverId }, label)) : []),
                  ...options.map(item => h('option', { key: item, value: item }, labels.get(item) ?? item)),
                ]),
              ]),
              h('button', {
                key: 'manage',
                type: 'button',
                className: 'rd-button',
                disabled: busy || dockerServersBusy || !dockerServersLoaded || dockerServersError !== null,
                'data-settings': 'docker-servers-manage',
                hidden: !!localEngine && localEngine.serverId !== 'local',
                onClick: (event) => {
                  dockerManagerOpenerRef.current = event.currentTarget
                  setDockerManagerOpen(true)
                },
              }, '管理服务器'),
            ])
          }
          return textField(
            targetDraft[key],
            setValue,
            label,
            key,
            { placeholder, dataSettings: `target-${key}`, disabled: busy },
          )
        })),
      wslDocker && environments && !environments.wsl?.distros?.length ? h('div', { key: 'distros-empty', className: 'rd-field-row' },
        h('span', { className: 'rd-settings-hint', role: 'alert' }, environments.wsl?.reason || '请检查 WSL 是否已安装发行版'),
        h('button', { type: 'button', className: 'rd-button', onClick: () => setEnvironments(null) }, '重新读取发行版')) : null,
      localEngine ? h(EngineTest, {
        key: `${localEngine.type}:${targetDraft.distro}:${targetFocusTick}:${targetEditorOpen}`, engine: localEngine, distro: targetDraft.distro,
      }) : null,
      (() => {
        const duplicate = targetDuplicateOf(targets, targetDraft)
        if (duplicate === null) return null
        return h('div', { key: 'duplicate', className: 'rd-warn', role: 'alert', 'data-settings': 'target-duplicate' },
          `已存在相同的目标：${duplicate.name ?? duplicate.targetId}`)
      })(),
      targetFormError === null ? null : h('div', { key: 'target-error', className: 'rd-warn', role: 'alert', 'data-settings': 'target-form-error' }, targetFormError),
      pendingTargetDelete && pendingTargetDelete === targetDraft.base ? confirmEnvironmentRemoval(h, {
        prefix: 'target', kind: '运行环境', name: targetLabelOf(pendingTargetDelete, dockerServers, windowsHost),
        cancel: () => setPendingTargetDelete(null), confirm: () => void removeTarget(),
      }) : h('div', { key: 'actions', className: 'rd-server-actions' }, [
        targetDraft.base && h('button', {
          key: 'remove', type: 'button', className: 'rd-button rd-delete', disabled: busy || corrupted !== null,
          'data-settings': 'target-remove', onClick: () => setPendingTargetDelete(targetDraft.base),
        }, toolIcon('trash'), '删除'),
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'rd-button',
          disabled: busy,
          'data-settings': 'target-cancel',
          onClick: () => closeTargetEditor(),
        }, '取消'),
        h('button', {
          key: 'create',
          type: 'button',
          className: 'rd-button rd-button-primary',
          disabled: busy || corrupted !== null,
          onClick: () => { setHighlightedTargetId(null); void saveTarget() },
        }, toolIcon(targetDraft.base ? 'save' : 'add'), targetDraft.base ? '保存目标' : '新建目标'),
      ]),
    ])

    const openNewSdk = (opener = globalThis.document?.activeElement ?? null) => {
      sdkOpenerRef.current = opener
      manualBins.current.clear()
      setSdkDraft((previous) => ({ ...previous, base: null, id: '', label: '', bin: '' }))
      setSdkFormError(null)
      setSdkFocusTick((previous) => previous + 1)
      setSdkEditorOpen(true)
    }
    const openEditSdk = (item, opener = globalThis.document?.activeElement ?? null) => {
      sdkOpenerRef.current = opener
      manualBins.current.clear()
      setSdkDraft({ ...sdkDraftOf(item), base: sdkBaseOf(item) })
      setSdkFormError(null)
      setSdkFocusTick((previous) => previous + 1)
      setSdkEditorOpen(true)
    }
    const closeSdkEditor = () => {
      setSdkEditorOpen(false)
      setSdkFormError(null)
      setPendingSdkDelete(null)
      setHighlightedTargetId(null)
    }

    // SDK 行的环境显示:名称 + 类型/参数,已删除环境明确标出原 ID(不是把裸哈希当环境名)
    const sdkDisabled = busy || loadFailed || corrupted !== null
    const sdkRows = sdks.length === 0 ? h('div', { key: 'sdks', className: 'rd-empty' }, '还没有 SDK 条目') : h('ul', { key: 'sdks', className: 'rd-settings-list' },
      sdks.map((item) => h('li', {
        key: item.id, className: 'rd-settings-item',
        'aria-current': sdkEditorOpen && sdkDraft.id === item.id ? 'true' : undefined,
      }, [
        h('span', { key: 'label', className: 'rd-sdk-instance-name', title: item.id }, item.label || item.id),
        h('span', { key: 'name', className: 'rd-settings-name', title: item.bin }, sdkRowLabelOf({
          envLabel: sdkEnvironmentLabelOf(item.targetId, targets, dockerServers, windowsHost).label,
          typeLabel: sdkTypeLabelOf(item.type, sdkProfiles ?? []),
          bin: item.bin,
        })),
        item.isDefault ? h('span', { key: 'default', className: 'rd-settings-tag' }, '默认') : null,
        sdkTest?.item === item
          ? h('span', { key: 'state', className: sdkTest.failed ? 'rd-warn' : 'rd-settings-hint', role: 'status', 'data-settings': 'sdk-version' }, sdkTest.text)
          : !item.available ? h('span', { key: 'state', className: 'rd-warn' }, '请检查安装目录或运行环境') : null,
        h('div', { key: 'actions', className: 'rd-row__actions' }, [
          sdkProfiles?.some(profile => profile.id === item.type && profile.version) ? h('button', {
            key: 'version', type: 'button', className: 'rd-button', disabled: sdkDisabled,
            'aria-label': `检测 ${item.label} 版本`, onClick: () => void testSdk(item),
          }, '检测版本') : null,
          h('button', {
            key: 'edit', type: 'button', className: 'rd-button', disabled: sdkDisabled,
            'aria-label': `编辑 SDK ${item.label}`, 'aria-expanded': sdkEditorOpen && sdkDraft.id === item.id ? 'true' : 'false',
            'aria-controls': 'rd-sdk-editor',
            onClick: (event) => openEditSdk(item, event.currentTarget),
          }, '编辑'),
          item.isDefault ? null : h('button', {
            key: 'default-action',
            type: 'button',
            className: 'rd-button rd-icon-button',
            title: `将 ${item.label} 设为默认`, 'aria-label': `将 ${item.label} 设为默认`,
            disabled: sdkDisabled,
            onClick: () => void makeDefaultSdk(item),
          }, toolIcon('star')),
          h('button', {
            key: 'remove',
            type: 'button',
            className: 'rd-button rd-icon-button rd-delete',
            title: `删除 SDK ${item.label}`, 'aria-label': `删除 SDK ${item.label}`,
            disabled: sdkDisabled,
            onClick: () => void removeSdk(item),
          }, toolIcon('trash')),
        ]),
      ])))

    const newSdkForm = h('div', { key: 'new-sdk', className: 'rd-new-target' }, [
      h('div', { key: 'row-1', className: 'rd-field-row' }, [
        textField(sdkDraft.label, (value) => setSdkDraft({ ...sdkDraft, label: value }), '显示名称', 'sdk-label', { placeholder: '如 JDK 21，留空使用类型名称', dataSettings: 'sdk-label' }),
        selectField({
          value: sdkDraft.type,
          onChange: type => {
            if (sdkDraft.type !== type) setSdkDraft({ ...sdkDraft, type, bin: manualBins.current.get(type) ?? '' })
          },
          label: '类型',
          key: 'sdk-type',
          options: sdkTypeOptions(sdks, sdkDraft.type, sdkProfiles ?? []),
          optionName: (id) => sdkTypeLabelOf(id, sdkProfiles ?? []),
          placeholder: GENERIC_SDK_TYPE_LABEL,
          dataSettings: 'sdk-type',
        }),
      ]),
      h('div', { key: 'row-2', className: 'rd-field-row' }, [
        selectField({
          value: sdkDraft.targetId,
          onChange: targetId => {
            if (sdkDraft.targetId === targetId) return
            manualBins.current.clear()
            setSdkDetect(null)
            setSdkDraft({ ...sdkDraft, targetId, bin: '' })
          },
          label: '所属运行环境',
          key: 'sdk-targetId',
          optionEntries: sdkEnvironmentOptions({ targets, dockerServers, targetId: sdkDraft.targetId, windowsHost }),
          placeholder: LOCAL_ENV_LABEL,
          dataSettings: 'sdk-targetId',
        }),
        textField(sdkDraft.bin, (value) => {
          manualBins.current.set(sdkDraft.type, value)
          setSdkDraft({ ...sdkDraft, bin: value })
        }, 'bin 目录', 'sdk-bin', { placeholder: windowsHost && !sdkDraft.targetId ? '如 C:/Program Files/Java/jdk-21/bin' : '如 /usr/local/bin', dataSettings: 'sdk-bin', list: 'rd-sdk-bin-candidates' }),
        h('datalist', { key: 'candidates', id: 'rd-sdk-bin-candidates' },
          (sdkDetect?.type === sdkDraft.type ? sdkDetect.items : []).map((item) => h('option', { key: item.binDir, value: item.binDir }))),
        sdkDetect?.type === sdkDraft.type && sdkDetect.pending
          ? h('span', { key: 'detect', className: 'rd-settings-hint', role: 'status', 'data-settings': 'sdk-detect' }, '正在探测本机 SDK…')
          : sdkDetect?.type === sdkDraft.type && sdkDetect.items.length > 0
            ? h('span', { key: 'detect', className: 'rd-settings-hint', role: 'status', 'data-settings': 'sdk-detect' }, `已探测到本机 ${sdkDetect.items.length} 个安装，可下拉选择或手动输入`)
            : sdkDetect?.type === sdkDraft.type && sdkDraft.type !== GENERIC_SDK_TYPE
              ? h('span', { key: 'detect', className: 'rd-settings-hint', role: 'status', 'data-settings': 'sdk-detect' }, '没有探测到本机安装，可手动输入 bin 目录')
              : null,
      ]),
      sdkFormError === null ? null : h('div', { key: 'sdk-error', className: 'rd-warn', role: 'alert', 'data-settings': 'sdk-form-error' }, sdkFormError),
      h('div', { key: 'row-3', className: 'rd-field-row rd-settings-editor__actions' }, [
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'rd-button',
          disabled: busy,
          'data-settings': 'sdk-cancel',
          onClick: closeSdkEditor,
        }, '取消'),
        h('button', {
          key: 'save',
          type: 'button',
          className: 'rd-button rd-button-primary',
          disabled: sdkDisabled,
          onClick: () => void saveSdk(),
        }, toolIcon('save'), '保存 SDK'),
      ]),
    ])

    const sdkDeletePrompt = pendingSdkDelete === null || !sdks.includes(pendingSdkDelete.item) ? null
      : h('div', { key: 'sdk-confirm', className: 'rd-confirm', role: 'alertdialog', 'aria-label': '删除 SDK', 'data-settings': 'sdk-delete-confirm',
        onKeyDown: event => {
          if (event.key !== 'Escape' || busy || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          setPendingSdkDelete(null)
        },
      },
        h('div', { className: 'rd-confirm__text' }, `确认删除 SDK「${pendingSdkDelete.item.label}」？`),
        h('div', { className: 'rd-confirm__note' }, '其他工作区（包括未打开的工作区）也可能引用此 SDK。删除后，相关配置将无法运行，不会自动改绑。'),
        pendingSdkDelete.references.length === 0 ? null : h('ul', { className: 'rd-confirm__note', 'aria-label': '已知引用' },
          pendingSdkDelete.references.map(item => h('li', { key: item.targetId }, item.name))),
        pendingSdkDelete.error ? h('div', { className: 'rd-warn', role: 'alert' }, pendingSdkDelete.error) : null,
        h('div', { className: 'rd-confirm__actions' }, [
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'rd-button rd-button--danger',
            disabled: sdkDisabled,
            'data-settings': 'sdk-delete-force',
            onClick: () => void forceRemoveSdk(),
          }, '确认删除'),
          h('button', {
            key: 'cancel', autoFocus: true,
            type: 'button',
            className: 'rd-button',
            disabled: busy,
            onClick: () => setPendingSdkDelete(null),
          }, '取消'),
        ]))

    const management = ({
      listTitle, listSettings, rows, count, actionLabel, actionSettings, onAction,
      editorTitle, editorSettings, editorId, editor, editorRef, editorOpen, onCloseEditor, editing = false,
    }) => h('div', { className: 'rd-settings-management' },
      h('section', { key: 'list', className: 'rd-settings-column rd-settings-card', 'data-settings': listSettings }, [
        h('div', { key: 'head', className: 'rd-settings-section-head' }, [
          h('div', { key: 'heading', className: 'rd-settings-heading' }, [
            h('h3', { key: 'title', className: 'rd-settings-title' }, listTitle),
            h('span', { key: 'count', className: 'rd-settings-count' }, `${count} 项`),
          ]),
          h('button', {
            key: 'new',
            type: 'button',
            className: editorOpen ? 'rd-button' : 'rd-button rd-button-primary',
            disabled: busy || corrupted !== null,
            'data-settings': actionSettings,
            'aria-expanded': editorOpen && !editing ? 'true' : 'false',
            'aria-controls': editorId,
            onClick: (event) => onAction(event.currentTarget),
          }, toolIcon('add'), actionLabel),
        ]),
        rows,
      ]),
      h('section', {
        key: 'editor',
        id: editorId,
        ref: editorRef,
        tabIndex: -1,
        className: 'rd-settings-column rd-settings-editor',
        'data-settings': editorSettings,
        'aria-label': editorTitle,
        hidden: editorOpen === false,
      }, [
        h('div', { key: 'head', className: 'rd-settings-editor__head' }, [
          h('h3', { key: 'title', tabIndex: -1, className: 'rd-settings-editor__title' }, editorTitle),
          h('button', {
            key: 'close',
            type: 'button',
            className: 'rd-icon-button',
            title: '关闭编辑',
            'aria-label': '关闭编辑',
            disabled: busy,
            'data-settings': `${editorSettings}-close`,
            'aria-controls': editorId,
            onClick: onCloseEditor,
          }, toolIcon('close')),
        ]),
        editor,
      ]))
    const dockerManager = dockerManagerOpen === true ? h('div', { key: 'docker-manager', ref: dockerManagerRef, className: 'rd-settings-inline-manager', 'data-settings': 'docker-manager' }, [
      serverManager(false),
    ]) : null
    const serversStatus = !dockerServersLoaded || dockerServersBusy
      ? h('div', { className: 'rd-settings-hint', role: 'status' }, '加载中…')
      : dockerServersError === null ? null : h('div', { className: 'rd-read-failure__actions', role: 'alert', 'data-settings': 'docker-servers-error' },
          h('span', null, dockerServersError),
          h('button', { type: 'button', className: 'rd-button', onClick: loadDockerServers }, '重试'))
    const targetsContent = corrupted ?? h('div', { className: 'rd-settings-management' }, groupTabs,
      h('div', {
        className: 'rd-settings-column', 'data-settings': `target-group-${activeGroup.id}`,
        id: 'rd-target-group', role: 'tabpanel', 'aria-labelledby': `rd-target-tab-${activeGroup.id}`,
      },
        activeGroup.id === 'wsl' ? null : serversStatus,
        remoteMode
          ? serversStatus === null && h('div', { 'data-settings': 'ssh-connections-page' }, serverManager(true))
          : management({
            listTitle: '运行环境', listSettings: 'target-list', rows: targetRows, count: activeRows.length,
            actionLabel: '新建运行环境', actionSettings: 'target-new', onAction: openTargetEditor, editing: !!targetDraft.base,
            editorTitle: `${targetDraft.base ? '编辑' : '新建'}${activeGroup.title}`, editorSettings: 'target-editor', editorId: 'rd-target-editor',
            editor: newTargetForm, editorRef: targetEditorRef, editorOpen: targetEditorOpen, onCloseEditor: closeTargetEditor,
          })),
      dockerManager)
    const tabs = [
      { id: 'sdks', label: 'SDK', content: h('div', { className: 'rd-settings-column' },
        corrupted === null
          ? management({
            listTitle: '已配置的 SDK', listSettings: 'sdk-list', rows: [sdkRows, sdkDeletePrompt], count: sdks.length,
            actionLabel: '新建 SDK', actionSettings: 'sdk-new', onAction: openNewSdk,
            editorTitle: sdkDraft.base ? '编辑 SDK' : '新建 SDK', editing: !!sdkDraft.base,
            editorSettings: 'sdk-editor', editorId: 'rd-sdk-editor',
            editor: newSdkForm, editorRef: sdkEditorRef, editorOpen: sdkEditorOpen, onCloseEditor: closeSdkEditor,
          })
          : [corrupted, sdkRows].filter(Boolean)) },
      { id: 'targets', label: '执行目标', content: targetsContent },
      // 类型定义同时供 SDK 类型候选使用，因此挂载即读取；管理入口统一放在其他设置。
      { id: 'other', label: OTHER_SETTINGS_TITLE, content: [
        logMemoryBlock,
        h('details', { key: 'sdk-templates', className: 'rd-settings-disclosure', 'data-settings': 'sdk-templates' },
          h('summary', null, '管理命令模板'),
          corrupted === null
            ? h(ProfilesSection, { onProfiles: setSdkProfiles, initialProfiles: sdkProfiles })
            : null),
      ] },
    ]
    const switchTab = id => {
      if (id !== activeTab) setPendingSdkDelete(null)
      if (id !== activeTab && targetDraft.base) {
        targetOpenerRef.current = null
        closeTargetEditor()
      }
      setActiveTab(id)
    }
    const navigate = (event, index, items, activate) => {
      const count = items.length
      const next = { ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count, Home: 0, End: count - 1 }[event.key]
      if (!Number.isInteger(next)) return
      event.preventDefault()
      activate(items[next])
      event.currentTarget.parentElement.children[next].focus()
    }
    return h('div', { className: 'rd-settings' },
      h('h2', null, '运行看板'),
      h('div', { className: 'rd-settings-tabs', role: 'tablist', 'aria-label': '运行看板设置' },
        tabs.map(({ id, label }, index) => h('button', {
          key: id, type: 'button', role: 'tab', id: `rd-tab-${id}`, className: 'rd-settings-tab',
          'aria-controls': `rd-panel-${id}`, 'aria-selected': id === activeTab, tabIndex: id === activeTab ? 0 : -1,
          onClick: () => switchTab(id), onKeyDown: event => navigate(event, index, tabs, tab => switchTab(tab.id)),
        }, toolIcon(id), label))),
      error === null ? null : h('div', { className: 'rd-warn', role: 'alert' }, `错误: ${error}`),
      loadFailed ? storedSettingsActions(corruptedPath, {
        h, openInHost, copyText, copyStatus, setCopyStatus, busy, retry: () => void submit(corrupted ? reloadSettings : reload),
      }) : null,
      tabs.map(({ id, content }) => h('div', {
        key: id, id: `rd-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `rd-tab-${id}`,
        className: 'rd-settings-panel', hidden: activeTab !== id, tabIndex: 0,
      }, content)),
    )
  }
}
