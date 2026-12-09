// 代码详情页「运行当前文件」(DESIGN 3.7):从 owner.absolutePath 识别语言,
// 生成一条只跑一次、不落盘的临时启动文档。
//
// 不落盘是刻意的:按钮语义是"运行正在看的这个文件",写进 .dsh/run/configs.json
// 会让每次点按钮都在用户仓库里留一份配置。临时文档直接交给注册表,仓库配置不受影响。
//
// 这里只做纯计算:路径解析、语言判定、mainClass 推导、启动文档构造全部可单测;
// 路由层只负责读配置、展开变量、调注册表,读写磁盘的都留在那边。
import { stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const API_PREFIX = '/api/run-dashboard'
// 运行当前文件走独立子路径:POST /runs 只认已声明配置,这里由宿主给的绝对路径推导命令
export const RUN_FILE_ROUTE = `${API_PREFIX}/runs/file`
// 工作目录投影与 scan.mjs 同一写法:配置里不写绝对路径
export const WORKSPACE_VAR = '${workspace}'
export const MAIN_CLASS_VAR = '${mainClass}'
// Java 编译产物的常见根(与 scan.mjs 的建议产物一致):缺声明时按存在性探测,
// 都没有就报错,不猜一个跑不起来的类路径
export const JAVA_CLASSPATH_MARKERS = Object.freeze(['target/classes', 'build/classes/java/main'])

// 扩展名 → 语言。判定只看扩展名,不看文件内容:宿主的 absolutePath 不保证本机可读
const LANGUAGES = Object.freeze({
  '.js': 'node',
  '.mjs': 'node',
  '.ts': 'node',
  '.java': 'java',
  '.py': 'python',
  '.go': 'go',
})
export const LANGUAGE_LABEL = Object.freeze({ node: 'Node.js', java: 'Java', python: 'Python', go: 'Go' })
// 可运行的类型清单给用户看,"为什么不支持"要能自证
export const SUPPORTED_HINT = Object.freeze(Object.keys(LANGUAGES).join(' '))

const EXTENSION = /\.[^./\\]+$/u
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u
// 标准源码根:命中之后其后的目录链就是包名
const SOURCE_ROOTS = Object.freeze(['src/main/java', 'src/test/java', 'src/java'])

const failure = (code, message) => ({ ok: false, error: { code, message } })
const slashes = (path) => path.replace(/\\/gu, '/')
const isWindowsAbsolute = (path) => /^[A-Za-z]:\//u.test(path)

/**
 * 路径拆解:目录、文件名、小写扩展名。相对路径缺定义域(执行环境不知道相对谁),一律拒绝。
 * @returns `{ ok: true, value: { absolutePath, directory, fileName, extension } }` 或 `{ ok: false, error }`
 */
export function describePath(absolutePath) {
  if (typeof absolutePath !== 'string' || absolutePath.trim() === '') {
    return failure('file/path', '宿主没有给出文件路径')
  }
  const normalized = slashes(absolutePath.trim())
  if (!isWindowsAbsolute(normalized) && !isAbsolute(normalized)) {
    return failure('file/path', `不是绝对路径: ${absolutePath}`)
  }
  const segments = normalized.split('/')
  const fileName = segments.pop() ?? ''
  if (fileName === '') return failure('file/path', `路径指向目录而不是文件: ${absolutePath}`)
  // 段里剩下的就是所在目录;windows 盘符段原样保留(也是合法目录表达)
  const directory = segments.join('/')
  if (directory === '') return failure('file/path', `路径缺少所在目录: ${absolutePath}`)
  return {
    ok: true,
    value: { absolutePath: normalized, directory, fileName, extension: EXTENSION.exec(fileName)?.[0]?.toLowerCase() ?? '' },
  }
}

/**
 * 语言识别。
 * @returns `{ ok: true, value: { language, label } }` 或 `{ ok: false, error }`
 */
export function languageOf(absolutePath) {
  const described = describePath(absolutePath)
  if (!described.ok) return described
  const { fileName, extension } = described.value
  const language = LANGUAGES[extension]
  if (language === undefined) {
    return failure('file/unsupported', `不支持运行 ${fileName}: 可运行 ${SUPPORTED_HINT}`)
  }
  return { ok: true, value: { language, label: LANGUAGE_LABEL[language] } }
}

/**
 * Java 主类全名。在标准源码根之下时,根之后的目录链即包名;否则从第一个合法标识符目录
 * 往后取包链(单文件 java 常把 package 与仓内目录对齐,前面那些容器路径不属于包名)。
 * 文件名不是合法类名、包目录里有非法段、或根本找不到包目录时拒绝。
 * @returns `{ ok: true, value: { mainClass, sourceRoot } }` 或 `{ ok: false, error }`
 */
export function javaMainClassOf(absolutePath) {
  const described = describePath(absolutePath)
  if (!described.ok) return described
  const { directory, fileName, extension } = described.value
  if (extension !== '.java') return failure('file/language', `不是 Java 源文件: ${fileName}`)
  const simple = fileName.slice(0, -extension.length)
  if (!IDENTIFIER.test(simple)) return failure('file/main-class', `文件名不是合法 Java 类名: ${fileName}`)
  const segments = directory.split('/').filter((segment) => segment !== '')
  for (const root of SOURCE_ROOTS) {
    const parts = root.split('/')
    const at = segments.findIndex((_, index) => parts.every((part, offset) => segments[index + offset] === part))
    if (at < 0) continue
    const packages = segments.slice(at + parts.length)
    if (packages.length === 0 || !packages.every((part) => IDENTIFIER.test(part))) break
    return { ok: true, value: { mainClass: [...packages, simple].join('.'), sourceRoot: segments.slice(0, at + parts.length).join('/') } }
  }
  const start = segments.findIndex((segment) => IDENTIFIER.test(segment))
  if (start < 0) return failure('file/main-class', `无法从路径推导包名(文件不在任何包目录里): ${absolutePath}`)
  const packages = segments.slice(start)
  // 包链里只有开头是合法的(例如 2024-demo 这类容器目录)?那段目录链不是包名,推出来的类不存在
  const bad = packages.findIndex((part) => !IDENTIFIER.test(part))
  if (bad >= 0) {
    // 非法段多半是容器目录(例如 2024-demo):它之后的合法目录链更可能是真包名,一并给出来
    const after = packages.slice(bad + 1)
    const candidate = after.length > 0 && after.every((part) => IDENTIFIER.test(part)) ? [...after, simple].join('.') : null
    const hint = candidate === null ? '' : `; 若包名是 ${candidate}, 请在配置里显式声明`
    return failure('file/main-class', `路径里含不是合法包名的目录段(${packages[bad]}): ${absolutePath}${hint}`)
  }
  return { ok: true, value: { mainClass: [...packages, simple].join('.'), sourceRoot: segments.slice(0, start).join('/') } }
}

/**
 * Java 类路径:声明的编译产物优先,否则按常见目录探测;都没有就报错,不猜一个跑不起来的类路径。
 * 探测本身是 IO,所以这个函数是异步的——调用方 await 它,不要指望同步返回。
 * @param options - `{ directory, compiledDir, isDirectory }`;isDirectory 可以是同步判定或 Promise
 * @returns `{ ok: true, value: { classpath, source } }` 或 `{ ok: false, error }`
 */
export async function javaClasspathOf({ directory = WORKSPACE_VAR, compiledDir, isDirectory } = {}) {
  if (typeof compiledDir === 'string' && compiledDir.trim() !== '') {
    return { ok: true, value: { classpath: compiledDir.trim(), source: 'project' } }
  }
  const probe = typeof isDirectory === 'function' ? isDirectory : () => false
  for (const marker of JAVA_CLASSPATH_MARKERS) {
    if ((await probe(marker)) === true) return { ok: true, value: { classpath: `${WORKSPACE_VAR}/${marker}`, source: 'detected' } }
  }
  return failure(
    'file/classpath',
    `找不到 Java 编译产物(${JAVA_CLASSPATH_MARKERS.join(' / ')}, 相对 ${directory}): 先编译工程, 或在配置里声明该文件的 mainClass 与 run`,
  )
}

/**
 * 目录存在性探测,供 javaClasspathOf 注入。目录取文件所在目录的绝对路径,
 * 工作目录投影(cwd)在启动时才展开,这里按同一棵目录树判断产物是否真的在。
 * @param directory - 文件所在目录的绝对路径
 */
export function directoryProbe(directory) {
  return (relativeMarker) => stat(join(directory, ...relativeMarker.split('/')))
    .then((info) => info.isDirectory(), () => false)
}

// 路径按段切成可比较的形式:归一分隔符、丢掉空段与 ".",盘符段保留(比较时单独判大小写)
const segmentsOf = (path) => slashes(String(path ?? '')).split('/').filter((segment) => segment !== '' && segment !== '.')

/**
 * 工作目录内的相对路径:文件不在工作目录里时返回 null。
 * 按目录段比较而不是字符串前缀:"C:/app" 不能匹配 "C:/app2/a.js"。
 * @returns posix 写法的相对路径,或 null
 */
export function relativeTo(workspace, absolutePath) {
  const from = segmentsOf(workspace)
  const target = describePath(absolutePath)
  if (from.length === 0 || !target.ok) return null
  const to = segmentsOf(target.value.absolutePath)
  if (to.length <= from.length) return null
  // 两个盘符都存在时先比盘符(大小写不敏感),其余段逐字比较
  if (from.length > 0 && to.length > 0 && isWindowsAbsolute(`${from[0]}/`) !== isWindowsAbsolute(`${to[0]}/`)) return null
  const drive = isWindowsAbsolute(`${from[0]}/`) ? 1 : 0
  if (drive === 1 && from[0].toLowerCase() !== to[0].toLowerCase()) return null
  for (let index = drive; index < from.length; index += 1) {
    if (from[index] !== to[index]) return null
  }
  return to.slice(from.length).join('/')
}

/**
 * 语言 → 启动文档。结构化路径优先,只有 go 需要 shell 语法。
 * 文件在工作目录内时用工作目录投影表达,否则退回绝对路径——投影只在真能指到文件时才用。
 * 命令行的引用与 .bat 载体由 command.mjs 统一处理。
 * @param options - `{ workspace, classpath, isDirectory }`;workspace 缺省时一律走绝对路径
 * @returns `{ ok: true, value: { name, type, mainClass?, run } }` 或 `{ ok: false, error }` 的 Promise
 */
export async function runSpecOf(absolutePath, { workspace, classpath, isDirectory } = {}) {
  const language = languageOf(absolutePath)
  if (!language.ok) return language
  const described = describePath(absolutePath)
  const { fileName, directory, absolutePath: full } = described.value
  const { language: kind } = language.value
  const inside = typeof workspace === 'string' && workspace !== '' ? relativeTo(workspace, full) : null
  const file = inside === null ? full : `${WORKSPACE_VAR}/${inside}`
  if (kind === 'node') return { ok: true, value: { name: fileName, type: kind, run: { command: 'node', args: [file] } } }
  if (kind === 'python') return { ok: true, value: { name: fileName, type: kind, run: { command: 'python', args: [file] } } }
  if (kind === 'go') return { ok: true, value: { name: fileName, type: kind, run: { shellCommand: `go run ${file}` } } }
  const main = javaMainClassOf(absolutePath)
  if (!main.ok) return main
  const resolved = await javaClasspathOf({ directory, compiledDir: classpath, isDirectory })
  if (!resolved.ok) return resolved
  return {
    ok: true,
    value: {
      name: fileName,
      type: kind,
      // D12:mainClass 是顶层字段,run.args 里的 ${mainClass} 只是它的投影
      mainClass: main.value.mainClass,
      run: { command: 'java', args: ['-cp', resolved.value.classpath, MAIN_CLASS_VAR] },
    },
  }
}

// 按钮 title 用的语言名;不支持时为 null,调用方据此决定禁用文案
export const labelOf = (absolutePath) => {
  const language = languageOf(absolutePath)
  return language.ok ? language.value.label : null
}

/**
 * 本机视角的文件探测:文件不存在时仍放行(绝对路径可能属于别处,能不能跑由 PTY 说),
 * 但确实存在且不是普通文件时拒绝。目录取路径里的目录,不跟随符号链接。
 * @param options - `{ statImpl }`:允许测试注入
 * @returns 探测结果的 Promise,形状同 {@link probeFile}
 */
export function probeFile(absolutePath, { statImpl = null } = {}) {
  const described = describePath(absolutePath)
  if (!described.ok) return Promise.resolve(described)
  const { absolutePath: normalized, directory } = described.value
  const statFile = statImpl ?? stat
  return statFile(normalized).then(
    (info) => ({ ok: true, ...described.value, kind: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other' }),
    (error) => (error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
      ? { ok: true, ...described.value, kind: 'missing' }
      : { ok: false, error: { code: 'file/stat', message: `无法读取文件信息: ${String(error?.message || error)}` } }),
  )
}