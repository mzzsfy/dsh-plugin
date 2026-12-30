// 执行通道:把一条命令送进目标环境。第 4 节的唯一出处。
//
// 各类目标最后都归结为「在某个承载里跑一条命令」:
//   local       —— 宿主 subprocess 直接起进程
//   wsl-bare    —— wsl.exe -d <distro> sh -lc <cmd>
//   wslc        —— wslc run --rm --memory <m> <image> sh -lc <cmd>
//   docker-local —— docker --host <本机端点> run ...
//   docker-wsl   —— 在指定 WSL 发行版内调用 Docker
//   docker-remote —— ssh <host> docker run --rm <image> sh -lc <cmd>
//
// 各段怎么拼(管道、重定向、&&)交给目标内的外壳;args 按目标自己的引号规则转义后追加。
// 标准输入一律接空,不分配伪终端。

import { statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

import { TARGET_REQUIRED, validDockerDistro } from './settings.mjs'
import { validImage } from '../model/container-image.js'
import { sdkProfileOf, syncTargetError } from '../model/sdk-profile.js'
import { localEngineArgv, localEngineEnv, wslDockerRun } from './local-engine.mjs'
import { serverIdOf, validHost } from './docker-servers.mjs'
import { sshArgv } from './ssh.mjs'
import { sshHostControl, sshHostRun } from './ssh-host.mjs'
import { posixQuote } from './posix-quote.mjs'

// 容器类目标默认内存上限:构建与服务够用,又不至于把持有机拖垮
export const CONTAINER_MEMORY = '1g'
// 容器类目标的工作目录在镜像内,统一落在挂载点上
export const CONTAINER_WORK_ROOT = '/work'
export const supportsWslHost = (platform = process.platform) => platform === 'win32'
export const requiresWindows = type => ['wsl-bare', 'wslc', 'docker-wsl'].includes(type)
// 容器内日志根目录固定，挂载到引擎所在主机的日志目录。
export const CONTAINER_LOG_ROOT = '/var/log/dsh-run'
// SSH 远端与非 Windows 宿主的挂载源。Windows 由服务传入带盘符的目录。
export const CONTAINER_LOG_HOST_DIR = '/var/log/dsh-run'

// `target/unavailable` 的三种 reason(第 12 节封闭清单)。
// 承载参数缺项说明这条目标不是能用的目标,按占位目标处理:它不可运行,也不回落到别的目标
export const TARGET_UNAVAILABLE_REASON = Object.freeze({
  DELETED: 'target-deleted',
  SDK: 'sdk-unavailable',
  PLACEHOLDER: 'placeholder',
})

// 未落实的占位目标不能用于启动。
export const PLACEHOLDER_ID_PREFIXES = Object.freeze(['placeholder-', '__placeholder__'])

export const isPlaceholderTargetId = (targetId) =>
  typeof targetId === 'string' && PLACEHOLDER_ID_PREFIXES.some((prefix) => targetId.startsWith(prefix))

/**
 * 目标是否可用于启动。返回 {ok:true, target, sdk?} 或 {ok:false, reason, target?}
 *
 * 未选择环境使用本机；显式选择的目标不可用时绝不回落到本机。
 */
export function resolveTarget(settings, targetId, instanceId = null) {
  if (targetId === null || targetId === undefined || targetId === '') {
    // 没有选择目标:按不绑 SDK 的 local 跑。本地 shell 就是它的工具链,
    // SDK 绑定只在用户显式选了一个 local 目标时才有意义
    const target = { targetId: null, type: 'local', name: 'local', sdkId: null }
    return instanceId ? resolveLocalSdk(settings, target, instanceId) : { ok: true, target }
  }
  if (isPlaceholderTargetId(targetId)) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.PLACEHOLDER }
  const listed = (settings?.targets ?? []).find((item) => item.targetId === targetId)
  // 勾选「作为运行目标」的 SSH 连接本身就是环境:环境 ID 即 serverId
  const sshServer = listed === undefined
    ? (settings?.dockerServers ?? []).find((item) => item?.asEnvironment === true && serverIdOf(item) === targetId)
    : undefined
  const target = listed ?? (sshServer === undefined
    ? undefined
    : { targetId: serverIdOf(sshServer), type: 'ssh', name: sshServer.name || sshServer.sshHost, serverId: serverIdOf(sshServer), sshHost: sshServer.sshHost, server: sshServer })
  if (target === undefined) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.DELETED }

  // 每种类型都有必填参数:缺一个就不是能用的目标,不能带着空字段去拉起
  const missing = TARGET_REQUIRED[target.type] ?? []
  for (const key of missing) {
    const value = target[key]
    if (key === 'image' ? !validImage(value) : typeof value !== 'string' || value.trim() === '') {
      return { ok: false, reason: TARGET_UNAVAILABLE_REASON.PLACEHOLDER, target, field: key }
    }
  }

  if (target.type === 'docker-wsl' && !validDockerDistro(target.distro)) {
    return { ok: false, reason: TARGET_UNAVAILABLE_REASON.PLACEHOLDER, target, field: 'distro' }
  }
  // SSH 环境只由勾选作为运行目标的连接派生:找不到该连接即不可用
  if (target.type === 'ssh') {
    const server = target.server ?? (target.serverId ? settings?.dockerServers?.find(item => serverIdOf(item) === target.serverId) : null)
    if (!server || server.asEnvironment !== true) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.PLACEHOLDER }
    return { ok: true, target: { ...target, server } }
  }
  if (target.type === 'docker-remote') {
    const server = target.serverId ? settings.dockerServers?.find(item => serverIdOf(item) === target.serverId) : null
    if ((target.serverId && (!server || server.sshHost !== target.sshHost)) || !validHost(target.sshHost)) {
      return { ok: false, reason: TARGET_UNAVAILABLE_REASON.PLACEHOLDER }
    }
    if (server) return { ok: true, target: { ...target, server } }
  }
  if (target.type !== 'local') return { ok: true, target }

  // 显式本机目标不绑 SDK 是合法配置:用本机系统环境;绑定了不存在的 SDK 仍拒绝
  return resolveLocalSdk(settings, target, instanceId || target.sdkId)
}

function resolveLocalSdk(settings, target, sdkId) {
  if (sdkId === null || sdkId === undefined || sdkId === '') return { ok: true, target, sdk: null }
  const sdk = (settings.sdks ?? []).find((item) => item.sdkId === sdkId)
  if (!sdk || (sdk.targetId && sdk.targetId !== target.targetId)) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK, target }
  if (typeof sdk.binDir !== 'string' || sdk.binDir.trim() === '') return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK, target, sdk }
  // bin 目录不存在是「此刻不可用」:用户装好之后同一个条目自动可用
  try {
    if (statSync(sdk.binDir).isDirectory()) return { ok: true, target, sdk }
  } catch { /* 不存在或无权读取均不可用 */ }
  return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK, target, sdk }
}

// 安装实例决定唯一环境；只有系统命令直接指定环境。
export function resolveConfigTarget(settings, config, hostPlatform = process.platform) {
  const instance = config.sdkId ? settings?.sdks?.find(item => item.sdkId === config.sdkId) : null
  if (config.sdkId && !instance) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK }
  const targetId = instance ? instance.targetId ?? null : config.targetId
  const resolved = resolveTarget(settings, targetId, config.sdkId)
  const sdk = instance ?? resolved.sdk
  if (sdk && config.sdkProfileId && sdk.type !== config.sdkProfileId) return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK }
  if (resolved.ok && config.sdkProfileId && resolved.target.type !== 'local') {
    const reason = syncTargetError(sdkProfileOf(settings, config.sdkProfileId), resolved.target)
    if (reason) return { ok: false, reason, target: resolved.target }
  }
  if (!supportsWslHost(hostPlatform) && requiresWindows(resolved.target?.type)) {
    return { ok: false, reason: 'platform-unsupported', target: resolved.target }
  }
  if (!resolved.ok || !instance || resolved.target.type === 'local') return resolved
  if (!validEnvironmentBin(instance.binDir)) {
    return { ok: false, reason: TARGET_UNAVAILABLE_REASON.SDK, target: resolved.target }
  }
  return { ...resolved, sdk: instance }
}

export const validEnvironmentBin = path => typeof path === 'string' && path.startsWith('/') && !/[\0\r\n:]/.test(path)

// 单参数转义:POSIX 用单引号包,内部的单引号折成 '\''
export { posixQuote }

export const cmdQuote = (value) => {
  const text = String(value).replace(/%/g, '%%')
  if (text === '') return '""'
  const escaped = text.replaceAll('"', '""')
  if (/[\s"&|<>^()%!,;=]/.test(text) === false) return escaped
  return `"${escaped}"`
}

/**
 * 把命令行与参数拼成一条 cmd 命令行。
 * args 是按参数拼的,整体包起来,里面的外壳特殊字符不会被展开。
 */
export function composeWindowsCommand(command, args) {
  const list = Array.isArray(args) ? args : []
  if (list.length === 0) return command
  return `${command} ${list.map(cmdQuote).join(' ')}`
}

/**
 * Windows 本地目标的启动方式:把命令行写进一个临时 .cmd 文件,再让 cmd 执行这个文件。
 *
 * 为什么不用 `cmd /c <整条命令行>`:宿主 spawn 不支持 windowsVerbatimArguments,
 * Node 会把参数里的双引号重写成 \" ,而 cmd 不认反斜杠转义——实测
 * `node -e "process.exit(7)"` 的退出码恒为 0,而 failed-exit / failed-build 全靠退出码判定。
 * 走文件时 cmd 只收到一个不含引号与特殊字符的路径,重写与否都不影响,
 * 管道、重定向、&& 与引号规则全部保留,退出码如实是最后一条命令的。
 */
// 关掉回显;preamble 只放必须在业务命令之前完成的启动记录,命令行本身原样执行
export function windowsScriptOf(composed, preamble = null) {
  return `@echo off\r\n${preamble === null ? '' : `${preamble}\r\n`}${composed}\r\n`
}

/**
 * 把命令行与参数拼成一条完整命令。
 * command 是完整命令行,args 是参数(整体包起来,不展开)。
 */
export function composeCommand({ command, args, platform }) {
  if (platform === 'windows') return composeWindowsCommand(command, args)
  const list = Array.isArray(args) ? args : []
  const quoted = list.map(posixQuote).join(' ')
  return quoted === '' ? command : `${command} ${quoted}`
}


/**
 * 环境变量叠加:宿主环境 → SDK env + bin 到 PATH 最前 → 配置覆盖。
 * 「同名」在 Windows 本地按不区分大小写比,POSIX 按字节比。
 */
export function mergeEnv({ base, sdk, overrides, platform }) {
  const caseInsensitive = platform === 'windows'
  const out = { ...base }
  const setKey = (source, key, value) => {
    if (caseInsensitive) {
      // 覆盖时把旧拼写从环境里删掉,只留这次的拼写
      for (const existing of Object.keys(out)) {
        if (existing !== key && existing.toLowerCase() === key.toLowerCase()) delete out[existing]
      }
    }
    source[key] = value
  }
  // SDK 层
  if (sdk !== undefined && sdk !== null) {
    for (const [key, value] of Object.entries(sdk.env ?? {})) setKey(out, key, value)
  }
  // 配置覆盖层
  for (const [key, value] of Object.entries(overrides ?? {})) setKey(out, key, String(value))
  // 最后一步:绑定的 SDK bin 目录前置到最终 PATH 最前面,不会被上面两层覆盖掉
  if (sdk !== undefined && sdk !== null && typeof sdk.binDir === 'string' && sdk.binDir !== '') {
    const pathKey = caseInsensitive
      ? (Object.keys(out).find((key) => key.toLowerCase() === 'path') ?? 'PATH')
      : 'PATH'
    const current = out[pathKey] ?? ''
    out[pathKey] = current === '' ? sdk.binDir : `${sdk.binDir}${platform === 'windows' ? ';' : ':'}${current}`
  }
  return out
}

/**
 * 组装一次拉起所需的调用描述。
 * @returns {kind:'direct', argv, env, cwd} 或 {kind:'carrier', argv, env, cwd}
 *
 * `instance` 是这次启动的承载实例标识,每次启动唯一生成(见 targets 里的 newCarrierInstance)。
 * 共享标识不等于共享容器；跨步骤文件由挂载目录保留。
 */
// cwd 是这次启动的运行路径:宿主/承载内的工作目录,由启动时指定(配置的 options.cwd 或启动参数),
// 不属于目标定义。targetCwd 是远端/容器目标在目标环境内的已解析工作目录(见 remote-project.mjs)。
export function buildInvocation({ target, sdk, composed, cwd, hostWorkspace, envOverrides, platform, hostEnv, instance, containerTag, runId, targetCwd, mountRoot, projectId, containerLogHostDir = CONTAINER_LOG_HOST_DIR }) {
  if (target.type === 'local') {
    const env = mergeEnv({ base: hostEnv, sdk, overrides: envOverrides, platform })
    if (platform === 'windows') {
      // 命令行交给 cmd 解释,管道、重定向、&& 都能用。
      // 传参经临时脚本,理由见 windowsScriptOf。
      return { kind: 'windows-script', composed, env, cwd }
    }
    return { kind: 'direct', argv: ['sh', '-lc', composed], env, cwd }
  }
  // 承载类:宿主侧仍要带宿主环境,否则连 wslc / docker / ssh 本身都找不到
  const hostEnvForCarrier = { ...hostEnv }
  const inner = sdk?.binDir ? `export PATH=${posixQuote(sdk.binDir)}:"$PATH"; ${composed}` : composed
  const taskEnv = { ...sdk?.env, ...envOverrides }
  const hostCwd = typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  const carrier = typeof instance === 'string' && instance !== '' ? instance : runId
  if (target.type === 'ssh') {
    const command = sshHostRun({ instance: carrier, cwd: targetCwd, composed, env: taskEnv, binDir: sdk?.binDir })
    return remoteInvocation(target, command, hostEnvForCarrier)
  }
  if (target.type === 'wsl-bare') {
    const argv = ['wsl.exe', '-d', target.distro, '--cd', targetCwd]
    if (typeof target.user === 'string' && target.user !== '') argv.push('-u', target.user)
    const { exports } = carrierEnvArgs(taskEnv, target.type, hostEnvForCarrier)
    argv.push('--exec', 'sh', '-lc', exports + inner)
    return { kind: 'carrier', argv, env: hostEnvForCarrier, cwd: hostCwd }
  }
  const mountAt = mountRoot ?? targetCwd
  const carried = ['--rm', '--memory', CONTAINER_MEMORY, '--name', containerNameOf(carrier ?? ''),
    '--label', `${CONTAINER_LABEL}=${containerTag ?? newCarrierInstance()}`,
    ...dockerExtraArgs(target)]
  const command = ['-w', targetCwd, target.image, 'sh', '-lc', inner]
  if (target.type !== 'docker-remote') {
    const hostPlatform = platform === 'windows' ? 'win32' : platform ?? process.platform
    const engineEnv = localEngineEnv(target, hostEnvForCarrier, { managed: true })
    const env = { ...engineEnv }
    const { flags, exports } = carrierEnvArgs(taskEnv, target.type, env)
    carried.push(...flags)
    command[command.length - 1] = exports + inner
    const source = hostWorkspace ?? hostCwd
    const argv = target.type === 'docker-wsl'
      ? wslDockerRun(target, [...carried, ...command], source, mountAt, containerLogHostDir, CONTAINER_LOG_ROOT)
      : localEngineArgv(target, ['run', ...carried, ...dockerVolumeArgs(target, source, mountAt), ...logMountArgs(containerLogHostDir), ...command], hostPlatform)
    return { kind: 'carrier', argv, env, cwd: hostCwd, hostPlatform, engineEnv }
  }
  // docker-remote:命令经 SSH 送到持有机,由那边的 docker 执行
  for (const [key, value] of Object.entries(taskEnv)) if (key) carried.push('-e', `${key}=${value}`)
  carried.push(...dockerVolumeArgs(target), ...logMountArgs(CONTAINER_LOG_HOST_DIR))
  if (projectId !== undefined) {
    if (!/^[0-9a-f]{32}$/.test(projectId)) throw new Error('无效的项目交付标识')
    // 交付副本挂到项目根,命令的工作目录落在根下的实际运行路径
    carried.push('--mount', `type=bind,src=/tmp/dsh-rd-project-${projectId}/files,dst=${mountAt}`)
  }
  const remote = ['docker', 'run', ...carried, ...command]
  return remoteInvocation(target, remote.map(posixQuote).join(' '), hostEnvForCarrier)
}

function remoteInvocation(target, command, hostEnvForCarrier) {
  if (target.server?.auth === 'password') return { kind: 'ssh', server: target.server, command }
  return { kind: 'carrier', argv: sshArgv(target.server ?? target, command), env: hostEnvForCarrier }
}

// 镜像和容器必须位于同一个引擎。沿用 run 的环境和 SSH 认证方式，不传容器运行参数。
export function imageInvocation(target, container, action) {
  const args = ['image', action, target.image]
  if (target.type === 'docker-remote') return remoteInvocation(target, ['docker', ...args].map(posixQuote).join(' '), container.env)
  const argv = localEngineArgv(target, args, container.hostPlatform)
  return { kind: 'carrier', argv, env: container.engineEnv ?? localEngineEnv(target, container.env, { managed: true }), cwd: container.cwd }
}

// 一次启动事务的承载实例标识:每次启动唯一生成,不复用。
// 上一轮运行遗留的承载残留不会与新一轮的承载重名,也不会抢占它
export const newCarrierInstance = () => randomUUID().replace(/-/g, '')

// 准备与主命令共用事务名，但每次创建临时容器都有自己的启动标签。
const CONTAINER_LABEL = 'dsh.run-dashboard.launch'
export const newCarrierBinding = (target, instance = newCarrierInstance()) => ({
  target, instance, containerTag: isContainerTargetType(target.type) ? newCarrierInstance() : undefined,
})

const validEnvEntry = (key, value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && !value.includes('\0')
export const wslEnvironmentValid = env => Object.entries(env ?? {}).every(([key, value]) => validEnvEntry(key, value))

// 进入 WSL 或本机容器后才还原变量，不改变宿主查找路径，也不把值写进命令行。
function carrierEnvArgs(envOverrides, type, env) {
  const flags = [], aliases = [], assignments = []
  const reserved = new Set([...Object.keys(env), ...Object.keys(envOverrides)].map(key => key.toUpperCase()))
  let index = 0
  for (const [key, value] of Object.entries(envOverrides)) {
    if (!validEnvEntry(key, value)) throw new Error('环境变量名须为有效标识符，值须为不含空字符的字符串')
    let alias
    do { alias = `DSH_RD_ENV_${index++}` } while (reserved.has(alias))
    env[alias] = value
    if (type !== 'wsl-bare') flags.push('-e', alias)
    aliases.push(alias)
    assignments.push(`${key}="$${alias}"`)
  }
  if ((type === 'docker-wsl' || type === 'wsl-bare') && aliases.length) {
    const key = Object.keys(env).find(key => key.toUpperCase() === 'WSLENV') ?? 'WSLENV'
    env[key] = aliases.map(key => `${key}/u`).join(':')
  }
  return { flags, exports: aliases.length ? `export ${assignments.join(' ')}; unset ${aliases.join(' ')}; ` : '' }
}

// 容器类目标日志目录的挂载参数:把持有机上的固定目录绑进容器的日志根目录。
// 容器内按 /var/log/dsh-run/<工作区标识>/ 写的文件落在持有机该目录下,容器重建后路径仍有效
function logMountArgs(hostDir) {
  return hostDir ? ['-v', `${hostDir}:${CONTAINER_LOG_ROOT}`] : []
}

// 工作区挂进容器:宿主机路径挂到目标环境内的运行路径(启动时指定的 cwd)
function dockerVolumeArgs(target, cwd, targetCwd) {
  const out = []
  // 工作区挂进容器:本机路径对 docker.exe 可见
  if (target.type !== 'docker-remote' && typeof cwd === 'string' && cwd !== '') out.push('-v', `${cwd}:${targetCwd}`)
  for (const volume of target.volumes ?? []) out.push('-v', volume)
  return out
}

// 容器名只用于查询，不能作为删除依据。
// 名字取承载实例标识,不取 runId——承载实例标识每次启动唯一生成,所以同一个 runId
// 第二次启动的承载与第一次不同名,上一轮没清掉的残留不会被新一轮抢占
export const CONTAINER_NAME_PREFIX = 'dsh-rd-'

export const containerNameOf = (instance) => `${CONTAINER_NAME_PREFIX}${String(instance).replace(/[^a-zA-Z0-9]/g, '').slice(0, 40)}`

const fullContainerId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)

export function stopCarrierArgv({ target, instance, containerId, force = true, hostPlatform }) {
  if (typeof instance !== 'string' || instance === '') return null
  if (target.type === 'ssh') return remoteControlArgv(target, sshHostControl(instance, force ? 'kill' : 'stop'))
  if (!fullContainerId(containerId)) return null
  if (target.type === 'docker-remote') {
    return remoteControlArgv(target, `docker rm ${force ? '-f ' : ''}${posixQuote(containerId)}`)
  }
  if (isContainerTargetType(target.type)) return localEngineArgv(target, ['rm', ...(force ? ['-f'] : []), containerId], hostPlatform)
  return null
}

// 密码 SSH 的控制通道只收短回执，不传配置、环境或健康检查日志。
const INSPECT_FORMAT = `[{"Name":{{json .Name}},"Id":{{json .Id}},"Config":{"Labels":{"${CONTAINER_LABEL}":{{json (index .Config.Labels "${CONTAINER_LABEL}")}}}},"State":{"Status":{{json .State.Status}},"Running":{{.State.Running}},"Paused":{{.State.Paused}},"Restarting":{{.State.Restarting}},"Pid":{{.State.Pid}}}}]`

export function carrierInspectArgv({ target, instance, hostPlatform }) {
  if (typeof instance !== 'string' || instance === '') return null
  if (target.type === 'ssh') return remoteControlArgv(target, sshHostControl(instance, 'inspect'))
  const name = containerNameOf(instance)
  if (target.type === 'docker-remote') {
    const format = target.server?.auth === 'password' ? ` --format ${posixQuote(INSPECT_FORMAT)}` : ''
    return remoteControlArgv(target, `docker inspect${format} ${posixQuote(name)}`)
  }
  if (isContainerTargetType(target.type)) return localEngineArgv(target, ['inspect', name], hostPlatform)
  return null
}

// 命令成功只表示查到了对象。只有本实例已退出，才允许按残留处理。
export function containerInspectState(result, binding) {
  const { instance, containerTag, containerId } = binding ?? {}
  if (typeof instance !== 'string' || !instance || typeof result?.stdout !== 'string') return 'unknown'
  let rows
  try { rows = JSON.parse(result.stdout) } catch { return 'unknown' }
  if (!Array.isArray(rows) || rows.length !== 1) return 'unknown'
  const { Name: name, State: state, Config: config, Id: id } = rows[0] ?? {}
  const expected = containerNameOf(instance)
  if (name !== `/${expected}` && name !== expected) return 'unknown'
  if (!containerTag || config?.Labels?.[CONTAINER_LABEL] !== containerTag || !fullContainerId(id)) return 'unknown'
  if (containerId !== undefined && containerId !== id) return 'unknown'
  binding.containerId = id
  if (state?.Running === true) return 'live'
  if (state?.Running !== false || state.Status !== 'exited') return 'unknown'
  const { Paused = false, Restarting = false, Pid = 0 } = state
  if (Paused !== false || Restarting !== false || Pid !== 0) return 'unknown'
  return 'dirty'
}

export const isContainerTargetType = type => ['wslc', 'docker-local', 'docker-wsl', 'docker-remote'].includes(type)

function remoteControlArgv(target, command) {
  return target.server?.auth === 'password' ? [command] : sshArgv(target.server ?? target, command)
}

// volumes 与 ports 的 docker 参数。远程目标的卷由目标自己声明,不挂宿主工作区
function dockerExtraArgs(target) {
  const out = []
  for (const port of target.ports ?? []) out.push('-p', port)
  return out
}
