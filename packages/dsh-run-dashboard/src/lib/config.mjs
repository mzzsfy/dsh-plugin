// 运行配置读写与校验。位置 `<workspace>/.dsh/run/configs.json`(JSONC,允许注释)。
// 校验一律返回结构化错误 `{ path, code, message }`,不抛裸异常:路由层把错误原样回给调用方,
// 执行面在启动前把它们当成拒绝理由(执行面 strict,不做静默回落)。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { ENVIRONMENT_KINDS, KIND_DOCKER_REMOTE, KIND_WSL_BARE, isContainerKind, normalizeEnvironment } from './environment.mjs'

export const CONFIG_VERSION = '1'
export const CONFIG_RELATIVE_PATH = join('.dsh', 'run', 'configs.json')
// Windows 终端实际走得通的停止信号(PROBE P1 缺陷 2/3):SIGTERM 在 Windows PTY 上不送达,
// SIGTSTP/SIGHUP 直接抛错,SIGKILL 会被终端拒绝——只允许 SIGINT 与 KILL。
export const WIN32_STOP_SIGNALS = Object.freeze(['SIGINT', 'KILL'])
export const POSIX_STOP_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGKILL'])
export const DEFAULT_STOP_SIGNAL = 'SIGINT'
export const DEFAULT_BUILD_TIMEOUT_MS = 600000
export const DEFAULT_IS_SERVICE = true
// 启动前任务缺省超时:比 build 短一个量级,前置任务不该独占一次启动
export const DEFAULT_BEFORE_RUN_TIMEOUT_MS = 120000
export const DEFAULT_INSTANCE_LIMIT = 1
export const PORT_MAX = 65535

const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
// 运行库 id 由设置面维护,配置只引用名字
const RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u
// 配置分组标签(UI 按它分组折叠):字母数字下划线与短横,长度受 UI 列宽约束
const CONFIG_GROUP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u
const CONFIG_TYPE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/u

// 校验器会在一次请求里被反复调用(每条配置一次、整份文档再一次),所以用 test 之前必须
// 保证正则不带 g/y:两个标志位会把 lastIndex 留在正则对象上,第二次调用就从残留位置往后找
const validator = (pattern) => (value) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/gu, '')).test(value)
const isConfigId = validator(CONFIG_ID)
const isRuntimeId = validator(RUNTIME_ID)
const isEnvName = validator(ENV_NAME)

export const configPath = (workspace) => join(workspace, CONFIG_RELATIVE_PATH)

export const stopSignalsFor = (platform) => (platform === 'win32' ? WIN32_STOP_SIGNALS : POSIX_STOP_SIGNALS)

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// JSONC 转 JSON:字符串状态机扫一遍,只剥注释与尾逗号,字符串内的 // 与 , 不动
export function parseJsonc(text) {
  const source = String(text)
  let out = ''
  let i = 0
  let inString = false
  while (i < source.length) {
    const char = source[i]
    const next = source[i + 1]
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        i += 2
        continue
      }
      if (char === '"') inString = false
      i += 1
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      i += 1
      continue
    }
    if (char === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
      continue
    }
    // 尾逗号:跳过空白后紧跟 } 或 ] 的逗号直接丢弃
    if (char === ',') {
      let j = i + 1
      while (j < source.length && /\s/u.test(source[j])) j += 1
      if (source[j] === '}' || source[j] === ']') {
        i += 1
        continue
      }
    }
    out += char
    i += 1
  }
  return JSON.parse(out)
}

export function stringifyJsonc(document) {
  return `${JSON.stringify(document, null, 2)}\n`
}

const failure = (error) => ({ ok: false, error })

function validateRun(run, path, errors) {
  if (!isPlainObject(run)) {
    errors.push({ path, code: 'config/run', message: '缺少 run 段' })
    return
  }
  const hasCommand = run.command !== undefined
  const hasShell = run.shellCommand !== undefined
  if (hasCommand && hasShell) {
    errors.push({ path: `${path}.shellCommand`, code: 'config/exclusive', message: 'run.command 与 run.shellCommand 互斥' })
    return
  }
  if (!hasCommand && !hasShell) {
    errors.push({ path, code: 'config/command-missing', message: 'run 需要 command 或 shellCommand' })
    return
  }
  if (hasShell) {
    if (typeof run.shellCommand !== 'string' || run.shellCommand.trim() === '') {
      errors.push({ path: `${path}.shellCommand`, code: 'config/type', message: 'shellCommand 必须是非空字符串' })
    }
    return
  }
  if (typeof run.command !== 'string' || run.command.trim() === '') {
    errors.push({ path: `${path}.command`, code: 'config/type', message: 'command 必须是非空字符串' })
  }
  if (run.args !== undefined) {
    const valid = Array.isArray(run.args) && run.args.every((arg) => typeof arg === 'string')
    if (!valid) errors.push({ path: `${path}.args`, code: 'config/type', message: 'args 必须是字符串数组' })
  }
}

// 编译段与 run 段共用同一套命令形态:结构化 { command, args[] } 或整串 { shellCommand },互斥。
// 多一个 outputs:声明式产物列表(D10:不推导,只回显声明值),元素是相对 build cwd 的路径。
function validateBuild(build, path, errors) {
  if (!isPlainObject(build)) {
    errors.push({ path, code: 'config/type', message: 'build 必须是对象' })
    return
  }
  const hasCommand = build.command !== undefined
  const hasShell = build.shellCommand !== undefined
  if (hasCommand && hasShell) {
    errors.push({ path: `${path}.shellCommand`, code: 'config/exclusive', message: 'build.command 与 build.shellCommand 互斥' })
  } else if (!hasCommand && !hasShell) {
    errors.push({ path, code: 'config/command-missing', message: 'build 需要 command 或 shellCommand' })
  } else if (hasShell) {
    if (typeof build.shellCommand !== 'string' || build.shellCommand.trim() === '') {
      errors.push({ path: `${path}.shellCommand`, code: 'config/type', message: 'build.shellCommand 必须是非空字符串' })
    }
  } else if (typeof build.command !== 'string' || build.command.trim() === '') {
    errors.push({ path: `${path}.command`, code: 'config/type', message: 'build.command 必须是非空字符串' })
  }
  if (build.args !== undefined) {
    const valid = Array.isArray(build.args) && build.args.every((arg) => typeof arg === 'string')
    if (!valid) errors.push({ path: `${path}.args`, code: 'config/type', message: 'build.args 必须是字符串数组' })
  }
  if (build.timeoutMs !== undefined) {
    const valid = Number.isInteger(build.timeoutMs) && build.timeoutMs > 0
    if (!valid) errors.push({ path: `${path}.timeoutMs`, code: 'config/type', message: 'build.timeoutMs 必须是正整数' })
  }
  if (build.cwd !== undefined && typeof build.cwd !== 'string') {
    errors.push({ path: `${path}.cwd`, code: 'config/type', message: 'build.cwd 必须是字符串' })
  }
  if (build.outputs !== undefined) {
    const valid = Array.isArray(build.outputs) && build.outputs.every((item) => typeof item === 'string' && item.trim() !== '')
    if (!valid) errors.push({ path: `${path}.outputs`, code: 'config/type', message: 'build.outputs 必须是非空字符串数组' })
  }
  if (build.continueOnError !== undefined && typeof build.continueOnError !== 'boolean') {
    errors.push({ path: `${path}.continueOnError`, code: 'config/type', message: 'build.continueOnError 必须是布尔值' })
  }
}

// 启动前任务(IDEA Before launch tasks):命令形态与 build 相同,按数组顺序串行执行。
// 与 build 的关键差别只有一条:continueOnError 为真时失败不阻断启动。
// outputs 对前置任务没有意义,不接受;name 是可选的展示标签。其余字段与 build 共用同一套校验器。
const BEFORE_RUN_KEYS = Object.freeze(['command', 'args', 'shellCommand', 'cwd', 'timeoutMs', 'continueOnError', 'name'])

function validateBeforeRun(tasks, path, errors) {
  if (!Array.isArray(tasks)) {
    errors.push({ path, code: 'config/type', message: 'beforeRun 必须是数组' })
    return
  }
  for (const [index, task] of tasks.entries()) {
    const at = `${path}[${index}]`
    if (!isPlainObject(task)) {
      errors.push({ path: at, code: 'config/type', message: '启动前任务必须是对象' })
      continue
    }
    for (const key of Object.keys(task)) {
      if (!BEFORE_RUN_KEYS.includes(key)) {
        errors.push({ path: `${at}.${key}`, code: 'config/type', message: `启动前任务不接受字段 ${key}, 只允许 ${BEFORE_RUN_KEYS.join(' / ')}` })
      }
    }
    if (task.name !== undefined && (typeof task.name !== 'string' || task.name.trim() === '')) {
      errors.push({ path: `${at}.name`, code: 'config/type', message: '启动前任务 name 必须是非空字符串' })
    }
    validateBuild({
      command: task.command,
      args: task.args,
      shellCommand: task.shellCommand,
      cwd: task.cwd,
      timeoutMs: task.timeoutMs,
      continueOnError: task.continueOnError,
    }, at, errors)
  }
}

// 运行环境字段白名单:未列出的字段整条拒绝,避免"写了但没人读"的配置。
// 容器字段与 wsl-bare 字段合在一张表里,各自的分支再按 kind 收紧:
// image/workdir/volumes/ports/memory/host/removeOnStop/name 属于容器;distro/user/cwd 只属于 wsl-bare
const ENVIRONMENT_KEYS = Object.freeze([
  'kind', 'image', 'workdir', 'volumes', 'ports', 'memory', 'env', 'host', 'removeOnStop', 'name', 'distro', 'user', 'cwd',
])
// local 与 wsl-bare 都不消费容器字段:wsl-bare 用发行版里已装的工具链,没有镜像、挂载、内存与端口概念
const CONTAINER_ONLY_KEYS = Object.freeze(['image', 'workdir', 'volumes', 'ports', 'memory', 'host', 'removeOnStop', 'name'])
// wsl-bare 专属字段(容器环境与本地环境里写了没人读)
const BARE_ONLY_KEYS = Object.freeze(['distro', 'user', 'cwd'])
// 容器路径必须是绝对路径;挂载目标与工作目录都在容器内,不是宿主路径
const CONTAINER_ABSOLUTE = /^\/[^/]/u
// 远端 docker 的主机地址只认 ssh 语义:本机的 docker CLI 不是运行前提,见 environment.mjs 的 parseSshHost
const SSH_HOST_ADDRESS = /^(ssh:\/\/)?([A-Za-z0-9_][A-Za-z0-9._-]*@)?[A-Za-z0-9_][A-Za-z0-9._-]*(:\d{1,5})?$/u
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const WSL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const WSL_USER = /^[A-Za-z_][A-Za-z0-9._-]*\$?$/u

function validateEnvironment(environment, path, errors) {
  if (!isPlainObject(environment)) {
    errors.push({ path, code: 'config/type', message: 'environment 必须是对象' })
    return
  }
  for (const key of Object.keys(environment)) {
    if (!ENVIRONMENT_KEYS.includes(key)) {
      errors.push({ path: `${path}.${key}`, code: 'config/type', message: `运行环境不接受字段 ${key}, 只允许 ${ENVIRONMENT_KEYS.join(' / ')}` })
    }
  }
  if (!ENVIRONMENT_KINDS.includes(environment.kind)) {
    errors.push({ path: `${path}.kind`, code: 'config/environment-kind', message: `kind 只允许 ${ENVIRONMENT_KINDS.join(' / ')}` })
    return
  }
  if (environment.kind === KIND_WSL_BARE) {
    validateBareEnvironment(environment, path, errors)
    return
  }
  // 本地环境不消费容器字段与 wsl-bare 字段:写了也是无效配置,当场指出而不是运行时静默忽略
  if (!isContainerKind(environment.kind)) {
    const stray = [...CONTAINER_ONLY_KEYS, ...BARE_ONLY_KEYS].filter((key) => environment[key] !== undefined)
    if (stray.length > 0) {
      errors.push({ path: `${path}.${stray[0]}`, code: 'config/environment-kind', message: `kind=local 不接受 ${stray.join(' / ')}` })
    }
    return
  }
  // distro/user/cwd 是 wsl-bare 的字段:容器环境里写了没人读
  const wslOnly = BARE_ONLY_KEYS.filter((key) => environment[key] !== undefined)
  if (wslOnly.length > 0) {
    errors.push({ path: `${path}.${wslOnly[0]}`, code: 'config/environment-field', message: `kind=${environment.kind} 不接受 wsl-bare 字段 ${wslOnly.join(' / ')}` })
  }
  if (typeof environment.image !== 'string' || environment.image.trim() === '') {
    errors.push({ path: `${path}.image`, code: 'config/type', message: `${environment.kind} 环境必须声明 image` })
  }
  if (environment.workdir !== undefined && !(typeof environment.workdir === 'string' && CONTAINER_ABSOLUTE.test(environment.workdir))) {
    errors.push({ path: `${path}.workdir`, code: 'config/type', message: 'workdir 必须是容器内绝对路径(如 /src)' })
  }
  if (environment.volumes !== undefined) {
    const valid = Array.isArray(environment.volumes) && environment.volumes.every((volume) => isPlainObject(volume)
      && typeof volume.host === 'string'
      && typeof volume.container === 'string'
      && CONTAINER_ABSOLUTE.test(volume.container)
      && (volume.readonly === undefined || typeof volume.readonly === 'boolean'))
    if (!valid) {
      errors.push({ path: `${path}.volumes`, code: 'config/type', message: 'volumes 每项须为 { host, container, readonly? }, container 是容器内绝对路径' })
    }
  }
  if (environment.ports !== undefined) {
    const valid = Array.isArray(environment.ports) && environment.ports.every((port) => isPlainObject(port)
      && Number.isInteger(port.host) && Number.isInteger(port.container)
      && port.host > 0 && port.host <= PORT_MAX && port.container > 0 && port.container <= PORT_MAX)
    if (!valid) errors.push({ path: `${path}.ports`, code: 'config/type', message: `ports 每项须为 { host, container }, 端口取 1-${PORT_MAX}` })
  }
  if (environment.memory !== undefined && (typeof environment.memory !== 'string' || environment.memory.trim() === '')) {
    errors.push({ path: `${path}.memory`, code: 'config/type', message: 'memory 必须是非空字符串(如 400m)' })
  }
  if (environment.env !== undefined) {
    const valid = isPlainObject(environment.env)
      && Object.entries(environment.env).every(([key, value]) => isEnvName(key) && typeof value === 'string')
    if (!valid) errors.push({ path: `${path}.env`, code: 'config/type', message: 'environment.env 必须是字符串键值对' })
  }
  // 容器名是停止时清容的唯一凭据:不受约束的名字会把 `docker rm -f` 指向别人的容器。
  // 空串按"没声明"处理:归一后的容器环境恒带 name 字段(缺省空串),落盘再读回来不能因此不合法
  if (environment.name !== undefined && environment.name !== ''
    && !(typeof environment.name === 'string' && CONTAINER_NAME.test(environment.name))) {
    errors.push({ path: `${path}.name`, code: 'config/type', message: 'name 必须是 1-64 位字母数字或 _ . -(以字母数字开头), 缺省按实例 id 生成' })
  }
  // 只有远程环境消费 host;挂载源是远程主机上的路径,与宿主路径没有换算关系。
  // 空串按"没声明"处理:归一后的容器环境恒带 host 字段(缺省空串),落盘再读回来不能因此不合法
  if (environment.kind === KIND_DOCKER_REMOTE) {
    if (!(typeof environment.host === 'string' && SSH_HOST_ADDRESS.test(environment.host))) {
      errors.push({ path: `${path}.host`, code: 'config/environment-host', message: 'docker-remote 必须声明 ssh 主机地址(ssh://user@server 或 user@server[:端口]): 命令经 ssh 在远端执行 docker' })
    }
  } else if (environment.host !== undefined && environment.host !== '') {
    errors.push({ path: `${path}.host`, code: 'config/environment-host', message: `kind=${environment.kind} 不消费 host, 只有 docker-remote 需要` })
  }
  if (environment.removeOnStop !== undefined && typeof environment.removeOnStop !== 'boolean') {
    errors.push({ path: `${path}.removeOnStop`, code: 'config/type', message: 'removeOnStop 必须是布尔值' })
  }
}

/**
 * wsl-bare 的字段面:distro / user / cwd / env 四项,没有容器概念。
 * 出现 image / memory / volumes / ports(以及 workdir / host / removeOnStop)是配置错误而不是被忽略:
 * 裸机 run 用发行版里已装的工具链,宿主文件在 /mnt/<盘符> 下天然可见,写这些东西的人一定是把它当容器用了。
 */
function validateBareEnvironment(environment, path, errors) {
  const stray = CONTAINER_ONLY_KEYS.filter((key) => environment[key] !== undefined)
  if (stray.length > 0) {
    errors.push({
      path: `${path}.${stray[0]}`,
      code: 'config/environment-field',
      message: `kind=wsl-bare 是发行版裸机 run, 不接受容器字段 ${stray.join(' / ')}`,
    })
  }
  // distro / user / cwd 同样是"非空才校验":归一后的环境恒带这三个字段(缺省空串),落盘再读回来必须仍然合法
  for (const key of ['distro', 'user', 'cwd']) {
    if (environment[key] !== undefined && typeof environment[key] !== 'string') {
      errors.push({ path: `${path}.${key}`, code: 'config/type', message: `${key} 必须是字符串` })
    }
  }
  if (typeof environment.distro === 'string' && environment.distro.trim() !== '' && !WSL_NAME.test(environment.distro.trim())) {
    errors.push({ path: `${path}.distro`, code: 'config/environment-distro', message: 'distro 必须是 wsl -l -q 里的发行版名(字母数字与 . _ -)' })
  }
  if (typeof environment.user === 'string' && environment.user.trim() !== '' && !WSL_USER.test(environment.user.trim())) {
    errors.push({ path: `${path}.user`, code: 'config/environment-user', message: 'user 必须是 Linux 用户名(字母数字与 . _ -), 不接受以 - 开头' })
  }
  // cwd 是发行版内工作目录:接受 /home/... 这类 Linux 绝对路径,也接受 Windows 盘符路径(启动时映射成 /mnt/<盘符>/...)
  if (typeof environment.cwd === 'string' && environment.cwd.trim() !== '') {
    const cwd = environment.cwd.trim()
    const linux = cwd.startsWith('/')
    const drive = /^[A-Za-z]:[\\/]/u.test(cwd)
    const unc = /^[\\/]{2,}/u.test(cwd)
    if (unc) {
      errors.push({ path: `${path}.cwd`, code: 'config/environment-path', message: 'cwd 不能是 UNC 路径: WSL 里没有自然映射' })
    } else if (!linux && !drive) {
      errors.push({ path: `${path}.cwd`, code: 'config/environment-path', message: 'cwd 必须是发行版内绝对路径(/home/user/app)或 Windows 盘符路径(C:\\work)' })
    }
  }
  if (environment.env !== undefined) {
    const valid = isPlainObject(environment.env)
      && Object.entries(environment.env).every(([key, value]) => isEnvName(key) && typeof value === 'string')
    if (!valid) errors.push({ path: `${path}.env`, code: 'config/type', message: 'environment.env 必须是字符串键值对' })
  }
}

export function validateConfiguration(entry, { platform = process.platform, index = 0 } = {}) {
  const path = `configurations[${index}]`
  const errors = []
  if (!isPlainObject(entry)) {
    return failure({ path, code: 'config/type', message: '配置项必须是对象' })
  }
  if (typeof entry.id !== 'string' || !isConfigId(entry.id)) {
    errors.push({ path: `${path}.id`, code: 'config/id', message: 'id 必须匹配 [A-Za-z0-9][A-Za-z0-9._:-]*' })
  }
  if (entry.name !== undefined && typeof entry.name !== 'string') {
    errors.push({ path: `${path}.name`, code: 'config/type', message: 'name 必须是字符串' })
  }
  if (entry.cwd !== undefined && typeof entry.cwd !== 'string') {
    errors.push({ path: `${path}.cwd`, code: 'config/type', message: 'cwd 必须是字符串' })
  }
  if (entry.group !== undefined && (typeof entry.group !== 'string' || !CONFIG_GROUP.test(entry.group))) {
    errors.push({ path: `${path}.group`, code: 'config/type', message: 'group 必须匹配 [A-Za-z0-9][A-Za-z0-9._-]{0,31}' })
  }
  if (entry.type !== undefined && (typeof entry.type !== 'string' || !CONFIG_TYPE.test(entry.type))) {
    errors.push({ path: `${path}.type`, code: 'config/type', message: 'type 必须匹配 [A-Za-z][A-Za-z0-9-]{0,31}' })
  }
  if (entry.instanceLimit !== undefined) {
    const valid = Number.isInteger(entry.instanceLimit) && entry.instanceLimit > 0
    if (!valid) errors.push({ path: `${path}.instanceLimit`, code: 'config/type', message: 'instanceLimit 必须是正整数' })
  }
  if (entry.env !== undefined) {
    const valid = isPlainObject(entry.env)
      && Object.entries(entry.env).every(([key, value]) => isEnvName(key) && (typeof value === 'string' || typeof value === 'number'))
    if (!valid) errors.push({ path: `${path}.env`, code: 'config/type', message: 'env 必须是字符串键值对(值可为字符串或数字)' })
  }
  if (entry.runtime !== undefined && (typeof entry.runtime !== 'string' || !isRuntimeId(entry.runtime))) {
    errors.push({ path: `${path}.runtime`, code: 'config/type', message: 'runtime 必须是运行库 id' })
  }
  if (entry.mainClass !== undefined && (typeof entry.mainClass !== 'string' || entry.mainClass.trim() === '')) {
    errors.push({ path: `${path}.mainClass`, code: 'config/type', message: 'mainClass 必须是非空字符串' })
  }
  if (entry.readyPattern !== undefined) {
    if (typeof entry.readyPattern !== 'string') {
      errors.push({ path: `${path}.readyPattern`, code: 'config/type', message: 'readyPattern 必须是字符串' })
    } else {
      try {
        new RegExp(entry.readyPattern)
      } catch (error) {
        errors.push({ path: `${path}.readyPattern`, code: 'config/regex', message: `readyPattern 不是合法正则: ${String(error.message)}` })
      }
    }
  }
  if (entry.isService !== undefined && typeof entry.isService !== 'boolean') {
    errors.push({ path: `${path}.isService`, code: 'config/type', message: 'isService 必须是布尔值' })
  }
  if (entry.stopSignal !== undefined) {
    const allowed = stopSignalsFor(platform)
    if (typeof entry.stopSignal !== 'string' || !allowed.includes(entry.stopSignal)) {
      errors.push({
        path: `${path}.stopSignal`,
        code: 'config/stop-signal',
        message: `stopSignal ${JSON.stringify(entry.stopSignal)} 在 ${platform} 上不可用, 只允许 ${allowed.join(' / ')}`,
      })
    }
  }
  if (entry.build !== undefined && entry.build !== null) validateBuild(entry.build, `${path}.build`, errors)
  if (entry.beforeRun !== undefined && entry.beforeRun !== null) validateBeforeRun(entry.beforeRun, `${path}.beforeRun`, errors)
  if (entry.environment !== undefined) validateEnvironment(entry.environment, `${path}.environment`, errors)
  validateRun(entry.run, `${path}.run`, errors)

  if (errors.length > 0) return failure(errors[0])
  // 只回填默认值,不删未知字段(未知字段留给后续里程碑解释)
  const normalized = {
    ...entry,
    name: entry.name ?? entry.id,
    stopSignal: entry.stopSignal ?? DEFAULT_STOP_SIGNAL,
    isService: entry.isService ?? DEFAULT_IS_SERVICE,
    instanceLimit: entry.instanceLimit ?? DEFAULT_INSTANCE_LIMIT,
    environment: normalizeEnvironment(entry.environment),
    build: entry.build == null ? null : normalizeBuild(entry.build),
    beforeRun: (entry.beforeRun ?? []).map((task) => normalizeBeforeRun(task)),
    env: Object.fromEntries(Object.entries(entry.env ?? {}).map(([key, value]) => [key, String(value)])),
  }
  return { ok: true, value: normalized }
}

// 编译段默认值只在这一处回填:超时缺省 600000,产物缺省空列表
function normalizeBuild(build) {
  return {
    ...build,
    timeoutMs: build.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    outputs: [...(build.outputs ?? [])],
  }
}

// 前置任务默认值:超时更短,失败默认阻断(与 IDEA 的"必须成功"一致)
function normalizeBeforeRun(task) {
  return {
    ...task,
    args: task.args === undefined ? undefined : [...task.args],
    timeoutMs: task.timeoutMs ?? DEFAULT_BEFORE_RUN_TIMEOUT_MS,
    continueOnError: task.continueOnError === true,
  }
}

/**
 * 校验整份配置文档。
 * @param document - 解析后的对象
 * @param options - `{ platform }`
 * @returns `{ ok: true, value: { version, configurations } }` 或 `{ ok: false, error }`
 */
export function validateConfigDocument(document, { platform = process.platform } = {}) {
  if (!isPlainObject(document)) {
    return failure({ path: '$', code: 'config/document', message: '配置根必须是对象' })
  }
  if (document.version !== undefined && String(document.version) !== CONFIG_VERSION) {
    return failure({ path: '$.version', code: 'config/version', message: `不支持的配置版本 ${JSON.stringify(document.version)}` })
  }
  if (!Array.isArray(document.configurations)) {
    return failure({ path: '$.configurations', code: 'config/document', message: 'configurations 必须是数组' })
  }
  const seen = new Set()
  const configurations = []
  for (const [index, entry] of document.configurations.entries()) {
    const result = validateConfiguration(entry, { platform, index })
    if (!result.ok) return result
    if (seen.has(result.value.id)) {
      return failure({ path: `configurations[${index}].id`, code: 'config/duplicate', message: `配置 id 重复: ${result.value.id}` })
    }
    seen.add(result.value.id)
    configurations.push(result.value)
  }
  return { ok: true, value: { version: CONFIG_VERSION, configurations } }
}

/**
 * 读配置。文件不存在视为空配置(首次使用不是错误);其余失败(语法、校验)返回结构化错误。
 * @param workspace - 工作目录绝对路径
 */
export async function loadConfigs(workspace, { platform = process.platform, file = configPath(workspace) } = {}) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, value: { version: CONFIG_VERSION, configurations: [] }, path: file, exists: false }
    }
    return failure({ path: file, code: 'config/read', message: `读取配置失败: ${String(error && error.message || error)}` })
  }
  let parsed
  try {
    parsed = parseJsonc(text)
  } catch (error) {
    return failure({ path: file, code: 'config/syntax', message: `配置不是合法 JSONC: ${String(error && error.message || error)}` })
  }
  const validated = validateConfigDocument(parsed, { platform })
  if (!validated.ok) return failure({ ...validated.error, path: `${file} ${validated.error.path}` })
  return { ok: true, value: validated.value, path: file, exists: true }
}

// 先写临时文件再改名:读方永远看不到半份配置
export async function saveConfigs(workspace, document, { platform = process.platform, file = configPath(workspace) } = {}) {
  const validated = validateConfigDocument(document, { platform })
  if (!validated.ok) return validated
  const temporary = `${file}.tmp`
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(temporary, stringifyJsonc(validated.value), 'utf8')
    await rename(temporary, file)
  } catch (error) {
    return failure({ path: file, code: 'config/write', message: `写入配置失败: ${String(error && error.message || error)}` })
  }
  return { ok: true, value: validated.value, path: file }
}

export const findConfiguration = (document, configId) =>
  document.configurations.find((configuration) => configuration.id === configId)
