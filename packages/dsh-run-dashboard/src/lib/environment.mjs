// 运行环境(纯函数层):把一条命令描述搬进容器执行所需的全部决策——可执行文件、启动描述、路径映射与可用性提示。
//
// 四种环境的边界:
//   local        宿主直接跑,行为与引入本模块之前完全一致;
//   wslc         本机 WSL 容器(docker CLI 兼容),镜像与容器都在 WSL 会话里;
//   docker-local 本机 docker CLI 引擎;
//   docker-remote 远程 docker 引擎,只经 `-H <host>` 连过去——**不上远程机器直接跑命令**,
//                 因此所有挂载与工作目录都是远程主机上的路径,不做任何本机路径换算。
//
// 安全边界(容器命令的唯一形态):
//   `<bin> run ... <image> <command> <arg>...`
//   用户命令与参数一律作为 run 之后的独立 argv 元素,由 libc 的 exec 直接送达容器进程,
//   不拼进任何 shell 字符串:分号、$()、反引号都没有第二层解析的机会。
//   代价是整串命令(shellCommand)需要一层 sh 入口:
//   `/bin/sh -c `exec "$@"` _ <命令>`——命令整体只占一个位置参数,sh 只负责把它当脚本正文执行。
import { isAbsolute, resolve } from 'node:path'

import { expandVars } from './vars.mjs'

export const KIND_LOCAL = 'local'
export const KIND_WSLC = 'wslc'
export const KIND_DOCKER_LOCAL = 'docker-local'
export const KIND_DOCKER_REMOTE = 'docker-remote'
export const ENVIRONMENT_KINDS = Object.freeze([KIND_LOCAL, KIND_WSLC, KIND_DOCKER_LOCAL, KIND_DOCKER_REMOTE])
// 容器类环境的共同形态:只是可执行文件与路径语义不同
export const CONTAINER_KINDS = Object.freeze([KIND_WSLC, KIND_DOCKER_LOCAL, KIND_DOCKER_REMOTE])

export const DEFAULT_CONTAINER_WORKDIR = '/src'
export const DEFAULT_CONTAINER_MEMORY = '400m'
// 整串命令的 sh 入口:位置参数 0 是占位名,1..n 是 run 尾部的命令与参数,
// `"$@"` 由 sh 展开成独立 argv,不经过 sh 的语法层
export const SHELL_ENTRY = Object.freeze(['/bin/sh', '-c', 'exec "$@"', '_'])
export const WSLC_BIN = 'wslc'
export const DOCKER_BIN = 'docker'
// 未装容器运行时的提示:必须指向"该装什么",不能回落本机跑
export const RUNTIME_HINT = Object.freeze({
  [KIND_WSLC]: '未找到 wslc 命令: 请安装 WSL(含 wslc, 见 dev-container skill), 运行 `wslc --version` 自检',
  [KIND_DOCKER_LOCAL]: '未找到 docker 命令: 请安装 Docker CLI 或 Docker Engine, 运行 `docker --version` 自检',
  [KIND_DOCKER_REMOTE]: '未找到 docker 命令: 远程 docker 环境需要本机 docker CLI 作客户端, 运行 `docker --version` 自检',
})

export const isContainerKind = (kind) => CONTAINER_KINDS.includes(kind)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

// 归一前先展开挂载源里的占位符(${workspace} / ${userHome}):校验由此看到与启动一致的绝对路径
const expandVolumes = (volumes, context) => volumes.map((volume) => (typeof volume?.host === 'string'
  ? { ...volume, host: expandVars(volume.host, context) }
  : volume))

/**
 * 运行环境归一:缺省 local;默认值只在这里出现一次。
 * @param context - 变量展开上下文 `{ workspace, userHome, env }`
 */
export function normalizeEnvironment(raw, context = {}) {
  if (raw === null || raw === undefined) return { kind: KIND_LOCAL }
  const kind = ENVIRONMENT_KINDS.includes(raw?.kind) ? raw.kind : KIND_LOCAL
  if (!isContainerKind(kind)) return { kind }
  return {
    ...raw,
    kind,
    image: typeof raw.image === 'string' ? raw.image : '',
    workdir: isNonEmptyString(raw.workdir) ? raw.workdir : DEFAULT_CONTAINER_WORKDIR,
    volumes: expandVolumes(Array.isArray(raw.volumes) ? raw.volumes : [], context),
    ports: Array.isArray(raw.ports) ? raw.ports : [],
    memory: isNonEmptyString(raw.memory) ? raw.memory : DEFAULT_CONTAINER_MEMORY,
    env: raw.env !== null && typeof raw.env === 'object' && !Array.isArray(raw.env) ? raw.env : {},
    host: isNonEmptyString(raw.host) ? raw.host : '',
    removeOnStop: raw.removeOnStop !== false,
  }
}

// 宿主侧的绝对路径:Windows 认盘符与 UNC,posix 认分隔符开头
export function isHostAbsolute(path, platform = process.platform) {
  const text = String(path ?? '')
  if (text === '') return false
  return platform === 'win32'
    ? /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text) || /^\/\//u.test(text)
    : text.startsWith('/')
}

// 比较用的规范化形态:统一分隔符、去掉末尾分隔符、Windows 盘符与整串小写
const canon = (path, platform) => {
  const text = String(path).replace(/[\\/]+/gu, '/').replace(/\/+$/u, '')
  return platform === 'win32' ? text.toLowerCase() : text
}

const segmentsOf = (path) => String(path).replace(/\\/gu, '/').split('/').filter((part) => part !== '' && part !== '.')

/**
 * 宿主路径 → 容器路径。映射规则只有一条:找到**最长的**挂载源前缀,
 * 把命中部分换成挂载目标后拼接剩余段;没有挂载命中返回 null,由调用方决定报错。
 *
 * 判定按路径段而不是字符串前缀:`C:/work` 不能命中 `C:/work-other`。
 * 相对路径按 workspace 解析后再映射(配置里的 cwd 允许写相对值)。
 *
 * @returns 容器内绝对路径;无法映射时 null
 */
export function toContainerPath(hostPath, volumes, { platform = process.platform, workspace } = {}) {
  const raw = String(hostPath ?? '')
  if (raw === '') return null
  const absolute = isHostAbsolute(raw, platform)
    ? raw
    : (isNonEmptyString(workspace) ? resolve(workspace, raw) : '')
  if (absolute === '') return null
  const target = canon(absolute, platform)
  let best = null
  for (const volume of Array.isArray(volumes) ? volumes : []) {
    const source = isNonEmptyString(volume?.host) ? volume.host : null
    if (source === null || !isNonEmptyString(volume.container)) continue
    const root = isHostAbsolute(source, platform) ? source : (isNonEmptyString(workspace) ? resolve(workspace, source) : '')
    if (root === '') continue
    const head = canon(root, platform)
    if (target !== head && !target.startsWith(`${head}/`)) continue
    const rest = segmentsOf(absolute).slice(segmentsOf(root).length)
    if (best === null || head.length > best.head.length) best = { head, rest, container: volume.container }
  }
  if (best === null) return null
  return `/${[...segmentsOf(best.container), ...best.rest].join('/')}`
}

// 卷的宿主侧来源:${workspace} 这类占位符已展开,这里只把相对路径按 workspace 解析
export function resolveVolumeHost(host, { platform = process.platform, workspace } = {}) {
  if (!isNonEmptyString(host)) return null
  if (isHostAbsolute(host, platform)) return host
  return isNonEmptyString(workspace) ? resolve(workspace, host) : null
}

// ---- 命令描述与记录 ----

/**
 * 容器内命令的记录形态(日志首行、排障、测试断言共用):
 *   `{ mode: 'command', command, args }`  —— 结构化命令,原样作为独立 argv 的元素;
 *   `{ mode: 'shell', shellCommand }`     —— 整串命令,经 sh 入口执行;
 *   `{ mode: 'image' }`                   —— 没有命令:入口由镜像的 ENTRYPOINT / CMD 决定。
 */
export function containerCommandOf(spec) {
  if (typeof spec?.shellCommand === 'string' && spec.shellCommand !== '') {
    return { mode: 'shell', shellCommand: spec.shellCommand }
  }
  if (typeof spec?.command !== 'string' || spec.command === '') return { mode: 'image' }
  return { mode: 'command', command: spec.command, args: [...(Array.isArray(spec?.args) ? spec.args : [])] }
}

// sh 单行命令:结构化命令的"人能读懂"形态,只用于日志首行;真正执行的是独立 argv
const SAFE_TOKEN = /^[A-Za-z0-9_./:=+@%^,-]+$/u
export const quoteForPosix = (token) => {
  const text = String(token)
  if (SAFE_TOKEN.test(text)) return text
  return `'${text.replace(/'/gu, `'\\''`)}'`
}

export function containerCommandLine(command) {
  if (command.mode === 'shell') return command.shellCommand
  if (command.mode === 'image') return ''
  return [command.command, ...command.args].map(quoteForPosix).join(' ')
}

// ---- argv 构造 ----

/**
 * 容器命令的 argv 尾部:run 之后、真正送达容器进程的那一段。
 *
 * command 模式:命令与参数逐个成为独立 argv 元素(没有任何 shell 参与);
 * shell 模式:整串命令是 sh 的一个位置参数,由 sh 自己把它当脚本正文解析——
 *   这里的引用只对 sh 负责,`$()` 不能裸露在双引号里,所以一律用单引号包裹并把内部单引号转成 `'\''`;
 * image 模式:空尾部,镜像入口接管。
 */
export function containerTail(command) {
  if (command.mode === 'shell') return [...SHELL_ENTRY, command.shellCommand]
  if (command.mode === 'image') return []
  return [command.command, ...command.args]
}

// cmd 在"一次命令行"执行阶段会被改义或参与转义的字符
const WINDOWS_CMD_META = /[\s"%^&|<>()!]/u
// 承载变量名:只用字母数字下划线,避免 % 变量引用本身的歧义
export const CMDLINE_VAR = 'RD_CARRIER'

// ---- 环境 → 启动描述 ----

const volumeFlag = (volume) => `${volume.host}:${volume.container}${volume.readonly === true ? ':ro' : ''}`

// 内层命令行的单 token 引用:一轮实测后的结论 —— cmd 对 `set "X=..."` 右端值不做二次解析,
// 加 ^ 只会在变量值里留下多余的 ^(inner cmd 把它当普通字符发给子进程)。所以:
//   需要引用的 token 直接写成 "..."(内层按 MSVCRT 规则解析,含空格即一个参数),
//   引号本身写成 ""(同样的 MSVCRT 规则),& | < > ( ) 在引号内不再有语法意义。
// 批处理会把 % 当变量引用起始符,裸 token 里的 % 必须先写成 %%;引号内的 % 同样会被展开,
// 所以转义对两种形态都要做(实测 `100%` 原样进 .bat 会吞掉后续字符)。
const SIMPLE_TOKEN = /^[A-Za-z0-9_./:=+@^,-]+$/u
const windowsToken = (token) => {
  // 先按批处理规则转义 %,再做引用判定:写成 %% 之后 token 的可见形态才正确
  const escaped = token.replaceAll(PERCENT, PERCENT + PERCENT)
  if (SIMPLE_TOKEN.test(escaped)) return escaped
  return `${QUOTE}${escaped.replaceAll(QUOTE, DOUBLE_QUOTE)}${QUOTE}`
}

const PERCENT = String.fromCharCode(37)

const CARET = String.fromCharCode(94)
const QUOTE = String.fromCharCode(34)
const BACKSLASH = String.fromCharCode(92)
const DOUBLE_QUOTE = QUOTE + QUOTE

/**
 * 环境描述 → 启动描述。
 *
 * @param environment - 运行环境声明(裸配置或已归一的都接受,内部会再归一)
 * @param spec        - `{ command, args[] }` 或 `{ shellCommand }`(已展开变量)
 * @param options     - `{ platform, workspace, env, available }`
 *   available: `{ wslc: boolean, docker: boolean }`,缺省视为已安装。
 * @returns 本地环境 `{ kind: 'local', argv }`;
 *   容器环境 `{ kind, argv, windows?, container, memory }` —— argv 是容器命令的完整 argv,
 *   windows 存在时表示宿主侧要经两层 cmd 载体执行(见 runner.mjs)
 * @returns 或 `{ error }`
 */
export function buildEnvironmentLaunch(environment, spec, { platform = process.platform, workspace, env = {}, available = {} } = {}) {
  const normalized = normalizeEnvironment(environment, { workspace })
  if (!isContainerKind(normalized.kind)) {
    return { kind: KIND_LOCAL, argv: [spec?.command ?? '', ...(Array.isArray(spec?.args) ? spec.args : [])] }
  }
  const bin = normalized.kind === KIND_WSLC ? WSLC_BIN : DOCKER_BIN
  const toolPresent = normalized.kind === KIND_WSLC ? available.wslc !== false : available.docker !== false
  if (!toolPresent) return { error: { code: 'runtime/unavailable', message: RUNTIME_HINT[normalized.kind] } }
  if (!isNonEmptyString(normalized.image)) {
    return { error: { code: 'environment/image', message: `${normalized.kind} 环境必须声明 image` } }
  }
  // 没声明 volumes 时把工作区挂到 workdir:否则容器里的 /src 是空的, 任何人都跑不起来,
  // 而错误会在容器启动后才以"文件不存在"的形式出现, 与配置无关更像环境坏了。
  // 远程 docker 不补默认值——那里的 host 侧路径是远程主机的, 本机工作区挂不进去。
  const declared = normalized.volumes.length > 0 || normalized.kind === KIND_DOCKER_REMOTE
    ? normalized.volumes
    : [{ host: workspace, container: normalized.workdir }]
  const volumes = declared.map((volume) => ({ ...volume, host: resolveVolumeHost(volume?.host, { platform, workspace }) }))
  if (volumes.some((volume) => volume.host === null || !isNonEmptyString(volume.container))) {
    return { error: { code: 'environment/volume', message: 'volumes 每项都需要 host 与 container, host 无法解析成绝对路径时不构造命令' } }
  }
  // 挂载源只认宿主机绝对路径:相对路径依赖进程启动目录,换个入口就会漂
  const relative = volumes.find((volume) => !isHostAbsolute(volume.host, platform))
  if (relative !== undefined) {
    return { error: { code: 'environment/volume', message: `volumes 的 host 必须是绝对路径: ${JSON.stringify(relative.host)}` } }
  }
  const host = normalized.kind === KIND_DOCKER_REMOTE ? normalized.host : ''
  if (normalized.kind === KIND_DOCKER_REMOTE && host === '') {
    return { error: { code: 'environment/host', message: '远程 docker 环境必须声明 host(ssh://user@server 或 tcp://address:port)' } }
  }
  const tokens = [bin, 'run']
  if (host !== '') tokens.push('-H', host)
  // --rm 由 removeOnStop 决定:退出即清理,与"终止 PTY 即停容器"的前台模型配套
  if (normalized.removeOnStop === true) tokens.push('--rm')
  // 容器内存必须显式给:不写就吃满宿主机,wslc 会告警并退回无限制
  tokens.push('--memory', normalized.memory)
  for (const volume of volumes) tokens.push('-v', volumeFlag(volume))
  for (const port of normalized.ports) {
    if (!Number.isInteger(port?.host) || !Number.isInteger(port?.container)) {
      return { error: { code: 'environment/ports', message: 'ports 每项都需要整数 host 与 container' } }
    }
    tokens.push('-p', `${port.host}:${port.container}`)
  }
  // 配置级 env 先入、环境级 env 覆盖:同键时容器声明更接近"容器该看到的样子"
  for (const [key, value] of Object.entries({ ...env, ...normalized.env })) tokens.push('-e', `${key}=${String(value)}`)
  tokens.push('-w', normalized.workdir, normalized.image)
  const command = containerCommandOf(spec)
  const argv = [...tokens, ...containerTail(command)]
  return {
    kind: normalized.kind,
    bin,
    argv,
    host,
    memory: normalized.memory,
    // Windows 的承载形态(变量 + .bat 正文)由 buildWindowsCarrier 展开,启动面按平台取用
    container: command,
    consoleLine: argv.map((token) => (/\s/u.test(token) ? JSON.stringify(token) : token)).join(' '),
  }
}

/**
 * Windows 承载:把容器 argv 拆成 .bat 的正文与环境变量。
 *
 * 为什么不是"一行内联":cmd 直接执行 .exe,以及 .bat 装载时,都会对参数里的元字符做二次解释
 * (`& | < >` 把一条命令拆成多条、`%VAR%` 被展开)。实测唯一完全保真的形态是"变量承载 + 内层 cmd":
 *   set "RD_CARRIER=<容器命令,cmd 元字符按 ^ 转义,引号写成 ^"...^">"
 *   cmd /c "%RD_CARRIER%"
 * 赋值阶段 cmd 不做变量展开,执行阶段把变量值当作一条独立命令行——变量替换按空白重新切词,
 * 容器命令里的 `bash -c "..."` 仍然是一个参数。
 *
 * 为什么分块赋值:整个 .bat 经 conpty 交给 shell 时,超长行会被控制台按列宽折断(120 列时实测折断),
 * 折断处的引号让内层 cmd 拿到半条命令。每个分块远小于最小列宽,行尾用 `^` 续行粘回同一个变量;
 * 赋值结果在同一行内可被后续 set 读到,正好满足这个用法。
 *
 * @returns `{ bin, lines, env }`:lines 是 .bat 正文,env 是同一变量值的另一份(探测与核对用)
 */
export function buildWindowsCarrier(argv, { varName = CMDLINE_VAR, chunk = CARRIER_CHUNK } = {}) {
  // 直接写命令行,不走变量承载。
  //
  // 变量形态 `set "V=... "a & b" ..."` 在这里是错的:值里的内层双引号会提前闭合外层 `set "..."`
  // 的引号,`&` 于是逃出去被当成命令分隔符(实测 `set "V=echo "a & b""` 会执行两条命令)。
  // `^` 转义在引号内同样不生效。实测唯一全保真的形态是把每条参数各自用双引号包住、直接交给 exe:
  // 引号内的 `& | < >` 不再分段,`%` 按批处理规则写成 `%%`。
  const inner = argv.map(windowsToken).join(' ')
  return { bin: argv[0], inner, varName, env: {}, lines: [`where ${argv[0]} >nul 2>nul`, inner, 'exit /b %ERRORLEVEL%'] }
}

// 单个分块长度上限:远小于最小终端列宽(120),留足转义膨胀的余量
const CARRIER_CHUNK = 48

// ---- 宿主机侧:容器工具链探测与镜像清单(设置页只读面) ----

export const PROBE_TIMEOUT_MS = 8000
export const IMAGE_LIST_LIMIT = 60

const runTool = (spawnImpl, argv, { platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) => new Promise((settle) => {
  let done = false
  const finish = (value) => {
    if (done) return
    done = true
    settle(value)
  }
  let child
  try {
    child = spawnImpl(argv[0], [...argv.slice(1)], { platform, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    finish({ ok: false, error: String(error && error.message || error) })
    return
  }
  let text = ''
  const timer = setTimeout(() => {
    try { child.kill() } catch { /* 已退出 */ }
    finish({ ok: false, error: `探测超时 ${timeoutMs}ms` })
  }, timeoutMs)
  timer.unref?.()
  child.stdout?.on('data', (chunk) => { text += String(chunk) })
  child.stderr?.on('data', (chunk) => { text += String(chunk) })
  child.on?.('error', (error) => {
    clearTimeout(timer)
    finish({ ok: false, error: String(error && error.message || error) })
  })
  child.on?.('exit', (code) => {
    clearTimeout(timer)
    finish({ ok: code === 0, code, text })
  })
})

// 版本取自各 CLI 自己打印的正文:`wslc 3.0.5.0` / `Docker version 27.3.1, build ...`
const versionOf = (text) => {
  const matched = /(\d+\.\d+\.\d+[\w.-]*)/u.exec(String(text ?? ''))
  return matched === null ? null : matched[1]
}

/**
 * 探测 wslc 与 docker 是否可用。一次 `--version` 同时回答"装没装"与"什么版本":
 * 命令不存在、超时、非 0 退出都算不可用,并附上该装什么的提示。
 * @returns `{ wslc: { available, version, error? }, docker: { available, version, error? } }`
 */
export async function probeContainerTools({ spawnImpl, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const probeOne = async (bin, kind) => {
    const result = await runTool(spawnImpl, [bin, '--version'], { platform, timeoutMs })
    if (!result.ok) {
      return { available: false, version: null, error: result.error ?? (String(result.text ?? '').trim() || RUNTIME_HINT[kind]) }
    }
    return { available: true, version: versionOf(result.text), raw: String(result.text ?? '').trim() }
  }
  const [wslc, docker] = await Promise.all([probeOne(WSLC_BIN, KIND_WSLC), probeOne(DOCKER_BIN, KIND_DOCKER_LOCAL)])
  return { wslc, docker }
}

// 镜像清单按 `REPOSITORY:TAG\tID` 逐行解析,不猜列宽
export function parseImages(text) {
  const images = []
  const seen = new Set()
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === '' || /^REPOSITORY\b/iu.test(trimmed) || /^存储库/u.test(trimmed)) continue
    const [repository, tag, ...rest] = trimmed.split(/\s+/u)
    if (repository === undefined || tag === undefined) continue
    if (repository === '<none>' || tag === '<none>') continue
    const name = `${repository}:${tag}`
    if (seen.has(name)) continue
    seen.add(name)
    images.push({ name, id: rest[0] ?? null })
  }
  return images
}

/**
 * 列出某个容器工具的镜像。远程 docker 走 `-H`;wslc 不读 DOCKER_HOST,因此不接受 host。
 * @returns `{ available, images, error? }`
 */
export async function listImages(bin, { host = '', spawnImpl, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS, limit = IMAGE_LIST_LIMIT } = {}) {
  if (bin !== WSLC_BIN && bin !== DOCKER_BIN) return { available: false, images: [], error: `不支持的容器工具: ${bin}` }
  const argv = [bin, ...(bin === DOCKER_BIN && host !== '' ? ['-H', host] : []), 'images', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}']
  const result = await runTool(spawnImpl, argv, { platform, timeoutMs })
  if (!result.ok) return { available: false, images: [], error: result.error ?? String(result.text ?? '').trim() }
  return { available: true, images: parseImages(result.text).slice(0, limit) }
}

/**
 * 逐个测试远程 docker 主机连通性:一次 `-H <host> version`。
 * 本机没有 docker CLI 时如实回 not-installed 提示,而不是逐个超时。
 */
export async function testRemoteHosts(hosts, { spawnImpl, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const results = []
  for (const host of Array.isArray(hosts) ? hosts : []) {
    const result = await runTool(spawnImpl, [DOCKER_BIN, '-H', String(host), 'version', '--format', '{{.Server.Version}}'], { platform, timeoutMs })
    if (!result.ok) {
      const missing = /ENOENT|not found|不是内部或外部命令/iu.test(String(result.error ?? ''))
      results.push({ host: String(host), ok: false, error: missing ? RUNTIME_HINT[KIND_DOCKER_REMOTE] : (result.error ?? String(result.text ?? '').trim()) })
      continue
    }
    results.push({ host: String(host), ok: true, serverVersion: String(result.text ?? '').trim() || null })
  }
  return results
}
