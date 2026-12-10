// 运行环境(纯函数层):把一条命令描述搬进容器或 WSL 发行版执行所需的全部决策——可执行文件、启动描述、路径映射与可用性提示。
//
// 五种环境的边界:
//   local         宿主直接跑,行为与引入本模块之前完全一致;
//   wslc          本机 WSL 容器(docker CLI 兼容),镜像与容器都在 WSL 会话里;
//   wsl-bare      WSL 发行版裸机 run:直接 `wsl.exe -d <发行版> --exec <命令>`,用发行版里已装好的工具链。
//                 **不是容器**:没有镜像、没有挂载、没有内存与端口,宿主文件经 `/mnt/<盘符>` 天然可见;
//   docker-local  本机 docker CLI 引擎;
//   docker-remote 远程 docker 引擎,只经 `-H <host>` 连过去——**不上远程机器直接跑命令**,
//                 因此所有挂载与工作目录都是远程主机上的路径,不做任何本机路径换算。
//
// 安全边界(容器命令的唯一形态):
//   `<bin> run ... <image> <command> <arg>...`
//   用户命令与参数一律作为 run 之后的独立 argv 元素,由 libc 的 exec 直接送达容器进程,
//   不拼进任何 shell 字符串:分号、$()、反引号都没有第二层解析的机会。
//   代价是整串命令(shellCommand)需要一层 sh 入口:
//   `/bin/sh -c `exec "$@"` _ <命令>`——命令整体只占一个位置参数,sh 只负责把它当脚本正文执行。
//
// 裸机 run 的安全边界不同,原因在 wsl.exe 自己的接口上:
//   `--exec, -e <CommandLine>` 接收的是**一整条命令行字符串**(单数),不存在逐项 argv 的入口。
//   于是裸机 run 必须自己把命令与参数拼成一条字符串,并且拼的时候按 Linux sh 规则引用每个 token
//   (单引号包裹、内部单引号写成 '\''),让发行版里的 /bin/sh 把它还原成原来的 argv。
//   这条字符串再经 Windows cmd 承载一层(见 buildBareCommandLine 的注释)。
import { isAbsolute, resolve } from 'node:path'

import { expandVars } from './vars.mjs'

export const KIND_LOCAL = 'local'
export const KIND_WSLC = 'wslc'
export const KIND_WSL_BARE = 'wsl-bare'
export const KIND_DOCKER_LOCAL = 'docker-local'
export const KIND_DOCKER_REMOTE = 'docker-remote'
export const ENVIRONMENT_KINDS = Object.freeze([KIND_LOCAL, KIND_WSLC, KIND_WSL_BARE, KIND_DOCKER_LOCAL, KIND_DOCKER_REMOTE])
// 容器类环境的共同形态:只是可执行文件与路径语义不同。wsl-bare 不在其中——它没有容器形态
export const CONTAINER_KINDS = Object.freeze([KIND_WSLC, KIND_DOCKER_LOCAL, KIND_DOCKER_REMOTE])
// 在 WSL 里执行的环境:走 wsl.exe,但形态不同(容器 vs 裸机)
export const WSL_KINDS = Object.freeze([KIND_WSLC, KIND_WSL_BARE])

export const DEFAULT_CONTAINER_WORKDIR = '/src'
export const DEFAULT_CONTAINER_MEMORY = '400m'
// 整串命令的 sh 入口:位置参数 0 是占位名,1..n 是 run 尾部的命令与参数,
// `"$@"` 由 sh 展开成独立 argv,不经过 sh 的语法层
export const SHELL_ENTRY = Object.freeze(['/bin/sh', '-c', 'exec "$@"', '_'])
export const WSLC_BIN = 'wslc'
export const WSL_BIN = 'wsl'
export const DOCKER_BIN = 'docker'
// 未装容器运行时的提示:必须指向"该装什么",不能回落本机跑
export const RUNTIME_HINT = Object.freeze({
  [KIND_WSLC]: '未找到 wslc 命令: 请安装 WSL(含 wslc, 见 dev-container skill), 运行 `wslc --version` 自检',
  [KIND_WSL_BARE]: '未找到 wsl.exe 命令: 裸机 run 需要 WSL, 请运行 `wsl --install` 安装 WSL 与发行版, 再用 `wsl -l -v` 自检',
  [KIND_DOCKER_LOCAL]: '未找到 docker 命令: 请安装 Docker CLI 或 Docker Engine, 运行 `docker --version` 自检',
  [KIND_DOCKER_REMOTE]: '未找到 docker 命令: 远程 docker 环境需要本机 docker CLI 作客户端, 运行 `docker --version` 自检',
})

// wsl-bare 不消费的容器字段:出现即配置错误,而不是静默忽略
export const BARE_REJECTED_FIELDS = Object.freeze(['image', 'memory', 'volumes', 'ports', 'workdir', 'host', 'removeOnStop'])

export const isContainerKind = (kind) => CONTAINER_KINDS.includes(kind)
export const isWslKind = (kind) => WSL_KINDS.includes(kind)
// 非本地环境:路径语义与可用性都按环境走,启动前要先探工具链
export const isRemoteKind = (kind) => kind !== KIND_LOCAL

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
  const envOf = (value) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
  // 裸机 run 的默认值:发行版与用户留空表示"发行版 / 登录用户自己的默认",cwd 留空表示发行版默认目录
  if (kind === KIND_WSL_BARE) {
    return {
      kind,
      distro: isNonEmptyString(raw.distro) ? raw.distro.trim() : '',
      user: isNonEmptyString(raw.user) ? raw.user.trim() : '',
      cwd: isNonEmptyString(raw.cwd) ? raw.cwd : '',
      env: envOf(raw.env),
    }
  }
  if (!isContainerKind(kind)) return { kind }
  return {
    ...raw,
    kind,
    image: typeof raw.image === 'string' ? raw.image : '',
    workdir: isNonEmptyString(raw.workdir) ? raw.workdir : DEFAULT_CONTAINER_WORKDIR,
    volumes: expandVolumes(Array.isArray(raw.volumes) ? raw.volumes : [], context),
    ports: Array.isArray(raw.ports) ? raw.ports : [],
    memory: isNonEmptyString(raw.memory) ? raw.memory : DEFAULT_CONTAINER_MEMORY,
    env: envOf(raw.env),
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

// WSL 里的 Windows 盘挂载点前缀:驱动器字母一律小写,与 wsl 默认 automount 一致
export const WSL_MOUNT_ROOT = '/mnt'
const DRIVE_PATH = /^([A-Za-z]):[\\/]+(.*)$/su
// UNC(`\\server\share` 与 `/\\server\share`):WSL 的默认 automount 不带 c 盘以外的网络挂载,没有自然映射
const UNC_PATH = /^[\\/]{2,}/u

/**
 * 宿主路径 → WSL 发行版内路径。规则只有两条:
 *   1. 已经以 `/` 开头的一律视为发行版内路径,原样返回(含 `/mnt/c/...` 与 `/home/...`);
 *   2. Windows 盘符路径 `C:\Users\foo` 或 `D:/work` 换成 `/mnt/c/Users/foo`、`/mnt/d/work`,盘符小写、反斜杠转正斜杠。
 *
 * 返回 null 的三种情况由调用方决定报错:空输入、相对路径、UNC(没有自然映射)。
 * 不属于发行版内路径的 Windows 绝对路径(如 `\foo` 有效盘符但不是 `/` 开头)同样回 null。
 *
 * @returns 发行版内绝对路径;无法映射时 null
 */
export function toBareLinuxPath(hostPath, platform = process.platform) {
  const raw = String(hostPath ?? '')
  if (raw === '') return null
  // UNC 必须先判:`//server/share` 也以 / 开头,但它没有自然映射,不能因为"看起来像 Linux 路径"就放过去
  if (UNC_PATH.test(raw)) return null
  if (raw.startsWith('/')) return raw
  const drive = DRIVE_PATH.exec(raw)
  if (drive !== null) {
    const rest = drive[2].split(/[\\/]+/u).filter((part) => part !== '' && part !== '.')
    return [WSL_MOUNT_ROOT, drive[1].toLowerCase(), ...rest].join('/')
  }
  // 其余反斜杠开头的形态在 Windows 上不是盘符路径,同样无法映射
  if (platform === 'win32' && raw.startsWith('\\')) return null
  return null
}

/**
 * 裸机 run 的 cwd 解析:先展开占位符,再按 toBareLinuxPath 映射。
 * 相对路径按 workspace 解析后再映射——配置里的 cwd 允许写相对值,与容器环境一致。
 * @returns `{ path }` 或 `{ error }`
 */
export function resolveBareCwd(raw, { platform = process.platform, workspace } = {}) {
  const text = String(raw ?? '').trim()
  if (text === '') return { path: '' }
  if (text.startsWith('/')) return { path: text }
  if (UNC_PATH.test(text)) return { error: { code: 'environment/cwd', message: `WSL 裸机 run 无法映射 UNC 路径: ${JSON.stringify(text)}` } }
  const absolute = isHostAbsolute(text, platform) || DRIVE_PATH.test(text)
    ? text
    : (isNonEmptyString(workspace) ? resolve(workspace, text) : '')
  const mapped = toBareLinuxPath(absolute, platform)
  if (mapped === null) {
    return { error: { code: 'environment/path', message: `WSL 裸机 run 无法映射宿主路径: ${JSON.stringify(absolute || text)}` } }
  }
  return { path: mapped }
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

// 裸机 run 的 Linux sh 引用:不用 SAFE_TOKEN 的宽松白名单,而是"只有绝对安全的字符才裸写"。
// 原因是这条字符串在发行版里会被 sh 再解析一次:裸写的 token 里凡是有 sh 语义的字符
// (空白、引号、$、反引号、反斜杠、;、&、|、<、>、括号、通配符、~、#、!、*、?、[、{、=、:)
// 都可能被就地解释或拆词,所以它们一律进单引号。单引号内除了 ' 本身没有任何转义机制,
// 于是结束引号、插入 \'、再开引号:
//   a<&>b  →  'a<&>b'
//   it's   →  'it'\''s'
export const BARE_SAFE_TOKEN = /^[A-Za-z0-9_./,:+=@%-]+$/u
export function quoteForLinuxSh(token) {
  const text = String(token)
  if (BARE_SAFE_TOKEN.test(text)) return text
  return `'${text.replace(/'/gu, `'\\''`)}'`
}

/**
 * 裸机 run 送给 `--exec` 的整条命令行:命令与每个参数各按 Linux sh 规则引用后以空格连接。
 *
 * 结构化命令:逐个 token 引用,sh 收到后还原成原 argv,参数边界一个不差;
 * 整串命令(shellCommand):**不引用**——它就是用户写好的 sh 脚本,预期由 sh 执行,
 *   与容器环境的 sh 入口语义一致;
 * 没有命令:空串(未声明命令时启动读取拒绝,见 buildEnvironmentLaunch)。
 */
export function bareCommandLine(command) {
  if (command.mode === 'shell') return command.shellCommand
  if (command.mode === 'image') return ''
  return [command.command, ...command.args].map(quoteForLinuxSh).join(' ')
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
// --exec 之后的那一条命令行:整段包一层双引号,百分号与外层引号按 cmd 规则转义
const bareExecToken = (commandLine) => {
  const escaped = String(commandLine).replaceAll(PERCENT, PERCENT + PERCENT).replaceAll(QUOTE, DOUBLE_QUOTE)
  return `${QUOTE}${escaped}${QUOTE}`
}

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
  if (normalized.kind === KIND_WSL_BARE) {
    return buildWslBareLaunch(normalized, environment, spec, { platform, workspace, env, available })
  }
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
 * WSL 裸机 run 的启动描述:`wsl.exe --distribution <发行版> [--user <用户>] [--cd <目录>] [--exec] <命令行>`。
 *
 * 三条与容器分支不同的约束:
 *   - 省略 distro 时不带 --distribution,由 wsl 用系统默认发行版——但**声明了的发行版不存在时直接报错**,
 *     不静默退回默认发行版(否则"我明明配了 Debian"跑起来的是 Ubuntu,比报错更难排查);
 *   - 没有镜像、挂载、内存与端口:裸机 run 用发行版里已装的工具链,宿主文件在 /mnt/<盘符> 下天然可见;
 *   - 命令与参数拼成一条命令行(--exec 只收一整条),逐 token 按 Linux sh 规则引用,见 bareCommandLine。
 *     参数里的空格、&、中文在引用之后是字面量,不再有第二层解释。
 */
function buildWslBareLaunch(normalized, environment, spec, { platform, workspace, env, available }) {
  if (available.wsl === false) return { error: { code: 'runtime/unavailable', message: RUNTIME_HINT[KIND_WSL_BARE] } }
  // 运行期兜底:配置校验已拦住容器字段,但环境对象也可能在代码里直接构造,兜底看原始声明
  const declared = environment ?? {}
  const stray = BARE_REJECTED_FIELDS.filter((key) => declared[key] !== undefined)
  if (stray.length > 0) {
    return { error: { code: 'config/environment-field', message: `wsl-bare 不接受容器字段 ${stray.join(' / ')}` } }
  }
  const distro = normalized.distro
  // 发行版清单由调用方探测注入:声明了发行版就必须在册,否则现在报错而不是等 wsl 自己回一句 0x8007019e
  if (distro !== '' && Array.isArray(available.wslDistros) && !available.wslDistros.includes(distro)) {
    return {
      error: {
        code: 'environment/distro',
        message: `未找到 WSL 发行版 ${JSON.stringify(distro)}, 已安装: ${available.wslDistros.length === 0 ? '(无)' : available.wslDistros.join(' / ')}`,
      },
    }
  }
  if (isNonEmptyString(normalized.user) && normalized.user.startsWith('-')) {
    return { error: { code: 'environment/user', message: `--user 不接受以 - 开头的用户名: ${JSON.stringify(normalized.user)}` } }
  }
  const cwd = resolveBareCwd(normalized.cwd, { platform, workspace })
  if (cwd.error !== undefined) return { error: cwd.error }
  const command = containerCommandOf(spec)
  if (command.mode === 'image') {
    return { error: { code: 'environment/command', message: 'wsl-bare 环境必须声明要执行的命令(--exec 需要一条命令行)' } }
  }
  const commandLine = bareCommandLine(command)
  // 反斜杠在 sh 里是转义符、在 Windows 的 argv 规则里又与引号组合转义:
  // 裸机 run 的路径一律经 toBareLinuxPath 换成正斜杠,这里出现反斜杠说明命令本身写错了
  if (command.mode === 'command' && [command.command, ...command.args].some((token) => String(token).includes(BACKSLASH))) {
    return {
      error: {
        code: 'environment/backslash',
        message: 'wsl-bare 的命令与参数不接受反斜杠(发行版内用 /): Windows 路径请写在 cwd 里, 由 toBareLinuxPath 映射成 /mnt/<盘符>/...',
      },
    }
  }
  // 配置级 env 先入、环境级 env 覆盖,与容器分支同序。
  // `--exec` 之后接受独立 argv(--exec <exe> <arg>...),不需要把命令拼成一条字符串:
  // 拼成单串时 wsl 会把整串当成一个可执行文件名, `git status --short` 于是找不到 `git status --short`。
  // 只有在 shellCommand 形态下才交给 sh 执行, 那时由 -lc 自己接管解析。
  const variables = { ...env, ...normalized.env }
  const prefix = Object.keys(variables).length > 0
    ? ['env', ...Object.entries(variables).map(([key, value]) => `${key}=${String(value)}`)]
    : []
  const execArgs = command.mode === 'shell'
    ? ['/bin/sh', '-c', commandLine]
    : [...command.command.split(' '), ...(command.args ?? [])]
  const tokens = [WSL_BIN]
  if (distro !== '') tokens.push('--distribution', distro)
  if (isNonEmptyString(normalized.user)) tokens.push('--user', normalized.user)
  if (cwd.path !== '') tokens.push('--cd', cwd.path)
  tokens.push('--exec', ...prefix, ...execArgs)
  return {
    kind: KIND_WSL_BARE,
    bin: WSL_BIN,
    argv: tokens,
    distro,
    user: normalized.user,
    cwd: cwd.path,
    // Windows 承载走 buildBareCommandLine:--exec 之后的实参整段按 sh 规则承载
    bare: { command, variables, commandLine: execArgs.map((token) => (String(token) === '' || /[^\w\-./:=@]/u.test(token) ? `'${String(token).replaceAll("'", "'\\''")}'` : token)).join(' ') },
    consoleLine: tokens.map((token) => (/\s/u.test(token) ? JSON.stringify(token) : token)).join(' '),
  }
}

/**
 * 裸机 run 的 Windows 承载:一层 cmd 承载整条 `wsl.exe ... --exec <一条命令行>`。
 *
 * 与容器分支(buildWindowsCarrier)的区别在承载粒度:容器 argv 每一项都是独立参数,可以逐项引用;
 * 裸机 run 的 `--exec` 只收**一条**命令行,而这条命令行内部已经按 Linux sh 规则引用了,
 * 逐项承载会把它拆成多个 argv 元素,sh 拿到的就不是原命令。
 * 所以这里只把整条命令行作为一个 cmd 参数交给 wsl.exe:
 *   - 外层引用用双引号:cmd 在引号内不再解释 & | < > ( ) ^ 与空白,于是整段只算一个参数;
 *   - 批处理把 % 当变量引用起始符,所以 % 一律写成 %%;
 *   - 已有的每个双引号写成 ""(MSVCRT 规则下的字面引号),不会被当成外层引号的结束;
 *   - 命令行本身以单引号为主,含 `'\''` 时也只涉及单引号,与外层双引号不冲突。
 *
 * 反斜杠不在双引号里:它在 cmd 阶段不动,但 MSVCRT 会把 `\"` 当成转义引号、把末尾的奇数个 `\`
 * 当成转义,裸机 run 里 cwd 与参数都已被 toBareLinuxPath 换成正斜杠,这里保持"命令行里没有反斜杠"。
 * 万一出现,转义交给 cmd 的 `^`,见 cmdEscape。
 * @returns `{ bin, inner, env, lines }`:与 buildWindowsCarrier 同形,正文由 runner 落成 .bat
 */
export function buildBareCommandLine(argv) {
  const last = argv.length - 1
  const inner = argv
    // 走 -- 之后的 token 一律 ^ 转义:cmd 对 `--` 之后不再解析选项,^ 在这里只保护 `=` 这类等号
    .map((token, index) => {
      if (token.includes(BACKSLASH)) return `${CARET}${cmdEscape(token)}`
      return index === last && last > 0 ? bareExecToken(token) : windowsToken(token)
    })
    .join(' ')
  // where 只做存在性提示,不参与退出码:wsl.exe 在新版 Windows 上是 WindowsApps 下的别名,where 也能找到
  return { bin: argv[0], inner, env: {}, lines: [`where ${argv[0]} >nul 2>nul`, inner, 'exit /b %ERRORLEVEL%'] }
}

// cmd 元字符的 `^` 转义:只在引号外有意义,引号内原样保留,避免破坏 sh 的单引号结构
const cmdEscape = (text) => String(text).replace(/([()%!^"<>&|])/gu, (character) => `${CARET}${character}`)

/**
 * Windows 承载:把容器 argv 拆成 .bat 的正文与环境变量。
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

/**
 * 跑一条探测命令并收集原始输出。两个流都按字节合并后再解码:UTF-16LE 的中文是两字节,
 * 跨 data 分块被切断时只有合并后解才正确;编码由调用方按需指定(wsl.exe 是 UTF-16LE)。
 */
const runTool = (spawnImpl, argv, { platform, timeoutMs = PROBE_TIMEOUT_MS, decode = (buffer) => buffer.toString('utf8') } = {}) => new Promise((settle) => {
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
  const chunks = []
  const textOf = () => decode(Buffer.concat(chunks.map((chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'latin1')))))
  const timer = setTimeout(() => {
    try { child.kill() } catch { /* 已退出 */ }
    finish({ ok: false, error: `探测超时 ${timeoutMs}ms` })
  }, timeoutMs)
  timer.unref?.()
  child.stdout?.on('data', (chunk) => { chunks.push(chunk) })
  child.stderr?.on('data', (chunk) => { chunks.push(chunk) })
  child.on?.('error', (error) => {
    clearTimeout(timer)
    finish({ ok: false, error: String(error && error.message || error) })
  })
  child.on?.('exit', (code) => {
    clearTimeout(timer)
    finish({ ok: code === 0, code, text: textOf() })
  })
})

/**
 * wsl.exe 的输出编码判定。实测 WSL 3.0.5.0 的 `--help` / `--version` / `-l -q` / `-l -v` 全是 UTF-16LE,
 * 直接当 UTF-8 解会得到夹着空字符的乱码,发行版名与版本号一个都认不出来。
 *
 * 判据不能是"零字节占比高":中文是 CJK 码点,UTF-16LE 下两个字节都不是 0,
 * 一段中文提示的零字节占比可以低到 0.53。可用判据是**奇偶位置的不对称**:
 * UTF-16LE 的 ASCII 字符写成 `XX 00`,所以奇数位零字节远多于偶数位;
 * UTF-8 的 ASCII(含 `\r\n`、空格)只落在奇数位与偶数位上的比例相近,这是最本质的差别。
 */
export function decodeWslText(buffer) {
  const strip = (text) => text.replace(/^\uFEFF/u, '').replace(/\u0000+/gu, '')
  if (!Buffer.isBuffer(buffer)) return strip(String(buffer ?? ''))
  if (buffer.length < 4) return strip(buffer.toString(buffer.length > 1 && buffer[1] === 0 ? 'utf16le' : 'utf8'))
  let oddZeros = 0
  let evenZeros = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue
    if (index % 2 === 1) oddZeros += 1
    else evenZeros += 1
  }
  // UTF-16LE 的 ASCII 一定把 0 放在奇数位;偶数位的零字节只会来自 U+XX00 这类码点
  const utf16 = oddZeros > 0 && oddZeros > evenZeros * 3
  return strip(buffer.toString(utf16 ? 'utf16le' : 'utf8'))
}

// wsl.exe 调用:编码在读取侧判定,超时与"命令不存在"都收敛成 error 文本,不抛裸异常
const readWsl = async (argv, { spawnImpl, platform, timeoutMs }) => {
  const result = await runTool(spawnImpl, argv, { platform, timeoutMs, decode: decodeWslText })
  if (result.error !== undefined) {
    return { error: /ENOENT|not found|不是内部或外部命令|无法将/iu.test(result.error) ? RUNTIME_HINT[KIND_WSL_BARE] : result.error }
  }
  return { ok: result.ok, code: result.code, text: result.text }
}

// 逐行去空、去 BOM 与空字符:`wsl -l -q` 每个发行版一行,`-l -v` 首行是表头
export function parseWslDistros(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\uFEFF/u, '').replace(/\u0000/gu, '').trim())
    .filter((line) => line !== '')
  const names = lines
    .filter((line) => !/^(NAME|名称)(\s|$)/iu.test(line))
    .map((line) => line.replace(/^\*/u, '').trim())
  const distros = []
  for (const name of names) {
    // 详细表的续行(状态、版本号)不是发行版名
    if (/^\d+$/u.test(name)) continue
    const candidate = name.split(/\s+/u)[0]
    if (candidate === '' || distros.includes(candidate)) continue
    distros.push(candidate)
  }
  return distros
}

/**
 * 列出已注册的 WSL 发行版:`wsl.exe -l -q`。
 *
 * 输出编码是这一层最容易被忽略的坑:Windows 上 wsl.exe 的 `-l` 输出按 UTF-16LE 写出,
 * 直接当 UTF-8 解会得到夹着空字符的乱码,发行版名一个都认不出来。解码见 decodeWslText。
 *
 * 非 0 退出(未安装任何发行版时 wsl 会以非 0 退出并给出提示)不算故障:
 * 回 `ok: true / distros: []`,由调用方决定"没有发行版"算不算错误。
 *
 * @returns `{ ok, distros, error? }`
 */
export async function listWslDistros(spawnImpl, { platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (typeof spawnImpl !== 'function') return { ok: false, distros: [], error: '缺少 spawn 实现' }
  const result = await readWsl([WSL_BIN, '-l', '-q'], { spawnImpl, platform, timeoutMs })
  if (result.error !== undefined) return { ok: false, distros: [], error: result.error }
  // 非 0 退出是 wsl 自己的报错(例如"没有已安装的分发版",正文在 stderr),此时没有清单可解析;
  // 对调用方而言"没有发行版"是事实而不是探测失败,所以按成功回空清单
  return { ok: true, distros: result.ok ? parseWslDistros(result.text) : [] }
}

// 版本取自各 CLI 自己打印的正文:`wslc 3.0.5.0` / `Docker version 27.3.1, build ...` /
// `WSL 版本: 3.0.5.0`(wsl.exe 的 --version 是中文多行正文,取第一处版本号即为 WSL 自身版本)
const versionOf = (text) => {
  const matched = /(\d+\.\d+\.\d+[\w.-]*)/u.exec(String(text ?? ''))
  return matched === null ? null : matched[1]
}

/**
 * 探测 wslc / wsl / docker 是否可用。一次 `--version` 同时回答"装没装"与"什么版本":
 * 命令不存在、超时、非 0 退出都算不可用,并附上该装什么的提示。
 * wsl.exe 走 readWsl:它的输出是 UTF-16LE,与另外两个 CLI 的解码规则不同。
 * @returns `{ wslc, wsl, docker }`,每项 `{ available, version, error? }`
 */
export async function probeContainerTools({ spawnImpl, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const probeOne = async (bin, kind) => {
    const result = await runTool(spawnImpl, [bin, '--version'], { platform, timeoutMs })
    if (!result.ok) {
      return { available: false, version: null, error: result.error ?? (String(result.text ?? '').trim() || RUNTIME_HINT[kind]) }
    }
    return { available: true, version: versionOf(result.text), raw: String(result.text ?? '').trim() }
  }
  const probeWsl = async () => {
    const result = await readWsl([WSL_BIN, '--version'], { spawnImpl, platform, timeoutMs })
    // wsl.exe --version 在旧版本上是非 0 退出:命令能跑起来就说明装了,版本号有没有另说
    const text = String(result.text ?? '').trim()
    if (result.error !== undefined || (result.ok !== true && text === '')) {
      return { available: false, version: null, error: result.error ?? RUNTIME_HINT[KIND_WSL_BARE] }
    }
    return { available: true, version: versionOf(text), raw: text }
  }
  const [wslc, wsl, docker] = await Promise.all([
    probeOne(WSLC_BIN, KIND_WSLC),
    probeWsl(),
    probeOne(DOCKER_BIN, KIND_DOCKER_LOCAL),
  ])
  return { wslc, wsl, docker }
}

/**
 * 容器的启动前置可用性:容器工具链 + 发行版清单,一次探测填满 buildEnvironmentLaunch 的 available。
 * 发行版清单只在声明了 distro 时才真正需要,探测失败按空清单处理(构建期会因此报环境不存在)。
 */
export async function probeAvailability({ spawnImpl, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const [tools, distros] = await Promise.all([
    probeContainerTools({ spawnImpl, platform, timeoutMs }),
    listWslDistros(spawnImpl, { platform, timeoutMs }),
  ])
  return {
    wslc: tools.wslc.available,
    wsl: tools.wsl.available,
    docker: tools.docker.available,
    wslDistros: distros.distros,
  }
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
