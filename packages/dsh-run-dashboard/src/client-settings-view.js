// 设置区:执行目标、SDK、日志内存上限、环境探测。
//
// 这里只做渲染与手势,数据面全部经注入的 request 走 /targets、/sdks、/settings、/environments。
// 与面板共用同一套 rd-* 样式,不自带样式表。

import { createSdkProfiles } from './client-sdk-profiles.js'
import {
  DOCKER_TARGET_TYPE,
  createDockerServers,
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

// 新建目标只展示当前支持的访问方式;旧类型仍保留在字段表里用于已有目标回显。
export const TARGET_TYPES = Object.freeze(['local', 'wsl-bare', DOCKER_TARGET_TYPE])
export const LEGACY_TARGET_TYPES = Object.freeze(['docker-local', 'docker-remote'])
const ALL_TARGET_TYPES = Object.freeze([...TARGET_TYPES, ...LEGACY_TARGET_TYPES])

export const TARGET_FIELDS = Object.freeze({
  local: [],
  'wsl-bare': ['distro', 'cwd'],
  wslc: ['image', 'cwd'],
  docker: ['serverId', 'name', 'image', 'cwd'],
  'docker-local': ['image', 'cwd'],
  'docker-remote': ['sshHost', 'image', 'cwd'],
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
  'wsl-bare': ['distro', 'cwd'],
  wslc: ['image', 'cwd'],
  docker: ['serverId', 'image', 'cwd'],
  'docker-local': ['image', 'cwd'],
  'docker-remote': ['sshHost', 'image', 'cwd'],
})

// 容器类工作目录的默认值:与 targets.mjs 的 CONTAINER_WORK_ROOT 同源含义。
// 用户没填时落这个值,消除「容器目标必须手填内部约定路径」这道坎
export const CONTAINER_WORK_DEFAULT = '/work'
const CONTAINER_TYPES = Object.freeze(['wslc', DOCKER_TARGET_TYPE, 'docker-local', 'docker-remote'])
const isContainerType = (type) => CONTAINER_TYPES.includes(type)

// 类型与字段的提示:placeholder 只给示例,不代替用户选择;字段为空时给占位文案
const TARGET_TYPE_LABELS = Object.freeze({
  local: '本机',
  'wsl-bare': 'WSL 直连',
  wslc: '运行容器 · WSLC',
  docker: '运行容器',
  'docker-local': '运行容器 · 本机 Docker',
  'docker-remote': '运行容器 · SSH',
})

// 容器类目标的镜像与工作目录占位示例:工作目录占位写默认值,说明留空即用默认
const FIELD_PLACEHOLDERS = Object.freeze({
  distro: '选择 WSL 发行版',
  serverId: '选择容器引擎',
  image: '如 node:22-alpine',
  cwd: `默认 ${CONTAINER_WORK_DEFAULT}`,
  sshHost: '如 user@host',
})

// SDK 默认环境显示名:targetId 为空即绑定本机
const LOCAL_ENV_LABEL = '本机'

// 新建目标的初始草稿:每种目标都留齐字段,切换类型时不清空已填内容
const EMPTY_DRAFT = Object.freeze({ type: 'local', name: '', serverId: '', image: '', cwd: '', distro: '', sshHost: '' })

// 必填缺失的提示:字段标签 + 动作出口
const requiredMissingText = (label) => `请先填写${label},或切换到不需要它的目标类型`

// 表单草稿转成提交给服务端的目标定义:只带这个类型用得到的字段,空值不进载荷。
// 容器类 cwd 缺键与空串都落默认挂载点:服务端 TARGET_REQUIRED 要求 cwd,
// 落默认后存出的目标才是可用目标;与 process.mjs 启动时的 -w 兜底同一口径
export function targetPayloadOf(draft) {
  if (draft?.type === DOCKER_TARGET_TYPE && draft.serverId === 'wslc') return targetPayloadOf({ ...draft, type: 'wslc' })
  if (draft?.type === DOCKER_TARGET_TYPE) return dockerTargetPayloadOf(draft)
  const target = { type: draft.type }
  if (typeof draft.name === 'string' && draft.name.trim() !== '') target.name = draft.name.trim()
  const containerType = isContainerType(draft.type)
  for (const key of TARGET_FIELDS[draft.type] ?? []) {
    const value = draft[key]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text !== '') target[key] = text
    else if (key === 'cwd' && containerType) target[key] = CONTAINER_WORK_DEFAULT
  }
  if (containerType === true && target.cwd === undefined) target.cwd = CONTAINER_WORK_DEFAULT
  return target
}

// 建目标前的就地校验:必填缺失给「缺哪个字段」的一句,不落占位目标。
// cwd 对容器类不校验:留空由 targetPayloadOf 落默认挂载点
export function targetValidationOf(draft) {
  const containerType = isContainerType(draft.type)
  for (const key of TARGET_REQUIRED[draft.type] ?? []) {
    if (key === 'cwd' && containerType) continue
    const value = draft[key]
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, field: key, text: requiredMissingText(TARGET_FIELD_LABELS[key] ?? key) }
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

// 选定某个 SDK 条目时,把它的 bin 目录自动带到 SDK 表单;用户已经手改过 bin 时不覆盖
export function sdkDraftOf(item, previous, binTouched) {
  const bin = item.bin ?? ''
  const nextBin = binTouched === true && previous.bin.trim() !== '' ? previous.bin : bin
  return {
    id: item.id ?? '',
    type: previous.type && previous.type !== 'generic' ? previous.type : item.type ?? 'generic',
    label: item.label ?? item.id ?? '',
    bin: nextBin,
    targetId: typeof item.targetId === 'string' && item.targetId.trim() !== '' ? item.targetId.trim() : '',
  }
}

export function sdkTypeOptions(sdks, current, profiles = []) {
  return selectionOptions([...profiles.map(item => item.id), ...sdks.map((item) => item.type).filter((type) => typeof type === 'string'), 'generic'], current)
}

// 服务端动作失败的就地文案:内部标识不直接给用户,按码译成「是什么坏了 + 下一步做什么」。
// 键分两级:reason 级指明具体哪条记录出问题,先于笼统的 code 级命中。
// 保存类动作失败文案带重试出口;删除类失败带重新加载出口
const ACTION_FAILURE_TEXT = Object.freeze({
  'reason/sdk-not-found': '此 SDK 已不存在，请重新加载列表',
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
  ?? reply?.message
  ?? '保存失败,请重试'

const settingsFailureText = (reply) => actionFailureText(reply)

function storedSettingsError(reply, h) {
  if (reply?.code !== 'store/corrupted' || reply.store !== 'settings') return null
  return h('div', { key: 'settings-error', className: 'rd-warn', role: 'alert', 'data-settings': 'corrupted-path' }, [
    h('div', { key: 'reason' }, SETTINGS_CORRUPTED_TEXT),
    h('div', { key: 'path' }, reply.path ?? ''),
  ])
}

function storedSettingsActions(path, { h, openInHost, copyText }) {
  if (typeof path !== 'string' || path === '') return null
  return h('div', { className: 'rd-read-failure__actions' }, [
    h('button', {
      key: 'settings-open-dir', type: 'button', className: 'rd-button', 'data-settings': 'settings-open-dir',
      onClick: () => {
        const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
        if (cut > 0) openInHost?.(path.slice(0, cut))
      },
    }, '打开所在目录'),
    h('button', {
      key: 'settings-copy-path', type: 'button', className: 'rd-button', 'data-settings': 'settings-copy-path',
      onClick: () => copyText?.(path),
    }, '复制路径'),
  ])
}

// 设置区组件。参数:
//   h          createElement
//   hooks      宿主的 React hooks(useState/useEffect/useCallback)
//   request    (path, init) => Promise<数据面响应>
//   types      可选的目标类型清单,缺省用 TARGET_FIELDS 的键
export function createSettingsSection({ h, hooks, request, toolIcon, types = TARGET_TYPES, openInHost, copyText }) {
  const { useState, useEffect, useCallback } = hooks
  const supportedTypes = [...new Set([...types, ...TARGET_TYPES])].filter(type => !isContainerType(type) || type === DOCKER_TARGET_TYPE)
  const ProfilesSection = createSdkProfiles({ h, hooks, request, toolIcon })
  const DockerServers = createDockerServers({ h, hooks, request, toolIcon })
  return function SettingsSection() {
    const [activeTab, setActiveTab] = useState('targets')
    const [targets, setTargets] = useState([])
    const [sdks, setSdks] = useState([])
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
    const [error, setError] = useState(null)
    const [busy, setBusy] = useState(false)
    const [targetDraft, setTargetDraft] = useState(EMPTY_DRAFT)
    const [highlightedTargetId, setHighlightedTargetId] = useState(null)
    // SDK 草稿的所属运行环境:空串即本机,落盘为 null
    const [sdkDraft, setSdkDraft] = useState({ id: '', type: 'generic', label: '', bin: '', targetId: '' })
    // SDK 表单里 bin 是否由用户手改过:选定条目时手改值优先,不被自动填充覆盖
    const [sdkBinTouched, setSdkBinTouched] = useState(false)
    // 每个表单自己的就地错误行:目标表单与 SDK 表单分开,失败信息不再挤进全局一条
    const [targetFormError, setTargetFormError] = useState(null)
    const [sdkFormError, setSdkFormError] = useState(null)
    const [dockerServers, setDockerServers] = useState([])
    const [dockerServersLoaded, setDockerServersLoaded] = useState(false)
    const [dockerServersBusy, setDockerServersBusy] = useState(false)
    const [dockerServersError, setDockerServersError] = useState(null)
    const [dockerManagerOpen, setDockerManagerOpen] = useState(false)
    // 等待用户二次确认的 SDK 删除:记录引用列表,确认后带 force 再删
    const [pendingSdkDelete, setPendingSdkDelete] = useState(null)
    // 就地错误在用户改草稿后不再成立:任何字段一改就清,残缺提示会误导
    useEffect(() => {
      setTargetFormError(null)
      setHighlightedTargetId(null)
    }, [targetDraft])
    useEffect(() => {
      setSdkFormError(null)
    }, [sdkDraft])

    const loadDockerServers = useCallback(async () => {
      setDockerServersBusy(true)
      try {
        const reply = await request('/docker-servers')
        if (reply?.ok !== true) {
          setDockerServersError(dockerServerFailureText(reply))
          setDockerServersLoaded(true)
          return
        }
        const list = dockerServersOf(reply)
        setDockerServers(list)
        setTargetDraft(previous => previous.type === DOCKER_TARGET_TYPE && !previous.serverId && list.some(item => item.serverId === 'local')
          ? { ...previous, serverId: 'local' } : previous)
        setDockerServersLoaded(true)
        setDockerServersError(null)
      } catch (caught) {
        setDockerServersError(String(caught?.message ?? caught))
        setDockerServersLoaded(true)
      } finally {
        setDockerServersBusy(false)
      }
    }, [request])

    const dockerTargetSelected = targetDraft.type === DOCKER_TARGET_TYPE
    useEffect(() => {
      if (dockerTargetSelected && !dockerServersLoaded && !dockerServersBusy) void loadDockerServers()
    }, [dockerTargetSelected, dockerServersLoaded, dockerServersBusy, loadDockerServers])

    // /settings 的两种结果都收:损坏时服务端回 store/corrupted(store 固定为 settings)
    const takeSettings = (settingsData) => {
      if (settingsData?.ok === true) {
        const next = settingsData.settings ?? {}
        setLogMemory({ [LOG_MEMORY_KEY]: next[LOG_MEMORY_KEY], min: next.min ?? null, max: next.max ?? null, default: next.default ?? null })
        setLogMemoryText(String(next[LOG_MEMORY_KEY] ?? ''))
        setCorrupted(null)
        setCorruptedPath(null)
        return true
      }
      if (settingsData?.code === 'store/corrupted') {
        setCorrupted(storedSettingsError(settingsData, h))
        setCorruptedPath(settingsData.path ?? null)
        return false
      }
      setError(`读取全局设置失败: ${settingsData?.code ?? 'internal'}`)
      return false
    }

    const reload = useCallback(async () => {
      try {
        const [targetData, sdkData, settingsData, envData] = await Promise.all([
          request('/targets'),
          request('/sdks'),
          request('/settings'),
          request('/environments'),
        ])
        const corruptedNow = settingsData?.code === 'store/corrupted' && settingsData.store === 'settings'
        const windows = targetData?.hostPlatform === 'win32'
        setWindowsHost(windows)
        setTargets((targetData?.targets ?? []).filter(item => windows || !['wslc', 'wsl-bare'].includes(item.type)))
        setSdks(sdkData?.items ?? [])
        if (corruptedNow) setTargets([])
        if (corruptedNow) setSdks([])
        // 读不到时只挂错误行:已读到的三块照常显示,不整屏回退
        if (takeSettings(settingsData)) setError(null)
        setEnvironments(envData ?? null)
      } catch (caught) {
        setError(String(caught?.message ?? caught))
      }
    }, [])

    useEffect(() => {
      void reload()
    }, [reload])

    const reloadSettings = useCallback(async () => {
      try {
        const data = await request('/settings')
        if (takeSettings(data)) setError(null)
      } catch (caught) {
        setError(String(caught?.message ?? caught))
      }
    }, [request])

    const pathActions = corrupted === null ? null : storedSettingsActions(corruptedPath, { h, openInHost, copyText })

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

    const removeTarget = useCallback((targetId) => submit(async () => {
      if (corrupted !== null) return
      await request(`/targets?targetId=${encodeURIComponent(targetId)}`, { method: 'DELETE' })
      await reload()
    }), [submit, reload, corrupted])

    const saveTarget = useCallback(async () => {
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
      const usesServer = targetDraft.type === DOCKER_TARGET_TYPE && !(windowsHost && targetDraft.serverId === 'wslc')
      if (usesServer && dockerServersLoaded === false) {
        if (dockerServersBusy === false) void loadDockerServers()
        setTargetFormError('正在读取 Docker 服务器，请稍后重试')
        return
      }
      if (usesServer && !dockerServers.some(item => item.serverId === targetDraft.serverId)) {
        setTargetFormError(requiredMissingText(TARGET_FIELD_LABELS.serverId))
        return
      }
      const candidate = targetPayloadOf(targetDraft)
      return submit(async () => {
        const saved = await request('/targets', { method: 'POST', body: JSON.stringify({ target: candidate }) })
        if (saved?.ok === false) {
          setTargetFormError(actionFailureText(saved))
          return
        }
        const existing = targets.find(item => item.targetId === saved?.targetIds?.[0])
        if (existing) {
          setHighlightedTargetId(existing.targetId)
          setTargetFormError(`已存在相同的目标：${existing.name || existing.targetId}`)
          return
        }
        setTargetFormError(null)
        setHighlightedTargetId(null)
        setTargetDraft({ ...targetDraft, name: '', image: '' })
        await reload()
      })
    }, [submit, request, targetDraft, reload, targets, dockerServersLoaded, dockerServersBusy, dockerServers, loadDockerServers, windowsHost, corrupted])

    useEffect(() => {
      if (highlightedTargetId === null) return
      const row = globalThis.document?.querySelector?.('.rd-settings [data-target-id][aria-current="true"]')
      if (row === null || row === undefined) return
      row.scrollIntoView?.({ block: 'nearest' })
    }, [highlightedTargetId, targets])

    const saveSdk = useCallback(() => submit(async () => {
      if (corrupted !== null) return
      // 就地校验:条目 ID 与 bin 目录是 sdk.save 的硬条件,提前拦并写明缺什么
      if (sdkDraft.id.trim() === '') {
        setSdkFormError('请先填写条目 ID')
        return
      }
      if (sdkDraft.bin.trim() === '') {
        setSdkFormError('请先填写 bin 目录')
        return
      }
      const targetId = sdkDraft.targetId.trim()
      if (targetId !== '' && targets.some((item) => item.targetId === targetId) === false) {
        setSdkFormError('所选运行环境不存在，请重新选择')
        return
      }
      const id = sdkDraft.id.trim()
      const label = sdkDraft.label.trim()
      const sdk = {
        sdkId: id,
        type: sdkDraft.type.trim() === '' ? 'generic' : sdkDraft.type.trim(),
        name: label === '' ? id : label,
        binDir: sdkDraft.bin.trim(),
        targetId: targetId === '' ? null : targetId,
      }
      const saved = await request('/sdks', { method: 'POST', body: JSON.stringify({ sdk }) })
      if (saved?.ok === false) {
        setSdkFormError(actionFailureText(saved))
        return
      }
      setSdkFormError(null)
      // 环境选择保留:连续录入同一环境的下一条
      setSdkDraft({ ...sdkDraft, id: '', label: '', bin: '' })
      setSdkBinTouched(false)
      await reload()
    }), [submit, request, sdkDraft, targets, reload, corrupted])

    // 删除 SDK 前二次确认:先打一次不带 force 的删除,服务端返回引用列表时列出目标名让用户确认;
    // 确认后带 force 再删。无引用时第一次就删掉了,不弹确认
    const removeSdk = useCallback((sdkId) => submit(async () => {
      if (corrupted !== null) return
      const first = await request(`/sdks?sdkId=${encodeURIComponent(sdkId)}`, { method: 'DELETE' })
      if (first?.ok === false && first.reason === 'sdk-in-use') {
        setSdkFormError(null)
        setPendingSdkDelete({ sdkId, references: first.references ?? [] })
        return
      }
      if (first?.ok !== true) { setSdkFormError(actionFailureText(first)); return }
      setPendingSdkDelete(null)
      await reload()
    }), [submit, request, reload, corrupted])

    const forceRemoveSdk = useCallback(() => {
      if (pendingSdkDelete === null) return
      const { sdkId } = pendingSdkDelete
      return submit(async () => {
        const result = await request(`/sdks?sdkId=${encodeURIComponent(sdkId)}&force=true`, { method: 'DELETE' })
        if (result?.ok !== true) { setSdkFormError(actionFailureText(result)); return }
        setPendingSdkDelete(null)
        setSdkFormError(null)
        await reload()
      })
    }, [pendingSdkDelete, submit, request, reload])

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
    const sdk = { sdkId: item.id, type: item.type, name: item.label, binDir: item.bin, targetId: item.targetId ?? null, env: item.env, isDefault: true, source: item.source }
      await request('/sdks', { method: 'POST', body: JSON.stringify({ sdk }) })
      await reload()
    }), [submit, request, reload, corrupted])

    // 发行版候选来自 /environments 的探测结果;只给空值补一个默认项
    useEffect(() => {
      const distros = environments?.wsl?.distros ?? []
      if (distros.length === 0 || targetDraft.distro.trim() !== '') return
      const first = distros.find((item) => typeof item === 'string' && item.trim() !== '')
      if (first !== undefined) setTargetDraft((previous) => (previous.distro.trim() === '' ? { ...previous, distro: first } : previous))
    }, [environments, targetDraft.distro])

    // 新建 SDK 选中已有条目时带出 bin 并按需补类型;手改过的 bin 与已有类型选择不覆盖
    useEffect(() => {
      const id = sdkDraft.id.trim()
      if (id === '') return
      const found = sdks.find((item) => item.id === id)
      if (found === undefined) return
      setSdkDraft((previous) => {
        if (previous.id.trim() !== id) return previous
        const next = sdkDraftOf(found, previous, sdkBinTouched)
        const unchanged = next.id === previous.id && next.type === previous.type && next.label === previous.label && next.bin === previous.bin && next.targetId === previous.targetId
        return unchanged ? previous : next
      })
    }, [sdks, sdkDraft.id, sdkBinTouched])

    // 字段:key 由调用方给,同一张表单里按字段名区分
    const textField = (value, onChange, label, key, options = {}) => h('label', { key, className: 'rd-field', title: options.title ?? '' }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('input', {
        key: 'input',
        className: 'rd-input',
        value,
        placeholder: options.placeholder ?? '',
        disabled: options.disabled ?? false,
        'data-settings': options.dataSettings ?? undefined,
        onChange: (event) => onChange(event.target.value),
      }),
    ])

    // 下拉字段:候选来自真实接口,当前草稿值永远保留在选项里,手改过的值不会被吞掉
    const selectField = ({ value, onChange, label, key, options, placeholder, dataSettings, title = '', optionName }) => h('label', { key, className: 'rd-field', title }, [
      h('span', { key: 'label', className: 'rd-field-label' }, label),
      h('select', {
        key: 'select',
        className: 'rd-input',
        value,
        'data-settings': dataSettings ?? undefined,
        onChange: (event) => onChange(event.target.value),
      }, [
        h('option', { key: '__empty', value: '' }, placeholder ?? '请选择'),
        ...options.map((option) => h('option', { key: option, value: option }, optionName?.(option) ?? option)),
      ]),
    ])

    const environmentRow = (key, label, detail) => h('li', { key, className: 'rd-settings-item' }, [
      h('span', { key: 'name', className: 'rd-settings-name' }, label),
      h('span', { key: 'tag', className: 'rd-settings-tag' }, detail),
    ])

    // 单实例日志内存上限的区间取自服务端。
    const logMemoryRange = logMemory === null || logMemory.min === null || logMemory.max === null
      ? null
      : `取值 ${logMemory.min} 到 ${logMemory.max} MiB${logMemory.default === null ? '' : `，默认 ${logMemory.default} MiB`}`
    const logMemoryBlock = h('div', { key: 'log-memory', className: 'rd-settings-block', 'data-settings': 'log-memory' }, [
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

    // 环境探测区:探测结果行 + 动作行。探测不是后台自动跑的,失败或结果过期都要能手动重跑
    const environmentBlock = h('div', { key: 'environment', className: 'rd-settings-block', 'data-settings': 'environment' }, [
      corrupted !== null ? corrupted : environments === null
        ? h('div', { key: 'empty', className: 'rd-empty' }, '还没有探测到执行环境')
        : h('ul', { key: 'rows', className: 'rd-settings-list rd-environments' }, [
            windowsHost && environmentRow(
              'wsl',
              '本机 WSL',
              environments.wsl?.available === true
                ? `可用 · ${(environments.wsl.distros ?? []).join('、') || '没有发行版'}`
                : `不可用 · ${environments.wsl?.reason ?? '未知原因'}`,
            ),
            environmentRow(
              'docker',
              '容器',
              environments.docker?.available === true
                ? `可用 · ${environments.docker.version ?? '已安装'}`
                : `不可用 · ${environments.docker?.reason ?? '未知原因'}`,
            ),
            ...(environments.remote ?? []).map((item) => environmentRow(
              `remote:${item.targetId}`,
              `远程 · ${item.targetLabel}`,
              item.available === true ? '可用' : `不可用 · ${item.reason ?? '未知原因'}`,
            )),
          ]),
      h('div', { key: 'actions', className: 'rd-field-row' }, [
        h('button', {
          key: 'reprobe',
          type: 'button',
          className: 'rd-button',
          disabled: busy || corrupted !== null,
          'data-settings': 'environment-reprobe',
          onClick: () => void reload(),
        }, toolIcon('reload'), '重新探测'),
      ]),
    ])

    const targetRows = targets.length === 0 ? null : h('ul', { key: 'targets', className: 'rd-settings-list' },
      targets.map((item) => h('li', {
        key: item.targetId,
        className: 'rd-settings-item',
        'data-target-id': item.targetId,
        'aria-current': highlightedTargetId === item.targetId ? 'true' : undefined,
      }, [
        h('span', { key: 'name', className: 'rd-settings-name' }, `${item.name} · ${TARGET_TYPE_LABELS[item.type] ?? item.type}`),
        h('button', {
          key: 'remove',
          type: 'button',
          className: 'rd-button rd-icon-button rd-delete',
          title: `删除目标 ${item.name}`, 'aria-label': `删除目标 ${item.name}`,
          disabled: busy || corrupted !== null,
          onClick: () => void removeTarget(item.targetId),
        }, toolIcon('trash')),
      ])))

    const newTargetForm = h('div', { key: 'new-target', className: 'rd-new-target' }, [
      h('div', { key: 'row-1', className: 'rd-field-row' }, [
        h('label', { key: 'type', className: 'rd-field' }, [
          h('span', { key: 'label', className: 'rd-field-label' }, '类型'),
          h('select', {
            key: 'select',
            className: 'rd-input',
            value: targetDraft.type,
            'data-settings': 'target-type',
            onChange: (event) => { setTargetDraft({ ...targetDraft, type: event.target.value }); setHighlightedTargetId(null) },
          }, [
            ...targetTypeOptions.map((type) => h('option', { key: type, value: type }, TARGET_TYPE_LABELS[type] ?? type)),
            ...(ALL_TARGET_TYPES.includes(targetDraft.type) && targetTypeOptions.includes(targetDraft.type) === false
              ? [h('option', { key: targetDraft.type, value: targetDraft.type }, TARGET_TYPE_LABELS[targetDraft.type] ?? targetDraft.type)]
              : []),
          ]),
        ]),
        textField(targetDraft.name, (value) => { setTargetDraft({ ...targetDraft, name: value }); setHighlightedTargetId(null) }, '名称', 'name', { placeholder: '可选', dataSettings: 'target-name' }),
      ]),
      h('div', { key: 'row-2', className: 'rd-field-row' },
        (TARGET_FIELDS[targetDraft.type] ?? []).map((key) => {
          const label = TARGET_FIELD_LABELS[key] ?? key
          const placeholder = FIELD_PLACEHOLDERS[key] ?? ''
          const setValue = (value) => { setTargetDraft({ ...targetDraft, [key]: value }); setHighlightedTargetId(null) }
          if (key === 'distro') {
            const candidates = environments?.wsl?.distros ?? []
            const options = selectionOptions(candidates, targetDraft.distro)
            if (candidates.length === 0) return textField(targetDraft.distro, setValue, label, key, { placeholder: '没有可用发行版', dataSettings: 'target-distro' })
            return selectField({
              value: targetDraft.distro,
              onChange: setValue,
              label,
              key,
              options,
              placeholder,
              dataSettings: 'target-distro',
            })
          }
          if (key === 'serverId') {
            const options = dockerServerOptions(dockerServers, targetDraft.serverId).filter(id => id !== 'wslc')
            const labels = new Map(dockerServers.map(item => [item.serverId, dockerServerLabelOf(item)]))
            return h('div', { key, className: 'rd-field-row', 'data-settings': 'docker-server-row' }, [
              h('label', { key: 'field', className: 'rd-field' }, [
                h('span', { key: 'label', className: 'rd-field-label' }, label),
                h('select', {
                  key: 'select',
                  className: 'rd-input',
                  value: targetDraft.serverId,
                  disabled: dockerServersBusy === true,
                  'data-settings': 'target-serverId',
                  onChange: (event) => {
                    setValue(event.target.value)
                    setDockerServersError(null)
                  },
                }, [
                  h('option', { key: '__empty', value: '' }, placeholder),
                  windowsHost ? h('option', { key: 'wslc', value: 'wslc' }, 'WSLC') : null,
                  ...options.map(item => h('option', { key: item, value: item }, labels.get(item) ?? item)),
                ]),
              ]),
              h('button', {
                key: 'manage',
                type: 'button',
                className: 'rd-button',
                disabled: dockerServersBusy === true,
                'data-settings': 'docker-servers-manage',
                hidden: targetDraft.serverId === 'wslc',
                onClick: () => setDockerManagerOpen(true),
              }, '管理服务器'),
            ])
          }
          return textField(
            targetDraft[key],
            setValue,
            label,
            key,
            { placeholder, dataSettings: `target-${key}` },
          )
        })),
      (() => {
        const duplicate = targetDuplicateOf(targets, targetDraft)
        if (duplicate === null) return null
        return h('div', { key: 'duplicate', className: 'rd-warn', role: 'alert', 'data-settings': 'target-duplicate' },
          `已存在相同的目标：${duplicate.name ?? duplicate.targetId}`)
      })(),
      dockerServersError === null ? null : h('div', { key: 'docker-servers-error', className: 'rd-warn', role: 'alert', 'data-settings': 'docker-servers-error' }, dockerServersError),
      targetFormError === null ? null : h('div', { key: 'target-error', className: 'rd-warn', role: 'alert', 'data-settings': 'target-form-error' }, targetFormError),
      h('div', { key: 'row-3', className: 'rd-field-row' }, [
        h('button', {
          key: 'create',
          type: 'button',
          className: 'rd-button rd-button-primary',
          disabled: busy || corrupted !== null,
          onClick: () => { setHighlightedTargetId(null); void saveTarget() },
        }, toolIcon('add'), '新建目标'),
      ]),
    ])

    // SDK 行的环境显示名:targetId 为空即本机;环境已删除时如实显示原始 ID
    const envLabelOf = (targetId) => {
      const id = targetId === null || targetId === undefined ? '' : String(targetId).trim()
      if (id === '') return LOCAL_ENV_LABEL
      return targets.find((item) => item.targetId === id)?.name ?? id
    }

    const sdkRows = sdks.length === 0 ? h('div', { key: 'sdks', className: 'rd-empty' }, '还没有 SDK 条目') : h('ul', { key: 'sdks', className: 'rd-settings-list' },
      sdks.map((item) => h('li', { key: item.id, className: 'rd-settings-item' }, [
        h('span', { key: 'name', className: 'rd-settings-name', title: item.bin }, `${envLabelOf(item.targetId)} · ${item.bin}`),
        item.isDefault ? h('span', { key: 'default', className: 'rd-settings-tag' }, '默认') : null,
        h('span', { key: 'state', className: 'rd-settings-tag' }, item.available ? '可用' : item.reason ?? '不可用'),
        h('div', { key: 'actions', className: 'rd-row__actions' }, [
          item.isDefault ? null : h('button', {
            key: 'default-action',
            type: 'button',
            className: 'rd-button rd-icon-button',
            title: `将 ${item.label} 设为默认`, 'aria-label': `将 ${item.label} 设为默认`,
            disabled: busy,
            onClick: () => void makeDefaultSdk(item),
          }, toolIcon('star')),
          h('button', {
            key: 'remove',
            type: 'button',
            className: 'rd-button rd-icon-button rd-delete',
            title: `删除 SDK ${item.label}`, 'aria-label': `删除 SDK ${item.label}`,
            disabled: busy,
            onClick: () => void removeSdk(item.id),
          }, toolIcon('trash')),
        ]),
      ])))

    const newSdkForm = h('div', { key: 'new-sdk', className: 'rd-new-target' }, [
      h('div', { key: 'row-1', className: 'rd-field-row' }, [
        textField(sdkDraft.id, (value) => setSdkDraft({ ...sdkDraft, id: value }), '条目 ID', 'sdk-id', { placeholder: '如 node-22', dataSettings: 'sdk-id' }),
        selectField({
          value: sdkDraft.type,
          onChange: (value) => setSdkDraft({ ...sdkDraft, type: value }),
          label: '类型',
          key: 'sdk-type',
          options: sdkTypeOptions(sdks, sdkDraft.type, sdkProfiles ?? []),
          optionName: id => sdkProfiles?.find(item => item.id === id)?.name,
          placeholder: 'generic',
          dataSettings: 'sdk-type',
        }),
      ]),
      h('div', { key: 'row-2', className: 'rd-field-row' }, [
        textField(sdkDraft.label, (value) => setSdkDraft({ ...sdkDraft, label: value }), '显示名称', 'sdk-label', { placeholder: '留空用条目 ID', dataSettings: 'sdk-label' }),
        textField(sdkDraft.bin, (value) => {
          setSdkBinTouched(true)
          setSdkDraft({ ...sdkDraft, bin: value })
        }, 'bin 目录', 'sdk-bin', { placeholder: '如 /usr/local/bin', dataSettings: 'sdk-bin' }),
        selectField({
          value: sdkDraft.targetId,
          onChange: (value) => setSdkDraft({ ...sdkDraft, targetId: value }),
          label: '所属运行环境',
          key: 'sdk-targetId',
          options: selectionOptions(targets.map((item) => item.targetId), sdkDraft.targetId),
          placeholder: LOCAL_ENV_LABEL,
          dataSettings: 'sdk-targetId',
        }),
      ]),
      sdkFormError === null ? null : h('div', { key: 'sdk-error', className: 'rd-warn', role: 'alert', 'data-settings': 'sdk-form-error' }, sdkFormError),
      pendingSdkDelete === null ? null : h('div', { key: 'sdk-confirm', className: 'rd-confirm', role: 'alertdialog', 'aria-label': '删除 SDK', 'data-settings': 'sdk-delete-confirm',
        onKeyDown: event => {
          if (event.key !== 'Escape' || busy || event.isComposing) return
          event.preventDefault()
          event.stopPropagation()
          setPendingSdkDelete(null)
          setSdkFormError(null)
        },
      },
        h('div', { className: 'rd-confirm__text' }, `确认删除 SDK「${pendingSdkDelete.sdkId}」？`),
        h('div', { className: 'rd-confirm__note' }, '以下目标立即变为不可运行,不会自动改绑:'),
        h('ul', { className: 'rd-confirm__note' }, pendingSdkDelete.references.map((item) => h('li', { key: item.targetId }, item.name))),
        h('div', { className: 'rd-confirm__actions' }, [
          h('button', {
            key: 'delete',
            type: 'button',
            className: 'rd-button rd-button-primary',
            disabled: busy,
            'data-settings': 'sdk-delete-force',
            onClick: () => void forceRemoveSdk(),
          }, '确认删除'),
          h('button', {
            key: 'cancel', autoFocus: true,
            type: 'button',
            className: 'rd-button',
            disabled: busy,
            onClick: () => { setPendingSdkDelete(null); setSdkFormError(null) },
          }, '取消'),
        ])),
      h('div', { key: 'row-3', className: 'rd-field-row' }, [
        h('button', {
          key: 'save',
          type: 'button',
          className: 'rd-button rd-button-primary',
          disabled: busy,
          onClick: () => void saveSdk(),
        }, toolIcon('save'), '保存 SDK'),
      ]),
    ])

    const management = (listTitle, rows, formTitle, form) => h('div', { className: 'rd-settings-management' },
      h('section', { className: 'rd-settings-column' }, h('h3', { className: 'rd-settings-title' }, listTitle), rows),
      h('section', { className: 'rd-settings-column' }, h('h3', { className: 'rd-settings-title' }, formTitle), form))
    const dockerManager = dockerManagerOpen === true ? h('div', { key: 'docker-manager', className: 'rd-settings-inline-manager', 'data-settings': 'docker-manager' }, [
      h(DockerServers, {
        key: 'servers',
        servers: dockerServers,
        selectedId: targetDraft.serverId,
        onClose: () => setDockerManagerOpen(false),
        onChanged: (servers, serverId) => {
          setDockerServers(servers)
          setDockerServersLoaded(true)
          setTargetDraft(previous => ({ ...previous, serverId: serverId ?? previous.serverId }))
        },
      }),
    ]) : null
    const targetsContent = corrupted === null ? management('已有目标', targetRows ?? h('div', { className: 'rd-empty' }, '还没有执行目标'), '新建目标', newTargetForm)
      : [corrupted, targetRows ?? h('div', { className: 'rd-empty' }, '还没有执行目标')].filter(Boolean)
    const tabs = [
      { id: 'targets', label: '执行目标', content: h('div', { key: 'targets-panel', className: 'rd-settings-column' }, [targetsContent, dockerManager]) },
      { id: 'sdks', label: 'SDK', content: h('div', { className: 'rd-settings-column' },
        corrupted === null ? management('已配置的 SDK', sdkRows, '新建 SDK', newSdkForm)
          : [corrupted, sdkRows].filter(Boolean),
        h('details', { 'data-settings': 'sdk-templates' },
          h('summary', null, '管理命令模板'),
          activeTab === 'sdks' || sdkProfiles !== null ? h(ProfilesSection, { onProfiles: setSdkProfiles }) : null)) },
      { id: 'memory', label: LOG_MEMORY_TITLE, content: logMemoryBlock },
      { id: 'environment', label: '环境探测', content: environmentBlock },
    ]
    const navigate = (event, index) => {
      const count = tabs.length
      const next = { ArrowRight: (index + 1) % count, ArrowLeft: (index + count - 1) % count, Home: 0, End: count - 1 }[event.key]
      if (!Number.isInteger(next)) return
      event.preventDefault()
      setActiveTab(tabs[next].id)
      event.currentTarget.parentElement.children[next].focus()
    }
    return h('div', { className: 'rd-settings' },
      h('h2', null, '运行看板'),
      h('div', { className: 'rd-settings-tabs', role: 'tablist', 'aria-label': '运行看板设置' },
        tabs.map(({ id, label }, index) => h('button', {
          key: id, type: 'button', role: 'tab', id: `rd-tab-${id}`, className: 'rd-settings-tab',
          'aria-controls': `rd-panel-${id}`, 'aria-selected': id === activeTab, tabIndex: id === activeTab ? 0 : -1,
          onClick: () => setActiveTab(id), onKeyDown: event => navigate(event, index),
        }, toolIcon(id), label))),
      h('button', {
        type: 'button', className: 'rd-button', 'data-settings': 'settings-reload',
        onClick: () => void reloadSettings(),
      }, '重新加载'),
      pathActions,
      error === null ? null : h('div', { className: 'rd-warn', role: 'alert' }, `错误: ${error}`),
      tabs.map(({ id, content }) => h('div', {
        key: id, id: `rd-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `rd-tab-${id}`,
        className: 'rd-settings-panel', hidden: activeTab !== id, tabIndex: 0,
      }, content)),
    )
  }
}
