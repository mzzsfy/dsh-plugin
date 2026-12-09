// 运行库池(DESIGN 3.2 / D9):全局 `<DSH_HOME>/run/runtimes.json`,跨项目共用,不跟随仓库。
//
// 三条硬约束:
//   1. 按 id 解析,绝不静默回落 PATH。配置声明了 runtime 却解析不到就是错误,在启动前明确报出;
//      回落 PATH 会把"用户以为在用 JDK 17"变成"其实跑的是 PATH 上随手一个 java",是最难排查的一类事故。
//   2. 探测只认确定性证据:版本由候选二进制自己打印,不猜、不读注册表。探不到的就不登记。
//   3. 只注入子进程 env,不碰宿主进程环境;池文件位置可被 options 或 env 重定向(测试必须重定向)。
import { constants as fsConstants } from 'node:fs'
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'

// 探测顺序即 UI 上的顺序;cargo 由 rustup 自带 go 一类由各自发行版自带,这里只放这四个
export const RUNTIME_KINDS = Object.freeze(['node', 'java', 'python', 'dotnet'])
export const DEFAULT_VERSION_TIMEOUT_MS = 5000
export const DEFAULT_RUNTIME_FILE_NAME = 'runtimes.json'
export const RUNTIME_FILE_ENV = 'DSH_RUN_DASHBOARD_RUNTIME_FILE'
// 池文件的目录段:相对 DSH_HOME 的一层,与 DESIGN 的 `~/.dsh/run/runtimes.json` 对齐
const RUNTIME_DIR_SEGMENTS = Object.freeze(['run'])

// 每种运行库:可执行文件名、取版本的参数、从输出里取版本号的正则、常见安装位置(相对目录)。
// 版本正则按各家真实输出写,三条实测样本:
//   java -version      → 写到 stderr,`openjdk version "17.0.9" 2023-10-17`
//   python --version   → `Python 3.12.4`
//   dotnet --version   → 只有裸版本号 `8.0.404`
//   node --version     → `v20.11.0`
export const RUNTIME_SPECS = Object.freeze({
  node: Object.freeze({
    executable: 'node',
    versionArgs: Object.freeze(['--version']),
    versionPattern: /v?(\d+\.\d+\.\d+)/u,
    envKey: null,
    locations: Object.freeze([
      Object.freeze(['node.exe', 'node']),
      Object.freeze(['ProgramFiles', 'nodejs', 'node.exe']),
      Object.freeze(['ProgramFiles(x86)', 'nodejs', 'node.exe']),
    ]),
  }),
  java: Object.freeze({
    executable: 'java',
    versionArgs: Object.freeze(['-version']),
    versionPattern: /version "([^"]+)"/u,
    envKey: 'JAVA_HOME',
    locations: Object.freeze([
      Object.freeze(['ProgramFiles', 'Java']),
      Object.freeze(['ProgramFiles', 'Eclipse Adoptium']),
      Object.freeze(['ProgramFiles', 'Amazon Corretto']),
      Object.freeze(['ProgramFiles', 'Microsoft']),
      Object.freeze(['ProgramFiles(x86)', 'Java']),
      Object.freeze(['LOCALAPPDATA', 'Programs', 'Eclipse Adoptium']),
    ]),
  }),
  python: Object.freeze({
    executable: 'python',
    versionArgs: Object.freeze(['--version']),
    versionPattern: /Python\s+(\d+\.\d+\.\d+)/u,
    envKey: 'PYTHON_HOME',
    locations: Object.freeze([
      Object.freeze(['LOCALAPPDATA', 'Programs', 'Python']),
      Object.freeze(['ProgramFiles', 'Python']),
      Object.freeze(['USERPROFILE', 'AppData', 'Local', 'Programs', 'Python']),
    ]),
  }),
  dotnet: Object.freeze({
    executable: 'dotnet',
    versionArgs: Object.freeze(['--version']),
    versionPattern: /(\d+\.\d+\.\d+)/u,
    envKey: 'DOTNET_ROOT',
    locations: Object.freeze([
      Object.freeze(['ProgramFiles', 'dotnet', 'dotnet.exe']),
      Object.freeze(['ProgramFiles(x86)', 'dotnet', 'dotnet.exe']),
      Object.freeze(['LOCALAPPDATA', 'Microsoft', 'dotnet', 'dotnet.exe']),
    ]),
  }),
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const failure = (error) => ({ ok: false, error })

// 运行库池文件位置:显式 options > env > `<DSH_HOME>/run/runtimes.json`
export function resolveRuntimeFile({ file, env = process.env } = {}) {
  if (isNonEmptyString(file)) return file
  const override = env[RUNTIME_FILE_ENV]
  if (isNonEmptyString(override)) return override.trim()
  const home = isNonEmptyString(env.DSH_HOME) ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, ...RUNTIME_DIR_SEGMENTS, DEFAULT_RUNTIME_FILE_NAME)
}

const emptyPool = () => Object.fromEntries(RUNTIME_KINDS.map((kind) => [kind, []]))

/**
 * 校验池文档。读回路径宽容(缺键补空数组、未知运行库类型丢弃),
 * 因为池文件是跨项目共用的用户资产,一个多余的键不该让整个池不可用。
 */
export function normalizePool(document) {
  const pool = emptyPool()
  if (!isPlainObject(document)) return pool
  for (const kind of RUNTIME_KINDS) {
    const entries = document[kind]
    if (!Array.isArray(entries)) continue
    const seen = new Set()
    for (const entry of entries) {
      if (!isPlainObject(entry)) continue
      if (!isNonEmptyString(entry.id) || !isNonEmptyString(entry.path)) continue
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      const env = isPlainObject(entry.env)
        ? Object.fromEntries(Object.entries(entry.env).filter(([, value]) => typeof value === 'string'))
        : {}
      pool[kind].push({
        id: entry.id,
        label: isNonEmptyString(entry.label) ? entry.label : entry.id,
        path: entry.path,
        version: isNonEmptyString(entry.version) ? entry.version : null,
        env,
      })
    }
  }
  return pool
}

// 版本探测:跑一次 `<binary> <versionArgs>`,从 stdout+stderr 里取版本号。
// 两种输出都要看:java -version 写 stderr,dotnet --version 写 stdout。
export function probeVersion(binary, spec, {
  platform = process.platform,
  timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawnImpl(binary, [...spec.versionArgs], {
        platform,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ ok: false, error: String(error && error.message || error) })
      return
    }
    let text = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退出 */ }
      finish({ ok: false, error: `探测超时 ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { text += String(chunk) })
    child.stderr?.on('data', (chunk) => { text += String(chunk) })
    child.on?.('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, error: String(error && error.message || error) })
    })
    // 不带 close:有些实现不派发 close,exit 就够了
    child.on?.('exit', () => {
      clearTimeout(timer)
      const matched = spec.versionPattern.exec(text)
      if (matched === null) {
        finish({ ok: false, error: `输出里没有版本号: ${text.trim().slice(0, 200)}` })
        return
      }
      finish({ ok: true, version: matched[1] })
    })
  })
}

// 存在性判定按"注入的平台"而不是宿主文件系统的执行位语义:
// 探测目标是 win32 的 .exe 时,宿主的 X_OK 只会去看 Linux 的执行位,那是另一套判据
const exists = async (path, platform) => {
  try {
    await access(path, platform === 'win32' ? fsConstants.F_OK : fsConstants.F_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// 探测候选二进制。
// 候选来源只有两处,都是确定性的:PATH 上的可执行文件名(这是"已安装"的直接证据),
// 以及各运行库的常见安装位置。JAVA_HOME 这类环境变量只是额外的根,不是唯一依据——
// 真实机器上 JAVA_HOME 常常没设,而 PATH 上的 java 才是实际在用的那份。
// 两边都探不到就如实返回空,不伪造条目。
// @returns `[{ path, version }]`;按路径去重
export async function detectRuntimes({
  kinds = RUNTIME_KINDS,
  env = process.env,
  platform = process.platform,
  timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  const separator = platform === 'win32' ? ';' : ':'
  const pathDirs = String(env.PATH ?? '').split(separator).filter((dir) => dir.trim() !== '')
  const exeSuffixes = platform === 'win32' ? ['', '.exe'] : ['']
  const result = {}
  for (const kind of kinds) {
    const spec = RUNTIME_SPECS[kind]
    if (spec === undefined) {
      result[kind] = []
      continue
    }
    const candidates = []
    for (const dir of pathDirs) {
      for (const suffix of exeSuffixes) candidates.push(join(dir, `${spec.executable}${suffix}`))
    }
    // 常见安装位置:可能是可执行文件本身,也可能是装着多个版本/发行版的目录
    for (const location of spec.locations) {
      const [head, ...rest] = location
      const base = rest.length === 0 ? (env[head] ?? head) : (env[head] === undefined ? undefined : join(env[head], ...rest))
      if (base === undefined) continue
      for (const suffix of exeSuffixes) {
        candidates.push(`${base}${suffix}`, join(base, `${spec.executable}${suffix}`), join(base, 'bin', `${spec.executable}${suffix}`))
      }
      // 安装根下每个子目录都当一家发行版(Adoptium、Corretto 各版本并列)
      for (const nested of await subdirectories(base)) {
        for (const suffix of exeSuffixes) candidates.push(join(nested, 'bin', `${spec.executable}${suffix}`))
      }
    }
    // PATH 与常见安装位置都只是线索:真装在别处时,指向它的那根环境变量本身就是最好的根。
    // 放在最后,不额外扩大递归面(只探这一根下面的常见位置与一层子目录)
    const root = spec.envKey === null ? undefined : env[spec.envKey]
    if (root !== undefined && root.trim() !== '') {
      for (const suffix of exeSuffixes) candidates.push(join(root, 'bin', `${spec.executable}${suffix}`), join(root, `${spec.executable}${suffix}`))
      for (const nested of await subdirectories(root)) {
        for (const suffix of exeSuffixes) candidates.push(join(nested, 'bin', `${spec.executable}${suffix}`))
      }
    }
    const found = []
    const seen = new Set()
    for (const candidate of candidates) {
      const key = platform === 'win32' ? candidate.toLowerCase() : candidate
      if (seen.has(key)) continue
      seen.add(key)
      // 只有真的存在且能自己打印版本号的才算"探测到":文件在但跑不起来(架构不符、缺 DLL)不算
      if (!(await exists(candidate, platform))) continue
      const probed = await probeVersion(candidate, spec, { platform, timeoutMs, spawnImpl })
      if (!probed.ok) continue
      found.push({ path: candidate, version: probed.version })
    }
    result[kind] = found
  }
  return result
}

async function subdirectories(directory) {
  try {
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(directory, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name))
  } catch {
    return []
  }
}

// 探测结果落池时的 id:能认出来就给出稳定名字,认不出就按序号编号
const versionRank = (version) => {
  const [major, minor, patch] = String(version ?? '').split('.').map((part) => Number.parseInt(part, 10))
  return [major ?? 0, minor ?? 0, patch ?? 0]
}

/**
 * 把探测结果并入池。已登记的 id 不覆盖(用户手工登记优先),同一路径不重复登记;
 * 新条目的 id 用 `<kind>` + 版本主号,撞名再追加序号。
 * @returns `{ pool, added }`
 */
export function mergeDetected(pool, detected) {
  const next = { ...emptyPool(), ...pool }
  const added = []
  for (const kind of RUNTIME_KINDS) {
    const entries = [...(next[kind] ?? [])]
    const known = new Set(entries.map((entry) => entry.path.toLowerCase()))
    const ids = new Set(entries.map((entry) => entry.id))
    for (const found of detected[kind] ?? []) {
      if (known.has(found.path.toLowerCase())) continue
      known.add(found.path.toLowerCase())
      const versionLabel = found.version === null ? 'unknown' : found.version
      let id = `${kind}${versionLabel.split('.')[0]}`
      let seq = 1
      while (ids.has(id)) {
        seq += 1
        id = `${kind}${versionLabel.split('.')[0]}-${seq}`
      }
      ids.add(id)
      const entry = { id, label: `${kind} ${versionLabel}`, path: found.path, version: found.version, env: envOf(kind, found.path) }
      entries.push(entry)
      added.push({ kind, ...entry })
    }
    next[kind] = entries
  }
  return { pool: next, added }
}

// 运行库 → 子进程 env 的固定映射:选中该库就注进子进程,不改宿主环境。
// 映射按"启动器怎么找工具"来写,不是按二进制在哪写:
//   java  登记 <jdk>/bin/java.exe,JAVA_HOME 要 bin 的上一级;
//   dotnet 登记 <root>/dotnet.exe,DOTNET_ROOT 要它的目录。两者因此都带 PATH 前置,裸命令也能命中。
//   node/python 登记的就是二进制本身,不加 PATH 前缀:宿主自己的 node_modules 全挂在这个 node 上,
//   把 PATH 指向运行库里的另一份 node 会把宿主副作用带进子进程。
export function envOf(kind, path) {
  const spec = RUNTIME_SPECS[kind]
  if (spec === undefined) return {}
  const binDir = dirname(path)
  if (kind === 'java') return { JAVA_HOME: dirname(binDir), PATH: binDir }
  if (kind === 'dotnet') return { DOTNET_ROOT: binDir, PATH: binDir }
  // node/python 的 envKey 就是二进制本身;没有 envKey 的类型不注入任何东西
  return spec.envKey === null || spec.envKey === undefined ? {} : { [spec.envKey]: path }
}

/**
 * 建运行库池。
 * @param options - `{ file, env, platform, timeoutMs, spawnImpl, logger }`
 */
export function createRuntimePool({
  file,
  env = process.env,
  platform = process.platform,
  timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
  spawnImpl = spawn,
  logger = console,
} = {}) {
  const filePath = resolveRuntimeFile({ file, env })
  let cached = null

  async function read() {
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { pool: emptyPool(), exists: false }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`运行库池不是合法 JSON: ${String(error && error.message || error)}`)
    }
    return { pool: normalizePool(parsed), exists: true }
  }

  async function write(pool) {
    const temporary = `${filePath}.tmp`
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(temporary, `${JSON.stringify(pool, null, 2)}\n`, 'utf8')
    await rename(temporary, filePath)
  }

  async function load({ refresh = false } = {}) {
    if (cached !== null && !refresh) return { ok: true, value: cached, file: filePath }
    try {
      const result = await read()
      cached = result.pool
      return { ok: true, value: cached, file: filePath, exists: result.exists }
    } catch (error) {
      return failure({ code: 'runtime/read', message: String(error && error.message || error), path: filePath })
    }
  }

  async function save(pool) {
    try {
      await write(pool)
      cached = pool
      return { ok: true, value: pool, file: filePath }
    } catch (error) {
      return failure({ code: 'runtime/write', message: `写入运行库池失败: ${String(error && error.message || error)}`, path: filePath })
    }
  }

  return {
    file: filePath,
    load,
    save,
    /**
     * 自动探测并把新发现的条目并入池。
     * @returns `{ ok, value: pool, detected, added }`
     */
    async detect({ kinds = RUNTIME_KINDS, save: persist = true } = {}) {
      const loaded = await load()
      if (!loaded.ok) return loaded
      const detected = await detectRuntimes({ kinds, env, platform, timeoutMs, spawnImpl })
      const { pool, added } = mergeDetected(loaded.value, detected)
      if (!persist || added.length === 0) {
        return { ok: true, value: pool, detected, added, file: filePath }
      }
      const saved = await save(pool)
      if (!saved.ok) return saved
      return { ok: true, value: saved.value, detected, added, file: filePath }
    },
    /**
     * 手工登记。同一类型内 id 必须唯一,path 必须是绝对路径。
     * @returns `{ ok, value: entry }` 或结构化错误
     */
    async register(entry) {
      if (!isPlainObject(entry)) return failure({ code: 'runtime/entry', message: '条目必须是对象' })
      const kind = entry.kind ?? entry.type
      if (!RUNTIME_KINDS.includes(kind)) {
        return failure({ code: 'runtime/kind', message: `不支持的类型 ${JSON.stringify(kind)}, 只允许 ${RUNTIME_KINDS.join(' / ')}` })
      }
      if (!isNonEmptyString(entry.id)) return failure({ code: 'runtime/id', message: 'id 必须是非空字符串' })
      if (!isNonEmptyString(entry.path)) return failure({ code: 'runtime/path', message: 'path 必须是非空字符串' })
      if (!isAbsolutePath(entry.path, platform)) return failure({ code: 'runtime/path', message: `path 必须是绝对路径: ${entry.path}` })
      const loaded = await load()
      if (!loaded.ok) return loaded
      const entries = loaded.value[kind]
      if (entries.some((existing) => existing.id === entry.id)) {
        return failure({ code: 'runtime/duplicate', message: `${kind} 里已存在 id ${entry.id}` })
      }
      const env = isPlainObject(entry.env) ? Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, String(value)])) : {}
      const record = {
        id: entry.id,
        label: isNonEmptyString(entry.label) ? entry.label : entry.id,
        path: entry.path,
        version: isNonEmptyString(entry.version) ? entry.version : null,
        env,
      }
      const saved = await save({ ...loaded.value, [kind]: [...entries, record] })
      if (!saved.ok) return saved
      return { ok: true, value: { kind, ...record }, pool: saved.value, file: filePath }
    },
    /**
     * 按 id 解析运行库。先在 kind 指定的类型里找,kind 缺省时按类型顺序找。
     * 找不到就是错误,调用方必须把它当成启动拒绝理由——这里是"不回落 PATH"的唯一出口。
     * @returns `{ ok: true, value: { kind, id, path, env, version } }` 或 `{ ok: false, error }`
     */
    async resolve(id, { kind } = {}) {
      if (!isNonEmptyString(id)) return failure({ code: 'runtime/id', message: 'runtime id 必须是非空字符串' })
      const loaded = await load()
      if (!loaded.ok) return loaded
      const kinds = kind === undefined ? RUNTIME_KINDS : [kind]
      for (const candidateKind of kinds) {
        const found = (loaded.value[candidateKind] ?? []).find((entry) => entry.id === id)
        if (found !== undefined) {
          // 登记过但文件已不存在:明确报错,不退回 PATH 上同名程序
          if (!(await exists(found.path, platform))) {
            return failure({
              code: 'runtime/missing',
              message: `运行库 ${id} 的路径不存在: ${found.path}`,
              kind: candidateKind,
            })
          }
          return {
            ok: true,
            value: { kind: candidateKind, id: found.id, label: found.label, path: found.path, version: found.version, env: { ...found.env } },
          }
        }
      }
      return failure({ code: 'runtime/not-found', message: `未登记的运行库: ${id}` })
    },
    // 测试与 UI 用的失效通知:池文件可能被别的窗口改写
    invalidate() { cached = null },
    log: (...args) => logger.info?.(...args),
  }
}

// 绝对路径判定:Windows 认盘符与 UNC,其余平台认分隔符开头。池里的 path 一律存绝对路径。
export function isAbsolutePath(path, platform = process.platform) {
  const text = String(path ?? '')
  if (text === '') return false
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text)
  return text.startsWith('/')
}