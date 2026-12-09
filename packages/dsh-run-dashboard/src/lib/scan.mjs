// 项目扫描(DESIGN 3.3 / D13):按需识别工程类型,给出建议配置,只读不写。
// 落盘由调用方在用户勾选后经路由执行,这里不碰磁盘写。
//
// 边界是硬性的:
//   遍历深度 maxDepth、条目数 maxEntries 双上限,超界只截断并如实上报 truncated;
//   跳过 node_modules / .git / target / dist 等依赖与产物目录;
//   符号链接不跟(环与跳出工作区的路径都从源头断掉)。
//
// 生成的配置一律用画布变量(不写绝对路径),换了工作目录的机器上也能直接用。
import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, sep } from 'node:path'

export const SCAN_MAX_DEPTH = 8
export const SCAN_MAX_ENTRIES = 2000
// 目录名黑名单:依赖、版本库、构建产物、虚拟环境
export const SKIP_DIRECTORIES = Object.freeze([
  'node_modules', '.git', 'target', 'dist', '.venv', 'venv', 'vendor', '__pycache__', '.gradle', '.idea',
])
// 隐藏目录默认跳过:测试工位、缓存、编辑器状态里没有用户的项目定义,却常常成千上万个条目
const isHidden = (name) => name.startsWith('.')
// 单个清单文件读取上限:只防巨型文件拖死扫描,正常清单远小于此
export const MAX_MANIFEST_BYTES = 256 * 1024
// 生命周期钩子生成的配置等于"安装/发布一次",不是运行服务。只排除它们,其余 script 全要
const LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly',
  'prepack', 'postpack', 'publish', 'postpublish', 'preversion', 'version', 'postversion',
])
const SCRIPT_ID = /[^A-Za-z0-9._:-]+/gu
// 建议配置的 id 前缀按工程类型区分:同一目录有两套工程时不会互相顶掉
const KIND_PREFIX = Object.freeze({ node: 'npm', java: 'java', python: 'python', go: 'go', cargo: 'cargo', dotnet: 'dotnet' })
// 建议配置 → 正式配置时保留的字段,扫描注记(kind/source/enabled)不进配置文件
const CONFIG_KEYS = Object.freeze(['id', 'name', 'type', 'mainClass', 'cwd', 'env', 'runtime', 'readyPattern', 'isService', 'stopSignal', 'build', 'run'])

// 工作目录内部的相对路径一律用 / 分隔,配置在任何平台上都能读
export const toPosixRelative = (from, to) => relative(from, to).split(sep).join('/')

// 配置里引用工作目录内文件时统一走 ${workspace} 投影,不写绝对路径
const workspaceRef = (directory) => (directory === '' || directory === '.' ? '${workspace}' : `\${workspace}/${directory}`)

const dirOf = (file) => {
  const directory = posix.dirname(file)
  return directory === '' ? '.' : directory
}

const underDirectory = (file, directory) => directory === '.' || file.startsWith(`${directory}/`)

// java 主类:清单目录下 src/main/java 里以 Application.java 结尾的入口类,取全名
const javaMainClasses = (files, directory) => {
  const prefix = `${directory === '.' ? '' : `${directory}/`}src/main/java/`
  return files
    .filter((file) => file.startsWith(prefix) && file.endsWith('Application.java'))
    .map((file) => mainClassOf(file))
    .filter((name) => name !== null)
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
  const marker = 'src/main/java/'
  const index = normalized.indexOf(marker)
  const tail = index === -1 ? normalized : normalized.slice(index + marker.length)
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

/**
 * 有界遍历。只收集文件路径,不读内容。
 *
 * 深度以"目录层"计:root 是第 0 层,maxDepth 是硬上限,超过整支不进入。
 *
 * 为什么不把 maxDepth 设成 4 这类小数字:单一深度无法同时覆盖真实工程。
 * Java 入口类 `src/main/java/com/demo/Application.java` 在路径上是 6 段,前端 monorepo 的
 * `packages/<pkg>/package.json` 只有 2 段。固定的浅边界会把 java 探测整段切掉;固定的深边界
 * 会让裸目录树把条目预算吃光。所以边界按"能识别工程"这个目的来定:
 *   maxDepth 兜住最坏情况(默认 8,Java 入口类刚好在边界内);
 *   maxEntries 才是真正的成本闸门(默认 2000 个条目),超出的如实上报 truncated。
 * 跳过名单在进入目录前判定:依赖目录内部一个条目都不计数,不会吃光条目预算。
 * @param root - 工作目录绝对路径
 * @param options - `{ maxDepth, maxEntries, skipDirectory }`
 * @returns `{ files, skipped, entries, truncated, reachedDepth }`;files 是相对 root 的 posix 路径
 */
export async function walkProject(root, {
  maxDepth = SCAN_MAX_DEPTH,
  maxEntries = SCAN_MAX_ENTRIES,
  skipDirectory = (name) => SKIP_DIRECTORIES.includes(name),
} = {}) {
  const files = []
  const skipped = []
  let entries = 0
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
    for (const entry of list) {
      const absolute = join(dir, entry.name)
      const rel = toPosixRelative(root, absolute)
      if (entry.isDirectory()) {
        const nextDepth = depth + 1
        if (skipDirectory(entry.name) || isHidden(entry.name)) {
          skipped.push(rel)
          continue
        }
        if (entries >= maxEntries) {
          truncated = true
          return
        }
        entries += 1
        reachedDepth = Math.max(reachedDepth, nextDepth)
        if (nextDepth > maxDepth) continue
        await visit(absolute, nextDepth)
        if (truncated) return
        continue
      }
      // 符号链接、设备、socket 一律不收:链接可能成环或跳出工作区,从头断掉
      if (!entry.isFile()) continue
      if (entries >= maxEntries) {
        truncated = true
        return
      }
      entries += 1
      files.push(rel)
    }
  }

  await visit(root, 0)
  return { files, skipped, entries, truncated, reachedDepth }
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

// java:有 Application 主类才给运行配置。产物目录是扫描器的建议值(D13:用户可改)
export function javaSuggestions({ directory, mainClass, buildTool }) {
  const gradle = buildTool === 'gradle'
  const classes = gradle ? 'build/classes/java/main' : 'target/classes'
  const simple = mainClass.split('.').pop()
  return [{
    id: sanitizeId(`${KIND_PREFIX.java}:${directory === '.' ? simple : `${directory}:${simple}`}`),
    name: `${mainClass}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'java',
    mainClass,
    cwd: workspaceRef(directory),
    build: gradle
      ? { command: 'gradlew', args: ['classes'], cwd: workspaceRef(directory), outputs: [classes] }
      : { command: 'mvn', args: ['-q', '-DskipTests', 'compile'], cwd: workspaceRef(directory), outputs: [classes] },
    run: { command: 'java', args: ['-cp', `${workspaceRef(directory)}/${classes}`, mainClass] },
    isService: true,
  }]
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

export function goSuggestions({ directory, module }) {
  return [{
    id: sanitizeId(`${KIND_PREFIX.go}:${directory === '.' ? module : `${directory}:${module}`}`),
    name: `${module}${directory === '.' ? '' : ` (${directory})`}`,
    type: 'go',
    cwd: workspaceRef(directory),
    build: { command: 'go', args: ['build', '-o', module, '.'], cwd: workspaceRef(directory), outputs: [module] },
    run: { command: `./${module}`, args: [] },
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

/**
 * 扫描工作目录并给出建议配置。只读:不落盘、不改工程文件。
 * @param workspace - 工作目录绝对路径
 * @param options - `{ maxDepth, maxEntries, readFileImpl }`
 * @returns `{ ok: true, suggestions, summary, markers, entries, truncated, skipped, limits }`
 */
export async function scanProject(workspace, {
  maxDepth = SCAN_MAX_DEPTH,
  maxEntries = SCAN_MAX_ENTRIES,
  readFileImpl = readManifest,
} = {}) {
  const walk = await walkProject(workspace, { maxDepth, maxEntries })
  const suggestions = []
  const summary = { node: 0, java: 0, python: 0, go: 0, cargo: 0, dotnet: 0 }
  const push = (kind, source, entries) => {
    for (const entry of entries) {
      // scanDir 是注记:落盘前要把目录换成相对工作目录的表达(anchorSuggestion)
      suggestions.push({ ...entry, kind, source, enabled: false, scanDir: workspace })
      summary[kind] += 1
    }
  }
  const read = (file) => readFileImpl(join(workspace, ...file.split('/')))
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

  // node:package.json 的 scripts
  for (const [, list] of byManifestName((base) => base === 'package.json')) {
    push('node', list[0], nodeSuggestions(safeJson(await read(list[0])), dirOf(list[0])))
  }

  // java:pom.xml / build.gradle + 主类。没有主类就不生成运行配置(起了也跑不起来)
  const javaGroups = new Map()
  for (const file of walk.files) {
    const base = posix.basename(file)
    if (base !== 'pom.xml' && base !== 'build.gradle' && base !== 'build.gradle.kts') continue
    const directory = dirOf(file)
    // 同一目录两者都在时以 pom.xml 为准
    if (javaGroups.get(directory)?.buildTool === 'maven') continue
    javaGroups.set(directory, { source: file, buildTool: base.startsWith('build.gradle') ? 'gradle' : 'maven' })
  }
  for (const [directory, manifest] of javaGroups) {
    const mains = javaMainClasses(walk.files, directory)
    if (mains.length === 0) continue
    push('java', manifest.source, javaSuggestions({ directory, mainClass: mains[0], buildTool: manifest.buildTool }))
  }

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
    push('go', source, goSuggestions({ directory, module }))
  }

  // cargo:Cargo.toml
  for (const [, list] of byManifestName((base) => base === 'Cargo.toml')) {
    const source = list[0]
    const directory = dirOf(source)
    const packageName = nameOfToml(await read(source)) ?? posix.basename(directory === '.' ? workspace : directory)
    push('cargo', source, cargoSuggestions({ directory, packageName }))
  }

  // dotnet:*.csproj
  for (const [, list] of byManifestName((base) => /\.csproj$/iu.test(base))) {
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
    // 存在性证据:UI 据此解释"为什么没扫出东西"
    markers: walk.files.filter((file) => /(package\.json|pom\.xml|build\.gradle(\.kts)?|pyproject\.toml|go\.mod|Cargo\.toml|\.csproj)$/iu.test(file)),
    entries: walk.entries,
    truncated: walk.truncated,
    skipped: walk.skipped,
    limits: { maxDepth, maxEntries },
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
