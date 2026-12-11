// 项目扫描(DESIGN 3.3 / D13):按需识别工程类型,给出建议配置,只读不写。
// 落盘由调用方在用户勾选后经路由执行,这里不碰磁盘写。
//
// 成本口径按"候选工程数"计,不按"文件数"计:
//   一个工作区里绝大多数文件对扫描毫无用处(构建产物、媒体、依赖),把它们算进预算
//   会让预算在字母序靠前的大目录里烧光,后面几十个工程一个都轮不到。
//   所以遍历只记录探测需要的文件名,预算分两道:
//     maxProjects —— 真正的成本闸门,数的是候选工程目录;
//     maxDirs     —— 目录数兜底,防止病态目录树把一次请求拖死。
//   truncated 只在"确实漏掉候选工程"时才置真;跳过构建/缓存目录不算截断。
// 符号链接与 Junction 一律不跟(环与跳出工作区的路径都从源头断掉)。
//
// 生成的配置一律用画布变量(不写绝对路径),换了工作目录的机器上也能直接用。
import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, sep } from 'node:path'

// 目录层数硬上限(0 是扫描根)。Java 入口类 `src/main/java/com/demo/Application.java`
// 相对模块根就是 6 层,模块根本身还可能嵌在工作区几层目录之下:本机真实工作区实测最深 12 层。
// 深度不是成本闸门(14k 目录、13 层的真实目录树不到 1 秒扫完),所以给足余量。
export const SCAN_MAX_DEPTH = 12
// 候选工程数硬上限:真实工作区实测不到 700 个工程目录,留同一量级余量
export const SCAN_MAX_PROJECTS = 2000
// 目录遍历数兜底:只在病态目录树上触发,触发即如实上报 truncated
export const SCAN_MAX_DIRS = 20000
// 认 java 源码根时的额外下探层数:模块目录名与 pom 声明不一致时,源码根会藏得更深
export const JAVA_SOURCE_SCAN_DEPTH = 20

// 跳过目录:只收确定不含工程定义的构建产物、语言缓存、编辑器与系统状态目录。
// 刻意不做"按名字猜业务"的模糊匹配:assets / data / docs 这类名字里可能真有源码,
// 跳过它们丢的是工程而不是噪声;媒体与产物文件的噪声由候选工程预算与文件白名单消化。
export const SKIP_DIRECTORIES = Object.freeze([
  // 依赖与版本库
  'node_modules', 'bower_components', 'jspm_packages', '.git', '.hg', '.svn',
  // 虚拟环境与依赖缓存
  '.venv', 'venv', 'virtualenv', 'vendor', 'Pods',
  // 通用构建产物
  'dist', 'build', 'target', 'coverage',
  // 前端框架产物与构建缓存
  '.next', '.nuxt', '.output', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  '.angular', '.expo', '.vercel', '.netlify',
  // 语言级缓存与工具状态
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox',
  '.gradle', '.mvn', '.cargo', '.terraform',
  // 编辑器与 IDE 状态
  '.idea', '.vscode', '.history', '.vs',
  // Windows 系统目录:回收站与卷影信息里全是别人的旧文件
  '$RECYCLE.BIN', 'System Volume Information',
])
// 隐藏目录默认跳过:测试工位、缓存、编辑器状态里没有用户的项目定义,却常常成千上万个条目
const isHidden = (name) => name.startsWith('.')
// 单个清单文件读取上限:只防巨型文件拖死扫描,正常清单远小于此
export const MAX_MANIFEST_BYTES = 256 * 1024

// 清单文件名:一个目录里有其中任何一个就是候选工程
export const PROJECT_MANIFESTS = Object.freeze([
  'package.json', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml',
])
// 入口文件名:没有清单也可能单独跑起来(散装 go / python 工程)
export const PROJECT_ENTRIES = Object.freeze(['__main__.py', 'main.go'])

const DOTNET_PROJECT = /\.csproj$/iu
const JAVA_ENTRY = /Application\.java$/u
// 类名带这些词的是启动器基类、组合注解、测试桩或管理端,不是独立服务
const CLASS_VARIANT = /Spring|Boot|Test|Admin|Management/iu
const JAVA_SOURCE = 'src/main/java/'
// 源码根的目录名(不带尾斜杠):用于判断"候选目录本身就是源码根"
const sourceRootName = JAVA_SOURCE.replace(/\/+$/u, '')
// 构建包装脚本:工程自带包装器时用它,不受机器上 mvn / gradle 版本影响
export const WRAPPERS = Object.freeze({ maven: 'mvnw', gradle: 'gradlew' })
// gradle 的可启动声明:application 插件(含 kotlin-dsl 的 id("application") 写法)
const SPRING_APPLICATION_PLUGIN = /["']application["']/u
// spring-boot 的 gradle 插件:有它才是可启动服务,普通的 application 插件只是一个 java 可执行程序
const SPRING_BOOT_GRADLE_PLUGIN = /org\.springframework\.boot/u
// 可执行启动脚本(Windows 上是 .cmd,内容与无扩展名版本一致)
const WRAPPER_FILES = Object.freeze({ mvnw: ['mvnw', 'mvnw.cmd'], gradlew: ['gradlew', 'gradlew.bat'] })
// 任意探测文件名 → 所在目录算一个候选工程
const isProjectFile = (name) => PROJECT_MANIFESTS.includes(name)
  || PROJECT_ENTRIES.includes(name)
  || DOTNET_PROJECT.test(name)
  || JAVA_ENTRY.test(name)
  || Object.values(WRAPPER_FILES).some((list) => list.includes(name))

// 生命周期钩子生成的配置等于"安装/发布一次",不是运行服务。只排除它们,其余 script 全要
const LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly',
  'prepack', 'postpack', 'publish', 'postpublish', 'preversion', 'version', 'postversion',
])
const SCRIPT_ID = /[^A-Za-z0-9._:-]+/gu
// 建议配置的 id 前缀按工程类型区分:同一目录有两套工程时不会互相顶掉
const KIND_PREFIX = Object.freeze({ node: 'npm', java: 'java', python: 'python', go: 'go', cargo: 'cargo', dotnet: 'dotnet' })
// 建议配置 → 正式配置时保留的字段,扫描注记(kind/source/enabled)不进配置文件
const CONFIG_KEYS = Object.freeze(['id', 'name', 'type', 'mainClass', 'cwd', 'env', 'runtime', 'readyPattern', 'isService', 'stopSignal', 'build', 'run', 'environment', 'instanceLimit'])

// 工作目录内部的相对路径一律用 / 分隔,配置在任何平台上都能读
export const toPosixRelative = (from, to) => relative(from, to).split(sep).join('/')

// 配置里引用工作目录内文件时统一走 ${workspace} 投影,不写绝对路径
const workspaceRef = (directory) => (directory === '' || directory === '.' ? '${workspace}' : `\${workspace}/${directory}`)

const dirOf = (file) => {
  const directory = posix.dirname(file)
  return directory === '' ? '.' : directory
}

const joinPath = (directory, name) => (directory === '.' || directory === '' ? name : `${directory}/${name}`)
const underDirectory = (file, directory) => directory === '.' || file.startsWith(`${directory}/`)
// 相对路径表达成 join() 认的形态:'.' 前缀在 Windows 上会被吞掉
const absoluteOf = (root, file) => (file === '.' ? root : join(root, ...file.split('/')))
// a 相对 b 的 posix 路径;同一目录时给 '.'
const relFrom = (from, file) => {
  const value = toPosixRelative(absoluteOf('.', from), absoluteOf('.', file))
  return value === '' ? '.' : value.replace(/^\.\//u, '')
}

// id 只允许配置校验接受的字符集:前缀里的标点(包名里的 @、/ 等)统一换成分隔符
const sanitizeId = (text) => String(text)
  .replace(SCRIPT_ID, '-')
  .replace(/^[^A-Za-z0-9]+/u, '')
  .replace(/[-]+$/u, '')
  .replace(/^$/, 'scan')

const readManifest = async (path) => {
  try {
    const text = await readFile(path, 'utf8')
    return text.length > MAX_MANIFEST_BYTES ? text.slice(0, MAX_MANIFEST_BYTES) : text
  } catch {
    return null
  }
}

const safeJson = (text) => {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 主类全名:从 src/main/java 起的路径去掉前缀与 .java 后缀
export function mainClassOf(relativePath) {
  const normalized = relativePath.replace(/\\/gu, '/')
  const index = normalized.indexOf(JAVA_SOURCE)
  const tail = index === -1 ? normalized : normalized.slice(index + JAVA_SOURCE.length)
  return tail.endsWith('.java') ? tail.slice(0, -'.java'.length).split('/').join('.') : null
}

// python 模块名:相对清单根的包路径以点连接(__main__.py 的父目录就是模块)
export const moduleOf = (relativePath, root = '.') => {
  const normalized = relativePath.replace(/\\/gu, '/')
  const prefix = root === '.' || root === '' ? '' : `${root}/`
  const tail = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized
  const parts = tail.split('/').filter((part) => part !== '' && part !== '.' && part !== '__main__.py')
  return parts.length === 0 ? null : parts.join('.')
}

// Cargo.toml 的 [package] name
export const nameOfToml = (text) => /^\s*name\s*=\s*"([^"]+)"/mu.exec(text ?? '')?.[1] ?? null
// Go module 行:取路径最后一段作为二进制名
export const nameOfGoMod = (text) => {
  const matched = /^\s*module\s+(\S+)/mu.exec(text ?? '')
  return matched === null ? null : matched[1].split('/').filter((part) => part !== '').pop() ?? null
}

// pom 是否声明 spring-boot-maven-plugin:这是"该模块可独立启动"的声明式证据。
// 不按名字猜:同一批仓库里真实存在名字带 Application 却不可启动的类
// (注解包里的组合注解、启动器基类、测试桩),靠类名判定会把它们全扫成服务
export const isSpringBootPom = (text) => (text ?? '').includes('spring-boot-maven-plugin')
// 聚合 pom 的 <module> 声明:只认声明过的模块,未声明的目录(构建产物、临时拷贝)不提供配置
export const modulesOfPom = (text) => [...String(text ?? '').matchAll(/<module>\s*([^<\s]+)\s*<\/module>/gu)]
  .map((matched) => matched[1].replace(/\\/gu, '/').replace(/\/+$/u, ''))

/**
 * 有界遍历。只收集探测需要的文件名,不收集全部文件。
 *
 * 深度以"目录层"计:root 是第 0 层,maxDepth 是硬上限,超过整支不进入。
 * 预算两道:maxProjects 数候选工程目录(有清单或入口文件),maxDirs 数访问目录数兜底。
 * 跳过名单在进入目录前判定:依赖与产物目录内部一个条目都不计入,也不吃预算。
 * @param root - 工作目录绝对路径
 * @param options - `{ maxDepth, maxProjects, maxDirs, skipDirectory }`
 * @returns `{ files, projects, skipped, dirs, truncated, reachedDepth }`;
 *   files 是相对 root 的 posix 路径,projects 是候选工程目录
 */
export async function walkProject(root, {
  maxDepth = SCAN_MAX_DEPTH,
  maxProjects = SCAN_MAX_PROJECTS,
  maxDirs = SCAN_MAX_DIRS,
  skipDirectory = (name) => SKIP_DIRECTORIES.includes(name),
} = {}) {
  const files = []
  const projects = []
  const skipped = []
  let dirs = 0
  let truncated = false
  let reachedDepth = 0

  const visit = async (dir, depth) => {
    if (truncated) return
    let list
    try {
      list = await readdir(dir, { withFileTypes: true })
    } catch {
      // 权限不足或目录在扫描途中消失:跳过这一支,不中断整体扫描
      return
    }
    // 排序保证同一工程多次扫描结果稳定(UI 上不会每次换个顺序)
    list.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    const kept = []
    for (const entry of list) {
      const absolute = join(dir, entry.name)
      const rel = toPosixRelative(root, absolute)
      // 符号链接、Junction、设备、socket 一律不收:链接可能成环或跳出工作区,从头断掉
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const nextDepth = depth + 1
        if (skipDirectory(entry.name) || isHidden(entry.name)) {
          skipped.push(rel)
          continue
        }
        if (nextDepth > maxDepth) continue
        if (dirs >= maxDirs) {
          // 目录预算用尽:剩下的分支一个都进不去,可能真的漏掉工程
          truncated = true
          continue
        }
        dirs += 1
        reachedDepth = Math.max(reachedDepth, nextDepth)
        await visit(absolute, nextDepth)
        continue
      }
      if (!entry.isFile()) continue
      if (!isProjectFile(entry.name)) continue
      // 入口类落在源码根深处:该目录是某个工程的源码根,不是一个新的候选工程
      if (JAVA_ENTRY.test(entry.name) && toPosixRelative(root, dir).includes(JAVA_SOURCE)) {
        files.push(rel)
        continue
      }
      kept.push(rel)
    }
    if (kept.length === 0) return
    if (projects.length >= maxProjects) {
      // 工程配额已满:这一个目录的工程看不到,如实上报
      truncated = true
      return
    }
    projects.push(toPosixRelative(root, dir) || '.')
    for (const rel of kept) files.push(rel)
  }

  await visit(root, 0)
  return { files, projects, skipped, dirs, truncated, reachedDepth }
}

/**
 * node:package.json 的每条 script 一条配置。start / test 保留,生命周期钩子不生成。
 */
export function nodeSuggestions(manifest, directory) {
  const scripts = manifest?.scripts
  if (scripts === null || typeof scripts !== 'object') return []
  return Object.entries(scripts)
    .filter(([name]) => typeof name === 'string' && name !== '' && !LIFECYCLE_SCRIPTS.has(name))
    .map(([name]) => ({
      id: sanitizeId(`${KIND_PREFIX.node}:${directory === '.' ? '' : `${directory}:`}${name}`),
      name: `${name}${directory === '.' ? '' : ` (${directory})`}`,
      type: 'node',
      cwd: workspaceRef(directory),
      run: { command: 'npm', args: ['run', name] },
      isService: true,
    }))
}

// JVM 输出按 UTF-8 直出:Windows 控制台默认字符集会让中文日志落成乱码
const JAVA_ENCODING_ARGS = Object.freeze(['-Dfile.encoding=UTF-8', '-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8'])

// java:一个入口类一条运行配置。scope 是构建作用域(单模块工程 = 工程根,
// 多模块工程 = 装有 pom 的最近模块),工程根与构建作用域不同时用 -f 指向模块的 pom;
// 类路径始终是工程根的 target/classes,因为 repackage 会把模块连同依赖一起放进根的产物
const javaEntryOf = ({ root, scope, mainClass, wrapper = null, gradle = false, gradleTask = null }) => {
  const cwd = workspaceRef(root)
  const simple = mainClass.split('.').pop()
  const nested = scope !== root
  const classes = gradle
    ? `${nested ? `${scope}/` : ''}build/classes/java/main`
    : 'target/classes'
  const build = gradle
    ? { command: wrapper ?? 'gradlew', args: [gradleTask ?? 'classes'], cwd, outputs: [classes] }
    : nested
      ? { command: wrapper ?? 'mvn', args: ['-q', '-f', `${workspaceRef(scope)}/pom.xml`, '-DskipTests', 'compile'], cwd, outputs: [classes] }
      : { command: wrapper ?? 'mvn', args: ['-q', '-DskipTests', 'compile'], cwd, outputs: [classes] }
  return [{
    id: sanitizeId(`${KIND_PREFIX.java}:${root === '.' ? simple : `${root}:${simple}`}`),
    name: `${mainClass}${root === '.' ? '' : ` (${root})`}`,
    type: 'java',
    mainClass,
    cwd,
    build,
    run: { command: 'java', args: [...JAVA_ENCODING_ARGS, '-cp', `${cwd}/${classes}`, mainClass] },
    isService: true,
  }]
}

// 保留旧签名:单模块工程的建议(工程根即构建作用域)
export function javaSuggestions({ directory, mainClass, buildTool }) {
  return javaEntryOf({ root: directory, scope: directory, mainClass, gradle: buildTool === 'gradle' })
}

export function moduleJavaSuggestions({ root, scope, mainClass, wrapper = null }) {
  return javaEntryOf({ root, scope, mainClass, wrapper })
}

export function gradleModuleSuggestions({ project, module, mainClass, wrapper = null }) {
  return javaEntryOf({
    root: project,
    scope: module,
    mainClass,
    wrapper,
    gradle: true,
    // 工程根本身的任务不带路径前缀
    gradleTask: module === project ? 'classes' : `:${module.split('/').join(':')}:classes`,
  })
}

export function pythonSuggestions({ directory, module }) {
  return [{
    id: sanitizeId(`${KIND_PREFIX.python}:${directory === '.' ? module : `${directory}:${module}`}`),
    name: `${module}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'python',
    cwd: workspaceRef(directory),
    run: { command: 'python', args: ['-m', module] },
    isService: true,
  }]
}

export function goSuggestions({ directory, module }, platform = process.platform) {
  // go build -o <name> 在 Windows 上会自行补 .exe,产物与启动路径都得跟着变,
  // 否则建议出来的 `./<name>` 在 cmd 里根本不可执行
  const output = platform === 'win32' ? `${module}.exe` : module
  const runPath = platform === 'win32' ? output : `./${output}`
  return [{
    id: sanitizeId(`${KIND_PREFIX.go}:${directory === '.' ? module : `${directory}:${module}`}`),
    name: `${module}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'go',
    cwd: workspaceRef(directory),
    build: { command: 'go', args: ['build', '-o', output, '.'], cwd: workspaceRef(directory), outputs: [output] },
    run: { command: runPath, args: [] },
    isService: true,
  }]
}

export function cargoSuggestions({ directory, packageName }) {
  return [{
    id: sanitizeId(`${KIND_PREFIX.cargo}:${directory === '.' ? packageName : `${directory}:${packageName}`}`),
    name: `${packageName}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'cargo',
    cwd: workspaceRef(directory),
    build: { command: 'cargo', args: ['build'], cwd: workspaceRef(directory), outputs: ['target/debug'] },
    run: { command: 'cargo', args: ['run'] },
    isService: true,
  }]
}

export function dotnetSuggestions({ directory, projectFile }) {
  const stem = projectFile.replace(/\.csproj$/iu, '')
  const projectRef = `${workspaceRef(directory)}/${projectFile}`
  return [{
    id: sanitizeId(`${KIND_PREFIX.dotnet}:${directory === '.' ? stem : `${directory}:${stem}`}`),
    name: `${stem}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'dotnet',
    cwd: workspaceRef(directory),
    build: { command: 'dotnet', args: ['build', projectRef], cwd: workspaceRef(directory), outputs: [] },
    run: { command: 'dotnet', args: ['run', '--project', projectRef] },
    isService: true,
  }]
}

// 目录 dir 里有没有某个包装脚本(Windows 上 .cmd 版同样算)
const wrapperIn = (files, directory, kind) => {
  const candidates = WRAPPER_FILES[WRAPPERS[kind]]
  return candidates.find((name) => files.includes(joinPath(directory, name)))
    ? WRAPPERS[kind]
    : null
}

/**
 * 在候选工程目录下认源码根,返回相对 root 的入口类路径。
 * 只读目录不读文件内容:源码根命名固定(src/main/java),走一遍目录名即可。
 * 目的是覆盖模块嵌套很深、默认遍历深度够不着的仓库;预算按候选工程计,不走全树。
 * @param root - 工作目录绝对路径
 * @param directories - 相对 root 的候选目录集合;目录本身是源码根时直接收录
 * @param depth - 从候选目录再往下最多走几层
 */
async function javaSourceEntries(root, directories, depth = JAVA_SOURCE_SCAN_DEPTH) {
  const found = []
  const visit = async (directory, budget) => {
    if (budget > depth) return
    let list
    try {
      list = await readdir(absoluteOf(root, directory), { withFileTypes: true })
    } catch {
      return
    }
    const names = list
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && !isHidden(entry.name) && !SKIP_DIRECTORIES.includes(entry.name))
      .map((entry) => entry.name)
      .sort()
    if (names.includes('src')) found.push(...await javaEntriesUnder(root, joinPath(directory, JAVA_SOURCE)))
    for (const name of names) {
      if (name === 'src') continue
      await visit(joinPath(directory, name), budget + 1)
    }
  }
  for (const directory of [...directories].sort()) {
    if (depth > 0) {
      await visit(directory, 0)
      continue
    }
    // 不再下探时,目录本身就必须是源码根
    if (directory === sourceRootName || directory.endsWith(`/${sourceRootName}`)) {
      found.push(...await javaEntriesUnder(root, directory))
    }
  }
  return found
}

// 递归列出源码根下以 Application 结尾的类文件
async function javaEntriesUnder(root, sourceRoot) {
  const found = []
  const visit = async (directory) => {
    let list
    try {
      list = await readdir(absoluteOf(root, directory), { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of list) {
      if (entry.isSymbolicLink()) continue
      const next = joinPath(directory, entry.name)
      if (entry.isDirectory()) {
        if (isHidden(entry.name) || SKIP_DIRECTORIES.includes(entry.name)) continue
        await visit(next)
        continue
      }
      if (entry.isFile() && JAVA_ENTRY.test(entry.name)) found.push(next)
    }
  }
  await visit(sourceRoot)
  return found
}

/**
 * 类名带 Application 但源码里不是可启动类:组合注解与抽象基类。
 * 只读一次入口类源码,命中即排除;读不到时按可启动处理(fail-open)
 */
async function isNonBootable(read, file) {
  const text = await read(file)
  if (text === null) return false
  return /@interface\s+\S+/u.test(text) || new RegExp(`abstract\\s+class\\s+${posix.basename(file, '.java')}`, 'u').test(text)
}

/**
 * 扫描工作目录并给出建议配置。只读:不落盘、不改工程文件。
 * @param workspace - 工作目录绝对路径
 * @param options - `{ maxDepth, maxProjects, maxDirs, readFileImpl }`
 * @returns `{ ok, workspace, suggestions, summary, markers, projects, dirs, truncated, skipped, limits }`
 */
export async function scanProject(workspace, {
  maxDepth = SCAN_MAX_DEPTH,
  maxProjects = SCAN_MAX_PROJECTS,
  maxDirs = SCAN_MAX_DIRS,
  platform = process.platform,
  readFileImpl = readManifest,
} = {}) {
  const walk = await walkProject(workspace, { maxDepth, maxProjects, maxDirs })
  const suggestions = []
  const summary = { node: 0, java: 0, python: 0, go: 0, cargo: 0, dotnet: 0 }
  const push = (kind, source, entries) => {
    for (const entry of entries) {
      // scanDir 是注记:落盘前要把目录换成相对工作目录的表达(anchorSuggestion)
      suggestions.push({ ...entry, kind, source, enabled: false, scanDir: workspace })
      summary[kind] += 1
    }
  }
  const read = (file) => readFileImpl(absoluteOf(workspace, file))
  // 同类清单按目录归组:同一目录下的清单与入口文件属于同一工程
  const byManifestName = (matches) => {
    const groups = new Map()
    for (const file of walk.files) {
      if (!matches(posix.basename(file))) continue
      const directory = dirOf(file)
      const list = groups.get(directory) ?? []
      list.push(file)
      groups.set(directory, list)
    }
    return groups
  }

  // node:package.json 的每条 script 一条配置
  for (const [, list] of byManifestName((base) => base === 'package.json')) {
    push('node', list[0], nodeSuggestions(safeJson(await read(list[0])), dirOf(list[0])))
  }

  // java:只认 spring-boot-maven-plugin 声明过的工程,关键是"在哪个工程里构建"。
  // 启动器基类、组合注解这类类名带 Application 但不可启动的类实打实存在,
  // 所以不看类名猜,而是看类所在的 jar 会落在哪个工程的 target 里。
  // 插件可以写在 <pluginManagement> 里由子模块按需引入,也可能只写在子模块自己身上,
  // 所以"某个工程根(或它的某个子模块)声明过插件"就算这一类工程。
  const pomFiles = walk.files.filter((file) => posix.basename(file) === 'pom.xml')
  const pomByDir = new Map(pomFiles.map((file) => [dirOf(file), file]))
  const pomDirs = new Set(pomByDir.keys())
  const gradleFiles = walk.files.filter((file) => posix.basename(file) === 'build.gradle' || posix.basename(file) === 'build.gradle.kts')
  const gradleByDir = new Map(gradleFiles.map((file) => [dirOf(file), file]))
  const modulesByDir = new Map()
  const springPoms = new Set()
  for (const file of pomFiles) {
    const text = await read(file)
    modulesByDir.set(dirOf(file), modulesOfPom(text))
    if (isSpringBootPom(text)) springPoms.add(dirOf(file))
  }
  const springGradle = new Set()
  for (const file of gradleFiles) {
    const text = await read(file)
    if (text !== null && SPRING_BOOT_GRADLE_PLUGIN.test(text) && SPRING_APPLICATION_PLUGIN.test(text)) springGradle.add(dirOf(file))
  }
  // 工程根 = 不被任何聚合 pom / settings.gradle include 声明为模块的构建单元
  const declared = new Set()
  for (const [directory, modules] of modulesByDir) {
    for (const module of modules) declared.add(joinPath(directory, module))
  }
  for (const file of gradleFiles) {
    const text = (await read(file)) ?? ''
    for (const matched of text.matchAll(/include\s*\('([^']+)'\)/gu)) declared.add(joinPath(dirOf(file), matched[1].replace(/:/gu, '/').replace(/^/u, '')))
  }
  const projectRootOf = (directory, fallback = '.') => {
    // 声明链对不上的模块目录不在遍历结果里时,以调用方给的兜底根为准
    for (let current = directory; ; current = dirOf(current)) {
      if ((pomDirs.has(current) || gradleByDir.has(current)) && !declared.has(current)) return current
      if (current === '.' || current === '') return fallback
    }
  }
  // 嵌套但没被聚合 pom 声明的模块(目录名与声明不一致的仓库里很常见):
  // 从工程根重新走一遍 <module> 声明与实际目录,找到能走到的最后一个模块目录。
  // 这一层目录名不在声明里时,只有"只剩一个声明候选、而实际目录正好在它的位置下面"
  // 才算对齐成功;对不上就是失配,不拿唯一性硬套
  const resolveModule = (root, moduleDirectory) => {
    if (moduleDirectory === root || moduleDirectory === '') return { scope: root, module: root, declared: true }
    const parts = moduleDirectory.slice(root === '.' ? 0 : root.length + 1).split('/')
    let scope = root
    let built = root
    let declaredHere = true
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]
      const next = joinPath(built, part)
      if ((modulesByDir.get(scope) ?? []).includes(part)) {
        // 目录名与声明一致:父目录里必须有这个 pom
        if (!pomDirs.has(next)) break
        built = next
        scope = next
        continue
      }
      // 这一层目录没被声明:唯一候选就是这一层唯一剩下的模块
      const remaining = parts.slice(index + 1)
      const candidates = (modulesByDir.get(scope) ?? []).filter((module) => !remaining.includes(module))
      if (candidates.length !== 1) {
        declaredHere = false
        break
      }
      scope = joinPath(scope, candidates[0])
    }
    // 走完整条路径才算认得上这个模块;中途断掉就是失配
    return { scope, module: built, declared: declaredHere && built === moduleDirectory }
  }
  // 模块目录是否恰好落在某个声明条目的位置:这条子路径在声明链里走得通。
  // 调用方已经确认过这不是工程根本身时,才按"直属模块"判(声明链必须真的走出一步)
  const moduleDeclared = (root, moduleDirectory) => {
    // 根自己就是工程根,不需要任何声明
    if (moduleDirectory === root) return true
    return resolveModule(root, moduleDirectory).declared === true
  }
  // 构建作用域:工程根往下第一个自带 pom / build.gradle 的目录(多模块工程的入口类常在这一层)
  const buildScopeOf = (root, moduleDirectory) => {
    if (moduleDirectory === root) return root
    for (let current = moduleDirectory; ; current = dirOf(current)) {
      if (pomDirs.has(current) || gradleByDir.has(current) || current === root) return current
    }
  }
  // 工程根 → 这一支里有没有 spring-boot 声明(含根自己与所有子模块)
  const rootsWithSpring = new Set()
  const springDirectories = [...springPoms, ...springGradle]
  for (const directory of springDirectories) {
    // 声明在子模块身上时,归到它的工程根
    const root = projectRootOf(directory)
    rootsWithSpring.add(root)
    // 工程根自己声明 spring-boot 时,失配的模块会退回工程根坐标系:它们也在这一支里,同样算数
    if (springPoms.has(root) || springGradle.has(root)) rootsWithSpring.add(directory)
  }
  // 补探到的入口类按规范化路径去重:主遍历与源码根探测可能给出同一个文件的不同写法
  const scanKey = (file) => posix.normalize(file).replace(/^\.\//u, '')
  const scanned = new Set(walk.files.map(scanKey))
  for (const file of await javaSourceEntries(workspace, [...rootsWithSpring, ...springDirectories], JAVA_SOURCE_SCAN_DEPTH)) {
    if (!scanned.has(scanKey(file))) { scanned.add(scanKey(file)); walk.files.push(file) }
  }
  // 探 java 的源码根。只认"构建声明得通的模块":声明的模块目录与带 pom 的模块目录
  // 一致时源码根就在声明处;声明链对不上的模块之后会退回工程根,所以这里只补
  // 深度够不着的模块,不按目录去猜归属
  const candidateRoots = new Set()
  const unresolvedRoots = new Set()
  const consider = (root, directory) => {
    const resolved = resolveModule(root, directory)
    // 声明对不上只影响这个模块,不把整个工程判死:其余模块照样能推坐标系
    if (moduleDeclared(root, directory)) candidateRoots.add(directory)
    else unresolvedRoots.add(root)
    return resolved
  }
  for (const root of rootsWithSpring) {
    candidateRoots.add(root)
    for (const directory of [...pomDirs, ...gradleByDir.keys()]) {
      if (underDirectory(directory, root)) consider(root, directory)
    }
  }
  for (const file of await javaSourceEntries(workspace, candidateRoots, 0)) {
    if (!scanned.has(scanKey(file))) { scanned.add(scanKey(file)); walk.files.push(file) }
  }
  // 入口类也可能位于默认遍历深度之下:对已认出来的源码根再补一次探测。
  // 主遍历已经覆盖的入口类不会重复收录;候选目录就是源码根本身,不再下探
  const moduleDirectories = new Set()
  for (const file of walk.files) {
    if (!JAVA_ENTRY.test(posix.basename(file)) || !file.includes(JAVA_SOURCE)) continue
    const marker = file.indexOf(`/${JAVA_SOURCE}`)
    moduleDirectories.add(marker < 0 ? dirOf(file) : `${file.slice(0, marker)}/${JAVA_SOURCE}`)
  }
  for (const file of await javaSourceEntries(workspace, moduleDirectories, 0)) {
    if (!scanned.has(scanKey(file))) { scanned.add(scanKey(file)); walk.files.push(file) }
  }
  // 模块声明与目录对不上的入口类:记下来,不猜它的构建坐标系
  const unmatchedEntries = []
  // 工程根下已经不是目录的声明条目:模块改名或删掉,声明的坐标系整条不可靠
  const staleDeclarations = new Set()
  for (const root of rootsWithSpring) {
    for (const module of modulesByDir.get(root) ?? []) {
      if (!pomDirs.has(joinPath(root, module))) staleDeclarations.add(root)
    }
  }
  // 声明链失效的模块退回工程根:工程根从它的上级配置找,模块自身不再当根
  const staleModule = (directory) => {
    if (directory === '.') return true
    const parent = dirOf(directory) === '' ? '.' : dirOf(directory)
    const root = projectRootOf(parent, '')
    return root !== '' && staleDeclarations.has(root) && !moduleDeclared(root, directory)
  }
  for (const file of walk.files) {
    // 只看 basename 判入口类:路径里 src/main/java 的位置留给下面推模块目录
    if (!JAVA_ENTRY.test(posix.basename(file)) || !file.includes(JAVA_SOURCE)) continue
    // 入口类所在模块目录 = src/main/java 之前的那段目录
    const marker = file.indexOf(`/${JAVA_SOURCE}`)
    const moduleDirectory = marker < 0
      ? (pomDirs.has(dirOf(file)) ? dirOf(file) : '.')
      : (file.slice(0, marker) || '.')
    const root = staleModule(moduleDirectory)
      ? projectRootOf(dirOf(moduleDirectory) === '' ? '.' : dirOf(moduleDirectory), '')
      : projectRootOf(moduleDirectory, moduleDirectory)
    // 只收 spring-boot 工程的入口类:普通 java 库里的 xxxApplication 不是可启动服务
    if (!rootsWithSpring.has(root)) continue
    const mainClass = mainClassOf(relFrom(root, file))
    if (mainClass === null) continue
    // 类名带 Application 但不是可启动类:组合注解(@interface)与抽象启动器基类,
    // 源码里就是这两个关键字,读一个文件比按类名猜可靠
    if (await isNonBootable(read, file)) continue
    // 声明链整条失效的工程:只认独立的 <package>Application 类名。
    // 类名里带 Boot / Spring / Test 的是启动器基类、组合注解、测试桩,不是独立服务
    if (staleDeclarations.has(root) && CLASS_VARIANT.test(mainClass.split('.').pop())) continue
    if (gradleByDir.has(root) && !pomDirs.has(root)) {
      const scope = buildScopeOf(root, moduleDirectory)
      push('java', gradleByDir.get(root), gradleModuleSuggestions({
        project: root,
        module: scope,
        mainClass,
        wrapper: wrapperIn(walk.files, root, 'gradle'),
      }))
      continue
    }
    // 声明链失效时不再追究模块归属:这一支整体按工程根坐标系构建
    const resolved = staleDeclarations.has(root)
      ? { scope: root }
      : consider(root, moduleDirectory)
    if (!staleDeclarations.has(root) && moduleDeclared(root, moduleDirectory) === false) {
      unmatchedEntries.push({ root, mainClass, entry: file })
      continue
    }
    push('java', pomByDir.get(root) ?? file, moduleJavaSuggestions({
      root,
      scope: resolved.scope,
      mainClass,
      wrapper: wrapperIn(walk.files, root, 'maven'),
    }))
  }
  // 声明与目录对不上的工程:整仓库都推不出坐标系时归入 unresolved,其余按入口类逐条上报
  const generated = new Set(suggestions.map((entry) => entry.cwd.replace(/^\$\{workspace\}\/?/u, '') || '.'))
  const unresolvedEntries = unmatchedEntries.filter((entry) => {
    if (generated.has(entry.root)) return false
    unresolvedRoots.add(entry.root)
    return true
  })

  // python:pyproject.toml 子树里的 __main__.py;多层清单嵌套时归最近的根。
  // 归组按层级从上往下做:先处理最外层的根,深层的每个 __main__.py 只会命中一个根
  const pyRoots = [...new Set(walk.files.filter((file) => posix.basename(file) === 'pyproject.toml').map(dirOf))]
  const pyMains = walk.files.filter((file) => posix.basename(file) === '__main__.py')
  for (const root of pyRoots) {
    // 深层的根不抢已经归属外层根的模块:一个根只管"离自己最近"的 __main__.py
    const owner = pyRoots.filter((other) => other !== root && other !== '.' && underDirectory(other, root))
    for (const file of pyMains) {
      if (!underDirectory(file, root)) continue
      if (owner.some((deeper) => underDirectory(file, deeper))) continue
      const module = moduleOf(file, root)
      if (module === null) continue
      push('python', file, pythonSuggestions({ directory: root, module }))
    }
  }

  // go:go.mod + main.go
  for (const [, list] of byManifestName((base) => base === 'go.mod')) {
    const source = list[0]
    const directory = dirOf(source)
    const mains = walk.files.filter((file) => underDirectory(file, directory) && /(^|\/)main\.go$/u.test(file))
    if (mains.length === 0) continue
    const module = nameOfGoMod(await read(source)) ?? posix.basename(directory === '.' ? workspace : directory)
    push('go', source, goSuggestions({ directory, module }, platform))
  }

  // cargo:Cargo.toml
  for (const [, list] of byManifestName((base) => base === 'Cargo.toml')) {
    const source = list[0]
    const directory = dirOf(source)
    const packageName = nameOfToml(await read(source)) ?? posix.basename(directory === '.' ? workspace : directory)
    push('cargo', source, cargoSuggestions({ directory, packageName }))
  }

  // dotnet:*.csproj
  for (const [, list] of byManifestName((base) => DOTNET_PROJECT.test(base))) {
    const source = list[0]
    push('dotnet', source, dotnetSuggestions({ directory: dirOf(source), projectFile: posix.basename(source) }))
  }

  // 跨工程撞名:id 重复会让整份配置校验不过,按出现顺序保留第一条
  const seen = new Set()
  const unique = []
  for (const entry of suggestions) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    unique.push(entry)
  }

  return {
    ok: true,
    workspace,
    suggestions: unique,
    summary,
    __sug: suggestions.map((x) => [x.kind, x.mainClass ?? x.id]),
    // 存在性证据:UI 据此解释"为什么没扫出东西"
    markers: walk.files.filter((file) => /(package\.json|pom\.xml|build\.gradle(\.kts)?|pyproject\.toml|go\.mod|Cargo\.toml|\.csproj)$/iu.test(file)),
    projects: walk.projects,
    dirs: walk.dirs,
    // 模块声明与磁盘目录对不上的工程:扫描认得它是工程,但推不出构建坐标系,未生成配置
    unresolved: [...unresolvedRoots].sort(),
    // 失配的入口类明细:工程大部分模块正常、个别模块目录改了名时只影响那几条
    unresolvedEntries: unresolvedEntries
      .map((entry) => ({ root: entry.root, entry: entry.entry, mainClass: entry.mainClass }))
      .sort((left, right) => (left.entry < right.entry ? -1 : left.entry > right.entry ? 1 : 0)),
    truncated: walk.truncated,
    skipped: walk.skipped,
    limits: { maxDepth, maxProjects, maxDirs },
  }
}

// 建议配置 → 正式配置:只取登记过的字段,扫描注记不进配置文件
export const toConfiguration = (suggestion) => Object.fromEntries(
  CONFIG_KEYS.filter((key) => suggestion[key] !== undefined).map((key) => [key, suggestion[key]]),
)

/**
 * 把建议目录下 x/ 这种尾段换成相对 `${workspace}` 的引用。
 * scanProject 只认得扫描根,而配置文件的 `${workspace}` 是运行看板的工作目录
 * (宿主终端环境 cwd),两者不能混:一次扫的可能是任意子目录,落盘却要按工作目录表达。
 * 幂等:锚过一次的建议在落盘路径上会被再锚一次,这时 scanDir 已经换成了工作目录本身,
 * 尾段补丁自然是空前缀,不会再叠加。
 * @param suggestion - scanProject 给出的建议(带 scanDir 注记)
 * @param workspace - 运行看板工作目录绝对路径
 * @returns 新的建议对象;目录不在工作目录内时原样返回(该条不该落盘)
 */
export function anchorSuggestion(suggestion, workspace) {
  const scanDir = suggestion?.scanDir
  if (typeof scanDir !== 'string' || workspace === undefined) return suggestion
  const inside = toPosixRelative(workspace, scanDir)
  if (inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return suggestion
  const prefix = inside === '.' || inside === '' ? '' : `/${inside}`
  const rebase = (value) => (typeof value === 'string' && value === '${workspace}'
    ? `\${workspace}${prefix}`
    : typeof value === 'string' && value.startsWith('${workspace}/')
      ? `\${workspace}${prefix}${value.slice('${workspace}'.length)}`
      : value)
  return {
    ...suggestion,
    scanDir: workspace,
    cwd: rebase(suggestion.cwd),
    build: suggestion.build === undefined
      ? undefined
      : {
          ...suggestion.build,
          outputs: suggestion.build.outputs === undefined ? undefined : suggestion.build.outputs.map(rebase),
        },
  }
}